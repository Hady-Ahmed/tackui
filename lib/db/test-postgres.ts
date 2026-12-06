/**
 * Real-Postgres test harness (testcontainers) — for the paths pg-mem
 * cannot emulate: `WITH RECURSIVE` CTEs, cross-statement ROLLBACK inside
 * `withTransaction`, and pg_catalog index metadata.
 *
 * `useRealPostgres()` swaps the shared query() test client (normally the
 * per-file pg-mem injection from vitest.setup.ts) to a throwaway Postgres
 * container for the duration of ONE test, runs the idempotent migrations
 * against it, and returns a restore function that puts the previous
 * client back. Returns null only when the local environment genuinely
 * can't run containers (no Docker daemon) — callers should `ctx.skip()`
 * with a note so Docker-less environments stay green. On CI there is no
 * legitimate skip: any probe failure throws and fails the job.
 *
 * The container is a module-level singleton per test file (vitest's
 * `isolate: true` gives each file its own module registry, so each file
 * using this harness starts its own container — a few seconds of startup
 * amortized across that file's real-PG tests). Cleanup on process exit
 * is handled by testcontainers' Ryuk reaper; no explicit stop needed.
 * Ryuk reaps only AFTER the vitest process exits — it notices the
 * dropped reaper socket, waits its reconnection timeout (10s by
 * default; the client-side env knob is `TESTCONTAINERS_RYUK_RECONNECTION_TIMEOUT`,
 * forwarded into the container as `RYUK_RECONNECTION_TIMEOUT`), then stops
 * the session's containers serially and itself — so `docker ps` stays dirty
 * for ~10–45s after a suite run (reconnection wait plus a few seconds per
 * container). That is the expected grace window, not a leak; dirty
 * past it is a bug (#312). Watch mode holds containers until the process
 * exits, by design. No failure path is special: a test file
 * crashing mid-tier leaves its container to the same reaper.
 *
 * The reaper cannot cover a `kill -9` of the whole process group: ryuk
 * dies with the socket before it reaps, and its session's containers keep
 * running with no owner. `sweepOrphanedTestcontainers()` is the bounded
 * startup backstop for that edge — it removes old Postgres testcontainers
 * whose session has no running ryuk, and leaves the normal path untouched.
 */
import { setTestDb, getPoolOrTestClient, type PgClient } from "./pg";
import { runMigrations } from "./migrate";
import { logWarn } from "@/lib/log/error";

// Structural types only — the real classes come from the lazy import so
// this module's import graph stays cheap and the container is only
// started when a real-PG test actually asks for it.
let container: { stop: () => Promise<unknown> } | null = null;
let pool: { end: () => Promise<unknown>; query: PgClient["query"] } | null =
  null;
let starting: Promise<boolean> | null = null;

/**
 * Does this error mean "this environment can't run containers" — the only
 * condition allowed to skip the real-Postgres tier (locally; on CI nothing
 * may skip)? Deliberately narrow: connection/permission errors on the
 * Docker socket and daemon-level errors. Anything else — a library crash,
 * a bug — is NOT docker-unavailability and must surface. The cautionary
 * tale (#90): testcontainers' nested undici crashed at import on Node 20,
 * the catch-all labeled it "Docker down", and CI ran green with zero
 * real-Postgres coverage.
 */
function isDockerUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = `${err.message} ${(err as NodeJS.ErrnoException).code ?? ""}`;
  return (
    /\bECONNREFUSED\b/.test(msg) || // daemon not listening
    /\bENOENT\b/.test(msg) || // docker socket missing
    /\bEACCES\b|\bEPERM\b/.test(msg) || // no permission on the socket
    /error response from daemon|cannot connect to the docker daemon|is the docker daemon running/i.test(
      msg,
    )
  );
}

// Must exceed the ryuk grace window (10s reconnection + serial stops) by a
// wide margin: a parallel vitest run legitimately owns younger containers.
const ORPHAN_AGE_MS = 60 * 60 * 1000;
const SWEEP_MAX_REMOVALS = 25;
const POSTGRES_TEST_IMAGE = /(^|\/)postgres:16-alpine$/;
const LABEL_TESTCONTAINERS = "org.testcontainers";
const LABEL_TESTCONTAINERS_SESSION_ID = "org.testcontainers.session-id";
const LABEL_TESTCONTAINERS_RYUK = "org.testcontainers.ryuk";

export interface SweepCandidate {
  Id: string;
  Image: string;
  Created: number; // unix seconds
  State?: string;
  Labels?: Record<string, string> | null;
}

export interface SweepClient {
  list(): Promise<SweepCandidate[]>;
  remove(container: SweepCandidate): Promise<void>;
}

/**
 * Removes old testcontainers left behind when a hard kill took ryuk down
 * before it could reap its session. A live session always has a RUNNING
 * ryuk container with the same session-id, so anything with a live ryuk is
 * skipped (its containers belong to a running or still-graceful suite).
 * That ryuk container is the only liveness proxy available — testcontainers
 * records no owner pid — so the proxy has two blind spots: a session whose
 * ryuk died while its Node process still lives looks ownerless and its old
 * (>1h) containers are removed, and a wedged ryuk that stays running keeps
 * its session's containers forever. Non-testcontainers are never touched.
 * Best-effort: failures are logged and the sweep continues.
 */
export async function sweepOrphanedTestcontainers(
  client: SweepClient,
  now: number,
): Promise<string[]> {
  const containers = await client.list();

  const liveRyukSessions = new Set<string>();
  for (const c of containers) {
    const labels = c.Labels ?? {};
    const sessionId = labels[LABEL_TESTCONTAINERS_SESSION_ID];
    if (
      c.State === "running" &&
      labels[LABEL_TESTCONTAINERS_RYUK] === "true" &&
      sessionId
    ) {
      liveRyukSessions.add(sessionId);
    }
  }

  const cutoffSeconds = (now - ORPHAN_AGE_MS) / 1000;
  const candidates = containers.filter((c) => {
    const labels = c.Labels ?? {};
    if (labels[LABEL_TESTCONTAINERS] !== "true") return false;
    if (labels[LABEL_TESTCONTAINERS_RYUK] === "true") return false;
    if (!POSTGRES_TEST_IMAGE.test(c.Image)) return false;
    if (c.Created >= cutoffSeconds) return false;
    const sessionId = labels[LABEL_TESTCONTAINERS_SESSION_ID];
    return !sessionId || !liveRyukSessions.has(sessionId);
  });

  const batch = candidates.slice(0, SWEEP_MAX_REMOVALS);
  const removed: string[] = [];
  for (const c of batch) {
    try {
      await client.remove(c);
      removed.push(c.Id);
      const ageMinutes = Math.round((now - c.Created * 1000) / 60_000);
      console.warn(
        `[test-postgres] removed orphaned testcontainer ${c.Id.slice(0, 12)} ` +
          `(${c.Image}, ${ageMinutes}m old)`,
      );
    } catch (err) {
      logWarn(
        `[test-postgres] failed to remove orphaned testcontainer ${c.Id.slice(0, 12)}:`,
        err,
      );
    }
  }
  if (candidates.length > batch.length) {
    console.warn(
      `[test-postgres] orphan sweep hit the ${SWEEP_MAX_REMOVALS}-container cap; ` +
        `${candidates.length - batch.length} left for a later run`,
    );
  }
  return removed;
}

/** The structural slice of testcontainers' runtime client the sweep uses —
 *  injected so the adapter's list/remove contract is unit-testable. */
export interface RuntimeSweepContainerClient {
  dockerode: {
    listContainers(opts: { all: boolean }): Promise<SweepCandidate[]>;
  };
  getById(id: string): {
    remove(opts: { force: boolean; v: boolean }): Promise<unknown>;
  };
}

/** Bind the sweep to the real Docker client: list every container (exited
 *  residue included) and force-remove, since a running container rejects a
 *  plain remove with a 409. */
export function sweepClientFor(
  client: RuntimeSweepContainerClient,
): SweepClient {
  return {
    list: () => client.dockerode.listContainers({ all: true }),
    remove: async (c) => {
      await client.getById(c.Id).remove({ force: true, v: true });
    },
  };
}

let sweepRan = false;

// Once per module instance — under vitest's `isolate: true` that is once per
// test file, so each real-PG suite pays one listing before its own container
// (and therefore its own ryuk session) exists; a reused ryuk keeps an earlier
// file's session alive, which is exactly what the live-session rule protects.
// Any failure is logged and ignored: the normal start path owns
// docker-unavailability handling.
async function sweepOrphanedOnce(): Promise<void> {
  if (sweepRan) return;
  sweepRan = true;
  try {
    const { getContainerRuntimeClient } = await import("testcontainers");
    const client = await getContainerRuntimeClient();
    await sweepOrphanedTestcontainers(
      sweepClientFor(client.container),
      Date.now(),
    );
  } catch (err) {
    logWarn("[test-postgres] orphan testcontainer sweep failed:", err);
  }
}

async function ensureStarted(): Promise<boolean> {
  if (container && pool) return true;
  if (!starting) {
    starting = (async () => {
      try {
        await sweepOrphanedOnce();
        const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
        const c = await new PostgreSqlContainer("postgres:16-alpine").start();
        const { Pool } = await import("pg");
        // Pool sizing honors PG_POOL_MAX / PG_CONNECT_TIMEOUT when a test
        // file sets them inline (never env files) to prove pool-exhaustion
        // behavior deterministically — e.g. the hot-row semaphore tests
        // shrink the pool below the writer count. Defaults mirror pg
        // (max 10, no connect timeout).
        const p = new Pool({
          connectionString: c.getConnectionUri(),
          max: process.env.PG_POOL_MAX ? Number(process.env.PG_POOL_MAX) : undefined,
          connectionTimeoutMillis: process.env.PG_CONNECT_TIMEOUT
            ? Number(process.env.PG_CONNECT_TIMEOUT)
            : undefined,
        });
        container = c;
        pool = p;
        return true;
      } catch (err) {
        // CI provisions Docker — a probe failure there is always a bug or
        // an environment break, never a legitimate skip. Locally, only
        // genuine docker-unavailability skips; anything else throws.
        if (process.env.CI || !isDockerUnavailable(err)) {
          throw err instanceof Error ? err : new Error(String(err));
        }
        logWarn(
          "[test-postgres] Real Postgres unavailable (Docker down or image pull failed) — " +
            "skipping the real-Postgres tests:",
          err,
        );
        return false;
      } finally {
        starting = null;
      }
    })();
  }
  return starting;
}

// Serializes useRealPostgres end-to-end. Vitest abandons a hook when it
// times out but the abandoned async keeps running — without this mutex,
// the next hook's runMigrations() can race the abandoned one on the same
// container: concurrent CREATE TABLE schema_migrations crashes with a
// pg_type duplicate-key error (seen on the first Node-24 CI run, #90 —
// the 10s hookTimeout expired during a slow container start).
let tail: Promise<unknown> = Promise.resolve();

export async function useRealPostgres(): Promise<(() => void) | null> {
  // .catch shields the chain: a prior abandoned call that eventually
  // rejects must not poison everyone queued behind it.
  const run = tail
    .catch(() => {})
    .then(async (): Promise<(() => void) | null> => {
      const ok = await ensureStarted();
      if (!ok || !pool) return null;
      // The callers' beforeEach injects a fresh pg-mem client per test —
      // capture exactly what's live right now and restore it afterwards.
      const previous = getPoolOrTestClient() as unknown as PgClient;
      setTestDb(pool as unknown as PgClient);
      await runMigrations();
      return () => {
        setTestDb(previous);
      };
    });
  tail = run;
  return run;
}

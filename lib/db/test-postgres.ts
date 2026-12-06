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
 * running with no owner. Each container therefore carries the creating
 * process's pid + process start token (`tackui.test-pid`,
 * `tackui.test-pid-start`), and `sweepOrphanedTestcontainers()` is the
 * bounded startup backstop for that edge — it removes old Postgres
 * testcontainers only when the owning process is provably dead (pid plus
 * boot-time/start-ticks pair, so PID reuse cannot fool it), and leaves the
 * normal path untouched. Where `/proc` is unavailable (macOS) the labels
 * are absent and the sweep falls back to the session/running-ryuk rule.
 */
import { readFileSync } from "node:fs";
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
const LABEL_TEST_OWNER_PID = "tackui.test-pid";
const LABEL_TEST_OWNER_START = "tackui.test-pid-start";

/** `/proc/<pid>/stat` field 22 (starttime) is index 19 after field 3 (`state`). */
const STAT_STARTTIME_INDEX = 22 - 3;

/** Read a file, returning undefined on any error. */
function tryReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The kernel's per-boot identity from sysfs, or undefined. Unlike
 * `btime` — which a wall-clock step moves (`settimeofday` changes the
 * value `getboottime64` derives at read time) — this is stable for the
 * whole boot, so a live owner cannot look dead after an NTP step.
 * Cached: it cannot change without a reboot, which ends this process.
 */
let cachedBootIdentity: string | undefined;
function readBootIdentity(): string | undefined {
  if (cachedBootIdentity !== undefined) return cachedBootIdentity;
  const id = tryReadFile("/proc/sys/kernel/random/boot_id")?.trim();
  // boot_id is a UUID; reject whitespace/colons so it can't break the
  // `boot:startTicks` token shape.
  if (!id || /[\s:]/.test(id)) return undefined;
  cachedBootIdentity = id;
  return id;
}

/**
 * The `${bootId}:${startTicks}` identity token in a `/proc/<pid>/stat`
 * line, or undefined when the line cannot be parsed. Slice after the LAST
 * `)` because the comm field can itself contain spaces and parentheses;
 * field 22 (starttime, clock ticks) is then index 19 of the remainder.
 * No Hz conversion: both sides of a comparison read the same raw ticks.
 */
function startTokenFromStat(
  stat: string,
  bootIdentity: string,
): string | undefined {
  const commEnd = stat.lastIndexOf(")");
  if (commEnd < 0) return undefined;
  const startTicks = stat.slice(commEnd + 1).trim().split(" ")[
    STAT_STARTTIME_INDEX
  ];
  if (!startTicks || !/^\d+$/.test(startTicks)) return undefined;
  return `${bootIdentity}:${startTicks}`;
}

/**
 * Labels identifying this test process as the container's owner, or {}
 * where the platform cannot provide a stable identity (non-Linux).
 *
 * Read `/proc/${process.pid}/stat` — explicitly the process pid, never
 * `/proc/self/stat`: under worker threads `/proc/self` is the thread tid and
 * its starttime differs from the process's, which would make the container
 * look owned by a process that dies with the thread. Pairing the per-boot
 * identity with the process's start ticks yields a token PID reuse cannot
 * collide with.
 */
export function ownerLabels(): Record<string, string> {
  if (process.platform !== "linux") return {};
  const bootIdentity = readBootIdentity();
  const stat = tryReadFile(`/proc/${process.pid}/stat`);
  if (bootIdentity === undefined || stat === undefined) return {};
  const token = startTokenFromStat(stat, bootIdentity);
  if (!token) return {};
  return {
    [LABEL_TEST_OWNER_PID]: String(process.pid),
    [LABEL_TEST_OWNER_START]: token,
  };
}

/** Resolves who owns a container: `true`/`false` when provable, `undefined`
 *  where the platform cannot tell. */
export type OwnerProbe = (
  pid: number,
  startToken: string,
) => boolean | undefined;

/**
 * Is the process that owns a container still the SAME process (not a
 * recycled pid)? `true`/`false` are proven answers; `undefined` means this
 * platform cannot tell (non-Linux — the caller falls back to the ryuk
 * rule). Fail toward protecting the container: only a missing
 * `/proc/<pid>/stat` (ENOENT), or an unreaped zombie that cannot own
 * cleanup, proves death; any other read error, parse failure, or
 * malformed token returns `true` rather than guess.
 */
export function ownerProcessAlive(
  pid: number,
  startToken: string,
): boolean | undefined {
  if (process.platform !== "linux") return undefined;
  if (!/^[^:\s]+:\d+$/.test(startToken)) return true;
  // Probe procfs BEFORE trusting ENOENT: if the boot identity is
  // unreadable, `/proc` is not mounted/readable and every pid would look
  // absent — a whole-procfs failure must not sweep every container.
  const bootIdentity = readBootIdentity();
  if (bootIdentity === undefined) return true;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? false : true;
  }
  // A zombie keeps its starttime until its parent reaps it, but it can
  // never own cleanup: treat it as dead.
  const commEnd = stat.lastIndexOf(")");
  if (commEnd < 0) return true;
  if (stat.slice(commEnd + 1).trim().split(" ")[0] === "Z") return false;
  const current = startTokenFromStat(stat, bootIdentity);
  if (!current) return true;
  return current === startToken;
}

/** A positive integer pid from the label, or undefined when malformed. */
function parseOwnerPid(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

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
 * before it could reap its session. On Linux the primary liveness signal is
 * the container's owner labels: pid + process start token. A live owner pid
 * protects its containers regardless of ryuk state (a session whose ryuk
 * was killed while Node still lives is safe), and a provably dead owner
 * (pid gone, or the pid was reused — token mismatch) makes the container
 * eligible even when a wedged ryuk still runs for its session. Containers
 * without owner labels (all pre-#585 containers, and every platform without
 * `/proc`) fall back to the ryuk rule: a RUNNING ryuk with the same
 * session-id protects the session. That fallback still has both blind spots
 * on macOS. Non-testcontainers are never touched. Best-effort: failures are
 * logged and the sweep continues.
 */
export async function sweepOrphanedTestcontainers(
  client: SweepClient,
  now: number,
  probe: OwnerProbe = ownerProcessAlive,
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

    const ownerPid = parseOwnerPid(labels[LABEL_TEST_OWNER_PID]);
    const ownerStart = labels[LABEL_TEST_OWNER_START];
    if (ownerPid !== undefined && ownerStart) {
      const alive = probe(ownerPid, ownerStart);
      if (alive === true) return false; // live owner always protects
      if (alive === false) return true; // provably dead — even under a wedged ryuk
      // Unknown platform: fall through to the ryuk rule.
    }

    const sessionId = labels[LABEL_TESTCONTAINERS_SESSION_ID];
    return !sessionId || !liveRyukSessions.has(sessionId);
  });

  // The cap is the only bound: at most 25 force-removes run before this
  // file's container starts in the first real-PG `beforeEach` — well under
  // the 60s `hookTimeout` because force-remove does not stop first. Re-check
  // that budget if SWEEP_MAX_REMOVALS is ever raised.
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
        const c = await new PostgreSqlContainer("postgres:16-alpine")
          .withLabels(ownerLabels())
          .start();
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

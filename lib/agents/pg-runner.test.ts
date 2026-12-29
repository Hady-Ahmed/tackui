import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import { EventType, type ActivitySnapshotEvent, type BaseEvent, type Message, type RunFinishedEvent, type RunStartedEvent, type ToolCallEndEvent, type ToolCallStartEvent } from "@ag-ui/core";
import { verifyEvents, type AbstractAgent } from "@ag-ui/client";
import { from, ReplaySubject, Subject } from "rxjs";
import {
  PostgresAgentRunner,
  redactReservedContext,
  redactReservedEvent,
  reservedDepKeysForRun,
} from "./pg-runner";
import { runWithUser, runWithRunnerContext, type RequestUser } from "@/lib/auth/request-context";
import {
  query,
  withTransaction,
  setTestDb,
  getPoolOrTestClient,
  type PgClient,
} from "@/lib/db/pg";
import { runMigrations } from "@/lib/db/migrate";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { TEXT_LIMIT } from "@/lib/log/error";
import { createMission } from "@/lib/missions/store";
import { attachmentPart } from "@/lib/attachments/parts";
import { DIRECT_CHAT_ID } from "./direct-chat";
import { CHAT_APPROVAL_ACTIVITY } from "./chat-approval";
import {
  AGENT_ATTACHMENT_TOO_LARGE_MESSAGE,
  AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE,
  AGENT_ENDPOINT_UNREACHABLE_MESSAGE,
} from "./run-failure-copy";

const user1: RequestUser = {
  id: "user-1",
  role: "user",
  name: "Alice",
  email: "a@test.com",
  orgId: "org-1",
};
const user2: RequestUser = {
  id: "user-2",
  role: "user",
  name: "Bob",
  email: "b@test.com",
  orgId: "org-1",
};
// A DIFFERENT org — the cross-tenant isolation tests' attacker/outsider.
const user3: RequestUser = {
  id: "user-3",
  role: "user",
  name: "Carol",
  email: "c@test.com",
  orgId: "org-2",
};

// Cache access helper — the sync LocalThreadEndpointRunner methods read
// from private in-memory Maps. Tests need to seed these directly to
// exercise the sync read paths (production code seeds them via
// captureThreadData / startConnect / refreshCacheFromDB).
interface CacheAccessors {
  threadCache: Map<string, { id: string; name: string | null; agentId: string; organizationId: string; createdById: string; archived: boolean; createdAt: string; updatedAt: string }>;
  messageCache: Map<string, Message[]>;
  eventsCache: Map<string, BaseEvent[]>;
}
function caches(runner: PostgresAgentRunner): CacheAccessors {
  return runner as unknown as CacheAccessors;
}

function makeRunner() {
  return new PostgresAgentRunner();
}

// Seed a thread directly into the cache (bypasses the async DB path).
// Tests that need DB state (e.g. deleteThread's DB delete) also seed PG.
async function seedThreadCache(
  runner: PostgresAgentRunner,
  threadId: string,
  agentId: string,
  title: string,
  userId: string | null,
  orgId = "org-1",
) {
  const nowIso = new Date().toISOString();
  caches(runner).threadCache.set(threadId, {
    id: threadId,
    name: title,
    agentId,
    organizationId: orgId,
    createdById: userId ?? "",
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
}

// Seed a thread in BOTH the cache and PG (for tests that exercise the
// DB-write paths like deleteThread, renameThread).
async function seedThread(
  runner: PostgresAgentRunner,
  threadId: string,
  agentId: string,
  title: string,
  userId: string | null,
) {
  await seedThreadCache(runner, threadId, agentId, title, userId);
  await query(
    `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (thread_id) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       title = EXCLUDED.title,
       user_id = EXCLUDED.user_id,
       org_id = EXCLUDED.org_id`,
    [threadId, agentId, title, userId, "org-1"],
  );
  await query(
    `INSERT INTO agent_runs (thread_id, run_id, parent_run_id, events, input, version)
     VALUES ($1, $2, NULL, $3::jsonb, $4::jsonb, 1)`,
    [threadId, `run-${threadId}`, JSON.stringify([]), JSON.stringify({})],
  );
}

beforeEach(async () => {
  await runMigrations();
  // Clear PG state for the next test. We do this directly via awaited
  // deletes — runner.clearThreads() is a deliberate no-op (#99) and won't
  // isolate state between tests — to ensure PG is clean before the test
  // starts.
  await query("DELETE FROM agent_runs");
  await query("DELETE FROM run_state");
  await query("DELETE FROM thread_messages");
  await query("DELETE FROM thread_metadata");
  await query("DELETE FROM deleted_threads");
});

describe("PostgresAgentRunner — thread scoping (cache-based listThreads)", () => {
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // Wait for the constructor's fire-and-forget refreshCacheFromDB() to
    // finish. Without this, the refresh could fire AFTER test seeding and
    // overwrite the cache with stale (empty) data. No runner.clearThreads()
    // here — it's a deliberate no-op (#99) and won't isolate state between
    // tests, so fixtures wipe PG directly via awaited query() (see the
    // stop-first suite's beforeEach for the #97 flake history behind that
    // pattern).
    await runner.awaitRefreshed();
  });

  describe("listThreads", () => {
    it("returns only threads belonging to the current user via ALS", () => {
      seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
      seedThreadCache(runner, "t2", "agent-a", "Bob's chat", user2.id);

      const threads = runWithUser(user1, () => runner.listThreads());
      expect(threads).toHaveLength(1);
      expect(threads[0].id).toBe("t1");
      expect(threads[0].createdById).toBe(user1.id);
    });

    it("returns all threads when no ALS context is set", () => {
      seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
      seedThreadCache(runner, "t2", "agent-a", "Bob's chat", user2.id);

      const threads = runner.listThreads();
      expect(threads).toHaveLength(2);
    });

    it("returns threads with empty createdById for org members (org-shared legacy rows)", () => {
      // Legacy rows with no recorded owner are org-shared (org-mate
      // semantics, same rule deleteThread applies) — but only within the
      // RIGHT org: the org match is exact.
      seedThreadCache(runner, "t1", "agent-a", "Legacy chat", null);
      seedThreadCache(runner, "t2", "agent-a", "Alice's chat", user1.id);

      const threads = runWithUser(user1, () => runner.listThreads());
      expect(threads).toHaveLength(2);
    });

    it("hides empty-org metadata rows from every authenticated user (the cross-tenant leak)", () => {
      // Rows written with NO org must not pass the filter for every
      // org — the empty tolerance widened the org boundary to everyone.
      seedThreadCache(runner, "t1", "agent-a", "Orphaned chat", null, "");
      const threads = runWithUser(user1, () => runner.listThreads());
      expect(threads).toHaveLength(0);
    });

    it("isolates orgs from each other", () => {
      seedThreadCache(runner, "t1", "agent-a", "Org-1 chat", user1.id);
      seedThreadCache(runner, "t2", "agent-a", "Org-2 chat", user3.id, "org-2");

      const org1Threads = runWithUser(user1, () => runner.listThreads());
      const org2Threads = runWithUser(user3, () => runner.listThreads());
      expect(org1Threads.map((t) => t.id)).toEqual(["t1"]);
      expect(org2Threads.map((t) => t.id)).toEqual(["t2"]);
    });

    it("isolates owners within the same org", () => {
      seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
      seedThreadCache(runner, "t2", "agent-a", "Bob's chat", user2.id);

      const aliceThreads = runWithUser(user1, () => runner.listThreads());
      const bobThreads = runWithUser(user2, () => runner.listThreads());

      expect(aliceThreads).toHaveLength(1);
      expect(aliceThreads[0].id).toBe("t1");
      expect(bobThreads).toHaveLength(1);
      expect(bobThreads[0].id).toBe("t2");
    });
  });

  describe("isThreadAccessible (runtime v2 pre-run ownership gate)", () => {
    // The runtime calls this with the identifyUser-derived owner and
    // refuses the run with an HTTP error on false. It must mirror the
    // run()'s PG-backed verdict for cache-visible threads, stay
    // permissive on cache misses (creatable), and fail closed when the
    // scope's ownerId disagrees with the ALS identity. Inert on runtime
    // 1.65 (the handler never calls it) — this gate ships for 1.84,
    // where it pairs with the route's identifyUser to re-open the
    // thread LIST route (the sidebar's data source).
    it("allows the owner's own thread", () => {
      seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
      expect(
        runWithUser(user1, () => runner.isThreadAccessible("t1", { ownerId: user1.id })),
      ).toBe(true);
    });

    it("denies a same-org user's foreign thread", () => {
      seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
      expect(
        runWithUser(user2, () => runner.isThreadAccessible("t1", { ownerId: user2.id })),
      ).toBe(false);
    });

    it("denies a cross-org user even when the thread has no recorded owner", () => {
      seedThreadCache(runner, "t1", "agent-a", "Legacy chat", null);
      expect(
        runWithUser(user3, () => runner.isThreadAccessible("t1", { ownerId: user3.id })),
      ).toBe(false);
    });

    it("treats a cache miss as creatable (InMemory canClaim semantics)", () => {
      // The deeper PG-backed check in run() remains the authority for
      // unknown ids — this must not pre-empt it with a denial.
      expect(
        runWithUser(user1, () =>
          runner.isThreadAccessible("never-seen-thread", { ownerId: user1.id }),
        ),
      ).toBe(true);
    });

    it("fails closed when scope.ownerId disagrees with the ALS identity", () => {
      // A mismatch means the request escaped the wrapper that stamps the
      // request context — not an access question, a broken request.
      seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
      expect(
        runWithUser(
          user1,
          () => runner.isThreadAccessible("t1", { ownerId: "someone-else" }),
        ),
      ).toBe(false);
    });

    it("is permissive without an ALS context (direct runner callers)", () => {
      seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
      expect(runner.isThreadAccessible("t1", { ownerId: user1.id })).toBe(true);
    });
  });

  describe("deleteThread", () => {
    it("allows owner to delete their thread", async () => {
      await seedThread(runner, "t1", "agent-a", "Alice's chat", user1.id);

      const ok = await runWithUser(user1, () => runner.deleteThread("t1"));
      expect(ok).toBe(true);
      // Cache should be cleared.
      expect(runner.listThreads()).toHaveLength(0);
    });

    it("prevents non-owner from deleting via ALS", async () => {
      await seedThread(runner, "t1", "agent-a", "Alice's chat", user1.id);

      const ok = await runWithUser(user2, () => runner.deleteThread("t1"));
      expect(ok).toBe(false);
      // Cache should be unchanged.
      expect(runner.listThreads()).toHaveLength(1);
    });

    it("prevents non-owner from deleting via explicit userId param", async () => {
      await seedThread(runner, "t1", "agent-a", "Alice's chat", user1.id);

      const ok = await runner.deleteThread("t1", user2.id, "org-1");
      expect(ok).toBe(false);
    });

    it("allows deletion of legacy threads (null user_id → createdById=''", async () => {
      await seedThread(runner, "t1", "agent-a", "Legacy chat", null);

      const ok = await runner.deleteThread("t1", user1.id, "org-1");
      expect(ok).toBe(true);
    });

    it("allows deletion without user context (backwards compat)", async () => {
      await seedThread(runner, "t1", "agent-a", "Chat", user1.id);

      const ok = await runner.deleteThread("t1");
      expect(ok).toBe(true);
    });

    it("removes rows from all 4 PG tables + clears cache", async () => {
      await seedThread(runner, "t1", "agent-a", "Chat", user1.id);
      await query(
        `INSERT INTO thread_messages (thread_id, messages)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (thread_id) DO NOTHING`,
        ["t1", JSON.stringify([{ id: "m1", role: "user", content: "hi" }])],
      );

      const ok = await runner.deleteThread("t1", user1.id, "org-1");
      expect(ok).toBe(true);

      const ar = await query("SELECT count(*)::int as c FROM agent_runs WHERE thread_id = $1", ["t1"]);
      const tm = await query("SELECT count(*)::int as c FROM thread_messages WHERE thread_id = $1", ["t1"]);
      const tmeta = await query("SELECT count(*)::int as c FROM thread_metadata WHERE thread_id = $1", ["t1"]);
      const rs = await query("SELECT count(*)::int as c FROM run_state WHERE thread_id = $1", ["t1"]);
      expect(ar.rows[0].c).toBe(0);
      expect(tm.rows[0].c).toBe(0);
      expect(tmeta.rows[0].c).toBe(0);
      expect(rs.rows[0].c).toBe(0);
      // Cache cleared too.
      expect(runner.listThreads()).toHaveLength(0);
    });

    it("returns false when thread is not in cache (not visible to this process)", async () => {
      // Thread exists in PG but not in this process's cache — e.g. created
      // on another instance. deleteThread's ownership check reads cache
      // first, returns false. Documented in pg-runner.ts class doc.
      await query(
        `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id)
         VALUES ($1, $2, $3, $4, $5)`,
        ["t-ghost", "agent-a", "Ghost", user1.id, "org-1"],
      );

      const ok = await runner.deleteThread("t-ghost", user1.id);
      expect(ok).toBe(false);
    });
  });

  describe("renameThread", () => {
    it("allows owner to rename their thread", async () => {
      await seedThread(runner, "t1", "agent-a", "Old title", user1.id);

      const ok = await runner.renameThread("t1", "New title", user1.id, "org-1");
      expect(ok).toBe(true);

      // Cache should reflect the new name.
      const threads = runner.listThreads();
      expect(threads[0].name).toBe("New title");

      // PG should too.
      const row = await query<{ title: string }>(
        `SELECT title FROM thread_metadata WHERE thread_id = $1`,
        ["t1"],
      );
      expect(row.rows[0].title).toBe("New title");
    });

    it("prevents non-owner from renaming", async () => {
      await seedThread(runner, "t1", "agent-a", "Alice's chat", user1.id);

      const ok = await runner.renameThread("t1", "Hacked", user2.id, "org-1");
      expect(ok).toBe(false);
      expect(runner.listThreads()[0].name).toBe("Alice's chat");
    });

    it("allows renaming legacy threads (null user_id)", async () => {
      await seedThread(runner, "t1", "agent-a", "Legacy", null);

      const ok = await runner.renameThread("t1", "Renamed", user1.id, "org-1");
      expect(ok).toBe(true);
    });

    it("allows renaming without user context (backwards compat)", async () => {
      await seedThread(runner, "t1", "agent-a", "Old title", user1.id);

      const ok = await runner.renameThread("t1", "New title");
      expect(ok).toBe(true);
    });
  });
});

describe("PostgresAgentRunner — thread reads + stop (cross-tenant IDOR guards)", () => {
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99) and
    // won't isolate state between tests, so fixtures wipe PG directly via
    // awaited query() (see the stop-first suite's beforeEach for the #97
    // flake history behind that pattern).
    await runner.awaitRefreshed();
  });

  it("hides another org's cached messages/events/state from a member of a different org", async () => {
    seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
    caches(runner).messageCache.set("t1", [
      { id: "m1", role: "user", content: "the launch keys are under the mat" },
    ]);
    caches(runner).eventsCache.set("t1", [
      { type: EventType.STATE_SNAPSHOT, snapshot: { apiKey: "sk-internal" } } as BaseEvent,
    ]);

    const carol = runWithUser(user3, () => ({
      messages: runner.getThreadMessages("t1"),
      events: runner.getThreadEvents("t1"),
      state: runner.getThreadState("t1"),
    }));
    // Empty/null — indistinguishable from an unknown thread id. Nothing
    // about another org's thread may cross the boundary, even though the
    // process cache holds it.
    expect(carol.messages).toEqual([]);
    expect(carol.events).toEqual([]);
    expect(carol.state).toBeNull();
  });

  it("allows direct chat reads and mutations only for its owner across workspaces", async () => {
    const ownerAway = { ...user1, orgId: user3.orgId };
    await seedThread(runner, "personal", DIRECT_CHAT_ID, "Private chat", user1.id);
    caches(runner).messageCache.set("personal", [{ id: "m1", role: "user", content: "hello" }]);
    caches(runner).eventsCache.set("personal", [
      { type: EventType.STATE_SNAPSHOT, snapshot: { model: "selected" } } as BaseEvent,
    ]);

    expect(runWithUser(ownerAway, () => runner.getThreadMessages("personal"))).toHaveLength(1);
    expect(runWithUser(ownerAway, () => runner.getThreadState("personal"))).toEqual({ model: "selected" });
    expect(runWithUser(ownerAway, () => runner.isThreadAccessible("personal"))).toBe(true);
    expect(await runner.renameThread("personal", "Updated", ownerAway.id, ownerAway.orgId)).toBe(true);

    for (const viewer of [user2, user3, { ...user2, role: "admin" }]) {
      expect(runWithUser(viewer, () => runner.getThreadMessages("personal"))).toEqual([]);
      expect(runWithUser(viewer, () => runner.getThreadEvents("personal"))).toEqual([]);
      expect(runWithUser(viewer, () => runner.isThreadAccessible("personal"))).toBe(false);
      expect(await runner.renameThread("personal", "Hidden", viewer.id, viewer.orgId)).toBe(false);
      expect(await runner.deleteThread("personal", viewer.id, viewer.orgId)).toBe(false);
    }
    expect(await runner.deleteThread("personal")).toBe(false);
    expect(await runner.deleteThread("personal", ownerAway.id, ownerAway.orgId)).toBe(true);
  });

  it("serves the owner their own thread", async () => {
    seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
    caches(runner).messageCache.set("t1", [
      { id: "m1", role: "user", content: "hello" },
    ]);
    const messages = runWithUser(user1, () => runner.getThreadMessages("t1"));
    expect(messages).toHaveLength(1);
  });

  it("serves org-mates an ownerless (legacy) thread in their own org", () => {
    seedThreadCache(runner, "t1", "agent-a", "Legacy chat", null);
    caches(runner).messageCache.set("t1", [
      { id: "m1", role: "user", content: "org-shared" },
    ]);
    const messages = runWithUser(user2, () => runner.getThreadMessages("t1"));
    expect(messages).toHaveLength(1);
  });

  it("refuses to stop another org's in-flight run", async () => {
    seedThreadCache(runner, "t1", "agent-a", "Alice's chat", user1.id);
    const stopped = await runWithUser(user3, () => runner.stop({ threadId: "t1" }));
    expect(stopped).toBe(false);
  });

  it("refuses to delete another org's thread (the row survives)", async () => {
    await seedThread(runner, "t1", "agent-a", "Alice's chat", user1.id);
    const deleted = await runWithUser(user3, () => runner.deleteThread("t1"));
    expect(deleted).toBe(false);
    const row = await query(`SELECT thread_id FROM thread_metadata WHERE thread_id = $1`, ["t1"]);
    expect(row.rows).toHaveLength(1);
  });
});

describe("PostgresAgentRunner — connect() smart replay", () => {
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99) and
    // won't isolate state between tests, so fixtures wipe PG directly via
    // awaited query() (see the stop-first suite's beforeEach for the #97
    // flake history behind that pattern).
    await runner.awaitRefreshed();
  });

  // These can only run against REAL Postgres — pg-mem's parser doesn't
  // support `WITH RECURSIVE` (and can't do cross-statement ROLLBACK). A
  // testcontainers Postgres is swapped in for this suite (Docker
  // required — the daemon is up in dev; without it the suite SKIPS with a
  // note instead of failing, keeping the suite green everywhere). The
  // connect() smart-replay logic (RUN_ERROR filtering, STATE_*
  // preservation, live-bridging) is exercised end-to-end by the manual
  // smoke test in docs/agent-registry.md.
  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  it("replays events from agent_runs, filtering out RUN_ERROR", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const eventsWithErr: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-err" } as unknown as BaseEvent,
      { type: EventType.RUN_ERROR, message: "backend unreachable" } as unknown as BaseEvent,
    ];
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, events, input, version)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 1)`,
      ["t-err", "run-err", JSON.stringify(eventsWithErr), JSON.stringify({})],
    );

    const obs = runner.connect({ threadId: "t-err" });
    const received: BaseEvent[] = [];
    await new Promise<void>((resolve) => {
      obs.subscribe({
        next: (e) => received.push(e),
        complete: () => resolve(),
        error: () => resolve(),
      });
    });

    expect(received.find((e) => e.type === EventType.RUN_ERROR)).toBeUndefined();
  });

  it("preserves STATE_* events (intermediate events not lost)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const eventsWithState: BaseEvent[] = [
      { type: EventType.STATE_SNAPSHOT, snapshot: { step: 1 } } as unknown as BaseEvent,
    ];
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, events, input, version)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 1)`,
      ["t-state", "run-state", JSON.stringify(eventsWithState), JSON.stringify({})],
    );

    const obs = runner.connect({ threadId: "t-state" });
    const received: BaseEvent[] = [];
    await new Promise<void>((resolve) => {
      obs.subscribe({
        next: (e) => received.push(e),
        complete: () => resolve(),
        error: () => resolve(),
      });
    });

    expect(received.some((e) => e.type === EventType.STATE_SNAPSHOT)).toBe(true);
  });

  it("completes immediately (no live-bridging) when no run is in flight", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, events, input, version)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 1)`,
      ["t-done", "run-done", JSON.stringify([]), JSON.stringify({})],
    );

    const obs = runner.connect({ threadId: "t-done" });
    let completed = false;
    await new Promise<void>((resolve) => {
      obs.subscribe({
        complete: () => {
          completed = true;
          resolve();
        },
        error: () => resolve(),
      });
    });
    expect(completed).toBe(true);
  });

  it("never clobbers an events cache holding a run the DB snapshot lacks", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The capture-vs-connect invariant behind cacheHoldsRunOutsideSnapshot:
    // a run's storeRun merge can land in eventsCache AFTER a concurrent
    // connect() read its historic snapshot — the snapshot then cannot cover
    // that run. Overwriting the cache with the snapshot-shaped replay would
    // regress the sync readers (getThreadEvents/getThreadState) to pre-run
    // history until the next write on the thread. Simulated deterministically:
    // the cache is seeded the way storeRun's read-through merge leaves it
    // (run-1 from PG plus the freshly merged run-2), while PG itself holds
    // only run-1 — exactly the (cache, snapshot) pair the guard arbitrates.
    const run1Events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-cache-guard", runId: "run-1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-cache-guard", runId: "run-1" } as unknown as BaseEvent,
    ];
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, events, input, version)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 1)`,
      ["t-cache-guard", "run-1", JSON.stringify(run1Events), JSON.stringify({})],
    );
    caches(runner).eventsCache.set("t-cache-guard", [
      ...run1Events,
      { type: EventType.RUN_STARTED, threadId: "t-cache-guard", runId: "run-2" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-cache-guard", runId: "run-2" } as unknown as BaseEvent,
    ]);

    const received: BaseEvent[] = [];
    await new Promise<void>((resolve) => {
      runner.connect({ threadId: "t-cache-guard" }).subscribe({
        next: (e) => received.push(e),
        complete: () => resolve(),
        error: () => resolve(),
      });
    });

    // The replay covers the snapshot only — run-2 is not in PG.
    expect(
      received.some(
        (e) =>
          e.type === EventType.RUN_STARTED &&
          (e as { runId?: string }).runId === "run-2",
      ),
    ).toBe(false);
    // The cache keeps the fresher merge: run-2 must survive the connect.
    expect(
      caches(runner)
        .eventsCache.get("t-cache-guard")!
        .some(
          (e) =>
            e.type === EventType.RUN_STARTED &&
            (e as { runId?: string }).runId === "run-2",
        ),
    ).toBe(true);
  });

  // Collect the full replay of a connect() — the subscription pattern the
  // tests above inline, factored out for the replay-shaping suite below.
  function collectReplay(threadId: string): Promise<BaseEvent[]> {
    return new Promise((resolve) => {
      const received: BaseEvent[] = [];
      runner.connect({ threadId }).subscribe({
        next: (e) => received.push(e),
        complete: () => resolve(received),
        error: () => resolve(received),
      });
    });
  }

  function insertRun(
    threadId: string,
    runId: string,
    events: BaseEvent[],
    parentRunId: string | null = null,
    input: object = {},
  ): Promise<unknown> {
    return query(
      `INSERT INTO agent_runs (thread_id, run_id, parent_run_id, events, input, version)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, 1)`,
      [threadId, runId, parentRunId, JSON.stringify(events), JSON.stringify(input)],
    );
  }

  it("replays a saved approval decision from before receipt events were stored", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const threadId = "t-approval";
    const start = (runId: string): RunStartedEvent => ({ type: EventType.RUN_STARTED, threadId, runId });
    const finish = (runId: string): RunFinishedEvent => ({ type: EventType.RUN_FINISHED, threadId, runId });
    const pending: RunFinishedEvent = {
      ...finish("pending"),
      outcome: { type: "interrupt", interrupts: [{ id: "announcement", reason: "Send the announcement?" }] },
    };
    await insertRun(threadId, "pending", [start("pending"), pending]);
    await insertRun(threadId, "continued", [start("continued"), finish("continued")], "pending", {
      threadId, runId: "continued", resume: [{ interruptId: "announcement", status: "resolved", payload: { approved: true } }],
    });

    const replay = await collectReplay(threadId);
    expect(replay.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED, EventType.RUN_FINISHED, EventType.RUN_STARTED, EventType.ACTIVITY_SNAPSHOT, EventType.RUN_FINISHED,
    ]);
    expect(replay[3]).toMatchObject({
      activityType: CHAT_APPROVAL_ACTIVITY, content: { title: "Send the announcement?", approved: true },
    });
  });

  it("restores a denied tool result from older runs with a saved receipt", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const threadId = "t-denied-tool";
    const start = (runId: string): RunStartedEvent => ({ type: EventType.RUN_STARTED, threadId, runId });
    const finish = (runId: string): RunFinishedEvent => ({ type: EventType.RUN_FINISHED, threadId, runId });
    const toolCallId = "read-notion";
    const prompt = { id: "approval", toolCallId, reason: "Run NOTION_GET_PAGE_MARKDOWN?" };
    const opened: ToolCallStartEvent = { type: EventType.TOOL_CALL_START, toolCallId, toolCallName: "request_app_action" };
    const ended: ToolCallEndEvent = { type: EventType.TOOL_CALL_END, toolCallId };
    const pending: RunFinishedEvent = { ...finish("pending"), outcome: { type: "interrupt", interrupts: [prompt] } };
    await insertRun(threadId, "pending", [start("pending"), opened, ended, pending]);
    expect((await collectReplay(threadId)).filter((event) => event.type === EventType.TOOL_CALL_RESULT)).toEqual([]);

    const receipt: ActivitySnapshotEvent = {
      type: EventType.ACTIVITY_SNAPSHOT, messageId: "tackui.approval-decision:denied:0",
      activityType: CHAT_APPROVAL_ACTIVITY, content: { approved: false, title: prompt.reason },
    };
    await insertRun(threadId, "denied", [start("denied"), receipt, finish("denied")], "pending", {
      threadId, runId: "denied", resume: [{ interruptId: prompt.id, status: "resolved", payload: { approved: false } }],
    });

    const replay = await collectReplay(threadId);
    expect(replay.filter((event) => event.type === EventType.ACTIVITY_SNAPSHOT)).toHaveLength(1);
    expect(replay.filter((event) => event.type === EventType.TOOL_CALL_RESULT)).toMatchObject([
      { toolCallId, content: "This action was denied." },
    ]);
    expect(await verifierRejection(replay)).toBeNull();
  });

  it("replay drops stray events recorded after a run's terminal event", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A backend that keeps recording after its terminal (a duplicate
    // RUN_FINISHED, trailing message traffic) poisons the replay: the
    // verifier rejects every event except RUN_STARTED (and RUN_ERROR,
    // which replay filters) after a RUN_FINISHED ("The run has already
    // finished with 'RUN_FINISHED'"). The stray tail
    // must not be re-emitted on reconnect.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-stray", runId: "run-stray" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "hello" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-stray", runId: "run-stray" } as unknown as BaseEvent,
      // Stray bookkeeping recorded after the terminal:
      { type: EventType.TEXT_MESSAGE_START, messageId: "m-stray", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-stray" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-stray", runId: "run-stray" } as unknown as BaseEvent,
    ];
    await insertRun("t-stray", "run-stray", events);

    const received = await collectReplay("t-stray");

    expect(received.filter((e) => e.type === EventType.RUN_FINISHED)).toHaveLength(1);
    expect(
      received.some((e) => (e as { messageId?: string }).messageId === "m-stray"),
    ).toBe(false);
    // The legitimate message survived, and the stream ends at the terminal.
    expect(
      received.some(
        (e) =>
          e.type === EventType.TEXT_MESSAGE_CONTENT &&
          (e as { delta?: string }).delta === "hello",
      ),
    ).toBe(true);
    expect(received[received.length - 1]?.type).toBe(EventType.RUN_FINISHED);
  });

  it("replay preserves a run that legitimately starts after a finished one", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // RUN_FINISHED → RUN_STARTED is the NORMAL multi-run shape — the
    // stop-at-terminal cut is scoped to the run that ended, never to the
    // whole history. A naive "truncate at the first terminal event" would
    // drop run-b entirely.
    const runA: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-two-runs", runId: "run-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m-a", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m-a", delta: "first" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-a" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-two-runs", runId: "run-a" } as unknown as BaseEvent,
    ];
    const runB: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-two-runs", runId: "run-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m-b", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m-b", delta: "second" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-b" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-two-runs", runId: "run-b" } as unknown as BaseEvent,
    ];
    await insertRun("t-two-runs", "run-a", runA);
    // The two awaited inserts run in separate transactions, so each gets
    // a distinct created_at — that's what pins run-b after run-a under
    // getHistoricRuns' ORDER BY created_at.
    await insertRun("t-two-runs", "run-b", runB, "run-a");

    const received = await collectReplay("t-two-runs");
    const runIdOf = (e: BaseEvent) => (e as { runId?: string }).runId;
    const idxOf = (type: EventType, runId: string) =>
      received.findIndex((e) => e.type === type && runIdOf(e) === runId);

    expect(received.filter((e) => e.type === EventType.RUN_STARTED).map(runIdOf)).toEqual([
      "run-a",
      "run-b",
    ]);
    expect(received.filter((e) => e.type === EventType.RUN_FINISHED).map(runIdOf)).toEqual([
      "run-a",
      "run-b",
    ]);
    expect(received.some((e) => (e as { delta?: string }).delta === "first")).toBe(true);
    expect(received.some((e) => (e as { delta?: string }).delta === "second")).toBe(true);
    expect(idxOf(EventType.RUN_STARTED, "run-a")).toBeLessThan(idxOf(EventType.RUN_FINISHED, "run-a"));
    expect(idxOf(EventType.RUN_FINISHED, "run-a")).toBeLessThan(idxOf(EventType.RUN_STARTED, "run-b"));
    expect(idxOf(EventType.RUN_STARTED, "run-b")).toBeLessThan(idxOf(EventType.RUN_FINISHED, "run-b"));
  });

  it("replay includes a run persisted immediately before the connect (no settle window)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // #66 item 2: the pre-launch review premised a `now() - interval
    // '5 seconds'` grace/settle window in the historic read that could
    // exclude events persisted inside it, truncating the replay tail on
    // reconnect. getHistoricRuns carries no time filter — every persisted
    // run replays, however recently it was written — so silent truncation
    // via a settle window is impossible by construction. This pins it:
    // the fixture is committed in the statement immediately preceding
    // connect() (age ≈ 0 — inside any settle window a regression would
    // reintroduce) and the FULL event list must come back in order.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-tail-pin", runId: "run-tail-pin" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "tail content" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-tail-pin", runId: "run-tail-pin" } as unknown as BaseEvent,
    ];
    await insertRun("t-tail-pin", "run-tail-pin", events);

    const received = await collectReplay("t-tail-pin");

    expect(received.map((e) => e.type)).toEqual(events.map((e) => e.type));
    expect(
      received.some(
        (e) =>
          e.type === EventType.TEXT_MESSAGE_CONTENT &&
          (e as { delta?: string }).delta === "tail content",
      ),
    ).toBe(true);
  });

  it("replay closes a REASONING_* sequence an errored run left open, before the next run", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // agno backends can leave a reasoning block open on exception paths —
    // finalizeRunEvents only tracks TEXT_MESSAGE_*/TOOL_CALL_*, so nothing
    // else closes REASONING_*. The replay's synthetic terminator must close
    // the open block (message end, then block end) before the retry's
    // RUN_STARTED, or the reconnect shows a dangling reasoning sequence.
    const runErr: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-reason", runId: "run-err" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "block-1" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "msg-1", role: "reasoning" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "msg-1", delta: "thinking…" } as unknown as BaseEvent,
      { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
    ];
    const runOk: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-reason", runId: "run-ok" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m-ok", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m-ok", delta: "answer" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-ok" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-reason", runId: "run-ok" } as unknown as BaseEvent,
    ];
    await insertRun("t-reason", "run-err", runErr);
    await insertRun("t-reason", "run-ok", runOk, "run-err");

    const received = await collectReplay("t-reason");
    const idxOf = (predicate: (e: BaseEvent) => boolean) => received.findIndex(predicate);
    const withId = (type: EventType, id: string) => (e: BaseEvent) =>
      e.type === type &&
      ((e as { messageId?: string }).messageId === id ||
        (e as { runId?: string }).runId === id);

    const msgEndIdx = idxOf(withId(EventType.REASONING_MESSAGE_END, "msg-1"));
    const blockEndIdx = idxOf(withId(EventType.REASONING_END, "block-1"));
    const synthFinishIdx = idxOf(withId(EventType.RUN_FINISHED, "run-err"));
    const retryStartIdx = idxOf(withId(EventType.RUN_STARTED, "run-ok"));

    expect(received.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    // The open reasoning sequence is closed — message end, then block end —
    // and both closures precede the synthetic terminator and the retry.
    expect(msgEndIdx).toBeGreaterThanOrEqual(0);
    expect(blockEndIdx).toBeGreaterThan(msgEndIdx);
    expect(synthFinishIdx).toBeGreaterThan(blockEndIdx);
    expect(retryStartIdx).toBeGreaterThan(synthFinishIdx);
    // Exactly one terminal for the errored run — the synthetic one.
    expect(
      received.filter(
        (e) =>
          e.type === EventType.RUN_FINISHED &&
          (e as { runId?: string }).runId === "run-err",
      ),
    ).toHaveLength(1);
    // The retry's own history is intact.
    expect(received.some((e) => (e as { delta?: string }).delta === "answer")).toBe(true);
  });

  it("replay leaves a trailing open REASONING_* sequence unresolved when no bridge follows", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The terminateTrailing contract extends to reasoning: a run left
    // unterminated at the END of the history with no live bridge following
    // stays unresolved — no synthetic RUN_FINISHED, no synthesized
    // closures (re-presenting the failure as a completed turn would erase
    // what the live client actually watched).
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-tail", runId: "run-tail" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "block-9" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "msg-9", role: "reasoning" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "msg-9", delta: "thinking…" } as unknown as BaseEvent,
      { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
    ];
    await insertRun("t-tail", "run-tail", events);

    const received = await collectReplay("t-tail");

    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
    ]);
  });

  it("replay preserves an errored run's traffic the record places after its RUN_ERROR", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // compactEvents persists an errored run's buffered message/tool-call
    // traffic AFTER the RUN_ERROR (it flushes unclosed sequences at stream
    // end), so events following a RUN_ERROR in the record were emitted
    // BEFORE it in real time. The replay keeps them — the run stays open
    // (trailing, no bridge), so no terminal is synthesized either.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-err-stray", runId: "run-e" } as unknown as BaseEvent,
      { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "tc1",
        toolCallName: "search",
        parentMessageId: "m1",
      } as unknown as BaseEvent,
    ];
    await insertRun("t-err-stray", "run-e", events);

    const received = await collectReplay("t-err-stray");

    expect(received.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    expect(received.some((e) => e.type === EventType.RUN_FINISHED)).toBe(false);
    expect(
      received.some(
        (e) =>
          e.type === EventType.TEXT_MESSAGE_START &&
          (e as { messageId?: string }).messageId === "m1",
      ),
    ).toBe(true);
    expect(
      received.some(
        (e) =>
          e.type === EventType.TOOL_CALL_START &&
          (e as { toolCallId?: string }).toolCallId === "tc1",
      ),
    ).toBe(true);
  });

  it("replay closes an errored run's open message before a RUN_FINISHED recorded after the RUN_ERROR", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A producer must close what it opened before RUN_FINISHED. When the
    // record places open traffic before a terminator (hand-seeded or
    // uncompacted histories), the replay closes the sequence first instead
    // of replaying a dangling TEXT_MESSAGE_START ahead of RUN_FINISHED.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-err-finish", runId: "run-ef" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-err-finish", runId: "run-ef" } as unknown as BaseEvent,
    ];
    await insertRun("t-err-finish", "run-ef", events);

    const received = await collectReplay("t-err-finish");
    const types = received.map((e) => e.type);

    expect(types).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
  });

  // Pipe the replayed stream through the @ag-ui/client verifier (the same
  // one browsers run on a reconnect replay) and resolve with its rejection
  // reason, if any. A replay that trips it is un-consumable end to end.
  function verifierRejection(events: BaseEvent[]): Promise<unknown> {
    return new Promise((resolve) => {
      from(events)
        .pipe(verifyEvents())
        .subscribe({
          error: (err: unknown) => resolve(err),
          complete: () => resolve(null),
        });
    });
  }

  it("replay synthesizes STEP_FINISHED for a step a record left open before its RUN_FINISHED", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // #142: closeOpenSequences originally tracked REASONING_*/TEXT_MESSAGE_*/
    // TOOL_CALL_* but not STEP_STARTED — so a record shaped
    // RUN_STARTED → STEP_STARTED → RUN_FINISHED replayed the terminator with
    // the step still active, and the @ag-ui/client verifier rejected it
    // ("Cannot send 'RUN_FINISHED' while steps are still active"), poisoning
    // the whole reconnect replay. The replay must close the step before the
    // terminator and the result must be verifier-clean.
    // The fixture also leaves a TEXT_MESSAGE open under the step, pinning
    // the documented inner-first closure order: the message closes before
    // the outer step (compactEvents would otherwise nest the STEP_FINISHED
    // inside the still-open message block).
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-step", runId: "run-step" } as unknown as BaseEvent,
      { type: EventType.STEP_STARTED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-step", runId: "run-step" } as unknown as BaseEvent,
    ];
    await insertRun("t-step", "run-step", events);

    const received = await collectReplay("t-step");

    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.STEP_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.STEP_FINISHED,
      EventType.RUN_FINISHED,
    ]);
    // Inner sequence first, then the outer step — the fixture would pass
    // with STEP_FINISHED emitted before TEXT_MESSAGE_END only if this
    // ordering assertion were absent.
    const textEndIdx = received.findIndex((e) => e.type === EventType.TEXT_MESSAGE_END);
    const stepFinishIdx = received.findIndex((e) => e.type === EventType.STEP_FINISHED);
    expect(textEndIdx).toBeGreaterThan(0);
    expect(stepFinishIdx).toBeGreaterThan(textEndIdx);
    // The synthesized closure names the step it closes — a STEP_FINISHED for
    // an unstarted name is itself a verifier violation.
    expect((received[stepFinishIdx] as { stepName?: string }).stepName).toBe("plan");
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay closes an open step before the synthetic terminator preceding the next run", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Same gap, multi-run shape: the errored run's step is still open when
    // the NEXT run's RUN_STARTED arrives — the synthetic RUN_FINISHED that
    // keeps that RUN_STARTED verifier-legal must close the step first (after
    // the inner message/tool sequences), or the whole replay is rejected.
    const runErr: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-step-next", runId: "run-err" } as unknown as BaseEvent,
      { type: EventType.STEP_STARTED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
    ];
    const runOk: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-step-next", runId: "run-ok" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m-ok", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m-ok", delta: "answer" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m-ok" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-step-next", runId: "run-ok" } as unknown as BaseEvent,
    ];
    await insertRun("t-step-next", "run-err", runErr);
    await insertRun("t-step-next", "run-ok", runOk, "run-err");

    const received = await collectReplay("t-step-next");
    const idxOf = (type: EventType, match: (e: BaseEvent) => boolean) =>
      received.findIndex((e) => e.type === type && match(e));
    const stepFinishIdx = idxOf(
      EventType.STEP_FINISHED,
      (e) => (e as { stepName?: string }).stepName === "plan",
    );
    const synthFinishIdx = idxOf(
      EventType.RUN_FINISHED,
      (e) => (e as { runId?: string }).runId === "run-err",
    );
    const retryStartIdx = idxOf(
      EventType.RUN_STARTED,
      (e) => (e as { runId?: string }).runId === "run-ok",
    );

    expect(received.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    // Inner sequences close first, then the outer step, then the terminator.
    expect(stepFinishIdx).toBeGreaterThan(0);
    expect(synthFinishIdx).toBeGreaterThan(stepFinishIdx);
    expect(retryStartIdx).toBeGreaterThan(synthFinishIdx);
    expect(await verifierRejection(received)).toBeNull();
  });

  // #151 — the duplicate-active / stray-terminator drop policy. The
  // verifier rejects each raw fixture below outright, so replaying it
  // verbatim poisons the whole reconnect; the replay must drop the
  // invalid extras (never synthesize a START to legalize a stray
  // FINISHED) and survive verifier-clean, in order. Each fixture first
  // pins its own poisoning premise: the RAW record must trip the
  // verifier.
  it("replay drops a duplicate STEP_STARTED for an already-active step", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // #142's openSteps.add() no-ops on a duplicate, so the second
    // STEP_STARTED used to pass through to the replay — and the verifier
    // rejects it ("Step \"plan\" is already active"), poisoning the
    // reconnect even after #142's closure fix.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-dup-step", runId: "run-dup-step" } as unknown as BaseEvent,
      { type: EventType.STEP_STARTED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.STEP_STARTED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.STEP_FINISHED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-dup-step", runId: "run-dup-step" } as unknown as BaseEvent,
    ];
    await insertRun("t-dup-step", "run-dup-step", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-dup-step");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.STEP_STARTED,
      EventType.STEP_FINISHED,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a STEP_FINISHED for a step that is not currently active", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Both stray-finish shapes in one policy branch: a finish for a step
    // that was never started ("ghost") and a duplicate finish after the
    // legit close. Both are verifier-rejected ("that was not started");
    // the repair is the drop, never a synthesized START.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-stray-fin", runId: "run-stray-fin" } as unknown as BaseEvent,
      { type: EventType.STEP_FINISHED, stepName: "ghost" } as unknown as BaseEvent,
      { type: EventType.STEP_STARTED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.STEP_FINISHED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.STEP_FINISHED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-stray-fin", runId: "run-stray-fin" } as unknown as BaseEvent,
    ];
    await insertRun("t-stray-fin", "run-stray-fin", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-stray-fin");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.STEP_STARTED,
      EventType.STEP_FINISHED,
      EventType.RUN_FINISHED,
    ]);
    // The legit pair survived untouched, in order.
    const stepStart = received.find((e) => e.type === EventType.STEP_STARTED);
    expect((stepStart as { stepName?: string }).stepName).toBe("plan");
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a duplicate TEXT_MESSAGE_START for an already-active message", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The duplicate START lands BETWEEN content deltas — the surviving
    // replay must keep every delta, in order, with one START.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-dup-msg", runId: "run-dup-msg" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-dup-msg", runId: "run-dup-msg" } as unknown as BaseEvent,
    ];
    await insertRun("t-dup-msg", "run-dup-msg", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-dup-msg");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(received.filter((e) => e.type === EventType.TEXT_MESSAGE_START)).toHaveLength(1);
    // Order-preserving: both deltas survived, in stream order (compaction
    // merges same-message deltas into one CONTENT event).
    expect(
      received.find((e) => e.type === EventType.TEXT_MESSAGE_CONTENT),
    ).toMatchObject({ delta: "ab" });
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a TEXT_MESSAGE_END for a message that is not currently active", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Both stray-terminator shapes: an END for a message that was never
    // started ("ghost") and a duplicate END after the legit close. The
    // dropped stray must not take the legit message's content with it.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-stray-end", runId: "run-stray-end" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "ghost" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "hi" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-stray-end", runId: "run-stray-end" } as unknown as BaseEvent,
    ];
    await insertRun("t-stray-end", "run-stray-end", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-stray-end");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(received.filter((e) => e.type === EventType.TEXT_MESSAGE_END)).toHaveLength(1);
    expect(
      received.find((e) => e.type === EventType.TEXT_MESSAGE_CONTENT),
    ).toMatchObject({ delta: "hi" });
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a stray TEXT_MESSAGE_CONTENT for an id that was never started", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The CONTENT activeness gate's independent premise (#324): a
    // hand-seeded CONTENT for an id with no START anywhere in the record
    // — no reopen involved — is verifier-rejected ("No active text
    // message found") and used to survive buildReplayEvents, re-emitted
    // after the run's terminator by compaction's leftover flush. The
    // gate drops it at the source; a legal message in the same record
    // must survive untouched.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-stray-content", runId: "run-stray-content" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "ghost", delta: "orphan" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "hi" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-stray-content", runId: "run-stray-content" } as unknown as BaseEvent,
    ];
    await insertRun("t-stray-content", "run-stray-content", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-stray-content");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(
      received.some((e) => (e as { messageId?: string }).messageId === "ghost"),
    ).toBe(false);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay keys steps per lane — the same stepName under the parent agent and a subagent survives intact", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The verifier tracks steps per lane, keyed by (subagentRunId,
    // stepName): the same stepName may be open concurrently under the
    // parent agent and a subagent, and a STEP_FINISHED must come from
    // whoever started it. This record is verifier-legal — replaying it
    // verbatim (the pre-#151 behavior) was clean. Plain stepName keying
    // over-dropped it into a poisoned replay: the s1 START dropped on the
    // plain-name collision, the s1 FINISHED was kept (plain "plan" still
    // open), and the parent FINISHED was dropped. The builder must key
    // lanes the way the verifier does and attribute the synthesized
    // closures to the lane that started the step.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-lane-step", runId: "run-lane-step" } as unknown as BaseEvent,
      { type: EventType.STEP_STARTED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.STEP_STARTED, stepName: "plan", subagentRunId: "s1" } as unknown as BaseEvent,
      { type: EventType.STEP_FINISHED, stepName: "plan", subagentRunId: "s1" } as unknown as BaseEvent,
      { type: EventType.STEP_FINISHED, stepName: "plan" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-lane-step", runId: "run-lane-step" } as unknown as BaseEvent,
    ];
    await insertRun("t-lane-step", "run-lane-step", events);
    // The poisoning premise inverted: this record is verifier-legal raw.
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-lane-step");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.STEP_STARTED,
      EventType.STEP_STARTED,
      EventType.STEP_FINISHED,
      EventType.STEP_FINISHED,
      EventType.RUN_FINISHED,
    ]);
    // Both lanes' STARTs survived (the lane keying kept them distinct).
    const laneStarts = received.filter((e) => e.type === EventType.STEP_STARTED);
    expect(
      laneStarts.map((e) => (e as { subagentRunId?: string }).subagentRunId),
    ).toEqual([undefined, "s1"]);
    expect(await verifierRejection(received)).toBeNull();
  });

  // #221 — the #151 drop policy extended to the TOOL_CALL_* and
  // REASONING_* lifecycles. Same discipline as the #151 tests above:
  // each fixture first pins its own poisoning premise against the
  // verifier (inverted to a clean-raw assertion where the drop rests on
  // the never-reset ruling rather than verifier necessity), then pins
  // the replay's dropped-extras output and its verifier-cleanliness.
  it("replay drops a duplicate TOOL_CALL_START for an already-active tool call", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The duplicate START used to overwrite the openToolCalls entry and
    // pass through to the replay — the verifier rejects it ("A tool call
    // with ID 'x' is already in progress"), poisoning the reconnect.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-tool-dup", runId: "run-tool-dup" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "tc1", toolCallName: "ping" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "tc1", toolCallName: "ping" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "tc1", delta: "{}" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc1" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "tc1", messageId: "tc1-result", role: "tool", content: "pong" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-tool-dup", runId: "run-tool-dup" } as unknown as BaseEvent,
    ];
    await insertRun("t-tool-dup", "run-tool-dup", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-tool-dup");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.RUN_FINISHED,
    ]);
    expect(received.filter((e) => e.type === EventType.TOOL_CALL_START)).toHaveLength(1);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a duplicate TOOL_CALL_START for an already-closed tool call, without resetting its recorded closure", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The after-close duplicate is a different shape than the
    // duplicate-active one: the verifier 1.0.2 ACCEPTS it (a closed id's
    // START reopens the call), so the raw record below is verifier-legal
    // — the premise is inverted, like the per-lane test above. The drop
    // rests on the never-reset ruling: replaying the reopen START would
    // clobber the recorded hasEnd/hasResult flags and make the run
    // terminator re-synthesize END/RESULT closures the replay already
    // carried. The reopen's own ARGS/END traffic is dropped with it (an
    // ARGS/END for an id that is not currently active is
    // verifier-rejected on its own), leaving exactly the first call's
    // closures — one START, one END, one RESULT.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-tool-reopen", runId: "run-tool-reopen" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "tc1", toolCallName: "ping" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "tc1", delta: "{}" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc1" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "tc1", messageId: "tc1-result", role: "tool", content: "pong" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "tc1", toolCallName: "ping" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "tc1", delta: "{}" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-tool-reopen", runId: "run-tool-reopen" } as unknown as BaseEvent,
    ];
    await insertRun("t-tool-reopen", "run-tool-reopen", events);
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-tool-reopen");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.RUN_FINISHED,
    ]);
    expect(received.filter((e) => e.type === EventType.TOOL_CALL_END)).toHaveLength(1);
    expect(received.filter((e) => e.type === EventType.TOOL_CALL_RESULT)).toHaveLength(1);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops TOOL_CALL_ARGS/TOOL_CALL_END for a tool call that is not currently active", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Both stray shapes per event type: an ARGS/END for an id that was
    // never started ("ghost") and for one that is already ended (the
    // duplicate END after the legit close). The verifier rejects each
    // ("No active tool call found with ID 'x'"); the legit call's own
    // traffic survives untouched.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-tool-stray", runId: "run-tool-stray" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "ghost", delta: "{}" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "ghost" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "tc1", toolCallName: "ping" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "tc1", delta: "{\"a\":1}" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc1" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_ARGS, toolCallId: "tc1", delta: "{}" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc1" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "tc1", messageId: "tc1-result", role: "tool", content: "pong" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-tool-stray", runId: "run-tool-stray" } as unknown as BaseEvent,
    ];
    await insertRun("t-tool-stray", "run-tool-stray", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-tool-stray");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.RUN_FINISHED,
    ]);
    // The legit pair survived; the ghost id never appears.
    expect(
      received.find((e) => e.type === EventType.TOOL_CALL_ARGS),
    ).toMatchObject({ delta: "{\"a\":1}" });
    expect(
      received.some((e) => (e as { toolCallId?: string }).toolCallId === "ghost"),
    ).toBe(false);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a TOOL_CALL_RESULT for a tool call the run never opened", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Verifier 1.0.2 does NOT gate TOOL_CALL_RESULT on activeness (it
    // only registers the result's messageId), so the raw record below is
    // verifier-legal — premise inverted. The drop is the never-replay-
    // a-stray ruling: an orphaned result names a call nothing opened.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-tool-result", runId: "run-tool-result" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "tc1", toolCallName: "ping" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "tc1" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "ghost", messageId: "ghost-result", role: "tool", content: "orphan" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "tc1", messageId: "tc1-result", role: "tool", content: "pong" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "tc1", messageId: "tc1-result-2", role: "tool", content: "pong-again" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-tool-result", runId: "run-tool-result" } as unknown as BaseEvent,
    ];
    await insertRun("t-tool-result", "run-tool-result", events);
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-tool-result");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.TOOL_CALL_RESULT,
      EventType.RUN_FINISHED,
    ]);
    expect(
      received.some((e) => (e as { toolCallId?: string }).toolCallId === "ghost"),
    ).toBe(false);
    expect(
      received
        .filter((e) => e.type === EventType.TOOL_CALL_RESULT)
        .map((e) => (e as { content?: string }).content),
    ).toEqual(["pong", "pong-again"]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a duplicate REASONING_START / REASONING_MESSAGE_START for an already-active sequence", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Both reasoning STARTs used to pass through (Set.add no-ops on a
    // duplicate) — the verifier rejects each duplicate ("A reasoning
    // span/message with ID 'x' is already in progress"), poisoning the
    // reconnect.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-reason-dup", runId: "run-reason-dup" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "m1", delta: "thinking" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-reason-dup", runId: "run-reason-dup" } as unknown as BaseEvent,
    ];
    await insertRun("t-reason-dup", "run-reason-dup", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-reason-dup");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.RUN_FINISHED,
    ]);
    expect(received.filter((e) => e.type === EventType.REASONING_START)).toHaveLength(1);
    expect(received.filter((e) => e.type === EventType.REASONING_MESSAGE_START)).toHaveLength(1);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a REASONING_END / REASONING_MESSAGE_END for a sequence that is not currently active, and keeps a legal reopen", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Stray terminators in both flavors: an END for a sequence that was
    // never started ("ghost") and a duplicate END after the legit close.
    // The verifier rejects each ("No active reasoning span/message
    // found"). The legit close frees the id, so the REASONING_START that
    // reopens the span afterwards is kept — the verifier accepts a
    // reopened id, and dropping legal traffic is not the policy.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-reason-stray", runId: "run-reason-stray" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "ghost-span" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "ghost-msg" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-reason-stray", runId: "run-reason-stray" } as unknown as BaseEvent,
    ];
    await insertRun("t-reason-stray", "run-reason-stray", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-reason-stray");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.REASONING_START,
      EventType.REASONING_END,
      EventType.RUN_FINISHED,
    ]);
    expect(
      received.some((e) => (e as { messageId?: string }).messageId === "ghost-span"),
    ).toBe(false);
    expect(
      received.some((e) => (e as { messageId?: string }).messageId === "ghost-msg"),
    ).toBe(false);
    expect(await verifierRejection(received)).toBeNull();
  });

  // #324 — the kept reopen paths are subject to the verifier's owner-tag
  // check: the verifier records the subagentRunId tag a lifecycle id's
  // first START carried, keeps it across the id's close, and rejects a
  // tagged reopen whose tag disagrees ("subagentRunId 'X' does not match
  // the ... opener's subagent"). Replaying such a reopen poisons the
  // whole reconnect, so the replay must drop it (its traffic is
  // stray-dropped with it). A tagless reopen carries no tag to
  // contradict and stays verifier-legal — kept, like the matching-tag
  // one.
  it("replay drops a TEXT_MESSAGE reopen START whose subagentRunId disagrees with the recorded owner", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Hand-seeded shape: m1 opens under subagent "sub-a", closes, and a
    // tagged reopen under "sub-b" follows. The verifier rejects the
    // reopen outright (the raw record below trips it) — the drop must
    // extend to the reopen's own CONTENT/END traffic, which the stray
    // rule already covers once the START is gone.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-txt", runId: "run-owner-txt" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      // The mismatched reopen, plus the traffic that would have belonged
      // to it:
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-txt", runId: "run-owner-txt" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-txt", "run-owner-txt", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-txt");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    // The original message survived intact — and untouched by the
    // dropped reopen's content.
    expect(
      received.find((e) => e.type === EventType.TEXT_MESSAGE_CONTENT),
    ).toMatchObject({ delta: "a" });
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay keeps a TEXT_MESSAGE reopen whose tag matches the recorded owner, and a tagless one", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Premise inverted — the raw record is verifier-legal: the reopen
    // carries the SAME tag the first START recorded, and the second
    // reopen carries no tag at all (the verifier's owner check only
    // fires on a tag the event actually carries). Dropping either would
    // erase legal traffic — not the policy.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-txt-ok", runId: "run-owner-txt-ok" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      // A tagless reopen of a tagged id is verifier-accepted too.
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-txt-ok", runId: "run-owner-txt-ok" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-txt-ok", "run-owner-txt-ok", events);
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-owner-txt-ok");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    // Both deltas survived, in stream order.
    expect(
      received
        .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((e) => (e as { delta?: string }).delta),
    ).toEqual(["a", "b"]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a REASONING reopen START whose subagentRunId disagrees with the recorded owner", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Both reasoning flavors in one record: the nested message m1 and
    // the span r1 each open under "sub-a", close, and each gets a tagged
    // reopen under "sub-b". The verifier rejects each reopen (the raw
    // record trips it at the first one); the replay drops both, and the
    // reopens' own END traffic is stray-dropped with them.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-reason", runId: "run-owner-reason" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      // Mismatched message reopen, plus its stray-bound traffic:
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      // Mismatched span reopen, plus its stray-bound traffic:
      { type: EventType.REASONING_START, messageId: "r1", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-reason", runId: "run-owner-reason" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-reason", "run-owner-reason", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-reason");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay keeps a REASONING reopen whose tag matches the recorded owner", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Premise inverted — the raw record is verifier-legal: the span
    // reopens under the SAME tag its first START recorded. This is the
    // legal-reopen regression guard for the new owner check.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-reason-ok", runId: "run-owner-reason-ok" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "m1", delta: "thinking" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-reason-ok", runId: "run-owner-reason-ok" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-reason-ok", "run-owner-reason-ok", events);
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-owner-reason-ok");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.REASONING_START,
      EventType.REASONING_END,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  // ─── #343: the owner check on the non-START events ──────────────────
  // The verifier runs subagentTagError on continuations and terminators
  // too, not just STARTs — an active id is exactly what let a mismatched
  // delta past the #324 activeness gates.

  it("replay drops a TEXT_MESSAGE_CONTENT whose tag disagrees with the owner of an active message", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The issue's named example: m1 opens under "sub-a" and stays
    // ACTIVE — the delta under "sub-b" passes the activeness gate (the
    // message is open) and is rejected on ownership alone ("subagentRunId
    // 'sub-b' does not match the message 'm1' opener's subagent"). The
    // raw record below trips the verifier at the second delta.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-content", runId: "run-owner-content" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "b", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-content", runId: "run-owner-content" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-content", "run-owner-content", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-content");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    // The owner's delta survived; the subagent's did not.
    expect(
      received
        .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((e) => (e as { delta?: string }).delta),
    ).toEqual(["a"]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay keeps CONTENT/END traffic whose tag matches the recorded owner, and tagless traffic", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Premise inverted — the raw record is verifier-legal: the deltas and
    // the close all carry the owner's own tag, and the tagless delta
    // carries no tag to disagree with. Mirroring the check must not
    // over-gate legal traffic.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-content-ok", runId: "run-owner-content-ok" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "a", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-content-ok", runId: "run-owner-content-ok" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-content-ok", "run-owner-content-ok", events);
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-owner-content-ok");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    // compactEvents collapses the two deltas into one — both survived.
    expect(
      received.find((e) => e.type === EventType.TEXT_MESSAGE_CONTENT),
    ).toMatchObject({ delta: "ab" });
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a TEXT_MESSAGE_END whose tag disagrees with the owner — and the id stays active through it", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A rejected close has no effect: the mismatched END is dropped
    // WITHOUT freeing m1, which the following untagged END proves — had
    // the tagged close freed the id, the untagged END would be a stray
    // close of an inactive message and dropped with it. The raw record
    // trips the verifier at the mismatched END.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-end", runId: "run-owner-end" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-end", runId: "run-owner-end" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-end", "run-owner-end", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-end");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    // Exactly one END survived — the untagged close of the still-active
    // message.
    expect(received.filter((e) => e.type === EventType.TEXT_MESSAGE_END)).toHaveLength(1);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops REASONING_MESSAGE_CONTENT/END and REASONING_END events whose tags disagree with the recorded owner", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Both reasoning halves in one record: the delta and the message
    // close under "sub-b" while the reasoning owner record (shared
    // across spans and nested messages, per the verifier's ONE reasoning
    // map) says "sub-a", then the span close repeats the mismatch. The
    // raw record trips the verifier at the first sub-b event; the replay
    // drops each mismatched event WITHOUT freeing its id — the following
    // untagged closes prove the ids stayed active.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-rev", runId: "run-owner-rev" } as unknown as BaseEvent,
      { type: EventType.REASONING_START, messageId: "r1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: "m1", delta: "t", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.REASONING_END, messageId: "r1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-rev", runId: "run-owner-rev" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-rev", "run-owner-rev", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-rev");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  // ─── #343: the owner-seeding paths ──────────────────────────────────
  // The verifier puts owners on record from three places the replay
  // ignored — a MESSAGES_SNAPSHOT (authoritatively), the RUN_STARTED
  // input echo (non-authoritatively), and every TOOL_CALL_RESULT's minted
  // message — so a hand-seeded record carrying those shapes could reopen
  // an id under a different tag and the mismatched START survived.

  it("replay seeds owner records from a MESSAGES_SNAPSHOT — a later START under a different tag is dropped", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The snapshot restates the conversation (the reducer REPLACES each
    // message), so its owners replace recorded ones: m1 is seeded
    // subagent-owned ("sub-a"), m2 parent-owned (no tag) — and a later
    // tagged START for either id disagrees with its seed. The raw record
    // trips the verifier at the m1 START; the replay drops both
    // mismatched STARTs and their stray traffic, and keeps the snapshot.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-snap", runId: "run-owner-snap" } as unknown as BaseEvent,
      {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          { id: "m1", role: "assistant", subagentRunId: "sub-a" },
          { id: "m2", role: "assistant" },
        ],
      } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "x" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-snap", runId: "run-owner-snap" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-snap", "run-owner-snap", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-snap");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.MESSAGES_SNAPSHOT,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay keeps START traffic whose tags match the owners a MESSAGES_SNAPSHOT seeded", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Premise inverted — the raw record is verifier-legal: each START
    // carries the tag its snapshot-seeded message recorded. Seeding must
    // not over-gate traffic the verifier accepts.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-snap-ok", runId: "run-owner-snap-ok" } as unknown as BaseEvent,
      {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          { id: "m1", role: "assistant", subagentRunId: "sub-a" },
          { id: "m2", role: "assistant", subagentRunId: "sub-b" },
        ],
      } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-snap-ok", runId: "run-owner-snap-ok" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-snap-ok", "run-owner-snap-ok", events);
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-owner-snap-ok");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.MESSAGES_SNAPSHOT,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay seeds owner records from the RUN_STARTED input echo — a later START under a different tag is dropped", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The echo is history the reducer applies, so it seeds owners too —
    // non-authoritatively (it seeds only ids nothing has claimed; the
    // maps were just reset for the run anyway). m1 is seeded "sub-a" and
    // its mismatched reopen START is dropped; m2 is seeded "sub-b" and
    // its matching-tag START is kept. The raw record trips the verifier
    // at the m1 START.
    const events: BaseEvent[] = [
      {
        type: EventType.RUN_STARTED,
        threadId: "t-owner-echo",
        runId: "run-owner-echo",
        input: {
          messages: [
            { id: "m1", role: "assistant", subagentRunId: "sub-a" },
            { id: "m2", role: "assistant", subagentRunId: "sub-b" },
          ],
        },
      } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "x" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-echo", runId: "run-owner-echo" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-echo", "run-owner-echo", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-echo");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    // The kept START is m2's, carrying the seed's own tag.
    expect(
      received.find((e) => e.type === EventType.TEXT_MESSAGE_START),
    ).toMatchObject({ messageId: "m2", subagentRunId: "sub-b" });
    // The replayed RUN_STARTED still carries the echo.
    expect(
      (received[0] as { input?: { messages?: unknown[] } }).input?.messages,
    ).toHaveLength(2);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay mints the result message's owner from TOOL_CALL_RESULT — a stray result's mint gates too", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A RESULT is a creation event gated on nothing: it mints the tool
    // message the reducer inserts, unconditionally, newest mint wins.
    // c1's tracked result mints m1 under "sub-a"; c2's STRAY result (the
    // run never opened c2 — the replay drops it) still mints m2 under
    // "sub-b", because the replay's stray rule must not erase the owner
    // record the verifier holds. A later START for either id under a
    // different tag is then a mismatch. The raw record trips the
    // verifier at the m1 START.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-result", runId: "run-owner-result" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "c1", parentMessageId: "m0" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "c1", messageId: "m1", role: "tool", content: "{}", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "c1" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "c2", messageId: "m2", role: "tool", content: "{}", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-result", runId: "run-owner-result" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-result", "run-owner-result", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-result");
    // compactEvents emits the buffered RESULT after the tool call's END.
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.RUN_FINISHED,
    ]);
    // The stray result was not replayed.
    expect(
      received.some((e) => (e as { toolCallId?: string }).toolCallId === "c2"),
    ).toBe(false);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay keeps TEXT traffic matching the owner a TOOL_CALL_RESULT minted", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Premise inverted — the raw record is verifier-legal: the mint must
    // not over-gate the matching-tag traffic the verifier accepts.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-result-ok", runId: "run-owner-result-ok" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_START, toolCallId: "c1", parentMessageId: "m0" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_RESULT, toolCallId: "c1", messageId: "m1", role: "tool", content: "{}", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TOOL_CALL_END, toolCallId: "c1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "x", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-result-ok", runId: "run-owner-result-ok" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-result-ok", "run-owner-result-ok", events);
    expect(await verifierRejection(events)).toBeNull();

    const received = await collectReplay("t-owner-result-ok");
    // compactEvents emits the buffered RESULT after the tool call's END.
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  // ─── #343: ACTIVITY_* and REASONING_ENCRYPTED_VALUE ─────────────────

  it("replay drops an ACTIVITY_DELTA whose tag disagrees with the activity's owner", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The owner source is the mint: ACTIVITY_SNAPSHOT records the
    // activity's owner, and a delta is gated on ownership alone —
    // activities have no close event and no activeness set. The
    // raw record trips the verifier at the sub-b delta; the replay drops
    // it and keeps the matching-tag and tagless deltas.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-act", runId: "run-owner-act" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_SNAPSHOT, messageId: "a1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_DELTA, messageId: "a1", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_DELTA, messageId: "a1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_DELTA, messageId: "a1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-act", runId: "run-owner-act" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-act", "run-owner-act", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-act");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.ACTIVITY_DELTA,
      EventType.ACTIVITY_DELTA,
      EventType.RUN_FINISHED,
    ]);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay keeps the owner an ACTIVITY_SNAPSHOT minted across a replace:false snapshot — only a replacing snapshot re-mints", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A replace:false snapshot leaves the existing message alone, so it
    // does NOT re-mint the owner: the sub-b snapshot below is replayed
    // but the owner record still says "sub-a", and the sub-b delta is
    // verifier-rejected (the raw record trips there). A REPLACING
    // snapshot (replace !== false) DOES re-mint: a2's second snapshot
    // moves the owner to "sub-b", so the sub-a delta is rejected and the
    // sub-b one kept.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-act2", runId: "run-owner-act2" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_SNAPSHOT, messageId: "a1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_SNAPSHOT, messageId: "a1", replace: false, subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_DELTA, messageId: "a1", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_DELTA, messageId: "a1", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_SNAPSHOT, messageId: "a2", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_SNAPSHOT, messageId: "a2", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_DELTA, messageId: "a2", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.ACTIVITY_DELTA, messageId: "a2", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-act2", runId: "run-owner-act2" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-act2", "run-owner-act2", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-act2");
    // One delta per activity survived: a1's sub-b delta (the
    // replace:false snapshot never re-minted the owner) and a2's sub-a
    // delta (the replacing snapshot moved the owner to sub-b) were
    // dropped; each activity's owner-tagged delta is kept.
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.ACTIVITY_DELTA,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.ACTIVITY_DELTA,
      EventType.RUN_FINISHED,
    ]);
    // a1 kept the sub-a delta; a2 kept the sub-b one.
    const deltas = received.filter((e) => e.type === EventType.ACTIVITY_DELTA);
    expect(deltas.map((e) => (e as { messageId?: string; subagentRunId?: string }).messageId)).toEqual(["a1", "a2"]);
    expect(deltas[0]).toMatchObject({ subagentRunId: "sub-a" });
    expect(deltas[1]).toMatchObject({ subagentRunId: "sub-b" });
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a REASONING_ENCRYPTED_VALUE whose tag disagrees with the id's owner — ownership only, no activeness gate", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // An encrypted value opens and closes nothing — the verifier checks
    // its tag for OWNERSHIP only, so the check fires even after the
    // entity closed (the owner map outlives the close), and the
    // "message" subtype spans BOTH message kinds: m2 is a TEXT message
    // whose owner is the PARENT (its START carried no tag), and a
    // tagged value still disagrees with a parent owner. The raw record
    // trips the verifier at the first encrypted value. The replay drops
    // the mismatched values (including the after-close one), keeps the
    // unowned id's value (no recorded owner — nothing to disagree
    // with), and keeps the matching-tag value.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-enc", runId: "run-owner-enc" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m1", role: "reasoning", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_ENCRYPTED_VALUE, entityId: "m1", subtype: "message", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.REASONING_ENCRYPTED_VALUE, entityId: "m1", subtype: "message", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant" } as unknown as BaseEvent,
      { type: EventType.REASONING_ENCRYPTED_VALUE, entityId: "m2", subtype: "message", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.REASONING_ENCRYPTED_VALUE, entityId: "m9", subtype: "message", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_START, messageId: "m3", role: "reasoning", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_ENCRYPTED_VALUE, entityId: "m3", subtype: "message", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.REASONING_MESSAGE_END, messageId: "m3" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-enc", runId: "run-owner-enc" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-enc", "run-owner-enc", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-enc");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.REASONING_ENCRYPTED_VALUE,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_ENCRYPTED_VALUE,
      EventType.REASONING_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    // The kept encrypted values are the unowned id's and the
    // matching-tag one, in stream order.
    const kept = received
      .filter((e) => e.type === EventType.REASONING_ENCRYPTED_VALUE)
      .map((e) => (e as { entityId?: string }).entityId);
    expect(kept).toEqual(["m9", "m3"]);
    expect(await verifierRejection(received)).toBeNull();
  });

  // ─── #343: the seeded-message null-tag edge ─────────────────────────
  // The one shape the verifier rejects a seeding event on.

  it("replay strips a null subagentRunId from the RUN_STARTED echo and seeds the message as parent-owned", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A message in the echo carrying `subagentRunId: null` is
    // verifier-rejected on the whole RUN_STARTED (the raw record trips
    // there) — but dropping the RUN_STARTED would dissolve the run
    // segment's structure, so the replay legalizes it deliberately,
    // the way the other RUN_STARTED repairs do: the null is stripped
    // (the verifier's nested-message null rule rejects the whole event;
    // its event-level tolerance — a null `subagentRunId` reads as
    // absent — does not apply to nested tags), the message seeds as
    // parent-owned, and the emitted echo is legal. The seeded parent
    // owner is what drops the tagged START below.
    const events: BaseEvent[] = [
      {
        type: EventType.RUN_STARTED,
        threadId: "t-owner-null-echo",
        runId: "run-owner-null-echo",
        input: {
          messages: [{ id: "m1", role: "assistant", subagentRunId: null }],
        },
      } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-a" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-null-echo", runId: "run-owner-null-echo" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-null-echo", "run-owner-null-echo", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-null-echo");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
    // The replayed echo no longer carries the null tag.
    const echoed = (received[0] as { input?: { messages?: Record<string, unknown>[] } })
      .input?.messages;
    expect(echoed).toHaveLength(1);
    expect(echoed?.[0]).toMatchObject({ id: "m1", role: "assistant" });
    expect("subagentRunId" in (echoed?.[0] ?? {})).toBe(false);
    expect(await verifierRejection(received)).toBeNull();
  });

  it("replay drops a whole MESSAGES_SNAPSHOT carrying a null-tagged message, seeding nothing from it", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The snapshot's null-tagged message is verifier-rejected on the
    // WHOLE event (the raw record trips there) — and unlike a
    // RUN_STARTED, a snapshot breaks no run structure, so it is dropped
    // outright, per the uniform rejected-event rule: NO message in it is
    // seeded, m2's "sub-a" included. That is what keeps the m2 START
    // below alive (a seeded "sub-a" would have rejected it) while m1
    // stays unowned too.
    const events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId: "t-owner-null-snap", runId: "run-owner-null-snap" } as unknown as BaseEvent,
      {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          { id: "m1", role: "assistant", subagentRunId: null },
          { id: "m2", role: "assistant", subagentRunId: "sub-a" },
        ],
      } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant", subagentRunId: "sub-b" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_START, messageId: "m2", role: "assistant", subagentRunId: "sub-c" } as unknown as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "m2" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId: "t-owner-null-snap", runId: "run-owner-null-snap" } as unknown as BaseEvent,
    ];
    await insertRun("t-owner-null-snap", "run-owner-null-snap", events);
    expect(await verifierRejection(events)).not.toBeNull();

    const received = await collectReplay("t-owner-null-snap");
    expect(received.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(
      received.some((e) => e.type === EventType.MESSAGES_SNAPSHOT),
    ).toBe(false);
    expect(await verifierRejection(received)).toBeNull();
  });
});

describe("PostgresAgentRunner — isRunning / stop", () => {
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99) and
    // won't isolate state between tests, so fixtures wipe PG directly via
    // awaited query() (see the stop-first suite's beforeEach for the #97
    // flake history behind that pattern).
    await runner.awaitRefreshed();
  });

  it("isRunning returns false for a thread with no run state", async () => {
    const running = await runner.isRunning({ threadId: "t-never" });
    expect(running).toBe(false);
  });

  it("stop returns false when no run is in flight", async () => {
    const result = await runner.stop({ threadId: "t-never" });
    expect(result).toBe(false);
  });
});

describe("PostgresAgentRunner — stop during a thread's FIRST in-flight run", () => {
  // The stop gate reads the in-memory thread cache, which (before the
  // seed-in-startRun fix) was only populated at run END — so stopping a
  // brand-new thread's first in-flight run was impossible for everyone.
  // This needs a REAL run through startRun (getHistoricRuns uses a
  // recursive CTE pg-mem can't parse), so: real Postgres, same skip
  // discipline as the connect() suite above.
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99) and
    // won't isolate state between tests, so fixtures wipe PG directly via
    // awaited query(). Incident that settled the awaited-delete rule
    // (#97, CI run 42444771100): the since-removed fire-and-forget
    // clearThreadsAsync() deleted EVERY table unconditionally, and under
    // CI load it landed after this suite's run had claimed the run_state
    // lock — wiping the fresh row mid-test, so stop() read not-running
    // and denied the owner. The file-level beforeEach already clears
    // every table with awaited deletes, and the fresh runner's refresh
    // sees an empty DB — the async delete was pure overhead plus hazard,
    // which is why #99 removed it outright.
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  // A stub agent that emits RUN_STARTED and then hangs until abortRun()
  // is called — simulating an in-flight model stream that only the stop
  // path can end.
  function hangingAgent(threadId: string, runId: string) {
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    const abortRun = vi.fn(() => release());
    const agent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun,
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId, runId } as unknown as BaseEvent,
        });
        await blocker;
        hooks.onEvent({
          event: { type: EventType.RUN_FINISHED, threadId, runId } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;
    return { agent, abortRun };
  }

  function startRun(threadId: string, runId: string) {
    const { agent, abortRun } = hangingAgent(threadId, runId);
    const events: BaseEvent[] = [];
    let startedResolve!: () => void;
    let completeResolve!: () => void;
    const started = new Promise<void>((r) => (startedResolve = r));
    const completed = new Promise<void>((r) => (completeResolve = r));
    // The run must start INSIDE the runner ALS for user1 — the
    // provisional cache seed takes its owner/org from getRunnerUser().
    const observable = runWithUser(user1, () =>
      runner.run({
        threadId,
        agent,
        input: {
          threadId,
          runId,
          messages: [{ id: "m1", role: "user", content: "hello" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        },
      }),
    );
    observable.subscribe({
      next: (event) => {
        events.push(event);
        if (event.type === EventType.RUN_STARTED) startedResolve();
      },
      complete: () => completeResolve(),
    });
    return { events, started, completed, abortRun };
  }

  it("the owner can stop their own in-flight first run (no cache entry yet)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { started, completed, abortRun } = startRun("t-stop-first", "run-sf1");

    await started;
    const stopped = await runWithUser(user1, () =>
      runner.stop({ threadId: "t-stop-first" }),
    );
    expect(stopped).toBe(true);
    expect(abortRun).toHaveBeenCalledTimes(1);

    await completed;
  });

  it("a foreign-org user still cannot stop another org's in-flight first run", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { started, completed } = startRun("t-stop-cross", "run-sf2");

    await started;
    const stopped = await runWithUser(user3, () =>
      runner.stop({ threadId: "t-stop-cross" }),
    );
    expect(stopped).toBe(false);

    // The run is still in flight — the owner aborts it to let the
    // runner finish cleanly.
    await runWithUser(user1, () => runner.stop({ threadId: "t-stop-cross" }));
    await completed;
  });
});

// An agent that emits RUN_STARTED then RUN_FINISHED and returns — the
// run completes on its own, exercising the full startRun pipeline.
function finishingAgent(threadId: string, runId: string, agentId = "agent-a") {
  const agent = {
    agentId,
    agentName: "A",
    abortRun: vi.fn(),
    runAgent: async (
      _input: unknown,
      hooks: { onEvent: (e: { event: BaseEvent }) => void },
    ) => {
      hooks.onEvent({
        event: { type: EventType.RUN_STARTED, threadId, runId } as unknown as BaseEvent,
      });
      hooks.onEvent({
        event: { type: EventType.RUN_FINISHED, threadId, runId } as unknown as BaseEvent,
      });
    },
  } as unknown as AbstractAgent;
  return agent;
}

function runInput(threadId: string, runId: string) {
  return {
    threadId,
    runId,
    messages: [{ id: "m1", role: "user" as const, content: "hello" }],
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
  };
}

/** Drive a full run() for `user` and collect its outcome (events/error/completion). */
function runAs(
  runner: PostgresAgentRunner,
  user: RequestUser,
  threadId: string,
  runId: string,
  agentId?: string,
) {
  return new Promise<{
    events: BaseEvent[];
    error: unknown;
    completed: boolean;
  }>((resolve) => {
    const events: BaseEvent[] = [];
    let completed = false;
    runWithUser(user, () =>
      runner.run({
        threadId,
        agent: finishingAgent(threadId, runId, agentId),
        input: runInput(threadId, runId),
      }),
    ).subscribe({
      next: (e) => events.push(e),
      error: (err) => resolve({ events, error: err, completed }),
      complete: () => {
        completed = true;
        resolve({ events, error: null, completed });
      },
    });
  });
}

describe("PostgresAgentRunner — run/connect cross-tenant guards", () => {
  // startRun writes runs keyed by threadId alone and startConnect replays
  // history by threadId alone — both previously trusted the caller with
  // only the sync-read gates policing reads. These tests pin the
  // threadVisible enforcement on the two async paths. They need REAL
  // Postgres: the guard resolves thread existence from PG (pg-mem can't
  // parse the recursive CTE used by the replay path either), so the same
  // skip discipline as the connect() suite applies.
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99) and
    // won't isolate state between tests. The file-level beforeEach already
    // clears every table with awaited deletes, and the fresh runner's
    // refresh sees an empty DB.
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  it("denies a foreign-org run on an existing thread — no run_state write, no history append", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await seedThread(runner, "t-victim", "agent-a", "Victim chat", "user-1");

    const result = await runAs(runner, user3, "t-victim", "run-attack");
    expect((result.error as Error).message).toBe("Thread not found");

    // The guard fires BEFORE any state change: no "running" marker was
    // written (the victim's next real run isn't blocked) and no attacker
    // run row was appended to the victim's persisted history.
    const state = await query<{ is_running: boolean }>(
      `SELECT is_running FROM run_state WHERE thread_id = 't-victim'`,
    );
    expect(state.rows).toHaveLength(0);
    const runs = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM agent_runs WHERE thread_id = 't-victim'`,
    );
    expect(runs.rows[0]?.n).toBe("1");
  });

  it("denies a same-org NON-OWNER run on an existing thread (owner-or-empty-owner rule)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await seedThread(runner, "t-mate", "agent-a", "Alice's chat", "user-1");

    const result = await runAs(runner, user2, "t-mate", "run-mate");
    expect((result.error as Error).message).toBe("Thread not found");
  });

  it("still allows the OWNER to run an existing thread (regression guard)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await seedThread(runner, "t-own", "agent-a", "Alice's chat", "user-1");

    const result = await runAs(runner, user1, "t-own", "run-own");
    expect(result.error).toBeNull();
    expect(result.completed).toBe(true);
    expect(result.events.some((e) => e.type === EventType.RUN_STARTED)).toBe(true);
  });

  it("still allows a brand-new thread (cache miss + no PG row = creatable)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A new chat is a cache miss AND has no PG row — the fail-closed
    // deny-on-unknown rule must apply only to threads that EXIST. The
    // creator becomes the owner via captureThreadData on first run.
    const result = await runAs(runner, user1, "t-fresh", "run-fresh");
    expect(result.error).toBeNull();
    expect(result.completed).toBe(true);

    const meta = await query<{ user_id: string | null; org_id: string | null }>(
      `SELECT user_id, org_id FROM thread_metadata WHERE thread_id = 't-fresh'`,
    );
    expect(meta.rows[0]?.user_id).toBe("user-1");
    expect(meta.rows[0]?.org_id).toBe("org-1");
  });

  it("runs direct chat from another workspace for its owner and keeps chat types bound", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const ownerAway = { ...user1, orgId: user3.orgId };
    await seedThread(runner, "direct-thread", DIRECT_CHAT_ID, "Direct chat", user1.id);
    await seedThread(runner, "agent-thread", "agent-a", "Agent chat", user1.id);

    expect((await runAs(runner, ownerAway, "direct-thread", "direct-own", DIRECT_CHAT_ID)).completed).toBe(true);
    expect((await query(
      `SELECT agent_id, org_id FROM thread_metadata WHERE thread_id = $1`, ["direct-thread"],
    )).rows).toEqual([{ agent_id: DIRECT_CHAT_ID, org_id: user1.orgId }]);

    const cases = [
      { user: user2, thread: "direct-thread", agent: DIRECT_CHAT_ID },
      { user: ownerAway, thread: "direct-thread", agent: "agent-a" },
      { user: user1, thread: "agent-thread", agent: DIRECT_CHAT_ID },
      { user: ownerAway, thread: "agent-thread", agent: "agent-a" },
    ];
    for (const [index, { user, thread, agent }] of cases.entries()) {
      const result = await runAs(runner, user, thread, `denied-${index}`, agent);
      expect(result.error).toMatchObject({ message: "Thread not found" });
    }
  });

  it("reconnects direct history across workspaces for its owner only", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const ownerAway = { ...user1, orgId: user3.orgId };
    await seedThread(runner, "direct-replay", DIRECT_CHAT_ID, "Direct chat", user1.id);
    await query(`UPDATE agent_runs SET events = $1::jsonb WHERE thread_id = 'direct-replay'`, [
      JSON.stringify([{ type: EventType.STATE_SNAPSHOT, snapshot: { model: "selected" } }]),
    ]);

    async function replay(user: RequestUser, agentId: string) {
      const events: BaseEvent[] = [];
      await new Promise<void>((resolve, reject) => {
        runWithUser(user, () => runner.connect({ threadId: "direct-replay", agentId })).subscribe({
          next: (event) => events.push(event),
          error: reject,
          complete: resolve,
        });
      });
      return events;
    }
    expect(await replay(user2, DIRECT_CHAT_ID)).toEqual([]);
    expect(await replay(ownerAway, "agent-a")).toEqual([]);
    expect(await replay(ownerAway, DIRECT_CHAT_ID)).toContainEqual({
      type: EventType.STATE_SNAPSHOT, snapshot: { model: "selected" },
    });
  });

  it("connect() replays NOTHING for a foreign thread (and leaves the events cache untouched)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await seedThread(runner, "t-victim", "agent-a", "Victim chat", "user-1");
    const victimEvents: BaseEvent[] = [
      { type: EventType.STATE_SNAPSHOT, snapshot: { secret: "victim data" } } as unknown as BaseEvent,
    ];
    await query(
      `UPDATE agent_runs SET events = $1::jsonb WHERE thread_id = 't-victim'`,
      [JSON.stringify(victimEvents)],
    );

    const received: BaseEvent[] = [];
    let completed = false;
    await new Promise<void>((resolve) => {
      runWithUser(user3, () => runner.connect({ threadId: "t-victim" })).subscribe({
        next: (e) => received.push(e),
        error: () => resolve(),
        complete: () => {
          completed = true;
          resolve();
        },
      });
    });

    // The denial reads identically to an unknown thread: empty replay,
    // immediate complete — and it happens BEFORE the PG fetch, so the
    // victim's events were never read into this process's caches.
    expect(completed).toBe(true);
    expect(received).toHaveLength(0);
    expect(caches(runner).eventsCache.has("t-victim")).toBe(false);
  });

  it("connect() still replays for the OWNER (regression guard)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await seedThread(runner, "t-own", "agent-a", "Alice's chat", "user-1");
    const ownEvents: BaseEvent[] = [
      { type: EventType.STATE_SNAPSHOT, snapshot: { step: 1 } } as unknown as BaseEvent,
    ];
    await query(
      `UPDATE agent_runs SET events = $1::jsonb WHERE thread_id = 't-own'`,
      [JSON.stringify(ownEvents)],
    );

    const received: BaseEvent[] = [];
    await new Promise<void>((resolve) => {
      runWithUser(user1, () => runner.connect({ threadId: "t-own" })).subscribe({
        next: (e) => received.push(e),
        error: () => resolve(),
        complete: () => resolve(),
      });
    });
    expect(received.some((e) => e.type === EventType.STATE_SNAPSHOT)).toBe(true);
  });
});

describe("PostgresAgentRunner — run lock + teardown lifecycle", () => {
  // The run lock (run_state.is_running) and the ACTIVE_CONNECTIONS entry
  // must survive every failure mode: a crash, a pre-run DB failure, a
  // mid-run persistence failure, and — the subtle one — an aborted run's
  // teardown racing a replacement run that reused the thread. Real
  // Postgres: the lock is a conditional SQL upsert, same skip discipline
  // as the suites above.
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99), same
    // reasoning as the cross-tenant guards suite above.
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  // An agent that emits RUN_STARTED and then hangs on a blocker the test
  // controls. abortRun releases the blocker only when `abortReleases` —
  // tests that need the teardown to happen LATER (after a replacement run
  // started) pass false and fire `release()` manually.
  function controlledAgent(
    threadId: string,
    runId: string,
    opts: {
      throwOnRelease?: boolean;
      throwWith?: string;
      abortReleases?: boolean;
      openToolCall?: boolean;
    } = {},
  ) {
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    const abortRun = vi.fn(() => {
      if (opts.abortReleases) release();
    });
    const agent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun,
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId, runId } as unknown as BaseEvent,
        });
        if (opts.openToolCall) {
          hooks.onEvent({
            event: {
              type: EventType.TOOL_CALL_START,
              toolCallId: "tc-stop",
              toolCallName: "test",
            } as unknown as BaseEvent,
          });
        }
        await blocker;
        if (opts.throwOnRelease) {
          throw new Error(opts.throwWith ?? "model exploded");
        }
        hooks.onEvent({
          event: { type: EventType.RUN_FINISHED, threadId, runId } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;
    return { agent, release, abortRun };
  }

  function startControlled(
    threadId: string,
    runId: string,
    opts: {
      throwOnRelease?: boolean;
      throwWith?: string;
      abortReleases?: boolean;
      openToolCall?: boolean;
    } = {},
  ) {
    const { agent, release, abortRun } = controlledAgent(threadId, runId, opts);
    const events: BaseEvent[] = [];
    let startedResolve!: () => void;
    let settledResolve!: () => void;
    const started = new Promise<void>((r) => (startedResolve = r));
    const settled = new Promise<void>((r) => (settledResolve = r));
    // Inside the runner ALS for user1 — the guard and the provisional
    // cache seed read the runner user from here.
    const observable = runWithUser(user1, () =>
      runner.run({ threadId, agent, input: runInput(threadId, runId) }),
    );
    observable.subscribe({
      next: (event) => {
        events.push(event);
        if (event.type === EventType.RUN_STARTED) startedResolve();
      },
      complete: () => settledResolve(),
      error: () => settledResolve(),
    });
    return { events, started, settled, release, abortRun };
  }

  it("only one of two concurrent claims on a thread wins the lock", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The atomic upsert directly: two concurrent claims on the SAME
    // thread race the conditional INSERT .. ON CONFLICT .. WHERE — the
    // loser's UPDATE matches zero rows (the winner's is_running=true
    // fails the WHERE), so exactly one RETURNING row comes back. The old
    // check-then-act pair (getRunState → setRunState) let both through.
    const acquire = (runId: string) =>
      (
        runner as unknown as {
          acquireRunState: (t: string, r: string) => Promise<boolean>;
        }
      ).acquireRunState("t-lockrace", runId);
    const [first, second] = await Promise.all([
      acquire("run-C1"),
      acquire("run-C2"),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
  });

  it("a sequential second run while the first is in flight is still refused", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const first = startControlled("t-lock", "run-1", { abortReleases: true });
    await first.started;

    const second = await runAs(runner, user1, "t-lock", "run-2");
    expect((second.error as Error).message).toBe("Thread already running");

    // Clean up: stop releases the lock and lets the first run finish.
    await runWithUser(user1, () => runner.stop({ threadId: "t-lock" }));
    await first.settled;
  });

  it("a stale lock row (a release that hit a transient DB failure) is stolen by the next run", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // teardownRun's release is best-effort — a transient DB failure used
    // to leave is_running=true forever (no TTL, no runtime recovery):
    // every subsequent run was refused with "Thread already running"
    // until the next process restart. acquireRunState now detects the
    // stale row (current_run_id with no live ACTIVE_CONNECTIONS entry in
    // this process) and steals it. The row is aged past the grace window
    // — a fresh row is indistinguishable from a winner still
    // mid-registration (the grace is what makes the steal safe against
    // the concurrent-claims race).
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id, updated_at)
       VALUES ('t-stale', true, 'run-ghost', now() - interval '60 seconds')`,
    );
    const outcome = await runAs(runner, user1, "t-stale", "run-live");
    expect(outcome.completed).toBe(true);
    const state = await query<{ is_running: boolean }>(
      `SELECT is_running FROM run_state WHERE thread_id = 't-stale'`,
    );
    // The stealing run ran AND released normally afterwards.
    expect(state.rows[0]?.is_running).toBe(false);
  });

  it("the stale-lock steal warn bounds the client-controlled ids in its payload", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // RunAgentInput.threadId/runId are plain z.string() upstream (no max),
    // so a client can land an arbitrarily long string in a server log
    // payload. The steal warn logs all three ids — the incoming
    // threadId/runId and the ghost row's stored run id (itself a
    // client-supplied runId from the dead run). Each LOGGED rendering is
    // bounded to TEXT_LIMIT, head kept; the lock identity is not — the
    // conditional steal UPDATE matched on the full strings. A sliced
    // ghost id would 0-row and fail the run (completed false); a sliced
    // thread key would insert a fresh lock row instead of stealing — no
    // steal, no warn, which the warn assertion catches. Either sliced
    // shape fails this test.
    const suffix = `${"a".repeat(600)}-TAIL-SENTINEL`;
    const longThread = `t-stale-warn-${suffix}`;
    const longGhost = `run-ghost-${suffix}`;
    const longLive = `run-live-${suffix}`;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id, updated_at)
       VALUES ($1, true, $2, now() - interval '60 seconds')`,
      [longThread, longGhost],
    );
    const outcome = await runAs(runner, user1, longThread, longLive);
    expect(outcome.completed).toBe(true);
    const warnCall = warnSpy.mock.calls.find(
      (call) =>
        call[0] ===
        "[runner] stole a stale run lock (previous release failed)",
    );
    expect(warnCall).toBeDefined();
    const logged = warnCall?.[1] as {
      threadId: string;
      staleRunId: string | null;
      newRunId: string;
    };
    expect(logged.threadId).toBe(longThread.slice(0, TEXT_LIMIT));
    expect(logged.threadId.length).toBe(TEXT_LIMIT);
    expect(logged.staleRunId).toBe(longGhost.slice(0, TEXT_LIMIT));
    expect(logged.newRunId).toBe(longLive.slice(0, TEXT_LIMIT));
    expect(logged.threadId).not.toContain("TAIL-SENTINEL");
    expect(logged.staleRunId).not.toContain("TAIL-SENTINEL");
    expect(logged.newRunId).not.toContain("TAIL-SENTINEL");
    warnSpy.mockRestore();
  });

  it("the run-failed error log bounds the client-controlled threadId/runId in its payload", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Same client-controlled class as the steal warn: the mid-run failure
    // seam logs request.threadId / request.input.runId — the logged
    // rendering is bounded, head kept.
    const suffix = `${"b".repeat(600)}-TAIL-SENTINEL`;
    const longThread = `t-fail-warn-${suffix}`;
    const longRun = `run-fail-${suffix}`;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = startControlled(longThread, longRun, {
      throwOnRelease: true,
    });
    await failed.started;
    failed.release();
    await failed.settled;
    const logCall = errorSpy.mock.calls.find(
      (call) => call[0] === "[runner] run failed",
    );
    expect(logCall).toBeDefined();
    const logged = logCall?.[1] as { threadId: string; runId: string };
    expect(logged.threadId).toBe(longThread.slice(0, TEXT_LIMIT));
    expect(logged.runId).toBe(longRun.slice(0, TEXT_LIMIT));
    expect(logged.threadId).not.toContain("TAIL-SENTINEL");
    expect(logged.runId).not.toContain("TAIL-SENTINEL");
    errorSpy.mockRestore();
  });

  it("a LIVE lock holder is never stolen", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The stale-lock steal keys on the in-memory connection: an in-flight
    // run holds BOTH the row and a live map entry — a concurrent acquire
    // must still be refused (the steal exists only for rows whose run is
    // gone from this process).
    const first = startControlled("t-livelock", "run-1", { abortReleases: true });
    await first.started;
    const second = await runAs(runner, user1, "t-livelock", "run-2");
    expect((second.error as Error).message).toBe("Thread already running");
    await runWithUser(user1, () => runner.stop({ threadId: "t-livelock" }));
    await first.settled;
  });

  it("a thread deleted mid-run is not resurrected by the run's persistence", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The user deletes a thread from the sidebar while its run is still
    // streaming. The finishing run's storeRun + captureThreadData used to
    // re-insert agent_runs/thread_messages/thread_metadata rows and
    // re-seed the sidebar cache — silently undoing the deletion with a
    // thread holding only the in-flight run's data. deleteThread now
    // marks the live connection; the persistence window skips writes.
    const a = startControlled("t-del", "run-del", { abortReleases: true });
    await a.started;
    const deleted = await runner.deleteThread("t-del", user1.id, user1.orgId);
    expect(deleted).toBe(true);
    a.release();
    await a.settled;

    const runs = await query<{ run_id: string }>(
      `SELECT run_id FROM agent_runs WHERE thread_id = 't-del'`,
    );
    expect(runs.rows).toEqual([]);
    expect(runner.getThreadMessages("t-del")).toEqual([]);
    expect(runner.getThreadEvents("t-del")).toEqual([]);
  });

  it("a lock row inside the grace window is refused, not stolen", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The grace is what makes the stale-lock steal safe against the
    // concurrent-claims race: a map-absent row younger than the grace is
    // a winner still mid-registration, not an orphan. A row aged just
    // under STALE_LOCK_GRACE_MS must still be refused — a regression
    // that drops the grace (or the NaN→refuse default) would let a
    // second run steal a fresh winner's lock and double-stream a thread.
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id, updated_at)
       VALUES ('t-grace', true, 'run-ghost', now() - interval '5 seconds')`,
    );
    const outcome = await runAs(runner, user1, "t-grace", "run-live");
    expect((outcome.error as Error).message).toBe("Thread already running");
    const state = await query<{ current_run_id: string | null }>(
      `SELECT current_run_id FROM run_state WHERE thread_id = 't-grace'`,
    );
    // The refused acquire left the row untouched.
    expect(state.rows[0]?.current_run_id).toBe("run-ghost");
  });

  it("a connect bridging an in-flight run terminates the trailing failed run first", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The round-3 rule leaves a failed run unresolved at the END of the
    // persisted history — correct when the stream ends there. But the
    // live bridge appends the in-flight run's RUN_STARTED to the SAME
    // verified stream, and the verifier rejects RUN_STARTED while a run
    // is still active: when the bridge will fire, the trailing failed
    // run must be closed (open sequences first) exactly as the
    // in-history unlock case. (Found in round 4; the
    // failed-run-then-retry-in-history case is pinned separately.)
    const failingAgent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(),
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId: "t-bridge", runId: "run-fail-1" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: {
            type: EventType.TOOL_CALL_START,
            toolCallId: "tc1",
            toolCallName: "search",
            parentMessageId: "m1",
          } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;

    await new Promise<void>((resolve) => {
      runWithUser(user1, () =>
        runner.run({
          threadId: "t-bridge",
          agent: failingAgent,
          input: runInput("t-bridge", "run-fail-1"),
        }),
      ).subscribe({ complete: () => resolve(), error: () => resolve() });
    });

    // A retry is in flight and stays open until we release it.
    const live = startControlled("t-bridge", "run-live", { abortReleases: true });
    await live.started;

    const connectEvents: BaseEvent[] = [];
    let connectDone = false;
    runWithUser(user1, () => runner.connect({ threadId: "t-bridge" })).subscribe({
      next: (e) => connectEvents.push(e),
      complete: () => {
        connectDone = true;
      },
      error: () => {
        connectDone = true;
      },
    });
    // The bridge streams the in-flight run; it completes only at teardown.
    await vi.waitFor(() =>
      expect(
        connectEvents.some(
          (e) =>
            e.type === EventType.RUN_STARTED &&
            (e as { runId?: string }).runId === "run-live",
        ),
      ).toBe(true),
    );
    live.release();
    await live.settled;
    await vi.waitFor(() => expect(connectDone).toBe(true));

    // The replay closed the failed run before the bridge's RUN_STARTED…
    const finishIdx = connectEvents.findIndex(
      (e) =>
        e.type === EventType.RUN_FINISHED &&
        (e as { runId?: string }).runId === "run-fail-1",
    );
    const liveStartIdx = connectEvents.findIndex(
      (e) =>
        e.type === EventType.RUN_STARTED &&
        (e as { runId?: string }).runId === "run-live",
    );
    expect(finishIdx).toBeGreaterThanOrEqual(0);
    expect(liveStartIdx).toBeGreaterThan(finishIdx);
    // …with the open sequences closed before the terminator…
    const msgEndIdx = connectEvents.findIndex(
      (e) =>
        e.type === EventType.TEXT_MESSAGE_END &&
        (e as { messageId?: string }).messageId === "m1",
    );
    const toolEndIdx = connectEvents.findIndex(
      (e) =>
        e.type === EventType.TOOL_CALL_END &&
        (e as { toolCallId?: string }).toolCallId === "tc1",
    );
    for (const idx of [msgEndIdx, toolEndIdx]) {
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(finishIdx);
    }
    // …no RUN_ERROR anywhere, and the live run finished at the end.
    expect(connectEvents.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    expect(
      connectEvents[connectEvents.length - 1]?.type,
    ).toBe(EventType.RUN_FINISHED);
  });

  it("stop() defers the lock release to the aborted run's own teardown", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A: hangs; stop() does NOT end it (throwOnRelease → its catch path
    // persists the partial run, then tears down).
    const a = startControlled("t-race", "run-A", { throwOnRelease: true });
    await a.started;

    // Stop A: abort is requested, but the lock is NOT released here —
    // the aborted run keeps it through its persistence window. The old
    // behavior released the lock in stop(), letting a replacement run
    // race the aborted run's storeRun/captureThreadData (interleaved
    // snapshots, out-of-order history) and making the abort-failure
    // restore path able to overwrite a successor's lock with a stale
    // run id (stuck is_running forever).
    const stopped = await runWithUser(user1, () =>
      runner.stop({ threadId: "t-race" }),
    );
    expect(stopped).toBe(true);

    // A replacement run attempted while the aborted run still holds the
    // lock is refused — it can only start once A's teardown releases.
    const refused = await runAs(runner, user1, "t-race", "run-B");
    expect((refused.error as Error).message).toBe("Thread already running");

    // Release A: the catch path persists, then the teardown releases the
    // lock (current_run_id still matches run-A — no restore needed).
    a.release();
    await a.settled;

    const state = await query<{
      is_running: boolean;
      current_run_id: string | null;
    }>(`SELECT is_running, current_run_id FROM run_state WHERE thread_id = 't-race'`);
    expect(state.rows[0]?.is_running).toBe(false);

    // The thread is runnable again — and the owner can still stop a NEW
    // run (the map entry handling is intact for the replacement).
    const b = startControlled("t-race", "run-B2", { abortReleases: true });
    await b.started;
    const stopB = await runWithUser(user1, () => runner.stop({ threadId: "t-race" }));
    expect(stopB).toBe(true);
    expect(b.abortRun).toHaveBeenCalledTimes(1);
    await b.settled;
  });

  it("a connect() landing after storeRun but before teardown does not replay the run twice", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Window: the success path persists the run (storeRun) and THEN
    // tears down (release + map cleanup). A connect() in between used to
    // bridge the in-flight subject on top of a replay that already
    // contained the persisted run — duplicating every non-message event
    // (the messageId dedup doesn't cover TOOL_CALL_START, which the
    // AG-UI verifier rejects outright). Now: when the replay snapshot
    // already contains the in-flight run id, the bridge is skipped.
    const gate: { open: boolean; waiting: (() => void)[] } = {
      open: false,
      waiting: [],
    };
    const original = (
      runner as unknown as {
        captureThreadData: (...args: unknown[]) => Promise<void>;
      }
    ).captureThreadData;
    const spy = vi
      .spyOn(
        runner as unknown as {
          captureThreadData: (...args: unknown[]) => Promise<void>;
        },
        "captureThreadData",
      )
      .mockImplementation(async function (this: unknown, ...args: unknown[]) {
        if (!gate.open) {
          await new Promise<void>((resolve) => gate.waiting.push(resolve));
        }
        return original.apply(runner, args);
      });

    const toolCallAgent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(),
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        const ev = (type: EventType, extra: Record<string, unknown>) =>
          hooks.onEvent({ event: { type, ...extra } as unknown as BaseEvent });
        ev(EventType.RUN_STARTED, { threadId: "t-connect-dup", runId: "run-dup" });
        ev(EventType.TEXT_MESSAGE_START, { messageId: "m1", role: "assistant" });
        ev(EventType.TEXT_MESSAGE_CONTENT, { messageId: "m1", delta: "hi" });
        ev(EventType.TEXT_MESSAGE_END, { messageId: "m1" });
        ev(EventType.TOOL_CALL_START, { toolCallId: "tc1", toolCallName: "ping" });
        ev(EventType.TOOL_CALL_ARGS, { toolCallId: "tc1", delta: "{}" });
        ev(EventType.TOOL_CALL_END, { toolCallId: "tc1" });
        ev(EventType.RUN_FINISHED, { threadId: "t-connect-dup", runId: "run-dup" });
      },
    } as unknown as AbstractAgent;

    const events: BaseEvent[] = [];
    let settledResolve!: () => void;
    const settled = new Promise<void>((r) => (settledResolve = r));
    const observable = runWithUser(user1, () =>
      runner.run({
        threadId: "t-connect-dup",
        agent: toolCallAgent,
        input: runInput("t-connect-dup", "run-dup"),
      }),
    );
    observable.subscribe({
      next: (e) => events.push(e),
      complete: () => settledResolve(),
      error: () => settledResolve(),
    });

    // Wait until the run is persisted but captureThreadData (and thus the
    // teardown) is still blocked.
    await vi.waitFor(async () => {
      const persisted = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM agent_runs WHERE thread_id = 't-connect-dup' AND run_id = 'run-dup'`,
      );
      expect(persisted.rows[0]?.n).toBe("1");
    });

    // connect() while the run is in-flight-but-persisted.
    const connectEvents: BaseEvent[] = [];
    let connectDone = false;
    runWithUser(user1, () =>
      runner.connect({ threadId: "t-connect-dup" }),
    ).subscribe({
      next: (e) => connectEvents.push(e),
      complete: () => {
        connectDone = true;
      },
      error: () => {
        connectDone = true;
      },
    });
    await vi.waitFor(() => expect(connectDone).toBe(true));

    // The replay carried the run exactly once: one TOOL_CALL_START for tc1.
    const toolCallStarts = connectEvents.filter(
      (e) => e.type === EventType.TOOL_CALL_START,
    );
    expect(toolCallStarts).toHaveLength(1);

    // Un-block the run so its teardown completes cleanly.
    gate.open = true;
    for (const resolve of gate.waiting) resolve();
    await settled;
    spy.mockRestore();
  });

  it("a pre-run failure errors the stream and releases the lock", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const spy = vi
      .spyOn(
        runner as unknown as { getLatestRunId: () => Promise<string | null> },
        "getLatestRunId",
      )
      .mockRejectedValue(new Error("db down"));

    const result = await runAs(runner, user1, "t-pretry", "run-P");
    expect((result.error as Error).message).toBe("db down");

    // The lock was released — the thread is runnable again (the old code
    // abandoned the run here: stuck is_running, client hung).
    const state = await query<{ is_running: boolean }>(
      `SELECT is_running FROM run_state WHERE thread_id = 't-pretry'`,
    );
    expect(state.rows[0]?.is_running).toBe(false);
    spy.mockRestore();
  });

  it("a mid-run persistence failure still completes the stream and releases the lock", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The agent fails mid-run (throw-on-release) AND storeRun fails in
    // the catch path — the teardown must survive both and finish.
    const spy = vi
      .spyOn(
        runner as unknown as {
          storeRun: (...args: unknown[]) => Promise<void>;
        },
        "storeRun",
      )
      .mockRejectedValue(new Error("persist down"));

    const a = startControlled("t-persist", "run-X", { throwOnRelease: true });
    await a.started;
    a.release();
    await a.settled;

    const state = await query<{ is_running: boolean }>(
      `SELECT is_running FROM run_state WHERE thread_id = 't-persist'`,
    );
    expect(state.rows[0]?.is_running).toBe(false);
    spy.mockRestore();
  });

  for (const [label, message] of [
    ["endpoint-unreachable", AGENT_ENDPOINT_UNREACHABLE_MESSAGE],
    ["credential-undecryptable", AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE],
  ] as const) {
    it(`a mid-run ${label} throw reaches the live stream as its RUN_ERROR copy`, async (ctx) => {
      ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
      // #599: the two server-minted constants are thrown DURING
      // agent.runAgent (the SSRF fetch guard / the credential middleware),
      // so finalizeRunEvents used to append only its generic abrupt-end
      // RUN_ERROR and the client classifier never exact-matched the
      // constant. The caught message must become the RUN_ERROR message —
      // and the persisted copy must match the live stream.
      const threadId = `t-midrun-${label}`;
      const runId = `run-midrun-${label}`;
      const failed = startControlled(threadId, runId, {
        throwOnRelease: true,
        throwWith: message,
      });
      await failed.started;
      failed.release();
      await failed.settled;

      const runError = failed.events.find(
        (event) => event.type === EventType.RUN_ERROR,
      ) as { message?: string; code?: string } | undefined;
      expect(runError?.message).toBe(message);
      expect(runError?.code).toBe("INCOMPLETE_STREAM");

      const persisted = await query<{ events: BaseEvent[] }>(
        `SELECT events FROM agent_runs WHERE thread_id = $1 AND run_id = $2`,
        [threadId, runId],
      );
      expect(JSON.stringify(persisted.rows[0]?.events)).toContain(message);
    });
  }

  it("a generic mid-run throw keeps the abrupt-end copy and never leaks its message", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Only the two shared constants may cross the wire as author-facing
    // text. A raw connection-level message must stay on the server: the
    // RUN_ERROR keeps finalizeRunEvents' generic abrupt-end copy.
    const raw = "connect ECONNREFUSED 10.1.2.3:5432 (internal pool)";
    const failed = startControlled("t-midrun-generic", "run-midrun-generic", {
      throwOnRelease: true,
      throwWith: raw,
    });
    await failed.started;
    failed.release();
    await failed.settled;

    const runError = failed.events.find(
      (event) => event.type === EventType.RUN_ERROR,
    ) as { message?: string; code?: string } | undefined;
    expect(runError?.message).toBe(
      "Run ended without emitting a terminal event",
    );
    expect(runError?.code).toBe("INCOMPLETE_STREAM");
    expect(JSON.stringify(failed.events)).not.toContain(raw);
  });

  it.for([false, true])("keeps an unstarted attachment send out of chat history (existing thread: %s)", async (existing, ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const threadId = "thread-with-rejected-photo";
    const previous: Message = { id: "previous", role: "assistant", content: "Previous reply" };
    if (existing) {
      await seedThread(runner, threadId, "agent-a", "Existing conversation", user1.id);
      await query("INSERT INTO thread_messages (thread_id, messages) VALUES ($1, $2::jsonb)", [threadId, JSON.stringify([previous])]);
    }
    const message: Message = {
      id: "draft-photo", role: "user", content: [attachmentPart({
        id: "afa17ef7-d013-47b9-bfa0-ea2ec9dab02a", name: "photo.jpg", mime: "image/jpeg", size: 1000,
      })],
    };
    const agent = {
      agentId: "agent-a", messages: existing ? [previous, message] : [message],
      runAgent: async () => { throw Object.assign(new Error("Private upstream error"), { status: 413 }); },
    } as unknown as AbstractAgent;
    const events: BaseEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      runWithUser(user1, () => runner.run({
        threadId, agent, input: { ...runInput(threadId, "rejected-photo"), messages: agent.messages },
      })).subscribe({ next: (event) => events.push(event), complete: resolve, error: reject });
    });

    expect(events).toContainEqual(expect.objectContaining({ type: EventType.RUN_ERROR, message: AGENT_ATTACHMENT_TOO_LARGE_MESSAGE }));
    expect(await query("SELECT 1 FROM agent_runs WHERE run_id = $1", ["rejected-photo"])).toMatchObject({ rowCount: 0 });
    const stored = await query<{ messages: Message[] }>("SELECT messages FROM thread_messages WHERE thread_id = $1", [threadId]);
    expect(stored.rows).toEqual(existing ? [{ messages: [previous] }] : []);
    expect(runner.listThreads().map((thread) => thread.id)).toEqual(existing ? [threadId] : []);
    expect(await runner.isRunning({ threadId })).toBe(false);
  });

  it("a stop-requested run that throws still ends with the stop terminal", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // stopRequested wins over the author-actionable branch: a user stop
    // keeps the existing RUN_FINISHED terminal (and no error banner),
    // even when the abort surfaces an SSRF/credential throw. The open tool
    // call makes the guard observable: finalize's synthetic result carries
    // the stop copy, so dropping the guard stamps the author-actionable
    // constant into the tool result instead.
    const failed = startControlled("t-midrun-stop", "run-midrun-stop", {
      throwOnRelease: true,
      throwWith: AGENT_ENDPOINT_UNREACHABLE_MESSAGE,
      abortReleases: true,
      openToolCall: true,
    });
    await failed.started;
    const stopped = await runWithUser(user1, () =>
      runner.stop({ threadId: "t-midrun-stop" }),
    );
    expect(stopped).toBe(true);
    await failed.settled;

    expect(
      failed.events.some((event) => event.type === EventType.RUN_ERROR),
    ).toBe(false);
    expect(failed.events[failed.events.length - 1]?.type).toBe(
      EventType.RUN_FINISHED,
    );
    const stoppedResult = failed.events.find(
      (event) =>
        event.type === EventType.TOOL_CALL_RESULT &&
        (event as { toolCallId?: string }).toolCallId === "tc-stop",
    ) as { content?: string } | undefined;
    expect(JSON.parse(stoppedResult?.content ?? "{}")).toEqual({
      status: "stopped",
      reason: "stop_requested",
      message: "Run stopped by user",
    });
    expect(JSON.stringify(failed.events)).not.toContain(
      AGENT_ENDPOINT_UNREACHABLE_MESSAGE,
    );
  });

  it("refreshes the events cache when a run persists (sync readers see the new run)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The audit's eventsCache staleness finding, verified REAL: the cache
    // was only ever populated by connect(), so after a run the sync
    // readers (CopilotKit's runtime /threads/:id/events and /state HTTP
    // endpoints) served the PRE-RUN history. storeRun now merges the
    // persisted events into the cache.
    expect(runner.getThreadEvents("t-cache")).toEqual([]);

    const outcome = await runAs(runner, user1, "t-cache", "run-cache-1");
    expect(outcome.completed).toBe(true);

    const events = runner.getThreadEvents("t-cache");
    expect(events.some((e) => e.type === EventType.RUN_STARTED)).toBe(true);
    expect(events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);

    // A second run MERGES into the same stream — both runs' events are
    // visible (and the compacted stream stays stable across the merge).
    const second = await runAs(runner, user1, "t-cache", "run-cache-2");
    expect(second.completed).toBe(true);
    const after = runner.getThreadEvents("t-cache");
    const startedRunIds = after
      .filter((e) => e.type === EventType.RUN_STARTED)
      .map((e) => (e as { runId?: string }).runId);
    expect(startedRunIds).toContain("run-cache-1");
    expect(startedRunIds).toContain("run-cache-2");
  });

  it("a failed run's RUN_ERROR is persisted but never lands in the replay cache", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Same filter connect() applies before replaying: the AG-UI verifier
    // locks on a replayed RUN_ERROR mid-stream, so the sync replay surface
    // must never carry one — even though the row itself is persisted.
    const failingAgent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(),
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId: "t-cache-err", runId: "run-err" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;

    const outcome = await new Promise<{ completed: boolean; events: BaseEvent[] }>((resolve) => {
      const events: BaseEvent[] = [];
      runWithUser(user1, () =>
        runner.run({
          threadId: "t-cache-err",
          agent: failingAgent,
          input: runInput("t-cache-err", "run-err"),
        }),
      ).subscribe({
        next: (e) => events.push(e),
        error: () => resolve({ completed: false, events }),
        complete: () => resolve({ completed: true, events }),
      });
    });

    // The RUN_ERROR reached the live stream (the client contract)...
    expect(outcome.events.some((e) => e.type === EventType.RUN_ERROR)).toBe(true);
    // ...was persisted...
    const persisted = await query<{ events: BaseEvent[] }>(
      `SELECT events FROM agent_runs WHERE thread_id = 't-cache-err'`,
    );
    expect(JSON.stringify(persisted.rows[0]?.events)).toContain("RUN_ERROR");
    // ...but the replay cache filters it, keeping the rest.
    const cached = runner.getThreadEvents("t-cache-err");
    expect(cached.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    expect(cached.some((e) => e.type === EventType.RUN_STARTED)).toBe(true);
  });

  it("a failed run followed by a retry: replay closes the open sequences, then terminates the failed run", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The spec requires a producer to close what a run opened BEFORE
    // RUN_FINISHED — and @copilotkit/shared's finalizeRunEvents skips
    // closure when a RUN_ERROR is present, so a persisted errored run
    // keeps its message/tool-call sequences open. The replay's synthetic
    // terminator must therefore close them first, or the reconnect
    // renders a permanently-spinning tool call under a finished run.
    const failingAgent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(),
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId: "t-close", runId: "run-fail-1" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "partial " } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: {
            type: EventType.TOOL_CALL_START,
            toolCallId: "tc1",
            toolCallName: "search",
            parentMessageId: "m1",
          } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TOOL_CALL_ARGS, toolCallId: "tc1", delta: "{}" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;

    await new Promise<void>((resolve) => {
      runWithUser(user1, () =>
        runner.run({
          threadId: "t-close",
          agent: failingAgent,
          input: runInput("t-close", "run-fail-1"),
        }),
      ).subscribe({ complete: () => resolve(), error: () => resolve() });
    });

    // A retry run follows in the same history — this is the case the
    // synthetic terminator exists for (the retry's RUN_STARTED must not
    // trip the verifier's "run still active" lock).
    const retry = await runAs(runner, user1, "t-close", "run-retry");
    expect(retry.completed).toBe(true);

    const cached = runner.getThreadEvents("t-close");
    const syntheticFinishIdx = cached.findIndex(
      (e) =>
        e.type === EventType.RUN_FINISHED &&
        (e as { runId?: string }).runId === "run-fail-1",
    );
    const retryStartIdx = cached.findIndex(
      (e) =>
        e.type === EventType.RUN_STARTED &&
        (e as { runId?: string }).runId === "run-retry",
    );
    expect(syntheticFinishIdx).toBeGreaterThanOrEqual(0);
    expect(retryStartIdx).toBeGreaterThan(syntheticFinishIdx);

    // The failed run's open sequences are closed BEFORE the terminator…
    const msgEndIdx = cached.findIndex(
      (e) =>
        e.type === EventType.TEXT_MESSAGE_END &&
        (e as { messageId?: string }).messageId === "m1",
    );
    const toolEndIdx = cached.findIndex(
      (e) =>
        e.type === EventType.TOOL_CALL_END &&
        (e as { toolCallId?: string }).toolCallId === "tc1",
    );
    const toolResultIdx = cached.findIndex(
      (e) =>
        e.type === EventType.TOOL_CALL_RESULT &&
        (e as { toolCallId?: string }).toolCallId === "tc1",
    );
    for (const idx of [msgEndIdx, toolEndIdx, toolResultIdx]) {
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(syntheticFinishIdx);
    }
    // …and the synthesized tool result carries the failure flavor — the
    // replayed history must not read as a successful turn.
    const result = cached[toolResultIdx] as { content?: string };
    expect(JSON.parse(result.content ?? "{}")).toMatchObject({ status: "error" });
  });

  it("a failed run at the END of history stays unresolved (no synthetic success terminator)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // AG-UI makes resolving a truncated FINAL run the consumer's
    // business — synthesizing RUN_FINISHED for it would re-present the
    // failure the live client watched as a completed turn.
    const failingAgent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(),
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId: "t-unres", runId: "run-fail" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.RUN_ERROR, message: "boom" } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;

    await new Promise<void>((resolve) => {
      runWithUser(user1, () =>
        runner.run({
          threadId: "t-unres",
          agent: failingAgent,
          input: runInput("t-unres", "run-fail"),
        }),
      ).subscribe({ complete: () => resolve(), error: () => resolve() });
    });

    const cached = runner.getThreadEvents("t-unres");
    expect(cached.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    // No terminator: the run stays visibly incomplete.
    expect(cached.some((e) => e.type === EventType.RUN_FINISHED)).toBe(false);
    expect(cached.some((e) => e.type === EventType.RUN_STARTED)).toBe(true);
  });
});

describe("PostgresAgentRunner — run_id uniqueness scoped per thread", () => {
  // Issue #65 item 1: agent_runs.run_id carried a GLOBAL unique constraint
  // (0001's inline UNIQUE), so a client reusing its own run_id on a second
  // run — on another thread — hit 23505 at storeRun and the run was
  // silently dropped from history. Migration 0016 replaced the global
  // constraint with a composite unique (thread_id, run_id). Uniqueness
  // semantics can only be pinned on REAL Postgres — pg-mem does not
  // enforce CREATE UNIQUE INDEX — so the same skip discipline as the
  // suites above applies.
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  // storeRun is private; the file's established cast pattern reaches it
  // directly. It is the only INSERT into agent_runs in the runner.
  function storeRun(threadId: string, runId: string): Promise<void> {
    return runWithUser(user1, () =>
      (
        runner as unknown as {
          storeRun: (
            t: string,
            r: string,
            e: BaseEvent[],
            i: ReturnType<typeof runInput>,
            p: string | null,
          ) => Promise<void>;
        }
      ).storeRun(threadId, runId, [], runInput(threadId, runId), null),
    );
  }

  it("rejects a duplicate run_id within the same thread with 23505 (intended duplicate detection)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await storeRun("t-uniq", "run-x");
    // Within ONE thread the (thread_id, run_id) pair is still unique — a
    // second persist of the same run is a hard duplicate, exactly as the
    // old global constraint treated it. The semantics that changed are
    // cross-thread only.
    await expect(storeRun("t-uniq", "run-x")).rejects.toMatchObject({
      code: "23505",
    });
    const rows = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM agent_runs WHERE thread_id = 't-uniq' AND run_id = 'run-x'`,
    );
    expect(rows.rows[0]?.c).toBe(1);
  });

  it("persists the same run_id on a different thread — the case the global constraint dropped", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Pre-migration this second INSERT raised 23505 (the global UNIQUE on
    // run_id ignores thread_id) and the run was lost from history.
    await storeRun("t-uniq-a", "run-shared");
    await storeRun("t-uniq-b", "run-shared");
    const rows = await query<{ thread_id: string }>(
      `SELECT thread_id FROM agent_runs WHERE run_id = 'run-shared' ORDER BY thread_id`,
    );
    expect(rows.rows.map((r) => r.thread_id)).toEqual(["t-uniq-a", "t-uniq-b"]);
    // The second thread's run merged into the sync readers' cache (the
    // rowCount gate only skips merge for tombstoned threads).
    expect(caches(runner).eventsCache.has("t-uniq-b")).toBe(true);
  });

  it("the schema carries the composite unique index and no global run_id unique index", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const indexes = await query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'agent_runs'`,
    );
    // The old global constraint (agent_runs_run_id_key) is gone; the only
    // unique indexes left are the primary key and the composite.
    const uniqueNames = indexes.rows
      .filter((r) => r.indexdef.includes("UNIQUE"))
      .map((r) => r.indexname)
      .sort();
    expect(uniqueNames).toEqual(["agent_runs_pkey", "agent_runs_thread_run_uniq"]);
    const composite = indexes.rows.find(
      (r) => r.indexname === "agent_runs_thread_run_uniq",
    );
    expect(composite?.indexdef).toContain("(thread_id, run_id)");
  });
});

describe("PostgresAgentRunner — deleted-thread tombstones (delete vs run)", () => {
  // Issue #65 item 2. deleteThread deletes the four tables in one
  // transaction and marks the live connection (ACTIVE_CONNECTIONS) — but
  // the marker only reaches runs whose connection was registered BEFORE
  // the delete's map read. Two windows remained: a run that registers
  // after that read (its acquire can wait out the delete transaction's
  // run_state row lock), and a run that starts after the commit (the
  // ownership gate reads a deleted thread as a "creatable" brand-new
  // thread). deleteThread now writes a deleted_threads tombstone in the
  // same transaction; startRun refuses a tombstoned id and the
  // persistence window (storeRun + captureThreadData) skips writing.
  // Real Postgres: row locks, upserts and the recursive-CTE historic read.
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  interface RunRequestShaped {
    threadId: string;
    agent: AbstractAgent;
    input: ReturnType<typeof runInput>;
  }

  it("a run started after the delete commits is refused and persists nothing (delete-then-start)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await seedThread(runner, "t-dts", "agent-a", "Doomed chat", user1.id);

    const deleted = await runWithUser(user1, () =>
      runner.deleteThread("t-dts", user1.id, user1.orgId),
    );
    expect(deleted).toBe(true);
    // The tombstone committed atomically with the row deletes.
    const tomb = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM deleted_threads WHERE thread_id = 't-dts'`,
    );
    expect(tomb.rows[0]?.c).toBe(1);

    // A run on the now-deleted id: the ownership gate reads it as
    // non-existent ("creatable"), the lock is claimed, then the tombstone
    // gate releases the lock and refuses.
    const result = await runAs(runner, user1, "t-dts", "run-after");
    expect((result.error as Error).message).toBe("Thread not found");

    // Nothing was written: no history, no snapshot, no lock row, no
    // sidebar cache entry — the deletion stands.
    const runs = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM agent_runs WHERE thread_id = 't-dts'`,
    );
    const meta = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM thread_metadata WHERE thread_id = 't-dts'`,
    );
    const state = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM run_state WHERE thread_id = 't-dts'`,
    );
    expect(runs.rows[0]?.c).toBe(0);
    expect(meta.rows[0]?.c).toBe(0);
    expect(state.rows[0]?.c).toBe(0);
    expect(runner.getThreadMessages("t-dts")).toEqual([]);
    expect(runner.getThreadEvents("t-dts")).toEqual([]);
  });

  it("a run whose acquire was in flight when the delete committed is refused cleanly (start-then-delete)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Holder-transaction interleaving (the credentials-route pattern): the
    // holder replicates deleteThread's transaction but stays OPEN, holding
    // the run_state row's lock. The run fires into that state — its
    // ownership check reads pre-delete data, then acquireRunState's
    // conditional upsert BLOCKS on the locked row. The holder commits, the
    // delete wins, and the acquire returns having claimed a fresh lock row
    // on a thread that no longer exists — the registration-late state the
    // in-memory marker cannot reach. The tombstone gate must refuse it.
    // No sleeps: the row lock, not timing, forces the interleaving.
    await seedThread(runner, "t-race", "agent-a", "Race chat", user1.id);
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id)
       VALUES ('t-race', false, NULL)`,
    );

    // Plain spy — call-through with call tracking only.
    const ownershipSpy = vi.spyOn(
      runner as unknown as {
        getThreadOwnership: (t: string) => Promise<unknown>;
      },
      "getThreadOwnership",
    );

    let outcome: Promise<{
      events: BaseEvent[];
      error: unknown;
      completed: boolean;
    }> | null = null;
    await withTransaction(async (holder) => {
      // deleteThread's transaction, held open.
      await holder.query(`DELETE FROM agent_runs WHERE thread_id = $1`, ["t-race"]);
      await holder.query(`DELETE FROM run_state WHERE thread_id = $1`, ["t-race"]);
      await holder.query(`DELETE FROM thread_messages WHERE thread_id = $1`, ["t-race"]);
      await holder.query(`DELETE FROM thread_metadata WHERE thread_id = $1`, ["t-race"]);
      await holder.query(
        `INSERT INTO deleted_threads (thread_id) VALUES ($1) ON CONFLICT (thread_id) DO NOTHING`,
        ["t-race"],
      );
      // The run starts INSIDE the held-delete window; the spy confirms it
      // passed the ownership check (and is now blocked at the lock).
      outcome = runAs(runner, user1, "t-race", "run-late");
      await vi.waitFor(() => expect(ownershipSpy).toHaveBeenCalled());
    });
    ownershipSpy.mockRestore();

    const result = await outcome!;
    expect((result.error as Error).message).toBe("Thread not found");

    // The holder replicates only deleteThread's SQL; its post-commit cache
    // clears are replicated here so the assertion below checks what the
    // real interleaving leaves: the run must not have re-seeded anything.
    caches(runner).threadCache.delete("t-race");
    caches(runner).messageCache.delete("t-race");
    caches(runner).eventsCache.delete("t-race");

    // The gate released the just-claimed lock row (no orphan) and nothing
    // was persisted — the delete's cleanup stands.
    const runs = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM agent_runs WHERE thread_id = 't-race'`,
    );
    const meta = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM thread_metadata WHERE thread_id = 't-race'`,
    );
    const state = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM run_state WHERE thread_id = 't-race'`,
    );
    expect(runs.rows[0]?.c).toBe(0);
    expect(meta.rows[0]?.c).toBe(0);
    expect(state.rows[0]?.c).toBe(0);
    expect(runner.listThreads().some((t) => t.id === "t-race")).toBe(false);
  });

  it("the persistence window skips writes for a tombstoned thread even without the connection marker", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Deterministic seam for the marker-miss interleaving: the tombstone
    // is committed and NO connection marker exists — precisely the state
    // a run lands in when it registers its ACTIVE_CONNECTIONS entry after
    // deleteThread's map read. storeRun + captureThreadData are driven
    // directly (the file's established private-method pattern); a true
    // concurrent replay of that registration race would only re-derive
    // this same state.
    await query(`INSERT INTO deleted_threads (thread_id) VALUES ($1)`, ["t-tomb"]);

    const request = {
      threadId: "t-tomb",
      agent: {
        agentId: "agent-a",
        messages: [{ id: "m1", role: "user", content: "hello" }],
      },
      input: runInput("t-tomb", "run-tomb"),
    } as unknown as RunRequestShaped;

    await runWithUser(user1, () =>
      (
        runner as unknown as {
          storeRun: (
            t: string,
            r: string,
            e: BaseEvent[],
            i: ReturnType<typeof runInput>,
            p: string | null,
          ) => Promise<void>;
        }
      ).storeRun("t-tomb", "run-tomb", [], runInput("t-tomb", "run-tomb"), null),
    );
    await runWithUser(user1, () =>
      (
        runner as unknown as {
          captureThreadData: (r: RunRequestShaped) => Promise<void>;
        }
      ).captureThreadData(request),
    );

    // No rows resurrected, no caches re-seeded.
    const runs = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM agent_runs WHERE thread_id = 't-tomb'`,
    );
    const msgs = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM thread_messages WHERE thread_id = 't-tomb'`,
    );
    const meta = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM thread_metadata WHERE thread_id = 't-tomb'`,
    );
    expect(runs.rows[0]?.c).toBe(0);
    expect(msgs.rows[0]?.c).toBe(0);
    expect(meta.rows[0]?.c).toBe(0);
    expect(caches(runner).eventsCache.has("t-tomb")).toBe(false);
    expect(caches(runner).threadCache.has("t-tomb")).toBe(false);

    // Positive control: the same writes on a NON-tombstoned thread land —
    // the skip is tombstone-driven, not a broken write path.
    await runWithUser(user1, () =>
      (
        runner as unknown as {
          storeRun: (
            t: string,
            r: string,
            e: BaseEvent[],
            i: ReturnType<typeof runInput>,
            p: string | null,
          ) => Promise<void>;
        }
      ).storeRun("t-live", "run-live", [], runInput("t-live", "run-live"), null),
    );
    const live = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM agent_runs WHERE thread_id = 't-live' AND run_id = 'run-live'`,
    );
    expect(live.rows[0]?.c).toBe(1);
    // The merge into the sync readers' cache ran (rowCount 1 path).
    expect(caches(runner).eventsCache.has("t-live")).toBe(true);
  });

  it("deleteThread prunes tombstones past the retention window", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // A tombstone older than the retention is swept by the delete
    // transaction's opportunistic prune; recent ones survive.
    await query(
      `INSERT INTO deleted_threads (thread_id, deleted_at)
       VALUES ('t-ancient', now() - interval '40 days')`,
    );
    await seedThread(runner, "t-sweep", "agent-a", "Sweep chat", user1.id);
    const deleted = await runWithUser(user1, () =>
      runner.deleteThread("t-sweep", user1.id, user1.orgId),
    );
    expect(deleted).toBe(true);

    const rows = await query<{ thread_id: string }>(
      `SELECT thread_id FROM deleted_threads`,
    );
    expect(rows.rows.map((r) => r.thread_id)).toEqual(["t-sweep"]);
  });

  it("deleteThread's sweep clears run_state rows orphaned behind tombstoned ids", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // Issue #140 item 1. teardownRun's re-release is guarded by
    // current_run_id, but a delete committing between the guard SELECT and
    // setRunState's upsert re-inserts a bare (is_running=false,
    // current_run_id=NULL) row for the deleted id. The orphan is invisible
    // today (boot reset clears it; startRun refuses the id) — the sweep
    // pins that it never survives past the next delete, while the
    // tombstone itself keeps gating the id until its age prunes it.
    await query(`INSERT INTO deleted_threads (thread_id) VALUES ($1)`, ["t-orphan"]);
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id)
       VALUES ('t-orphan', false, NULL)`,
    );
    // An aged tombstone with the same orphan: its tombstone is pruned AND
    // its run_state row swept in the same transaction.
    await query(
      `INSERT INTO deleted_threads (thread_id, deleted_at)
       VALUES ('t-ancient', now() - interval '40 days')`,
    );
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id)
       VALUES ('t-ancient', true, 'run-ancient')`,
    );

    // Positive control: a live thread's lock row is NOT the sweep's
    // business — only tombstoned ids are.
    await seedThread(runner, "t-live", "agent-a", "Live chat", user1.id);
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id)
       VALUES ('t-live', false, NULL)`,
    );

    const deleted = await runWithUser(user1, () =>
      runner.deleteThread("t-live", user1.id, user1.orgId),
    );
    expect(deleted).toBe(true);

    // The orphan rows are gone — both the fresh tombstone's and the aged
    // one's — while the tombstones themselves survive until age prunes
    // them (the aged one was pruned by the same transaction).
    const orphan = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM run_state WHERE thread_id = 't-orphan'`,
    );
    const ancient = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM run_state WHERE thread_id = 't-ancient'`,
    );
    expect(orphan.rows[0]?.c).toBe(0);
    expect(ancient.rows[0]?.c).toBe(0);
    const tombs = await query<{ thread_id: string }>(
      `SELECT thread_id FROM deleted_threads ORDER BY thread_id`,
    );
    expect(tombs.rows.map((r) => r.thread_id)).toEqual(["t-live", "t-orphan"]);

    // End state: nothing else in run_state — the deleted thread's own row
    // went with the delete and nothing re-created it.
    const state = await query<{ c: number }>(
      `SELECT count(*)::int AS c FROM run_state`,
    );
    expect(state.rows[0]?.c).toBe(0);
  });
});

describe("PostgresAgentRunner — sync cache reads (getThreadMessages / getThreadState)", () => {
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99) and
    // won't isolate state between tests, so fixtures wipe PG directly via
    // awaited query() (see the stop-first suite's beforeEach for the #97
    // flake history behind that pattern).
    await runner.awaitRefreshed();
  });

  it("getThreadMessages returns empty array when thread not in cache", () => {
    const msgs = runner.getThreadMessages("t-none");
    expect(msgs).toEqual([]);
  });

  it("getThreadMessages returns the cached snapshot (sync read)", () => {
    const messages: Message[] = [
      { id: "m1", role: "user", content: "hello" } as Message,
      { id: "m2", role: "assistant", content: "hi there" } as Message,
    ];
    caches(runner).messageCache.set("t-msgs", messages);

    const msgs = runner.getThreadMessages("t-msgs");
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[1].role).toBe("assistant");
  });

  it("getThreadState returns null when no events cached for thread", () => {
    expect(runner.getThreadState("t-empty")).toBeNull();
  });

  it("getThreadState returns null when no STATE_SNAPSHOT in cached events", () => {
    caches(runner).eventsCache.set("t-nostate", [
      { type: EventType.RUN_STARTED, threadId: "t-nostate" } as unknown as BaseEvent,
    ]);
    expect(runner.getThreadState("t-nostate")).toBeNull();
  });

  it("getThreadState returns the latest snapshot from cached events", () => {
    caches(runner).eventsCache.set("t-state", [
      { type: EventType.RUN_STARTED, threadId: "t-state" } as unknown as BaseEvent,
      {
        type: EventType.STATE_SNAPSHOT,
        snapshot: { step: 1 },
      } as unknown as BaseEvent,
      {
        type: EventType.STATE_SNAPSHOT,
        snapshot: { step: 2, final: true },
      } as unknown as BaseEvent,
    ]);
    expect(runner.getThreadState("t-state")).toEqual({ step: 2, final: true });
  });

  it("clearThreads is a deliberate no-op — nothing deleted, nothing mutated", async () => {
    // #99: the old body cleared all 3 caches and fire-and-forget an
    // unscoped DELETE-all (clearThreadsAsync()); landing mid-run it erased
    // the live run's run_state lock row — enabling concurrent-run history
    // interleaving and wedging stop(). The interface method must now do
    // NOTHING: a global wipe has no legitimate owner in a multi-tenant DB,
    // and the only HTTP path is 403'd at the copilotkit route. Seeding a
    // thread + live lock row and asserting every row and cache entry
    // survives makes this the anti-regression guard — restore any delete
    // or cache-clear body and it fails.
    await seedThread(runner, "t-noop", "agent-a", "Keeper", user1.id);
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id)
       VALUES ('t-noop', true, 'run-t-noop')`,
    );
    await query(
      `INSERT INTO thread_messages (thread_id, messages)
       VALUES ($1, $2::jsonb)`,
      ["t-noop", JSON.stringify([{ id: "m1", role: "user", content: "hi" }])],
    );
    caches(runner).messageCache.set("t-noop", [
      { id: "m1", role: "user", content: "hi" } as Message,
    ]);
    caches(runner).eventsCache.set("t-noop", [
      { type: EventType.STATE_SNAPSHOT, snapshot: { step: 1 } } as unknown as BaseEvent,
    ]);

    runner.clearThreads();

    // No cache mutation either — a cache-only clear would be equally
    // wrong: the caches are read-through from PG, so the "clear"
    // un-clears itself on the next refreshCacheFromDB().
    expect(runner.listThreads()).toHaveLength(1);
    expect(runner.getThreadMessages("t-noop")).toHaveLength(1);
    expect(runner.getThreadEvents("t-noop")).toHaveLength(1);
    expect(runner.getThreadState("t-noop")).toEqual({ step: 1 });

    // Every row of every table survives — above all the live run's lock
    // row in run_state.
    const runs = await query<{ c: number }>("SELECT count(*)::int as c FROM agent_runs");
    // The lock row verbatim — a bare-column select, not an aggregate (the
    // count(*) forms below can't carry it; pg-mem nulls bare columns).
    const lockRow = await query<{
      thread_id: string;
      is_running: boolean;
      current_run_id: string | null;
    }>("SELECT thread_id, is_running, current_run_id FROM run_state");
    const msgs = await query<{ c: number }>("SELECT count(*)::int as c FROM thread_messages");
    const meta = await query<{ c: number }>("SELECT count(*)::int as c FROM thread_metadata");
    expect(runs.rows[0]?.c).toBe(1);
    expect(lockRow.rows).toHaveLength(1);
    expect(lockRow.rows[0]).toMatchObject({
      thread_id: "t-noop",
      is_running: true,
      current_run_id: "run-t-noop",
    });
    expect(msgs.rows[0]?.c).toBe(1);
    expect(meta.rows[0]?.c).toBe(1);
  });
});

describe("redactReservedContext", () => {
  // The reserved set the run gate injects into input.context: the model
  // key, tool contract dep keys, and mcp_connectors (org connector
  // URLs+tokens). Mirrors what storeRun assembles from the runner ALS.
  const reserved = new Set(["openai_api_key", "x_consumer_key", "mcp_connectors"]);

  it("filters context items whose description is a reserved dep key", () => {
    const input = {
      context: [
        { description: "openai_api_key", value: "sk-secret" },
        { description: "user_note", value: "keep me" },
        { description: "mcp_connectors", value: [{ url: "https://x", token: "t" }] },
      ],
    };
    const out = redactReservedContext(input, reserved);
    expect(out).toEqual({ context: [{ description: "user_note", value: "keep me" }] });
  });

  it("matches on name as well as description", () => {
    const input = { context: [{ name: "x_consumer_key", value: "v" }, { name: "safe", value: 1 }] };
    expect(redactReservedContext(input, reserved)).toEqual({ context: [{ name: "safe", value: 1 }] });
  });

  it("returns the same object untouched when nothing is reserved", () => {
    const input = { context: [{ description: "safe", value: 1 }] };
    expect(redactReservedContext(input, reserved)).toBe(input);
  });

  it("leaves non-array and missing context alone", () => {
    const notArray = { context: "nope" };
    expect(redactReservedContext(notArray, reserved)).toBe(notArray);
    const noContext = { messages: [] };
    expect(redactReservedContext(noContext, reserved)).toBe(noContext);
    expect(redactReservedContext(undefined, reserved)).toBeUndefined();
  });

  it("keeps non-object context items", () => {
    const input = { context: ["raw-string", 42, null] };
    expect(redactReservedContext(input, reserved)).toBe(input);
  });

  it("redacts events carrying an embedded input (RUN_STARTED shape)", () => {
    const event = {
      type: EventType.RUN_STARTED,
      input: {
        context: [
          { description: "openai_api_key", value: "sk-secret" },
          { description: "user_doc", value: "keep" },
        ],
      },
    };
    const out = redactReservedEvent(event, reserved);
    expect((out as { input: { context: unknown[] } }).input.context).toEqual([
      { description: "user_doc", value: "keep" },
    ]);
    // Original event object is not mutated.
    expect((event as { input: { context: unknown[] } }).input.context).toHaveLength(2);
  });

  it("returns events without an embedded input untouched", () => {
    const event = { type: EventType.RUN_STARTED };
    expect(redactReservedEvent(event, reserved)).toBe(event);
  });

  it("strips the mission keys even with an empty runner ALS (unconditional reserved set)", () => {
    // storeRun/live redaction build their set via reservedDepKeysForRun().
    // Outside a run ALS scope (or when the gate's list was lost) only the
    // unconditional keys remain — mission_context and
    // mission_callback_token MUST be among them: persisting the callback
    // token would expose it to every browser replaying the thread.
    const unconditional = reservedDepKeysForRun();
    const input = {
      context: [
        { description: "mission_context", value: '{"mission_id":"m-1"}' },
        { description: "mission_callback_token", value: "jwt-mission-token" },
        { description: "user_note", value: "keep me" },
      ],
    };
    expect(redactReservedContext(input, unconditional)).toEqual({
      context: [{ description: "user_note", value: "keep me" }],
    });
    const event = {
      type: EventType.RUN_STARTED,
      input: {
        context: [
          { description: "mission_callback_token", value: "jwt-mission-token" },
          { description: "user_doc", value: "keep" },
        ],
      },
    };
    const out = redactReservedEvent(event, unconditional);
    expect((out as { input: { context: unknown[] } }).input.context).toEqual([
      { description: "user_doc", value: "keep" },
    ]);

    // A mixed-case echo (an upstream that title-cases keys) must not slip
    // past the exact-string set.
    expect(
      redactReservedContext(
        {
          context: [
            { description: "Mission_Callback_Token", value: "jwt" },
            { description: "Mission_Context", value: "{}" },
            { description: "user_note", value: "keep me" },
          ],
        },
        unconditional,
      ),
    ).toEqual({ context: [{ description: "user_note", value: "keep me" }] });
  });
});

describe("PostgresAgentRunner — redaction chain integration (live ALS → stream → persisted)", () => {
  // The pure-function tests above pin redactReservedContext/Event in
  // isolation. This suite pins the WIRING — the part a unit test can't:
  // a real run inside a real runWithRunnerContext ALS scope (the way the
  // copilotkit route invokes it), whose reserved set flows through
  // getReservedDepKeys() into BOTH the live onEvent redaction and the
  // storeRun persistence redaction. Needs real Postgres (recursive CTE).
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    // No runner.clearThreads() here — it's a deliberate no-op (#99) and
    // won't isolate state between tests, so fixtures wipe PG directly via
    // awaited query() (see the stop-first suite's beforeEach for the #97
    // flake history behind that pattern).
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  it("drops the run's injected secrets from the live stream and the persisted row; client context survives", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");

    const reservedDepKeys = ["sk_test_model_key_12345", "tavily_api_key"];
    const contextItems = [
      { description: "sk_test_model_key_12345", value: "sk-secret-value" },
      { description: "tavily_api_key", value: "tvly-secret-value" },
      // A non-reserved item (the client's own context) must survive both
      // redaction passes.
      { description: "user_note", value: "not-a-secret" },
    ];

    // Emits RUN_STARTED withOUT an input — startRun fills it from
    // request.input (whose context here is the gate's injected set), the
    // exact path the live redaction must cover.
    const agent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(),
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId: "t-redact", runId: "run-redact" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TEXT_MESSAGE_START, messageId: "m1", role: "assistant" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "hi" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.TEXT_MESSAGE_END, messageId: "m1" } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.RUN_FINISHED, threadId: "t-redact", runId: "run-redact" } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;

    // The run must start INSIDE the runner-context ALS — the same way
    // the copilotkit route wraps builder runs (user + stashed deps +
    // reserved keys in one scope), and the WHOLE lifecycle is awaited
    // inside that scope: a fire-and-forget scope here would let the ALS
    // exit before the run finished, which is not how the route behaves.
    const events: BaseEvent[] = [];
    const outcome = await runWithRunnerContext(
      user1,
      contextItems,
      reservedDepKeys,
      async () => {
        const observable = runner.run({
          threadId: "t-redact",
          agent,
          input: {
            threadId: "t-redact",
            runId: "run-redact",
            messages: [{ id: "m1", role: "user", content: "hello" }],
            state: {},
            tools: [],
            context: contextItems,
            forwardedProps: {},
          },
        });
        return new Promise<{ completed: boolean; error: unknown }>((resolve) => {
          observable.subscribe({
            next: (e) => events.push(e),
            error: (err) => resolve({ completed: false, error: err }),
            complete: () => resolve({ completed: true, error: null }),
          });
        });
      },
    );
    expect(outcome.completed).toBe(true);

    // ── Live stream: the RUN_STARTED the browser would have seen ─────
    const liveStarted = events.find((e) => e.type === EventType.RUN_STARTED) as {
      input?: { context?: { description: string; value: string }[] };
    };
    expect(liveStarted.input?.context).toBeDefined();
    const liveDescriptions = liveStarted.input!.context!.map((c) => c.description);
    expect(liveDescriptions).toEqual(["user_note"]);
    const liveRaw = JSON.stringify(events);
    expect(liveRaw).not.toContain("sk-secret-value");
    expect(liveRaw).not.toContain("tvly-secret-value");

    // ── Persisted: the agent_runs row (events + input) is clean ──────
    const stored = await query<{ events: unknown; input: unknown }>(
      `SELECT events, input FROM agent_runs WHERE thread_id = 't-redact' AND run_id = 'run-redact'`,
    );
    expect(stored.rows).toHaveLength(1);
    const storedRaw = JSON.stringify(stored.rows[0]);
    expect(storedRaw).not.toContain("sk-secret-value");
    expect(storedRaw).not.toContain("tvly-secret-value");
    // The client's own context item survives in the persisted input.
    expect(storedRaw).toContain("not-a-secret");
  });
});

describe("PostgresAgentRunner — messageCache capture-vs-connect race (#141)", () => {
  // The read-through message write in startConnect can regress below a
  // concurrent run's captureThreadData write: the connect's
  // `SELECT messages FROM thread_messages` RESOLUTION can land after the
  // capture's cache write while its statement snapshot predates the
  // capture's commit — the stale fetch then clobbers the fresh capture,
  // and the sync readers (getThreadMessages → /threads/:id/messages)
  // serve history missing the just-finished run until the next write on
  // the thread. Messages carry no version and the stale SELECT cannot
  // know it is stale, so the eventsCache guard's data comparison has no
  // message-side equivalent — the fix is serialization (a per-thread
  // keyed lock around both messageCache writers). Deterministic repro
  // (#141): a promise gate parks the RESOLUTION of that SELECT while
  // run-2 completes its persistence window; on unfixed code the capture's
  // cache write lands during the park and the released stale fetch
  // clobbers it. Real Postgres: the replay path's recursive CTE (same
  // skip discipline as the suites above).
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  function insertRun(threadId: string, runId: string, events: BaseEvent[]): Promise<unknown> {
    return query(
      `INSERT INTO agent_runs (thread_id, run_id, parent_run_id, events, input, version)
       VALUES ($1, $2, NULL, $3::jsonb, $4::jsonb, 1)`,
      [threadId, runId, JSON.stringify(events), JSON.stringify({})],
    );
  }

  // An agent carrying the `messages` property captureThreadData reads for
  // its thread_messages + messageCache writes (the shape real agents
  // carry).
  function messagesAgent(threadId: string, runId: string, messages: Message[]) {
    return {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(),
      messages,
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId, runId } as unknown as BaseEvent,
        });
        hooks.onEvent({
          event: { type: EventType.RUN_FINISHED, threadId, runId } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;
  }

  it("a stale connect fetch cannot clobber a concurrent run's fresh capture", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const threadId = "t-msg-race";
    const run1Events: BaseEvent[] = [
      { type: EventType.RUN_STARTED, threadId, runId: "run-1" } as unknown as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId, runId: "run-1" } as unknown as BaseEvent,
    ];
    await insertRun(threadId, "run-1", run1Events);
    const preRunMessages: Message[] = [
      { id: "m0", role: "user", content: "pre-run message" } as Message,
    ];
    await query(
      `INSERT INTO thread_messages (thread_id, messages) VALUES ($1, $2::jsonb)`,
      [threadId, JSON.stringify(preRunMessages)],
    );
    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id)
       VALUES ($1, 'agent-a', 'Race chat', $2, 'org-1')`,
      [threadId, user1.id],
    );
    // The pre-run world the connect reads: owner-visible thread, run-1
    // history, the pre-run messages already cached.
    seedThreadCache(runner, threadId, "agent-a", "Race chat", user1.id);
    caches(runner).eventsCache.set(threadId, run1Events);
    caches(runner).messageCache.set(threadId, preRunMessages);

    // Gate: hold the RESOLUTION (not the execution) of the thread_messages
    // SELECT, so startConnect stays parked before its cache writes while
    // the statement snapshot is already fixed pre-run-2.
    const previous = getPoolOrTestClient() as unknown as PgClient;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((r) => (enteredResolve = r));
    let releaseResolve!: () => void;
    const released = new Promise<void>((r) => (releaseResolve = r));
    const gatedClient = {
      query: async (text: string, values?: unknown[]) => {
        if (text.startsWith("SELECT messages FROM thread_messages")) {
          const result = await previous.query(text, values);
          enteredResolve();
          await released;
          return result;
        }
        return previous.query(text, values);
      },
      release: () => {},
    } as unknown as PgClient;
    setTestDb(gatedClient);

    try {
      const connectDone = new Promise<void>((resolve) => {
        runWithUser(user1, () => runner.connect({ threadId })).subscribe({
          next: () => {},
          complete: () => resolve(),
          error: () => resolve(),
        });
      });
      await entered;

      // Fire run-2 while the connect is parked. Its persistence window
      // lands while the gate holds: storeRun merges run-2 into
      // eventsCache, captureThreadData commits the fresh messages to PG
      // and then reaches its cache write.
      const oldCacheStamp = caches(runner).threadCache.get(threadId)!.updatedAt;
      const run2 = new Promise<{ completed: boolean; error: unknown }>((resolve) => {
        let completed = false;
        runWithUser(user1, () =>
          runner.run({
            threadId,
            agent: messagesAgent(threadId, "run-2", [
              { id: "m1", role: "user", content: "hello" } as Message,
              { id: "m2", role: "assistant", content: "fresh reply" } as Message,
            ]),
            input: runInput(threadId, "run-2"),
          }),
        ).subscribe({
          next: () => {},
          error: (err) => resolve({ completed, error: err }),
          complete: () => {
            completed = true;
            resolve({ completed, error: null });
          },
        });
      });
      // The capture has reached its cache-write section (the threadCache
      // write is the step right before the serialized messageCache write;
      // its DB writes necessarily committed before it). Same signal works
      // fixed and unfixed: the threadCache write is outside the
      // serialization section in both.
      await vi.waitFor(() => {
        const entry = caches(runner).threadCache.get(threadId)!;
        if (!(entry.updatedAt > oldCacheStamp)) {
          throw new Error("capture's cache write has not landed yet");
        }
      });

      releaseResolve();
      await Promise.all([connectDone, run2]);

      // Sanity: the eventsCache guard held — run-2 stays in the cache
      // (the parked connect's snapshot lacks it).
      expect(
        caches(runner)
          .eventsCache.get(threadId)!
          .some(
            (e) =>
              e.type === EventType.RUN_STARTED &&
              (e as { runId?: string }).runId === "run-2",
          ),
      ).toBe(true);
      // The capture's fresh messages survived the parked connect's stale
      // read-through write: the sync readers must not regress to pre-run
      // history.
      const served = runWithUser(user1, () => runner.getThreadMessages(threadId));
      expect(
        served.some((m) => (m as { content?: string }).content === "fresh reply"),
      ).toBe(true);
    } finally {
      releaseResolve();
      setTestDb(previous);
    }
  });
});

describe("PostgresAgentRunner — run-subject observer teardown (#66 item 3)", () => {
  // Two uncaptured .subscribe() bridges on run subjects could leak:
  // (a) the prev-run bridge in startRun — a run starting while a
  //     predecessor's connection still sits in ACTIVE_CONNECTIONS bridges
  //     the predecessor's subject into its own stream;
  // (b) the in-flight-run bridge in startConnect — the replaying client's
  //     connection subscribes to the in-flight run's subject.
  // Each must be disposed on its real lifecycle: (a) on the run's
  // teardown (the always-runs cleanup every exit path goes through),
  // (b) when the connect stream's consumer unsubscribes — the SSE
  // runtime's client-disconnect hook (verified against
  // @copilotkit/runtime's createSseEventResponse: exactly one subscribe
  // per connect, unsubscribe on request.signal abort).
  // Real Postgres: same skip discipline as the suites above.
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  // An agent whose stream the test drives step by step: RUN_STARTED on
  // start, then each pushed event in order, then RUN_FINISHED on end().
  function steppableAgent(threadId: string, runId: string) {
    const queue: (BaseEvent | "end")[] = [];
    const waiters: ((item: BaseEvent | "end") => void)[] = [];
    const deliver = (item: BaseEvent | "end") => {
      const waiter = waiters.shift();
      if (waiter) waiter(item);
      else queue.push(item);
    };
    const agent = {
      agentId: "agent-a",
      agentName: "A",
      abortRun: vi.fn(() => deliver("end")),
      runAgent: async (
        _input: unknown,
        hooks: { onEvent: (e: { event: BaseEvent }) => void },
      ) => {
        hooks.onEvent({
          event: { type: EventType.RUN_STARTED, threadId, runId } as unknown as BaseEvent,
        });
        for (;;) {
          const item = await (queue.length
            ? Promise.resolve(queue.shift()!)
            : new Promise<BaseEvent | "end">((r) => waiters.push(r)));
          if (item === "end") break;
          hooks.onEvent({ event: item });
        }
        hooks.onEvent({
          event: { type: EventType.RUN_FINISHED, threadId, runId } as unknown as BaseEvent,
        });
      },
    } as unknown as AbstractAgent;
    return { agent, push: (event: BaseEvent) => deliver(event), end: () => deliver("end") };
  }

  function startSteppable(threadId: string, runId: string) {
    const { agent, push, end } = steppableAgent(threadId, runId);
    let startedResolve!: () => void;
    let settledResolve!: () => void;
    const started = new Promise<void>((r) => (startedResolve = r));
    const settled = new Promise<void>((r) => (settledResolve = r));
    runWithUser(user1, () =>
      runner.run({ threadId, agent, input: runInput(threadId, runId) }),
    ).subscribe({
      next: (event) => {
        if (event.type === EventType.RUN_STARTED) startedResolve();
      },
      complete: () => settledResolve(),
      error: () => settledResolve(),
    });
    return { push, end, started, settled };
  }

  it("teardownRun disposes the prev-run bridge subscription it is handed", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The mechanism half of (a): teardownRun — the always-runs cleanup
    // every run exit path (success, mid-run failure, pre-run failure)
    // goes through — must unsubscribe the prev-run bridge its connection
    // carries. The wiring half (startRun capturing the live bridge) is
    // pinned by the next test; the leak itself is not observable
    // end-to-end because the run's own subject completes right after the
    // teardown and swallows late forwarded events either way — this
    // direct probe is the only honest window on the disposal.
    const probeSource = new Subject<BaseEvent>();
    const forwarded: BaseEvent[] = [];
    const bridge = probeSource.subscribe({
      next: (e) => forwarded.push(e),
    });
    const connection = {
      subject: new ReplaySubject<BaseEvent>(Infinity),
      prevBridge: bridge,
    };
    const pushEvent = () =>
      probeSource.next({ type: EventType.STATE_SNAPSHOT, snapshot: {} } as unknown as BaseEvent);

    pushEvent();
    expect(forwarded).toHaveLength(1);

    await (
      runner as unknown as {
        teardownRun: (
          threadId: string,
          connection: unknown,
          runId: string,
        ) => Promise<void>;
      }
    ).teardownRun("t-bridge-dispose", connection, "run-x");

    pushEvent();
    expect(forwarded).toHaveLength(1);
  });

  it("a run starting over a lingering predecessor bridges the predecessor's subject", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The wiring half of (a): when startRun runs while a predecessor's
    // connection still sits in ACTIVE_CONNECTIONS (here via the stale-lock
    // steal — the one deterministic path a successor can start while the
    // map entry lingers), it must bridge the predecessor's subject into
    // its own stream: events pushed to the predecessor reach the bridged
    // connect stream while both run.
    const threadId = "t-prev-bridge";
    seedThreadCache(runner, threadId, "agent-a", "Bridged chat", user1.id);
    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id)
       VALUES ($1, 'agent-a', 'Bridged chat', $2, 'org-1')`,
      [threadId, user1.id],
    );

    const run1 = startSteppable(threadId, "run-prev");
    await run1.started;

    // The state the stale-lock steal expects: the row has moved on (a
    // different current_run_id, aged past the grace) while the
    // predecessor's map entry still lingers.
    await query(
      `UPDATE run_state SET current_run_id = 'run-ghost', updated_at = now() - interval '60 seconds'
       WHERE thread_id = $1`,
      [threadId],
    );

    const run2 = startSteppable(threadId, "run-next");
    await run2.started;

    const received: BaseEvent[] = [];
    const connectDone = new Promise<void>((resolve) => {
      runWithUser(user1, () => runner.connect({ threadId })).subscribe({
        next: (e) => received.push(e),
        complete: () => resolve(),
        error: () => resolve(),
      });
    });
    await vi.waitFor(() => {
      if (
        !received.some(
          (e) =>
            e.type === EventType.RUN_STARTED &&
            (e as { runId?: string }).runId === "run-next",
        )
      ) {
        throw new Error("bridged connect has not seen run-next's RUN_STARTED yet");
      }
    });

    run1.push({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "from-prev",
    } as unknown as BaseEvent);
    await vi.waitFor(() => {
      if (!received.some((e) => (e as { messageId?: string }).messageId === "from-prev")) {
        throw new Error("predecessor event did not reach the bridged connect stream");
      }
    });

    run2.end();
    run1.end();
    await connectDone;
    await run1.settled;
  });

  it("a cancelled connect's in-flight bridge is disposed — post-cancel events never reach the stream", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    // The client-cancel half of (b): when the SSE runtime unsubscribes
    // from connect()'s observable (client disconnect), the in-flight
    // bridge inside startConnect must go with it — unfixed, it stays
    // attached to the run's subject until the run ends, forwarding events
    // into a dead stream. Observed through the ReplaySubject underneath:
    // after the cancel, events pushed to the in-flight run must NOT
    // appear when re-subscribing to the same observable (a leaked bridge
    // would have buffered them).
    const threadId = "t-obs-cancel";
    seedThreadCache(runner, threadId, "agent-a", "Observed chat", user1.id);
    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id)
       VALUES ($1, 'agent-a', 'Observed chat', $2, 'org-1')`,
      [threadId, user1.id],
    );

    const live = startSteppable(threadId, "run-live");
    await live.started;

    const obs = runWithUser(user1, () => runner.connect({ threadId }));
    const first: BaseEvent[] = [];
    const subscription = obs.subscribe({ next: (e) => first.push(e) });
    // The bridge is attached once the replay lands and run-live's
    // RUN_STARTED has streamed through it.
    await vi.waitFor(() => {
      if (
        !first.some(
          (e) =>
            e.type === EventType.RUN_STARTED &&
            (e as { runId?: string }).runId === "run-live",
        )
      ) {
        throw new Error("bridge not streaming yet");
      }
    });

    subscription.unsubscribe();

    live.push({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "after-cancel",
    } as unknown as BaseEvent);
    // Let the run settle so an unfixed leaked bridge would deterministically
    // have forwarded (and buffered) the post-cancel event before this point.
    live.end();
    await live.settled;

    const second: BaseEvent[] = [];
    obs.subscribe({ next: (e) => second.push(e) });
    // The replay is delivered synchronously on subscribe.
    expect(second.length).toBeGreaterThan(0);
    // Sanity: the pre-cancel traffic (run-live's RUN_STARTED) replays.
    expect(
      second.some(
        (e) =>
          e.type === EventType.RUN_STARTED &&
          (e as { runId?: string }).runId === "run-live",
      ),
    ).toBe(true);
    // The post-cancel push never reached the torn-down stream.
    expect(
      second.some((e) => (e as { messageId?: string }).messageId === "after-cancel"),
    ).toBe(false);
  });
});

describe("PostgresAgentRunner — refreshCacheFromDB swap (#66 item 4)", () => {
  // refreshCacheFromDB wholesale-clears threadCache (and, historically,
  // messageCache) before repopulating from PG: a write landing inside the
  // clear→fill window is clobbered by the stale snapshot rows, and warm
  // message caches were wiped to empty. Boot-time the maps are empty so
  // it is harmless, but the documented future-timer use makes the window
  // real. The refresh now builds the fresh map completely, carries
  // forward any cache entry fresher than its DB row (a write that landed
  // after the snapshot), swaps the reference atomically, and leaves
  // messageCache alone — its data is owned by capture/connect, never by
  // refresh. Real Postgres: same skip discipline as the suites above.
  let runner: PostgresAgentRunner;

  beforeEach(async () => {
    runner = makeRunner();
    await runner.awaitRefreshed();
  });

  let pgStarted = false;
  let restorePg: (() => void) | null = null;

  beforeAll(async () => {
    restorePg = await useRealPostgres();
    pgStarted = restorePg !== null;
  });

  afterAll(() => {
    restorePg?.();
    restorePg = null;
  });

  function callRefresh(): Promise<void> {
    return (
      runner as unknown as { refreshCacheFromDB: () => Promise<void> }
    ).refreshCacheFromDB();
  }

  it("excludes mission threads from the conversation list", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const normalThread = "t-normal-thread";
    const missionThread = "t-mission-thread";
    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id)
       VALUES ($1, 'agent-a', 'Normal chat', $2, $3)`,
      [normalThread, user1.id, user1.orgId],
    );
    const mission = await createMission({
      orgId: user1.orgId,
      userId: user1.id,
      userName: user1.name,
      userEmail: user1.email,
      userRole: user1.role,
      model: { provider: "openai", id: "gpt-4o" },
      tools: [],
      ownerAlerts: false,
      threadId: missionThread,
      title: "Mission: five drafts",
      goal: "Draft five listings",
      maxCycles: 100,
      cycleTimeoutMinutes: 60,
      minWakeMinutes: 5,
      emailNotifications: false,
    });

    try {
      for (const threadId of [normalThread, missionThread]) {
        await query(
          `INSERT INTO agent_runs (thread_id, run_id, parent_run_id, events, input, version)
           VALUES ($1, $2, NULL, $3::jsonb, $4::jsonb, 1)`,
          [threadId, `run-${threadId}`, JSON.stringify([]), JSON.stringify({})],
        );
      }
      await callRefresh();
      expect(runner.listThreads().map((thread) => thread.id)).toEqual([
        normalThread,
      ]);
    } finally {
      await query("DELETE FROM missions WHERE id = $1", [mission.id]);
    }
  });

  it("a capture landing mid-refresh survives the swap (its cache entry is fresher than the snapshot row)", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const threadId = "t-refresh-race";
    // DB state the refresh's SELECT will snapshot: a run row aged an hour
    // (so the row's last_created predates everything that follows) and
    // metadata titled "old title". The cache mirrors the same stale world.
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, parent_run_id, events, input, version, created_at)
       VALUES ($1, 'run-old', NULL, $2::jsonb, $3::jsonb, 1, now() - interval '1 hour')`,
      [threadId, JSON.stringify([]), JSON.stringify({})],
    );
    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, title, user_id, org_id)
       VALUES ($1, 'agent-a', 'old title', $2, 'org-1')`,
      [threadId, user1.id],
    );
    const stale = new Date(Date.now() - 3_600_000).toISOString();
    caches(runner).threadCache.set(threadId, {
      id: threadId,
      name: "old title",
      agentId: "agent-a",
      organizationId: "org-1",
      createdById: user1.id,
      archived: false,
      createdAt: stale,
      updatedAt: stale,
    });
    caches(runner).messageCache.set(threadId, [
      { id: "m0", role: "user", content: "cached before refresh" } as Message,
    ]);

    // Park the refresh inside its SELECT: the statement snapshot is fixed
    // before everything below commits.
    const previous = getPoolOrTestClient() as unknown as PgClient;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((r) => (enteredResolve = r));
    let releaseResolve!: () => void;
    const released = new Promise<void>((r) => (releaseResolve = r));
    const gatedClient = {
      query: async (text: string, values?: unknown[]) => {
        if (text.includes("ar.first_created")) {
          const result = await previous.query(text, values);
          enteredResolve();
          await released;
          return result;
        }
        return previous.query(text, values);
      },
      release: () => {},
    } as unknown as PgClient;
    setTestDb(gatedClient);

    try {
      const refresh = callRefresh();
      await entered;

      // A rename and a capture land INSIDE the parked window — both
      // commit after the snapshot. The capture's cache write is the state
      // the swap must not drop.
      const renamed = await runner.renameThread(threadId, "Renamed Title", user1.id, user1.orgId);
      expect(renamed).toBe(true);
      await runWithUser(user1, () =>
        (
          runner as unknown as {
            captureThreadData: (request: unknown) => Promise<void>;
          }
        ).captureThreadData({
          threadId,
          agent: {
            agentId: "agent-a",
            messages: [{ id: "m1", role: "user", content: "captured during refresh" }],
          },
          input: runInput(threadId, "run-refresh"),
        }),
      );

      releaseResolve();
      await refresh;

      // The stale snapshot row (title "old title", last_created an hour
      // ago) must not win: the cache entry the rename+capture refreshed
      // postdates it.
      const served = runWithUser(user1, () => runner.listThreads());
      expect(served.find((t) => t.id === threadId)?.name).toBe("Renamed Title");
      // messageCache untouched — the capture's messages survived the
      // refresh entirely.
      expect(
        runner
          .getThreadMessages(threadId)
          .some((m) => (m as { content?: string }).content === "captured during refresh"),
      ).toBe(true);
    } finally {
      releaseResolve();
      setTestDb(previous);
    }
  });

  it("a refresh leaves messageCache contents untouched", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const threadId = "t-refresh-msgs";
    await query(
      `INSERT INTO agent_runs (thread_id, run_id, parent_run_id, events, input, version)
       VALUES ($1, 'run-r', NULL, $2::jsonb, $3::jsonb, 1)`,
      [threadId, JSON.stringify([]), JSON.stringify({})],
    );
    const seeded: Message[] = [
      { id: "m1", role: "user", content: "warm cache" } as Message,
    ];
    caches(runner).messageCache.set(threadId, seeded);

    await callRefresh();

    // The refresh's clear-then-fill used to wipe warm message caches; the
    // map's data belongs to capture/connect, so a refresh must not touch it.
    expect(runner.getThreadMessages(threadId)).toEqual(seeded);
  });
});

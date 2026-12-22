/**
 * Claim + lease-recovery tests. These need REAL Postgres: the claim path uses
 * `FOR UPDATE SKIP LOCKED` and `pg_advisory_xact_lock`, neither of which
 * pg-mem implements (the store/CRUD suite covers everything else on pg-mem).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { query } from "@/lib/db/pg";
import { runMigrations } from "@/lib/db/migrate";
import { claimDueMission, recoverExpiredLeases } from "./scheduler";
import {
  addMissionMessage,
  claimPendingMessages,
  createMission,
  createMissionCycle,
  finishMissionCycle,
  getMission,
  getMissionCycle,
  listMissionEvents,
  setCycleReportIfAbsent,
  type CreateMissionInput,
} from "./store";

const WORKER = "worker-a";

function input(overrides: Partial<CreateMissionInput> = {}): CreateMissionInput {
  return {
    orgId: "org-1",
    userId: "user-1",
    userName: "Alice",
    userEmail: "alice@example.com",
    userRole: "user",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: `thread-${Math.random().toString(36).slice(2)}`,
    title: "Mission: five drafts",
    goal: "Create five draft listings.",
    successCriteria: null,
    constraints: null,
    maxCycles: 100,
    cycleTimeoutMinutes: 60,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications: false,
    ...overrides,
  };
}

let restorePg: (() => void) | null = null;
let pgStarted = false;

beforeAll(async () => {
  restorePg = await useRealPostgres();
  pgStarted = restorePg !== null;
});

afterAll(() => {
  restorePg?.();
  restorePg = null;
});

beforeEach(async () => {
  if (!pgStarted) return;
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM thread_metadata");
  await query("DELETE FROM run_state");
});

describe("claimDueMission", () => {
  it("claims a due mission and takes the lease", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const created = await createMission(input());
    const claimed = await claimDueMission({
      workerId: WORKER,
      leaseTtlMs: 120_000,
      maxConcurrentPerUser: 3,
    });
    expect(claimed?.id).toBe(created.id);
    expect(claimed?.status).toBe("running");
    expect(claimed?.leaseOwner).toBe(WORKER);
    expect(claimed?.leaseExpiresAt?.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(claimed?.leaseHeartbeatAt).not.toBeNull();
  });

  it("returns null when nothing is due", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await createMission(input());
    await query(`UPDATE missions SET next_wake_at = now() + interval '1 hour'`);
    expect(
      await claimDueMission({
        workerId: WORKER,
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 3,
      }),
    ).toBeNull();
  });

  it("starts a cycle with the lease taken by the claim", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const created = await createMission(input());
    const claimed = await claimDueMission({
      workerId: WORKER,
      leaseTtlMs: 120_000,
      maxConcurrentPerUser: 3,
    });
    expect(claimed?.id).toBe(created.id);
    const { cycle, mission } = await createMissionCycle({
      missionId: created.id,
      workerId: WORKER,
      runId: "run-claimed",
    });
    expect(cycle.wakeReason).toBe("create");
    expect(cycle.status).toBe("running");
    expect(mission.leaseOwner).toBe(WORKER);
    expect(mission.cyclesUsed).toBe(1);
  });

  it("does not steal a mission with a live lease", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const created = await createMission(input());
    await query(
      `UPDATE missions SET
         status = 'running',
         lease_owner = 'other-worker',
         lease_expires_at = now() + interval '5 minutes'
       WHERE id = $1`,
      [created.id],
    );
    expect(
      await claimDueMission({
        workerId: WORKER,
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 3,
      }),
    ).toBeNull();
  });

  it("claims exactly one of two concurrently due missions", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await createMission(input({ threadId: "t-a" }));
    const [a, b] = await Promise.all([
      claimDueMission({
        workerId: "worker-a",
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 3,
      }),
      claimDueMission({
        workerId: "worker-b",
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 3,
      }),
    ]);
    const claimed = [a, b].filter((m) => m !== null);
    expect(claimed).toHaveLength(1);
  });

  it("orders due missions by wake time, then creation time", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const later = await createMission(input({ threadId: "t-later" }));
    const earlier = await createMission(input({ threadId: "t-earlier" }));
    await query(
      `UPDATE missions SET next_wake_at = now() + interval '1 minute' WHERE id=$1`,
      [later.id],
    );
    await query(
      `UPDATE missions SET next_wake_at = now() - interval '1 minute' WHERE id=$1`,
      [earlier.id],
    );
    const claimed = await claimDueMission({
      workerId: WORKER,
      leaseTtlMs: 120_000,
      maxConcurrentPerUser: 1,
    });
    expect(claimed?.id).toBe(earlier.id);
  });

  it("claims one user's missions one at a time at cap 1, then the next when the slot frees", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const first = await createMission(input({ threadId: "t-1" }));
    const second = await createMission(input({ threadId: "t-2" }));
    await query(
      `UPDATE missions SET next_wake_at = now() - interval '2 minutes' WHERE id=$1`,
      [first.id],
    );
    await query(
      `UPDATE missions SET next_wake_at = now() - interval '1 minute' WHERE id=$1`,
      [second.id],
    );

    expect(
      (
        await claimDueMission({
          workerId: WORKER,
          leaseTtlMs: 120_000,
          maxConcurrentPerUser: 1,
        })
      )?.id,
    ).toBe(first.id);
    expect(
      await claimDueMission({
        workerId: WORKER,
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 1,
      }),
    ).toBeNull();

    // The first cycle finished and chose to wait; it is no longer due.
    await query(
      `UPDATE missions SET status='waiting', lease_owner=NULL,
         lease_expires_at=NULL, lease_heartbeat_at=NULL,
         next_wake_at = now() + interval '1 hour' WHERE id=$1`,
      [first.id],
    );
    expect(
      (
        await claimDueMission({
          workerId: WORKER,
          leaseTtlMs: 120_000,
          maxConcurrentPerUser: 1,
        })
      )?.id,
    ).toBe(second.id);
  });

  it("claims both of one user's missions at cap 2", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const first = await createMission(input({ threadId: "t-1" }));
    const second = await createMission(input({ threadId: "t-2" }));
    const claimed = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const mission = await claimDueMission({
        workerId: `${WORKER}-${i}`,
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 2,
      });
      if (mission) claimed.add(mission.id);
    }
    expect(claimed).toEqual(new Set([first.id, second.id]));
  });

  it("keeps two concurrent claimers within one user's cap across different missions", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await createMission(input({ threadId: "t-a" }));
    await createMission(input({ threadId: "t-b" }));
    const [a, b] = await Promise.all([
      claimDueMission({
        workerId: "worker-a",
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 1,
      }),
      claimDueMission({
        workerId: "worker-b",
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 1,
      }),
    ]);
    expect([a, b].filter((m) => m !== null)).toHaveLength(1);
  });

  it("skips a user already at their per-user concurrency cap", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const running = await createMission(input({ threadId: "t-running" }));
    await query(
      `UPDATE missions SET
         status = 'running',
         lease_owner = 'other-worker',
         lease_expires_at = now() + interval '5 minutes'
       WHERE id = $1`,
      [running.id],
    );
    await createMission(input({ threadId: "t-queued" }));
    expect(
      await claimDueMission({
        workerId: WORKER,
        leaseTtlMs: 120_000,
        maxConcurrentPerUser: 1,
      }),
    ).toBeNull();
  });

  it("does not let one capped user park another user's claimable mission", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const running = await createMission(input({ threadId: "t-running" }));
    await query(
      `UPDATE missions SET
         status = 'running',
         lease_owner = 'other-worker',
         lease_expires_at = now() + interval '5 minutes'
       WHERE id = $1`,
      [running.id],
    );
    await createMission(input({ threadId: "t-capped" }));
    const other = await createMission(
      input({ userId: "user-2", threadId: "t-free" }),
    );
    const claimed = await claimDueMission({
      workerId: WORKER,
      leaseTtlMs: 120_000,
      maxConcurrentPerUser: 1,
      maxAttempts: 10,
    });
    expect(claimed?.id).toBe(other.id);
  });
});

describe("recoverExpiredLeases", () => {
  async function seedCrashedMission(options: {
    failures?: number;
    message?: string;
  } = {}) {
    const mission = await createMission(input({ threadId: "t-crash" }));
    await query(
      `UPDATE missions SET
         status = 'running',
         lease_owner = $2,
         lease_expires_at = now() + interval '5 minutes',
         lease_heartbeat_at = now()
       WHERE id = $1`,
      [mission.id, WORKER],
    );
    const { cycle } = await createMissionCycle({
      missionId: mission.id,
      workerId: WORKER,
      runId: "run-crashed",
    });
    await query(
      `UPDATE missions SET
         lease_owner = 'dead-worker',
         lease_expires_at = now() - interval '2 minutes',
         lease_heartbeat_at = now() - interval '3 minutes',
         consecutive_failures = $2
       WHERE id = $1`,
      [mission.id, options.failures ?? 0],
    );
    if (options.message) {
      await addMissionMessage({
        missionId: mission.id,
        role: "user",
        kind: "steer",
        content: options.message,
      });
      await claimPendingMessages(mission.id, cycle.id);
    }
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id)
       VALUES ($1, true, 'run-crashed')
       ON CONFLICT (thread_id) DO UPDATE SET
         is_running = true, current_run_id = 'run-crashed'`,
      [mission.threadId],
    );
    return { mission, cycle };
  }

  it("requeues an interrupted cycle and clears the stale thread lock", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, cycle } = await seedCrashedMission({
      message: "Use pastel colors.",
    });

    const recovered = await recoverExpiredLeases({ maxFailures: 3 });
    expect(recovered).toEqual([
      {
        missionId: mission.id,
        cycleId: cycle.id,
        hadReport: false,
        failures: 1,
        paused: false,
      },
    ]);

    const after = await getMission(mission.id);
    expect(after?.status).toBe("queued");
    expect(after?.consecutiveFailures).toBe(1);
    expect(after?.leaseOwner).toBeNull();
    expect(after?.leaseExpiresAt).toBeNull();
    expect(after?.nextWakeAt.getTime()).toBeGreaterThan(Date.now() + 3 * 60_000);

    const storedCycle = await getMissionCycle(cycle.id);
    expect(storedCycle?.status).toBe("interrupted");
    expect(storedCycle?.uncertain).toBe(true);
    expect(storedCycle?.endedAt).not.toBeNull();

    // The steer is redelivered, not lost.
    const redelivered = await claimPendingMessages(mission.id, "cycle-next");
    expect(redelivered.map((m) => m.content)).toEqual(["Use pastel colors."]);

    // The stale run lock is cleared.
    const runState = await query<{ is_running: boolean; current_run_id: string | null }>(
      `SELECT is_running, current_run_id FROM run_state WHERE thread_id = $1`,
      [mission.threadId],
    );
    expect(runState.rows[0]).toEqual({ is_running: false, current_run_id: null });

    const events = await listMissionEvents(mission.id);
    expect(events.some((e) => e.type === "cycle_interrupted")).toBe(true);
  });

  it("honors a cycle that already ran longer than the minimum interval", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission } = await seedCrashedMission();
    await query(
      `UPDATE missions SET last_cycle_start = now() - interval '10 minutes' WHERE id=$1`,
      [mission.id],
    );
    await recoverExpiredLeases({ maxFailures: 3 });
    const after = await getMission(mission.id);
    expect(after?.status).toBe("queued");
    expect(after?.nextWakeAt.getTime()).toBeLessThan(Date.now() + 60_000);
  });

  it("does not count or redo a cycle whose report already landed", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, cycle } = await seedCrashedMission({
      message: "Already incorporated.",
    });
    await setCycleReportIfAbsent(cycle.id, {
      status: "done",
      summary: "Created the drafts.",
      result: "Five drafts.",
    });

    const recovered = await recoverExpiredLeases({ maxFailures: 3 });
    expect(recovered[0]).toMatchObject({
      hadReport: true,
      failures: 0,
      paused: false,
    });

    const after = await getMission(mission.id);
    expect(after?.status).toBe("queued");
    expect(after?.consecutiveFailures).toBe(0);
    expect(after?.nextWakeAt.getTime()).toBeLessThan(Date.now() + 1_000);

    const storedCycle = await getMissionCycle(cycle.id);
    expect(storedCycle?.status).toBe("interrupted");
    expect(storedCycle?.uncertain).toBe(false);

    // The message was already part of the reported run; it must not replay.
    expect(await claimPendingMessages(mission.id, "cycle-next")).toEqual([]);
  });

  it("does not rewrite a cycle that already settled with a report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, cycle } = await seedCrashedMission();
    await finishMissionCycle(cycle.id, "completed", {
      report: { status: "done", summary: "Five drafts created.", result: "Done." },
    });

    const recovered = await recoverExpiredLeases({ maxFailures: 3 });
    expect(recovered[0]).toMatchObject({ hadReport: true, failures: 0 });

    const stored = await getMissionCycle(cycle.id);
    expect(stored?.status).toBe("completed");
    expect(stored?.uncertain).toBe(false);
    expect((await getMission(mission.id))?.consecutiveFailures).toBe(0);
  });

  it("pauses after the failure threshold instead of looping", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission } = await seedCrashedMission({ failures: 2 });

    const recovered = await recoverExpiredLeases({ maxFailures: 3 });
    expect(recovered[0]).toMatchObject({ failures: 3, paused: true });

    const after = await getMission(mission.id);
    expect(after?.status).toBe("paused");
    expect(after?.pausedReason).toBe("failures");
    expect(after?.needsAttention).toBe(true);
    expect(after?.leaseOwner).toBeNull();
    expect(after?.recoveryReview?.reason).toBe("retry_limit");
  });

  it("ignores a live lease and recovers a running mission with no owner", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const live = await createMission(input({ threadId: "t-live" }));
    await query(
      `UPDATE missions SET
         status = 'running',
         lease_owner = 'live-worker',
         lease_expires_at = now() + interval '5 minutes'
       WHERE id = $1`,
      [live.id],
    );
    const ownerless = await createMission(input({ threadId: "t-ownerless" }));
    await query(
      `UPDATE missions SET
         status = 'running',
         lease_owner = NULL,
         lease_expires_at = NULL
       WHERE id = $1`,
      [ownerless.id],
    );

    const recovered = await recoverExpiredLeases({ maxFailures: 3 });
    expect(recovered.map((r) => r.missionId)).toEqual([ownerless.id]);
    expect((await getMission(live.id))?.status).toBe("running");
    expect((await getMission(ownerless.id))?.status).toBe("queued");
  });

  it("lets two workers recover a crashed mission only once", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission } = await seedCrashedMission();

    const [a, b] = await Promise.all([
      recoverExpiredLeases({ maxFailures: 3 }),
      recoverExpiredLeases({ maxFailures: 3 }),
    ]);
    const all = [...a, ...b].filter((r) => r.missionId === mission.id);
    expect(all).toHaveLength(1);
    expect((await getMission(mission.id))?.consecutiveFailures).toBe(1);
  });
});

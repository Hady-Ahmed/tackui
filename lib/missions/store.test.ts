import { describe, it, expect, beforeEach } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import {
  MissionBudgetExhaustedError,
  MissionClaimRequiredError,
  MissionCycleInFlightError,
  MissionLeaseLostError,
  MissionPauseReasonRequiredError,
  addMissionMessage,
  appendMissionEvent,
  cancelOpenMissionBlocker,
  claimPendingMessages,
  countActiveMissions,
  createMission,
  createMissionCycle,
  deriveMissionTitle,
  discardMissionCycleReport,
  enqueueMissionCommand,
  finishMissionCycle,
  getLatestMissionCycle,
  getLatestReportedCycle,
  getMission,
  getMissionByThreadId,
  getMissionForUser,
  getMissionCycle,
  getLatestMissionEvent,
  getOpenMissionBlocker,
  heartbeatMissionLease,
  hasBudgetHeadroom,
  listMissionBlockers,
  listMissionEvents,
  listMissionMessages,
  listMissionThreadIds,
  listMissionsForUser,
  listPendingMissionCommands,
  markMissionCommandApplied,
  markMissionCommandSuperseded,
  openMissionBlocker,
  recordAppliedMissionCommand,
  redeliverCycleMessages,
  refreshMissionOwnerSnapshot,
  releaseMissionLease,
  resolveMissionBlocker,
  resumeWaitingApprovalCycle,
  setCycleReportIfAbsent,
  setMissionMaxCycles,
  supersedePendingMissionCommands,
  topUpMissionBudget,
  transitionMission,
  updateCycleRunId,
  updateMissionActivity,
  type CreateMissionInput,
} from "./store";
import { InvalidMissionTransitionError } from "./state-machine";
import { MAX_EVENT_PAYLOAD_BYTES, serializedBytes } from "./schemas";
import type { MissionDossier } from "./types";

const USER = "user-1";
const ORG = "org-1";
const WORKER = "worker-a";

/** Put the mission in the state a claim leaves it in and return the input a
 *  cycle start requires. */
async function startCycle(missionId: string, runId: string) {
  await query(
    `UPDATE missions SET
       status = 'running',
       lease_owner = $2,
       lease_expires_at = now() + interval '5 minutes',
       lease_heartbeat_at = now()
     WHERE id = $1`,
    [missionId, WORKER],
  );
  return { missionId, workerId: WORKER, runId };
}

function input(overrides: Partial<CreateMissionInput> = {}): CreateMissionInput {
  return {
    orgId: ORG,
    userId: USER,
    userName: "Alice",
    userEmail: "alice@example.com",
    userRole: "user",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: `thread-${Math.random().toString(36).slice(2)}`,
    title: "Mission: five drafts",
    goal: "Create five draft listings.",
    successCriteria: "Five drafts exist.",
    constraints: "Never publish.",
    maxCycles: 100,
    cycleTimeoutMinutes: 60,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications: false,
    ...overrides,
  };
}

beforeEach(async () => {
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM mission_events");
  await query("DELETE FROM thread_metadata");
  await query("DELETE FROM run_state");
});

describe("createMission", () => {
  it("creates a queued mission with product defaults", async () => {
    const mission = await createMission(input());
    expect(mission.status).toBe("queued");
    expect(mission.wakeReason).toBe("create");
    expect(mission.cyclesUsed).toBe(0);
    expect(mission.maxCycles).toBe(100);
    expect(mission.needsAttention).toBe(false);
    expect(mission.dossier).toMatchObject({
      state: {},
      decisions: [],
      artifacts: [],
      draftIds: [],
      recentMessages: [],
    });
    expect(mission.nextWakeAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("creates the mission thread metadata row for the runner", async () => {
    const created = await createMission(input({ threadId: "thread-meta" }));
    const meta = await query<{ agent_id: string; title: string; user_id: string; org_id: string }>(
      `SELECT agent_id, title, user_id, org_id FROM thread_metadata WHERE thread_id = $1`,
      [created.threadId],
    );
    expect(meta.rows[0]).toMatchObject({
      agent_id: `mission-${created.id}`,
      title: "Mission: five drafts",
      user_id: USER,
      org_id: ORG,
    });
  });

  it("writes the goal as an already-consumed user_goal message", async () => {
    const created = await createMission(input({ goal: "Make art." }));
    const messages = await listMissionMessages(created.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "user", kind: "user_goal", content: "Make art." });
    expect(messages[0].consumedAt).not.toBeNull();

    // The creation goal must NOT be redelivered as a queued steer.
    const claimed = await claimPendingMessages(created.id, "cycle-x");
    expect(claimed).toEqual([]);
  });

  it("journals mission_created", async () => {
    const created = await createMission(input());
    const events = await listMissionEvents(created.id);
    expect(events.map((e) => e.type)).toContain("mission_created");
  });

  it("persists quiet hours and per-mission options", async () => {
    const created = await createMission(
      input({
        quietHours: { start: "22:00", end: "08:00", tz: "Europe/London" },
        minWakeMinutes: 15,
        cycleTimeoutMinutes: 90,
        maxCycles: 50,
        emailNotifications: true,
      }),
    );
    expect(created.quietHours).toEqual({
      start: "22:00",
      end: "08:00",
      tz: "Europe/London",
    });
    expect(created.minWakeMinutes).toBe(15);
    expect(created.cycleTimeoutMinutes).toBe(90);
    expect(created.maxCycles).toBe(50);
    expect(created.emailNotifications).toBe(true);
  });

  it("derives a compact title from the goal", () => {
    expect(deriveMissionTitle("  Create   five drafts\nfor art. ")).toBe(
      "Mission: Create five drafts for art.",
    );
    const long = deriveMissionTitle("x".repeat(200));
    expect(long.length).toBeLessThanOrEqual(90);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("mission reads and ownership", () => {
  it("scopes reads to the launcher and org", async () => {
    const created = await createMission(input());
    expect(await getMissionForUser(created.id, USER, ORG)).not.toBeNull();
    expect(await getMissionForUser(created.id, "other-user", ORG)).toBeNull();
    expect(await getMissionForUser(created.id, USER, "other-org")).toBeNull();
    expect(await getMission(created.id)).not.toBeNull();
  });

  it("looks a mission up by thread id", async () => {
    const created = await createMission(input({ threadId: "thread-lookup" }));
    expect((await getMissionByThreadId("thread-lookup"))?.id).toBe(created.id);
    expect(await getMissionByThreadId("thread-lookup", "other-org")).toBeNull();
  });

  it("lists only the launcher's missions", async () => {
    await createMission(input({ threadId: "t-a" }));
    await createMission(input({ userId: "user-2", threadId: "t-b" }));
    await createMission(input({ orgId: "org-2", threadId: "t-c" }));
    const mine = await listMissionsForUser(USER, ORG);
    expect(mine).toHaveLength(1);
    expect(mine[0].threadId).toBe("t-a");
  });

  it("lists mission thread ids for the org (sidebar filter)", async () => {
    await createMission(input({ threadId: "t-mine" }));
    await createMission(input({ orgId: "org-2", threadId: "t-other" }));
    expect(await listMissionThreadIds(ORG)).toEqual(["t-mine"]);
  });

  it("counts active missions for the creation cap, not terminals", async () => {
    const a = await createMission(input({ threadId: "t1" }));
    await createMission(input({ threadId: "t2" }));
    await createMission(input({ threadId: "t3" }));
    expect(await countActiveMissions(USER)).toBe(3);
    await transitionMission({ id: a.id, expected: "queued", to: "cancelled" });
    expect(await countActiveMissions(USER)).toBe(2);
  });

  it("refreshes the launcher snapshot", async () => {
    const created = await createMission(input());
    await refreshMissionOwnerSnapshot(created.id, {
      name: "Alice Renamed",
      email: "new@example.com",
      role: "admin",
    });
    const refreshed = await getMission(created.id);
    expect(refreshed?.userName).toBe("Alice Renamed");
    expect(refreshed?.userEmail).toBe("new@example.com");
    expect(refreshed?.userRole).toBe("admin");
  });
});

describe("status transitions", () => {
  it("applies an idle transition and stamps needs_attention", async () => {
    const created = await createMission(input());
    const paused = await transitionMission({
      id: created.id,
      expected: ["queued", "waiting"],
      to: "paused",
      patch: { pausedReason: "user" },
    });
    expect(paused?.status).toBe("paused");
    expect(paused?.pausedReason).toBe("user");
    expect(paused?.needsAttention).toBe(true);
  });

  it("clears paused_reason when leaving paused", async () => {
    const created = await createMission(input());
    await transitionMission({
      id: created.id,
      expected: "queued",
      to: "paused",
      patch: { pausedReason: "budget" },
    });
    const resumed = await transitionMission({
      id: created.id,
      expected: "paused",
      to: "queued",
      patch: { wakeReason: "wake", nextWakeAt: new Date() },
    });
    expect(resumed?.pausedReason).toBeNull();
    expect(resumed?.needsAttention).toBe(false);
  });

  it("returns null when the expected status was lost to a race", async () => {
    const created = await createMission(input());
    await transitionMission({ id: created.id, expected: "queued", to: "waiting" });
    const lost = await transitionMission({
      id: created.id,
      expected: "queued",
      to: "paused",
    });
    expect(lost).toBeNull();
  });

  it("never writes running through a generic transition", async () => {
    const created = await createMission(input());
    await expect(
      transitionMission({ id: created.id, expected: "queued", to: "running" }),
    ).rejects.toBeInstanceOf(MissionClaimRequiredError);
    expect((await getMission(created.id))?.status).toBe("queued");
    expect((await getMission(created.id))?.leaseOwner).toBeNull();
  });

  it("requires a paused reason instead of defaulting to error", async () => {
    const created = await createMission(input());
    await expect(
      transitionMission({ id: created.id, expected: "queued", to: "paused" }),
    ).rejects.toBeInstanceOf(MissionPauseReasonRequiredError);
    expect((await getMission(created.id))?.status).toBe("queued");
  });

  it("defaults the wake to now when entering queued", async () => {
    const created = await createMission(input());
    await query(
      `UPDATE missions SET next_wake_at = now() + interval '2 hours' WHERE id=$1`,
      [created.id],
    );
    await transitionMission({
      id: created.id,
      expected: "queued",
      to: "paused",
      patch: { pausedReason: "user" },
    });
    const resumed = await transitionMission({
      id: created.id,
      expected: "paused",
      to: "queued",
    });
    expect(resumed?.nextWakeAt.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  it("resets failure/stall counters and stamps the last report atomically", async () => {
    const created = await createMission(input());
    await query(
      `UPDATE missions SET consecutive_failures = 3, stall_count = 2 WHERE id=$1`,
      [created.id],
    );
    const reportedAt = new Date("2026-12-13T10:00:00.000Z");
    const resumed = await transitionMission({
      id: created.id,
      expected: "queued",
      to: "waiting",
      patch: {
        consecutiveFailures: 0,
        stallCount: 0,
        lastReportAt: reportedAt,
        nextWakeAt: new Date("2026-12-13T11:00:00.000Z"),
      },
    });
    expect(resumed?.consecutiveFailures).toBe(0);
    expect(resumed?.stallCount).toBe(0);
    expect(resumed?.lastReportAt?.toISOString()).toBe(reportedAt.toISOString());
  });

  it("clears the lease when a mission leaves running", async () => {
    const created = await createMission(input());
    await query(
      `UPDATE missions SET status='running', lease_owner=$2,
         lease_expires_at=now() + interval '5 minutes',
         lease_heartbeat_at=now() WHERE id=$1`,
      [created.id, WORKER],
    );
    const waiting = await transitionMission({
      id: created.id,
      expected: "running",
      to: "waiting",
      patch: { nextWakeAt: new Date("2026-12-13T12:00:00.000Z") },
    });
    expect(waiting?.status).toBe("waiting");
    expect(waiting?.leaseOwner).toBeNull();
    expect(waiting?.leaseExpiresAt).toBeNull();
    expect(waiting?.leaseHeartbeatAt).toBeNull();
  });

  it("refuses a worker transition without a live lease and keeps the owner", async () => {
    const created = await createMission(input());
    await query(
      `UPDATE missions SET status='running', lease_owner=$2,
         lease_expires_at=now() + interval '5 minutes',
         lease_heartbeat_at=now() WHERE id=$1`,
      [created.id, WORKER],
    );

    const wrongOwner = await transitionMission({
      id: created.id,
      expected: "running",
      to: "waiting",
      leaseOwner: "other-worker",
    });
    expect(wrongOwner).toBeNull();
    const stillRunning = await getMission(created.id);
    expect(stillRunning?.status).toBe("running");
    expect(stillRunning?.leaseOwner).toBe(WORKER);

    // An expired lease is no authority either, even with the right owner.
    await query(
      `UPDATE missions SET lease_expires_at = now() - interval '1 second'
       WHERE id=$1`,
      [created.id],
    );
    const expired = await transitionMission({
      id: created.id,
      expected: "running",
      to: "waiting",
      leaseOwner: WORKER,
    });
    expect(expired).toBeNull();

    await query(
      `UPDATE missions SET lease_expires_at = now() + interval '5 minutes'
       WHERE id=$1`,
      [created.id],
    );
    const owned = await transitionMission({
      id: created.id,
      expected: "running",
      to: "waiting",
      leaseOwner: WORKER,
      events: [{ type: "cycle_interrupted", payload: { reason: "test" } }],
    });
    expect(owned?.status).toBe("waiting");
    expect(owned?.leaseOwner).toBeNull();
    expect((await listMissionEvents(created.id)).map((e) => e.type)).toContain(
      "cycle_interrupted",
    );
  });

  it("writes live activity only while the caller still owns the running lease", async () => {
    const created = await createMission(input());
    await query(
      `UPDATE missions SET status='running', lease_owner=$2,
         lease_expires_at=now() + interval '5 minutes',
         lease_heartbeat_at=now() WHERE id=$1`,
      [created.id, WORKER],
    );
    await updateMissionActivity(
      created.id,
      {
        currentActivity: "Using etsy…",
        currentActivityAt: new Date(),
        lastActivityAt: new Date(),
      },
      { leaseOwner: WORKER },
    );
    expect((await getMission(created.id))?.currentActivity).toBe(
      "Using etsy…",
    );

    // A stale worker and an unguarded write to a settled mission are no-ops.
    await updateMissionActivity(
      created.id,
      { currentActivity: "Wrong owner" },
      { leaseOwner: "other-worker" },
    );
    expect((await getMission(created.id))?.currentActivity).toBe(
      "Using etsy…",
    );
    await query(
      `UPDATE missions SET status='blocked', lease_owner=NULL WHERE id=$1`,
      [created.id],
    );
    await updateMissionActivity(
      created.id,
      { currentActivity: "Late write" },
      { leaseOwner: WORKER },
    );
    expect((await getMission(created.id))?.currentActivity).toBe(
      "Using etsy…",
    );
  });

  it("rejects an invalid terminal-state transition", async () => {
    const created = await createMission(input());
    await transitionMission({ id: created.id, expected: "queued", to: "cancelled" });
    await expect(
      transitionMission({ id: created.id, expected: "cancelled", to: "queued" }),
    ).rejects.toBeInstanceOf(InvalidMissionTransitionError);
  });

  it("supersedes pending commands on a terminal transition", async () => {
    const created = await createMission(input());
    await enqueueMissionCommand(created.id, "steer", { message: "later" });
    await transitionMission({ id: created.id, expected: "queued", to: "cancelled" });
    expect(await listPendingMissionCommands(created.id)).toEqual([]);
  });
  it("supersedes pending commands when a running mission pauses", async () => {
    const created = await createMission(input());
    await query(
      `UPDATE missions SET status = 'running', lease_owner = $2,
         lease_expires_at = now() + interval '5 minutes'
       WHERE id = $1`,
      [created.id, WORKER],
    );
    await enqueueMissionCommand(created.id, "stop");
    await transitionMission({
      id: created.id,
      expected: "running",
      to: "paused",
      leaseOwner: WORKER,
      patch: { pausedReason: "user" },
    });
    expect(await listPendingMissionCommands(created.id)).toEqual([]);
  });

  it("queries the latest event of one type without scanning the timeline", async () => {
    const created = await createMission(input());
    const first = await appendMissionEvent(
      created.id,
      "report_processed",
      { cycleId: "c1" },
      "c1",
    );
    const second = await appendMissionEvent(
      created.id,
      "report_processed",
      { cycleId: "c2" },
      "c2",
    );
    const latest = await getLatestMissionEvent(
      created.id,
      "report_processed",
      { cycleId: "c2" },
    );
    expect(latest?.id).toBe(second.id);
    expect(latest?.id).not.toBe(first.id);
    expect(
      await getLatestMissionEvent(created.id, "report_processed", {
        cycleId: "missing",
      }),
    ).toBeNull();
  });
});

describe("blockers", () => {
  it("keeps at most one open blocker per mission by updating it", async () => {
    const created = await createMission(input());
    const first = await openMissionBlocker({
      missionId: created.id,
      kind: "input",
      title: "Shop name",
      detail: "What is the shop called?",
    });
    const second = await openMissionBlocker({
      missionId: created.id,
      kind: "secret",
      title: "OpenAI key",
      detail: "Image generation needs it.",
      payload: { provider: "openai" },
    });
    expect(second.id).toBe(first.id);
    expect(second.kind).toBe("secret");
    expect((await listMissionBlockers(created.id)).filter((b) => b.status === "open")).toHaveLength(1);
  });

  it("enforces the single-open-blocker invariant in the database", async () => {
    const created = await createMission(input());
    await openMissionBlocker({
      missionId: created.id,
      kind: "input",
      title: "One",
      detail: "First",
    });
    await expect(
      query(
        `INSERT INTO mission_blockers (id, mission_id, kind, status, title, detail)
         VALUES ('raw-2', $1, 'input', 'open', 'Two', 'Second')`,
        [created.id],
      ),
    ).rejects.toBeTruthy();
  });

  it("opens the blocker in the same transaction as the blocked transition", async () => {
    const created = await createMission(input());
    await query(
      `UPDATE missions SET status = 'running', lease_owner = $2,
         lease_expires_at = now() + interval '5 minutes'
       WHERE id = $1`,
      [created.id, WORKER],
    );
    const updated = await transitionMission({
      id: created.id,
      expected: "running",
      to: "blocked",
      leaseOwner: WORKER,
      blocker: {
        kind: "input",
        title: "Shop name",
        detail: "What is your shop called?",
        payload: {},
      },
    });
    expect(updated?.status).toBe("blocked");
    expect((await getOpenMissionBlocker(created.id))?.title).toBe("Shop name");
  });

  it("allows a new blocker after the previous one is resolved", async () => {
    const created = await createMission(input());
    const first = await openMissionBlocker({
      missionId: created.id,
      kind: "input",
      title: "One",
      detail: "First",
    });
    const resolved = await resolveMissionBlocker(
      created.id,
      first.id,
      { answer: "yes" },
      USER,
    );
    expect(resolved?.status).toBe("resolved");
    expect(await getOpenMissionBlocker(created.id)).toBeNull();
    const second = await openMissionBlocker({
      missionId: created.id,
      kind: "tool",
      title: "Two",
      detail: "Second",
    });
    expect(second.id).not.toBe(first.id);
  });

  it("cannot resolve an already-resolved blocker", async () => {
    const created = await createMission(input());
    const blocker = await openMissionBlocker({
      missionId: created.id,
      kind: "input",
      title: "One",
      detail: "First",
    });
    expect(
      await resolveMissionBlocker(created.id, blocker.id, {}, USER),
    ).not.toBeNull();
    expect(
      await resolveMissionBlocker(created.id, blocker.id, {}, USER),
    ).toBeNull();
  });

  it("cancels the open blocker", async () => {
    const created = await createMission(input());
    await openMissionBlocker({
      missionId: created.id,
      kind: "input",
      title: "One",
      detail: "First",
    });
    expect(await cancelOpenMissionBlocker(created.id)).toBeTruthy();
    expect(await getOpenMissionBlocker(created.id)).toBeNull();
  });

  it("never opens another mission's blocker", async () => {
    const a = await createMission(input({ threadId: "t-a" }));
    const b = await createMission(input({ threadId: "t-b" }));
    const blocker = await openMissionBlocker({
      missionId: a.id,
      kind: "input",
      title: "A",
      detail: "A",
    });
    expect(await resolveMissionBlocker(b.id, blocker.id, {}, USER)).toBeNull();
  });
});

describe("messages", () => {
  it("adds pending messages and consumes them exactly once", async () => {
    const created = await createMission(input());
    const msg = await addMissionMessage({
      missionId: created.id,
      role: "user",
      kind: "steer",
      content: "Use pastel colors.",
    });
    expect(msg.consumedAt).toBeNull();

    const claimed = await claimPendingMessages(created.id, "cycle-1");
    expect(claimed.map((m) => m.id)).toEqual([msg.id]);
    expect(claimed[0].cycleId).toBe("cycle-1");
    expect(claimed[0].consumedAt).not.toBeNull();

    expect(await claimPendingMessages(created.id, "cycle-2")).toEqual([]);
  });

  it("never treats an assistant summary as queued user input", async () => {
    const created = await createMission(input());
    const summary = await addMissionMessage({
      missionId: created.id,
      role: "assistant",
      kind: "summary",
      content: "Cycle summary.",
    });
    expect(summary.consumedAt).not.toBeNull();
    expect(await claimPendingMessages(created.id, "cycle-1")).toEqual([]);
  });

  it("redelivers an interrupted cycle's messages", async () => {
    const created = await createMission(input());
    await addMissionMessage({
      missionId: created.id,
      role: "user",
      kind: "steer",
      content: "Important steer.",
    });
    await claimPendingMessages(created.id, "cycle-1");
    expect(await redeliverCycleMessages("cycle-1")).toBe(1);
    const claimed = await claimPendingMessages(created.id, "cycle-2");
    expect(claimed).toHaveLength(1);
    expect(claimed[0].cycleId).toBe("cycle-2");
  });

  it("caps message content at 20k characters", async () => {
    const created = await createMission(input());
    const msg = await addMissionMessage({
      missionId: created.id,
      role: "user",
      content: "x".repeat(25_000),
    });
    expect(msg.content).toHaveLength(20_000);
  });

  it("lists messages oldest-first for the chat tab", async () => {
    const created = await createMission(input());
    await addMissionMessage({ missionId: created.id, role: "assistant", content: "one" });
    await addMissionMessage({ missionId: created.id, role: "assistant", content: "two" });
    const messages = await listMissionMessages(created.id);
    expect(messages.map((m) => m.content)).toEqual([
      "Create five draft listings.",
      "one",
      "two",
    ]);
  });

  it("pages backwards from a message id", async () => {
    const created = await createMission(input());
    const goal = (await listMissionMessages(created.id))[0];
    const one = await addMissionMessage({
      missionId: created.id,
      role: "assistant",
      content: "one",
    });
    const two = await addMissionMessage({
      missionId: created.id,
      role: "assistant",
      content: "two",
    });
    const three = await addMissionMessage({
      missionId: created.id,
      role: "assistant",
      content: "three",
    });
    const before = await listMissionMessages(created.id, { beforeId: three.id });
    expect(before.map((m) => m.id)).toEqual([goal.id, one.id, two.id]);
    expect(before.map((m) => m.content)).toEqual([
      "Create five draft listings.",
      "one",
      "two",
    ]);
    expect(
      (await listMissionMessages(created.id, { beforeId: two.id })).map((m) => m.id),
    ).toEqual([goal.id, one.id]);
  });

  it("returns nothing after an unknown cursor", async () => {
    const created = await createMission(input());
    await addMissionMessage({ missionId: created.id, role: "assistant", content: "one" });
    expect(
      await listMissionMessages(created.id, { beforeId: "missing-id" }),
    ).toEqual([]);
  });
});

describe("events", () => {
  it("lists events after an id", async () => {
    const created = await createMission(input());
    const first = (await listMissionEvents(created.id))[0];
    const events = await listMissionEvents(created.id, { afterId: first.id });
    expect(events).toEqual([]);
    await query(
      `INSERT INTO mission_events (mission_id, type) VALUES ($1, 'probe')`,
      [created.id],
    );
    const after = await listMissionEvents(created.id, { afterId: first.id });
    expect(after.some((e) => e.type === "probe")).toBe(true);
  });

  it("lists events before an id, newest first", async () => {
    const created = await createMission(input());
    const { appendMissionEvent } = await import("./store");
    const first = await appendMissionEvent(created.id, "first_probe", {});
    const second = await appendMissionEvent(created.id, "second_probe", {});
    const third = await appendMissionEvent(created.id, "third_probe", {});
    const older = await listMissionEvents(created.id, {
      beforeId: third.id,
      ascending: false,
    });
    expect(older.slice(0, 2).map((item) => item.id)).toEqual([
      second.id,
      first.id,
    ]);
    const bounded = await listMissionEvents(created.id, {
      beforeId: third.id,
      limit: 1,
      ascending: false,
    });
    expect(bounded.map((item) => item.id)).toEqual([second.id]);
  });

  it("truncates oversized payloads", async () => {
    const created = await createMission(input());
    await query(
      `INSERT INTO mission_events (mission_id, type, payload)
       VALUES ($1, 'big', $2::jsonb)`,
      [created.id, JSON.stringify({ blob: "x".repeat(20_000) })],
    );
    // The store's own append path is what bounds payloads.
    const { appendMissionEvent } = await import("./store");
    const event = await appendMissionEvent(created.id, "bounded", {
      blob: "y".repeat(20_000),
    });
    expect(event.payload.truncated).toBe(true);
    expect(JSON.stringify(event.payload).length).toBeLessThan(9000);

    // Quotes/control characters are escaped again inside the envelope; the
    // whole stored payload must still fit the byte cap.
    const quoted = await appendMissionEvent(created.id, "quoted", {
      blob: '"'.repeat(20_000),
    });
    expect(serializedBytes(quoted.payload)).toBeLessThanOrEqual(
      MAX_EVENT_PAYLOAD_BYTES,
    );
  });

  it("keeps only the newest 2,000 events per mission", async () => {
    const created = await createMission(input());
    // Seed 2,500 rows in chunks (one INSERT per 500).
    for (let chunk = 0; chunk < 5; chunk++) {
      const values = Array.from({ length: 500 }, () => `($1, 'seed', '{}'::jsonb)`);
      await query(
        `INSERT INTO mission_events (mission_id, type, payload) VALUES ${values.join(",")}`,
        [created.id],
      );
    }
    const count = await query<{ count: number | string }>(
      `SELECT count(*)::int AS count FROM mission_events WHERE mission_id = $1`,
      [created.id],
    );
    expect(Number(count.rows[0].count)).toBeGreaterThan(2000);

    const { appendMissionEvent } = await import("./store");
    await appendMissionEvent(created.id, "prune-trigger");
    const after = await query<{ count: number | string }>(
      `SELECT count(*)::int AS count FROM mission_events WHERE mission_id = $1`,
      [created.id],
    );
    expect(Number(after.rows[0].count)).toBe(2000);
  });
});

describe("cycles", () => {
  it("starts a cycle: seq, budget, wake reason, message claim", async () => {
    const created = await createMission(input({ maxCycles: 25 }));
    await addMissionMessage({
      missionId: created.id,
      role: "user",
      kind: "steer",
      content: "Steer for cycle 1",
    });
    const { cycle, messages, mission } = await createMissionCycle(
      await startCycle(created.id, "run-1"),
    );
    expect(cycle.seq).toBe(1);
    expect(cycle.status).toBe("running");
    expect(cycle.wakeReason).toBe("create");
    expect(cycle.runId).toBe("run-1");
    expect(mission.status).toBe("running");
    expect(mission.cyclesUsed).toBe(1);
    expect(mission.wakeReason).toBe("wake");
    expect(messages.map((m) => m.content)).toEqual(["Steer for cycle 1"]);
  });

  it("increments seq across cycles and copies the mission's wake reason", async () => {
    const created = await createMission(input());
    const first = await createMissionCycle(await startCycle(created.id, "run-1"));
    await finishMissionCycle(first.cycle.id, "completed");
    await query(
      `UPDATE missions SET status='queued', lease_owner=NULL,
         lease_expires_at=NULL, lease_heartbeat_at=NULL WHERE id=$1`,
      [created.id],
    );
    const second = await createMissionCycle(await startCycle(created.id, "run-2"));
    expect(second.cycle.seq).toBe(2);
    expect(second.cycle.wakeReason).toBe("wake");
    expect(second.mission.cyclesUsed).toBe(2);
  });

  it("refuses to start past the budget", async () => {
    const created = await createMission(input({ maxCycles: 25 }));
    await startCycle(created.id, "run-x");
    await query(`UPDATE missions SET cycles_used = 25 WHERE id = $1`, [created.id]);
    await expect(
      createMissionCycle(await startCycle(created.id, "run-x")),
    ).rejects.toBeInstanceOf(MissionBudgetExhaustedError);
    const after = await getMission(created.id);
    expect(after?.cyclesUsed).toBe(25);
  });

  it("refuses a second cycle while one is still in flight", async () => {
    const created = await createMission(input());
    const first = await createMissionCycle(await startCycle(created.id, "run-1"));
    await expect(
      createMissionCycle({
        missionId: created.id,
        workerId: WORKER,
        runId: "run-duplicate",
      }),
    ).rejects.toBeInstanceOf(MissionCycleInFlightError);
    expect((await getMission(created.id))?.cyclesUsed).toBe(1);
    expect((await getMissionCycle(first.cycle.id))?.status).toBe("running");
  });

  it("refuses a cycle when the caller no longer owns the lease", async () => {
    const created = await createMission(input());
    await startCycle(created.id, "run-1");
    await query(`UPDATE missions SET lease_owner = 'other-worker' WHERE id=$1`, [
      created.id,
    ]);
    await expect(
      createMissionCycle({
        missionId: created.id,
        workerId: WORKER,
        runId: "run-zombie",
      }),
    ).rejects.toBeInstanceOf(MissionLeaseLostError);
    expect((await getMission(created.id))?.cyclesUsed).toBe(0);
  });

  it("stores a report only once (late callbacks are idempotent)", async () => {
    const created = await createMission(input());
    const { cycle } = await createMissionCycle(await startCycle(created.id, "run-1"));
    expect(
      await setCycleReportIfAbsent(cycle.id, {
        status: "continue",
        summary: "Progress.",
      }),
    ).toBe(true);
    expect(
      await setCycleReportIfAbsent(cycle.id, {
        status: "done",
        summary: "Done.",
        result: "Finished the task.",
      }),
    ).toBe(false);
    const stored = await getMissionCycle(cycle.id);
    expect(stored?.report).toMatchObject({ status: "continue" });
  });

  it("discards a stored report and refuses late writes", async () => {
    const created = await createMission(input());
    const { cycle } = await createMissionCycle(await startCycle(created.id, "run-1"));
    expect(
      await setCycleReportIfAbsent(cycle.id, {
        status: "wait",
        summary: "Waiting.",
        wake_at: "2026-12-14T00:00:00.000Z",
      }),
    ).toBe(true);
    await discardMissionCycleReport(cycle.id);
    expect((await getMissionCycle(cycle.id))?.report).toBeNull();
    expect(await getLatestReportedCycle(created.id)).toBeNull();
    // A late callback on the user-interrupted cycle must not resurrect it.
    expect(
      await setCycleReportIfAbsent(cycle.id, {
        status: "done",
        summary: "Done.",
        result: "Finished the task.",
      }),
    ).toBe(false);
    expect((await getMissionCycle(cycle.id))?.report).toBeNull();
  });

  it("rejects an invalid report before storing it", async () => {
    const created = await createMission(input());
    const { cycle } = await createMissionCycle(await startCycle(created.id, "run-1"));
    await expect(
      setCycleReportIfAbsent(cycle.id, { status: "blocked", summary: "Need a key." }),
    ).rejects.toBeTruthy();
    expect((await getMissionCycle(cycle.id))?.report).toBeNull();
  });

  it("reads the latest cycle and the latest reported cycle", async () => {
    const created = await createMission(input());
    const first = await createMissionCycle(await startCycle(created.id, "run-1"));
    await setCycleReportIfAbsent(first.cycle.id, {
      status: "wait",
      summary: "Waiting.",
      wake_at: "2026-12-14T00:00:00.000Z",
    });
    await finishMissionCycle(first.cycle.id, "completed");
    await query(
      `UPDATE missions SET status='queued', lease_owner=NULL,
         lease_expires_at=NULL, lease_heartbeat_at=NULL, cycles_used=0 WHERE id=$1`,
      [created.id],
    );
    await query(
      `UPDATE missions SET status='queued', lease_owner=NULL,
         lease_expires_at=NULL, lease_heartbeat_at=NULL, cycles_used=0 WHERE id=$1`,
      [created.id],
    );
    const second = await createMissionCycle(await startCycle(created.id, "run-2"));
    expect((await getLatestMissionCycle(created.id))?.id).toBe(second.cycle.id);
    expect((await getLatestReportedCycle(created.id))?.id).toBe(first.cycle.id);
  });

  it("finishes a cycle and updates its run id", async () => {
    const created = await createMission(input());
    const { cycle } = await createMissionCycle(await startCycle(created.id, "run-1"));
    await updateCycleRunId(cycle.id, "run-corrective");
    expect(
      await finishMissionCycle(cycle.id, "failed", {
        error: "boom",
        uncertain: true,
      }),
    ).toBe(true);
    const stored = await getMissionCycle(cycle.id);
    expect(stored?.runId).toBe("run-corrective");
    expect(stored?.status).toBe("failed");
    expect(stored?.error).toBe("boom");
    expect(stored?.uncertain).toBe(true);
    expect(stored?.endedAt).not.toBeNull();

    // A late finish must not overwrite the settled row.
    expect(await finishMissionCycle(cycle.id, "completed")).toBe(false);
    expect((await getMissionCycle(cycle.id))?.status).toBe("failed");
  });

  it("keeps a waiting_approval cycle open and resumes it cleanly", async () => {
    const created = await createMission(input());
    const { cycle } = await createMissionCycle(await startCycle(created.id, "run-1"));
    expect(
      await finishMissionCycle(cycle.id, "waiting_approval", {
        report: {
          status: "blocked",
          summary: "Need approval.",
          blocker: {
            kind: "approval",
            title: "Publish",
            detail: "Publishing is public.",
            request: { action: "publish_listing" },
          },
        },
      }),
    ).toBe(true);
    const paused = await getMissionCycle(cycle.id);
    expect(paused?.status).toBe("waiting_approval");
    expect(paused?.endedAt).toBeNull();

    await resumeWaitingApprovalCycle(cycle.id, "run-resume");
    const resumed = await getMissionCycle(cycle.id);
    expect(resumed?.status).toBe("running");
    expect(resumed?.runId).toBe("run-resume");
    expect(resumed?.wakeReason).toBe("approval_resolved");
    expect(resumed?.error).toBeNull();

    await query(`UPDATE mission_cycles SET status='completed' WHERE id=$1`, [cycle.id]);
    await resumeWaitingApprovalCycle(cycle.id, "run-nope");
    expect((await getMissionCycle(cycle.id))?.runId).toBe("run-resume");
  });
});

describe("commands", () => {
  it("enqueues, lists, and applies a command exactly once", async () => {
    const created = await createMission(input());
    const command = await enqueueMissionCommand(created.id, "steer", {
      message: "hello",
    });
    expect(command.status).toBe("pending");
    expect(await listPendingMissionCommands(created.id)).toHaveLength(1);
    expect(await markMissionCommandApplied(command.id)).toBe(true);
    expect(await markMissionCommandApplied(command.id)).toBe(false);
    expect(await listPendingMissionCommands(created.id)).toEqual([]);
  });

  it("rejects a command payload over the byte cap", async () => {
    const created = await createMission(input());
    await expect(
      enqueueMissionCommand(created.id, "steer", {
        message: "x".repeat(20_000),
      }),
    ).rejects.toBeTruthy();
    expect(await listPendingMissionCommands(created.id)).toEqual([]);
  });

  it("supersedes a bad command with its error", async () => {
    const created = await createMission(input());
    const command = await enqueueMissionCommand(created.id, "pause");
    await markMissionCommandSuperseded(command.id, "invalid state");
    const pending = await listPendingMissionCommands(created.id);
    expect(pending).toEqual([]);
  });

  it("records idle-state commands as already applied", async () => {
    const created = await createMission(input());
    const { withTransaction } = await import("@/lib/db/pg");
    await withTransaction((client) =>
      recordAppliedMissionCommand(client, created.id, "pause", { reason: "user" }),
    );
    const row = await query<{ status: string; applied_at: string | null }>(
      `SELECT status, applied_at FROM mission_commands WHERE mission_id = $1`,
      [created.id],
    );
    expect(row.rows[0].status).toBe("applied");
    expect(row.rows[0].applied_at).not.toBeNull();
  });

  it("supersedes every pending command at once", async () => {
    const created = await createMission(input());
    await enqueueMissionCommand(created.id, "pause");
    await enqueueMissionCommand(created.id, "steer", { message: "x" });
    expect(await supersedePendingMissionCommands(created.id)).toBe(2);
    expect(await listPendingMissionCommands(created.id)).toEqual([]);
  });
});

describe("budget", () => {
  it("sets an absolute max_cycles", async () => {
    const created = await createMission(input({ maxCycles: 100 }));
    const updated = await setMissionMaxCycles(created.id, 200);
    expect(updated?.maxCycles).toBe(200);
    expect(hasBudgetHeadroom(updated!)).toBe(true);
  });

  it("never lowers an existing cap under a stale concurrent top-up", async () => {
    const created = await createMission(input({ maxCycles: 100 }));
    const raised = await topUpMissionBudget(created.id, 150);
    expect(raised?.maxCycles).toBe(150);
    const stale = await topUpMissionBudget(created.id, 120);
    expect(stale?.maxCycles).toBe(150);
  });

  it("reports headroom correctly", () => {
    const base = { cyclesUsed: 99, maxCycles: 100 };
    expect(hasBudgetHeadroom(base)).toBe(true);
    expect(hasBudgetHeadroom({ cyclesUsed: 100, maxCycles: 100 })).toBe(false);
  });
});

describe("leases", () => {
  async function setLease(missionId: string, owner: string, expiresAt: Date, heartbeatAt: Date) {
    await query(
      `UPDATE missions SET lease_owner=$2, lease_expires_at=$3, lease_heartbeat_at=$4 WHERE id=$1`,
      [missionId, owner, expiresAt, heartbeatAt],
    );
  }

  it("heartbeats only for the current owner", async () => {
    const created = await createMission(input());
    await setLease(created.id, "worker-a", new Date(), new Date());
    expect(
      await heartbeatMissionLease(created.id, "worker-b", 120_000),
    ).toBeNull();
    const expires = await heartbeatMissionLease(created.id, "worker-a", 120_000);
    expect(expires).not.toBeNull();
    expect(expires!.getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it("releases only for the current owner", async () => {
    const created = await createMission(input());
    await setLease(created.id, "worker-a", new Date(), new Date());
    expect(await releaseMissionLease(created.id, "worker-b")).toBe(false);
    expect(await releaseMissionLease(created.id, "worker-a")).toBe(true);
    const after = await getMission(created.id);
    expect(after?.leaseOwner).toBeNull();
    expect(after?.leaseExpiresAt).toBeNull();
  });
});

describe("dossier persistence", () => {
  it("writes the dossier through a transition patch", async () => {
    const created = await createMission(input());
    const dossier: MissionDossier = {
      state: { progress: 1 },
      decisions: [],
      artifacts: [],
      draftIds: [],
      recentMessages: [],
    };
    const updated = await transitionMission({
      id: created.id,
      expected: "queued",
      to: "waiting",
      patch: {
        dossier,
        plan: [{ step: "Generate images", status: "doing" }],
        nextWakeAt: new Date(Date.now() + 60_000),
        wakeReason: "wake",
      },
    });
    expect(updated?.dossier.state).toEqual({ progress: 1 });
    expect(updated?.plan).toEqual([{ step: "Generate images", status: "doing" }]);
    expect(updated?.wakeReason).toBe("wake");
  });
});

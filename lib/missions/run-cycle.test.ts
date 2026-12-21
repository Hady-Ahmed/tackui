/**
 * Worker cycle executor tests (plan §8.3–§8.5). Real Postgres: the executor
 * relies on `FOR UPDATE` in the store, advisory-locked claims, and transaction
 * boundaries; pg-mem cannot model them.
 *
 * The AG-UI runner is faked with a ReplaySubject so the tests control event
 * order, pauses, and completion. Reports are stored with the same
 * `setCycleReportIfAbsent` the callback route uses, which keeps the executor's
 * read path honest (the callback is the only report writer).
 */
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { ReplaySubject } from "rxjs";
import type {
  AbstractAgent,
  BaseEvent,
  RunAgentInput,
} from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import type {
  AgentRunnerRunRequest,
  AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { query } from "@/lib/db/pg";
import { runMigrations } from "@/lib/db/migrate";
import { useRealPostgres } from "@/lib/db/test-postgres";
import {
  emptyBuilderRunResolution,
  type BuilderRunResolution,
} from "@/lib/agents/run-gate";
import type { AgentEntry } from "@/lib/agents/agents.config";
import {
  getReservedDepKeys,
  getRunContextItems,
  type RunContextItem,
} from "@/lib/auth/request-context";
import { SYNTHETIC_ID } from "@/lib/auth/synthetic-id";
import {
  MISSION_RISK_TOOLS,
  runMission,
  toolActivityLabel,
  type MissionRunner,
  type RunMissionDeps,
  type RunMissionOptions,
} from "./run-cycle";

const notifyMissionTransition = vi.hoisted(() => vi.fn());
vi.mock("./notifications", () => ({ notifyMissionTransition }));
import { claimDueMission, recoverExpiredLeases } from "./scheduler";
import { handBackMission, reviewMissionFailure, takeOverMission } from "./actions";
import { recordMissionToolAttempt } from "./recovery";
import {
  addMissionMessage,
  appendMissionEvent,
  createMission,
  createMissionCycle,
  enqueueMissionCommand,
  finishMissionCycle,
  getLatestMissionCycle,
  getMission,
  getOpenMissionBlocker,
  listMissionBlockers,
  listMissionEvents,
  listMissionMessages,
  listPendingMissionCommands,
  recordApprovalDecision,
  releaseMissionLease,
  resumeMissionCycleForApproval,
  setCycleReportIfAbsent,
  transitionMission,
  topUpMissionBudget,
  type CreateMissionInput,
} from "./store";
import {
  verifyMissionCallbackToken,
  type MissionCallbackClaims,
} from "./token";
import type { MissionReport } from "./schemas";
import { searchMissionMemory } from "./memory";
import { createMissionTrigger, enqueueTriggerEvent, findIncomingTrigger } from "./trigger-store";

const ORG = "org-missions";
const WORKER = "worker-test";
const AGENT_ID = "agent-1";
const THREAD_AGENT = {
  id: AGENT_ID,
  name: "Draft agent",
  description: "",
  endpoint: "http://agent.test",
  orgId: ORG,
  authMode: "none",
  origin: "builder",
  remoteAgentId: "remote-agent-1",
} as AgentEntry;

const savedEnv = {
  AUTH_DISABLED: process.env.AUTH_DISABLED,
  MISSION_CALLBACK_SECRET: process.env.MISSION_CALLBACK_SECRET,
  MISSION_CALLBACK_BASE_URL: process.env.MISSION_CALLBACK_BASE_URL,
};

function restoreEnv(name: keyof typeof savedEnv): void {
  const value = savedEnv[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

let restorePg: (() => void) | null = null;
let pgStarted = false;

beforeAll(async () => {
  process.env.AUTH_DISABLED = "true";
  process.env.MISSION_CALLBACK_SECRET = "mission-worker-test-secret-".padEnd(
    48,
    "x",
  );
  process.env.MISSION_CALLBACK_BASE_URL = "http://dispatcher.test:8000";
  restorePg = await useRealPostgres();
  pgStarted = restorePg !== null;
});

afterAll(() => {
  restoreEnv("AUTH_DISABLED");
  restoreEnv("MISSION_CALLBACK_SECRET");
  restoreEnv("MISSION_CALLBACK_BASE_URL");
  restorePg?.();
  restorePg = null;
});

beforeEach(async () => {
  if (!pgStarted) return;
  notifyMissionTransition.mockClear();
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM thread_metadata");
  await query("DELETE FROM run_state");
});

/* ---------------------------------------------------------------------- */
/* Harness                                                                */
/* ---------------------------------------------------------------------- */

function missionInput(
  overrides: Partial<CreateMissionInput> = {},
): CreateMissionInput {
  return {
    orgId: ORG,
    userId: SYNTHETIC_ID,
    userName: "Local user",
    userEmail: null,
    userRole: "admin",
    agentId: AGENT_ID,
    threadId: `thread-${randomUUID()}`,
    title: "Mission: five drafts",
    goal: "Create five draft listings.",
    successCriteria: "Five drafts exist.",
    constraints: "Never publish.",
    approvalMode: "ask_before_risky",
    maxCycles: 100,
    cycleTimeoutMinutes: 60,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications: false,
    ...overrides,
  };
}

async function seed(
  overrides: Partial<CreateMissionInput> = {},
): Promise<{ mission: Awaited<ReturnType<typeof createMission>>; claimed: Awaited<ReturnType<typeof claimDueMission>> }> {
  const mission = await createMission(missionInput(overrides));
  const claimed = await claimDueMission({
    workerId: WORKER,
    leaseTtlMs: 120_000,
    maxConcurrentPerUser: 3,
  });
  if (!claimed || claimed.id !== mission.id) {
    throw new Error("test setup: the mission was not claimable");
  }
  return { mission, claimed };
}

async function reclaim(
  missionId: string,
): Promise<NonNullable<Awaited<ReturnType<typeof claimDueMission>>>> {
  const claimed = await claimDueMission({
    workerId: WORKER,
    leaseTtlMs: 120_000,
    maxConcurrentPerUser: 3,
  });
  if (!claimed || claimed.id !== missionId) {
    throw new Error("test setup: the mission was not reclaimed");
  }
  return claimed;
}

function event(
  type: EventType,
  payload: Record<string, unknown> = {},
): BaseEvent {
  return { type, ...payload } as unknown as BaseEvent;
}

interface ScriptContext {
  input: RunAgentInput;
  emit: (event: BaseEvent) => void;
  finish: () => void;
  fail: (message: string) => void;
}

type RunScript = (context: ScriptContext) => void | Promise<void>;

interface FakeRunner extends MissionRunner {
  calls: RunAgentInput[];
  stops: AgentRunnerStopRequest[];
  waitForRun: () => Promise<void>;
  finish: () => void;
  emit: (event: BaseEvent) => void;
}

function fakeRunner(
  scripts: RunScript[],
  options: { finishOnStop?: boolean } = {},
): FakeRunner {
  const calls: RunAgentInput[] = [];
  const stops: AgentRunnerStopRequest[] = [];
  const waiters: Array<() => void> = [];
  let index = 0;
  let active: ReplaySubject<BaseEvent> | null = null;

  const runner: FakeRunner = {
    calls,
    stops,
    run(request: AgentRunnerRunRequest) {
      const subject = new ReplaySubject<BaseEvent>();
      active = subject;
      calls.push(request.input);
      for (const resolve of waiters.splice(0)) resolve();
      const script = scripts[Math.min(index, scripts.length - 1)];
      index += 1;
      const context: ScriptContext = {
        input: request.input,
        emit: (e) => subject.next(e),
        finish: () => subject.complete(),
        fail: (message) => subject.error(new Error(message)),
      };
      void Promise.resolve()
        .then(() => script(context))
        .catch((err: unknown) => subject.error(err));
      return subject.asObservable();
    },
    async stop(request: AgentRunnerStopRequest) {
      stops.push(request);
      if (options.finishOnStop) active?.complete();
      return true;
    },
    waitForRun: () =>
      calls.length > 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.push(resolve);
          }),
    finish: () => active?.complete(),
    emit: (e) => active?.next(e),
  };
  return runner;
}

function options(
  overrides: Partial<RunMissionOptions> & {
    limits?: Partial<NonNullable<RunMissionOptions["limits"]>>;
  } = {},
): RunMissionOptions {
  const { limits, ...rest } = overrides;
  return {
    workerId: WORKER,
    leaseTtlMs: 120_000,
    heartbeatMs: 60_000,
    commandPollMs: 10,
    ...rest,
    limits: {
      timeoutMs: 10_000,
      stopGraceMs: 500,
      commandPollMs: 10,
      riskTools: [],
      ...limits,
    },
  };
}

function fakeAgent(): AbstractAgent {
  return {
    agentId: AGENT_ID,
    description: "",
    threadId: "",
    messages: [] as RunAgentInput["messages"],
    state: {} as Record<string, unknown>,
    setMessages(
      this: { messages: RunAgentInput["messages"] },
      next: RunAgentInput["messages"],
    ) {
      this.messages = next;
    },
    setState(
      this: { state: Record<string, unknown> },
      next: Record<string, unknown>,
    ) {
      this.state = next;
    },
  } as unknown as AbstractAgent;
}

function deps(
  runner: MissionRunner,
  overrides: Partial<RunMissionDeps> = {},
): RunMissionDeps {
  return {
    runner,
    loadAgentEntry: async () => THREAD_AGENT,
    checkGate: async () => emptyBuilderRunResolution(),
    consumeQuota: async () => null,
    resolveAgent: async () => fakeAgent(),
    ...overrides,
  };
}

async function storeReport(
  missionId: string,
  report: MissionReport,
): Promise<void> {
  const cycle = await getLatestMissionCycle(missionId);
  if (!cycle) throw new Error("test setup: no cycle to report on");
  const stored = await setCycleReportIfAbsent(cycle.id, report);
  if (!stored) throw new Error("test setup: the report was already stored");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/* ---------------------------------------------------------------------- */
/* Fresh cycle                                                            */
/* ---------------------------------------------------------------------- */

describe("runMission — fresh cycle", () => {
  it("runs the agent, injects context/token, and processes a done report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    await addMissionMessage({
      missionId: created.id,
      role: "user",
      kind: "steer",
      content: "Use a vintage style.",
    });

    let prompt = "";
    const captured: { input: RunAgentInput | null } = { input: null };
    let contextItems: RunContextItem[] = [];
    let reserved: string[] = [];
    let claims: MissionCallbackClaims | null = null;

    const runner = fakeRunner([
      async ({ input: runInput, emit, finish }) => {
        captured.input = runInput;
        prompt = String(
          (runInput.messages[0] as { content: string }).content,
        );
        contextItems = getRunContextItems();
        reserved = getReservedDepKeys();
        const tokenItem = contextItems.find(
          (item) => item.description === "mission_callback_token",
        );
        claims = verifyMissionCallbackToken(tokenItem?.value ?? "");
        await storeReport(created.id, {
          status: "done",
          summary: "Created five draft listings for review.",
          result: "Five drafts are ready.",
          title: "Drafts ready for review",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        checkGate: async (): Promise<BuilderRunResolution> => ({
          ...emptyBuilderRunResolution(),
          contextItems: [
            { description: "openai_api_key", value: "sk-test-secret-value" },
          ],
          reservedDepKeys: ["openai_api_key"],
        }),
      }),
    );

    expect(result.outcome).toBe("completed");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("completed");
    expect(mission?.cyclesUsed).toBe(1);
    expect(mission?.leaseOwner).toBeNull();
    expect(mission?.title).toBe("Drafts ready for review");
    expect(mission?.lastReportAt).not.toBeNull();
    expect(notifyMissionTransition).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "completed" }),
    );

    const thread = await query<{ title: string }>(
      "SELECT title FROM thread_metadata WHERE thread_id = $1",
      [created.threadId],
    );
    expect(thread.rows[0]?.title).toBe("Drafts ready for review");

    const cycle = await getLatestMissionCycle(created.id);
    expect(cycle?.status).toBe("completed");
    expect(cycle?.report).not.toBeNull();

    // The single user message carries the prompt (goal + queued steer), and
    // the server-resolved items stay out of the persisted RunAgentInput.
    expect(prompt).toContain("Create five draft listings.");
    expect(prompt).toContain("Use a vintage style.");
    expect(prompt).toContain("TRIGGER\ncreate");
    expect(captured.input?.context).toEqual([]);
    expect(captured.input?.tools).toEqual([]);

    expect(contextItems.map((item) => item.description)).toEqual(
      expect.arrayContaining([
        "openai_api_key",
        "mission_context",
        "mission_callback_token",
      ]),
    );
    expect(reserved).toEqual(
      expect.arrayContaining([
        "openai_api_key",
        "mission_context",
        "mission_callback_token",
      ]),
    );
    const missionContext = JSON.parse(
      contextItems.find((item) => item.description === "mission_context")
        ?.value ?? "{}",
    );
    expect(missionContext).toEqual({
      recovery_mode: "normal",
      mission_id: created.id,
      cycle_id: cycle?.id,
      approval_mode: "ask_before_risky",
      risk_tools: [],
      memory_secret_keys: ["openai_api_key"],
    });
    expect(claims).toEqual({
      allowMissionTools: true,
      missionId: created.id,
      cycleId: cycle?.id,
      runId: cycle?.runId,
      orgId: ORG,
      userId: SYNTHETIC_ID,
    });

    const messages = await listMissionMessages(created.id, { limit: 100 });
    expect(
      messages.some(
        (message) =>
          message.kind === "result" &&
          message.content === "Five drafts are ready.",
      ),
    ).toBe(true);

    const events = await listMissionEvents(created.id);
    expect(
      events.some(
        (e) =>
          e.type === "report_processed" &&
          e.payload.cycleId === cycle?.id &&
          e.payload.reconciled === false,
      ),
    ).toBe(true);
    expect(runner.stops).toHaveLength(0);
  });

  it("scrubs gate-delivered secrets from report-derived state, messages, title, and stored cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const secret = "sk-test-secret-value";
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "done",
          summary: `Used ${secret} to create the draft.`,
          result: `Done with ${secret}.`,
          title: `Draft ${secret}`,
          handoff: `Baseline ${secret}`,
          decision: `Decision ${secret}`,
          memories: [{ kind: "lesson", text: `Switch away from ${secret}.` }],
          plan: [{ id: 1, step: `Draft ${secret}`, status: "done", priority: "high", note: secret }],
          state: { apiKey: `key ${secret}`, note: secret },
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        checkGate: async (): Promise<BuilderRunResolution> => ({
          ...emptyBuilderRunResolution(),
          contextItems: [
            { description: "openai_api_key", value: secret },
          ],
          reservedDepKeys: ["openai_api_key"],
        }),
      }),
    );

    expect(result.outcome).toBe("completed");
    const mission = await getMission(created.id);
    expect(mission?.title).not.toContain(secret);
    expect(mission?.plan[0]).toMatchObject({ step: "Draft [redacted]", note: "[redacted]" });
    expect(mission?.dossier.notes).toBe("Baseline [redacted]");
    expect(mission?.dossier.decisions[0].text).toBe("Decision [redacted]");
    expect(mission?.dossier.lastReport?.summary).not.toContain(secret);
    expect(mission?.dossier.recentMessages.join(" ")).not.toContain(secret);
    expect(JSON.stringify(mission?.dossier.state)).not.toContain(secret);
    const messages = await listMissionMessages(created.id, { limit: 100 });
    expect(messages.map((message) => message.content).join(" ")).not.toContain(
      secret,
    );
    const storedCycle = await getLatestMissionCycle(created.id);
    expect(JSON.stringify(storedCycle?.report)).not.toContain(secret);
    expect(JSON.stringify(storedCycle?.report)).toContain("[redacted]");
    expect(await searchMissionMemory(created.id, "switch", "lesson")).toMatchObject([
      { text: "Switch away from [redacted]." },
    ]);
  });

  it("does not start a run when the worker signal is already aborted", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const controller = new AbortController();
    controller.abort();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(
      claimed!,
      options({ signal: controller.signal }),
      deps(runner),
    );

    expect(result.outcome).toBe("interrupted");
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("queued");
    expect(mission?.leaseOwner).toBeNull();
  });

  it("seeds the agent with the cycle input before dispatch", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();

    const dispatched: {
      threadId: string;
      prompt: string;
      state: unknown;
    } = { threadId: "", prompt: "", state: null };
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "done",
          summary: "Created five draft listings for review.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);
    // HttpAgent.runAgent() serializes the agent's own messages/threadId/state
    // (prepareRunAgentInput ignores parameters.messages), so assert on what
    // the runner is actually about to dispatch rather than on request.input.
    const originalRun = runner.run.bind(runner);
    runner.run = (request) => {
      dispatched.threadId = request.agent.threadId;
      const first = request.agent.messages[0];
      dispatched.prompt =
        typeof first?.content === "string" ? first.content : "";
      dispatched.state = request.agent.state;
      return originalRun(request);
    };

    const result = await runMission(claimed!, options(), deps(runner));

    expect(result.outcome).toBe("completed");
    expect(dispatched.threadId).toBe(created.threadId);
    expect(dispatched.prompt).toContain("Create five draft listings.");
    expect(dispatched.prompt).toContain("TRIGGER\ncreate");
    expect(dispatched.state).toEqual({});
  });

  it("schedules a continue report and writes the next step to chat", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ minWakeMinutes: 1 });
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "continue",
          summary: "Drafted the first listing.",
          next_step: "Draft the second listing.",
          state: { drafts: 1 },
          plan: [{ step: "Draft listings", status: "doing" }],
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("waiting");

    const mission = await getMission(created.id);
    expect(mission?.status).toBe("waiting");
    expect(mission?.consecutiveFailures).toBe(0);
    expect(mission?.nextWakeAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(mission?.plan).toEqual([{ step: "Draft listings", status: "doing" }]);

    const cycle = await getLatestMissionCycle(created.id);
    expect(cycle?.status).toBe("completed");

    const messages = await listMissionMessages(created.id, { limit: 100 });
    expect(
      messages.some(
        (message) =>
          message.kind === "summary" &&
          message.content.includes("Next: Draft the second listing."),
      ),
    ).toBe(true);

    const processed = (await listMissionEvents(created.id)).find(
      (e) => e.type === "report_processed",
    );
    expect(typeof processed?.payload.fingerprint).toBe("string");
    expect(processed?.payload.stallCount).toBe(1);
  });

  it("pauses budget after the final cycle instead of scheduling another wake", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({
      minWakeMinutes: 1,
      maxCycles: 1,
    });
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "continue",
          summary: "Drafted the first listing.",
          next_step: "Draft the second listing.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("paused");

    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("budget");
    expect(mission?.needsAttention).toBe(true);
    expect(mission?.cyclesUsed).toBe(1);

    const cycle = await getLatestMissionCycle(created.id);
    expect(cycle?.status).toBe("completed");
    const processed = (await listMissionEvents(created.id)).find(
      (e) => e.type === "report_processed",
    );
    expect(processed?.payload.targetStatus).toBe("paused");
  });

  it("completes a done report even when it spends the last budget unit", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ maxCycles: 1 });
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "done",
          summary: "Created the last draft listing.",
          result: "All drafts are ready.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("completed");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("completed");
    expect(mission?.pausedReason).toBeNull();
  });

  it("waits until the requested wake time", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ minWakeMinutes: 1 });
    const wakeAt = new Date(Date.now() + 10 * 60_000);
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "wait",
          summary: "Waiting for the marketplace API window.",
          wake_at: wakeAt.toISOString(),
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("waiting");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("waiting");
    expect(mission?.nextWakeAt.getTime()).toBeGreaterThan(
      wakeAt.getTime() - 5_000,
    );
  });

  it("opens one blocker for a blocked report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "blocked",
          summary: "Need the shop name.",
          blocker: {
            kind: "input",
            title: "Shop name",
            detail: "Which shop should the listings go to?",
            request: { question: "Shop name?" },
          },
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("blocked");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("blocked");
    expect(mission?.needsAttention).toBe(true);
    expect(notifyMissionTransition).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "blocked" }),
    );

    const blockers = await listMissionBlockers(created.id);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatchObject({
      kind: "input",
      status: "open",
      title: "Shop name",
    });
    expect(blockers[0]?.payload.request).toEqual({ question: "Shop name?" });

    const messages = await listMissionMessages(created.id, { limit: 100 });
    expect(messages.some((message) => message.kind === "blocker")).toBe(true);
    expect((await getLatestMissionCycle(created.id))?.status).toBe("completed");
  });

  it("flattens a protocol-level approval report but never trusts a toolCallId", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "blocked",
          summary: "Waiting for approval.",
          blocker: {
            kind: "approval",
            title: "Approve publish_listing",
            detail: "Publishing makes the listing public.",
            request: {
              action: "publish_listing",
              risk: "Public listings may incur fees.",
              args: { listing_id: "l1" },
              // Model-supplied resume keys must be ignored.
              toolCallId: "forged-call",
              pauseType: "confirmation",
            },
          },
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("blocked");

    const blocker = (await listMissionBlockers(created.id))[0]!;
    expect(blocker.kind).toBe("approval");
    expect(blocker.payload).toMatchObject({
      action: "publish_listing",
      risk: "Public listings may incur fees.",
      args: { listing_id: "l1" },
      request: { action: "publish_listing" },
    });
    expect(blocker.payload.toolCallId).toBeUndefined();
    expect(blocker.payload.pauseType).toBeUndefined();
  });

  it("links mission-owned report artifact ids into the dossier", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const artifactId = randomUUID();
    await query(
      `INSERT INTO artifacts (id, org_id, user_id, mission_id, cycle_id, name,
         mime, size, storage_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        artifactId,
        created.orgId,
        created.userId,
        created.id,
        "cycle-1",
        "draft.png",
        "image/png",
        10,
        `missions/${created.id}/draft`,
      ],
    );

    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "done",
          summary: "Saved the draft image.",
          result: "One draft image is ready.",
          artifacts: [artifactId, "not-my-artifact"],
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));

    expect(result.outcome).toBe("completed");
    const mission = await getMission(created.id);
    expect(mission?.dossier.artifacts).toEqual([
      { id: artifactId, name: "draft.png" },
    ]);
  });

  it("counts a failed report and queues with backoff", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "failed",
          summary: "The marketplace rejected the session.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("queued");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("queued");
    expect(mission?.consecutiveFailures).toBe(1);
    expect(mission?.nextWakeAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect((await getLatestMissionCycle(created.id))?.status).toBe("failed");

    const messages = await listMissionMessages(created.id, { limit: 100 });
    expect(
      messages.some((message) => message.kind === "system"),
    ).toBe(true);
  });

  it("pauses a stalled continue loop on the third identical report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ minWakeMinutes: 1 });
    const report: MissionReport = {
      status: "continue",
      summary: "Still working on the same step.",
      next_step: "Step one",
      state: { step: 1 },
    };

    const first = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, report);
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);
    await runMission(claimed!, options(), deps(first));

    const firstCycle = await getLatestMissionCycle(created.id);
    const fingerprint = (await listMissionEvents(created.id)).find(
      (e) => e.type === "report_processed",
    )?.payload.fingerprint;
    expect(typeof fingerprint).toBe("string");

    // Two identical continues already happened as far as the detector is
    // concerned; force the mission due and claim it again.
    await query(
      `UPDATE missions SET
         status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
         lease_heartbeat_at = NULL, wake_reason = 'wake',
         next_wake_at = now(), stall_count = 2
       WHERE id = $1`,
      [created.id],
    );
    await appendMissionEvent(
      created.id,
      "report_processed",
      {
        status: "continue",
        fingerprint,
        stallCount: 2,
        targetStatus: "waiting",
      },
      firstCycle?.id ?? null,
    );

    const claimedAgain = await reclaim(created.id);
    const second = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, report);
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);
    const result = await runMission(
      claimedAgain,
      options(),
      deps(second),
    );

    expect(result.outcome).toBe("paused");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("stalled");
    expect(mission?.stallCount).toBe(3);
    expect(notifyMissionTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "blocked",
        key: expect.stringMatching(/^recovery:/),
      }),
    );
  });
});

/* ---------------------------------------------------------------------- */
/* Approval pause + resume                                                */
/* ---------------------------------------------------------------------- */

describe("runMission — tool approval pause", () => {
  it("detects an unanswered risk-tool call and resumes the same cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const riskTools = ["publish_listing"];

    const paused = fakeRunner([
      ({ emit, finish }) => {
        emit(
          event(EventType.TOOL_CALL_START, {
            toolCallId: "call-1",
            toolCallName: "publish_listing",
          }),
        );
        emit(
          event(EventType.TOOL_CALL_ARGS, {
            toolCallId: "call-1",
            delta: '{"listingId":"l1"}',
          }),
        );
        emit(event(EventType.TOOL_CALL_END, { toolCallId: "call-1" }));
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const first = await runMission(
      claimed!,
      options({ limits: { riskTools } }),
      deps(paused),
    );
    expect(first.outcome).toBe("waiting_approval");

    const pausedCycle = await getLatestMissionCycle(created.id);
    expect(pausedCycle?.status).toBe("waiting_approval");
    expect(pausedCycle?.endedAt).toBeNull();
    expect((await getMission(created.id))?.status).toBe("blocked");

    const blockers = await listMissionBlockers(created.id);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatchObject({
      kind: "approval",
      status: "open",
      title: "Approve publish_listing",
    });
    expect(blockers[0]?.payload).toMatchObject({
      action: "publish_listing",
      args: { listingId: "l1" },
      toolCallId: "call-1",
      pauseType: "confirmation",
    });

    // The approval route's two durable writes: record the decision, then move
    // the mission back to queued for the next claim.
    await recordApprovalDecision(
      created.id,
      blockers[0]!.id,
      { accepted: true },
      SYNTHETIC_ID,
    );
    await transitionMission({
      id: created.id,
      expected: "blocked",
      to: "queued",
      patch: { wakeReason: "approval_resolved" },
    });

    const claimedAgain = await reclaim(created.id);
    let resumeMessage: { role?: string; toolCallId?: string; content?: string } | null =
      null;
    const resumed = fakeRunner([
      async ({ input, emit, finish }) => {
        resumeMessage = input.messages[0] as {
          role?: string;
          toolCallId?: string;
          content?: string;
        };
        await storeReport(created.id, {
          status: "done",
          summary: "Published the approved listing.",
          result: "Listing is live.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const second = await runMission(
      claimedAgain,
      options({ limits: { riskTools } }),
      deps(resumed),
    );
    expect(second.outcome).toBe("completed");
    expect(resumeMessage).toMatchObject({
      role: "tool",
      toolCallId: "call-1",
      content: '{"accepted":true}',
    });

    const finalCycle = await getLatestMissionCycle(created.id);
    expect(finalCycle?.id).toBe(pausedCycle?.id);
    expect(finalCycle?.status).toBe("completed");
    expect(finalCycle?.runId).not.toBe(pausedCycle?.runId);
    // The resumed model run is charged once, on top of the paused run.
    expect((await getMission(created.id))?.cyclesUsed).toBe(2);
    expect((await getMission(created.id))?.status).toBe("completed");
  });

  it("labels live tool activity for the chat indicator", () => {
    expect(toolActivityLabel("mission_report")).toBe(
      "Writing the cycle report…",
    );
    expect(toolActivityLabel("save_artifact")).toBe("Saving an artifact…");
    expect(toolActivityLabel("update_listing")).toBe("Using update listing…");
    expect(toolActivityLabel("")).toBe("Using a tool…");
  });

  it("publishes live tool activity while a cycle runs", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    let markStarted!: () => void;
    let releaseRun!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        emit(
          event(EventType.TOOL_CALL_START, {
            toolCallId: "call-live",
            toolCallName: "update_listing",
          }),
        );
        markStarted();
        await gate;
        await storeReport(created.id, {
          status: "done",
          summary: "Updated the draft listing.",
          result: "Draft updated.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const running = runMission(claimed!, options(), deps(runner));
    await started;
    let mission = await getMission(created.id);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (mission?.currentActivity === "Using update listing…") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
      mission = await getMission(created.id);
    }
    expect(mission?.currentActivity).toBe("Using update listing…");
    expect(mission?.currentActivityAt).not.toBeNull();

    releaseRun();
    expect((await running).outcome).toBe("completed");
  });

  it("resumes a denied tool call with the note and lets the run continue", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const riskTools = ["publish_listing"];

    const paused = fakeRunner([
      ({ emit, finish }) => {
        emit(
          event(EventType.TOOL_CALL_START, {
            toolCallId: "call-deny",
            toolCallName: "publish_listing",
          }),
        );
        emit(event(EventType.TOOL_CALL_END, { toolCallId: "call-deny" }));
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);
    await runMission(claimed!, options({ limits: { riskTools } }), deps(paused));

    const blocker = (await listMissionBlockers(created.id))[0]!;
    await recordApprovalDecision(
      created.id,
      blocker.id,
      { accepted: false, note: "Wait for the pricing review." },
      SYNTHETIC_ID,
    );
    await transitionMission({
      id: created.id,
      expected: "blocked",
      to: "queued",
      patch: { wakeReason: "approval_resolved" },
    });

    const claimedAgain = await reclaim(created.id);
    let resumeMessage: { role?: string; content?: string } | null = null;
    const resumed = fakeRunner([
      async ({ input, emit, finish }) => {
        resumeMessage = input.messages[0] as { role?: string; content?: string };
        await storeReport(created.id, {
          status: "done",
          summary: "Skipped publishing and kept the draft.",
          result: "Draft left unpublished.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const second = await runMission(
      claimedAgain,
      options({ limits: { riskTools } }),
      deps(resumed),
    );

    expect(second.outcome).toBe("completed");
    expect(resumeMessage).toMatchObject({
      role: "tool",
      content: '{"accepted":false,"note":"Wait for the pricing review."}',
    });
    expect((await getMission(created.id))?.status).toBe("completed");
  });

  it("resumes a waiting_approval cycle exactly once at the store boundary", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    expect(claimed?.leaseOwner).toBe(WORKER);
    const cycle = await createMissionCycle({
      missionId: created.id,
      workerId: WORKER,
      runId: randomUUID(),
    });
    await finishMissionCycle(cycle.cycle.id, "waiting_approval");
    expect((await getMission(created.id))?.cyclesUsed).toBe(1);

    await expect(
      resumeMissionCycleForApproval({
        missionId: created.id,
        cycleId: cycle.cycle.id,
        workerId: "another-worker",
        runId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "MISSION_LEASE_LOST" });
    expect((await getMission(created.id))?.cyclesUsed).toBe(1);

    const resumed = await resumeMissionCycleForApproval({
      missionId: created.id,
      cycleId: cycle.cycle.id,
      workerId: WORKER,
      runId: randomUUID(),
    });
    expect(resumed.cycle.id).toBe(cycle.cycle.id);
    expect(resumed.cycle.status).toBe("running");
    expect(resumed.mission.cyclesUsed).toBe(2);

    await expect(
      resumeMissionCycleForApproval({
        missionId: created.id,
        cycleId: cycle.cycle.id,
        workerId: WORKER,
        runId: randomUUID(),
      }),
    ).rejects.toThrow(/not waiting for approval/);
    expect((await getMission(created.id))?.cyclesUsed).toBe(2);
  });

  it("ships a non-empty code-owned risk list for the write toolkit", () => {
    expect(MISSION_RISK_TOOLS).toEqual(
      expect.arrayContaining([
        "publish_listing",
        "delete_listing",
        "update_inventory",
        "update_listing",
      ]),
    );
    // Draft creation and image upload are intentionally safe.
    expect(MISSION_RISK_TOOLS).not.toContain("create_draft_listing");
    expect(MISSION_RISK_TOOLS).not.toContain("upload_listing_image");
  });

  it("prefers the dispatcher's custom approval event when present", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      ({ emit, finish }) => {
        emit(
          event(EventType.CUSTOM, {
            name: "mission.approval_required",
            value: {
              toolCallId: "call-custom",
              action: "delete_listing",
              args: { listingId: "l9" },
              risk: "Deleting a listing is irreversible.",
            },
          }),
        );
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("waiting_approval");
    const blockers = await listMissionBlockers(created.id);
    expect(blockers[0]?.detail).toBe(
      "Deleting a listing is irreversible.",
    );
    expect(blockers[0]?.payload).toMatchObject({
      action: "delete_listing",
      args: { listingId: "l9" },
      toolCallId: "call-custom",
      pauseType: "confirmation",
    });
  });
});

/* ---------------------------------------------------------------------- */
/* Corrective retry                                                       */
/* ---------------------------------------------------------------------- */

describe("runMission — missing report", () => {
  it("retries once within the same cycle without spending more budget", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      ({ input, emit, finish }) => {
        expect(input.messages[0]?.role).toBe("user");
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
      async ({ input, emit, finish }) => {
        const items = getRunContextItems();
        const context = JSON.parse(items.find((item) => item.description === "mission_context")!.value);
        expect(context.recovery_mode).toBe("report_only");
        const token = items.find((item) => item.description === "mission_callback_token")!.value;
        expect(verifyMissionCallbackToken(token)).toMatchObject({ runId: input.runId });
        expect(verifyMissionCallbackToken(token).allowMissionTools).toBeUndefined();
        await storeReport(created.id, {
          status: "done",
          summary: "Reported after the corrective retry.",
          result: "Done.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("completed");
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]?.runId).not.toBe(runner.calls[0]?.runId);
    expect(
      String(
        (runner.calls[1]?.messages[0] as { content: string }).content,
      ),
    ).toContain("Call it now");

    const cycle = await getLatestMissionCycle(created.id);
    expect(cycle?.status).toBe("completed");
    expect(cycle?.runId).toBe(runner.calls[1]?.runId);
    expect((await getMission(created.id))?.cyclesUsed).toBe(1);
  });

  it("fails the cycle when the corrective retry also ends without a report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      ({ emit, finish }) => {
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("failed");
    expect(runner.calls).toHaveLength(2);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("queued");
    expect(mission?.consecutiveFailures).toBe(1);
    expect((await getLatestMissionCycle(created.id))?.status).toBe("failed");
  });
});

/* ---------------------------------------------------------------------- */
/* Failure, timeout, and command paths                                    */
/* ---------------------------------------------------------------------- */

describe("runMission — failures and commands", () => {
  it("requeues a Thread already running error without counting a failure", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      ({ fail }) => {
        fail("Thread already running");
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("queued");
    expect(result.reason).toBe("thread_running");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("queued");
    expect(mission?.consecutiveFailures).toBe(0);
    expect(mission?.nextWakeAt.getTime()).toBeGreaterThan(Date.now() + 5_000);
    expect(mission?.nextWakeAt.getTime()).toBeLessThan(Date.now() + 20_000);
  });

  it("counts an agent error and pauses at the third consecutive failure", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const mission = await createMission(missionInput());
    await query("UPDATE missions SET consecutive_failures = 2 WHERE id = $1", [
      mission.id,
    ]);
    const claimed = await reclaim(mission.id);
    const runner = fakeRunner([
      ({ fail }) => {
        fail("upstream exploded");
      },
    ]);

    const result = await runMission(claimed, options(), deps(runner));
    expect(result.outcome).toBe("paused");
    const after = await getMission(mission.id);
    expect(after?.status).toBe("paused");
    expect(after?.pausedReason).toBe("failures");
    expect(after?.consecutiveFailures).toBe(3);
    expect(after?.needsAttention).toBe(true);
    expect((await getLatestMissionCycle(mission.id))?.status).toBe("failed");
  });

  it("times out and holds the lease when the run ignores the grace window", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      ({ emit }) => {
        emit(event(EventType.RUN_STARTED));
      },
    ]);

    const result = await runMission(
      claimed!,
      options({
        limits: { timeoutMs: 30, stopGraceMs: 30, commandPollMs: 10 },
      }),
      deps(runner),
    );

    expect(result.outcome).toBe("uncertain");
    expect(runner.stops).toHaveLength(1);
    const cycle = await getLatestMissionCycle(created.id);
    expect(cycle?.status).toBe("interrupted");
    expect(cycle?.uncertain).toBe(true);
    // The lease is deliberately not released under a possibly-writing run.
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("running");
    expect(mission?.leaseOwner).toBe(WORKER);
  });

  it("marks a timed-out run that stops within the grace window as timed_out", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner(
      [
        ({ emit }) => {
          emit(event(EventType.RUN_STARTED));
        },
      ],
      { finishOnStop: true },
    );

    const result = await runMission(
      claimed!,
      options({
        limits: { timeoutMs: 30, stopGraceMs: 500, commandPollMs: 10 },
      }),
      deps(runner),
    );

    expect(result.outcome).toBe("failed");
    const cycle = await getLatestMissionCycle(created.id);
    expect(cycle?.status).toBe("timed_out");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("queued");
    expect(mission?.consecutiveFailures).toBe(1);
  });

  it("applies a stop command before creating a cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    await enqueueMissionCommand(created.id, "stop");
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("cancelled");
    expect(runner.calls).toHaveLength(0);
    expect(await getLatestMissionCycle(created.id)).toBeNull();
    expect((await getMission(created.id))?.status).toBe("cancelled");
  });

  it("applies a pause command before creating a cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    await enqueueMissionCommand(created.id, "pause");
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("paused");
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("user");
  });

  it("stops an in-flight run when a stop command arrives", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner(
      [
        ({ emit }) => {
          emit(event(EventType.RUN_STARTED));
        },
      ],
      { finishOnStop: true },
    );

    const running = runMission(claimed!, options(), deps(runner));
    await runner.waitForRun();
    await enqueueMissionCommand(created.id, "stop");
    const result = await running;

    expect(result.outcome).toBe("cancelled");
    expect(runner.stops).toHaveLength(1);
    expect((await getMission(created.id))?.status).toBe("cancelled");
    expect((await getLatestMissionCycle(created.id))?.status).toBe(
      "interrupted",
    );
    const commands = await query<{ status: string }>(
      "SELECT status FROM mission_commands WHERE mission_id = $1",
      [created.id],
    );
    expect(commands.rows.map((row) => row.status)).toEqual(["applied"]);
  });

  it("discards a pre-interrupt report and delivers the steer on the next cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const reportStored = deferred();
    const runner = fakeRunner(
      [
        async ({ emit }) => {
          emit(event(EventType.RUN_STARTED));
          await storeReport(created.id, {
            status: "wait",
            summary: "Waiting before the interrupt.",
            wake_at: new Date(Date.now() + 30 * 60_000).toISOString(),
            plan: [],
            state: {},
          });
          reportStored.resolve();
        },
      ],
      { finishOnStop: true },
    );

    const running = runMission(claimed!, options(), deps(runner));
    await runner.waitForRun();
    await reportStored.promise;
    await addMissionMessage({
      missionId: created.id,
      role: "user",
      kind: "steer",
      content: "Finish now instead.",
      consumed: false,
    });
    await enqueueMissionCommand(created.id, "interrupt");
    const result = await running;

    expect(result.outcome).toBe("interrupted");
    expect(runner.stops).toHaveLength(1);
    const afterInterrupt = await getMission(created.id);
    expect(afterInterrupt?.status).toBe("queued");
    expect(afterInterrupt?.wakeReason).toBe("steer");
    expect(afterInterrupt?.nextWakeAt.getTime()).toBeLessThan(
      Date.now() + 5_000,
    );
    const interrupted = await getLatestMissionCycle(created.id);
    expect(interrupted?.status).toBe("interrupted");
    expect(interrupted?.report).toBeNull();

    // The discarded report must not be reconciled on the next claim: that
    // would put the mission back into a 30-minute wait and strand the steer.
    const claimedAgain = await reclaim(created.id);
    const nextRunner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "done",
          summary: "Steer completed.",
          result: "Finished from the steer.",
          plan: [{ step: "Finish", status: "done" }],
          state: {},
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);
    const next = await runMission(claimedAgain, options(), deps(nextRunner));
    expect(next.outcome).toBe("completed");
    expect(nextRunner.calls).toHaveLength(1);
    expect(JSON.stringify(nextRunner.calls[0])).toContain(
      "Finish now instead.",
    );
    const final = await getMission(created.id);
    expect(final?.status).toBe("completed");
    expect(final?.cyclesUsed).toBe(2);
    const processed = (await listMissionEvents(created.id)).filter(
      (e) => e.type === "report_processed",
    );
    expect(processed).toHaveLength(1);
    expect(processed[0].payload.reconciled).toBe(false);
    expect(processed[0].payload.cycleId).not.toBe(interrupted?.id);
  });

  it("lets a pause command finish the cycle and then pauses", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ minWakeMinutes: 1 });
    const gate = deferred();
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        emit(event(EventType.RUN_STARTED));
        await gate.promise;
        await storeReport(created.id, {
          status: "continue",
          summary: "Finished the current step before pausing.",
          next_step: "Continue after the user resumes.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const running = runMission(claimed!, options(), deps(runner));
    await runner.waitForRun();
    await enqueueMissionCommand(created.id, "pause");
    // Give the command poll a few ticks to record the pause before the
    // report lands (the pause applies at the cycle boundary).
    await new Promise((resolve) => setTimeout(resolve, 80));
    gate.resolve();
    const result = await running;

    expect(result.outcome).toBe("paused");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("user");
    expect((await getLatestMissionCycle(created.id))?.status).toBe("completed");
    expect(notifyMissionTransition).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "paused" }),
    );
    const commands = await query<{ status: string }>(
      "SELECT status FROM mission_commands WHERE mission_id = $1",
      [created.id],
    );
    expect(commands.rows.map((row) => row.status)).toEqual(["applied"]);
  });

  it("does not open an orphan blocker when a pause wins over a blocked report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ minWakeMinutes: 1 });
    const gate = deferred();
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        emit(event(EventType.RUN_STARTED));
        await gate.promise;
        await storeReport(created.id, {
          status: "blocked",
          summary: "Need the shop name before creating drafts.",
          blocker: {
            kind: "input",
            title: "Shop name",
            detail: "What is your Etsy shop called?",
            request: { questions: [] },
          },
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const running = runMission(claimed!, options(), deps(runner));
    await runner.waitForRun();
    await enqueueMissionCommand(created.id, "pause");
    await new Promise((resolve) => setTimeout(resolve, 80));
    gate.resolve();
    const result = await running;

    expect(result.outcome).toBe("paused");
    expect((await getMission(created.id))?.status).toBe("paused");
    expect(await getOpenMissionBlocker(created.id)).toBeNull();
  });

  it("keeps a pause command pending when the report transition loses the lease", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ minWakeMinutes: 1 });
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await enqueueMissionCommand(created.id, "pause");
        await storeReport(created.id, {
          status: "continue",
          summary: "Finished the step.",
          next_step: "Keep going.",
        });
        // The report transition checks a LIVE lease; expiring it after the
        // pre-check makes only that guarded write fail.
        await query(
          `UPDATE missions SET lease_expires_at = now() - interval '1 second'
           WHERE id = $1`,
          [created.id],
        );
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("lease_lost");

    // The pause must survive: the next owner applies it at the cycle start
    // instead of the lost worker silently consuming it.
    const pending = await listPendingMissionCommands(created.id);
    expect(pending.map((command) => command.type)).toEqual(["pause"]);
    expect(
      (await listMissionMessages(created.id, { limit: 100 })).filter(
        (message) => message.role === "assistant",
      ),
    ).toHaveLength(0);
  });

  it("stops the run and reports lease_lost when the heartbeat loses the lease", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner(
      [
        ({ emit }) => {
          emit(event(EventType.RUN_STARTED));
        },
      ],
      { finishOnStop: true },
    );

    const running = runMission(
      claimed!,
      options({
        heartbeatMs: 20,
        leaseTtlMs: 1_000,
        limits: { commandPollMs: 20 },
      }),
      deps(runner),
    );
    await runner.waitForRun();
    await releaseMissionLease(created.id, WORKER);
    const result = await running;

    expect(result.outcome).toBe("lease_lost");
    expect(runner.stops).toHaveLength(1);
    // Recovery, not this worker, settles the abandoned cycle.
    const cycle = await getLatestMissionCycle(created.id);
    expect(cycle?.status).toBe("running");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("running");
    expect(mission?.leaseOwner).toBeNull();
  });
});

/* ---------------------------------------------------------------------- */
/* Gate / revalidation / budget                                           */
/* ---------------------------------------------------------------------- */

describe("runMission — gates and revalidation", () => {
  it("pauses owner_unavailable when the launcher is not the solo user", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ userId: "someone-else" });
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("paused");
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("owner_unavailable");
    expect(await getLatestMissionCycle(created.id)).toBeNull();
  });

  it("fails terminally when the mission's agent was deleted", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, { loadAgentEntry: async () => null }),
    );
    expect(result.outcome).toBe("failed");
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("failed");
    expect(mission?.needsAttention).toBe(true);
    expect(await getLatestMissionCycle(created.id)).toBeNull();
    expect(
      (await listMissionEvents(created.id, { limit: 50 })).some(
        (event) => event.type === "mission_failed",
      ),
    ).toBe(true);
    expect(notifyMissionTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "failed",
        key: "failed:preflight",
      }),
    );
  });

  it("pauses agent_config when the agent is no longer a builder agent", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        loadAgentEntry: async () => ({ ...THREAD_AGENT, origin: "manual" }),
      }),
    );
    expect(result.outcome).toBe("paused");
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("agent_config");
  });

  it("pauses and releases the lease when preflight throws", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        checkGate: async () => {
          throw new Error("gate blew up");
        },
      }),
    );

    expect(result.outcome).toBe("paused");
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("error");
    expect(mission?.leaseOwner).toBeNull();
    const messages = await listMissionMessages(created.id, { limit: 100 });
    expect(messages.some((message) => message.content.includes("gate blew up"))).toBe(
      true,
    );
  });

  it("pauses without retrying when AgentOS no longer has the builder agent", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed();
    const runner = fakeRunner([({ emit, finish }) => {
      emit(event(EventType.RUN_ERROR, {
        code: "MISSION_AGENT_UNAVAILABLE",
        message: "This Mission's builder agent is unavailable.",
      }));
      finish();
    }]);

    expect((await runMission(claimed!, options(), deps(runner))).outcome).toBe("paused");
    expect(await getMission(mission.id)).toMatchObject({
      status: "paused", pausedReason: "agent_config", consecutiveFailures: 0, recoveryReview: null,
    });
    expect(await getLatestMissionCycle(mission.id)).toMatchObject({
      status: "failed", error: "This Mission's builder agent is unavailable.",
    });
    expect(runner.calls).toHaveLength(1);
  });

  it("opens a blocker for gate blockers without creating a cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        checkGate: async () => ({
          ...emptyBuilderRunResolution(),
          blockers: [
            {
              kind: "secret",
              code: "MODEL_KEY_MISSING",
              message: "Add your OpenAI key.",
              provider: "openai",
              fields: [{ key: "api_key", label: "API key" }],
            },
          ],
        }),
      }),
    );

    expect(result.outcome).toBe("blocked");
    expect(runner.calls).toHaveLength(0);
    expect(await getLatestMissionCycle(created.id)).toBeNull();
    expect((await getMission(created.id))?.cyclesUsed).toBe(0);
    const blockers = await listMissionBlockers(created.id);
    expect(blockers[0]).toMatchObject({
      kind: "secret",
      status: "open",
    });
    expect(blockers[0]?.payload).toMatchObject({
      provider: "openai",
      code: "MODEL_KEY_MISSING",
    });
  });

  it("opens no gate blocker when the lease is already gone", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        checkGate: async () => {
          await releaseMissionLease(created.id, WORKER);
          return {
            ...emptyBuilderRunResolution(),
            blockers: [
              {
                kind: "secret",
                code: "MODEL_KEY_MISSING",
                message: "Add your OpenAI key.",
              },
            ],
          };
        },
      }),
    );

    expect(result.outcome).toBe("lease_lost");
    expect(await listMissionBlockers(created.id)).toEqual([]);
    expect(
      (await listMissionMessages(created.id, { limit: 100 })).filter(
        (message) => message.kind === "blocker",
      ),
    ).toHaveLength(0);
    expect((await getMission(created.id))?.status).toBe("running");
  });

  it("pauses agent_config for a config blocker instead of opening a card", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        checkGate: async () => ({
          ...emptyBuilderRunResolution(),
          blockers: [
            {
              kind: "config",
              code: "AGENT_REQUIREMENTS_STALE",
              message: "Re-save the agent.",
            },
          ],
        }),
      }),
    );

    expect(result.outcome).toBe("paused");
    expect((await getMission(created.id))?.pausedReason).toBe("agent_config");
    expect(await listMissionBlockers(created.id)).toEqual([]);
    const messages = await listMissionMessages(created.id, { limit: 100 });
    expect(
      messages.some((message) => message.content.includes("Re-save the agent.")),
    ).toBe(true);
  });

  it("pauses a platform-key run whose quota is exhausted", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);
    let consumed = 0;

    const result = await runMission(
      claimed!,
      options(),
      deps(runner, {
        checkGate: async () => ({
          ...emptyBuilderRunResolution(),
          platformKeyRun: true,
        }),
        consumeQuota: async () => {
          consumed += 1;
          return NextResponse.json(
            { code: "PLATFORM_QUOTA_EXCEEDED" },
            { status: 402 },
          );
        },
      }),
    );

    expect(consumed).toBe(1);
    expect(result.outcome).toBe("paused");
    expect((await getMission(created.id))?.pausedReason).toBe("quota");
    expect(await getLatestMissionCycle(created.id)).toBeNull();
  });

  it("pauses budget without creating a cycle when the cap is reached", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed({ maxCycles: 1 });
    await query("UPDATE missions SET cycles_used = max_cycles WHERE id = $1", [
      created.id,
    ]);
    const runner = fakeRunner([
      () => {
        throw new Error("the runner must not start");
      },
    ]);

    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("paused");
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("paused");
    expect(mission?.pausedReason).toBe("budget");
    expect(mission?.cyclesUsed).toBe(1);
    expect(await getLatestMissionCycle(created.id)).toBeNull();
  });
});

/* ---------------------------------------------------------------------- */
/* Late reports                                                           */
/* ---------------------------------------------------------------------- */

describe("runMission — late report reconciliation", () => {
  it("processes a stored report on a terminal cycle without spending budget or rerunning", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created } = await seed();
    const { cycle } = await createMissionCycle({
      missionId: created.id,
      workerId: WORKER,
      runId: "run-before-crash",
    });
    await setCycleReportIfAbsent(cycle.id, {
      status: "done",
      summary: "Completed before the worker crashed.",
      result: "Drafts are ready.",
    });
    await finishMissionCycle(cycle.id, "completed");
    await transitionMission({
      id: created.id,
      expected: "running",
      to: "queued",
      patch: { wakeReason: "wake", nextWakeAt: new Date() },
    });

    const claimedAgain = await reclaim(created.id);
    const runner = fakeRunner([
      () => {
        throw new Error("the model must not run again");
      },
    ]);

    const result = await runMission(claimedAgain, options(), deps(runner));
    expect(result.outcome).toBe("reconciled");
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("completed");
    expect(mission?.cyclesUsed).toBe(1);
    expect((await getLatestMissionCycle(created.id))?.id).toBe(cycle.id);

    const processed = (await listMissionEvents(created.id)).find(
      (event) => event.type === "report_processed",
    );
    expect(processed?.payload.reconciled).toBe(true);
  });

  it("reconciles the most recent cycle that has a report, not only the latest", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();

    const { cycle: older } = await createMissionCycle({
      missionId: created.id,
      workerId: WORKER,
      runId: "run-older",
    });
    await setCycleReportIfAbsent(older.id, {
      status: "done",
      summary: "Completed before the crash.",
      result: "Drafts are ready.",
    });
    await finishMissionCycle(older.id, "completed");

    // A later cycle started and died without a report (the mission row was
    // never reconciled after the first crash).
    const { cycle: newer } = await createMissionCycle({
      missionId: created.id,
      workerId: WORKER,
      runId: "run-newer",
    });
    await finishMissionCycle(newer.id, "interrupted", {
      error: "Worker crashed",
      uncertain: false,
    });

    const runner = fakeRunner([
      () => {
        throw new Error("the model must not run again");
      },
    ]);
    const result = await runMission(claimed!, options(), deps(runner));

    expect(result.outcome).toBe("reconciled");
    expect(result.cycleId).toBe(older.id);
    expect(runner.calls).toHaveLength(0);
    const mission = await getMission(created.id);
    expect(mission?.status).toBe("completed");
    const processed = (await listMissionEvents(created.id)).find(
      (event) => event.type === "report_processed",
    );
    expect(processed?.payload.cycleId).toBe(older.id);
    expect(processed?.payload.reconciled).toBe(true);
  });

  it("does not reprocess a report that was already processed", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission: created, claimed } = await seed();
    const runner = fakeRunner([
      async ({ emit, finish }) => {
        await storeReport(created.id, {
          status: "done",
          summary: "Created five draft listings for review.",
          result: "Five drafts are ready.",
        });
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);
    await runMission(claimed!, options(), deps(runner));

    // A stale report wake-up with the same cycle terminal must not re-apply
    // the report or spend budget.
    await transitionMission({
      id: created.id,
      expected: "completed",
      to: "queued",
      patch: { wakeReason: "wake", nextWakeAt: new Date() },
    });
    const claimedAgain = await reclaim(created.id);
    const secondRunner = fakeRunner([
      ({ emit, finish }) => {
        emit(event(EventType.RUN_FINISHED));
        finish();
      },
    ]);
    const result = await runMission(
      claimedAgain,
      options(),
      deps(secondRunner),
    );

    // The claim is a fresh cycle: the old terminal report was processed, so
    // the mission runs again rather than re-applying it.
    expect(result.outcome).toBe("failed");
    expect(secondRunner.calls).toHaveLength(2);
    expect((await getMission(created.id))?.cyclesUsed).toBe(2);
  });
});

describe("calendar missions", () => {
  const schedule = { frequency: "weekly", weekday: 1, time: "09:00", tz: "UTC" } as const;

  it.for(["done", "wait", "continue"] as const)("keeps the calendar after %s", async (status, ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed({ schedule });
    const runner = fakeRunner([async ({ input, finish }) => {
      expect(input.messages[0].content).toContain("Every Monday at 09:00 (UTC)");
      await storeReport(mission.id, {
        status, summary: "Reviewed this week's orders.",
        wake_at: "2099-01-01T12:00:00Z", result: "Four orders.",
        handoff: "4 orders this week", decision: "Keep stock unchanged",
        title: "Finished forever",
      });
      finish();
    }]);
    const result = await runMission(claimed!, options(), deps(runner));
    expect(result.outcome).toBe("waiting");
    const updated = await getMission(mission.id);
    expect(updated?.nextWakeAt).toEqual(mission.nextCheckInAt);
    expect(updated?.workWakeAt?.toISOString()).toBe("2099-01-01T12:00:00.000Z");
    expect(updated?.lastCheckInAt).toBeNull();
    expect(updated?.title).toBe(mission.title);
    expect(updated?.dossier.notes).toBe("4 orders this week");
    expect(updated?.dossier.decisions[0].text).toBe("Keep stock unchanged");
    expect(updated?.needsAttention).toBe(false);
    expect(notifyMissionTransition).not.toHaveBeenCalled();
  });

  it("honors a top-up committed while the last budgeted run was in flight", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed({ schedule, maxCycles: 1 });
    const runner = fakeRunner([async ({ finish }) => {
      await topUpMissionBudget(mission.id, 10);
      await storeReport(mission.id, { status: "done", summary: "Reviewed this week's orders." });
      finish();
    }]);
    expect((await runMission(claimed!, options(), deps(runner))).outcome).toBe("waiting");
    expect((await getMission(mission.id))?.maxCycles).toBe(10);
  });

  it("pauses a recurring mission at budget even after a done report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed({ schedule, maxCycles: 1 });
    const runner = fakeRunner([async ({ finish }) => {
      await storeReport(mission.id, { status: "done", summary: "Reviewed this week's orders." });
      finish();
    }]);
    expect((await runMission(claimed!, options(), deps(runner))).outcome).toBe("paused");
    expect((await getMission(mission.id))?.pausedReason).toBe("budget");
  });

  it("delivers a mid-run steer immediately after done, then resumes the calendar", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed({ schedule });
    const { steerMission } = await import("./actions");
    const first = fakeRunner([async ({ finish }) => {
      await steerMission(mission, mission.id, { message: "Check refunds too" });
      await storeReport(mission.id, {
        status: "done", summary: "Reviewed this week's orders.", handoff: "4 orders this week",
      });
      finish();
    }]);
    expect((await runMission(claimed!, options(), deps(first))).outcome).toBe("queued");
    const second = fakeRunner([async ({ input, finish }) => {
      expect(input.messages[0].content).toContain("Check refunds too");
      expect(input.messages[0].content).toContain("4 orders this week");
      await storeReport(mission.id, { status: "done", summary: "There were no refunds this week." });
      finish();
    }]);
    expect((await runMission(await reclaim(mission.id), options(), deps(second))).outcome).toBe("waiting");
    expect((await getMission(mission.id))?.cyclesUsed).toBe(2);
  });
});

it("runs independent work, sends a due owner check-in once, and keeps the next work wake", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const { mission, claimed } = await seed({
    schedule: { frequency: "weekly", time: "09:00", weekday: 1, tz: "UTC" },
    emailNotifications: true,
  });
  const workAt = new Date(Date.now() + 3600_000);
  const checkAt = new Date(Date.now() + 86400_000);
  await query("UPDATE missions SET next_check_in_at = $2 WHERE id = $1", [mission.id, checkAt]);
  const work = fakeRunner([async ({ input, finish }) => {
    expect(input.messages[0].content).toContain("WORK SESSION");
    await storeReport(mission.id, {
      status: "wait", summary: "Prepared three drafts.", wake_at: workAt.toISOString(),
      next_step: "Verify the images.",
    });
    finish();
  }]);
  expect((await runMission(claimed!, options(), deps(work))).outcome).toBe("waiting");
  expect(await getMission(mission.id)).toMatchObject({
    nextWakeAt: workAt, workWakeAt: workAt, nextCheckInAt: checkAt, needsAttention: false,
  });
  expect((await listMissionMessages(mission.id)).map((m) => m.kind)).toEqual(["user_goal"]);
  expect((await listMissionEvents(mission.id)).find((e) => e.type === "report_processed")?.payload)
    .toMatchObject({ summary: "Prepared three drafts.", checkIn: false });
  expect(notifyMissionTransition).not.toHaveBeenCalled();

  // Move only the calendar forward to simulate a due check-in between runs.
  await query(`UPDATE missions SET next_check_in_at = now(), next_wake_at = now()
    WHERE id = $1`, [mission.id]);
  const check = fakeRunner([async ({ input, finish }) => {
    expect(input.messages[0].content).toContain("CHECK-IN DUE");
    expect(input.messages[0].content).toContain("RECENT WORK SINCE LAST CHECK-IN");
    expect(input.messages[0].content).toContain("Prepared three drafts.");
    expect(input.messages[0].content).toContain(workAt.toISOString());
    await storeReport(mission.id, {
      status: "done", summary: "Reviewed the previous work.", result: "Three drafts await images.",
    });
    finish();
  }]);
  expect((await runMission(await reclaim(mission.id), options(), deps(check))).outcome).toBe("waiting");
  const updated = await getMission(mission.id);
  expect(updated?.nextCheckInAt?.getTime()).toBeGreaterThan(Date.now());
  expect(updated?.nextWakeAt.getTime()).toBeLessThanOrEqual(workAt.getTime());
  expect(updated?.workWakeAt).toEqual(workAt);
  expect(updated?.lastCheckInAt).toBeInstanceOf(Date);
  expect(updated?.needsAttention).toBe(true);
  expect((await listMissionMessages(mission.id)).at(-1)).toMatchObject({
    kind: "check_in", content: "Three drafts await images.",
  });
  expect(notifyMissionTransition).toHaveBeenCalledTimes(1);
  expect(notifyMissionTransition).toHaveBeenCalledWith(expect.objectContaining({ kind: "check_in" }));
});

it("claims a webhook event before the check-in and acknowledges it once", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const mission = await createMission(missionInput({
    schedule: { frequency: "weekly", time: "09:00", weekday: 1, tz: "UTC" },
    startOnSchedule: true,
  }));
  const checkAt = mission.nextCheckInAt;
  expect(checkAt?.getTime()).toBeGreaterThan(Date.now());
  const { trigger } = await createMissionTrigger(mission.id, mission, "webhook", "Orders");
  const incoming = (await findIncomingTrigger(trigger.id))!;
  await expect(enqueueTriggerEvent(incoming, "order-2", "order.created", {
    orderId: "2", api_key: "private-token", note: "sender-provided text",
  })).resolves.toEqual({ accepted: true, duplicate: false });
  await expect(enqueueTriggerEvent(incoming, "order-2", "order.created", {}))
    .resolves.toEqual({ accepted: false, duplicate: true });
  expect(await getMission(mission.id)).toMatchObject({
    status: "queued", wakeReason: "event", nextCheckInAt: checkAt,
  });

  const runner = fakeRunner([async ({ input, finish }) => {
    const prompt = input.messages[0].content;
    expect(prompt).toContain("WORK SESSION");
    expect(prompt).toContain("INCOMING EVENTS");
    expect(prompt).toContain('"orderId":"2"');
    expect(prompt).toContain('"deliveryId":"order-2"');
    expect(prompt).not.toContain("private-token");
    expect(prompt).not.toContain("CHECK-IN DUE");
    await storeReport(mission.id, { status: "done", summary: "Handled the new order." });
    finish();
  }]);
  expect((await runMission(await reclaim(mission.id), options(), deps(runner))).outcome).toBe("waiting");
  expect(await getMission(mission.id)).toMatchObject({ nextWakeAt: checkAt, nextCheckInAt: checkAt, lastCheckInAt: null });
  const deliveries = await query("SELECT data, processed_at FROM mission_trigger_deliveries WHERE trigger_id = $1", [trigger.id]);
  expect(deliveries.rows).toEqual([{ data: {}, processed_at: expect.any(Date) }]);
  await expect(enqueueTriggerEvent(incoming, "order-2", "order.created", {}))
    .resolves.toEqual({ accepted: false, duplicate: true });
  expect((await listMissionEvents(mission.id)).filter((entry) => entry.type === "trigger_received")).toHaveLength(1);
  expect(notifyMissionTransition).not.toHaveBeenCalled();
});

it("dispatches an event received during a run after the minimum wake interval", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const { mission, claimed } = await seed({
    schedule: { frequency: "weekly", time: "09:00", weekday: 1, tz: "UTC" },
    minWakeMinutes: 5,
  });
  const { trigger } = await createMissionTrigger(mission.id, mission, "webhook", "Orders");
  const incoming = (await findIncomingTrigger(trigger.id))!;
  const runner = fakeRunner([async ({ input, finish }) => {
    expect(input.messages[0].content).not.toContain("INCOMING EVENTS");
    await enqueueTriggerEvent(incoming, "order-3", "order.created", {});
    expect(await getMission(mission.id)).toMatchObject({ status: "running" });
    await storeReport(mission.id, { status: "done", summary: "Finished the previous work." });
    finish();
  }]);
  expect((await runMission(claimed!, options(), deps(runner))).outcome).toBe("waiting");
  const updated = (await getMission(mission.id))!;
  expect(updated.wakeReason).toBe("event");
  expect(updated.nextWakeAt.getTime()).toBe(updated.lastCycleStart!.getTime() + 5 * 60_000);
  expect(updated.nextCheckInAt).toEqual(mission.nextCheckInAt);
});

it("defers an event to the end of quiet hours while preserving the scheduled check-in", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const mission = await createMission(missionInput({
    quietHours: { start: "22:00", end: "06:00", tz: "UTC" },
    schedule: { frequency: "weekly", time: "09:00", weekday: 1, tz: "UTC" },
    startOnSchedule: true,
  }));
  const { trigger } = await createMissionTrigger(mission.id, mission, "webhook", "Orders");
  const incoming = (await findIncomingTrigger(trigger.id))!;
  const quietDelivery = new Date(mission.nextCheckInAt!);
  quietDelivery.setUTCHours(-1, 0, 0, 0);
  const quietEnd = new Date(mission.nextCheckInAt!);
  quietEnd.setUTCHours(6, 0, 0, 0);
  await enqueueTriggerEvent(incoming, "overnight-order", "order.created", {}, quietDelivery);
  expect(await getMission(mission.id)).toMatchObject({
    status: "waiting", wakeReason: "event", nextWakeAt: quietEnd,
    nextCheckInAt: mission.nextCheckInAt,
  });
});

it("holds events through a user pause and redelivers them after a worker failure", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const mission = await createMission(missionInput());
  await transitionMission({ id: mission.id, expected: "queued", to: "paused", patch: { pausedReason: "user" } });
  const { trigger } = await createMissionTrigger(mission.id, mission, "webhook", "Orders");
  const incoming = (await findIncomingTrigger(trigger.id))!;
  await enqueueTriggerEvent(incoming, "durable-order", "order.created", {});
  expect(await getMission(mission.id)).toMatchObject({ status: "paused", pausedReason: "user" });
  await transitionMission({ id: mission.id, expected: "paused", to: "queued" });
  const first = fakeRunner([({ input, fail }) => {
    expect(input.messages[0].content).toContain('"deliveryId":"durable-order"');
    fail("Temporary transport issue");
  }]);
  await runMission(await reclaim(mission.id), options(), deps(first));
  const deliveries = await query(
    "SELECT cycle_id, processed_at FROM mission_trigger_deliveries WHERE trigger_id = $1",
    [trigger.id],
  );
  expect(deliveries.rows).toEqual([{ cycle_id: null, processed_at: null }]);
  await query("UPDATE missions SET next_wake_at = now() WHERE id = $1", [mission.id]);
  const retry = fakeRunner([async ({ input, finish }) => {
    expect(input.messages[0].content).toContain('"deliveryId":"durable-order"');
    await storeReport(mission.id, { status: "done", summary: "Handled the order.", result: "Order recorded in the fulfillment backlog." });
    finish();
  }]);
  const result = await runMission(await reclaim(mission.id), options(), deps(retry));
  const retriedCycle = await getLatestMissionCycle(mission.id);
  expect(result.outcome, retriedCycle?.error ?? undefined).toBe("completed");
  await expect(enqueueTriggerEvent(incoming, "late-order", "order.created", {}))
    .rejects.toHaveProperty("status", 410);
});

it("persists agent-created tasks and revises priorities across independent claims", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const { mission, claimed } = await seed();
  const plan: NonNullable<MissionReport["plan"]> = [
    { id: 1, step: "Review orders", priority: "low", status: "todo" },
    { id: 2, step: "Check stock", priority: "high", status: "todo" },
    { id: 3, step: "Prepare sale", priority: "high", status: "todo", depends_on: [2] },
  ];
  const create = fakeRunner([async ({ finish }) => {
    await storeReport(mission.id, { status: "continue", summary: "Planned shop review.", plan, state: {} });
    finish();
  }]);
  await runMission(claimed!, options(), deps(create));
  expect((await getMission(mission.id))?.plan).toEqual(plan);
  const revised: typeof plan = [
    { ...plan[0], priority: "high" },
    { ...plan[1], status: "done" },
    { ...plan[2], priority: "low" },
    { id: 4, step: "Check returns", priority: "medium", status: "todo" },
  ];
  const adjust = fakeRunner([async ({ input, finish }) => {
    expect(input.messages[0].content).toContain("Ready in suggested order: #2, #1");
    await storeReport(mission.id, {
      status: "continue", summary: "Checked stock.", plan: revised, state: {},
      decision: "Low stock. Review orders before preparing a sale.",
    });
    finish();
  }]);
  await query("UPDATE missions SET next_wake_at = now() WHERE id = $1", [mission.id]);
  await runMission(await reclaim(mission.id), options(), deps(adjust));
  expect((await getMission(mission.id))?.plan).toEqual(revised);
  expect((await listMissionEvents(mission.id)).some((e) =>
    e.type === "report_processed" && String(e.payload.taskChanges).includes("#1 low → high"),
  )).toBe(true);
  const check = fakeRunner([async ({ input, finish }) => {
    expect(input.messages[0].content).toContain("Ready in suggested order: #1, #4, #3");
    expect(input.messages[0].content).toContain("Review orders before preparing a sale.");
    await storeReport(mission.id, {
      status: "done", summary: "Reviewed orders, checked returns and prepared the sale.",
      plan: revised.map((task) => ({ ...task, status: "done" })), state: {},
    });
    finish();
  }]);
  await query("UPDATE missions SET next_wake_at = now() WHERE id = $1", [mission.id]);
  expect((await runMission(await reclaim(mission.id), options(), deps(check))).outcome).toBe("completed");
});

describe("independent work during owner requests", () => {
  const plan: NonNullable<MissionReport["plan"]> = [
    { id: 1, step: "Publish", status: "blocked", priority: "high", note: "Needs approval" },
    { id: 2, step: "Promote listing", status: "todo", priority: "high", depends_on: [1] },
    { id: 3, step: "Research", status: "todo", priority: "medium" },
  ];
  const finished = plan.map((task) => task.id === 3 ? { ...task, status: "done" as const } : task);
  const request: MissionReport = {
    status: "blocked", summary: "Need a title.", state: {}, plan,
    blocker: {
      kind: "input", task_id: 1, title: "Which title?", detail: "Choose a title.",
      request: { questions: [{ key: "title", label: "Title", type: "text" }] },
    },
  };

  async function wake(id: string) {
    await query("UPDATE missions SET next_wake_at = now() WHERE id = $1", [id]);
    return reclaim(id);
  }

  it.for([true, false])("delivers an answer once (during work = %s) and parks without idle polling", async (during, ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { resolveBlocker } = await import("./actions");
    const { mission, claimed } = await seed();
    const ask = fakeRunner([async ({ finish }) => {
      await storeReport(mission.id, request);
      finish();
    }]);
    expect((await runMission(claimed!, options(), deps(ask))).outcome).toBe("waiting");
    const card = await getOpenMissionBlocker(mission.id);
    expect(card?.payload.taskId).toBe(1);
    expect((await getMission(mission.id))?.needsAttention).toBe(true);
    const answer = () => resolveBlocker(mission, mission.id, card!.id, { values: { title: "Summer" } });
    const work = fakeRunner([async ({ input, finish }) => {
      expect(input.messages[0].content).toContain("PENDING OWNER REQUEST for task #1");
      expect(input.messages[0].content).toContain("Ready in suggested order: #3");
      expect(input.messages[0].content).toContain("Which title?");
      expect((await getLatestMissionCycle(mission.id))?.pendingTaskId).toBe(1);
      if (during) expect(await answer()).toMatchObject({ status: "running", leaseOwner: WORKER });
      await storeReport(mission.id, {
        status: "continue", summary: "Research complete.", state: {}, plan: finished,
      });
      finish();
    }]);
    const outcome = await runMission(await wake(mission.id), options(), deps(work));
    expect(outcome.outcome).toBe(during ? "queued" : "blocked");
    if (!during) {
      expect((await getOpenMissionBlocker(mission.id))?.id).toBe(card?.id);
      expect((await answer()).status).toBe("queued");
    }
    expect(notifyMissionTransition).toHaveBeenCalledTimes(1);
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
    const follow = fakeRunner([async ({ input, finish }) => {
      expect(input.messages[0].content).toContain("Task #1: Answers to your questions:");
      expect(input.messages[0].content).toContain("Title: Summer");
      expect(input.messages[0].content).not.toContain("PENDING OWNER REQUEST");
      await storeReport(mission.id, {
        status: "done", summary: "All three tasks complete.", state: {},
        plan: finished.map((task) => ({ ...task, status: "done" })),
      });
      finish();
    }]);
    expect((await runMission(await reclaim(mission.id), options(), deps(follow))).outcome).toBe("completed");
    expect((await listMissionMessages(mission.id)).filter((m) => m.content.includes("Title: Summer"))).toHaveLength(1);
  });

  it("honors pause at a guarded call and waits if resumed before a decision", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { resumeMission, resolveApproval } = await import("./actions");
    const { mission, claimed } = await seed();
    const runner = fakeRunner([async ({ emit, finish }) => {
      emit(event(EventType.TOOL_CALL_START, { toolCallId: "parked", toolCallName: "publish_listing" }));
      emit(event(EventType.TOOL_CALL_END, { toolCallId: "parked" }));
      await enqueueMissionCommand(mission.id, "pause");
      emit(event(EventType.RUN_FINISHED));
      finish();
    }]);
    const opts = options({ limits: { riskTools: ["publish_listing"] } });
    expect((await runMission(claimed!, opts, deps(runner))).outcome).toBe("paused");
    const card = await getOpenMissionBlocker(mission.id);
    const parked = await getLatestMissionCycle(mission.id);
    expect(card?.cycleId).toBe(parked?.id);
    expect(parked?.status).toBe("waiting_approval");
    expect(await setCycleReportIfAbsent(parked!.id, { status: "continue", summary: "Late" })).toBe(false);
    await resumeMission(mission, mission.id);
    expect((await runMission(await reclaim(mission.id), opts, deps(runner))).outcome).toBe("blocked");
    expect(runner.calls).toHaveLength(1);
    expect((await getOpenMissionBlocker(mission.id))?.id).toBe(card?.id);
    expect((await resolveApproval(mission, mission.id, card!.id, { accepted: false })).status).toBe("queued");
  });

  it("keeps a task approval open through a user pause and saves denial without waking", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { resolveApproval, pauseMission, resumeMission } = await import("./actions");
    const { mission, claimed } = await seed();
    const runner = fakeRunner([async ({ finish }) => {
      await storeReport(mission.id, {
        ...request,
        blocker: { task_id: 1, kind: "approval", title: "Publish?", detail: "Review", request: { action: "Publish" } },
      });
      finish();
    }]);
    expect((await runMission(claimed!, options(), deps(runner))).outcome).toBe("waiting");
    const card = await getOpenMissionBlocker(mission.id);
    expect((await pauseMission(mission, mission.id)).status).toBe("paused");
    expect((await getOpenMissionBlocker(mission.id))?.id).toEqual(card?.id);
    expect((await resolveApproval(mission, mission.id, card!.id, { accepted: false })).status).toBe("paused");
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
    expect((await listMissionMessages(mission.id)).at(-1)?.content).toContain("Task #1: Denied");
    expect((await resumeMission(mission, mission.id)).status).toBe("queued");
  });

  it("keeps the upcoming check-in and stops once only dependent tasks remain", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed({
      schedule: { frequency: "daily", time: "09:00", tz: "UTC" },
    });
    const check = new Date(Date.now() + 3600_000);
    await query("UPDATE missions SET next_check_in_at = $2 WHERE id = $1", [mission.id, check]);
    const work = new Date(Date.now() + 7200_000);
    const runner = fakeRunner([async ({ finish }) => {
      await storeReport(mission.id, { ...request, wake_at: work.toISOString() });
      finish();
    }]);
    await runMission(claimed!, options(), deps(runner));
    expect(await getMission(mission.id)).toMatchObject({
      status: "waiting", nextWakeAt: check, workWakeAt: work,
    });
    const other = fakeRunner([async ({ finish }) => {
      await storeReport(mission.id, { status: "done", summary: "All independent work finished.", plan: finished });
      finish();
    }]);
    expect((await runMission(await wake(mission.id), options(), deps(other))).outcome).toBe("blocked");
    expect(await getOpenMissionBlocker(mission.id)).toMatchObject({ payload: { taskId: 1 } });
  });

  it.for([true, false])("preserves the exact paused call across work, accepted = %s", async (accepted, ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { resolveApproval } = await import("./actions");
    const { getWaitingApprovalCycle } = await import("./store");
    const { mission, claimed } = await seed();
    const active = plan.map((task) => task.id === 1 ? { ...task, status: "doing" as const } : task);
    await query("UPDATE missions SET plan = $2 WHERE id = $1", [mission.id, JSON.stringify(active)]);
    const pause = fakeRunner([({ emit, finish }) => {
      emit(event(EventType.TOOL_CALL_START, { toolCallId: "original", toolCallName: "publish_listing" }));
      emit(event(EventType.TOOL_CALL_END, { toolCallId: "original" }));
      emit(event(EventType.RUN_FINISHED));
      finish();
    }]);
    const opts = options({ limits: { riskTools: ["publish_listing"] } });
    const paused = await runMission(claimed!, opts, deps(pause));
    expect(paused.outcome).toBe("waiting_approval");
    expect((await getMission(mission.id))?.status).toBe("waiting");
    const card = await getOpenMissionBlocker(mission.id);
    expect(card?.payload).toMatchObject({ taskId: 1, toolCallId: "original" });
    const work = fakeRunner([async ({ input, finish }) => {
      expect(input.messages[0].role).toBe("user");
      const context = getRunContextItems().find((item) => item.description === "mission_context");
      expect(JSON.parse(context!.value).independent_work).toBe(true);
      expect((await getWaitingApprovalCycle(mission.id))?.id).toBe(paused.cycleId);
      if (accepted) {
        expect((await resolveApproval(mission, mission.id, card!.id, { accepted })).status).toBe("running");
      }
      await storeReport(mission.id, {
        status: "continue", summary: "Independent work complete.", state: { researched: true }, plan: finished,
      });
      finish();
    }]);
    const independent = await runMission(await wake(mission.id), opts, deps(work));
    expect(independent.outcome).toBe(accepted ? "queued" : "blocked");
    if (!accepted) await resolveApproval(mission, mission.id, card!.id, { accepted, note: "Change title" });
    const resume = fakeRunner([async ({ input, finish }) => {
      expect(input.messages[0]).toMatchObject({ role: "tool", toolCallId: "original" });
      expect(JSON.parse(String(input.messages[0].content))).toEqual(accepted
        ? { accepted: true } : { accepted: false, note: "Change title" });
      expect((await getLatestMissionCycle(mission.id))?.resumedFrom).toBe(paused.cycleId);
      await storeReport(mission.id, { status: "continue", summary: "Processed decision.", plan: finished, state: {} });
      finish();
    }]);
    const resumed = await runMission(await reclaim(mission.id), opts, deps(resume));
    expect(resumed.outcome).toBe("queued");
    expect(resumed.cycleId).not.toBe(paused.cycleId);
    expect(await getWaitingApprovalCycle(mission.id)).toBeNull();
    expect(await getMission(mission.id)).toMatchObject({ cyclesUsed: 3, dossier: { state: { researched: true } } });
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
  });
});

it("archives settled history and retrieves old lessons after the working dossier has moved on", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const { mission, claimed } = await seed({ goal: "Manage the shop year round." });
  const record = fakeRunner([async ({ finish }) => {
    await storeReport(mission.id, {
      status: "continue",
      summary: "Holiday orders had 12 late deliveries during the snowstorm.",
      decision: "Set a December 10 cutoff for holiday shipping.",
      memories: [{ kind: "lesson", text: "Verify carrier pickup windows before promising December shipping." }],
    });
    finish();
  }]);
  await runMission(claimed!, options(), deps(record));
  // Simulate the age of the memory and replacement of short-term context.
  await query("UPDATE mission_memory SET recorded_at = $2 WHERE mission_id = $1", [
    mission.id, new Date("2025-12-12T13:00:00Z"),
  ]);
  await query("UPDATE missions SET dossier = '{}'::jsonb, next_wake_at = now() WHERE id = $1", [mission.id]);
  await addMissionMessage({
    missionId: mission.id, role: "user", kind: "steer",
    content: "Review December shipping and the late deliveries.",
  });
  expect(await searchMissionMemory(mission.id, "shipping", "lesson")).toMatchObject([
    { kind: "lesson", recordedAt: "2025-12-12T13:00:00.000Z" },
  ]);
  expect(await searchMissionMemory(mission.id, "unrelated")).toEqual([]);
  const other = await createMission(missionInput());
  expect(await searchMissionMemory(other.id, "shipping")).toEqual([]);
  const work = fakeRunner([async ({ input, finish }) => {
    const prompt = String(input.messages[0].content);
    expect(prompt).toContain("RELEVANT MISSION HISTORY");
    expect(prompt).toContain("December 10 cutoff");
    expect(prompt).toContain("12 late deliveries");
    expect(prompt).toContain("Verify carrier pickup windows");
    expect(prompt).toContain("2025-12-12T13:00:00.000Z");
    await storeReport(mission.id, { status: "done", summary: "Reviewed holiday shipping options." });
    finish();
  }]);
  expect((await runMission(await reclaim(mission.id), options(), deps(work))).outcome).toBe("completed");
  await query("DELETE FROM missions WHERE id = $1", [mission.id]);
  expect(await searchMissionMemory(mission.id, "shipping")).toEqual([]);
});

it("delivers decisions for a guarded batch and rechecks permissions after approval", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const { resolveApproval, updateMission } = await import("./actions");
  const { mission, claimed } = await seed({
    toolPolicy: { default: "approval", rules: [{ tool: "get_shop", decision: "allow" }] },
  });
  const parked = fakeRunner([async ({ emit, finish }) => {
    const context = getRunContextItems().find((item) => item.description === "mission_context");
    expect(JSON.parse(context!.value).tool_policy).toEqual(mission.toolPolicy);
    emit(event(EventType.CUSTOM, { name: "mission.tool_inventory", value: ["get_shop", "mcp_publish"] }));
    emit(event(EventType.CUSTOM, { name: "mission.approval_required", value: { calls: [
      { toolCallId: "call-a", action: "mcp_publish", args: { listing: 1 } },
      { toolCallId: "call-b", action: "update_listing", args: { listing: 2 } },
    ] } }));
    emit(event(EventType.RUN_FINISHED));
    finish();
  }]);
  expect((await runMission(claimed!, options(), deps(parked))).outcome).toBe("waiting_approval");
  const blocker = await getOpenMissionBlocker(mission.id);
  expect(blocker?.payload).toMatchObject({
    action: "2 tool calls",
    toolCalls: [{ toolCallId: "call-a", action: "mcp_publish" }, { toolCallId: "call-b", action: "update_listing" }],
  });
  await resolveApproval(mission, mission.id, blocker!.id, { accepted: true });
  const changed = await updateMission(mission, mission.id, {
    toolPolicy: { default: "approval", rules: [{ tool: "mcp_publish", decision: "deny" }] },
  });
  expect(changed.toolPolicy?.rules[0].decision).toBe("deny");
  const resume = fakeRunner([async ({ input, finish }) => {
    expect(input.messages).toMatchObject([
      { role: "tool", toolCallId: "call-a" }, { role: "tool", toolCallId: "call-b" },
    ]);
    for (const message of input.messages) {
      expect(JSON.parse(String(message.content))).toMatchObject({ accepted: false });
    }
    await storeReport(mission.id, { status: "done", summary: "Skipped the denied tool batch." });
    finish();
  }]);
  expect((await runMission(await reclaim(mission.id), options(), deps(resume))).outcome).toBe("completed");
});

it("keeps an oversized approval batch deniable without losing its call IDs", async (ctx) => {
  ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
  const { resolveApproval } = await import("./actions");
  const { mission, claimed } = await seed({
    toolPolicy: { default: "approval", rules: [] },
  });
  const runner = fakeRunner([({ emit, finish }) => {
    emit(event(EventType.CUSTOM, { name: "mission.approval_required", value: { calls: [
      { toolCallId: "large-args", action: "mcp_update", args: { body: "x".repeat(20_000) } },
    ] } }));
    emit(event(EventType.RUN_FINISHED));
    finish();
  }]);
  expect((await runMission(claimed!, options(), deps(runner))).outcome).toBe("waiting_approval");
  const blocker = await getOpenMissionBlocker(mission.id);
  expect(blocker?.payload).toMatchObject({
    toolCallId: "large-args", argumentsOmitted: true,
    toolCalls: [{ toolCallId: "large-args", action: "mcp_update" }],
  });
  await expect(resolveApproval(mission, mission.id, blocker!.id, { accepted: true }))
    .rejects.toMatchObject({ code: "MISSION_TOOL_DENIED" });
  expect((await resolveApproval(mission, mission.id, blocker!.id, { accepted: false })).status).toBe("queued");
});

describe("mission spending limits", () => {
  it("serializes parallel paid calls and preserves an idempotent reservation", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { reserveMissionSpending } = await import("./spending");
    const { mission } = await seed({
      spendingPolicy: { limit: 100, modelRequest: 60, tools: [{ name: "mcp_paid", amount: 60 }] },
    });
    const { cycle } = await createMissionCycle({ missionId: mission.id, workerId: WORKER, runId: "paid-run" });
    const claims = { missionId: mission.id, userId: mission.userId, orgId: mission.orgId, cycleId: cycle.id };
    const model = { operationId: randomUUID(), runId: "paid-run", kind: "model" as const, name: "model" };
    const tool = { operationId: randomUUID(), runId: "paid-run", kind: "tool" as const, name: "mcp_paid" };
    expect(await reserveMissionSpending(claims, { ...tool, name: "unpriced" })).toEqual({ status: "unpriced" });
    expect(await reserveMissionSpending(claims, { ...tool, runId: "older" })).toEqual({ status: "inactive" });
    expect(await reserveMissionSpending({ ...claims, orgId: "other" }, tool)).toEqual({ status: "mismatch" });

    const operations = [model, tool];
    const results = await Promise.all(operations.map((operation) => reserveMissionSpending(claims, operation)));
    expect(results.map((result) => result.status).sort()).toEqual(["authorized", "limit"]);
    const authorized = operations[results.findIndex((result) => result.status === "authorized")];
    expect(await reserveMissionSpending(claims, authorized)).toEqual({ status: "authorized", amount: 60 });
    expect(await getMission(mission.id)).toMatchObject({ spendingUsed: 60, spendingRequest: { amount: 60 } });
    const ledger = await query("SELECT id FROM mission_spending WHERE mission_id = $1", [mission.id]);
    expect(ledger.rows).toEqual([{ id: authorized.operationId }]);
  });

  it("pauses without another model request, preserves charges, and resumes after an owner top-up", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { reserveMissionSpending } = await import("./spending");
    const { updateMission, resumeMission } = await import("./actions");
    const { mission, claimed } = await seed({
      spendingPolicy: { limit: 100, modelRequest: 60, tools: [{ name: "mcp_paid", amount: 50 }] },
    });
    const runner = fakeRunner([async ({ input, emit, finish }) => {
      const active = await getLatestMissionCycle(mission.id);
      const reserve = (kind: "model" | "tool", name: string) =>
        reserveMissionSpending(
          { missionId: mission.id, userId: mission.userId, orgId: mission.orgId, cycleId: active!.id },
          { operationId: randomUUID(), runId: input.runId, kind, name },
        );
      expect(await reserve("model", "test")).toEqual({ status: "authorized", amount: 60 });
      expect(await reserve("tool", "mcp_paid")).toEqual({ status: "limit" });
      emit(event(EventType.RUN_ERROR, { message: "Mock model stopped at spending authorization" }));
      finish();
    }]);
    expect((await runMission(claimed!, options(), deps(runner))).outcome).toBe("paused");
    expect(runner.calls).toHaveLength(1);
    expect(await getMission(mission.id)).toMatchObject({
      pausedReason: "spending", spendingUsed: 60,
      spendingRequest: { kind: "tool", name: "mcp_paid", amount: 50 },
    });
    await expect(resumeMission(mission, mission.id)).rejects.toMatchObject({ code: "MISSION_SPENDING_LIMIT" });
    await expect(updateMission(mission, mission.id, { spendingPolicy: { ...mission.spendingPolicy!, limit: 59 } }))
      .rejects.toMatchObject({ code: "MISSION_SPENDING_LIMIT" });
    expect((await updateMission(mission, mission.id, { spendingPolicy: { ...mission.spendingPolicy!, limit: 109 } })).status)
      .toBe("paused");
    expect(await updateMission(mission, mission.id, { spendingPolicy: { ...mission.spendingPolicy!, limit: 170 } }))
      .toMatchObject({ status: "queued", spendingUsed: 60, spendingRequest: null });
    const next = fakeRunner([async ({ input, finish }) => {
      const active = await getLatestMissionCycle(mission.id);
      const scope = { missionId: mission.id, userId: mission.userId, orgId: mission.orgId, cycleId: active!.id };
      expect(await reserveMissionSpending(scope, {
        operationId: randomUUID(), runId: input.runId, kind: "model", name: "test",
      })).toEqual({ status: "authorized", amount: 60 });
      expect(await reserveMissionSpending(scope, {
        operationId: randomUUID(), runId: input.runId, kind: "tool", name: "mcp_paid",
      })).toEqual({ status: "authorized", amount: 50 });
      await storeReport(mission.id, { status: "done", summary: "Completed after the approved increase." });
      finish();
    }]);
    expect((await runMission(await reclaim(mission.id), options(), deps(next))).outcome).toBe("completed");
    expect(await getMission(mission.id)).toMatchObject({ spendingUsed: 170, spendingRequest: null });
  });
});


describe("owner takeover", () => {
  it("stops an active run and resumes from a fresh prompt with the checkpoint and owner notes", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed({ minWakeMinutes: 1 });
    const initial = fakeRunner([async ({ finish }) => {
      await storeReport(mission.id, {
        status: "continue", summary: "Two drafts are ready.",
        handoff: "Draft #123 has images. Draft #124 needs images.",
        plan: [{ id: 1, step: "Verify draft #124", status: "todo", priority: "high" }],
      });
      finish();
    }]);
    await runMission(claimed!, options(), deps(initial));
    await query("UPDATE missions SET next_wake_at = now() WHERE id = $1", [mission.id]);
    const second = fakeRunner([() => undefined], { finishOnStop: true });
    const running = runMission(await reclaim(mission.id), options(), deps(second));
    await second.waitForRun();
    const request = await takeOverMission(mission, mission.id);
    expect(request).toMatchObject({ status: "running", takeover: expect.any(Object) });
    expect((await running).outcome).toBe("paused");
    expect(second.stops).toHaveLength(1);
    const held = (await getMission(mission.id))!;
    expect(held).toMatchObject({
      status: "paused", leaseOwner: null,
      dossier: { notes: "Draft #123 has images. Draft #124 needs images." },
      plan: [{ id: 1, step: "Verify draft #124" }],
    });
    expect(await getLatestMissionCycle(mission.id)).toMatchObject({ status: "interrupted", uncertain: true });
    expect(await claimDueMission({ workerId: WORKER, leaseTtlMs: 120_000, maxConcurrentPerUser: 3 })).toBeNull();

    const returned = await handBackMission(mission, mission.id, {
      requestedAt: held.takeover!.requestedAt.toISOString(), note: "I uploaded images to draft #124.",
    });
    expect(returned).toMatchObject({ status: "queued", takeover: null });
    const resumed = fakeRunner([async ({ input, finish }) => {
      const prompt = input.messages[0].content;
      expect(prompt).toContain("Draft #123 has images. Draft #124 needs images.");
      expect(prompt).toContain("I uploaded images to draft #124.");
      expect(prompt).toContain("verify external state before acting");
      await storeReport(mission.id, {
        status: "done", summary: "Verified both drafts and checked their images.",
        result: "Both draft listings are ready for review.",
      });
      finish();
    }]);
    expect((await runMission(await reclaim(mission.id), options(), deps(resumed))).outcome).toBe("completed");
  });

  it("waits for lease recovery when a run ignores cancellation", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed();
    const runner = fakeRunner([() => undefined]);
    const running = runMission(claimed!, options({ limits: { stopGraceMs: 20 } }), deps(runner));
    await runner.waitForRun();
    const pending = await takeOverMission(mission, mission.id);
    expect((await running).outcome).toBe("uncertain");
    expect(await getMission(mission.id)).toMatchObject({ status: "running", leaseOwner: WORKER });
    await expect(handBackMission(mission, mission.id, {
      requestedAt: pending.takeover!.requestedAt.toISOString(),
    })).rejects.toHaveProperty("status", 409);
    await query("UPDATE missions SET lease_expires_at = now() - interval '1 minute' WHERE id = $1", [mission.id]);
    expect(await recoverExpiredLeases()).toMatchObject([{ missionId: mission.id, paused: true, failures: 0 }]);
    expect(await getMission(mission.id)).toMatchObject({ status: "paused", leaseOwner: null, takeover: expect.any(Object) });
  });

  it("retires stale tool confirmation before the fresh handback cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed();
    const runner = fakeRunner([({ emit, finish }) => {
      emit(event(EventType.TOOL_CALL_START, { toolCallId: "write-1", toolCallName: "publish_listing" }));
      emit(event(EventType.RUN_FINISHED));
      finish();
    }]);
    expect((await runMission(claimed!, options({ limits: { riskTools: ["publish_listing"] } }), deps(runner))).outcome)
      .toBe("waiting_approval");
    const held = await takeOverMission(mission, mission.id);
    expect(held.status).toBe("paused");
    expect(await getOpenMissionBlocker(mission.id)).toMatchObject({ kind: "approval" });
    await handBackMission(mission, mission.id, { requestedAt: held.takeover!.requestedAt.toISOString() });
    expect(await getOpenMissionBlocker(mission.id)).toBeNull();
    expect(await getLatestMissionCycle(mission.id)).toMatchObject({ status: "interrupted", uncertain: true });
    expect((await listMissionMessages(mission.id)).at(-1)?.content).toContain("Request a fresh approval");
  });
});


describe("safe failure recovery", () => {
  it("holds an attempted external action for owner review and replays inputs into a fresh cycle", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission, claimed } = await seed({ minWakeMinutes: 1 });
    await addMissionMessage({
      missionId: mission.id, role: "user", kind: "steer", content: "Use the existing draft.",
    });
    const runner = fakeRunner([async ({ input, fail }) => {
      expect(input.messages[0].content).toContain("Use the existing draft.");
      const token = getRunContextItems().find((item) => item.description === "mission_callback_token")!;
      const claims = verifyMissionCallbackToken(token.value);
      expect(await recordMissionToolAttempt(claims, "create_draft_listing")).toBe(200);
      fail("Connection dropped during the tool call.");
    }]);
    const failed = await runMission(claimed!, options(), deps(runner));
    expect(failed.outcome).toBe("paused");
    const held = await getMission(mission.id);
    expect(held?.recoveryReview).toMatchObject({
      cycleId: failed.cycleId,
      reason: "tool_effects",
      tools: ["create_draft_listing"],
    });
    expect(notifyMissionTransition).toHaveBeenCalledWith(expect.objectContaining({
      kind: "blocked", key: "recovery:" + held?.recoveryReview?.id,
    }));
    expect(await claimDueMission({ workerId: WORKER, leaseTtlMs: 120_000, maxConcurrentPerUser: 3 })).toBeNull();

    await reviewMissionFailure(mission, mission.id, {
      reviewId: held!.recoveryReview!.id,
      note: "Verified that draft 012 was created. Update it in place.",
    });
    const next = fakeRunner([async ({ input, finish }) => {
      expect(input.messages[0].content).toContain("Verified that draft 012 was created.");
      expect(input.messages[0].content).toContain("Do not repeat completed actions.");
      expect(input.messages[0].content).toContain("Use the existing draft.");
      await storeReport(mission.id, {
        status: "done", summary: "Updated the existing draft.", result: "Draft 012 is ready.",
      });
      finish();
    }]);
    expect((await runMission(await reclaim(mission.id), options(), deps(next))).outcome).toBe("completed");
  });

  it("reviews a recorded tool attempt after lease loss even if the cycle sent a report", async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    const { mission } = await seed();
    const runId = randomUUID();
    const { cycle } = await createMissionCycle({ missionId: mission.id, workerId: WORKER, runId });
    expect(await recordMissionToolAttempt({
      missionId: mission.id, orgId: mission.orgId, userId: mission.userId,
      cycleId: cycle.id, runId, allowMissionTools: true,
    }, "update_listing")).toBe(200);
    await storeReport(mission.id, {
      status: "done", summary: "Attempted the listing update.", result: "Check the listing.",
    });
    await query("UPDATE missions SET lease_expires_at = now() - interval '1 minute' WHERE id = $1", [mission.id]);

    expect(await recoverExpiredLeases()).toMatchObject([{ missionId: mission.id, paused: true }]);
    expect(await getMission(mission.id)).toMatchObject({
      recoveryReview: { cycleId: cycle.id, tools: ["update_listing"] }, status: "paused",
    });
    expect(await getLatestMissionCycle(mission.id)).toMatchObject({ uncertain: true, report: null });
  });
});

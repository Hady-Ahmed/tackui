/**
 * Run one claimed mission cycle (plan §8.3–§8.5). This module is the worker's
 * executor: it revalidates the owner/agent, runs the builder gate, starts (or
 * resumes) a cycle, consumes the AG-UI stream, settles commands, and applies
 * the agent's `mission_report` to the mission row.
 *
 * The runner is a singleton in this process; the app process never runs a
 * mission. Stop/Interrupt therefore arrive as durable commands polled here,
 * not as direct `runner.stop()` calls from an HTTP route.
 *
 * Safety rules encoded below:
 * - every status transition (and the report idempotency marker) carries the
 *   worker's lease and only commits while that lease is live; journal and
 *   message writes are append-only;
 * - a run is settled on Observable COMPLETION, not on RUN_FINISHED, so the
 *   runner has already released `run_state` before a corrective retry;
 * - a stored report is authoritative and processed only once (the
 *   `report_processed` journal row is the idempotency marker);
 * - a tool-level approval pause is detected from unanswered risk-tool calls
 *   (and, when present, the dispatcher's custom event) and becomes an
 *   `approval` blocker on a `waiting_approval` cycle.
 */

import { createHash, randomUUID } from "node:crypto";
import { Observable, Subscription } from "rxjs";
import {
  EventType,
  type AbstractAgent,
  type BaseEvent,
  type RunAgentInput,
} from "@ag-ui/client";
import type { Message } from "@ag-ui/core";
import type {
  AgentRunnerRunRequest,
  AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2";
import {
  checkBuilderRunGate,
  consumeBuilderRunQuota,
  type BuilderRunResolution,
} from "@/lib/agents/run-gate";
import { getAgent } from "@/lib/agents/agent-store";
import {
  getAgentsForUser,
} from "@/lib/agents/registry";
import type { RequestUser } from "@/lib/auth/request-context";
import { runWithRunnerContext } from "@/lib/auth/request-context";
import { withTransaction } from "@/lib/db/pg";
import { logError, logWarn, TEXT_LIMIT } from "@/lib/log/error";
import {
  addMissionMessage,
  addMissionMessageTx,
  appendMissionEvent,
  createMissionCycle,
  discardMissionCycleReport,
  finishMissionCycle,
  findResolvedApprovalBlocker,
  getLatestMissionCycle,
  getLatestMissionEvent,
  getLatestReportedCycle,
  getMission,
  getMissionCycle,
  getOpenMissionBlocker,
  getWaitingApprovalCycle,
  hasBudgetHeadroom,
  listPendingMissionCommands,
  markMissionCommandApplied,
  markMissionCommandSuperseded,
  redeliverCycleMessages,
  redeliverCycleMessagesTx,
  refreshMissionOwnerSnapshot,
  releaseMissionLease,
  replaceMissionCycleReport,
  resumeMissionCycleForApproval,
  resumeWaitingApprovalCycle,
  transitionMission,
  transitionMissionTx,
  type AddMissionMessageInput,
  updateCycleRunId,
  updateMissionActivity,
  MissionBudgetExhaustedError,
  MissionCycleInFlightError,
  MissionTakeoverRequestedError,
  MissionLeaseLostError,
} from "./store";
import { notifyMissionTransition } from "./notifications";
import { reviewAfterFailure } from "./recovery-policy";
import { resolveMissionOwner } from "./owner";
import {
  failureBackoffMs,
  WAIT_FALLBACK_MINUTES,
  computeWake,
  planRecurringWake,
} from "./wake";
import {
  addArtifactRefs,
  applyReportToDossier,
  redactSecretValues,
} from "./dossier";
import { approvalTask, describeTaskChanges, rankTasks } from "./tasks";
import { archiveMissionReport, searchMissionMemory } from "./memory";
import { completeTriggerEvents, eventWake, hasPendingTriggerEvents } from "./trigger-events";
import { renderCyclePrompt } from "./prompt";
import { planGateOutcome } from "./gate";
import { evaluateToolBlocker } from "./resolver";
import { readToolBlockerRequest } from "./blockers";
import {
  approvalCallsSchema,
  missionToolDecision,
  missionToolNamesSchema,
} from "./tool-policy";
import { createMissionCallbackToken } from "./token";
import { startLeaseHeartbeat, type LeaseHeartbeatHandle } from "./lease";
import { resolveReportArtifactRefs } from "@/lib/storage/artifacts";
import {
  missionReportSchema,
  serializedBytes,
  type MissionReport,
} from "./schemas";
import type {
  Mission,
  MissionCommand,
  MissionCycle,
  MissionCycleStatus,
  PausedReason,
} from "./types";

/** Reserved context keys the dispatcher reads for mission runs. */
export const MISSION_CONTEXT_KEY = "mission_context";
export const MISSION_CALLBACK_TOKEN_KEY = "mission_callback_token";

/**
 * Code-owned risk tools (plan §7.5). The dispatcher arms these with
 * `requires_confirmation` when the mission's approval mode is
 * `ask_before_risky`; an unanswered call is the pause signal. Keep this list
 * in sync with `DEFAULT_RISK_TOOLS` in `agent-builder/mission_tools.py` (the
 * worker sends this list on every mission run, so the Python fallback only
 * matters for a context written by an older worker).
 *
 * Phase 1's draft flow sets every field in `create_draft_listing`; if the
 * agent edits a draft with `update_listing` it pauses unnecessarily, which is
 * acceptable (safe, not noisy, because drafts are the normal path).
 */
export const MISSION_RISK_TOOLS: readonly string[] = [
  "publish_listing",
  "delete_listing",
  "update_inventory",
  "update_listing",
];

/** Chat-facing summaries stay short; the full report lives on the cycle row. */
const CHAT_SUMMARY_CHARS = 600;

/** A graceful stop gets a bounded window to let the runner teardown. */
const DEFAULT_STOP_GRACE_MS = 20_000;
/** A `Thread already running` retry must not spin. */
const THREAD_RUNNING_RETRY_MS = 10_000;

export interface MissionRunner {
  run(request: AgentRunnerRunRequest): Observable<BaseEvent>;
  stop(request: AgentRunnerStopRequest): Promise<boolean | undefined>;
}

export interface RunMissionLimits {
  /** Override the mission's cycle timeout (tests / focused runs). */
  timeoutMs?: number;
  commandPollMs?: number;
  stopGraceMs?: number;
  /** Risk tools armed for this run. Production uses MISSION_RISK_TOOLS. */
  riskTools?: readonly string[];
}

export interface RunMissionOptions {
  workerId: string;
  leaseTtlMs: number;
  heartbeatMs: number;
  commandPollMs: number;
  /** Graceful shutdown: stop the run, mark it interrupted, release. */
  signal?: AbortSignal;
  limits?: RunMissionLimits;
}

export interface RunMissionDeps {
  runner?: MissionRunner;
  resolveAgent?: (
    user: RequestUser, agentId: string, requireToolPolicy?: boolean, requireSpending?: boolean,
  ) => Promise<AbstractAgent | null>;
  loadAgentEntry?: typeof getAgent;
  checkGate?: typeof checkBuilderRunGate;
  consumeQuota?: typeof consumeBuilderRunQuota;
  now?: () => Date;
}

export type RunOutcome =
  | "skipped"
  | "lease_lost"
  | "reconciled"
  | "paused"
  | "blocked"
  | "waiting_approval"
  | "completed"
  | "waiting"
  | "queued"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "uncertain";

export interface RunMissionResult {
  missionId: string;
  cycleId: string | null;
  outcome: RunOutcome;
  reason?: string;
}

/* ---------------------------------------------------------------------- */
/* Approval / report helpers                                              */
/* ---------------------------------------------------------------------- */

export interface ApprovalDecision {
  toolCallId: string;
  accepted: boolean;
  note?: string;
  calls?: { toolCallId: string; action: string }[];
  action?: string;
}

/**
 * Read the resolved approval decision for a `waiting_approval` cycle. The
 * approval route records it on the blocker and moves the mission to `queued`;
 * the worker never accepts a decision from a command (plan §6.3).
 */
export async function readApprovalDecision(
  missionId: string,
  cycleId: string,
): Promise<ApprovalDecision | null> {
  const blocker = await findResolvedApprovalBlocker(missionId, cycleId);
  if (!blocker?.resolution) return null;
  const toolCallId = blocker.payload.toolCallId;
  if (typeof toolCallId !== "string" || toolCallId.length === 0) return null;
  const note = blocker.resolution.note;
  const group = approvalCallsSchema.safeParse(blocker.payload.toolCalls);
  return {
    toolCallId,
    ...(group.success ? { calls: group.data } : {}),
    ...(typeof blocker.payload.action === "string" ? { action: blocker.payload.action } : {}),
    accepted: blocker.resolution.accepted === true,
    ...(typeof note === "string" && note.length > 0 ? { note } : {}),
  };
}

/** The report idempotency marker: a `report_processed` event for this cycle. */
export async function wasReportProcessed(
  missionId: string,
  cycleId: string,
): Promise<boolean> {
  return (
    (await getLatestMissionEvent(missionId, "report_processed", {
      cycleId,
    })) !== null
  );
}

function isTerminalCycle(status: MissionCycleStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "interrupted"
  );
}

/** Stable fingerprint of a `continue` report for the stall detector (§6.4). */
export function computeReportFingerprint(
  report: Pick<MissionReport, "plan" | "state" | "next_step" | "artifacts">,
): string {
  const payload = {
    artifactCount: report.artifacts?.length ?? 0,
    plan: report.plan ?? null,
    state: report.state ?? null,
    nextStep: report.next_step ?? null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/* ---------------------------------------------------------------------- */
/* Journal                                                                */
/* ---------------------------------------------------------------------- */

/**
 * Buffered mission-event writer. Flushes every 500 ms or 20 events, always
 * at cycle end. Writes are chained so a slow DB never reorders the timeline.
 */
class MissionEventJournal {
  private queue: Array<{ type: string; payload: Record<string, unknown> }> = [];
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly missionId: string,
    private readonly cycleId: string,
  ) {
    this.timer = setInterval(() => {
      void this.flush();
    }, 500);
    this.timer.unref?.();
  }

  push(type: string, payload: Record<string, unknown> = {}): void {
    if (this.closed) return;
    this.queue.push({ type, payload });
    if (this.queue.length >= 20) void this.flush();
  }

  flush(): Promise<void> {
    if (this.queue.length === 0) return this.chain;
    const batch = this.queue.splice(0);
    this.chain = this.chain
      .then(async () => {
        for (const event of batch) {
          await appendMissionEvent(
            this.missionId,
            event.type,
            event.payload,
            this.cycleId,
          );
        }
      })
      .catch((err: unknown) => {
        logWarn("[missions] journal flush failed", err, {
          missionId: this.missionId.slice(0, 64),
          cycleId: this.cycleId.slice(0, 64),
        });
      });
    return this.chain;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.flush();
  }
}

/* ---------------------------------------------------------------------- */
/* One run attempt                                                        */
/* ---------------------------------------------------------------------- */

type AttemptStopReason = "stop" | "interrupt" | "shutdown" | "lease_lost";

interface ApprovalPause {
  toolCallId: string;
  calls?: { toolCallId: string; action: string; args?: unknown }[];
  action: string;
  args?: unknown;
  risk?: string;
}

interface AttemptResult {
  truncated: boolean;
  timedOut: boolean;
  stopReason: AttemptStopReason | null;
  runError: string | null;
  agentUnavailable: boolean;
  approvalPause: ApprovalPause | null;
  pauseRequested: boolean;
  stopCommands: MissionCommand[];
  pauseCommands: MissionCommand[];
  sawRunFinished: boolean;
}

interface AttemptParams {
  runner: MissionRunner;
  agent: AbstractAgent;
  input: RunAgentInput;
  mission: Mission;
  cycle: MissionCycle;
  ownerId: string;
  timeoutMs: number;
  commandPollMs: number;
  stopGraceMs: number;
  riskTools: readonly string[];
  redactValues: readonly string[];
  journal: MissionEventJournal;
  /** Report a short, user-visible live activity for the Chat/header spinner. */
  onActivity?: (activity: string) => void;
  /** Worker shutdown signal: checked before a run starts so a pre-aborted
   *  worker never launches a model call. */
  signal?: AbortSignal;
  /** Register the current attempt's abort hook with the heartbeat/shutdown. */
  onAbortReady: (abort: ((reason: AttemptStopReason) => void) | null) => void;
}

/** Human-readable live activity for the tool the agent is currently using. */
export function toolActivityLabel(toolName: string): string {
  if (toolName === "mission_report") return "Writing the cycle report…";
  if (toolName === "notify_mission_owner") return "Posting an important update…";
  if (toolName === "save_artifact") return "Saving an artifact…";
  const readable = toolName.replace(/[_-]+/g, " ").trim();
  return readable ? `Using ${readable}…` : "Using a tool…";
}

function scrubText(
  value: string,
  secrets: readonly string[],
  max = TEXT_LIMIT,
): string {
  return redactSecretValues(value, secrets).slice(0, max);
}

/** Recursively scrub exact secret values out of arbitrary persisted JSON
 *  (blocker payloads, report state, plan text). */
function scrubValue(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value;
  if (typeof value === "string") return redactSecretValues(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, secrets));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = scrubValue(child, secrets);
    }
    return out;
  }
  return value;
}

/** A report is agent-authored and may echo a gate-delivered secret. Scrub
 *  every user-visible string before it reaches the dossier, chat, blocker,
 *  plan, or stored cycle report. */
function scrubReport(
  report: MissionReport,
  secrets: readonly string[],
): MissionReport {
  if (secrets.length === 0) return report;
  return {
    ...report,
    summary: redactSecretValues(report.summary, secrets),
    ...(report.handoff ? { handoff: scrubText(report.handoff, secrets, 1500) } : {}),
    ...(report.decision ? { decision: scrubText(report.decision, secrets, 500) } : {}),
    ...(report.memories ? {
      memories: report.memories.map((entry) => ({ ...entry, text: scrubText(entry.text, secrets, 600) })),
    } : {}),
    ...(report.next_step !== undefined
      ? { next_step: redactSecretValues(report.next_step, secrets) }
      : {}),
    ...(report.result !== undefined
      ? { result: redactSecretValues(report.result, secrets) }
      : {}),
    ...(report.title !== undefined
      ? { title: redactSecretValues(report.title, secrets) }
      : {}),
    ...(report.plan !== undefined
      ? {
          plan: report.plan.map((step) => ({
            ...step,
            step: scrubText(step.step, secrets, 500),
            ...(step.note ? { note: scrubText(step.note, secrets, 240) } : {}),
          })),
        }
      : {}),
    ...(report.state !== undefined
      ? { state: scrubValue(report.state, secrets) as Record<string, unknown> }
      : {}),
    ...(report.blocker
      ? {
          blocker: {
            ...report.blocker,
            title: redactSecretValues(report.blocker.title, secrets),
            detail: redactSecretValues(report.blocker.detail, secrets),
            request: scrubValue(
              report.blocker.request,
              secrets,
            ) as Record<string, unknown>,
          },
        }
      : {}),
  };
}

function parseToolArgs(raw: string): unknown {
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw.slice(0, 2000);
  }
}

/**
 * Protocol-level approvals arrive through a blocked report. The model may
 * describe the risky action in `request`, but only the worker's pause path is
 * allowed to set `toolCallId` (the resume key) — carrying a model-supplied id
 * into the card would make an unresumable paused run look resumable.
 */
function readApprovalRequest(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const record = value as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of ["action", "risk", "args"] as const) {
    if (record[key] !== undefined) fields[key] = record[key];
  }
  return fields;
}

function readCustomApproval(value: unknown): ApprovalPause | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const group = approvalCallsSchema.safeParse(record.calls);
  if (group.success) {
    const [first] = group.data;
    return {
      toolCallId: first.toolCallId,
      action: group.data.length === 1 ? first.action : `${group.data.length} tool calls`,
      args: group.data.length === 1 ? first.args : group.data.map(({ action, args }) => ({ action, args })),
      calls: group.data,
    };
  }
  const toolCallId =
    typeof record.toolCallId === "string" ? record.toolCallId : null;
  const action =
    typeof record.action === "string"
      ? record.action
      : typeof record.toolName === "string"
        ? record.toolName
        : null;
  if (!toolCallId || !action) return null;
  return {
    toolCallId,
    action,
    ...(record.args !== undefined ? { args: record.args } : {}),
    ...(typeof record.risk === "string" ? { risk: record.risk } : {}),
  };
}

/**
 * Run the agent once and resolve on Observable completion (the runner's
 * teardown has finished by then). Timeout/commands/shutdown/lease-loss all
 * request `runner.stop()`, wait up to `stopGraceMs`, then settle as truncated
 * so the caller can decide whether the lease may be released.
 */
function runAttempt(params: AttemptParams): Promise<AttemptResult> {
  const result: AttemptResult = {
    truncated: false,
    timedOut: false,
    stopReason: null,
    runError: null,
    agentUnavailable: false,
    approvalPause: null,
    pauseRequested: false,
    stopCommands: [],
    pauseCommands: [],
    sawRunFinished: false,
  };

  return new Promise<AttemptResult>((resolve) => {
    let settled = false;
    let stopRequested = false;
    let polling = false;
    let subscription: Subscription | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let graceTimer: NodeJS.Timeout | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    const calls = new Map<
      string,
      { name: string; args: string; answered: boolean }
    >();

    const cleanup = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (pollTimer) clearInterval(pollTimer);
      subscription?.unsubscribe();
      params.onAbortReady(null);
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      const unanswered = [...calls.entries()]
        .filter(([, call]) => !call.answered && params.riskTools.includes(call.name))
        .map(([toolCallId, call]) => ({ toolCallId, ...call }));
      if (!result.runError && !result.timedOut && result.sawRunFinished) {
        // The custom event is authoritative when present; otherwise the
        // Agno pause shape (risk call, no TOOL_CALL_RESULT) is the signal.
        result.approvalPause =
          result.approvalPause ??
          (unanswered[0]
            ? {
                toolCallId: unanswered[0].toolCallId,
                action: unanswered[0].name,
                args: parseToolArgs(unanswered[0].args),
              }
            : null);
      }
      cleanup();
      resolve(result);
    };

    const requestStop = async (reason: AttemptStopReason | null): Promise<void> => {
      if (reason && !result.stopReason) result.stopReason = reason;
      if (stopRequested) return;
      stopRequested = true;
      // Set the grace before awaiting stop(): a hung stop() must still let
      // the attempt settle, or the lease would hold forever.
      graceTimer = setTimeout(() => {
        result.truncated = true;
        finish();
      }, params.stopGraceMs);
      graceTimer.unref?.();
      try {
        await params.runner.stop({
          threadId: params.input.threadId,
          runId: params.input.runId,
          ownerId: params.ownerId,
        });
      } catch (err) {
        logWarn("[missions] runner.stop failed", err, {
          missionId: params.mission.id.slice(0, 64),
          cycleId: params.cycle.id.slice(0, 64),
        });
      }
    };

    const handleEvent = (event: BaseEvent): void => {
      // `BaseEvent` is the protocol's minimal envelope (the installed
      // @ag-ui/core narrowed it to `type` + optional metadata); read the
      // payload defensively instead of trusting a cast, so a backend on a
      // different spec revision can only produce dropped events, never a
      // crash.
      switch (event.type) {
        case EventType.TOOL_CALL_START: {
          const { toolCallId, toolCallName } = event as {
            toolCallId?: unknown;
            toolCallName?: unknown;
          };
          if (typeof toolCallId === "string" && typeof toolCallName === "string") {
            calls.set(toolCallId, {
              name: toolCallName,
              args: "",
              answered: false,
            });
            params.onActivity?.(toolActivityLabel(toolCallName));
          }
          break;
        }
        case EventType.TEXT_MESSAGE_START:
          params.onActivity?.("Writing a response…");
          break;
        case EventType.TOOL_CALL_ARGS: {
          const { toolCallId, delta } = event as {
            toolCallId?: unknown;
            delta?: unknown;
          };
          if (typeof toolCallId !== "string" || typeof delta !== "string") break;
          const call = calls.get(toolCallId);
          if (call) call.args += delta;
          break;
        }
        case EventType.TOOL_CALL_END: {
          const { toolCallId } = event as { toolCallId?: unknown };
          if (typeof toolCallId !== "string") break;
          const call = calls.get(toolCallId);
          if (call) {
            params.journal.push("tool_call", {
              toolCallId,
              name: call.name,
              args: scrubText(call.args, params.redactValues, 1000),
            });
          }
          break;
        }
        case EventType.TOOL_CALL_RESULT: {
          const { toolCallId, content: rawContent } = event as {
            toolCallId?: unknown;
            content?: unknown;
          };
          if (typeof toolCallId !== "string") break;
          const call = calls.get(toolCallId);
          if (call) call.answered = true;
          const content =
            typeof rawContent === "string"
              ? scrubText(rawContent, params.redactValues, 1000)
              : "[structured result]";
          params.journal.push("tool_result", {
            toolCallId,
            content,
          });
          params.onActivity?.("Thinking…");
          break;
        }
        case EventType.RUN_ERROR: {
          const { message: rawMessage, code } = event as { message?: unknown; code?: unknown };
          const message =
            typeof rawMessage === "string"
              ? scrubText(rawMessage, params.redactValues, 500)
              : "Run failed";
          result.runError = message || "Run failed";
          result.agentUnavailable = code === "MISSION_AGENT_UNAVAILABLE";
          params.journal.push("run_error", { message: result.runError });
          break;
        }
        case EventType.RUN_FINISHED:
          result.sawRunFinished = true;
          params.journal.push("run_finished", {});
          break;
        case EventType.CUSTOM: {
          const { name, value } = event as { name?: unknown; value?: unknown };
          if (name === "mission.tool_inventory") {
            const inventory = missionToolNamesSchema.safeParse(value);
            if (inventory.success) params.journal.push("tool_inventory", { tools: inventory.data });
          }
          if (name === "mission.approval_required") {
            // A malformed custom event must not erase a valid earlier one.
            result.approvalPause =
              readCustomApproval(value) ?? result.approvalPause;
          }
          break;
        }
        default:
          break;
      }
    };

    const pollCommands = async (): Promise<void> => {
      if (polling || settled) return;
      polling = true;
      try {
        const commands = await listPendingMissionCommands(params.mission.id);
        for (const command of commands) {
          if (settled) break;
          switch (command.type) {
            case "pause":
              result.pauseRequested = true;
              if (!result.pauseCommands.some((c) => c.id === command.id)) {
                result.pauseCommands.push(command);
              }
              break;
            case "stop":
              if (!result.stopCommands.some((c) => c.id === command.id)) {
                result.stopCommands.push(command);
              }
              await requestStop("stop");
              break;
            case "interrupt":
              if (!result.stopCommands.some((c) => c.id === command.id)) {
                result.stopCommands.push(command);
              }
              await requestStop("interrupt");
              break;
            case "steer":
              // The steer message is already stored; the command is the
              // audit/application marker.
              await markMissionCommandApplied(command.id);
              break;
            default:
              await markMissionCommandSuperseded(
                command.id,
                "command is not executable in the running plane",
              );
          }
        }
      } catch (err) {
        logWarn("[missions] command poll failed", err, {
          missionId: params.mission.id.slice(0, 64),
        });
      } finally {
        polling = false;
      }
    };

    params.onAbortReady((reason) => {
      void requestStop(reason);
    });

    if (params.signal?.aborted) {
      result.stopReason = "shutdown";
      finish();
      return;
    }

    try {
      // AbstractAgent.runAgent() serializes the AGENT's own
      // messages/threadId/state, not the RunAgentParameters it is handed
      // (HttpAgent.prepareRunAgentInput ignores parameters.messages). The
      // CopilotKit HTTP run handler applies those to the agent before
      // dispatch; a caller that invokes a runner directly — the mission
      // worker — must do the same, or every cycle reaches the backend on a
      // random thread with an empty conversation.
      params.agent.setMessages(params.input.messages);
      params.agent.threadId = params.input.threadId;
      params.agent.setState(params.input.state ?? {});

      const stream = params.runner.run({
        threadId: params.input.threadId,
        agent: params.agent,
        input: params.input,
        ownerId: params.ownerId,
      });
      subscription = stream.subscribe({
        next: handleEvent,
        error: (err: unknown) => {
          result.runError = scrubText(
            err instanceof Error ? err.message : String(err),
            params.redactValues,
            500,
          );
          finish();
        },
        complete: finish,
      });
    } catch (err) {
      result.runError = scrubText(
        err instanceof Error ? err.message : String(err),
        params.redactValues,
        500,
      );
      finish();
      return;
    }

    // A synchronous stream can complete during subscribe(); timers created
    // after that would never be cleared (cleanup already ran).
    if (settled) return;

    timeoutTimer = setTimeout(() => {
      result.timedOut = true;
      void requestStop(null);
    }, params.timeoutMs);
    timeoutTimer.unref?.();

    pollTimer = setInterval(() => {
      void pollCommands();
    }, params.commandPollMs);
    pollTimer.unref?.();
  });
}

/* ---------------------------------------------------------------------- */
/* State transitions around a cycle                                       */
/* ---------------------------------------------------------------------- */

function pauseActivity(reason: PausedReason): string {
  switch (reason) {
    case "budget":
      return "Paused: the cycle budget is exhausted";
    case "spending":
      return "Needs your approval to raise the spending limit";
    case "quota":
      return "Paused: the platform-key daily quota is exhausted";
    case "agent_config":
      return "Paused: the agent needs configuration";
    case "owner_unavailable":
      return "Paused: the mission owner is no longer available";
    case "failures":
      return "Paused after repeated cycle failures";
    case "stalled":
      return "Paused: the mission stopped making progress";
    case "user":
      return "Paused by the user";
    default:
      return "Paused";
  }
}

/** Short, user-safe pause reasons for the notification email. */
function pauseEmailReason(reason: PausedReason): string | null {
  switch (reason) {
    case "budget":
      return "the cycle budget is exhausted";
    case "spending":
      return "the next charge needs a higher spending limit";
    case "quota":
      return "the platform-key daily quota is exhausted";
    case "agent_config":
      return "the agent needs configuration";
    case "owner_unavailable":
      return "the mission owner is no longer available";
    case "failures":
      return "repeated cycle failures";
    case "stalled":
      return "it stopped making progress";
    case "error":
      return "a worker error";
    case "user":
      return null;
    default:
      return null;
  }
}

async function pauseRunningMission(
  mission: Mission,
  reason: PausedReason,
  options: { workerId: string; cycleId?: string | null; detail?: string; recoveryReview?: Mission["recoveryReview"] },
): Promise<Mission | null> {
  const activity = pauseActivity(reason);
  const updated = await transitionMission({
    id: mission.id,
    expected: "running",
    to: "paused",
    leaseOwner: options.workerId,
    patch: {
      pausedReason: reason,
      recoveryReview: options.recoveryReview,
      needsAttention: reason !== "user" || !!options.recoveryReview,
      currentActivity: activity,
      lastActivityAt: new Date(),
    },
    cancelOpenBlocker: reason === "owner_unavailable",
  });
  if (updated) {
    await addMissionMessage({
      missionId: mission.id,
      cycleId: options.cycleId ?? null,
      role: "system",
      kind: "system",
      content: options.detail ? `${activity}\n${options.detail}` : activity,
    });
    await appendMissionEvent(
      mission.id,
      "mission_paused",
      { reason, ...(options.detail ? { detail: options.detail } : {}) },
      options.cycleId ?? null,
    );
    if (updated.recoveryReview) {
      await notifyMissionTransition({
        mission: updated, kind: "blocked", key: `recovery:${updated.recoveryReview.id}`,
      });
    } else if (reason !== "user") {
      const dedupe =
        options.cycleId ??
        mission.lastCycleStart?.toISOString() ??
        "gate";
      await notifyMissionTransition({
        mission: updated,
        kind: "paused",
        key: `paused:${reason}:${dedupe}`,
        reason: pauseEmailReason(reason),
      });
    }
  }
  return updated;
}

/**
 * Terminal failure for a mission whose agent no longer exists. Unlike a
 * configuration error, deleting an agent cannot be fixed in place (the id is
 * immutable), so the mission stops in `failed` with the retry path the plan
 * reserves for it. A retry re-queues and fails again while the agent is gone.
 */
async function failRunningMission(
  mission: Mission,
  options: { workerId: string; cycleId?: string | null; detail: string },
): Promise<Mission | null> {
  const updated = await transitionMission({
    id: mission.id,
    expected: "running",
    to: "failed",
    leaseOwner: options.workerId,
    patch: {
      needsAttention: true,
      currentActivity: "Failed: the agent was deleted",
      currentActivityAt: new Date(),
      lastActivityAt: new Date(),
    },
  });
  if (updated) {
    await addMissionMessage({
      missionId: mission.id,
      cycleId: options.cycleId ?? null,
      role: "system",
      kind: "system",
      content: `Failed\n${options.detail}`,
    });
    await appendMissionEvent(
      mission.id,
      "mission_failed",
      { detail: options.detail },
      options.cycleId ?? null,
    );
    await notifyMissionTransition({
      mission: updated,
      kind: "failed",
      key: `failed:${
        options.cycleId ??
        mission.lastCycleStart?.toISOString() ??
        "preflight"
      }`,
    });
  }
  return updated;
}

/**
 * Enrich a tool blocker's stored payload with the deterministic resolver's
 * outcome (who can fix it, which resolution). A catalog/DB failure must not
 * cost the blocker itself: the card still renders from the stored request.
 */
async function enrichToolPayload(
  mission: Mission,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  try {
    const toolGap = await evaluateToolBlocker(
      mission,
      readToolBlockerRequest(payload),
    );
    return { ...payload, toolGap };
  } catch (err) {
    logWarn("[missions] tool blocker resolution failed", err, {
      missionId: mission.id,
    });
    return payload;
  }
}

async function blockRunningMission(
  mission: Mission,
  cycleId: string | null,
  draft: {
    kind: "input" | "secret" | "connection" | "tool" | "approval";
    title: string;
    detail: string;
    payload: Record<string, unknown>;
  },
  workerId: string,
  taskId?: number,
  userPaused = false,
): Promise<Mission | null> {
  // Enrich before the transaction (the resolver reads the catalog/DB). The
  // lease-guarded transition, blocker card, message, and event all commit in
  // one transaction: a stale worker loses the race without leaving a stray
  // card behind, and a crash cannot leave the mission blocked with no card.
  const payload =
    draft.kind === "tool"
      ? await enrichToolPayload(mission, draft.payload)
      : draft.payload;
  const plan = mission.plan.map((task) => taskId && task.id === taskId
    ? { ...task, status: "blocked" as const, note: draft.title.slice(0, 240) }
    : task);
  const now = new Date();
  const canWork = !userPaused && taskId && hasBudgetHeadroom(mission) &&
    rankTasks(plan).some((row) => row.ready);
  const workAt = canWork ? computeWake({
    now, lastCycleStart: mission.lastCycleStart, minWakeMinutes: mission.minWakeMinutes,
    quietHours: mission.quietHours,
  }).at : null;
  const next = workAt && mission.nextCheckInAt && mission.nextCheckInAt < workAt
    ? computeWake({ now, wakeAt: mission.nextCheckInAt, minWakeMinutes: 0, quietHours: mission.quietHours }).at
    : workAt;
  const updated = await transitionMission({
    id: mission.id,
    expected: "running",
    to: userPaused ? "paused" : next ? "waiting" : "blocked",
    leaseOwner: workerId,
    ...(cycleId && draft.kind === "approval" ? { parkApprovalCycleId: cycleId } : {}),
    patch: {
      ...(taskId ? { plan } : {}),
      ...(userPaused ? { pausedReason: "user" as const } : {}),
      ...(workAt && mission.schedule ? { workWakeAt: workAt } : {}),
      ...(next ? { nextWakeAt: next, wakeReason: "wake" as const } : {}),
      needsAttention: true,
      currentActivity: userPaused ? pauseActivity("user")
        : next ? "Other work can continue while you review" : `Needs you: ${draft.title}`,
      lastActivityAt: new Date(),
    },
    blocker: {
      cycleId,
      kind: draft.kind,
      title: draft.title,
      detail: draft.detail,
      payload: taskId ? { ...payload, taskId } : payload,
    },
    message: {
      cycleId,
      role: "system",
      kind: draft.kind === "approval" ? "approval" : "blocker",
      content: `${draft.title}\n${draft.detail}`.slice(0, 2000),
    },
    events: [
      {
        type:
          draft.kind === "approval" ? "approval_requested" : "blocker_opened",
        cycleId,
        payload: {
          kind: draft.kind,
          title: draft.title,
          code: draft.payload.code ?? null,
        },
      },
    ],
  });
  if (!updated) return null;
  if (updated.takeover && draft.kind === "approval") return updated;
  const blocker = await getOpenMissionBlocker(mission.id);
  await notifyMissionTransition({
    mission: updated,
    kind: "blocked",
    key: `blocked:${blocker?.id ?? cycleId ?? "approval"}`,
  });
  return updated;
}

async function waitForOwnerRequest(id: string, workerId: string): Promise<RunMissionResult> {
  const held = await withTransaction(async (client) => {
    const current = await getMission(id, {}, client);
    if (!current || current.leaseOwner !== workerId) return null;
    const open = await getOpenMissionBlocker(id, client);
    return transitionMissionTx(client, {
      id, expected: "running", leaseOwner: workerId,
      to: open ? "blocked" : "queued",
      patch: {
        needsAttention: !!open,
        currentActivity: open ? `Needs you: ${open.title}` : "Queued after your response",
      },
    });
  });
  return {
    missionId: id, cycleId: null,
    outcome: !held ? "lease_lost" : held.status === "blocked" ? "blocked" : "queued",
  };
}

async function settleInterrupted(
  mission: Mission,
  cycle: MissionCycle,
  reason: "stop" | "interrupt" | "shutdown",
  commands: MissionCommand[],
  workerId: string,
): Promise<RunMissionResult> {
  const takeover = reason === "interrupt" &&
    (commands.some((command) => command.payload.takeover === true) || !!(await getMission(mission.id))?.takeover);
  // A graceful shutdown is not an agent failure: mark the cycle uncertain and
  // requeue immediately so another worker reconciles it (§8.2).
  await finishMissionCycle(cycle.id, "interrupted", {
    error:
      reason === "shutdown"
        ? "Worker shut down during the cycle"
        : reason === "stop"
          ? "Stopped by the user"
          : takeover ? "Interrupted for owner takeover" : "Interrupted by the user",
    uncertain: reason === "shutdown" || takeover,
  });
  const effects = reason === "stop" ? [] : (await getMissionCycle(cycle.id))?.recoveryTools ?? [];
  const review = reviewAfterFailure(cycle.id, effects, 0);
  if (reason === "stop" || reason === "interrupt" || review) {
    // The user explicitly ended this cycle: a report that landed before the
    // signal (or arrives late) must not settle the mission on reconciliation.
    // For interrupt this also keeps the immediate steer wake intact.
    await discardMissionCycleReport(cycle.id);
  }
  if (reason !== "stop") {
    // At-least-once: a steer consumed by an interrupted cycle is delivered
    // again on the next prompt rather than silently lost.
    await redeliverCycleMessages(cycle.id);
  }
  if (reason === "stop") {
    const updated = await transitionMission({
      id: mission.id,
      expected: "running",
      to: "cancelled",
      leaseOwner: workerId,
      patch: { currentActivity: "Stopped by the user", lastActivityAt: new Date() },
      cancelOpenBlocker: true,
      supersedePendingCommands: true,
    });
    if (updated) {
      for (const command of commands) {
        await markMissionCommandApplied(command.id, {
          supersededByTransition: true,
        });
      }
      await appendMissionEvent(
        mission.id,
        "mission_stopped",
        { cycleId: cycle.id },
        cycle.id,
      );
    }
    return {
      missionId: mission.id,
      cycleId: cycle.id,
      outcome: updated ? "cancelled" : "lease_lost",
    };
  }

  const updated = await transitionMission({
    id: mission.id,
    expected: "running",
    to: review ? "paused" : "queued",
    leaseOwner: workerId,
    patch: {
      ...(review ? { recoveryReview: review, pausedReason: "failures" as const } : {}),
      wakeReason: reason === "interrupt" ? "steer" : "wake",
      nextWakeAt: new Date(),
      needsAttention: !!review,
      currentActivity:
        reason === "interrupt"
          ? "Interrupted by the user"
          : "Recovering after a worker shutdown",
      lastActivityAt: new Date(),
    },
  });
  if (updated) {
    for (const command of commands) {
      await markMissionCommandApplied(command.id);
    }
    await appendMissionEvent(
      mission.id,
      "cycle_interrupted",
      { cycleId: cycle.id, reason: takeover ? "takeover" : reason, uncertain: reason === "shutdown" || takeover || !!review },
      cycle.id,
    );
    if (review) await notifyMissionTransition({ mission: updated, kind: "blocked", key: `recovery:${review.id}` });
  }
  return {
    missionId: mission.id,
    cycleId: cycle.id,
    outcome: updated ? updated.status === "paused" ? "paused" : "interrupted" : "lease_lost",
  };
}

function retryWake(mission: Mission, failures: number, now: Date) {
  return computeWake({
    now,
    wakeAt: new Date(now.getTime() + failureBackoffMs(failures, mission.minWakeMinutes)),
    minWakeMinutes: mission.minWakeMinutes,
    lastCycleStart: mission.lastCycleStart,
    quietHours: mission.quietHours,
  }).at;
}

async function recordCycleFailure(
  mission: Mission,
  cycle: MissionCycle,
  error: string,
  redactValues: readonly string[],
  workerId: string,
  options: { timedOut?: boolean; agentUnavailable?: boolean } = {},
): Promise<RunMissionResult> {
  const safeError = scrubText(error, redactValues, 1000);
  const settled = await withTransaction(async (client) => {
    const current = await getMission(mission.id, {}, client);
    if (current?.leaseOwner !== workerId) return null;
    const stored = await getMissionCycle(cycle.id, client);
    if (stored?.status !== "running") return null;
    const failures = current.consecutiveFailures + (options.agentUnavailable ? 0 : 1);
    const review = reviewAfterFailure(cycle.id, stored.recoveryTools ?? [], options.agentUnavailable ? 0 : failures);
    const pauseReason = review ? "failures" : options.agentUnavailable ? "agent_config" : null;
    const updated = await transitionMissionTx(client, {
      id: mission.id,
      expected: "running",
      to: pauseReason ? "paused" : "queued",
      leaseOwner: workerId,
      patch: {
        consecutiveFailures: failures,
        lastActivityAt: new Date(),
        ...(pauseReason ? { pausedReason: pauseReason, recoveryReview: review, needsAttention: true } : {
          wakeReason: "wake" as const,
          nextWakeAt: retryWake(current, failures, new Date()),
          currentActivity: "Queued after a failed cycle",
          needsAttention: false,
        }),
      },
      message: { cycleId: cycle.id, role: "system", kind: "system", content: `Cycle failed: ${safeError}` },
      events: [{
        cycleId: cycle.id, type: options.timedOut ? "cycle_timed_out" : "cycle_failed",
        payload: { cycleId: cycle.id, error: safeError, failures, paused: !!pauseReason },
      }],
    });
    if (!updated) return null;
    await finishMissionCycle(cycle.id, options.timedOut ? "timed_out" : "failed", {
      error: safeError,
      uncertain: (stored.recoveryTools?.length ?? 0) > 0,
    }, client);
    if (review) await discardMissionCycleReport(cycle.id, client);
    await redeliverCycleMessagesTx(client, cycle.id);
    return updated;
  });
  if (settled?.recoveryReview) {
    await notifyMissionTransition({ mission: settled, kind: "blocked", key: `recovery:${settled.recoveryReview.id}` });
  } else if (settled?.pausedReason === "agent_config") {
    await notifyMissionTransition({
      mission: settled, kind: "paused", key: `paused:agent_config:${cycle.id}`, reason: pauseEmailReason("agent_config"),
    });
  }
  return {
    missionId: mission.id,
    cycleId: cycle.id,
    outcome: settled ? settled.status === "paused" ? "paused" : "failed" : "lease_lost",
  };
}

async function retryAfterThreadLock(
  mission: Mission,
  cycle: MissionCycle,
  workerId: string,
): Promise<RunMissionResult> {
  const interrupted = await finishMissionCycle(cycle.id, "interrupted", {
    error: "Thread was still running; retrying shortly",
    uncertain: false,
  });
  if (interrupted) await redeliverCycleMessages(cycle.id);
  const updated = await transitionMission({
    id: mission.id,
    expected: "running",
    to: "queued",
    leaseOwner: workerId,
    patch: {
      wakeReason: "wake",
      nextWakeAt: new Date(Date.now() + THREAD_RUNNING_RETRY_MS),
      needsAttention: false,
      currentActivity: "Waiting for the previous run to finish",
      lastActivityAt: new Date(),
    },
  });
  if (updated) {
    await appendMissionEvent(
      mission.id,
      "cycle_retry_scheduled",
      { cycleId: cycle.id, delayMs: THREAD_RUNNING_RETRY_MS },
      cycle.id,
    );
  }
  return {
    missionId: mission.id,
    cycleId: cycle.id,
    outcome: updated ? "queued" : "lease_lost",
    reason: "thread_running",
  };
}

/* ---------------------------------------------------------------------- */
/* Report application                                                     */
/* ---------------------------------------------------------------------- */

interface ProcessReportInput {
  mission: Mission;
  cycle: MissionCycle;
  report: MissionReport;
  now: Date;
  cycleId: string;
  workerId: string;
  pauseRequested: boolean;
  pauseCommands: MissionCommand[];
  redactValues: readonly string[];
  reconciled: boolean;
}

async function processReport(
  input: ProcessReportInput,
): Promise<{ outcome: RunOutcome; status: string }> {
  const { mission, cycle, now } = input;
  const secrets = input.redactValues;
  const report = scrubReport(input.report, secrets);
  // Persist the scrubbed copy too: latestCycle.report is part of the public
  // detail response and must never echo a gate-delivered secret.
  if (
    secrets.length > 0 &&
    JSON.stringify(report) !== JSON.stringify(input.report)
  ) {
    await replaceMissionCycleReport(cycle.id, report);
  }
  // Report-linked artifact ids become dossier refs, but only after verify-
  // ing the rows belong to THIS mission; unknown ids are ignored.
  const artifactRefs =
    report.artifacts && report.artifacts.length > 0
      ? await resolveReportArtifactRefs(mission.id, report.artifacts)
      : [];
  const dossier = applyReportToDossier(
    artifactRefs.length > 0
      ? addArtifactRefs(mission.dossier, artifactRefs)
      : mission.dossier,
    report,
    cycle.startedAt,
  );
  let stallCount = 0;
  let failures = mission.consecutiveFailures;
  let target: Mission["status"];
  let pausedReason: PausedReason | null = null;
  let nextWakeAt: Date | undefined;
  let recurring: ReturnType<typeof planRecurringWake> | undefined;
  let wakeReason: "wake" | "steer" | "event" | undefined;
  let fingerprint: string | null = null;
  let activity = "Working";
  let openedBlockerId: string | null = null;
  let blockerDraft: {
    kind: "input" | "secret" | "connection" | "tool" | "approval";
    title: string;
    detail: string;
    payload: Record<string, unknown>;
  } | null = null;

  // Done on a side task cannot finish the assignment. Re-evaluate
  // remaining work against the open card under the settlement lock.
  const workStatus = cycle.pendingTaskId && report.status === "done" ? "continue" : report.status;
  switch (workStatus) {
    case "continue":
    case "wait":
    case "done": {
      failures = 0;
      if (workStatus === "done" && !mission.schedule) {
        target = "completed";
        activity = "Completed";
        break;
      }
      if (workStatus === "continue") {
        fingerprint = computeReportFingerprint(report);
        // Compare with the immediately previous processed report: a `wait` or
        // `blocked` cycle in between breaks the "consecutive continues" run.
        // Query by event type instead of scanning the newest 2,000 rows,
        // which retention can outlive.
        const previous = await getLatestMissionEvent(
          mission.id,
          "report_processed",
        );
        const previousStall = previous?.payload.stallCount;
        const same =
          previous?.payload.status === "continue" &&
          previous.payload.fingerprint === fingerprint;
        stallCount = same
          ? (typeof previousStall === "number"
              ? previousStall
              : mission.stallCount) + 1
          : 1;
        if (stallCount >= 3) {
          target = "paused";
          pausedReason = "stalled";
          activity = pauseActivity("stalled");
          break;
        }
      }

      if (mission.schedule) {
        recurring = planRecurringWake(
          { ...mission, schedule: mission.schedule }, { ...report, status: workStatus }, cycle.startedAt, now,
        );
        nextWakeAt = recurring.nextWakeAt;
      } else {
        const fallback = report.status === "wait" ? WAIT_FALLBACK_MINUTES : 0;
        nextWakeAt = computeWake({
          now,
          wakeAt: report.wake_at
            ? new Date(report.wake_at)
            : new Date(now.getTime() + fallback * 60_000),
          lastCycleStart: mission.lastCycleStart ?? cycle.startedAt,
          minWakeMinutes: mission.minWakeMinutes,
          quietHours: mission.quietHours,
        }).at;
      }
      target = nextWakeAt <= now ? "queued" : "waiting";
      wakeReason = "wake";
      activity = target === "queued"
        ? "Continuing work"
        : `Waiting until ${nextWakeAt.toISOString()}`;
      break;
    }
    case "blocked": {
      const blocker = report.blocker;
      if (!blocker) {
        // The schema rejects this, but a stored legacy report could still be
        // read back; fail safe by queuing rather than creating an empty card.
        target = "queued";
        wakeReason = "wake";
        nextWakeAt = new Date(now.getTime() + WAIT_FALLBACK_MINUTES * 60_000);
        failures = 0;
        activity = "Queued after an empty blocked report";
        break;
      }
      const title = scrubText(
        blocker.title || "Mission needs you",
        secrets,
        200,
      );
      const detail = scrubText(blocker.detail, secrets, 4000);
      const reportPayload: Record<string, unknown> = {
        request: blocker.request,
        reportStatus: report.status,
        ...(blocker.task_id ? { taskId: blocker.task_id } : {}),
      };
      const payload = scrubValue(
        blocker.kind === "tool"
          ? await enrichToolPayload(mission, reportPayload)
          : blocker.kind === "approval"
            ? { ...reportPayload, ...readApprovalRequest(blocker.request) }
            : reportPayload,
        secrets,
      ) as Record<string, unknown>;
      blockerDraft = { kind: blocker.kind, title, detail, payload };
      target = "blocked";
      failures = 0;
      stallCount = 0;
      activity = `Needs you: ${title || "Input needed"}`;
      if (blocker.task_id && rankTasks(report.plan ?? []).some((row) => row.ready)) {
        if (mission.schedule) {
          recurring = planRecurringWake(
            { ...mission, schedule: mission.schedule }, { ...report, status: "continue" },
            cycle.startedAt, now,
          );
        }
        nextWakeAt = recurring?.nextWakeAt ?? computeWake({
          now, wakeAt: report.wake_at ? new Date(report.wake_at) : now,
          lastCycleStart: mission.lastCycleStart ?? cycle.startedAt,
          minWakeMinutes: mission.minWakeMinutes, quietHours: mission.quietHours,
        }).at;
        target = nextWakeAt <= now ? "queued" : "waiting";
        wakeReason = "wake";
        activity = "Other work can continue while you review";
      }
      break;
    }
    case "failed": {
      failures = mission.consecutiveFailures + 1;
      stallCount = 0;
      target = "queued";
      wakeReason = "wake";
      nextWakeAt = retryWake(mission, failures, now);
      activity = "Queued after a failed report";
      break;
    }
  }

  // A user pause recorded during the run wins for non-terminal targets. A
  // report that already completed/failed the mission is authoritative.
  if (
    input.pauseRequested &&
    (target === "queued" || target === "waiting" || target === "blocked")
  ) {
    target = "paused";
    pausedReason = "user";
    activity = pauseActivity("user");
  }
  // A user pause wins over opening a new card.
  if (target === "paused") blockerDraft = null;

  let settlementMessage: Omit<AddMissionMessageInput, "missionId">;
  if (recurring?.checkIn) {
    settlementMessage = {
      cycleId: cycle.id,
      role: "assistant",
      kind: "check_in",
      content: report.result?.trim() || [report.summary, report.next_step].filter(Boolean).join("\n\n"),
      metadata: { reportStatus: report.status, scheduledFor: mission.nextCheckInAt?.toISOString() },
    };
  } else if (workStatus === "done") {
    settlementMessage = {
      cycleId: cycle.id,
      role: "assistant",
      kind: "result",
      content: (report.result ?? report.summary).slice(0, 20_000),
      metadata: { reportStatus: report.status },
    };
  } else if (report.status === "failed") {
    settlementMessage = {
      cycleId: cycle.id,
      role: "system",
      kind: "system",
      content: `Cycle failed: ${report.summary}`.slice(0, 2000),
      metadata: { reportStatus: report.status },
    };
  } else {
    const summary = report.next_step
      ? `${report.summary}\n\nNext: ${report.next_step}`
      : report.summary;
    settlementMessage = {
      cycleId: cycle.id,
      role: "assistant",
      kind: "summary",
      content: summary.slice(0, CHAT_SUMMARY_CHARS),
      metadata: { reportStatus: report.status },
    };
  }

  // Settle the cycle BEFORE the mission transition: if the worker loses its
  // lease between the two, recovery sees a terminal cycle with a report and
  // queues the mission for reconciliation instead of leaving a `running`
  // cycle that would block every future claim.
  await finishMissionCycle(
    cycle.id,
    report.status === "failed" ? "failed" : "completed",
    report.status === "failed"
      ? { error: report.summary.slice(0, 1000) }
      : {},
  );

  const updated = await withTransaction(async (client) => {
    // Take the same row lock as steerMission before looking for messages
    // that arrived while the model was busy. Never bypass a blocker, pause,
    // failure backoff or the budget to answer a steer.
    const current = await getMission(mission.id, {}, client);
    if (!current || current.leaseOwner !== input.workerId) return null;
    const open = await getOpenMissionBlocker(mission.id, client);
    const stored = report.status === "failed" ? await getMissionCycle(cycle.id, client) : null;
    const review = stored ? reviewAfterFailure(cycle.id, stored.recoveryTools ?? [], failures)
      : pausedReason === "stalled" ? { id: randomUUID(), cycleId: cycle.id, reason: "stalled" as const, tools: [] } : null;
    if (current.spendingRequest) {
      target = "paused";
      pausedReason = input.pauseRequested ? "user" : "spending";
      nextWakeAt = undefined;
      wakeReason = undefined;
      blockerDraft = null;
      activity = pauseActivity(pausedReason);
    }
    if (open && (target === "completed" || target === "waiting" || target === "queued") &&
        report.status !== "failed" &&
        !rankTasks(report.plan ?? current.plan).some((row) => row.ready)) {
      // No idle polling and no terminal success while an answer is pending.
      target = "blocked";
      nextWakeAt = undefined;
      wakeReason = undefined;
      activity = `Needs you: ${open.title}`;
    }
    // Use the locked budget. A user may have topped up during this run.
    if (report.status !== "failed" &&
        (target === "waiting" || target === "completed" || target === "queued")) {
      const pending = await client.query(
        `SELECT id FROM mission_messages WHERE mission_id = $1 AND role = 'user'
         AND kind IN ('steer','message') AND consumed_at IS NULL LIMIT 1`,
        [mission.id],
      );
      if (pending.rows.length > 0) {
        target = input.pauseRequested ? "paused" : "queued";
        pausedReason = input.pauseRequested ? "user" : null;
        nextWakeAt = now;
        wakeReason = "steer";
        activity = input.pauseRequested ? pauseActivity("user") : "Queued for your message";
      }
    }
    if (report.status !== "failed" && (
      target === "completed" || target === "queued" || target === "waiting"
    ) && await hasPendingTriggerEvents(client, mission.id)) {
      const wake = eventWake(current, now);
      if (target === "completed" || !nextWakeAt || wake < nextWakeAt) {
        target = wake <= now ? "queued" : "waiting";
        nextWakeAt = wake;
        wakeReason = "event";
        activity = "New event received";
      }
    }
    if (!hasBudgetHeadroom(current) && (target === "queued" || target === "waiting")) {
      target = "paused";
      pausedReason = "budget";
      nextWakeAt = undefined;
      wakeReason = undefined;
      activity = pauseActivity("budget");
    }
    if (review) {
      target = "paused";
      pausedReason = review.reason === "stalled" ? "stalled" : "failures";
      activity = "Waiting for your recovery review";
    }
    if (current.takeover) {
      target = "paused";
      pausedReason = "user";
      activity = "You’re in control";
    }
    // Background progress belongs in Timeline. Always surface replies to
    // consumed user messages, including messages queued during a pause.
    let showMessage = !recurring || recurring.checkIn;
    if (!showMessage) {
      const replies = await client.query(
        `SELECT id FROM mission_messages WHERE mission_id = $1 AND cycle_id = $2
         AND role = 'user' AND consumed_at IS NOT NULL LIMIT 1`,
        [mission.id, cycle.id],
      );
      showMessage = replies.rows.length > 0;
    }
    const settled = await transitionMissionTx(client, {
      id: mission.id,
      expected: "running",
      to: target,
      leaseOwner: input.workerId,
      patch: {
        ...(pausedReason ? { pausedReason } : {}),
        ...(nextWakeAt ? { nextWakeAt } : {}),
        ...(wakeReason ? { wakeReason } : {}),
        ...(recurring ? {
          nextCheckInAt: recurring.nextCheckInAt,
          workWakeAt: recurring.workWakeAt,
          ...(recurring.checkIn ? { lastCheckInAt: now } : {}),
        } : {}),
        needsAttention: !!blockerDraft || !!open || (target === "paused"
          ? pausedReason !== "user"
          : target === "blocked" || target === "completed" ||
            !!recurring?.checkIn || (!!mission.schedule && current.needsAttention)),
        currentActivity: activity,
        currentActivityAt: now,
        lastActivityAt: now,
        lastReportAt: now,
        consecutiveFailures: failures,
        stallCount,
        ...(review ? { recoveryReview: review } : {}),
        ...(report.status === "failed" ? {} : { dossier, ...(report.plan ? { plan: report.plan } : {}) }),
      },
      // Title and summary commit with the transition and its marker, so the
      // report is either fully settled or not settled at all.
      ...(report.title && !mission.schedule ? { title: report.title } : {}),
      ...(blockerDraft
        ? {
            blocker: {
              cycleId: cycle.id,
              kind: blockerDraft.kind,
              title: blockerDraft.title,
              detail: blockerDraft.detail,
              payload: blockerDraft.payload,
            },
          }
        : {}),
      message: showMessage ? settlementMessage : undefined,
      // The idempotency marker commits atomically with the state it guards:
      // a crash can no longer leave the report applied but "unprocessed".
      events: [
        {
          type: "report_processed",
          cycleId: cycle.id,
          payload: {
            cycleId: cycle.id,
            status: workStatus,
            targetStatus: target,
            ...(cycle.pendingTaskId ? { pendingTaskId: cycle.pendingTaskId } : {}),
            ...(cycle.resumedFrom ? { resumedFrom: cycle.resumedFrom } : {}),
            taskChanges: describeTaskChanges(mission.plan, report.plan ?? []),
            ...(recurring ? {
              checkIn: recurring.checkIn,
              summary: report.summary.slice(0, CHAT_SUMMARY_CHARS),
              nextStep: report.next_step?.slice(0, CHAT_SUMMARY_CHARS),
              workWakeAt: recurring.workWakeAt?.toISOString() ?? null,
              nextCheckInAt: recurring.nextCheckInAt.toISOString(),
            } : {}),
            fingerprint,
            stallCount,
            failures,
            reconciled: input.reconciled,
            artifactCount: report.artifacts?.length ?? 0,
          },
        },
      ],
    });
    if (settled) {
      if (report.status !== "failed") await archiveMissionReport(client, cycle, report);
      // Durable settlement marker, independent of Timeline retention.
      await client.query("UPDATE mission_cycles SET recovery_resolved_at = now() WHERE id = $1", [cycle.id]);
      if (report.status === "failed" || current.spendingRequest) {
        await redeliverCycleMessagesTx(client, cycle.id);
      } else {
        await completeTriggerEvents(client, cycle.id);
      }
    }
    if (settled && blockerDraft) {
      await addMissionMessageTx(client, {
        missionId: mission.id,
        cycleId: cycle.id,
        role: "system",
        kind: "blocker",
        content: `${blockerDraft.title}
${blockerDraft.detail}`.slice(0, 2000),
      });
    }
    return settled;
  });
  if (!updated) {
    return { outcome: "lease_lost", status: report.status };
  }

  target = updated.status;
  pausedReason = updated.pausedReason;
  if (blockerDraft) {
    const open = await getOpenMissionBlocker(mission.id);
    openedBlockerId = open?.id ?? null;
  }

  // The command that asked for this pause is now safe to consume: the
  // lease-guarded transition above committed. Doing this before the
  // transition would drop the user's pause when a stale worker loses it.
  for (const command of input.pauseCommands) {
    await markMissionCommandApplied(command.id, {
      supersededByTransition: true,
    });
  }

  // Notification is best-effort and deduped by the transition that caused it;
  // it never changes the cycle outcome.
  if (blockerDraft) {
    await notifyMissionTransition({
      mission: updated,
      kind: "blocked",
      key: `blocked:${openedBlockerId ?? cycle.id}`,
    });
  } else if (target === "completed") {
    await notifyMissionTransition({
      mission: updated,
      kind: "completed",
      key: `completed:${cycle.id}`,
    });
  } else if (updated.recoveryReview) {
    await notifyMissionTransition({ mission: updated, kind: "blocked", key: `recovery:${updated.recoveryReview.id}` });
  } else if (target === "paused" && pausedReason !== "user") {
    await notifyMissionTransition({
      mission: updated,
      kind: "paused",
      key: `paused:${cycle.id}`,
      reason: pausedReason ? pauseEmailReason(pausedReason) : null,
    });
  }
  if (recurring?.checkIn && target !== "paused") {
    await notifyMissionTransition({
      mission: updated,
      kind: "check_in",
      key: `check_in:${mission.nextCheckInAt?.toISOString()}`,
    });
  }

  const outcome: RunOutcome =
    target === "completed"
      ? "completed"
      : target === "blocked"
        ? "blocked"
        : target === "paused"
          ? "paused"
          : target === "waiting"
            ? "waiting"
            : "queued";
  return { outcome, status: report.status };
}

/* ---------------------------------------------------------------------- */
/* Start-of-cycle command plane                                           */
/* ---------------------------------------------------------------------- */

interface StartCommandsResult {
  mission: Mission;
  halted: "stop" | "interrupt" | "pause" | "lease_lost" | null;
}

async function applyStartCommands(
  mission: Mission,
  workerId: string,
): Promise<StartCommandsResult> {
  let current = mission;
  const commands = await listPendingMissionCommands(mission.id);
  for (const command of commands) {
    if (current.status !== "running") break;
    switch (command.type) {
      case "pause": {
        // Transition first: a stale worker must not consume the command it
        // can no longer apply. The lease-guarded transition is the authority.
        const updated = await transitionMission({
          id: mission.id,
          expected: "running",
          to: "paused",
          leaseOwner: workerId,
          patch: {
            pausedReason: "user",
            needsAttention: false,
            currentActivity: pauseActivity("user"),
            lastActivityAt: new Date(),
          },
        });
        if (!updated) return { mission: current, halted: "lease_lost" };
        await markMissionCommandApplied(command.id, {
          supersededByTransition: true,
        });
        current = updated;
        await appendMissionEvent(mission.id, "mission_paused", {
          reason: "user",
          phase: "start",
        });
        return { mission: current, halted: "pause" };
      }
      case "stop": {
        const updated = await transitionMission({
          id: mission.id,
          expected: "running",
          to: "cancelled",
          leaseOwner: workerId,
          patch: {
            currentActivity: "Stopped by the user",
            lastActivityAt: new Date(),
          },
          cancelOpenBlocker: true,
          supersedePendingCommands: true,
        });
        if (!updated) return { mission: current, halted: "lease_lost" };
        await markMissionCommandApplied(command.id, {
          supersededByTransition: true,
        });
        current = updated;
        await appendMissionEvent(mission.id, "mission_stopped", {
          phase: "start",
        });
        return { mission: current, halted: "stop" };
      }
      case "interrupt": {
        const updated = await transitionMission({
          id: mission.id,
          expected: "running",
          to: "queued",
          leaseOwner: workerId,
          patch: {
            wakeReason: "steer",
            nextWakeAt: new Date(),
            needsAttention: false,
            currentActivity: "Interrupted by the user",
            lastActivityAt: new Date(),
          },
        });
        if (!updated) return { mission: current, halted: "lease_lost" };
        await markMissionCommandApplied(command.id);
        current = updated;
        await appendMissionEvent(mission.id, "cycle_interrupted", {
          reason: "interrupt",
          phase: "start",
        });
        return { mission: current, halted: current.status === "paused" ? "pause" : "interrupt" };
      }
      case "steer":
        await markMissionCommandApplied(command.id);
        break;
      default:
        await markMissionCommandSuperseded(
          command.id,
          "command is not executable in the running plane",
        );
    }
  }
  return { mission: current, halted: null };
}

/* ---------------------------------------------------------------------- */
/* Main entry point                                                       */
/* ---------------------------------------------------------------------- */

/**
 * Run one claimed mission cycle. The preflight steps (owner/agent checks,
 * gate, quota) run before the cycle's own error boundary; an unexpected
 * exception there must not leave the claimed row `running` with a live lease
 * until TTL expiry. This wrapper pauses such a claim and frees the lease so
 * the worker can pick it up again immediately.
 */
export async function runMission(
  claimed: Mission,
  options: RunMissionOptions,
  deps: RunMissionDeps = {},
): Promise<RunMissionResult> {
  try {
    return await runMissionInner(claimed, options, deps);
  } catch (err) {
    const safeMessage = scrubText(
      err instanceof Error ? err.message : String(err),
      [],
      500,
    );
    logError("[missions] preflight failed", new Error(safeMessage), {
      missionId: claimed.id.slice(0, 64),
    });
    try {
      const current = await getMission(claimed.id);
      if (
        current &&
        current.status === "running" &&
        current.leaseOwner === options.workerId
      ) {
        const paused = await pauseRunningMission(current, "error", {
          workerId: options.workerId,
          detail: safeMessage || "The mission could not start its cycle.",
        });
        if (paused) {
          return {
            missionId: claimed.id,
            cycleId: null,
            outcome: "paused",
          };
        }
      }
    } catch (cleanupErr) {
      logWarn("[missions] preflight cleanup failed", cleanupErr, {
        missionId: claimed.id.slice(0, 64),
      });
    }
    // Best-effort release so recovery does not have to wait out the TTL.
    await releaseMissionLease(claimed.id, options.workerId).catch(() => undefined);
    return { missionId: claimed.id, cycleId: null, outcome: "lease_lost" };
  }
}

async function settleSpendingRequest(
  mission: Mission,
  cycle: MissionCycle,
  input: Pick<ProcessReportInput, "now" | "workerId" | "redactValues">,
): Promise<RunMissionResult | null> {
  if (!mission.spendingPolicy) return null;
  const current = await getMission(mission.id);
  if (!current?.spendingRequest) return null;
  if (current.leaseOwner !== input.workerId) {
    return { missionId: mission.id, cycleId: cycle.id, outcome: "lease_lost" };
  }
  const commands = await listPendingMissionCommands(mission.id);
  const stop = commands.find((command) => command.type === "stop" || command.type === "interrupt");
  if (stop?.type === "stop" || stop?.type === "interrupt") {
    return settleInterrupted(current, cycle, stop.type, [stop], input.workerId);
  }
  const saved = await getMissionCycle(cycle.id);
  const parsed = missionReportSchema.safeParse(saved?.report);
  const pauseCommands = commands.filter((command) => command.type === "pause");
  if (parsed.success) {
    const result = await processReport({
      ...input, mission: current, cycle, cycleId: cycle.id, report: parsed.data,
      pauseRequested: pauseCommands.length > 0, pauseCommands, reconciled: false,
    });
    return { missionId: mission.id, cycleId: cycle.id, outcome: result.outcome };
  }
  // Earlier operations in this cycle may have succeeded. Preserve steers
  // and force the next run to verify external state before repeating work.
  await finishMissionCycle(cycle.id, "interrupted", { uncertain: true, error: "Mission spending limit reached" });
  await redeliverCycleMessages(cycle.id);
  const review = reviewAfterFailure(cycle.id, (await getMissionCycle(cycle.id))?.recoveryTools ?? [], 0);
  if (review) await discardMissionCycleReport(cycle.id);
  const paused = await pauseRunningMission(current, pauseCommands.length ? "user" : "spending", {
    workerId: input.workerId, cycleId: cycle.id, recoveryReview: review,
  });
  return { missionId: mission.id, cycleId: cycle.id, outcome: paused ? "paused" : "lease_lost" };
}

async function runMissionInner(
  claimed: Mission,
  options: RunMissionOptions,
  deps: RunMissionDeps = {},
): Promise<RunMissionResult> {
  const now = deps.now ?? (() => new Date());
  const runner = deps.runner;
  if (!runner) {
    throw new Error("runMission requires a runner (deps.runner)");
  }
  const loadAgentEntry = deps.loadAgentEntry ?? getAgent;
  const checkGate = deps.checkGate ?? checkBuilderRunGate;
  const consumeQuota = deps.consumeQuota ?? consumeBuilderRunQuota;
  const resolveAgent =
    deps.resolveAgent ??
    (async (
      user: RequestUser, agentId: string, requireMissionToolPolicy?: boolean, requireMissionSpending?: boolean,
    ) => {
      const agents = await getAgentsForUser(user, { requireMissionToolPolicy, requireMissionSpending, requireMissionRecovery: true });
      return agents[agentId] ?? null;
    });

  let mission = await getMission(claimed.id);
  if (!mission) {
    return { missionId: claimed.id, cycleId: null, outcome: "skipped", reason: "mission_missing" };
  }
  if (mission.status !== "running" || mission.leaseOwner !== options.workerId) {
    return { missionId: mission.id, cycleId: null, outcome: "lease_lost" };
  }

  // 1. Apply commands that arrived while the mission was idle/queued.
  const start = await applyStartCommands(mission, options.workerId);
  mission = start.mission;
  if (start.halted) {
    return {
      missionId: mission.id,
      cycleId: null,
      outcome:
        start.halted === "lease_lost"
          ? "lease_lost"
          : start.halted === "stop"
            ? "cancelled"
            : start.halted === "interrupt"
              ? "interrupted"
              : "paused",
    };
  }

  // 2. Owner + agent revalidation.
  const owner = await resolveMissionOwner(mission);
  if (!owner) {
    const paused = await pauseRunningMission(mission, "owner_unavailable", {
      workerId: options.workerId,
      detail: "The mission launcher is no longer a member of this workspace.",
    });
    return {
      missionId: mission.id,
      cycleId: null,
      outcome: paused ? "paused" : "lease_lost",
    };
  }
  if (owner.changed) {
    await refreshMissionOwnerSnapshot(mission.id, {
      name: owner.user.name,
      email: owner.user.email,
      role: owner.user.role,
    });
    mission = {
      ...mission,
      userName: owner.user.name,
      userEmail: owner.user.email,
      userRole: owner.user.role,
    };
  }

  const agentEntry = await loadAgentEntry(mission.agentId, mission.orgId);
  if (!agentEntry) {
    const failed = await failRunningMission(mission, {
      workerId: options.workerId,
      detail:
        "The mission's agent was deleted. Recreate the agent, then retry the mission.",
    });
    return {
      missionId: mission.id,
      cycleId: null,
      outcome: failed ? "failed" : "lease_lost",
    };
  }
  if (agentEntry.origin !== "builder" || !agentEntry.remoteAgentId) {
    const paused = await pauseRunningMission(mission, "agent_config", {
      workerId: options.workerId,
      detail:
        "The mission's agent is no longer a builder agent. Open the agent builder and save it again.",
    });
    return {
      missionId: mission.id,
      cycleId: null,
      outcome: paused ? "paused" : "lease_lost",
    };
  }

  // 3. A report that landed before a crash is authoritative: reconcile it
  //    instead of running the model again (§8.5). This does not spend budget.
  const latest = await getLatestMissionCycle(mission.id);
  // The cycle whose report needs reconciling is the most recent one that
  // HAS a report — not necessarily the highest seq. A later cycle can have
  // been interrupted without one (e.g. it started after a crash and died
  // too), while its predecessor's late report is still the authority
  // (plan §8.5).
  const reported = await getLatestReportedCycle(mission.id);
  if (
    reported &&
    isTerminalCycle(reported.status) &&
    !reported.recoveryResolvedAt &&
    !(await wasReportProcessed(mission.id, reported.id))
  ) {
    const parsed = missionReportSchema.safeParse(reported.report);
    if (parsed.success) {
      const result = await processReport({
        mission,
        cycle: reported,
        report: parsed.data,
        now: now(),
        cycleId: reported.id,
        workerId: options.workerId,
        pauseRequested: false,
        pauseCommands: [],
        redactValues: [],
        reconciled: true,
      });
      return {
        missionId: mission.id,
        cycleId: reported.id,
        outcome: result.outcome === "lease_lost" ? "lease_lost" : "reconciled",
      };
    }
  }

  if (mission.spendingRequest) {
    const paused = await pauseRunningMission(mission, "spending", { workerId: options.workerId });
    return { missionId: mission.id, cycleId: null, outcome: paused ? "paused" : "lease_lost" };
  }

  const parked = await getWaitingApprovalCycle(mission.id);
  const pending = await getOpenMissionBlocker(mission.id);
  const resumeCycle = pending ? null : parked;
  if (pending && (typeof pending.payload.taskId !== "number" ||
      !rankTasks(mission.plan).some((row) => row.ready))) {
    return waitForOwnerRequest(mission.id, options.workerId);
  }

  // 4. Budget. An approval resume is another model run and is charged when it
  //    actually starts (below).
  if (!hasBudgetHeadroom(mission)) {
    const paused = await pauseRunningMission(mission, "budget", {
      workerId: options.workerId,
      cycleId: resumeCycle?.id,
    });
    return {
      missionId: mission.id,
      cycleId: null,
      outcome: paused ? "paused" : "lease_lost",
    };
  }

  // 5. Builder gate (plan/billing/credentials/connectors).
  const resolution: BuilderRunResolution = await checkGate(
    owner.user,
    mission.agentId,
  );
  const gate = planGateOutcome(resolution);
  if (gate.action === "pause") {
    const paused = await pauseRunningMission(mission, gate.reason, {
      workerId: options.workerId,
      cycleId: resumeCycle?.id ?? null,
      detail: gate.detail,
    });
    return {
      missionId: mission.id,
      cycleId: null,
      outcome: paused ? "paused" : "lease_lost",
    };
  }
  if (gate.action === "blocker") {
    // Never replace an open request if a global prerequisite becomes
    // unavailable. Re-run the gate once the original request is answered.
    if (pending) return waitForOwnerRequest(mission.id, options.workerId);
    const blocked = await blockRunningMission(
      mission,
      resumeCycle?.id ?? null,
      gate.blocker,
      options.workerId,
    );
    return {
      missionId: mission.id,
      cycleId: null,
      outcome: blocked ? "blocked" : "lease_lost",
    };
  }

  if (resolution.platformKeyRun) {
    const quota = await consumeQuota(owner.user, resolution.platformKeyRun);
    if (quota) {
      const paused = await pauseRunningMission(mission, "quota", {
        workerId: options.workerId,
        cycleId: resumeCycle?.id ?? null,
        detail: "The platform-key daily quota is exhausted.",
      });
      return {
        missionId: mission.id,
        cycleId: null,
        outcome: paused ? "paused" : "lease_lost",
      };
    }
  }

  const riskTools = options.limits?.riskTools ?? MISSION_RISK_TOOLS;
  const secretValues = resolution.contextItems
    .filter((item) => item.secret !== false)
    .map((item) => item.value)
    .filter((value) => value.length >= 4);
  const timeoutMs =
    options.limits?.timeoutMs ?? mission.cycleTimeoutMinutes * 60_000;
  const stopGraceMs =
    options.limits?.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const commandPollMs =
    options.limits?.commandPollMs ?? options.commandPollMs;

  let cycle: MissionCycle;
  let inputMessages: Message[];
  let runId: string;

  try {
    if (resumeCycle) {
      const decision = await readApprovalDecision(mission.id, resumeCycle.id);
      if (!decision) {
        // No decision is durably recorded. Never resume a paused run on a
        // guess: settle the cycle and let the failure path requeue it.
        await resumeWaitingApprovalCycle(resumeCycle.id, randomUUID());
        return await recordCycleFailure(
          mission,
          resumeCycle,
          "The approval decision was missing; the paused run was not resumed.",
          secretValues,
          options.workerId,
        );
      }
      runId = randomUUID();
      const resume = { missionId: mission.id, workerId: options.workerId, runId };
      // Agno matches the original toolCallId across the session. When
      // other work intervened, append the continuation to the journal
      // instead of making an older cycle authoritative over newer work.
      const resumed = latest?.id === resumeCycle.id
        ? await resumeMissionCycleForApproval({ ...resume, cycleId: resumeCycle.id })
        : await createMissionCycle({
            ...resume, resumeFrom: resumeCycle.id, platformKeyRun: resolution.platformKeyRun,
          });
      cycle = resumed.cycle;
      mission = resumed.mission;
      const calls = decision.calls ?? [{ toolCallId: decision.toolCallId, action: decision.action }];
      const policy = mission.toolPolicy;
      const withdrawn = !!policy && calls.some(({ action }) =>
        !action || missionToolDecision(policy, action) === "deny");
      const decisionContent = decision.accepted && !withdrawn
        ? JSON.stringify({ accepted: true })
        : JSON.stringify({
            accepted: false,
            ...(withdrawn ? { note: "The mission's current permissions deny this tool request." }
              : decision.note ? { note: decision.note } : {}),
          });
      inputMessages = calls.map(({ toolCallId }) => ({
        id: randomUUID(),
        role: "tool" as const,
        toolCallId,
        content: decisionContent,
      }));
    } else {
      runId = randomUUID();
      const created = await createMissionCycle({
        missionId: mission.id,
        workerId: options.workerId,
        runId,
        platformKeyRun: resolution.platformKeyRun,
      });
      cycle = created.cycle;
      mission = created.mission;
      // createMissionCycle resets the mission's wake reason; the cycle carries
      // the trigger the prompt must render.
      const promptMission: Mission = {
        ...mission,
        wakeReason: created.cycle.wakeReason,
        lastCycleStart: created.cycle.startedAt,
      };
      const latestMessage = created.messages.at(-1)?.content.slice(0, 400);
      const firstTask = rankTasks(mission.plan, cycle.startedAt.getTime()).find((row) => row.ready)?.task.step;
      const memoryQuery = [
        latestMessage, firstTask, mission.dossier.lastReport?.nextStep, mission.goal,
      ].filter(Boolean).join(" ").slice(0, 1800);
      const memoryMissionId = mission.id;
      const memories = await searchMissionMemory(memoryMissionId, memoryQuery).catch((err: unknown) => {
        logWarn("[missions] automatic memory lookup failed", err, { missionId: memoryMissionId });
        return [];
      });
      const prompt = renderCyclePrompt({
        mission: promptMission,
        memories,
        messages: created.messages,
        triggerEvents: created.triggerEvents,
        openBlocker: created.openBlocker,
        pendingTaskId: created.cycle.pendingTaskId,
        checkInHistory: created.checkInHistory,
        previousCycle: latest
          ? { status: latest.status, uncertain: latest.uncertain }
          : null,
        now: now(),
        scheduledFor: claimed.nextWakeAt,
        redactValues: secretValues,
      });
      inputMessages = [
        { id: randomUUID(), role: "user", content: prompt },
      ];
    }
  } catch (err) {
    if (err instanceof MissionLeaseLostError) {
      return { missionId: mission.id, cycleId: null, outcome: "lease_lost" };
    }
    if (err instanceof MissionTakeoverRequestedError) {
      const paused = await pauseRunningMission(mission, "user", { workerId: options.workerId });
      return { missionId: mission.id, cycleId: null, outcome: paused ? "paused" : "lease_lost" };
    }
    if (err instanceof MissionBudgetExhaustedError) {
      const paused = await pauseRunningMission(mission, "budget", {
        workerId: options.workerId,
        cycleId: resumeCycle?.id ?? null,
      });
      return {
        missionId: mission.id,
        cycleId: null,
        outcome: paused ? "paused" : "lease_lost",
      };
    }
    if (err instanceof MissionCycleInFlightError) {
      if (parked) {
        // The decision arrived after preflight but before cycle creation.
        // Never interrupt the paused call. Reclaim to read the decision.
        const queued = await transitionMission({
          id: mission.id, expected: "running", to: "queued", leaseOwner: options.workerId,
        });
        return { missionId: mission.id, cycleId: null, outcome: queued ? "queued" : "lease_lost" };
      }
      if (latest) {
        return await retryAfterThreadLock(mission, latest, options.workerId);
      }
      const requeued = await transitionMission({
        id: mission.id,
        expected: "running",
        to: "queued",
        leaseOwner: options.workerId,
        patch: {
          wakeReason: "wake",
          nextWakeAt: new Date(Date.now() + THREAD_RUNNING_RETRY_MS),
          currentActivity: "Waiting for the previous cycle to settle",
          lastActivityAt: new Date(),
        },
      });
      if (!requeued) {
        return { missionId: mission.id, cycleId: null, outcome: "lease_lost" };
      }
      return {
        missionId: mission.id,
        cycleId: null,
        outcome: "queued",
        reason: "cycle_in_flight",
      };
    }
    const safeMessage = scrubText(
      err instanceof Error ? err.message : String(err),
      secretValues,
    );
    logError("[missions] could not start the cycle", new Error(safeMessage), {
      missionId: mission.id.slice(0, 64),
    });
    const paused = await pauseRunningMission(mission, "error", {
      workerId: options.workerId,
      detail: safeMessage,
    });
    return {
      missionId: mission.id,
      cycleId: null,
      outcome: paused ? "paused" : "lease_lost",
    };
  }

  // 6. Callback token + reserved mission context. The token is a context item
  //    delivered through ALS, never part of the persisted RunAgentInput.
  const tokenInput = {
    missionId: mission.id,
    cycleId: cycle.id,
    orgId: mission.orgId,
    userId: mission.userId,
    ttlSeconds: (mission.cycleTimeoutMinutes + 15) * 60,
  };
  let token: string;
  try {
    token = createMissionCallbackToken({ ...tokenInput, runId, allowMissionTools: true });
  } catch (err) {
    return await recordCycleFailure(
      mission,
      cycle,
      err instanceof Error ? err.message : String(err),
      secretValues,
      options.workerId,
    );
  }

  secretValues.push(token);
  const requireToolPolicy = !!mission.toolPolicy;
  const requireSpending = !!mission.spendingPolicy;
  const legacyRiskTools = requireToolPolicy || requireSpending ? [] : riskTools;
  const memorySecretKeys = resolution.contextItems
    .filter((item) => item.secret !== false && item.value.length >= 4)
    .map((item) => item.description);
  const missionContext = {
    recovery_mode: "normal",
    mission_id: mission.id,
    cycle_id: cycle.id,
    approval_mode: mission.approvalMode,
    risk_tools: riskTools,
    ...(mission.toolPolicy ? { tool_policy: mission.toolPolicy } : {}),
    ...(mission.spendingPolicy ? {
      spending_enabled: true,
      spending_tool_names: mission.spendingPolicy.tools.map((tool) => tool.name),
    } : {}),
    ...(memorySecretKeys.length ? { memory_secret_keys: memorySecretKeys } : {}),
    ...(cycle.pendingTaskId ? { independent_work: true } : {}),
  };
  const contextItems = [
    ...resolution.contextItems,
    { description: MISSION_CONTEXT_KEY, value: JSON.stringify(missionContext) },
    { description: MISSION_CALLBACK_TOKEN_KEY, value: token },
  ];
  const reservedDepKeys = [
    ...resolution.reservedDepKeys,
    MISSION_CONTEXT_KEY,
    MISSION_CALLBACK_TOKEN_KEY,
  ];

  const agent = await resolveAgent(owner.user, mission.agentId, requireToolPolicy, requireSpending);
  if (!agent) {
    return await recordCycleFailure(
      mission,
      cycle,
      "The agent is unavailable to this workspace (builder platform disabled or misconfigured).",
      secretValues,
      options.workerId,
    );
  }

  const input: RunAgentInput = {
    threadId: mission.threadId,
    runId: cycle.runId ?? runId,
    messages: inputMessages,
    tools: [],
    context: [],
    state: {},
  };

  const journal = new MissionEventJournal(mission.id, cycle.id);
  // Live activity is a best-effort, ordered side channel for the Chat/header
  // spinner. The lease guard in updateMissionActivity makes a late write a
  // no-op after the cycle settles, so it can never overwrite the final state.
  // A stable, non-null reference for closures: `mission` is reassigned as the
  // cycle advances, and TypeScript does not preserve a `let`'s narrowing
  // inside a captured callback.
  const cycleMission: Mission = mission;
  const activityMissionId = cycleMission.id;
  let activityChain: Promise<void> = Promise.resolve();
  let lastReportedActivity: string | null = null;
  const setActivity = (activity: string): void => {
    if (activity === lastReportedActivity) return;
    lastReportedActivity = activity;
    activityChain = activityChain
      .then(() =>
        updateMissionActivity(
          activityMissionId,
          {
            currentActivity: activity,
            currentActivityAt: new Date(),
            lastActivityAt: new Date(),
          },
          { leaseOwner: options.workerId },
        ),
      )
      .catch((err: unknown) => {
        logWarn("[missions] mission activity update failed", err, {
          missionId: activityMissionId.slice(0, 64),
        });
      });
  };
  let leaseLost = false;
  let holdLease = false;
  const settleUserStop = async (
    reason: "stop" | "interrupt", commands: MissionCommand[], truncated = false,
  ): Promise<RunMissionResult> => {
    await journal.close();
    if (reason === "interrupt" && truncated && (await getMission(cycleMission.id))?.takeover) {
      // Keep the lease when the runner ignores cancellation. Recovery hands
      // control over after expiry, with the last tool outcome marked uncertain.
      holdLease = true;
      try {
        await finishMissionCycle(cycle.id, "interrupted", {
          error: "The run did not stop within the grace window during takeover",
          uncertain: true,
        });
        await discardMissionCycleReport(cycle.id);
        await redeliverCycleMessages(cycle.id);
      } catch (err) {
        logWarn("[missions] could not record an interrupted takeover", err, { missionId: cycleMission.id });
      }
      return { missionId: cycleMission.id, cycleId: cycle.id, outcome: "uncertain" };
    }
    return settleInterrupted(cycleMission, cycle, reason, commands, options.workerId);
  };
  let abortCurrent: ((reason: AttemptStopReason) => void) | null = null;

  const heartbeat: LeaseHeartbeatHandle = startLeaseHeartbeat({
    missionId: mission.id,
    workerId: options.workerId,
    ttlMs: options.leaseTtlMs,
    intervalMs: options.heartbeatMs,
    onLost: () => {
      leaseLost = true;
      abortCurrent?.("lease_lost");
    },
    onError: (err) => {
      logWarn("[missions] lease heartbeat failed", err, {
        missionId: cycleMission.id.slice(0, 64),
      });
    },
  });
  const onShutdown = (): void => {
    abortCurrent?.("shutdown");
  };
  options.signal?.addEventListener("abort", onShutdown, { once: true });
  if (options.signal?.aborted) onShutdown();

  setActivity("Thinking…");
  try {
    const attempt = await runWithRunnerContext(
      owner.user,
      contextItems,
      reservedDepKeys,
      () =>
        runAttempt({
          runner,
          agent,
          input,
          mission: cycleMission,
          cycle,
          ownerId: owner.user.id,
          timeoutMs,
          commandPollMs,
          stopGraceMs,
          riskTools: legacyRiskTools,
          redactValues: secretValues,
          journal,
          onActivity: setActivity,
          signal: options.signal,
          onAbortReady: (abort) => {
            abortCurrent = abort;
          },
        }),
    );

    if (leaseLost) {
      return { missionId: mission.id, cycleId: cycle.id, outcome: "lease_lost" };
    }

    // Stop/Interrupt wins over a late report: the user explicitly ended this
    // cycle. Mark the command applied before the terminal transition
    // supersedes remaining pending rows.
    if (attempt.stopReason === "stop" || attempt.stopReason === "interrupt") {
      return await settleUserStop(attempt.stopReason, attempt.stopCommands, attempt.truncated);
    }
    if (attempt.stopReason === "shutdown" || options.signal?.aborted) {
      return await settleInterrupted(
        mission,
        cycle,
        "shutdown",
        attempt.stopCommands,
        options.workerId,
      );
    }
    if (attempt.stopReason === "lease_lost") {
      return { missionId: mission.id, cycleId: cycle.id, outcome: "lease_lost" };
    }

    if (attempt.timedOut) {
      if (attempt.truncated) {
        // The runner did not tear down in the grace window: mark the cycle
        // uncertain and HOLD the lease so recovery owns it — releasing under
        // a run that may still write is worse than waiting for expiry.
        await finishMissionCycle(cycle.id, "interrupted", {
          error: "Cycle timed out and did not stop within the grace window",
          uncertain: true,
        });
        await redeliverCycleMessages(cycle.id);
        await journal.close();
        holdLease = true;
        return {
          missionId: mission.id,
          cycleId: cycle.id,
          outcome: "uncertain",
        };
      }
      await journal.close();
      return await recordCycleFailure(
        mission,
        cycle,
        `Cycle timed out after ${Math.round(timeoutMs / 60_000)} minute(s).`,
        secretValues,
        options.workerId,
        { timedOut: true },
      );
    }

    const spendingPause = await settleSpendingRequest(mission, cycle, {
      now: now(), workerId: options.workerId, redactValues: secretValues,
    });
    if (spendingPause) return spendingPause;

    if (attempt.runError) {
      if (attempt.runError === "Thread already running") {
        await journal.close();
        return await retryAfterThreadLock(mission, cycle, options.workerId);
      }
      await journal.close();
      return await recordCycleFailure(
        mission,
        cycle,
        attempt.runError,
        secretValues,
        options.workerId,
        { agentUnavailable: attempt.agentUnavailable },
      );
    }

    // 7. Read the stored report. The callback is the only writer.
    let stored = await getMissionCycle(cycle.id);
    let report = stored?.report
      ? missionReportSchema.safeParse(stored.report)
      : null;
    let approvalPause = attempt.approvalPause;
    let pauseRequested = attempt.pauseRequested;
    let pauseCommands = attempt.pauseCommands;

    // 8. One corrective retry within the same cycle attempt: no budget
    //    increment and no second platform-key charge.
    if (!report?.success && !approvalPause && !stored?.recoveryTools?.length) {
      const retryRunId = randomUUID();
      const retryToken = createMissionCallbackToken({ ...tokenInput, runId: retryRunId });
      secretValues.push(retryToken);
      const retryContext = [
        ...resolution.contextItems,
        { description: MISSION_CONTEXT_KEY, value: JSON.stringify({ ...missionContext, recovery_mode: "report_only" }) },
        { description: MISSION_CALLBACK_TOKEN_KEY, value: retryToken },
      ];
      await updateCycleRunId(cycle.id, retryRunId);
      cycle = { ...cycle, runId: retryRunId };
      const retryInput: RunAgentInput = {
        ...input,
        runId: retryRunId,
        messages: [
          {
            id: randomUUID(),
            role: "user",
            content:
              "You ended without mission_report. Call it now with the required fields; do no new work.",
          },
        ],
      };
      setActivity("Finishing the cycle…");
      const retry = await runWithRunnerContext(
        owner.user,
        retryContext,
        reservedDepKeys,
        () =>
          runAttempt({
            runner,
            agent,
            input: retryInput,
            mission: cycleMission,
            cycle,
            ownerId: owner.user.id,
            timeoutMs,
            commandPollMs,
            stopGraceMs,
            riskTools: legacyRiskTools,
            redactValues: secretValues,
            journal,
            onActivity: setActivity,
            signal: options.signal,
            onAbortReady: (abort) => {
              abortCurrent = abort;
            },
          }),
      );
      if (leaseLost) {
        return { missionId: mission.id, cycleId: cycle.id, outcome: "lease_lost" };
      }
      if (retry.stopReason === "stop" || retry.stopReason === "interrupt") {
        return await settleUserStop(retry.stopReason, [...attempt.stopCommands, ...retry.stopCommands], retry.truncated);
      }
      if (retry.stopReason === "shutdown" || options.signal?.aborted) {
        return await settleInterrupted(
          mission,
          cycle,
          "shutdown",
          retry.stopCommands,
          options.workerId,
        );
      }
      if (retry.timedOut) {
        if (retry.truncated) {
          // Same rule as the first attempt: the runner ignored stop and may
          // still write, so mark the cycle uncertain and hold the lease for
          // recovery instead of releasing it under a live run.
          await finishMissionCycle(cycle.id, "interrupted", {
            error:
              "The corrective report retry timed out and did not stop within the grace window",
            uncertain: true,
          });
          await redeliverCycleMessages(cycle.id);
          await journal.close();
          holdLease = true;
          return {
            missionId: mission.id,
            cycleId: cycle.id,
            outcome: "uncertain",
          };
        }
        await journal.close();
        return await recordCycleFailure(
          mission,
          cycle,
          "The corrective report retry timed out.",
          secretValues,
          options.workerId,
          { timedOut: true },
        );
      }
      const retrySpendingPause = await settleSpendingRequest(mission, cycle, {
        now: now(), workerId: options.workerId, redactValues: secretValues,
      });
      if (retrySpendingPause) return retrySpendingPause;
      if (retry.runError) {
        await journal.close();
        return await recordCycleFailure(
          mission,
          cycle,
          retry.runError,
          secretValues,
          options.workerId,
          { agentUnavailable: retry.agentUnavailable },
        );
      }
      approvalPause = retry.approvalPause;
      pauseRequested = pauseRequested || retry.pauseRequested;
      pauseCommands = [...pauseCommands, ...retry.pauseCommands];
      stored = await getMissionCycle(cycle.id);
      report = stored?.report
        ? missionReportSchema.safeParse(stored.report)
        : null;
    }

    // 9. Final boundary command sweep: stop/interrupt/pause arriving just
    //     after the last poll must still be honored.
    const boundary = await listPendingMissionCommands(mission.id);
    for (const command of boundary) {
      if (command.type === "stop" || command.type === "interrupt") {
        const outcome = await settleInterrupted(
          mission,
          cycle,
          command.type,
          [command],
          options.workerId,
        );
        await journal.close();
        return outcome;
      }
      if (command.type === "pause") {
        pauseRequested = true;
        if (!pauseCommands.some((c) => c.id === command.id)) {
          pauseCommands.push(command);
        }
      }
    }

    // 10. A tool-level approval pause is durable: keep the cycle
    //    waiting_approval and open one approval card.
    if (approvalPause && (!report?.success || requireToolPolicy || requireSpending)) {
      if (cycle.pendingTaskId) {
        // Defensive fallback for an older dispatcher that still exposes
        // guarded tools. Never replace the original card or resume this call.
        await journal.close();
        return recordCycleFailure(mission, cycle,
          "Another action requires approval while a request is pending.", secretValues, options.workerId);
      }
      const action = scrubText(approvalPause.action, secretValues, 160);
      const detail = scrubText(
        approvalPause.risk ?? `The agent wants to run ${action} and is waiting for your approval.`,
        secretValues, 4000,
      );
      const args = scrubValue(approvalPause.args, secretValues);
      // Reserve space for the IDs and names used to resume the exact calls.
      const argumentsOmitted = approvalPause.calls !== undefined && serializedBytes(args ?? null) > 2200;
      const blocked = await blockRunningMission(
        mission,
        cycle.id,
        {
          kind: "approval",
          title: `Approve ${action}`,
          detail,
          payload: {
            action,
            ...(argumentsOmitted ? { argumentsOmitted: true } : args !== undefined ? { args } : {}),
            toolCallId: approvalPause.toolCallId,
            ...(approvalPause.calls ? { toolCalls: approvalPause.calls.map(({ action, toolCallId }) => ({
              action, toolCallId,
            })) } : {}),
            pauseType: "confirmation",
          },
        },
        options.workerId,
        resumeCycle ? undefined : approvalTask(mission.plan, cycle.startedAt.getTime()),
        pauseRequested,
      );
      if (blocked) {
        for (const command of pauseCommands) {
          await markMissionCommandApplied(command.id, { supersededByTransition: true });
        }
      }
      await journal.close();
      if (!blocked) {
        // The lease moved while the cycle was settling: leave the approval
        // decision to the new owner/recovery rather than reporting a pause
        // nobody can resolve.
        return {
          missionId: mission.id,
          cycleId: cycle.id,
          outcome: "lease_lost",
        };
      }
      return {
        missionId: mission.id,
        cycleId: cycle.id,
        outcome: blocked.status === "paused" ? "paused" : "waiting_approval",
      };
    }

    if (!report?.success) {
      await journal.close();
      return await recordCycleFailure(
        mission,
        cycle,
        "The agent ended without a valid mission_report.",
        secretValues,
        options.workerId,
      );
    }

    // Re-check the lease before the terminal status write. The report is
    // durable; a lost lease means recovery/another worker settles it.
    const current = await getMission(mission.id);
    if (
      !current ||
      current.status !== "running" ||
      current.leaseOwner !== options.workerId
    ) {
      return { missionId: mission.id, cycleId: cycle.id, outcome: "lease_lost" };
    }
    mission = current;

    const processed = await processReport({
      mission,
      cycle,
      report: report.data,
      now: now(),
      cycleId: cycle.id,
      workerId: options.workerId,
      pauseRequested,
      pauseCommands,
      redactValues: secretValues,
      reconciled: false,
    });
    await journal.close();
    return {
      missionId: mission.id,
      cycleId: cycle.id,
      outcome: processed.outcome,
    };
  } catch (err) {
    // A lost lease is not a mission failure: the new owner/recovery settles
    // the cycle. Everything else settles the cycle and requeues/pauses.
    if (leaseLost || err instanceof MissionLeaseLostError) {
      return { missionId: mission.id, cycleId: cycle.id, outcome: "lease_lost" };
    }
    if (
      err instanceof MissionBudgetExhaustedError ||
      err instanceof MissionCycleInFlightError
    ) {
      const reason = err.message;
      const interrupted = await finishMissionCycle(cycle.id, "interrupted", { error: reason });
      if (interrupted) await redeliverCycleMessages(cycle.id);
      const requeued = await transitionMission({
        id: mission.id,
        expected: "running",
        to: "queued",
        leaseOwner: options.workerId,
        patch: {
          wakeReason: "wake",
          nextWakeAt: new Date(Date.now() + THREAD_RUNNING_RETRY_MS),
          currentActivity: "Waiting for the previous cycle to settle",
          lastActivityAt: new Date(),
        },
      });
      if (!requeued) {
        return { missionId: mission.id, cycleId: cycle.id, outcome: "lease_lost" };
      }
      return {
        missionId: mission.id,
        cycleId: cycle.id,
        outcome: "queued",
        reason: "cycle_in_flight",
      };
    }
    const safeMessage = scrubText(
      err instanceof Error ? err.message : String(err),
      secretValues,
    );
    logError("[missions] cycle failed with an unexpected error", new Error(safeMessage), {
      missionId: mission.id.slice(0, 64),
      cycleId: cycle.id.slice(0, 64),
    });
    await journal.close();
    return await recordCycleFailure(
      mission,
      cycle,
      safeMessage,
      secretValues,
      options.workerId,
    );
  } finally {
    // Always flush the journal, including the early lease-lost returns that
    // skip the explicit close on their path. Closing twice is a no-op.
    await journal.close();
    options.signal?.removeEventListener("abort", onShutdown);
    await heartbeat.stop();
    // Release is owner-scoped: after a lost lease (or a new claim) it is a
    // no-op, while an expired-but-still-owned lease is freed immediately
    // instead of waiting out recovery. The timeout-uncertain path holds it.
    if (!holdLease) await releaseMissionLease(mission.id, options.workerId);
  }
}

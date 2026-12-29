import type { PublicMissionEvent } from "@/lib/missions/public";
import { humanizeToolName } from "@/lib/tools/format";

/**
 * Presentation helpers for the Timeline tab. The payloads are owner-visible
 * journal rows, not public data — but a tool call can still carry a value the
 * user pasted as a credential, so everything rendered here goes through a
 * recursive key/embedded-JSON redaction and a size cap before it reaches the
 * DOM.
 */

const SECRET_KEY_PATTERN =
  /(secret|token|password|passwd|api[-_]?key|authorization|cookie|credential|private[-_]?key)/i;

const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_STRING_CHARS = 2_000;
const MAX_PAYLOAD_JSON_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 240;

/**
 * Tool args/results reach the journal as JSON *strings*, so key redaction on
 * the outer object cannot see the credential inside them. When the string is
 * not parseable JSON (node truncation, a Python dict, a cut payload), scrub
 * quoted or unquoted `key: value` / `key=value` assignments; the value runs
 * to the end of the clause so `Authorization: Bearer <token>` loses the whole
 * credential. The server has already scrubbed known secret values, so this is
 * defense in depth.
 */
const SECRET_ASSIGNMENT_PATTERN =
  /(^|[^\w])(["']?(?:secret|token|password|passwd|api[-_]?key|authorization|cookie|credential|private[-_]?key)[\w-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\n,;}]+)/gi;

function redactString(value: string, depth: number): string {
  const trimmed = value.trim();
  let redacted = value;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      redacted = JSON.stringify(redactEventPayload(parsed, depth + 1));
    } catch {
      // Not JSON — fall through to inline assignment scrubbing.
    }
  }
  if (redacted === value) {
    redacted = value.replace(SECRET_ASSIGNMENT_PATTERN, "$1$2[redacted]");
  }
  return redacted.length > MAX_STRING_CHARS
    ? `${redacted.slice(0, MAX_STRING_CHARS)}…`
    : redacted;
}

export function redactEventPayload(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[truncated]";
  if (typeof value === "string") {
    return redactString(value, depth);
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => redactEventPayload(item, depth + 1));
    return value.length > MAX_ARRAY_ITEMS
      ? [...items, `…${value.length - MAX_ARRAY_ITEMS} more`]
      : items;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      out[key] = SECRET_KEY_PATTERN.test(key)
        ? "[redacted]"
        : redactEventPayload(item, depth + 1);
    }
    return out;
  }
  return value;
}

export function formatEventPayload(event: PublicMissionEvent): string {
  try {
    const json = JSON.stringify(redactEventPayload(event.payload), null, 2);
    if (!json) return "{}";
    return json.length > MAX_PAYLOAD_JSON_CHARS
      ? `${json.slice(0, MAX_PAYLOAD_JSON_CHARS)}\n…truncated`
      : json;
  } catch {
    return "[unserializable payload]";
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function truncate(value: string): string {
  return value.length > MAX_SUMMARY_CHARS
    ? `${value.slice(0, MAX_SUMMARY_CHARS)}…`
    : value;
}

const EVENT_LABELS: Record<string, string> = {
  tools_unavailable: "Tools unavailable",
  mission_created: "Mission created",
  cycle_started: "Work session started",
  tool_call: "Tool call",
  tool_result: "Tool result",
  run_finished: "Run finished",
  run_error: "Run error",
  report_received: "Report received",
  report_processed: "Agent reported progress",
  mission_paused: "Mission paused",
  mission_stopped: "Mission stopped",
  mission_completed: "Mission completed",
  cycle_interrupted: "Work session interrupted",
  cycle_failed: "Work session failed",
  cycle_timed_out: "Work session timed out",
  cycle_retry_scheduled: "Retry scheduled",
  free_model_retry_scheduled: "Free model retry scheduled",
  blocker_opened: "Blocker opened",
  blocker_resolved: "Blocker resolved",
  approval_requested: "Approval requested",
  approval_resolved: "Approval resolved",
  trigger_received: "Incoming event",
  artifact_saved: "Artifact saved",
  alert_posted: "Important update posted",
  takeover_requested: "Owner requested control",
  takeover_started: "Owner took control",
  mission_handed_back: "Owner handed control back",
  recovery_needs_owner: "Recovery review requested",
  recovery_reviewed: "Owner reviewed recovery",
  notification_sent: "Notification sent",
};

const CYCLE_START_LABELS: Partial<Record<string, string>> = {
  create: "Mission started",
  reopen: "Mission reopened",
  wake: "Scheduled work started",
  steer: "Work started after a message",
  event: "Work started after an incoming event",
  retry: "Retry started",
  approval_resolved: "Work started after an approval decision",
  blocker_resolved: "Work started after a request was resolved",
};

export function missionEventLabel(
  type: string,
  payload: Record<string, unknown> = {},
): string {
  const base =
    EVENT_LABELS[type] ??
    `${type.charAt(0).toUpperCase()}${type.slice(1).replace(/_/g, " ")}`;
  if (type === "cycle_started") {
    const wakeReason = typeof payload.wakeReason === "string" ? payload.wakeReason : "";
    return Object.hasOwn(CYCLE_START_LABELS, wakeReason) ? CYCLE_START_LABELS[wakeReason] ?? base : base;
  }
  if (type === "report_processed" && payload.targetStatus === "completed") return "Mission completed";
  if (type === "report_processed" && payload.checkIn === true) return "Scheduled check-in";
  if (type === "tool_call") {
    const name = text(payload.name);
    return name ? `${base} — ${name}` : base;
  }
  if (type === "approval_resolved" && typeof payload.accepted === "boolean") {
    return payload.accepted ? "Approved" : "Denied";
  }
  return base;
}

export function missionEventSummary(event: PublicMissionEvent): string | null {
  const payload = redactEventPayload(event.payload) as Record<string, unknown>;
  const value = (() => {
    switch (event.type) {
      case "tool_call":
        return text(payload.args) ?? text(payload.toolCallId);
      case "tool_result":
        return text(payload.content);
      case "run_error":
        return text(payload.message);
      case "cycle_failed":
      case "cycle_timed_out":
        return text(payload.error);
      case "trigger_received":
        return text(payload.eventType);
      case "report_received":
      case "report_processed":
        return [text(payload.summary) ?? text(payload.status), text(payload.taskChanges)]
          .filter(Boolean).join(" · ");
      case "mission_paused":
        return text(payload.detail) ?? text(payload.reason);
      case "cycle_interrupted":
        return text(payload.reason);
      case "blocker_opened":
      case "approval_requested":
        return text(payload.title);
      case "approval_resolved":
        return text(payload.action);
      case "mission_created":
        return payload.maxCycles !== undefined
          ? `${String(payload.maxCycles)} cycles`
          : null;
      default:
        return null;
    }
  })();
  return value ? truncate(value) : null;
}

/** Cycle id → the agent-visible cycle number, read from `cycle_started`. */
export function cycleSeqMap(
  events: PublicMissionEvent[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "cycle_started" || !event.cycleId) continue;
    const seq = event.payload.seq;
    if (typeof seq === "number") map.set(event.cycleId, seq);
  }
  return map;
}

export interface TimelineGroup {
  cycleId: string | null;
  label: string;
  entries: TimelineEntry[];
  technical: PublicMissionEvent[];
}

export interface TimelineTool {
  calls: PublicMissionEvent[];
  approvals: PublicMissionEvent[];
  result?: PublicMissionEvent;
}

export interface TimelineEntry {
  event: PublicMissionEvent;
  tool?: TimelineTool;
}

function baseToolName(name: unknown): string {
  return text(name)?.replace(/__[0-9a-f]{20}$/, "") ?? "";
}

export function timelineToolName(event: PublicMissionEvent): string {
  return humanizeToolName(baseToolName(event.payload.name)) || "Tool call";
}

/** Only plain text is shown on the row. Structured results stay expandable. */
export function timelineToolResult(result: PublicMissionEvent): string | null {
  const content = text(result.payload.content);
  if (!content || content.startsWith("{") || content.startsWith("[")) return null;
  if (!content.startsWith('"')) return missionEventSummary(result);
  try {
    const value: unknown = JSON.parse(content);
    const redacted = text(redactEventPayload(value));
    return redacted ? truncate(redacted) : null;
  } catch {
    return null;
  }
}

export function timelineToolRecords(tool: TimelineTool): PublicMissionEvent[] {
  return [...tool.calls, ...tool.approvals, ...(tool.result ? [tool.result] : [])]
    .sort((a, b) => a.id - b.id);
}

type ToolEntry = TimelineEntry & { tool: TimelineTool };

/** Match explicit call IDs first. Older journal entries only carry an action
 *  name. Use it when exactly one call fits the same approval window. */
function toolsForApproval(approval: PublicMissionEvent, tools: ToolEntry[], before: number): ToolEntry[] {
  const deciding = approval.type === "approval_resolved";
  if (deciding && approval.payload.toolLevel !== true) return [];
  const candidates = tools.filter(({ event, tool }) =>
    event.id < before && (!tool.result || tool.result.id > approval.id) &&
    (!deciding || !tool.approvals.some((entry) => entry.type === "approval_resolved")),
  );
  const ids = approval.payload.toolCallIds;
  if (Array.isArray(ids) && ids.length > 0) {
    return ids.flatMap((id: unknown) => {
      const matching = candidates.filter(({ event }) => event.payload.toolCallId === id);
      const started = matching.filter(({ event }) => event.id < approval.id);
      return started.length === 1 ? started : matching.length === 1 ? matching : [];
    });
  }

  const action = baseToolName(deciding
    ? approval.payload.action
    : text(approval.payload.title)?.replace(/^Approve /, ""));
  const matching = candidates.filter(({ event }) =>
    action && baseToolName(event.payload.name) === action && (!deciding || event.id < approval.id),
  );
  return matching.length === 1 ? matching : [];
}

function cycleTimeline(events: PublicMissionEvent[]): Pick<TimelineGroup, "entries" | "technical"> {
  const entries: TimelineEntry[] = [];
  const tools: ToolEntry[] = [];
  const pending = new Map<string, TimelineTool>();
  const approvals: PublicMissionEvent[] = [];
  const technical = new Set<number>();
  const reported = events.some((event) => event.type === "report_processed");

  for (const event of events) {
    if (event.type === "run_finished" || event.type === "report_received") {
      technical.add(event.id);
      continue;
    }

    const id = event.cycleId ? text(event.payload.toolCallId) : null;
    const tool = id ? pending.get(id) : undefined;
    if (event.type === "tool_call" && event.cycleId) {
      if (tool) {
        tool.calls.push(event);
      } else {
        const entry = { event, tool: { calls: [event], approvals: [] } };
        entries.push(entry);
        tools.push(entry);
        if (id) pending.set(id, entry.tool);
      }
    } else if (event.type === "tool_result" && id && tool) {
      tool.result = event;
      pending.delete(id);
    } else {
      entries.push({ event });
      if (event.type === "approval_requested" || event.type === "approval_resolved") {
        approvals.push(event);
      }
    }
  }

  const attachedApprovals = new Set<number>();
  for (const [index, approval] of approvals.entries()) {
    const matched = toolsForApproval(approval, tools, approvals[index + 1]?.id ?? Infinity);
    for (const { tool } of matched) tool.approvals.push(approval);
    if (matched.length) attachedApprovals.add(approval.id);
  }

  if (reported) {
    for (const { event, tool } of tools) {
      if (event.payload.name === "mission_report" && tool.approvals.length === 0) {
        for (const record of timelineToolRecords(tool)) technical.add(record.id);
      }
    }
  }
  return {
    entries: entries.filter(({ event }) => !attachedApprovals.has(event.id) && !technical.has(event.id)),
    technical: events.filter((event) => technical.has(event.id)),
  };
}

/** Newest cycles first, with the events within each cycle in journal order. */
export function groupTimeline(events: PublicMissionEvent[]): TimelineGroup[] {
  const seqs = cycleSeqMap(events);
  const cycles = new Map<string, PublicMissionEvent[]>();
  const groups: PublicMissionEvent[][] = [];
  let missionEvents: PublicMissionEvent[] | undefined;
  for (const event of [...events].sort((a, b) => a.id - b.id)) {
    // Keep mission-wide events near when they happened, including after a run.
    if (!event.cycleId) {
      if (!missionEvents) {
        missionEvents = [];
        groups.push(missionEvents);
      }
      missionEvents.push(event);
      continue;
    }
    missionEvents = undefined;
    const cycle = cycles.get(event.cycleId);
    if (cycle) cycle.push(event);
    else {
      const started = [event];
      cycles.set(event.cycleId, started);
      groups.push(started);
    }
  }
  return groups.reverse().map((records) => {
    const cycleId = records[0].cycleId;
    const seq = cycleId ? seqs.get(cycleId) : undefined;
    return {
      cycleId,
      label: cycleId ? seq === undefined ? "Work session" : `Work session ${seq}` : "Mission",
      ...cycleTimeline(records),
    };
  });
}

/** Dot color for a journal row; failures and pauses stand out. */
export function missionEventToneClass(type: string): string {
  if (type.includes("failed") || type.includes("error") || type.includes("timed_out")) {
    return "bg-red-500";
  }
  if (type.includes("paused") || type.includes("blocker") || type.includes("approval")) {
    return "bg-amber-500";
  }
  if (type.includes("completed") || type === "run_finished") {
    return "bg-emerald-500";
  }
  if (type.startsWith("tool_")) return "bg-sky-500";
  return "bg-zinc-400";
}

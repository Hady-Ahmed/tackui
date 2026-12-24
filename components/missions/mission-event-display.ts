import type { PublicMissionEvent } from "@/lib/missions/public";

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
  cycle_started: "Cycle started",
  tool_call: "Tool call",
  tool_result: "Tool result",
  run_finished: "Run finished",
  run_error: "Run error",
  report_received: "Report received",
  report_processed: "Report processed",
  mission_paused: "Mission paused",
  mission_stopped: "Mission stopped",
  mission_completed: "Mission completed",
  cycle_interrupted: "Cycle interrupted",
  cycle_failed: "Cycle failed",
  cycle_timed_out: "Cycle timed out",
  cycle_retry_scheduled: "Cycle retry scheduled",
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

export function missionEventLabel(
  type: string,
  payload: Record<string, unknown> = {},
): string {
  const base =
    EVENT_LABELS[type] ??
    `${type.charAt(0).toUpperCase()}${type.slice(1).replace(/_/g, " ")}`;
  if (type === "report_processed" && typeof payload.checkIn === "boolean") {
    return payload.checkIn ? "Scheduled check-in" : "Background work";
  }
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
      case "cycle_started":
        return text(payload.wakeReason);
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
}

export interface TimelineEntry {
  event: PublicMissionEvent;
  calls?: PublicMissionEvent[];
}

/**
 * Match calls to results in journal order. A resumed approval can emit the
 * same call again before its result. Keep both records in that disclosure.
 * Call IDs can be reused across cycles or after a result has arrived.
 */
function pairToolEvents(ordered: PublicMissionEvent[]) {
  const pending = new Map<string, PublicMissionEvent[]>();
  const callsByResult = new Map<number, PublicMissionEvent[]>();
  const pairedCalls = new Set<number>();
  for (let index = ordered.length - 1; index >= 0; index--) {
    const event = ordered[index];
    if (event.type !== "tool_call" && event.type !== "tool_result") continue;
    const callId = event.payload.toolCallId;
    if (!event.cycleId || typeof callId !== "string" || !callId.trim()) continue;
    const key = JSON.stringify([event.cycleId, callId]);
    const calls = pending.get(key);

    if (event.type === "tool_call") {
      if (calls) calls.push(event);
      else pending.set(key, [event]);
    } else if (calls) {
      callsByResult.set(event.id, calls);
      for (const call of calls) pairedCalls.add(call.id);
      pending.delete(key);
    }
  }
  return { callsByResult, pairedCalls };
}

/** Group rows newest first. Combined tool rows appear at the result's position. */
export function groupTimeline(events: PublicMissionEvent[]): TimelineGroup[] {
  const seqs = cycleSeqMap(events);
  const ordered = [...events].sort((a, b) => b.id - a.id);
  const { callsByResult, pairedCalls } = pairToolEvents(ordered);
  const groups: TimelineGroup[] = [];
  for (const event of ordered) {
    if (pairedCalls.has(event.id)) continue;
    const entry = { event, calls: callsByResult.get(event.id) };
    const last = groups.at(-1);
    if (last && last.cycleId === event.cycleId) {
      last.entries.push(entry);
      continue;
    }
    const seq = event.cycleId ? seqs.get(event.cycleId) : undefined;
    groups.push({
      cycleId: event.cycleId,
      label: event.cycleId
        ? seq !== undefined
          ? `Cycle ${seq}`
          : "Cycle"
        : "Mission",
      entries: [entry],
    });
  }
  return groups;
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

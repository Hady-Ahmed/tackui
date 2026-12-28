import {
  AgentRunner,
  finalizeRunEvents,
  type AgentRunnerConnectRequest,
  type AgentRunnerIsRunningRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
  type LocalThreadEndpointRecord,
} from "@copilotkit/runtime/v2";
import { Observable, ReplaySubject, Subscription } from "rxjs";
import {
  AbstractAgent,
  BaseEvent,
  EventType,
  RunAgentInput,
  RunStartedEvent,
  compactEvents,
} from "@ag-ui/client";
import type { Message, RunFinishedEvent, ToolCallResultEvent } from "@ag-ui/core";
import { query, withTransaction } from "@/lib/db/pg";
import { attachmentId, attachmentReferences } from "@/lib/attachments/parts";
import { expireThreadAttachments, retainChatAttachments } from "@/lib/attachments/store";
import { withKeyedLock } from "@/lib/db/keyed-lock";
import { TEXT_LIMIT, logError } from "@/lib/log/error";
import { getReservedDepKeys, getRunContextItems, getRunnerUser } from "@/lib/auth/request-context";
import { AGENT_ATTACHMENT_TOO_LARGE_MESSAGE, GENERIC_RUN_FAILURE_MESSAGE, MODEL_API_KEY_REJECTED, MODEL_API_KEY_REJECTED_MESSAGE, authorActionableRunFailureMessage, isModelApiKeyRejection } from "./run-failure-copy";
import { approvalDecisionEvents, isApprovalDecisionEvent, stripAgentApprovalEvents, withoutApprovalMessages } from "./chat-approval";

interface AgentRunRecord {
  id: number;
  thread_id: string;
  run_id: string;
  parent_run_id: string | null;
  events: BaseEvent[];
  input: RunAgentInput;
  created_at: Date;
  version: number;
}

interface ActiveConnectionContext {
  subject: ReplaySubject<BaseEvent>;
  agent?: AbstractAgent;
  runSubject?: ReplaySubject<BaseEvent>;
  currentEvents?: BaseEvent[];
  stopRequested?: boolean;
  /** This run's id — lets connect() detect "replay already covers this run". */
  runId?: string;
  /**
   * Set by deleteThread when the thread was deleted while this run was
   * still in flight. The run's persistence window (storeRun +
   * captureThreadData) checks this and skips writing: without it, the
   * finishing run would resurrect the deleted thread — fresh agent_runs,
   * thread_messages and thread_metadata rows (plus a re-seeded sidebar
   * cache) containing only the in-flight run's data, silently undoing
   * the deletion. The flag dies with the connection object at teardown,
   * so a later run on a re-created thread (same id) persists normally.
   *
   * First line of defense only: it covers runs whose connection was
   * already registered when deleteThread read the map. A run that
   * registers after that read never sees the flag — the deleted_threads
   * tombstone (committed atomically with the delete) is the DB-level
   * backstop those runs hit at their persistence window and at the
   * startRun gate.
   */
  threadDeleted?: boolean;
  /**
   * The prev-run bridge subscription created in startRun when a
   * predecessor's connection still sat in ACTIVE_CONNECTIONS (its
   * subject is replayed into this run's stream). Lives in this run's
   * scope: teardownRun — the always-runs cleanup every exit path goes
   * through — disposes it, so a leaked observer can't keep receiving
   * the predecessor's events and holding its subject alive after this
   * run has ended.
   */
  prevBridge?: Subscription;
}

// Active connections for streaming events and stop support. Owned by this
// module (replaces the module-private ACTIVE_CONNECTIONS that was inaccessible
// in @copilotkit/sqlite-runner, which forced the old PersistentAgentRunner to
// reach into the parent's private `db` field via a TS escape hatch).
const ACTIVE_CONNECTIONS = new Map<string, ActiveConnectionContext>();

/**
 * Per-thread key serializing the two messageCache writers (#141): the
 * connect()'s read-through fetch+write and captureThreadData's write. The
 * fetch's statement snapshot can predate a run's capture commit while its
 * resolution lands after the capture's cache write — messages carry no
 * version, so there is no data-comparison guard; holding the lock across
 * fetch and write makes the capture's queued write land after any stale
 * set. Hold times are one fast SELECT — the keyed lock's 30s waiter
 * timeout is irrelevant here, and this is deliberately NOT the run-state
 * lock (that one is held for an entire run's duration; connect must never
 * contend with it).
 */
const msgCacheKey = (threadId: string): string => `pg-runner:msg-cache:${threadId}`;

const SCHEMA_VERSION = 1;

/**
 * How long a run_state row whose current_run_id has NO live
 * ACTIVE_CONNECTIONS entry must age before acquireRunState treats it as a
 * stale lock and steals it. A genuine holder registers its map entry
 * synchronously right after the acquire returns (no await in between), so
 * any map-absent row younger than this is a winner still mid-registration
 * in a concurrent race — not an orphan. The value only bounds how long a
 * transient release failure wedges the thread (teardownRun's release is
 * best-effort); it is not a run timeout.
 */
const STALE_LOCK_GRACE_MS = 10_000;

/**
 * How long a deleted_threads tombstone is kept. The tombstone gates runs
 * (startRun refuses the id; the persistence window skips writing), and a
 * run's persistence lands at most minutes after its thread was deleted —
 * the retention exists to bound the table, not to re-enable ids (thread
 * ids are client-generated UUIDs, so no legitimate flow re-creates a
 * deleted one). Pruned opportunistically inside deleteThread's
 * transaction: every delete sweeps rows older than this — no background
 * timer. The same transaction also clears run_state rows for tombstoned
 * ids (orphans a delete-vs-teardown race can leave behind; see #140).
 */
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Reserved context keys added to EVERY redaction/persistence set,
 * regardless of what the runner ALS holds. `mcp_connectors` is the org MCP
 * connector payload; `mission_context` and `mission_callback_token` are the
 * mission-scoped run identity + bearer callback token a mission cycle
 * injects. The mission pair MUST be here: a mission thread's worker can
 * persist a run outside the interactive gate's ALS scope (or after the ALS
 * list is lost), and a persisted callback token would be readable by any
 * browser replaying the thread's history. The gate's exact dep-key set is
 * additive on top.
 */
export const UNCONDITIONAL_RESERVED_DEP_KEYS = [
  "mcp_connectors",
  "composio_accounts",
  "mission_context",
  "mission_callback_token",
] as const;

/** The reserved set for the current run: the gate's exact dep keys (empty
 *  outside a runner ALS scope) plus the unconditional keys above. One helper
 *  so live-event redaction and storeRun can never drift apart. */
export function reservedDepKeysForRun(): Set<string> {
  const keys = [...getReservedDepKeys(), ...UNCONDITIONAL_RESERVED_DEP_KEYS];
  // Lower-cased: dep keys arrive through Python/TOML with no casing
  // guarantee, and the registry's client-side strip is case-insensitive.
  return new Set(keys.map((key) => key.toLowerCase()));
}

/**
 * Defense in depth against secret persistence: the AG-UI schema allows
 * events (and the stored run input) to carry the full request input,
 * whose `context` array is where the run gate INJECTS this run's
 * secrets (the model key, every tool dep key, mcp_connectors with org
 * connector URLs+tokens). Today the dispatcher persists an empty
 * context (verified against production-shaped data: zero reserved keys
 * across all stored runs) — but an upstream change could start echoing
 * it, and connect() replays stored events to browsers. Redact any
 * context item whose description/name is a reserved dep key before
 * persisting, so server-injected secrets can never reach `agent_runs`.
 * Non-reserved client context is the client's own data and survives.
 */
export function redactReservedContext<T extends object>(
  holder: T | undefined,
  reserved: ReadonlySet<string>,
): T | undefined {
  const context = (holder as { context?: unknown } | undefined)?.context;
  if (!holder || !Array.isArray(context)) return holder;
  const lowerReserved = new Set([...reserved].map((key) => key.toLowerCase()));
  const kept = context.filter((item) => {
    if (typeof item !== "object" || item === null) return true;
    const { description, name } = item as { description?: unknown; name?: unknown };
    return (
      !lowerReserved.has(String(description ?? "").toLowerCase()) &&
      !lowerReserved.has(String(name ?? "").toLowerCase())
    );
  });
  if (kept.length === context.length) return holder;
  return { ...holder, context: kept };
}

/**
 * Event-shaped variant: AG-UI events that carry an input embed it under
 * `input` (RUN_STARTED), so the holder is `event.input`. Returns the
 * original event object when there is nothing to redact.
 */
export function redactReservedEvent<E extends object>(
  event: E,
  reserved: ReadonlySet<string>,
): E {
  const input = (event as { input?: { context?: unknown } }).input;
  if (!input) return event;
  const safeInput = redactReservedContext(input, reserved);
  return safeInput === input ? event : { ...event, input: safeInput };
}

/**
 * Build a verifier-safe replay stream from raw persisted events:
 *
 * - RUN_ERROR events are removed (the documented replay filter — AG-UI's
 *   verifier locks on a replayed RUN_ERROR mid-stream, making failed-run
 *   threads permanently unreadable on reconnect). A RUN_ERROR is NOT a
 *   stray-drop boundary: `compactEvents` persists an errored run's
 *   buffered message/tool-call traffic AFTER the RUN_ERROR (it flushes
 *   unclosed sequences at stream end), so events following a RUN_ERROR in
 *   the record were, in real time, emitted BEFORE it — dropping
 *   "post-terminal" events there would erase the run's real partial
 *   history. The run simply stays open; the next RUN_STARTED (or a
 *   trailing terminator) closes its sequences and synthesizes the
 *   RUN_FINISHED.
 * - A run's history stops at its first surviving terminal event
 *   (RUN_FINISHED). Events the backend recorded after it (stray
 *   bookkeeping: a duplicate RUN_FINISHED, message/tool-call traffic
 *   trailing the terminator) are dropped, while the NEXT run's own
 *   RUN_STARTED is kept — multi-run histories (RUN_FINISHED → RUN_STARTED)
 *   are the normal shape, so the cut is scoped to the run that ended, not
 *   to the whole history. The verifier rejects every event except
 *   RUN_STARTED (and RUN_ERROR, which replay filters out) after a
 *   RUN_FINISHED ("The run has already finished with
 *   'RUN_FINISHED'. Start a new run with 'RUN_STARTED'."), so replaying
 *   strays would make the reconnect replay un-consumable.
 * - An unterminated run is closed with a synthetic RUN_FINISHED **only
 *   when a later RUN_STARTED follows it in the same history** — the next
 *   run's RUN_STARTED would otherwise trip the verifier ("Cannot send
 *   'RUN_STARTED' while a run is still active") and the whole connect
 *   replay would be rejected. Before the terminator, any message,
 *   tool-call, REASONING, or STEP sequence the errored run left open is
 *   CLOSED
 *   first: AG-UI requires a producer to close what it opened before
 *   RUN_FINISHED, and @copilotkit/shared's finalizeRunEvents deliberately
 *   skips closure when a RUN_ERROR is present (and tracks only
 *   TEXT_MESSAGE_* and TOOL_CALL_* — a REASONING_* sequence is never
 *   closed by it) — so persisted errored runs keep open sequences that a bare
 *   synthetic terminator would leave dangling (permanently-spinning tool
 *   calls on reconnect).
 * - A run left unterminated at the END of the history is left
 *   unresolved — UNLESS the caller is about to append a live bridge to
 *   the same verified stream (`opts.terminateTrailing`, set by
 *   startConnect when it will subscribe an in-flight run's subject after
 *   the replay): the bridge's first event is the new run's RUN_STARTED,
 *   and a producer must close what it opened before a new RUN_STARTED in
 *   the same stream. The bridge supplies the "later RUN_STARTED" the
 *   synthesis exists for — it just isn't in the persisted history list.
 * - Duplicate actives and stray terminators in the STEP_*,
 *   TEXT_MESSAGE_*, TOOL_CALL_* and REASONING_* lifecycles are DROPPED
 *   rather than replayed: a START for an id that is already active and a
 *   terminator for one that is not currently active (never started, or
 *   already closed) are each rejected outright by the @ag-ui/client
 *   verifier, so replaying either poisons the whole reconnect replay. A
 *   terminator whose id cannot be tracked is likewise rejected — but an
 *   event with a non-string id is NOT (the verifier tracks it under the
 *   raw key), so untrackable-id events pass through here and the drop
 *   for those rests on schema enforcement instead (the per-type event
 *   schemas require the id, and the client's enforceEvents boundary
 *   parses every event before it can be persisted — untrackable-id
 *   events never reach a persisted record). This is the complement of
 *   the closure rule above: missing terminators are synthesized for
 *   sequences the replay actually opened; invalid extras are dropped,
 *   never legalized by inventing a missing START (that would fabricate
 *   an open step/message). Closing an id frees it — a later START for the
 *   same id is kept, matching the verifier (which accepts a reopened id
 *   and resets all lifecycle state at each RUN_STARTED, as this builder
 *   does per run segment) — but only if the reopen does not contradict
 *   the id's recorded owner: the verifier remembers the subagentRunId
 *   tag the id's first START carried (its owner maps survive the id's
 *   close within a run and are reset only at a RUN_STARTED) and rejects
 *   a tagged reopen whose tag disagrees with it ("subagentRunId 'X' does
 *   not match the ... opener's subagent"), so the kept reopen paths drop
 *   such a START too; a reopen carrying no tag is verifier-accepted
 *   regardless of the recorded owner and stays kept. Mid-sequence traffic
 *   is gated on activeness the same way: a TEXT_MESSAGE_CONTENT or
 *   REASONING_MESSAGE_CONTENT for an id that is not currently active is
 *   verifier-rejected and dropped — without the gate a dropped reopen's
 *   delta survives and compactEvents re-emits the orphaned CONTENT after
 *   the run's RUN_FINISHED (a stray content cycle flushes as a leftover),
 *   re-poisoning the replay the START's drop just cleaned. Activeness is
 *   not the whole mid-sequence story (#343): every continuation and
 *   terminator the verifier checks — TEXT_MESSAGE_CONTENT/END,
 *   REASONING_MESSAGE_CONTENT/END, REASONING_END, ACTIVITY_DELTA,
 *   REASONING_ENCRYPTED_VALUE — carries the same owner check the STARTs
 *   run (the message being active is exactly what let a mismatched delta
 *   past an activeness-only gate), dropped on a defined-tag mismatch with
 *   the recorded owner; a mismatched-tag END drops WITHOUT freeing the
 *   id, because a rejected close has no effect. And the owner records are
 *   seeded, not only minted (#343): the verifier puts owners on record
 *   from a MESSAGES_SNAPSHOT (authoritatively — the reducer REPLACES each
 *   message, so the seed replaces recorded owners), from a RUN_STARTED's
 *   input.messages echo (non-authoritatively — history, seeding only ids
 *   nothing has claimed), and from every TOOL_CALL_RESULT's result
 *   message (unconditionally — a result is a creation event gated on
 *   nothing, and the newest mint wins); ACTIVITY_SNAPSHOT mints the
 *   activity owners (a replacing snapshot re-mints, replace:false does
 *   not), which is the owner source ACTIVITY_DELTA's check reads. A
 *   seeding event whose messages carry `subagentRunId: null` is
 *   verifier-rejected on the whole event: the MESSAGES_SNAPSHOT is
 *   dropped outright, while the RUN_STARTED's echo is repaired instead —
 *   dropping a RUN_STARTED would dissolve the run segment's structure —
 *   by stripping the null tags (the verifier's own event-level null
 *   tolerance reads a null as absent) so the messages seed as
 *   parent-owned. Deliberately unmirrored, per the #323 exemption: the
 *   TOOL_CALL_* owner checks (a START's parent-message and
 *   existing-owner checks, ARGS/END tag checks) stay out, so
 *   TOOL_CALL_START mints no owner, the msg.toolCalls half of the
 *   seeding has no bucket to land in, and a REASONING_ENCRYPTED_VALUE
 *   with subtype "tool-call" has no recorded owner to check against —
 *   those shapes pass un-gated. TOOL_CALL_* is
 *   the one asymmetry: a tool
 *   call's entry STAYS tracked after its TOOL_CALL_END
 *   (closeOpenSequences reads the recorded hasEnd/hasResult flags to
 *   synthesize the closures a record left missing), so "closed" is a
 *   recorded-flag state rather than a freed id — a duplicate
 *   TOOL_CALL_START for an already-tracked id is dropped whether the
 *   call is active or closed. Replaying the after-close duplicate would
 *   reset those recorded flags and make the terminator re-synthesize
 *   END/RESULT closures the replay already carried — never invent, and
 *   never silently reset recorded state (the verifier would accept the
 *   reopened id, but the fabricated second closure pair is invention all
 *   the same); the dropped reopen's own TOOL_CALL_ARGS/TOOL_CALL_END
 *   traffic is dropped with it by the stray rule, because an ARGS or END
 *   for an id that is not currently active is verifier-rejected and
 *   keeping either would re-poison the replay the START's drop just
 *   cleaned. TOOL_CALL_RESULT is the one event the verifier does NOT
 *   gate on activeness (it only registers the result's messageId — and
 *   mints that message's owner unconditionally, newest mint wins, #343),
 *   but a result is kept only for a tracked call or a call left pending
 *   by an approval interrupt. The mint happens BEFORE the stray
 *   drop, because the dropped event's owner record is exactly what gates
 *   the stream's later TEXT/REASONING tag checks. Message ids are keyed
 *   plainly; step
 *   state is
 *   keyed the way the verifier keys steps — per lane, by
 *   (subagentRunId, stepName) — so the same stepName may be open
 *   concurrently under the parent agent and a subagent without
 *   colliding, a STEP_FINISHED only closes its own lane's step ("A step
 *   must be finished by whoever started it"), and the synthesized
 *   closures in closeOpenSequences carry the originating lane's
 *   subagentRunId. Events without a subagentRunId — and with null, which
 *   the verifier's null-stripper removes — share the parent lane. Our
 *   own pipeline cannot emit any of these
 *   shapes (the CopilotKit runtime stream is conforming) — this protects
 *   replays of records written by non-conforming third-party backends or
 *   seeded by hand.
 *
 * The synthesized tool-call results carry status "error": for an errored
 * run that reads as failed, as intended. For a finished run whose record
 * left a tool call unended, the same synthesis is a repair — the run
 * succeeded, but the dangling call still needs a result before the
 * verifier will accept the terminator, so "error" is the conservative
 * placeholder.
 */
function buildReplayEvents(
  events: BaseEvent[],
  opts: { terminateTrailing?: boolean } = {},
): BaseEvent[] {
  const out: BaseEvent[] = [];
  let openRun: { threadId: string; runId: string } | null = null;
  // A RUN_STARTED has been seen — the history is inside/at a run. Events
  // before the first RUN_STARTED are pre-run bookkeeping (hand-seeded
  // history) and are never treated as strays.
  let runOpened = false;
  // The current run segment emitted its RUN_FINISHED. Everything recorded
  // after it is stray bookkeeping and is dropped until the next RUN_STARTED
  // (see the doc comment's terminal rule).
  let runFinished = false;
  const openMessageIds = new Set<string>();
  const openToolCalls = new Map<string, { hasEnd: boolean; hasResult: boolean }>();
  const pausedToolCalls = new Set<string>();
  // Open REASONING_* sequences. REASONING_START opens a reasoning block
  // identified by its messageId; REASONING_MESSAGE_START opens a reasoning
  // message INSIDE the block under its own messageId (the runtime's
  // THINKING_* → REASONING_* transformer gives the block and the message
  // different ids), so both ids must be tracked separately. Closure mirrors
  // the nesting: REASONING_MESSAGE_END for each open message, then
  // REASONING_END for each open block.
  const openReasoningMessages = new Set<string>();
  const openReasoningBlocks = new Set<string>();
  // Open STEP_* sequences, keyed per lane the way the verifier tracks
  // steps: (subagentRunId, stepName). A step groups a phase of a run — its
  // messages and tool calls — so in closeOpenSequences it is closed LAST,
  // after the inner sequences it wraps (see the closure-order note there).
  // Lane key: the subagentRunId string, or "" for the parent lane (events
  // without a subagentRunId, and with null — which the verifier's
  // null-stripper removes — both belong to the parent lane).
  const openSteps = new Map<string, Set<string>>();
  const stepLane = (subagentRunId: unknown): string =>
    typeof subagentRunId === "string" ? subagentRunId : "";
  // Owner tags for the reopen-able lifecycles, mirroring the verifier's
  // owner maps (#324): the subagentRunId tag the FIRST START for an id
  // carried, recorded at that START and kept across the id's close —
  // the verifier never overwrites it on a reopen and resets it only at
  // a RUN_STARTED (see the RUN_STARTED handling below). A kept reopen
  // START (the id is no longer active) whose event tag disagrees with
  // the recorded owner is verifier-rejected ("subagentRunId 'X' does
  // not match the ... opener's subagent") — dropped here instead of
  // poisoning the whole reconnect replay. Tag normalization: the
  // verifier strips a null subagentRunId before any check and an absent
  // tag is the parent lane, so anything but a string records as the
  // parent lane (undefined); the mismatch check only fires on a tag the
  // event actually carries — an untagged reopen is verifier-accepted
  // regardless of the recorded owner.
  const messageOwners = new Map<string, string | undefined>();
  // REASONING_* ids — the verifier registers both REASONING_START spans
  // and REASONING_MESSAGE_START messages in ONE reasoning owner map, so
  // one map here too.
  const reasoningOwners = new Map<string, string | undefined>();
  // ACTIVITY_* ids — the verifier keeps a third per-kind bucket for
  // activities (#343): ACTIVITY_SNAPSHOT mints the owner (a REPLACING
  // snapshot re-mints, replace:false does not) and ACTIVITY_DELTA's tag
  // check reads it. Activities have no close event and no activeness
  // set — the bucket is pure owner bookkeeping.
  const activityOwners = new Map<string, string | undefined>();
  const ownerTag = (subagentRunId: unknown): string | undefined =>
    typeof subagentRunId === "string" ? subagentRunId : undefined;
  // subagentTagError's verdict for one entity, mirrored (#324/#343): the
  // check fires only when a recorded owner exists (an undefined record
  // is the parent lane — as much an owner as a subagent) AND the event
  // actually carries a tag (an absent tag never disagrees) AND the tag
  // differs from the record. A mismatch means the event is
  // verifier-rejected ("subagentRunId 'X' does not match the ...'s
  // subagent") — the caller drops it.
  const tagMismatch = (
    owners: Map<string, string | undefined>,
    id: string,
    tag: string | undefined,
  ): boolean => owners.has(id) && tag !== undefined && tag !== owners.get(id);
  // The verifier seeds its owner maps from every message its state
  // carries — a MESSAGES_SNAPSHOT authoritatively (the reducer REPLACES
  // each message, so the seed replaces recorded owners), a RUN_STARTED's
  // input echo non-authoritatively (it is history, not a rewrite; it
  // seeds only ids nothing has claimed) — and from a TOOL_CALL_RESULT's
  // minted message unconditionally (newest mint wins). The bucket is
  // per role, exactly as in seedOwnersFromMessages: a reasoning-role
  // message's continuations are checked against the reasoning owners,
  // an activity-role one against the activity owners, everything else
  // (assistant/tool/user) against the message owners. Messages the
  // replay never saw a START for get an owner here too — a later START
  // for such an id is then a mismatch if its tag disagrees (#343). The
  // tool-call half of the seeding (msg.toolCalls → the verifier's
  // toolCall owners) has no replay counterpart: TOOL_CALL_* owner
  // tracking stays unmirrored per the #323 exemption, so the seed has no
  // bucket to land in — see the TOOL_CALL_* branch comments.
  const seedOwners = (rawMessages: unknown, authoritative: boolean): void => {
    if (!Array.isArray(rawMessages)) return;
    for (const msg of rawMessages) {
      if (!msg || typeof msg !== "object") continue;
      const m = msg as { id?: unknown; role?: unknown; subagentRunId?: unknown };
      if (typeof m.id !== "string") continue;
      // A null tag on a seeded message is verifier-rejected on the whole
      // event ("Cannot send a message ... with 'subagentRunId: null'");
      // the MESSAGES_SNAPSHOT / RUN_STARTED branches handle that before
      // seeding — dropped snapshot, stripped echo — so seeding itself
      // never sees one (an id-less message is skipped before the
      // verifier's null check too).
      const bucket =
        m.role === "reasoning"
          ? reasoningOwners
          : m.role === "activity"
            ? activityOwners
            : messageOwners;
      if (authoritative || !bucket.has(m.id)) {
        bucket.set(m.id, ownerTag(m.subagentRunId));
      }
    }
  };
  // A seeded message carrying `subagentRunId: null` — the one shape the
  // verifier rejects a seeding event on. Only messages WITH an id are
  // checked: the verifier skips id-less messages before its null check,
  // so an id-less null-tagged message is verifier-legal and passes
  // through unseeded.
  const seededNullTag = (rawMessages: unknown): boolean =>
    Array.isArray(rawMessages) &&
    rawMessages.some(
      (msg) =>
        !!msg &&
        typeof msg === "object" &&
        typeof (msg as { id?: unknown }).id === "string" &&
        (msg as { subagentRunId?: unknown }).subagentRunId === null,
    );

  const closeOpenSequences = (pendingTools?: ReadonlySet<string>): void => {
    // Closure order: inner sequences first — reasoning messages, then
    // reasoning blocks, then text messages, then tool calls — and the
    // outer STEP_* sequence last, mirroring the nesting (a step wraps a
    // phase of message/tool traffic). The @ag-ui/client 1.0.2 verifier
    // is order-agnostic here: it only rejects RUN_FINISHED when any of
    // its open sets — steps, text messages, tool calls, reasoning
    // blocks/messages, subagent spans — is non-empty (each with its own
    // error), and accepts a STEP_FINISHED for any step that was started. Closing the message/tool sequences
    // first also matters for compactEvents, which runs AFTER
    // buildReplayEvents in startConnect: it nests trailing events into
    // any still-open message/tool-call sequence, so a STEP_FINISHED
    // emitted before those closures would be re-emitted inside one —
    // flattening the step/message nesting the closure order encodes.
    for (const messageId of openReasoningMessages) {
      out.push({ type: EventType.REASONING_MESSAGE_END, messageId } as unknown as BaseEvent);
    }
    for (const messageId of openReasoningBlocks) {
      out.push({ type: EventType.REASONING_END, messageId } as unknown as BaseEvent);
    }
    for (const messageId of openMessageIds) {
      out.push({ type: EventType.TEXT_MESSAGE_END, messageId } as unknown as BaseEvent);
    }
    for (const [toolCallId, info] of openToolCalls) {
      if (!info.hasEnd) {
        out.push({ type: EventType.TOOL_CALL_END, toolCallId } as unknown as BaseEvent);
      }
      if (info.hasResult) continue;
      if (pendingTools?.has(toolCallId)) {
        pausedToolCalls.add(toolCallId);
      } else {
        out.push({
          type: EventType.TOOL_CALL_RESULT,
          toolCallId,
          messageId: `${toolCallId}-result`,
          role: "tool",
          content: JSON.stringify({
            status: "error",
            reason: "run_error",
            message: "The agent run failed. Please try again.",
          }),
        } as unknown as BaseEvent);
      }
    }
    for (const [lane, names] of openSteps) {
      for (const stepName of names) {
        // The closure carries the originating lane's subagentRunId — the
        // verifier requires a step to be finished by whoever started it,
        // so a parent-lane STEP_FINISHED would be rejected while the
        // subagent lane's step is the one still open.
        out.push(
          (lane
            ? { type: EventType.STEP_FINISHED, stepName, subagentRunId: lane }
            : { type: EventType.STEP_FINISHED, stepName }) as unknown as BaseEvent,
        );
      }
    }
    openReasoningMessages.clear();
    openReasoningBlocks.clear();
    openMessageIds.clear();
    openToolCalls.clear();
    openSteps.clear();
  };

  for (const event of events) {
    if (event.type === EventType.RUN_ERROR) {
      // Filtered from the replay stream — and deliberately NOT a
      // stray-drop boundary: compactEvents persists an errored run's
      // buffered message/tool-call traffic AFTER the RUN_ERROR (it
      // flushes unclosed sequences at stream end), so those events were
      // emitted BEFORE the error in real time. The run stays open: the
      // next RUN_STARTED (or a trailing terminator) closes its open
      // sequences and synthesizes the RUN_FINISHED the verifier requires.
      continue;
    }
    if (event.type === EventType.RUN_STARTED) {
      if (openRun) {
        closeOpenSequences();
        out.push(syntheticRunFinished(openRun));
      }
      runOpened = true;
      runFinished = false;
      // The verifier resets ALL of its replay state — its owner maps
      // included — when a new RUN_STARTED follows a finished or errored
      // run, so owner tags are per run segment here too: without the
      // reset, a tag recorded in an earlier segment would arbitrate this
      // segment's reopens against the wrong record.
      messageOwners.clear();
      reasoningOwners.clear();
      activityOwners.clear();
      // #343: the verifier seeds its owner maps from the RUN_STARTED
      // input echo (non-authoritatively — the echo is history the
      // reducer applies, not a rewrite, so it seeds only ids nothing has
      // claimed; the maps were just cleared for the run anyway). Without
      // the seed, a hand-seeded echo reopens later under a different tag
      // and that mismatched START is replayed into a verified stream.
      // A message in the echo carrying `subagentRunId: null` is
      // verifier-rejected on the whole RUN_STARTED (the verifier's
      // nested-message null rule, unlike its event-level tolerance
      // which reads a null `subagentRunId` as absent) — but dropping
      // the RUN_STARTED would dissolve the run segment's structure
      // (every event after it would read as pre-run bookkeeping), so
      // this is a deliberate replay-side legalization, not a mirror:
      // the null is stripped, the message seeds as parent-owned, and
      // the emitted echo carries the stripped messages so the verifier
      // sees a legal event. An id-less null-tagged message needs no
      // strip: the verifier skips id-less messages before its null
      // check, so the event stays legal as recorded.
      const runStarted = event as { input?: { messages?: unknown } };
      const echo = runStarted.input?.messages;
      if (Array.isArray(echo) && seededNullTag(echo)) {
        const stripped = echo.map((msg) => {
          if (
            !msg ||
            typeof msg !== "object" ||
            typeof (msg as { id?: unknown }).id !== "string" ||
            (msg as { subagentRunId?: unknown }).subagentRunId !== null
          ) {
            return msg;
          }
          const clean = { ...(msg as Record<string, unknown>) };
          delete clean.subagentRunId;
          return clean;
        });
        out.push({
          ...event,
          input: { ...(runStarted.input ?? {}), messages: stripped },
        } as unknown as BaseEvent);
        seedOwners(stripped, false);
      } else {
        out.push(event);
        seedOwners(echo, false);
      }
      const started = event as { threadId?: string; runId?: string };
      openRun =
        started.threadId && started.runId
          ? { threadId: started.threadId, runId: started.runId }
          : null;
      continue;
    }
    if (event.type === EventType.RUN_FINISHED) {
      const outcome = (event as RunFinishedEvent).outcome;
      const pendingTools = outcome?.type === "interrupt"
        ? new Set(outcome.interrupts.flatMap(({ toolCallId }) => toolCallId ? [toolCallId] : []))
        : undefined;
      if (openRun) {
        // Close anything the run left open before its terminator — a
        // no-op for well-formed runs (their sequences are already closed)
        // and a repair for records where open traffic precedes the
        // terminator.
        closeOpenSequences(pendingTools);
        out.push(event);
        openRun = null;
        openMessageIds.clear();
        openToolCalls.clear();
        openReasoningMessages.clear();
        openReasoningBlocks.clear();
        openSteps.clear();
        runFinished = true;
        continue;
      }
      // No open run: pre-run bookkeeping (history seeded before any
      // RUN_STARTED) and the terminal of a run whose RUN_STARTED carried
      // no ids are kept — both preserve prior behavior. A RUN_FINISHED
      // trailing an already-finished run is stray bookkeeping — dropped.
      if (!runFinished) {
        // Same shaping as the openRun branch: close whatever the id-less
        // run left open (a no-op for well-formed runs), then treat the
        // segment as finished so post-terminal strays are dropped and
        // stale ids can't leak into the next segment's synthesized
        // closures.
        closeOpenSequences(pendingTools);
        out.push(event);
        runFinished = true;
      }
      continue;
    }
    if (!runOpened) {
      // Pre-run bookkeeping — preserved as before.
      out.push(event);
      continue;
    }
    if (runFinished) continue; // stray post-terminal bookkeeping — dropped

    if (event.type === EventType.REASONING_START) {
      // Drop policy, REASONING_* lifecycles (see this function's doc
      // comment): a START for a reasoning span that is already active is
      // verifier-rejected — dropped. A legit REASONING_END frees the id,
      // so a later START for it is kept — but the verifier accepts a
      // reopened id only when the reopen does not contradict the
      // recorded owner: it keeps the span's first START's subagentRunId
      // across the close and rejects a tagged reopen whose tag differs
      // ("subagentRunId 'X' does not match the ... opener's subagent"),
      // so that reopen is dropped here too (#324) and its traffic is
      // stray-dropped with it. A tagless reopen carries no tag to
      // contradict and is verifier-accepted — kept.
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id === "string") {
        if (openReasoningBlocks.has(id)) continue;
        const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
        if (tagMismatch(reasoningOwners, id, tag)) continue;
        if (!reasoningOwners.has(id)) reasoningOwners.set(id, tag);
        openReasoningBlocks.add(id);
      }
    } else if (event.type === EventType.REASONING_MESSAGE_START) {
      // Same policy for the message nested inside a reasoning span: a
      // duplicate active START is verifier-rejected — dropped, and so is
      // a reopen whose tag contradicts the recorded owner (the verifier
      // registers spans and nested messages in the SAME reasoning owner
      // map; see the REASONING_START comment).
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id === "string") {
        if (openReasoningMessages.has(id)) continue;
        const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
        if (tagMismatch(reasoningOwners, id, tag)) continue;
        if (!reasoningOwners.has(id)) reasoningOwners.set(id, tag);
        openReasoningMessages.add(id);
      }
    } else if (event.type === EventType.REASONING_MESSAGE_CONTENT) {
      // Same activeness gate for the delta inside a reasoning message —
      // the traffic of a duplicate/mismatched reopen START dropped above
      // must go with it, or compactEvents re-emits the orphaned CONTENT
      // after the run's RUN_FINISHED (#324).
      //
      // The same owner check as the TEXT delta (#343): a delta for an
      // ACTIVE reasoning message whose tag disagrees with the recorded
      // owner is verifier-rejected — dropped.
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id !== "string" || !openReasoningMessages.has(id)) continue;
      const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
      if (tagMismatch(reasoningOwners, id, tag)) continue;
    } else if (event.type === EventType.REASONING_MESSAGE_END) {
      // A terminator for a reasoning message that is not currently open
      // (never started, or already closed) is verifier-rejected —
      // dropped, never legalized by synthesizing a missing START.
      // The same owner check gates the close (#343): a mismatched-tag
      // END is verifier-rejected and dropped WITHOUT freeing the id.
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id === "string") {
        if (!openReasoningMessages.has(id)) continue;
        const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
        if (tagMismatch(reasoningOwners, id, tag)) continue;
        openReasoningMessages.delete(id);
      }
    } else if (event.type === EventType.REASONING_END) {
      // Same stray rule for the span terminator, and the same owner
      // check (#343): a mismatched-tag span close is verifier-rejected
      // and dropped WITHOUT freeing the id.
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id === "string") {
        if (!openReasoningBlocks.has(id)) continue;
        const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
        if (tagMismatch(reasoningOwners, id, tag)) continue;
        openReasoningBlocks.delete(id);
      }
    } else if (event.type === EventType.TEXT_MESSAGE_START) {
      // Drop policy (duplicate actives + stray terminators — see this
      // function's doc comment): a message START for an id that is
      // already active is verifier-rejected, so it is dropped instead of
      // replayed. (A START with a non-string id is NOT verifier-rejected
      // — the verifier accepts it and tracks it under the raw key — but
      // schema enforcement requires the id, so conforming records never
      // carry one; see the doc comment.) A reopen after a legit close is
      // kept only when it does not contradict the recorded owner (#324):
      // the verifier keeps the first START's subagentRunId across the
      // close and rejects a tagged reopen whose tag differs — dropped
      // here, its traffic stray-dropped with it; a tagless reopen is
      // verifier-accepted regardless of the recorded owner — kept.
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id !== "string" || openMessageIds.has(id)) continue;
      const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
      if (tagMismatch(messageOwners, id, tag)) continue;
      if (!messageOwners.has(id)) messageOwners.set(id, tag);
      openMessageIds.add(id);
    } else if (event.type === EventType.TEXT_MESSAGE_CONTENT) {
      // A delta for an id that is not currently active — never started,
      // already closed, or the traffic of a duplicate/mismatched reopen
      // START dropped above — is verifier-rejected ("No active text
      // message found") — dropped (#324): without this gate the dropped
      // reopen's delta survives, and compactEvents re-emits the orphaned
      // CONTENT after the run's RUN_FINISHED, re-poisoning the replay
      // the START's drop just cleaned.
      //
      // The activeness gate is not the whole CONTENT story (#343): a
      // delta for an ACTIVE message whose tag disagrees with the recorded
      // owner is verifier-rejected too — the message being active is
      // exactly what let it past the gate ("TEXT_MESSAGE_START(m1,
      // sub-a); TEXT_MESSAGE_CONTENT(m1, sub-b)" is rejected while both
      // pass an activeness-only check). Same defined-tag-only rule as the
      // STARTs: an untagged delta is verifier-accepted regardless of the
      // owner.
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id !== "string" || !openMessageIds.has(id)) continue;
      const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
      if (tagMismatch(messageOwners, id, tag)) continue;
    } else if (event.type === EventType.TEXT_MESSAGE_END) {
      // A terminator for a message that is not currently open (never
      // started, already closed, or untrackable) is verifier-rejected —
      // dropped. A legit close frees the id, so a later START for the
      // same id is kept (the verifier accepts a reopened id that does
      // not contradict the id's recorded owner — see the START comment).
      // The same owner check gates the close (#343): an END whose tag
      // disagrees with the recorded owner is verifier-rejected, so it is
      // dropped WITHOUT freeing the id — the rejected close has no
      // effect, and the message stays active for the traffic that
      // follows (a later untagged END closes it; a synthesized closure
      // at the run boundary still legalizes an open one).
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id !== "string" || !openMessageIds.has(id)) continue;
      const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
      if (tagMismatch(messageOwners, id, tag)) continue;
      openMessageIds.delete(id);
    } else if (event.type === EventType.TOOL_CALL_START) {
      // Drop policy, TOOL_CALL_* lifecycle (see this function's doc
      // comment): a START for a toolCallId this run already tracks is
      // dropped, active or closed. The active duplicate is
      // verifier-rejected outright; the after-close duplicate is not
      // (the verifier reopens the id), but replaying it would reset the
      // recorded hasEnd/hasResult state — the duplicate is dropped
      // instead and the recorded state is left untouched.
      const id = (event as { toolCallId?: unknown }).toolCallId;
      if (typeof id === "string") {
        if (openToolCalls.has(id)) continue;
        openToolCalls.set(id, { hasEnd: false, hasResult: false });
      }
    } else if (event.type === EventType.TOOL_CALL_ARGS) {
      // A call is active only until its END: an ARGS for an id that is
      // not currently active (never started, already ended, or the
      // traffic of a duplicate START dropped above) is verifier-rejected
      // — dropped.
      const id = (event as { toolCallId?: unknown }).toolCallId;
      const info = typeof id === "string" ? openToolCalls.get(id) : undefined;
      if (typeof id === "string" && (!info || info.hasEnd)) continue;
    } else if (event.type === EventType.TOOL_CALL_END) {
      // A terminator for a call that is not currently active — never
      // started (untracked), already ended (a duplicate END; the traffic
      // of a dropped duplicate START lands here too) — is
      // verifier-rejected — dropped. The legit close sets hasEnd and
      // keeps the entry tracked for result synthesis.
      const id = (event as { toolCallId?: unknown }).toolCallId;
      const info = typeof id === "string" ? openToolCalls.get(id) : undefined;
      if (typeof id === "string" && (!info || info.hasEnd)) continue;
      if (info) info.hasEnd = true;
    } else if (event.type === EventType.TOOL_CALL_RESULT) {
      // A result for an id never tracked or paused is a stray — dropped
      // (the verifier itself accepts a stray TOOL_CALL_RESULT — it only
      // registers the result's messageId — but the policy is uniform:
      // never replay a stray). A tracked id's result is kept and marks
      // hasResult; a duplicate RESULT is verifier-legal and kept.
      //
      // The mint (#343) comes FIRST, stray or not: the verifier mints
      // the result message's owner UNCONDITIONALLY — a RESULT is a
      // creation event, gated on nothing (not activeness, not the
      // tool-call owner), and the newest mint wins ("the executor can
      // differ from the caller; an untagged result mints a
      // parent-owned message"). The replay's own stray rule drops the
      // event but must not erase the owner record the verifier would
      // hold: a later TEXT/REASONING START for the minted id is a
      // mismatch when its tag disagrees, exactly as the verifier
      // rejects it. Only a string messageId mints — an untrackable one
      // mints nothing in the verifier either.
      const resultMessageId = (event as { messageId?: unknown }).messageId;
      if (typeof resultMessageId === "string") {
        messageOwners.set(
          resultMessageId,
          ownerTag((event as { subagentRunId?: unknown }).subagentRunId),
        );
      }
      const id = (event as { toolCallId?: unknown }).toolCallId;
      const info = typeof id === "string" ? openToolCalls.get(id) : undefined;
      if (typeof id === "string" && !pausedToolCalls.delete(id) && !info) continue;
      if (info) info.hasResult = true;
    } else if (event.type === EventType.MESSAGES_SNAPSHOT) {
      // Authoritative owner seed (#343): the snapshot restates the whole
      // conversation and the reducer REPLACES each message, so its owners
      // REPLACE recorded ones (see seedOwners) — a message id a later
      // START reopens under a different tag is then verifier-rejected,
      // and the replay drops that START. The seeding itself has one
      // rejection: a message carrying `subagentRunId: null` is
      // verifier-rejected on the WHOLE snapshot ("Cannot send a message
      // ... with 'subagentRunId: null'") — the snapshot is dropped
      // entirely and seeds nothing, per the uniform rejected-event rule
      // (a snapshot is state bookkeeping; dropping it removes a resync
      // but breaks no run structure, unlike a RUN_STARTED). An id-less
      // null-tagged message is NOT a rejection — the verifier skips
      // id-less messages before its null check — so the snapshot passes
      // and that message is simply not seeded.
      const messages = (event as { messages?: unknown }).messages;
      if (Array.isArray(messages) && seededNullTag(messages)) continue;
      seedOwners(messages, true);
    } else if (event.type === EventType.ACTIVITY_SNAPSHOT) {
      // Mint, never drop (#343): the verifier has no rejection case for
      // a snapshot — it only records the activity's owner, which
      // ACTIVITY_DELTA's tag check reads. Only a REPLACING snapshot
      // re-mints; with replace:false the reducer leaves the existing
      // message alone, so overwriting the tracked owner would let a
      // following delta under the new tag patch a message still owned
      // by someone else. (The mint is the owner source the
      // ACTIVITY_DELTA mirror needs — without it the delta's check
      // could only fire on MESSAGES_SNAPSHOT-seeded activity ids,
      // which our pipeline never emits.)
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id === "string") {
        const replace = (event as { replace?: unknown }).replace;
        if (!activityOwners.has(id) || replace !== false) {
          activityOwners.set(
            id,
            ownerTag((event as { subagentRunId?: unknown }).subagentRunId),
          );
        }
      }
    } else if (event.type === EventType.ACTIVITY_DELTA) {
      // Ownership-only check (#343): the verifier gates a delta on
      // nothing but the recorded owner — activities have no close event
      // and no activeness set — so a delta whose tag disagrees with the
      // activity's owner (minted by ACTIVITY_SNAPSHOT or seeded by a
      // MESSAGES_SNAPSHOT activity-role message) is verifier-rejected —
      // dropped. Defined tag only, as everywhere: an untagged delta is
      // verifier-accepted.
      const id = (event as { messageId?: unknown }).messageId;
      if (typeof id === "string") {
        const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
        if (tagMismatch(activityOwners, id, tag)) continue;
      }
    } else if (event.type === EventType.REASONING_ENCRYPTED_VALUE) {
      // Ownership-only check (#343): an encrypted value continues an
      // entity by entityId without opening or closing anything — the
      // verifier checks its tag for ownership only, never activeness.
      // The bucket is keyed by subtype: "tool-call" values name a tool
      // call, "message" values span BOTH message kinds (a text message
      // and a reasoning message may share the id space only across
      // kinds, so consulting both cannot pick a wrong owner), and the
      // schema-defined fallback treats anything else as a plain
      // reasoning continuation.
      //
      // Remainder, deliberately unmirrored: the "tool-call" subtype has
      // no recorded owner to check against — the replay tracks no
      // TOOL_CALL_* owner map (the #323 exemption leaves TOOL_CALL_*
      // handling untouched, so TOOL_CALL_START mints no owner), and the
      // msg.toolCalls half of the seeding has no bucket to land in. A
      // "tool-call" encrypted value is kept un-gated; mirroring it
      // would require minting tool-call owners the #323 policy
      // deliberately does not track.
      const entityId = (event as { entityId?: unknown }).entityId;
      if (typeof entityId === "string") {
        const subtype = (event as { subtype?: unknown }).subtype;
        if (subtype !== "tool-call") {
          const tag = ownerTag((event as { subagentRunId?: unknown }).subagentRunId);
          // "message" spans both message kinds: the message owners are
          // consulted FIRST and a hit there wins even when it records
          // the parent (an undefined record is still an owner — a `??`
          // on the value would fall through to the reasoning owners
          // and read the parent-owned id as unowned).
          const owners =
            subtype === "message" && messageOwners.has(entityId)
              ? messageOwners
              : reasoningOwners;
          if (tagMismatch(owners, entityId, tag)) continue;
        }
      }
    } else if (event.type === EventType.STEP_STARTED) {
      // Drop policy, step lifecycle: a START for a (subagentRunId,
      // stepName) pair that is already active is verifier-rejected —
      // dropped. #142's `add()` no-op kept the duplicate in the replay,
      // so a single poisoned record still rejected the whole reconnect.
      // (A START with a non-string name is NOT verifier-rejected — the
      // verifier tracks it under the raw key — but schema enforcement
      // requires the name, so conforming records never carry one; see the
      // doc comment.)
      const name = (event as { stepName?: unknown }).stepName;
      if (typeof name !== "string") continue;
      const lane = stepLane((event as { subagentRunId?: unknown }).subagentRunId);
      let laneSteps = openSteps.get(lane);
      if (laneSteps?.has(name)) continue;
      if (!laneSteps) {
        laneSteps = new Set<string>();
        openSteps.set(lane, laneSteps);
      }
      laneSteps.add(name);
    } else if (event.type === EventType.STEP_FINISHED) {
      // Drop policy, step lifecycle: a FINISHED for a step that its lane
      // does not currently hold (finish-without-start or a duplicate
      // finish) is verifier-rejected — dropped, never legalized by
      // synthesizing a missing START (that would invent an open step).
      // The same stepName being open in ANOTHER lane does not legalize it
      // ("A step must be finished by whoever started it"). A legit finish
      // frees the (lane, name) pair, so a later START for it is kept.
      const name = (event as { stepName?: unknown }).stepName;
      if (typeof name !== "string") continue;
      const lane = stepLane((event as { subagentRunId?: unknown }).subagentRunId);
      const laneSteps = openSteps.get(lane);
      if (!laneSteps?.has(name)) continue;
      laneSteps.delete(name);
      if (laneSteps.size === 0) openSteps.delete(lane);
    }
    out.push(event);
  }
  // End of history with an open run: unresolved by default — but a
  // caller appending a live bridge to this same stream must close the
  // run first (the bridge's RUN_STARTED would otherwise trip the
  // verifier's "run still active" lock).
  if (opts.terminateTrailing && openRun) {
    closeOpenSequences();
    out.push(syntheticRunFinished(openRun));
  }
  return out;
}

function syntheticRunFinished(run: { threadId: string; runId: string }): BaseEvent {
  return {
    type: EventType.RUN_FINISHED,
    threadId: run.threadId,
    runId: run.runId,
  } as unknown as BaseEvent;
}

/**
 * Postgres-backed AgentRunner. Replaces @copilotkit/sqlite-runner's
 * SqliteAgentRunner for this app — speaks to the same `pg.Pool` that
 * Better Auth and the agent store use (see lib/db/pg.ts).
 *
 * Schema lives in lib/db/migrations/ (tables: agent_runs, run_state,
 * thread_messages, thread_metadata, deleted_threads). Tables are created by
 * `npm run migrate` — the runner does not own schema creation.
 *
 * `connect()` uses smart replay: filters RUN_ERROR events from the raw
 * event stream before compacting. This sidesteps the AG-UI verifier lock
 * bug documented in docs/architecture.md ("Thread persistence")
 * while preserving all other event types (messages, tool calls,
 * STATE_*, REASONING_*, STEP_*). Live-bridging to an in-flight run via
 * ACTIVE_CONNECTIONS is preserved.
 *
 * ─── In-memory cache (sync interface bridge) ──────────────────────────
 * CopilotKit's `LocalThreadEndpointRunner` interface requires the 5
 * thread methods (`listThreads`, `getThreadMessages`, `getThreadEvents`,
 * `getThreadState`, `clearThreads`) to be SYNCHRONOUS — they return
 * concrete values, not Promises. But `pg` is async-only.
 *
 * We bridge this with 3 in-memory Maps (`threadCache`, `messageCache`,
 * `eventsCache`) that act as a read-through cache. PG is always the
 * source of truth:
 *   1. Write paths update PG FIRST, then the cache (write-through).
 *   2. Async paths (`connect`, `run`) fetch from PG INTO the cache
 *      before completing (read-through on async paths).
 *   3. Sync methods read cache ONLY — no DB I/O.
 *
 * Single-instance deployments (OSS self-hosters, solo mode) have no
 * staleness — every write updates the local cache synchronously after
 * the DB write.
 *
 * ╳  MULTI-INSTANCE SAAS CAVEAT  ╳
 * For multi-instance SaaS deployments (horizontal scaling), each
 * instance has its OWN in-memory cache. A thread created on instance A
 * won't appear in instance B's cache until B refreshes from PG (on the
 * next `connect()`/`run()` for that thread, or on restart).
 *
 * FUTURE: when multi-instance SaaS is real, replace the in-memory `Map`s
 * with a shared cache (Redis is the natural choice). The interface stays
 * the same — `threadCache.get(id)` becomes `await redis.get(id)` wrapped
 * in a sync wrapper, or (better) CopilotKit v2.x may ship an async
 * `LocalThreadEndpointRunner` variant by then. Alternatives:
 *   - PG LISTEN/NOTIFY for cross-instance invalidation
 *   - Polling refresh on a timer (e.g. every 5s)
 *   - Sticky sessions at the load balancer (user always hits same instance)
 *
 * See docs/architecture.md ("In-memory cache") for the full design notes.
 */
export class PostgresAgentRunner extends AgentRunner {
  readonly ɵsupportsLocalThreadEndpoints = true as const;

  // ─── In-memory caches (see class doc for design) ──────────────────────
  //
  // Read by the sync LocalThreadEndpointRunner methods. Written by the
  // async helpers below. PG remains the source of truth.
  private threadCache = new Map<string, LocalThreadEndpointRecord>();
  private messageCache = new Map<string, Message[]>();
  private eventsCache = new Map<string, BaseEvent[]>();

  // Promise from the constructor's fire-and-forget refreshCacheFromDB().
  // Sidebar reads wait for the initial snapshot before displaying history.
  private refreshPromise: Promise<void>;

  constructor() {
    super();
    // Fire-and-forget — first request after boot may see empty caches,
    // but useThreads refetches on window focus and on run completion.
    // The sidebar already shows "Loading..." while waiting.
    this.refreshPromise = this.refreshCacheFromDB().catch((err) => {
      logError("[runner] initial cache load failed", err);
    });
  }

  /**
   * Wait for the constructor's fire-and-forget cache refresh to complete.
   */
  async awaitRefreshed(): Promise<void> {
    await this.refreshPromise;
  }

  // ─── AgentRunner: 4 abstract methods ──────────────────────────────────

  run(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    // We need to do async setup before returning the Observable. The cleanest
    // pattern: create the runSubject up front, kick off the async work
    // fire-and-forget, return the subject asObservable().
    const runSubject = new ReplaySubject<BaseEvent>(Infinity);
    this.startRun(request, runSubject).catch((err) => {
      runSubject.error(err);
    });
    return runSubject.asObservable();
  }

  private async startRun(
    request: AgentRunnerRunRequest,
    runSubject: ReplaySubject<BaseEvent>,
  ): Promise<void> {
    // ─── Cross-tenant write guard ────────────────────────────────────────
    // A caller who knows (or guesses) another tenant's thread id must not
    // be able to write into it: without this check a foreign run marked
    // the victim thread "running" (denying the owner's real runs with
    // "Thread already running") and appended the attacker's messages and
    // events to the victim's persisted history. The thread cache can't
    // arbitrate this — a NEW chat is a cache miss by design — so existence
    // is resolved from PG, the cross-process source of truth. A thread
    // that exists and is foreign is denied before ANY state changes
    // (run_state write, history read, cache seed); a thread that doesn't
    // exist anywhere is creatable — its owner becomes the first runner
    // (captureThreadData records user_id/org_id on first run).
    const runnerUser = getRunnerUser();
    if (runnerUser) {
      const ownership = await this.getThreadOwnership(request.threadId);
      if (ownership && !this.threadVisible(ownership, runnerUser)) {
        throw new Error("Thread not found");
      }
    }

    // Claim the run lock ATOMICALLY: the conditional upsert only takes the
    // lock when the stored state says not-running, and RETURNING tells
    // whether THIS call won it. The old check-then-act pair (getRunState →
    // setRunState) let two concurrent runs on the same thread both observe
    // "not running" and both proceed — interleaving both runs' events into
    // one persisted history.
    const acquired = await this.acquireRunState(
      request.threadId,
      request.input.runId,
    );
    if (!acquired) {
      throw new Error("Thread already running");
    }

    // Deleted-mid-start gate. The thread may have been deleted while this
    // run was starting: the ownership check above read pre-delete state,
    // and acquireRunState's INSERT can wait out the delete transaction's
    // row lock (its ON CONFLICT targets the run_state row the delete is
    // removing) and claim a FRESH lock row on a thread that no longer
    // exists. A tombstoned thread id is dead — release the just-claimed
    // row and refuse. Without this the run streams to completion into a
    // thread the user deleted and its persistence window silently drops
    // it (the tombstone checks below), leaving the user watching a run
    // whose history will never exist. "Thread not found" is honest in
    // both orderings: the id no longer resolves to a live thread.
    if (await this.isThreadTombstoned(request.threadId)) {
      await query(
        `DELETE FROM run_state WHERE thread_id = $1 AND current_run_id = $2`,
        [request.threadId, request.input.runId],
      );
      throw new Error("Thread not found");
    }

    const currentRunEvents: BaseEvent[] = [];

    const nextSubject = new ReplaySubject<BaseEvent>(Infinity);
    const prevConnection = ACTIVE_CONNECTIONS.get(request.threadId);
    const prevSubject = prevConnection?.subject;

    // THIS run's connection object — captured by identity so the teardown
    // below can tell "still mine" from "a replacement run overwrote the
    // map entry" (an aborted run's teardown must not touch the
    // replacement's entry: its stop button and event routing depend on
    // the agent/subject references this teardown used to clear).
    const myConnection: ActiveConnectionContext = {
      subject: nextSubject,
      agent: request.agent,
      runSubject,
      currentEvents: currentRunEvents,
      stopRequested: false,
      runId: request.input.runId,
    };

    ACTIVE_CONNECTIONS.set(request.threadId, myConnection);

    // Seed the thread cache NOW, not at run end. The ownership gate in
    // stop() (and every sync runner read) consults this cache, and it was
    // otherwise only populated by captureThreadData() AFTER the run
    // finishes — so stop() on a thread's FIRST in-flight run hit a cache
    // miss and denied the owner: the stop button silently did nothing on
    // the first message of every new chat, for every signed-in user.
    // Seed only when absent: a cached thread keeps its real title and
    // createdAt (captureThreadData reconciles the row at run end).
    let provisionalThread: LocalThreadEndpointRecord | undefined;
    if (!this.threadCache.has(request.threadId)) {
      const nowIso = new Date().toISOString();
      provisionalThread = {
        id: request.threadId,
        name: this.deriveTitle(request.input.messages ?? []),
        agentId: request.agent.agentId ?? "default",
        organizationId: runnerUser?.orgId ?? "",
        createdById: runnerUser?.id ?? "",
        archived: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.threadCache.set(request.threadId, provisionalThread);
    }

    const latestUser = request.input.messages?.findLast((message) => message.role === "user");
    const attachmentDraft = Array.isArray(latestUser?.content) && latestUser.content.some(attachmentId);
    const unstartedAttachmentDraft = () => attachmentDraft &&
      !currentRunEvents.some((event) => event.type === EventType.RUN_STARTED);

    const runAgent = async () => {
      // The live stream is redacted with the SAME rule as persistence
      // (storeRun below). Captured here — inside the runner ALS scope,
      // which spans this whole async chain — so the redaction never
      // depends on where a callback happens to run.
      const liveReserved = reservedDepKeysForRun();
      const hasRunApiKey = getRunContextItems().some(({ description }) => description.endsWith("_api_key"));
      // OUTER safety net: everything after the lock claim runs inside this
      // try. A throw from the historic read or the pre-run parent
      // resolution previously escaped the fire-and-forget wrapper entirely
      // (logged and abandoned): is_running stayed true forever — the
      // thread became unrunnable — and the SSE subjects never completed,
      // hanging the client. The `preRun` flag splits the two failure
      // contracts: a pre-run failure releases the lock + map entry and
      // RETHROWS (the run stream errors, as it always did); a mid-run
      // failure persists what it has, releases, and completes (as it
      // always did). Either way the thread never stays locked.
      let preRun = true;
      // Declared outside the try so the mid-run failure path can persist
      // the partial run with the correct parent linkage.
      let parentRunId: string | null = null;
      let input = request.input;
      const discardProvisionalThread = () => {
        if (unstartedAttachmentDraft() && provisionalThread &&
            ACTIVE_CONNECTIONS.get(request.threadId) === myConnection &&
            this.threadCache.get(request.threadId) === provisionalThread) {
          this.threadCache.delete(request.threadId);
        }
      };
      const persistRun = async () => {
        // The composer keeps an unstarted attachment send as a draft.
        // Saving its run or snapshot would create a history entry that
        // the agent never accepted and history replay cannot display.
        if (unstartedAttachmentDraft()) {
          discardProvisionalThread();
          return;
        }
        if (currentRunEvents.length > 0) {
          await this.storeRun(request.threadId, request.input.runId, currentRunEvents, input, parentRunId);
        }
        // Finish the snapshot before releasing the lock so a retry can't
        // interleave with this run's history writes.
        await this.captureThreadData(request);
      };
      try {
        if (input.messages) input = { ...input, messages: withoutApprovalMessages(input.messages) };
        const historicRuns = await this.getHistoricRuns(request.threadId);
        const historicMessageIds = new Set<string>();
        for (const run of historicRuns) {
          for (const event of run.events) {
            if ("messageId" in event && typeof event.messageId === "string") {
              historicMessageIds.add(event.messageId);
            }
            if (event.type === EventType.RUN_STARTED) {
              const runStarted = event as RunStartedEvent;
              const messages = runStarted.input?.messages ?? [];
              for (const message of messages) {
                historicMessageIds.add(message.id);
              }
            }
          }
        }

        const parentRunIdResolved = await this.getLatestRunId(request.threadId);
        parentRunId = parentRunIdResolved;
        const precedingRun = historicRuns.find((run) => run.run_id === parentRunId);
        const decisions = approvalDecisionEvents(precedingRun?.events ?? [], input);
        preRun = false;

        const publish = (event: BaseEvent) => {
          runSubject.next(event);
          nextSubject.next(event);
          currentRunEvents.push(event);
        };
        let publishedDecisions = false;
        await request.agent.runAgent(input, {
          onEvent: ({ event }) => {
            let processedEvent = stripAgentApprovalEvents(event, request.agent.messages ?? []);
            if (!processedEvent) return;
            if (processedEvent.type === EventType.RUN_STARTED) {
              const runStartedEvent = processedEvent as RunStartedEvent;
              if (!runStartedEvent.input) {
                const sanitizedMessages = input.messages
                  ? input.messages.filter(
                      (message) => !historicMessageIds.has(message.id),
                    )
                  : undefined;
                const updatedInput = {
                  ...input,
                  ...(sanitizedMessages !== undefined
                    ? { messages: sanitizedMessages }
                    : {}),
                };
                processedEvent = {
                  ...runStartedEvent,
                  input: updatedInput,
                } as RunStartedEvent;
              }
            }
            // Live redaction, BEFORE any subscriber sees the event: the
            // RUN_STARTED fill above copies request.input — whose context
            // carries the gate-injected secrets (model keys + MCP
            // connector tokens) — into the event. Without this, those
            // secrets stream to the browser on every run; storeRun
            // redacted only the persisted copy.
            processedEvent = redactReservedEvent(
              processedEvent as { input?: { context?: unknown } },
              liveReserved,
            ) as BaseEvent;

            if (processedEvent.type === EventType.RUN_ERROR) {
              const { code, message } = processedEvent as BaseEvent & { code?: string; message: string };
              const publicCode = hasRunApiKey && isModelApiKeyRejection(code) ? MODEL_API_KEY_REJECTED
                : code === "MISSION_MODEL_UNAVAILABLE" || code === "abort" ? code : undefined;
              processedEvent = {
                type: EventType.RUN_ERROR,
                ...(publicCode ? { code: publicCode } : {}),
                message: publicCode === MODEL_API_KEY_REJECTED ? MODEL_API_KEY_REJECTED_MESSAGE
                  : publicCode === "MISSION_MODEL_UNAVAILABLE" ? "The Mission model is unavailable. Choose a current model in Plan."
                  : authorActionableRunFailureMessage(message) ?? GENERIC_RUN_FAILURE_MESSAGE,
              } as BaseEvent;
            }
            publish(processedEvent);
            if (processedEvent.type === EventType.RUN_STARTED && !publishedDecisions) {
              for (const decision of decisions) publish(decision);
              publishedDecisions = true;
            }
          },
        });

        const appendedEvents = finalizeRunEvents(currentRunEvents, {
          stopRequested: myConnection.stopRequested ?? false,
        });
        for (const event of appendedEvents) {
          runSubject.next(event);
          nextSubject.next(event);
        }

        await persistRun();

        await this.teardownRun(request.threadId, myConnection, request.input.runId);

        runSubject.complete();
        nextSubject.complete();
      } catch (err) {
        if (preRun) {
          // Pre-run failure (historic read / parent resolution): nothing
          // was persisted — release the lock + map entry, then rethrow so
          // the run stream ERRORS (the pre-run client contract) instead
          // of completing silently. nextSubject must also be terminated:
          // a connect() that bridged to it during the acquire→read window
          // (is_running was already true) would otherwise never receive a
          // terminal event and hang forever.
          discardProvisionalThread();
          await this.teardownRun(request.threadId, myConnection, request.input.runId);
          nextSubject.error(err);
          throw err;
        }
        const expectedFailure = myConnection.stopRequested ||
          authorActionableRunFailureMessage(err) !== undefined ||
          (unstartedAttachmentDraft() && err instanceof Error && "status" in err && err.status === 413);
        if (!expectedFailure) logError("[runner] run failed", err, {
          agentId: request.agent.agentId ?? "default",
          // Client-controlled ids (unbounded upstream z.string()) — bound
          // the logged rendering (#359). Same treatment on every runner
          // seam that logs them.
          threadId: request.threadId.slice(0, TEXT_LIMIT),
          runId: request.input?.runId?.slice(0, TEXT_LIMIT),
        });

        // Finalize, persist, and snapshot — ALL inside one guarded block.
        // finalizeRunEvents + the subject emits previously ran OUTSIDE the
        // guard: a throw there skipped the teardown below, wedging the
        // run lock (the thread became unrunnable until a boot reset) and
        // leaving the SSE subjects open. Every fallible step of the
        // mid-run unwind is inside the try; the teardown ALWAYS runs.
        try {
          const stopRequested = myConnection.stopRequested ?? false;
          // A user stop keeps its own terminal (RUN_FINISHED), never the
          // failure copy; otherwise only server-minted messages
          // replace finalizeRunEvents' generic abrupt-end message — an
          // arbitrary thrown message would leak internals to the browser.
          const upstreamRejectedSize = unstartedAttachmentDraft() && err instanceof Error &&
            "status" in err && err.status === 413;
          const failureMessage = upstreamRejectedSize
            ? AGENT_ATTACHMENT_TOO_LARGE_MESSAGE
            : authorActionableRunFailureMessage(err);
          const appendedEvents = finalizeRunEvents(currentRunEvents, {
            stopRequested,
            ...(!stopRequested && failureMessage !== undefined
              ? { interruptionMessage: failureMessage }
              : {}),
          });
          for (const event of appendedEvents) {
            runSubject.next(event);
            nextSubject.next(event);
          }

          await persistRun();
        } catch (persistErr) {
          logError("[runner] run-failure persistence failed", persistErr, {
            threadId: request.threadId.slice(0, TEXT_LIMIT),
            runId: request.input?.runId?.slice(0, TEXT_LIMIT),
          });
        }

        await this.teardownRun(request.threadId, myConnection, request.input.runId);

        runSubject.complete();
        nextSubject.complete();
      }
    };

    // Bridge previous events if a prior subject exists (e.g. reconnect
    // during an in-flight run on the same thread). The subscription is
    // captured on THIS run's connection: teardownRun disposes it on every
    // exit path, so the bridge cannot outlive the run it serves — an
    // uncaptured one would keep receiving the predecessor's events for a
    // dead stream and hold its subject alive.
    if (prevSubject) {
      myConnection.prevBridge = prevSubject.subscribe({
        next: (e) => nextSubject.next(e),
        error: (err) => nextSubject.error(err),
        complete: () => {
          // Don't complete nextSubject here — it stays open for new events.
        },
      });
    }

    // Fire-and-forget. The catch logs AND errors the subject: a rethrow
    // from runAgent (e.g. a pre-run DB failure the inner handling didn't
    // cover) must reach the client as a failed run — a log-only catch
    // left the SSE stream open forever with the lock held.
    runAgent().catch((err) => {
      logError("[runner] runAgent unexpected error", err, {
        threadId: request.threadId.slice(0, TEXT_LIMIT),
      });
      runSubject.error(err);
      // Mirror to nextSubject so a bridged connect() stream terminates too
      // (a no-op when the subject already completed).
      nextSubject.error(err);
    });
  }

  connect(request: AgentRunnerConnectRequest): Observable<BaseEvent> {
    // The AgentRunner contract expects a sync Observable return. We do
    // async DB work inside startConnect(), fired fire-and-forget — same
    // pattern as run(). The subject receives events once the async work
    // resolves.
    //
    // startConnect must be INVOKED here — inside the caller's ALS scope —
    // not deferred to subscribe-time: its cross-tenant read guard reads
    // the request context via getRunnerUser(), and the SSE runtime
    // subscribes outside that scope. The fire-and-forget chain created
    // inside this call carries the scope into its async continuations;
    // a subscribe-time invocation would lose it and fail the guard open.
    //
    // The returned Observable's teardown is the client-disconnect hook:
    // the SSE runtime subscribes exactly once per connect and
    // unsubscribes on request.signal abort (verified against
    // @copilotkit/runtime's createSseEventResponse), so the teardown
    // runs when this stream's consumer leaves. It disposes the
    // in-flight-run bridge startConnect may have attached — an
    // uncaptured bridge would keep receiving events for a dead stream
    // and hold the run's subject (and the emittedMessageIds closure)
    // alive until run end. A teardown that lands before startConnect
    // resolves disposes the freshly created bridge immediately.
    const connectionSubject = new ReplaySubject<BaseEvent>(Infinity);
    let disposed = false;
    let disposeBridge: (() => void) | undefined;
    this.startConnect(request, connectionSubject)
      .then((dispose) => {
        if (disposed) dispose();
        else disposeBridge = dispose;
      })
      .catch((err) => {
        connectionSubject.error(err);
      });
    const replayable = connectionSubject.asObservable();
    return new Observable<BaseEvent>((subscriber) => {
      const upstream = replayable.subscribe(subscriber);
      return () => {
        disposed = true;
        upstream.unsubscribe();
        disposeBridge?.();
      };
    });
  }

  private async startConnect(
    request: AgentRunnerConnectRequest,
    connectionSubject: ReplaySubject<BaseEvent>,
  ): Promise<() => void> {
    // ─── Cross-tenant read guard ─────────────────────────────────────────
    // Same visibility rule as the sync readers (getThreadEvents et al):
    // an authenticated caller is denied for a thread unknown to this
    // process or foreign to their org — fail-closed on cache miss, and
    // the denial reads identically to an unknown thread (empty replay,
    // immediate complete; the sync contract's indistinguishable-empty
    // pattern). Without this, knowing a thread id was enough to replay
    // its FULL event history: every sync read path gates on
    // threadVisible, but this async replay path didn't. The guard must
    // run before getHistoricRuns — the PG read itself is the leak.
    const runnerUser = getRunnerUser();
    if (runnerUser) {
      const cached = this.threadCache.get(request.threadId);
      if (!cached || !this.threadVisible(cached, runnerUser)) {
        connectionSubject.complete();
        return () => {};
      }
    }

    // ─── Smart replay: filter RUN_ERROR events before compacting ─────
    // AG-UI's verifier locks when it sees a RUN_ERROR mid-stream, which
    // makes failed-run threads permanently unreadable on reconnect (the
    // bug documented in docs/architecture.md "Thread persistence").
    // Filtering RUN_ERROR out before compactEvents sidesteps the lock
    // while preserving all other event types (messages, tool calls,
    // STATE_*, REASONING_*, STEP_*).
    const historicRuns = await this.getHistoricRuns(request.threadId);
    const runsById = new Map(historicRuns.map((run) => [run.run_id, run]));
    const allHistoricEvents: BaseEvent[] = [];
    for (const run of historicRuns) {
      // Saved resume inputs can backfill missing receipts and denied results.
      const precedingRun = run.parent_run_id ? runsById.get(run.parent_run_id) : undefined;
      const decisions = precedingRun
        ? approvalDecisionEvents(precedingRun.events, run.input)
          .filter((decision) => decision.type === EventType.ACTIVITY_SNAPSHOT
            ? !run.events.some(isApprovalDecisionEvent)
            : !run.events.some((event) => event.type === EventType.TOOL_CALL_RESULT &&
              (event as ToolCallResultEvent).toolCallId === decision.toolCallId))
        : [];
      let insertedDecisions = false;
      for (const event of run.events) {
        allHistoricEvents.push(event);
        if (event.type === EventType.RUN_STARTED && !insertedDecisions) {
          allHistoricEvents.push(...decisions);
          insertedDecisions = true;
        }
      }
    }
    const snapshotRunIds = new Set(historicRuns.map((run) => run.run_id));

    // Bridge-decision inputs are gathered BEFORE the replay is built:
    // the trailing-run terminator and the live-bridge decision must
    // agree on the SAME map/runState reads. If they didn't, a run
    // registering between the two reads would be bridged onto a replay
    // left unresolved (the verifier sees RUN_STARTED while a run is
    // still active) or a replay terminated with no bridge to justify
    // it. All awaits happen up front; from here to the bridge
    // subscription every decision is synchronous off these values.
    const activeConnection = ACTIVE_CONNECTIONS.get(request.threadId);
    const runState = await this.getRunState(request.threadId);

    // willBridge: an in-flight run exists and the snapshot does NOT
    // cover it — the bridge will append its buffered events (first: its
    // RUN_STARTED) to this same stream, so a trailing unresolved run in
    // the replay must be closed first (see buildReplayEvents).
    const willBridge =
      activeConnection?.runId != null && !snapshotRunIds.has(activeConnection.runId);
    // Filter RUN_ERROR + verifier-safe replay shaping (conditional
    // synthetic terminator, closure of sequences the errored run left
    // open — see buildReplayEvents) BEFORE compacting.
    const compactedEvents = compactEvents(
      buildReplayEvents(allHistoricEvents, { terminateTrailing: willBridge }),
    );

    // ─── Read-through: populate caches from the PG fetch ──────────────
    // The sync LocalThreadEndpointRunner methods (getThreadEvents,
    // getThreadState) read from these caches. Future calls within the
    // same process get sync access to the historic event stream.
    // NEVER clobber a fresher storeRun merge: a run committing between
    // our getHistoricRuns snapshot (a PG statement snapshot) and this
    // synchronous write has already merged its events into the cache —
    // overwriting with the older snapshot would regress the sync
    // readers to pre-run history (and getThreadState to the pre-run
    // STATE_SNAPSHOT) until the next write on the thread. A cache
    // holding a runId absent from the snapshot proves a newer write
    // landed: skip and let the newer value stand.
    //
    // The message half needs serialization instead of a data guard
    // (#141): the fetch's statement snapshot can predate a run's
    // captureThreadData commit while its resolution lands after the
    // capture's messageCache write — the stale fetch would clobber the
    // fresh capture. Messages carry no version, so there is nothing to
    // compare; the keyed lock (see msgCacheKey) held across fetch and
    // write queues the capture's write behind this section, so the fresh
    // value always lands last. Deliberately NOT the run-state lock —
    // that one is held for an entire run; connect must never contend
    // with it.
    await withKeyedLock(msgCacheKey(request.threadId), async () => {
      const messages = await this.fetchThreadMessages(request.threadId);
      if (!this.cacheHoldsRunOutsideSnapshot(request.threadId, snapshotRunIds)) {
        this.eventsCache.set(request.threadId, compactedEvents);
      }
      if (messages.length > 0) this.messageCache.set(request.threadId, messages);
    });

    const emittedMessageIds = new Set<string>();
    for (const event of compactedEvents) {
      connectionSubject.next(event);
      if ("messageId" in event && typeof event.messageId === "string") {
        emittedMessageIds.add(event.messageId);
      }
    }

    // ─── Live-bridging: if a run is in flight, stream new events ──────
    // `activeConnection` and `runState` were read up front (see above)
    // so this decision matches the terminator that shaped the replay.

    // A connect() landing between a run's storeRun and its teardown would
    // otherwise replay the just-persisted run TWICE: once from the
    // historic replay above, once from the subject's replay buffer. The
    // messageId dedup below only covers TEXT_MESSAGE_* — duplicated
    // TOOL_CALL_START / STATE_* events would pass it and the AG-UI
    // verifier rejects a duplicate TOOL_CALL_START outright. The decisive
    // fact: every event a run ever emits is emitted BEFORE storeRun
    // persists it — so when the replay snapshot already contains the
    // in-flight run, the bridge can only add duplicates. Skip it and
    // complete: the client got the full history in the replay. (If
    // storeRun commits AFTER our snapshot, the replay lacks the run, the
    // bridge supplies it exactly once, and no duplication is possible —
    // both orderings are covered by checking the SAME snapshot we
    // replayed from.)
    const replayCoversActiveRun =
      activeConnection != null &&
      activeConnection.runId != null &&
      snapshotRunIds.has(activeConnection.runId);

    if (
      activeConnection &&
      !replayCoversActiveRun &&
      (runState.isRunning || activeConnection.stopRequested)
    ) {
      // Captured and returned for disposal: connect()'s Observable
      // teardown (the SSE runtime's client-disconnect hook) unsubscribes
      // it, so a cancelled client's stream cannot keep draining the
      // in-flight run's subject until run end. On the source's own
      // terminal (complete/error) rxjs already disposes it.
      const bridge = activeConnection.subject.subscribe({
        next: (event) => {
          // Skip message events we already emitted from historic replay.
          if (
            "messageId" in event &&
            typeof event.messageId === "string" &&
            emittedMessageIds.has(event.messageId)
          ) {
            return;
          }
          connectionSubject.next(event);
        },
        complete: () => connectionSubject.complete(),
        error: (err) => connectionSubject.error(err),
      });
      return () => bridge.unsubscribe();
    }
    connectionSubject.complete();
    return () => {};
  }

  async isRunning(
    request: AgentRunnerIsRunningRequest,
  ): Promise<boolean> {
    // Same visibility rule as every other thread path: without this,
    // knowing a foreign thread id yields a free "exists and is mid-run"
    // oracle (the sync readers deny unknown/foreign threads with an
    // indistinguishable empty/false response — this path must match).
    const user = getRunnerUser();
    if (user) {
      const cached = this.threadCache.get(request.threadId);
      if (!cached || !this.threadVisible(cached, user)) return false;
    }
    const runState = await this.getRunState(request.threadId);
    return runState.isRunning;
  }

  async stop(
    request: AgentRunnerStopRequest,
  ): Promise<boolean | undefined> {
    // Ownership gate BEFORE anything is aborted: a member who learns
    // another org's thread id must not be able to kill their in-flight
    // run (trace interference / DoS). Fail closed — deny when the thread
    // is unknown to this process or foreign; the caller learns nothing
    // either way (false reads identically for "not running").
    const user = getRunnerUser();
    if (user) {
      const cached = this.threadCache.get(request.threadId);
      if (!cached || !this.threadVisible(cached, user)) return false;
    }

    const runState = await this.getRunState(request.threadId);
    if (!runState.isRunning) return false;

    const connection = ACTIVE_CONNECTIONS.get(request.threadId);
    const agent = connection?.agent;
    if (!connection || !agent) return false;
    if (connection.stopRequested) return false;

    connection.stopRequested = true;

    // The run lock is NOT released here. The aborted run still has to
    // persist its partial history (storeRun + captureThreadData) after
    // the abort lands — releasing the lock first let a replacement run
    // acquire it and race the aborted run's persistence (interleaved
    // snapshots, history out of order). Instead the lock stays with the
    // aborted run until its own teardownRun releases it — that release is
    // guarded by the current_run_id match, so it can never clobber a
    // successor. Trade-off (documented in docs/architecture.md): between
    // stop() and the aborted run's teardown, is_running still reads true,
    // so an immediate replacement run gets "Thread already running" for
    // the abort+persistence window (sub-second in practice).

    try {
      agent.abortRun();
      return true;
    } catch (error) {
      logError("Failed to abort agent run", error, {
        // Bounded like the copilotkit handler seam: the caught error is
        // whatever abortRun threw — usually third-party frames, not our own.
        stack:
          error instanceof Error ? error.stack?.slice(0, TEXT_LIMIT) : undefined,
      });
      // The abort failed and the run CONTINUES — it still owns the lock
      // (never released above), so there is nothing to restore: the run's
      // own teardown releases it when it settles.
      connection.stopRequested = false;
      return false;
    }
  }

  // ─── Thread visibility ────────────────────────────────────────────────
  //
  // The single rule every thread path applies (list, messages, events,
  // state, stop, delete, rename, and — via getThreadOwnership / the
  // cache — the async run and connect paths): the thread must belong to
  // the caller's org AND be owned by them — or carry no recorded owner
  // (legacy rows written when the runner ALS was absent are org-shared,
  // matching the deleteThread org-mate semantics). Solo mode (no runner
  // user) sees everything: one tenant, one operator.
  //
  // Without this, a signed-in member of any org could read another
  // tenant's conversation messages/events/state — or kill another
  // tenant's in-flight run — by knowing a thread id (leaked via logs,
  // Sentry breadcrumbs, screenshots). The runtime's thread endpoints
  // dispatch on threadId alone; the runner is where identity is available
  // (getRunnerUser), so the runner is where the check lives.
  //
  // A thread that is not in THIS process's cache is denied for
  // authenticated callers — fail-closed, same tradeoff deleteThread
  // documented (the caches are the source of truth for what this process
  // can serve; multi-instance SaaS needs the Redis migration).
  private threadVisible(
    t: Pick<LocalThreadEndpointRecord, "organizationId" | "createdById">,
    user: { id: string; orgId: string } | null,
  ): boolean {
    if (!user) return true;
    if (t.organizationId !== user.orgId) return false;
    return t.createdById === user.id || t.createdById === "";
  }

  // ─── LocalThreadEndpointRunner: 5 SYNC methods ────────────────────────
  //
  // These methods are called WITHOUT await by CopilotKit's runtime (see
  // node_modules/@copilotkit/runtime/.../handlers/intelligence/threads.mjs).
  // They MUST return synchronously. They read from the in-memory caches
  // populated by the async helpers below + captureThreadData + startConnect.

  listThreads(): LocalThreadEndpointRecord[] {
    const user = getRunnerUser();
    const all = Array.from(this.threadCache.values());
    if (!user) return all;
    // Filter at read time — the cache contains threads across orgs. The
    // org match is EXACT: the old `organizationId === ""` tolerance made
    // metadata rows with no recorded org visible to every org. Platform
    // admins do NOT bypass this filter — they see only their own threads
    // in their active org, same as everyone else.
    return all.filter((t) => this.threadVisible(t, user));
  }

  getThreadMessages(threadId: string): Message[] {
    const user = getRunnerUser();
    if (!user) return this.messageCache.get(threadId) ?? [];
    const cached = this.threadCache.get(threadId);
    // Cache-miss or foreign thread → indistinguishable empty response
    // (the sync contract can't return errors; empty is what an unknown
    // threadId already returned, so nothing new leaks).
    if (!cached || !this.threadVisible(cached, user)) return [];
    return this.messageCache.get(threadId) ?? [];
  }

  getThreadEvents(threadId: string): BaseEvent[] {
    const user = getRunnerUser();
    if (!user) return this.eventsCache.get(threadId) ?? [];
    const cached = this.threadCache.get(threadId);
    if (!cached || !this.threadVisible(cached, user)) return [];
    return this.eventsCache.get(threadId) ?? [];
  }

  getThreadState(threadId: string): Record<string, unknown> | null {
    const user = getRunnerUser();
    if (user) {
      const cached = this.threadCache.get(threadId);
      // Same visibility rule as the other sync readers — the state
      // snapshot is agent state, which can carry org-sensitive shapes.
      if (!cached || !this.threadVisible(cached, user)) return null;
    }
    const events = this.eventsCache.get(threadId) ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.type === EventType.STATE_SNAPSHOT) {
        const snapshot = (event as { snapshot?: unknown }).snapshot;
        if (snapshot && typeof snapshot === "object") {
          return snapshot as Record<string, unknown>;
        }
        return null;
      }
    }
    return null;
  }

  clearThreads(): void {
    // Deliberate no-op.
    //
    // CopilotKit's LocalThreadEndpointRunner interface requires this
    // method (it powers the demo's POST /threads/clear "Clear button"),
    // but a global wipe is not a meaningful operation for this runner:
    // PG is multi-tenant, the runner has no caller identity to scope a
    // delete by, and wiping run_state would delete live runs' lock rows
    // (concurrent-run corruption + unstoppable runs — see #97/#99). The
    // library itself documents that real-DB history "must not be wiped
    // this way". The HTTP path is refused at the copilotkit route (403,
    // test-pinned). If a real "clear everything" product need ever
    // appears, design it deliberately — scoping, auth, live-run handling
    // — rather than restoring this body.
  }

  /**
   * LocalThreadEndpointRunner ownership probe (runtime v2 thread-access
   * gate, see agent-runner.d.mts): `false` makes the runtime refuse the
   * caller's run on that thread with an HTTP error BEFORE any runner
   * state changes. Cache-only and synchronous by design — the declared
   * contract is a plain `boolean` — while the authoritative PG-backed
   * check stays in run() (getThreadOwnership): the runtime calls this
   * split "defense in depth", the handler pre-gates on what the cache
   * can see, the runner remains the source of truth. A cache miss
   * therefore returns true: an unknown thread is creatable (InMemory
   * canClaim semantics), and run()'s own PG check still denies foreign
   * ids. Post-restart, refreshCacheFromDB() repopulates the cache from
   * PG so the pre-gate matches the DB within the boot window.
   *
   * `scope.ownerId` is the id resolveLocalThreadOwner produced via the
   * runtime's identifyUser — which reads the same request context this
   * class scopes by (both come from the ALS stamped in the copilotkit
   * route handler). A disagreement means the request escaped that
   * wrapper: fail closed. Inert on runtime 1.65 (no caller) — this
   * exists for the 1.84 gate that pairs it with identifyUser on the
   * CopilotRuntime.
   */
  isThreadAccessible(threadId: string, scope?: { ownerId?: string }): boolean {
    const runnerUser = getRunnerUser();
    if (runnerUser && scope?.ownerId && scope.ownerId !== runnerUser.id) {
      return false;
    }
    const cached = this.threadCache.get(threadId);
    if (!cached) return true;
    return this.threadVisible(cached, runnerUser);
  }

  // ─── Async cache helpers (called from async paths) ────────────────────

  private async refreshCacheFromDB(): Promise<void> {
    // Load all threads + messages from PG into caches. Used on construction
    // and could be called on a timer for multi-instance refresh (future).
    const result = await query<{
      thread_id: string;
      first_created: Date;
      last_created: Date;
      agent_id: string | null;
      title: string | null;
      user_id: string | null;
      org_id: string | null;
    }>(`SELECT
           ar.thread_id,
           ar.first_created,
           ar.last_created,
           tm.agent_id,
           tm.title,
           tm.user_id,
           tm.org_id
         FROM (
           SELECT thread_id, MIN(created_at) AS first_created, MAX(created_at) AS last_created
           FROM agent_runs
           GROUP BY thread_id
         ) ar
         LEFT JOIN thread_metadata tm ON ar.thread_id = tm.thread_id
         -- Mission threads are driven by the mission worker, not the chat
         -- runtime; they belong to the Missions list, never Conversations.
         -- Filtering here (not only in the client) keeps them out even when
         -- the missions API is loading or disabled (503).
         LEFT JOIN missions m ON m.thread_id = ar.thread_id
         WHERE m.id IS NULL
         ORDER BY ar.last_created DESC`);

    // Build-then-swap: the whole fresh map is built from the snapshot
    // BEFORE any mutation, then swapped in by reference — no clear→fill
    // window in which concurrent writers could be clobbered by stale
    // rows (boot-time both maps are empty, but the documented
    // future-timer use would make the window real).
    const next = new Map<string, LocalThreadEndpointRecord>();
    for (const row of result.rows) {
      next.set(row.thread_id, {
        id: row.thread_id,
        name: row.title,
        agentId: row.agent_id ?? "default",
        organizationId: row.org_id ?? "",
        createdById: row.user_id ?? "",
        archived: false,
        createdAt: new Date(row.first_created).toISOString(),
        updatedAt: new Date(row.last_created).toISOString(),
      });
    }
    // Carve-out for writes that landed after the snapshot: a
    // captureThreadData (or rename) committing while this SELECT was in
    // flight updated the live cache with fresher data than the rows read
    // here — keep it (it also preserves threads seeded in-memory by
    // startRun whose first capture hasn't persisted yet). messageCache is
    // left alone entirely: its data is owned by capture/connect, never by
    // this refresh.
    for (const [threadId, record] of this.threadCache) {
      const snapshotRow = next.get(threadId);
      if (!snapshotRow || record.updatedAt > snapshotRow.updatedAt) {
        next.set(threadId, record);
      }
    }
    this.threadCache = next;
  }

  private async fetchThreadMessages(threadId: string): Promise<Message[]> {
    const result = await query<{ messages: Message[] }>(
      `SELECT messages FROM thread_messages WHERE thread_id = $1`,
      [threadId],
    );
    return result.rows[0]?.messages ?? [];
  }

  // ─── Thread mutations (used by /api/threads/[id] route) ───────────────

  async deleteThread(threadId: string, userId?: string, orgId?: string): Promise<boolean> {
    const uid = userId ?? getRunnerUser()?.id;
    const oid = orgId ?? getRunnerUser()?.orgId;
    if (uid) {
      // Ownership check reads from cache (sync) — the cache is the
      // source of truth for what this process can see. If a thread
      // exists in PG but not in this process's cache (e.g. created on
      // another instance), the ownership check fails. For single-instance
      // OSS deploys, this is fine. For multi-instance SaaS, see the
      // class doc on the future Redis migration.
      //
      // The org match is EXACT (threadVisible): the old three-way deny
      // condition let a metadata row with empty org_id AND empty owner
      // be deleted by ANY user of ANY org — the empty tolerance must not
      // widen the org boundary, only the owner half. Platform admins do
      // NOT bypass this check — they can only delete their own threads,
      // same as everyone else. Admin powers are limited to agent/user
      // management, not thread management.
      const cached = this.threadCache.get(threadId);
      if (!cached || !this.threadVisible(cached, { id: uid, orgId: oid ?? "" })) return false;
    }

    let deleted = false;
    await withTransaction(async (client) => {
      const r1 = await client.query(
        `DELETE FROM agent_runs WHERE thread_id = $1`,
        [threadId],
      );
      await client.query(`DELETE FROM run_state WHERE thread_id = $1`, [threadId]);
      await client.query(
        `DELETE FROM thread_messages WHERE thread_id = $1`,
        [threadId],
      );
      const r4 = await client.query(
        `DELETE FROM thread_metadata WHERE thread_id = $1`,
        [threadId],
      );
      await expireThreadAttachments(client, threadId);
      // Tombstone in the SAME transaction: from this commit on, the
      // deleted id is dead at the DB level — startRun refuses it and the
      // persistence window (storeRun + captureThreadData) skips writing —
      // closing the windows the in-memory marker below cannot see (a run
      // that registers after this method's map read, and a run that
      // starts after this commit and would otherwise pass the ownership
      // gate as a "creatable" brand-new thread). Opportunistic retention
      // sweep: every delete prunes tombstones past the retention window —
      // no background timer. The cutoff is computed in JS and passed as a
      // parameter (clock arithmetic in one place; pg-mem-compatible).
      await client.query(
        `INSERT INTO deleted_threads (thread_id) VALUES ($1)
         ON CONFLICT (thread_id) DO NOTHING`,
        [threadId],
      );
      // Sweep orphaned run_state rows behind tombstoned ids (#140): a
      // delete committing between teardownRun's re-release guard SELECT
      // and setRunState's upsert leaves a bare row for the deleted id —
      // invisible (boot reset clears it; startRun refuses the id) but
      // garbage that would otherwise outlive the tombstone. Runs BEFORE
      // the age prune below: the prune removes aged tombstones from the
      // table, and a sweep ordered after it would miss their run_state
      // rows. Sweeping every tombstoned id — not just the pruned ones —
      // cleans the orphan on the next delete; a tombstoned id's run_state
      // row is always orphaned (the delete tx removed it, startRun
      // refuses the id), so nothing load-bearing is touched.
      await client.query(
        `DELETE FROM run_state
         WHERE thread_id IN (SELECT thread_id FROM deleted_threads)`,
      );
      await client.query(
        `DELETE FROM deleted_threads WHERE deleted_at < $1`,
        [new Date(Date.now() - TOMBSTONE_RETENTION_MS)],
      );
      deleted = (r1.rowCount ?? 0) > 0 || (r4.rowCount ?? 0) > 0;
    });

    // Write-through: PG delete succeeded, now update the cache. The cache
    // clears and the resurrection marker happen REGARDLESS of the row
    // counts: a thread whose only existence is an in-flight FIRST run has
    // no persisted rows yet (the seed is in-memory; DB rows are written
    // by captureThreadData at run end), but it is still user-visible in
    // the sidebar and must not be resurrected by that run's final write.
    this.threadCache.delete(threadId);
    this.messageCache.delete(threadId);
    this.eventsCache.delete(threadId);
    // A run still streaming on this thread would otherwise resurrect it:
    // its final storeRun + captureThreadData re-insert the rows and
    // re-seed the sidebar cache (the run started before the delete, so
    // nothing else distinguishes its writes from a live thread's).
    // Mark the live connection — the run's persistence window checks
    // the flag and skips writing; the flag dies with the connection at
    // teardown, so a later run on a re-created thread id persists
    // normally. (In-process signal: on a multi-instance deploy a run
    // streaming on another instance would still resurrect — the same
    // single-instance assumption as the run-state boot reset.) The
    // tombstone committed above is the DB-level backstop for the runs
    // this marker cannot reach: one that registers its connection after
    // this map read, and one that starts after this commit.
    const active = ACTIVE_CONNECTIONS.get(threadId);
    if (active) active.threadDeleted = true;
    return deleted || active != null;
  }

  async renameThread(
    threadId: string,
    title: string,
    userId?: string,
    orgId?: string,
  ): Promise<boolean> {
    const uid = userId ?? getRunnerUser()?.id;
    const oid = orgId ?? getRunnerUser()?.orgId;
    if (uid) {
      // Same exact-org visibility rule as deleteThread (the empty-org
      // tolerance must not widen the org boundary).
      const cached = this.threadCache.get(threadId);
      if (!cached || !this.threadVisible(cached, { id: uid, orgId: oid ?? "" })) return false;
    }

    const result = await query(
      `UPDATE thread_metadata SET title = $1, updated_at = now() WHERE thread_id = $2`,
      [title, threadId],
    );
    const updated = (result.rowCount ?? 0) > 0;

    // Write-through: update the cache entry's name + updatedAt.
    if (updated) {
      const cached = this.threadCache.get(threadId);
      if (cached) {
        this.threadCache.set(threadId, {
          ...cached,
          name: title,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    return updated;
  }

  // ─── Private DB helpers (mirror SqliteAgentRunner internals) ──────────

  private async storeRun(
    threadId: string,
    runId: string,
    events: BaseEvent[],
    input: RunAgentInput,
    parentRunId?: string | null,
  ): Promise<void> {
    // Deleted-mid-run guard: the thread was deleted while this run was
    // streaming (deleteThread marks the live connection). Persisting now
    // would resurrect it — fresh agent_runs rows (and, via
    // captureThreadData, messages/metadata/cache) holding only this
    // run's data, silently undoing the user's deletion.
    if (ACTIVE_CONNECTIONS.get(threadId)?.threadDeleted) return;

    // Reserved dep keys (this run's injected secrets) come from the
    // runner ALS — storeRun only ever runs inside that scope. The
    // non-contract keys are added unconditionally so the redaction never
    // depends on ALS presence alone (mission_context +
    // mission_callback_token must never be persisted). See
    // redactReservedContext.
    const reserved = reservedDepKeysForRun();
    const compactedEvents = compactEvents(events).map((event) =>
      redactReservedEvent(event as { input?: { context?: unknown } }, reserved) as BaseEvent,
    );
    const safeInput = redactReservedContext(input as { context?: unknown }, reserved) as RunAgentInput;
    // The INSERT is conditional on the deleted_threads tombstone's
    // absence — one atomic statement, so a delete that committed before
    // this statement starts is honored even when the in-memory marker
    // above missed the run (a run that registered its connection after
    // deleteThread's map read). rowCount 0 = tombstoned: skip the
    // persistence AND the cache merge below (merging would re-seed the
    // sidebar with a thread that no longer exists in PG).
    const insert = (write: typeof query) => write(
      `INSERT INTO agent_runs (thread_id, run_id, parent_run_id, events, input, version)
       SELECT $1, $2, $3, $4::jsonb, $5::jsonb, $6::int
       WHERE NOT EXISTS (SELECT 1 FROM deleted_threads WHERE thread_id = $1)`,
      [
        threadId,
        runId,
        parentRunId ?? null,
        JSON.stringify(compactedEvents),
        JSON.stringify(safeInput),
        SCHEMA_VERSION,
      ],
    );
    const owner = getRunnerUser();
    const refs = attachmentReferences(input.messages ?? []);
    const result = refs.size && owner && events.some((event) => event.type === EventType.RUN_STARTED)
      ? await withTransaction(async (db) => {
          const result = await insert((sql, params) => db.query(sql, params));
          if (result.rowCount) await retainChatAttachments(db, owner, threadId, refs);
          return result;
        })
      : await insert(query);
    if ((result.rowCount ?? 0) === 0) return;
    // Read-through refresh: the sync readers (CopilotKit's runtime exposes
    // /threads/:id/events and /threads/:id/state backed by the caches) used
    // to serve the PRE-RUN history after a run — eventsCache was only ever
    // populated by connect(). Merge this run's persisted events into the
    // cache with the same verifier-safe treatment connect() applies before
    // replaying: RUN_ERROR filtered out, and any run left unterminated by
    // that filter closed with a synthetic RUN_FINISHED (AG-UI's verifier
    // locks on a replayed RUN_ERROR mid-stream AND on a RUN_STARTED that
    // follows an unterminated run).
    const priorEvents = this.eventsCache.get(threadId) ?? [];
    this.eventsCache.set(
      threadId,
      compactEvents(
        buildReplayEvents([...priorEvents, ...compactedEvents]),
      ),
    );
  }

  private async getHistoricRuns(threadId: string): Promise<AgentRunRecord[]> {
    // Recursive CTE walks the parent_run_id chain — portable SQL, works
    // unchanged on PG (originally from SqliteAgentRunner).
    const result = await query<{
      id: number;
      thread_id: string;
      run_id: string;
      parent_run_id: string | null;
      events: BaseEvent[];
      input: RunAgentInput;
      created_at: Date;
      version: number;
    }>(
      `WITH RECURSIVE run_chain AS (
         SELECT * FROM agent_runs
         WHERE thread_id = $1 AND parent_run_id IS NULL
         UNION ALL
         SELECT ar.* FROM agent_runs ar
         INNER JOIN run_chain rc ON ar.parent_run_id = rc.run_id
         WHERE ar.thread_id = $1
       )
       SELECT * FROM run_chain ORDER BY created_at ASC`,
      [threadId],
    );
    return result.rows;
  }

  private async getLatestRunId(threadId: string): Promise<string | null> {
    const result = await query<{ run_id: string }>(
      `SELECT run_id FROM agent_runs
       WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [threadId],
    );
    return result.rows[0]?.run_id ?? null;
  }

  private async setRunState(
    threadId: string,
    isRunning: boolean,
    runId?: string,
  ): Promise<void> {
    await query(
      `INSERT INTO run_state (thread_id, is_running, current_run_id, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (thread_id) DO UPDATE SET
         is_running = EXCLUDED.is_running,
         current_run_id = EXCLUDED.current_run_id,
         updated_at = EXCLUDED.updated_at`,
      [threadId, isRunning, runId ?? null],
    );
  }

  private async getRunState(threadId: string): Promise<{
    isRunning: boolean;
    currentRunId: string | null;
  }> {
    const result = await query<{ is_running: boolean; current_run_id: string | null }>(
      `SELECT is_running, current_run_id FROM run_state WHERE thread_id = $1`,
      [threadId],
    );
    return {
      isRunning: result.rows[0]?.is_running ?? false,
      currentRunId: result.rows[0]?.current_run_id ?? null,
    };
  }

  /**
   * Whether the events cache contains a runId the given snapshot lacks —
   * i.e. a storeRun merged a run committed AFTER the snapshot was read,
   * so the snapshot is stale and must not overwrite the cache (see the
   * startConnect read-through comment).
   */
  private cacheHoldsRunOutsideSnapshot(
    threadId: string,
    snapshotRunIds: Set<string>,
  ): boolean {
    const cached = this.eventsCache.get(threadId);
    if (!cached) return false;
    for (const event of cached) {
      const runId = (event as { runId?: unknown }).runId;
      if (typeof runId === "string" && runId !== "" && !snapshotRunIds.has(runId)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Atomically claim the run lock for a thread. The conditional upsert
   * only takes the lock when the stored state says not-running (the
   * ON CONFLICT ... WHERE guard), and RETURNING tells whether THIS call
   * won it — false means another run holds the lock (or won the race).
   */
  private async acquireRunState(
    threadId: string,
    runId: string,
  ): Promise<boolean> {
    const result = await query<{ is_running: boolean }>(
      `INSERT INTO run_state (thread_id, is_running, current_run_id, updated_at)
       VALUES ($1, true, $2, now())
       ON CONFLICT (thread_id) DO UPDATE SET
         is_running = true,
         current_run_id = EXCLUDED.current_run_id,
         updated_at = now()
       WHERE run_state.is_running = false
       RETURNING is_running`,
      [threadId, runId],
    );
    if (result.rows.length > 0) return true;

    // The lock is held. Distinguish a LIVE holder from a STALE row: this
    // process knows exactly which runs are actually active
    // (ACTIVE_CONNECTIONS — registered synchronously right after a
    // successful acquire, so no await can interleave between the two).
    // A row whose current_run_id has no live map entry was left behind by
    // a teardown whose release hit a transient DB failure (teardownRun is
    // best-effort) — without this recovery the thread stays wedged with
    // "Thread already running" until the next process restart. Steal it,
    // conditional on the SAME row we inspected so a concurrent legitimate
    // release/re-acquire between the read and the write can't be
    // clobbered (0 rows updated → someone else changed the state → not
    // ours to take).
    //
    // The liveness check is in-process by design: run_state is shared PG,
    // but a multi-instance deploy would need shared state for this (see
    // the class doc on the future Redis migration) — today the app is
    // single-instance, the same assumption the boot-time run-state reset
    // already makes.
    //
    // Grace window: any genuine holder registers its connection
    // synchronously after acquiring, so a map-absent row YOUNGER than the
    // grace cannot be stale — only a row that has been map-orphaned for
    // at least this long is stolen.
    const held = await query<{ current_run_id: string | null; updated_at: Date }>(
      `SELECT current_run_id, updated_at FROM run_state WHERE thread_id = $1`,
      [threadId],
    );
    const heldRow = held.rows[0];
    const heldRunId = heldRow?.current_run_id ?? null;
    const connection = ACTIVE_CONNECTIONS.get(threadId);
    if (connection && connection.runId != null && connection.runId === heldRunId) {
      return false; // genuinely running in this process
    }
    // Grace: a just-acquired lock registers its map entry SYNCHRONOUSLY
    // after the acquire returns (no await in between), so a map-absent
    // row younger than the grace is a winner still mid-registration in a
    // concurrent race — refuse it normally instead of stealing.
    const updatedAt = heldRow?.updated_at ? new Date(heldRow.updated_at).getTime() : NaN;
    const ageMs = Number.isFinite(updatedAt) ? Date.now() - updatedAt : Infinity;
    if (ageMs < STALE_LOCK_GRACE_MS) return false;
    const steal = await query<{ is_running: boolean }>(
      `UPDATE run_state SET is_running = true, current_run_id = $2, updated_at = now()
       WHERE thread_id = $1 AND is_running = true
         AND current_run_id IS NOT DISTINCT FROM $3
       RETURNING is_running`,
      [threadId, runId, heldRunId],
    );
    if (steal.rows.length > 0) {
      // The ids here are client-controlled — RunAgentInput.threadId/runId
      // are plain unbounded z.string() upstream — so bound the logged
      // rendering to the shared cap (#359). The lock identity itself stays
      // the full string: the conditional UPDATE above matched on it, which
      // is the only reason this branch is reachable.
      console.warn("[runner] stole a stale run lock (previous release failed)", {
        threadId: threadId.slice(0, TEXT_LIMIT),
        staleRunId: heldRunId?.slice(0, TEXT_LIMIT) ?? null,
        newRunId: runId.slice(0, TEXT_LIMIT),
      });
      return true;
    }
    return false;
  }

  /**
   * Shared end-of-run cleanup — called on EVERY exit path (success,
   * mid-run failure, pre-run failure). Two guarded steps:
   *
   * 1. Release the run lock only when THIS run still owns it: the
   *    `current_run_id` match fails when a successor run re-claimed the
   *    state after a boot reset — this run's teardown must not release
   *    the SUCCESSOR's lock (that would let a third run interleave with
   *    it). Note stop() no longer releases the lock itself: the aborted
   *    run keeps it through persistence and releases it HERE (see stop()).
   * 2. Remove the map entry only while it is still this run's OBJECT
   *    (identity check against the captured connection): a replacement
   *    run's entry keeps its agent/subject references — its stop button
   *    and event routing depend on them.
   *
   * Best-effort: the state step is individually guarded so a transient
   * DB failure can't skip the map cleanup (and vice versa). A release
   * that fails on a transient DB error does NOT wedge the thread
   * permanently: acquireRunState detects the stale row (current_run_id
   * with no live ACTIVE_CONNECTIONS entry) and steals it on the next
   * run attempt.
   */
  private async teardownRun(
    threadId: string,
    connection: ActiveConnectionContext,
    runId: string,
  ): Promise<void> {
    // The prev-run bridge lives in this run's scope — dispose it on every
    // exit path, before anything else (unconditional: even when a
    // replacement run has already replaced the map entry, the bridge is
    // still THIS run's and must not outlive it).
    connection.prevBridge?.unsubscribe();
    connection.prevBridge = undefined;
    try {
      const state = await this.getRunState(threadId);
      if (state.currentRunId === runId) {
        await this.setRunState(threadId, false);
      }
    } catch (err) {
      logError("[runner] run-state release failed", err, {
        threadId: threadId.slice(0, TEXT_LIMIT),
        runId: runId.slice(0, TEXT_LIMIT),
      });
    }
    if (ACTIVE_CONNECTIONS.get(threadId) === connection) {
      connection.agent = undefined;
      connection.runSubject = undefined;
      connection.currentEvents = undefined;
      ACTIVE_CONNECTIONS.delete(threadId);
    }
  }

  /**
   * Resolve a thread's ownership row from PG — the cross-process source of
   * truth for whether a threadId exists and who owns it. thread_metadata
   * carries the owner (null user/org on legacy rows → ""); a thread with
   * runs but no metadata row is treated as ownerless (the same shape the
   * cache refresh derives). Returns null when the thread doesn't exist at
   * all — the caller decides what "absent" means (startRun: creatable;
   * startConnect: nothing to replay). The thread cache deliberately isn't
   * consulted here: it's per-process and empty right after boot, so a
   * cache-missed EXISTING thread must still resolve its real owner.
   */
  private async getThreadOwnership(
    threadId: string,
  ): Promise<
    Pick<LocalThreadEndpointRecord, "organizationId" | "createdById"> | null
  > {
    const meta = await query<{ user_id: string | null; org_id: string | null }>(
      `SELECT user_id, org_id FROM thread_metadata WHERE thread_id = $1`,
      [threadId],
    );
    if (meta.rows[0]) {
      return {
        organizationId: meta.rows[0].org_id ?? "",
        createdById: meta.rows[0].user_id ?? "",
      };
    }
    const runs = await query<{ has_runs: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM agent_runs WHERE thread_id = $1) AS has_runs`,
      [threadId],
    );
    if (runs.rows[0]?.has_runs) {
      return { organizationId: "", createdById: "" };
    }
    return null;
  }

  // ─── Thread snapshot capture (preserved from PersistentAgentRunner) ────

  private async captureThreadData(request: AgentRunnerRunRequest): Promise<void> {
    // Deleted-mid-run guard (see storeRun): a thread deleted while this
    // run streamed must not be resurrected by the run's final write.
    if (ACTIVE_CONNECTIONS.get(request.threadId)?.threadDeleted) return;
    // DB-level backstop for the runs the in-memory marker cannot reach
    // (a connection registered after deleteThread's map read): a
    // tombstoned thread id is dead — no snapshot writes, no cache re-seed.
    if (await this.isThreadTombstoned(request.threadId)) return;

    const agentId = request.agent.agentId ?? "default";
    const agentMessages = (request.agent as unknown as { messages?: Message[] }).messages;
    const messages = agentMessages && withoutApprovalMessages(agentMessages);
    const userId = getRunnerUser()?.id ?? null;
    const orgId = getRunnerUser()?.orgId ?? null;

    if (messages && messages.length > 0) {
      await query(
        `INSERT INTO thread_messages (thread_id, messages, updated_at)
         VALUES ($1, $2::jsonb, now())
         ON CONFLICT (thread_id) DO UPDATE SET
           messages = EXCLUDED.messages,
           updated_at = EXCLUDED.updated_at`,
        [request.threadId, JSON.stringify(messages)],
      );
    }

    const existing = await query<{ title: string | null; user_id: string | null }>(
      `SELECT title, user_id FROM thread_metadata WHERE thread_id = $1`,
      [request.threadId],
    );

    const title = existing.rows[0]?.title ?? this.deriveTitle(messages ?? []);
    const effectiveUserId = existing.rows[0]?.user_id ?? userId;

    await query(
      `INSERT INTO thread_metadata (thread_id, agent_id, title, updated_at, user_id, org_id)
       VALUES ($1, $2, $3, now(), $4, $5)
       ON CONFLICT (thread_id) DO UPDATE SET
         agent_id = EXCLUDED.agent_id,
         title = COALESCE(thread_metadata.title, EXCLUDED.title),
         updated_at = EXCLUDED.updated_at`,
      [request.threadId, agentId, title, effectiveUserId ?? null, orgId],
    );

    // ─── Write-through cache update ───────────────────────────────────
    // PG writes succeeded — now update the in-memory caches so the sync
    // LocalThreadEndpointRunner methods (called by useThreads immediately
    // after onRunFinalized) see the fresh data.
    const nowIso = new Date().toISOString();
    const prev = this.threadCache.get(request.threadId);
    this.threadCache.set(request.threadId, {
      id: request.threadId,
      name: title,
      agentId,
      organizationId: orgId ?? "",
      createdById: effectiveUserId ?? "",
      archived: false,
      createdAt: prev?.createdAt ?? nowIso,
      updatedAt: nowIso,
    });
    if (messages && messages.length > 0) {
      // Serialized against startConnect's read-through fetch+write (see
      // msgCacheKey): a connect whose message SELECT snapshot predates
      // this capture's commit can still be parked mid-fetch — its stale
      // write must land BEFORE this fresh one, never after.
      await withKeyedLock(msgCacheKey(request.threadId), async () => {
        this.messageCache.set(request.threadId, messages);
      });
    }
  }

  private deriveTitle(messages: Message[]): string | null {
    const firstUser = messages.find((m) => m.role === "user");
    let content = firstUser?.content;
    if (Array.isArray(content)) {
      const text = content.filter((part) => part.type === "text").find((part) => part.text.trim());
      const file = content.find((part) => part.type === "image" || part.type === "document");
      content = text?.text || file?.metadata?.filename;
    }
    if (typeof content !== "string" || !content) return null;
    return content.length > 50 ? content.slice(0, 50) + "..." : content;
  }

  /**
   * Whether the thread id carries a deleted_threads tombstone — the
   * DB-level fact (committed atomically with deleteThread's row deletes)
   * that the id is dead. Gates the run start (startRun refuses the id)
   * and the persistence window (storeRun's conditional INSERT,
   * captureThreadData's skip) so a delete vs. run race can neither
   * resurrect the thread nor leave orphan rows behind it.
   */
  private async isThreadTombstoned(threadId: string): Promise<boolean> {
    const result = await query(
      `SELECT 1 FROM deleted_threads WHERE thread_id = $1`,
      [threadId],
    );
    return result.rows.length > 0;
  }
}

/**
 * The mission dossier — the compact, persistent memory rendered into every
 * cycle prompt, plus the merge rules the worker applies after a report.
 *
 * Why a dossier at all: the agent's Agno session history is short and can be
 * pruned; the dossier is the contract that makes a mission resumable across
 * cycles, workers, and restarts. The worker owns its shape: the agent may
 * merge `state`, but can never overwrite the user-authored goal/success
 * criteria/constraints or the worker-owned plan/artifacts.
 *
 * Two safety passes live here:
 * - secret-shaped state keys (tokens/keys/passwords) are redacted at merge
 *   time AND at render time (defense in depth), and
 * - the worker passes the run's secret values for a final exact-value scrub
 *   before anything reaches the prompt.
 */

import {
  MAX_DOSSIER_DECISIONS,
  MAX_DOSSIER_STATE_BYTES,
  MAX_RECENT_MESSAGE_CHARS,
  missionArtifactRefSchema,
  missionDecisionSchema,
  missionDossierSchema,
  missionLastReportSchema,
  serializedBytes,
} from "./schemas";
import type {
  BlockerKind,
  Mission,
  MissionArtifactRef,
  MissionDossier,
  MissionLastReport,
} from "./types";
import type { MissionReport } from "./schemas";

/** Reserve space for the entire validated brief plus bounded working memory. */
export const MAX_RENDERED_DOSSIER_CHARS = 36_000;
const MAX_STATE_KEYS = 100;
// A single value can be as large as a whole report state; the merged blob
// is what gets the 32 KB cap.
const MAX_STATE_STRING = MAX_DOSSIER_STATE_BYTES;
const MAX_STATE_DEPTH = 6;
const SECRET_KEY_RE =
  /(api[-_]?key|private[-_]?key|access[-_]?key|client[-_]?key|secret|token|password|passwd|passphrase|credential|authorization|cookie|session)/i;

export function emptyDossier(): MissionDossier {
  return {
    state: {},
    decisions: [],
    artifacts: [],
    draftIds: [],
    recentMessages: [],
  };
}

/**
 * Parse a stored JSONB dossier field-by-field. An all-or-nothing parse would
 * let one bad field (an overlong note, an unknown decision shape) wipe the
 * mission's entire durable memory; instead each field falls back
 * independently.
 */
export function parseDossier(raw: unknown): MissionDossier {
  const value = isPlainObject(raw) ? raw : {};
  const state = isPlainObject(value.state) ? value.state : {};

  const decisions = Array.isArray(value.decisions)
    ? value.decisions
        .map((item) => missionDecisionSchema.safeParse(item))
        .filter((parsed) => parsed.success)
        .map((parsed) => parsed.data)
        .slice(-MAX_DOSSIER_DECISIONS)
    : [];

  const artifacts = Array.isArray(value.artifacts)
    ? value.artifacts
        .map((item) => missionArtifactRefSchema.safeParse(item))
        .filter((parsed) => parsed.success)
        .map((parsed) => parsed.data)
        .slice(-100)
    : [];

  const draftIds = Array.isArray(value.draftIds)
    ? value.draftIds
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.slice(0, 200))
        .slice(-100)
    : [];

  const lastReport = missionLastReportSchema.safeParse(value.lastReport);

  const recentMessages = Array.isArray(value.recentMessages)
    ? value.recentMessages
        .filter((text): text is string => typeof text === "string" && text.length > 0)
        .map((text) => text.slice(0, MAX_RECENT_MESSAGE_CHARS))
        .slice(-10)
    : [];

  return {
    state,
    decisions,
    // Old rows (or a future writer bug) may exceed the schema cap; keep the
    // memory by truncating rather than dropping the whole field.
    notes:
      typeof value.notes === "string" ? value.notes.slice(0, 8000) : undefined,
    artifacts,
    draftIds,
    lastReport: lastReport.success ? lastReport.data : undefined,
    recentMessages,
  };
}

export function dossierToJson(dossier: MissionDossier): string {
  return JSON.stringify(missionDossierSchema.parse(dossier));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Sanitize arbitrary agent state for storage/rendering: secret-shaped keys
 * become "[redacted]", strings are bounded, and the depth/width is capped so
 * one report cannot bloat the dossier.
 */
export function sanitizeState(
  value: unknown,
  depth = 0,
): unknown {
  if (typeof value === "string") {
    return value.length > MAX_STATE_STRING
      ? `${value.slice(0, MAX_STATE_STRING)}…`
      : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value === null) return null;
  if (depth >= MAX_STATE_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((item) => sanitizeState(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value).slice(0, MAX_STATE_KEYS)) {
      out[key] = SECRET_KEY_RE.test(key)
        ? "[redacted]"
        : sanitizeState(child, depth + 1);
    }
    return out;
  }
  // undefined/function/symbol/bigint — not JSON state.
  return null;
}

/**
 * Merge a report's `state` into the dossier's namespaced state object. Never
 * touches goal/success criteria/constraints/plan/artifacts (those live on the
 * mission row or are worker-owned).
 *
 * The merged blob is capped: when the old state no longer fits next to the
 * new one, the NEW state wins (it describes the latest cycle) and as many old
 * keys as fit are carried over. This is deterministic and avoids silently
 * dropping the fresh state.
 */
export function mergeDossierState(
  dossier: MissionDossier,
  state: Record<string, unknown> | undefined,
): MissionDossier {
  if (!state) return dossier;
  const sanitized = sanitizeState(state);
  if (!isPlainObject(sanitized)) return dossier;

  const merged: Record<string, unknown> = { ...dossier.state, ...sanitized };
  if (serializedBytes(merged) <= MAX_DOSSIER_STATE_BYTES) {
    return { ...dossier, state: merged };
  }

  const next: Record<string, unknown> = { ...sanitized };
  let bytes = serializedBytes(next);
  for (const [key, value] of Object.entries(dossier.state)) {
    if (key in next) continue;
    const candidate = { ...next, [key]: value };
    if (serializedBytes(candidate) > MAX_DOSSIER_STATE_BYTES) continue;
    next[key] = value;
    bytes = serializedBytes(next);
  }
  // A single report state is itself capped at 8 KB by the report schema, so
  // this always fits; the guard is for direct store callers.
  if (bytes > MAX_DOSSIER_STATE_BYTES) {
    return {
      ...dossier,
      state: { truncated: true },
    };
  }
  return { ...dossier, state: next };
}

export function appendDecision(
  dossier: MissionDossier,
  text: string,
  at: Date = new Date(),
): MissionDossier {
  const decisions = [
    ...dossier.decisions,
    { at: at.toISOString(), text: text.slice(0, 2000) },
  ].slice(-MAX_DOSSIER_DECISIONS);
  return { ...dossier, decisions };
}

export function addArtifactRefs(
  dossier: MissionDossier,
  refs: MissionArtifactRef[],
): MissionDossier {
  const byId = new Map(dossier.artifacts.map((a) => [a.id, a]));
  for (const ref of refs) byId.set(ref.id, ref);
  return {
    ...dossier,
    artifacts: [...byId.values()].slice(-100),
  };
}

export function addRecentMessage(
  dossier: MissionDossier,
  text: string,
): MissionDossier {
  const trimmed = text.trim();
  if (!trimmed) return dossier;
  return {
    ...dossier,
    recentMessages: [
      ...dossier.recentMessages,
      trimmed.slice(0, MAX_RECENT_MESSAGE_CHARS),
    ].slice(-10),
  };
}

export function setLastReport(
  dossier: MissionDossier,
  report: Pick<MissionReport, "status" | "summary" | "next_step">,
): MissionDossier {
  const lastReport: MissionLastReport = {
    status: report.status,
    summary: report.summary.slice(0, 2000),
  };
  if (report.next_step) lastReport.nextStep = report.next_step.slice(0, 1000);
  return { ...dossier, lastReport };
}

/** Apply a report's durable fields to the dossier (plan/status are the
 *  worker's job; this only owns memory). */
export function applyReportToDossier(
  dossier: MissionDossier,
  report: MissionReport,
  at: Date = new Date(),
): MissionDossier {
  let next = mergeDossierState(dossier, report.state);
  if (report.handoff) next = { ...next, notes: report.handoff };
  if (report.decision && next.decisions.at(-1)?.text !== report.decision) {
    next = appendDecision(next, report.decision, at);
  }
  next = setLastReport(next, report);
  next = addRecentMessage(next, report.summary);
  return next;
}

/** Escape a literal for use inside a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace exact secret values (the per-run model/tool keys the worker knows
 * about) with "[redacted]". Values shorter than 4 chars are skipped — a
 * 1-char key would scrub the whole prompt.
 */
export function redactSecretValues(
  text: string,
  secretValues: readonly string[],
): string {
  let result = text;
  for (const secret of secretValues) {
    if (secret.length < 4) continue;
    result = result.replace(new RegExp(escapeRegExp(secret), "g"), "[redacted]");
  }
  return result;
}

function renderState(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  if (depth >= 4) return "[…]";
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((v) => renderState(v, depth + 1));
    return items.length ? `[${items.join(", ")}]` : "[]";
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value).slice(0, 30);
    if (entries.length === 0) return "{}";
    return entries
      .map(([k, v]) => `${k}: ${renderState(v, depth + 1)}`)
      .join("; ");
  }
  return String(value);
}

export interface RenderDossierOptions {
  /** Exact secret values to scrub (gate-delivered keys, never mission state). */
  redactValues?: readonly string[];
  maxChars?: number;
}

export interface RenderDossierContext {
  mission: Pick<
    Mission,
    | "title"
    | "goal"
    | "successCriteria"
    | "constraints"
    | "plan"
    | "dossier"
    | "status"
    | "approvalMode"
  >;
  openBlocker?: {
    kind: BlockerKind;
    title: string;
    detail: string;
  } | null;
}

/**
 * Per-section character budgets. The sum leaves room for headings
 * inside the render cap while guaranteeing that a verbose goal/constraints
 * can never consume the budget of — and cut off — the agent's durable memory
 * (plan, decisions, last report, state) at the tail.
 */
const SECTION_BUDGETS = {
  goal: 4_100,
  successCriteria: 8_000,
  constraints: 8_000,
  plan: 1_400,
  decisions: 1_400,
  artifacts: 900,
  draftIds: 400,
  blocker: 1_400,
  lastReport: 3_100,
  notes: 1_500,
  recentMessages: 1_500,
  state: 1_400,
} as const;

function section(heading: string, body: string, maxChars: number): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  const text =
    trimmed.length > maxChars
      ? `${[...trimmed].slice(0, maxChars).join("")}…`
      : trimmed;
  return `${heading}\n${text}\n`;
}

/**
 * Render the dossier in the fixed order from plan §7.1: goal, success
 * criteria, constraints, plan, decisions, artifacts, open blockers, last
 * report, recent messages. Queued user messages are rendered by the cycle
 * prompt template separately (never twice), so they are not accepted here.
 */
export function renderDossier(
  context: RenderDossierContext,
  options: RenderDossierOptions = {},
): string {
  const { mission } = context;
  const dossier = mission.dossier;
  const maxChars = options.maxChars ?? MAX_RENDERED_DOSSIER_CHARS;

  const lines: string[] = [];
  lines.push(
    section(
      "GOAL",
      `${mission.goal}\n(approval mode: ${mission.approvalMode}; status: ${mission.status})`,
      SECTION_BUDGETS.goal,
    ),
  );
  lines.push(
    section(
      "SUCCESS CRITERIA",
      mission.successCriteria ?? "",
      SECTION_BUDGETS.successCriteria,
    ),
  );
  lines.push(
    section(
      "CONSTRAINTS",
      mission.constraints ?? "",
      SECTION_BUDGETS.constraints,
    ),
  );

  if (mission.plan.length > 0) {
    lines.push(
      section(
        "PLAN",
        mission.plan
          .map((step, i) => `${i + 1}. [${step.status}] ${step.step}`)
          .join("\n"),
        SECTION_BUDGETS.plan,
      ),
    );
  }

  if (dossier.decisions.length > 0) {
    lines.push(
      section(
        "DECISIONS",
        dossier.decisions
          .slice(-20)
          .reverse()
          .map((d) => `- ${d.at.slice(0, 10)}: ${d.text}`)
          .join("\n"),
        SECTION_BUDGETS.decisions,
      ),
    );
  }

  if (dossier.artifacts.length > 0) {
    lines.push(
      section(
        "ARTIFACTS",
        dossier.artifacts
          .slice(-50)
          .reverse()
          .map((a) => `- ${a.name} (id: ${a.id})`)
          .join("\n"),
        SECTION_BUDGETS.artifacts,
      ),
    );
  }

  if (dossier.draftIds.length > 0) {
    lines.push(
      section(
        "DRAFT IDS",
        dossier.draftIds.slice(-50).reverse().map((id) => `- ${id}`).join("\n"),
        SECTION_BUDGETS.draftIds,
      ),
    );
  }

  if (context.openBlocker) {
    const b = context.openBlocker;
    lines.push(
      section(
        `OPEN BLOCKER (${b.kind})`,
        `${b.title}\n${b.detail}`,
        SECTION_BUDGETS.blocker,
      ),
    );
  }

  if (dossier.lastReport) {
    const r = dossier.lastReport;
    const next = r.nextStep ? `\nnext step: ${r.nextStep}` : "";
    lines.push(
      section(
        "LAST REPORT",
        `[${r.status}] ${r.summary}${next}`,
        SECTION_BUDGETS.lastReport,
      ),
    );
  }

  if (dossier.notes) {
    lines.push(section("NOTES", dossier.notes, SECTION_BUDGETS.notes));
  }

  if (dossier.recentMessages.length > 0) {
    lines.push(
      section(
        "RECENT MESSAGES",
        dossier.recentMessages.slice().reverse().map((m) => `- ${m}`).join("\n"),
        SECTION_BUDGETS.recentMessages,
      ),
    );
  }

  if (Object.keys(dossier.state).length > 0) {
    lines.push(
      section("AGENT STATE", renderState(sanitizeState(dossier.state)), SECTION_BUDGETS.state),
    );
  }

  let text = lines.join("\n").trim();
  if (text.length > maxChars) {
    // Slice by code point so a surrogate pair is never split.
    text = `${[...text].slice(0, maxChars).join("")}\n…[dossier truncated]`;
  }
  if (options.redactValues && options.redactValues.length > 0) {
    text = redactSecretValues(text, options.redactValues);
  }
  return text;
}

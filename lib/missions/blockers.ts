/**
 * Typed views over a mission blocker's free-form `payload`.
 *
 * Two producers write blockers and their payloads disagree on nesting:
 *
 * - the builder run gate stores the request fields at the top level
 *   (`provider`, `fields`, `resolution`, `connectors`, …),
 * - an agent report stores them under `payload.request`.
 *
 * The card and the resolver both need one tolerant reader, so this module
 * merges the two shapes without trusting either: every field is re-read and
 * bounded, and unknown payloads degrade to a plain title/detail card.
 *
 * This file is deliberately dependency-free (types only) so client
 * components can import it without pulling server code into the bundle.
 */

import type { BlockerKind } from "./types";

export type ToolBlockerResolutionKind =
  | "add_to_agent"
  | "enable_toolkit"
  | "add_connector"
  | "build_integration";

export type ToolBlockerActorKind =
  | "author"
  | "org_admin"
  | "platform_admin"
  | "developer";

export interface ToolBlockerActor {
  kind: ToolBlockerActorKind;
  /** A person's display name when known; null reads as the role alone. */
  name: string | null;
}

export interface ToolBlockerCandidate {
  label: string;
  action: ToolBlockerResolutionKind;
}

export interface ToolBlockerOutcome {
  /** True when the blocker's cause is already fixed (the tool/connector is
   *  attached and usable); resolving is allowed. */
  attached: boolean;
  resolution: ToolBlockerResolutionKind;
  actor: ToolBlockerActor;
  reason: string;
  candidates: ToolBlockerCandidate[];
  /** False when the platform catalog could not be read. A resolve attempt
   *  then has no evidence the gap is fixed and must not claim it is. */
  catalogAvailable: boolean;
}

export interface PublicMissionBlocker {
  id: string;
  kind: BlockerKind;
  status: "open";
  title: string;
  detail: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface MissionBlockerField {
  key: string;
  label: string;
}

export interface MissionBlockerQuestion {
  key: string;
  label: string;
  type: "text" | "select";
  options: string[];
  placeholder: string | null;
}

export interface MissionBlockerConnectorRef {
  id: string;
  name: string;
}

export interface NormalizedMissionBlocker {
  kind: BlockerKind;
  provider: string | null;
  providerLabel: string | null;
  code: string | null;
  message: string | null;
  reason: string | null;
  questions: MissionBlockerQuestion[];
  /** True when the payload declared a non-empty `questions` list, even if no
   *  entry could be normalized. Callers must not resolve such an input
   *  blocker as if it had no questions. */
  hasDeclaredQuestions: boolean;
  fields: MissionBlockerField[];
  stage: string | null;
  scopes: string[];
  hasAppCredentials: boolean | null;
  authUrl: string | null;
  service: string | null;
  capability: string | null;
  connectors: MissionBlockerConnectorRef[];
  toolGap: ToolBlockerOutcome | null;
}

export interface ToolBlockerRequest {
  service: string | null;
  capability: string | null;
  connectors: MissionBlockerConnectorRef[];
}

const RESOLUTION_KINDS: readonly ToolBlockerResolutionKind[] = [
  "add_to_agent",
  "enable_toolkit",
  "add_connector",
  "build_integration",
];

/**
 * `credentials` stores a provider slug (`^\w[\w-]*$`, ≤64) and field names
 * (`^\w+$`, ≤64). A blocker's provider/field keys are model- or gate-authored,
 * so the secret route checks them against the same shape before it writes —
 * otherwise `setCredential` rejects a bad key as an exception (500) instead
 * of the route answering a validation 400.
 */
export function isCredentialProvider(value: string): boolean {
  return value.length <= 64 && /^\w[\w-]*$/.test(value);
}

export function isCredentialFieldKey(value: string): boolean {
  return value.length <= 64 && /^\w+$/.test(value);
}

const ACTOR_KINDS: readonly ToolBlockerActorKind[] = [
  "author",
  "org_admin",
  "platform_admin",
  "developer",
];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

function readFields(value: unknown): MissionBlockerField[] {
  if (!Array.isArray(value)) return [];
  const fields: MissionBlockerField[] = [];
  for (const item of value.slice(0, 50)) {
    const entry = record(item);
    const key = text(entry?.key);
    if (!key) continue;
    fields.push({ key, label: text(entry?.label) ?? key });
  }
  return fields;
}

const SELECT_TYPES = new Set([
  "select",
  "single_choice",
  "single-choice",
  "single choice",
  "multi_choice",
  "multi-choice",
  "multi choice",
  "multiple_choice",
  "choice",
  "dropdown",
  "radio",
]);

function readQuestionType(value: unknown): "text" | "select" {
  if (typeof value !== "string") return "text";
  return SELECT_TYPES.has(value.trim().toLowerCase()) ? "select" : "text";
}

/** Choice options may be plain strings or `{label, value}` objects. */
function readQuestionOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const options: string[] = [];
  for (const item of value.slice(0, 50)) {
    if (typeof item === "string" && item.trim()) {
      options.push(item.trim());
      continue;
    }
    const entry = record(item);
    if (!entry) continue;
    const label =
      text(entry.label) ?? text(entry.value) ?? text(entry.text) ?? text(entry.name);
    if (label) options.push(label);
  }
  return options;
}

/**
 * Read an input blocker's questions. The canonical shape is
 * `{key, label, type: "text"|"select", options, placeholder}`, but agents
 * have reported legacy aliases (`{id, question, type: "single_choice"}`),
 * so both are accepted and normalized into the canonical view.
 */
function readQuestions(value: unknown): MissionBlockerQuestion[] {
  if (!Array.isArray(value)) return [];
  const questions: MissionBlockerQuestion[] = [];
  // The public payload sanitizer caps arrays at 50; the route validates the
  // same list, so a longer stored payload cannot ask for answers the card
  // never renders.
  for (const item of value.slice(0, 50)) {
    const entry = record(item);
    const key = text(entry?.key) ?? text(entry?.id) ?? text(entry?.name);
    if (!key) continue;
    questions.push({
      key,
      label:
        text(entry?.label) ??
        text(entry?.question) ??
        text(entry?.title) ??
        text(entry?.prompt) ??
        key,
      type: readQuestionType(entry?.type ?? entry?.kind),
      options: readQuestionOptions(entry?.options ?? entry?.choices),
      placeholder: text(entry?.placeholder) ?? text(entry?.hint),
    });
  }
  return questions;
}

function readConnectors(value: unknown): MissionBlockerConnectorRef[] {
  if (!Array.isArray(value)) return [];
  const connectors: MissionBlockerConnectorRef[] = [];
  for (const item of value.slice(0, 50)) {
    const entry = record(item);
    const id = text(entry?.id);
    const name = text(entry?.name);
    if (!id || !name) continue;
    connectors.push({ id, name });
  }
  return connectors;
}

function readToolGap(value: unknown): ToolBlockerOutcome | null {
  const gap = record(value);
  if (!gap) return null;
  const resolution = gap.resolution;
  if (
    typeof resolution !== "string" ||
    !RESOLUTION_KINDS.includes(resolution as ToolBlockerResolutionKind)
  ) {
    return null;
  }
  const actor = record(gap.actor);
  const actorKind = actor?.kind;
  const candidates = Array.isArray(gap.candidates)
    ? gap.candidates.flatMap((item) => {
        const candidate = record(item);
        const label = text(candidate?.label);
        const action = candidate?.action;
        if (
          !label ||
          typeof action !== "string" ||
          !RESOLUTION_KINDS.includes(action as ToolBlockerResolutionKind)
        ) {
          return [];
        }
        return [{ label, action: action as ToolBlockerResolutionKind }];
      })
    : [];
  return {
    attached: gap.attached === true,
    resolution: resolution as ToolBlockerResolutionKind,
    actor:
      typeof actorKind === "string" &&
      ACTOR_KINDS.includes(actorKind as ToolBlockerActorKind)
        ? {
            kind: actorKind as ToolBlockerActorKind,
            name: text(actor?.name),
          }
        : { kind: "author", name: null },
    reason: text(gap.reason) ?? "",
    candidates,
    catalogAvailable: gap.catalogAvailable !== false,
  };
}

/**
 * Merge top-level gate fields with an agent-reported `request`. The nested
 * request wins where both exist (it is the blocker's actual ask), while the
 * gate's metadata (`meta`, `connectors`) stays reachable for the card.
 */
function mergedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const request = record(payload.request);
  return request ? { ...payload, ...request } : payload;
}

export function readToolBlockerRequest(
  payload: Record<string, unknown>,
): ToolBlockerRequest {
  const source = mergedPayload(payload);
  const meta = record(source.meta) ?? record(payload.meta);
  return {
    service: text(source.service),
    capability: text(source.capability),
    connectors: readConnectors(
      source.connectors ?? meta?.connectors ?? payload.connectors,
    ),
  };
}

export function normalizeMissionBlocker(
  blocker: Pick<PublicMissionBlocker, "kind" | "payload">,
): NormalizedMissionBlocker {
  const source = mergedPayload(blocker.payload);
  const meta = record(source.meta) ?? record(blocker.payload.meta);
  const toolGap =
    readToolGap(blocker.payload.toolGap) ??
    readToolGap(source.toolGap) ??
    (() => {
      // A blocker stored before the resolver ran still carries the gate's
      // coarse resolution string; render it, just without an actor.
      const resolution = text(source.resolution);
      if (
        !resolution ||
        !RESOLUTION_KINDS.includes(resolution as ToolBlockerResolutionKind)
      ) {
        return null;
      }
      return {
        attached: false,
        resolution: resolution as ToolBlockerResolutionKind,
        actor: { kind: "author" as const, name: null },
        reason: text(source.message) ?? text(source.reason) ?? "",
        candidates: [],
        catalogAvailable: true,
      };
    })();

  return {
    kind: blocker.kind,
    provider: text(source.provider),
    providerLabel: text(source.providerLabel),
    code: text(source.code),
    message: text(source.message),
    reason: text(source.reason),
    questions: readQuestions(source.questions),
    hasDeclaredQuestions:
      Array.isArray(source.questions) && source.questions.length > 0,
    fields: readFields(source.fields),
    stage: text(source.stage),
    scopes: stringList(source.scopes),
    hasAppCredentials: bool(source.hasAppCredentials),
    authUrl: text(source.authUrl),
    service: text(source.service),
    capability: text(source.capability),
    connectors: readConnectors(
      source.connectors ?? meta?.connectors ?? blocker.payload.connectors,
    ),
    toolGap,
  };
}

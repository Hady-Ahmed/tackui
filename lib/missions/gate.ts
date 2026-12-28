/**
 * Mission blocker mapping for the builder run gate (plan §8.4).
 *
 * The gate returns structured `blockers[]`; the worker never parses the 402
 * prose. A `config` blocker (model or catalog configuration) pauses
 * the mission with `mission_config` — there is nothing a mission card can
 * collect. Every other kind becomes the mission's single open blocker:
 * secret → `secret`, connection → `connection`, tool/connector → `tool`,
 * input → `input`.
 */

import type {
  BuilderRunResolution,
  RunGateBlocker,
} from "@/lib/agents/run-gate";
import { appToolName } from "@/lib/integrations/composio/contract";
import type { BlockerKind, PausedReason } from "./types";

export interface MissionGateBlockerDraft {
  kind: BlockerKind;
  title: string;
  detail: string;
  payload: Record<string, unknown>;
}

export type MissionGateOutcome =
  | { action: "run"; resolution: BuilderRunResolution }
  | { action: "pause"; reason: PausedReason; detail: string }
  | { action: "blocker"; blocker: MissionGateBlockerDraft };

function humanProvider(provider: string | undefined): string {
  if (!provider) return "this Mission";
  return provider
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** Non-secret identification of every blocker, for the card + journal. The
 *  human `message` is safe to store (it is the same copy the 402 carries);
 *  credential field keys are field NAMES, never values. */
function summarized(blocker: RunGateBlocker): Record<string, unknown> {
  return {
    kind: blocker.kind,
    code: blocker.code,
    message: blocker.message,
    ...(blocker.provider ? {
      provider: blocker.code === "APP_CONNECTION_REQUIRED" ? appToolName(blocker.provider) : blocker.provider,
    } : {}),
    ...(blocker.providerLabel ? { providerLabel: blocker.providerLabel } : {}),
    ...(blocker.fields
      ? { fields: blocker.fields.map((field) => ({ ...field })) }
      : {}),
    ...(blocker.resolution ? { resolution: blocker.resolution } : {}),
    ...(blocker.stage ? { stage: blocker.stage } : {}),
    ...(blocker.meta ? { meta: blocker.meta } : {}),
  };
}

export function mapRunGateBlocker(blocker: RunGateBlocker): MissionGateBlockerDraft {
  const provider = blocker.provider;
  switch (blocker.kind) {
    case "secret":
      return {
        kind: "secret",
        title: provider
          ? `Add credentials for ${humanProvider(provider)}`
          : "Add credentials",
        detail: blocker.message,
        payload: {
          provider: provider ?? null,
          fields: blocker.fields ?? [],
          resolution: blocker.resolution ?? "add_to_agent",
          ...summarized(blocker),
        },
      };
    case "connection":
      return {
        kind: "connection",
        title: provider
          ? `Connect ${blocker.providerLabel ?? humanProvider(provider)}`
          : "Connect an account",
        detail: blocker.message,
        payload: {
          provider: provider ?? null,
          stage: blocker.stage ?? "oauth",
          // The gate/snapshot can carry scopes, app-credential readiness, and
          // the authorize URL in `meta`; keep them additive and non-secret.
          ...(blocker.meta ?? {}),
          resolution: "add_connector",
          ...summarized(blocker),
        },
      };
    case "tool":
      return {
        kind: "tool",
        title: "Tool connection needed",
        detail: blocker.message,
        payload: {
          ...(blocker.meta ?? {}),
          resolution: blocker.resolution ?? "add_connector",
          ...summarized(blocker),
        },
      };
    case "input":
      return {
        kind: "input",
        title: "More information needed",
        detail: blocker.message,
        payload: {
          resolution: "add_to_agent",
          ...summarized(blocker),
        },
      };
    case "config":
      return {
        kind: "input",
        title: "Mission configuration needed",
        detail: blocker.message,
        payload: {
          resolution: "add_to_agent",
          ...summarized(blocker),
        },
      };
  }
}

/**
 * Decide what the worker does with a gate result. A config blocker pauses
 * deterministically (no retry loop, no card); any user-fixable blocker gets
 * one card whose payload lists every blocker so the UI can explain a
 * multi-missing setup in one place.
 */
export function planGateOutcome(
  resolution: BuilderRunResolution,
): MissionGateOutcome {
  const blockers = resolution.blockers;
  if (blockers.length === 0) {
    return { action: "run", resolution };
  }
  const config = blockers.find((blocker) => blocker.kind === "config");
  if (config) {
    return {
      action: "pause",
      reason: "mission_config",
      detail: blockers.map((blocker) => blocker.message).join(" "),
    };
  }
  const draft = mapRunGateBlocker(blockers[0]);
  draft.payload = {
    ...draft.payload,
    blockers: blockers.map(summarized),
  };
  return { action: "blocker", blocker: draft };
}

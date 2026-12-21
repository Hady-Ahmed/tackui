import { z } from "zod";

export const MISSION_TOOL_DECISIONS = ["allow", "approval", "deny"] as const;
export const missionToolName = z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const decisionSchema = z.enum(MISSION_TOOL_DECISIONS);

export const missionToolPolicySchema = z.object({
  default: decisionSchema,
  rules: z.array(z.object({
    tool: missionToolName.refine((name) => name !== "mission_report", "Mission reporting is always available."),
    decision: decisionSchema,
  }).strict()).max(100),
}).strict().refine(({ rules }) => new Set(rules.map((rule) => rule.tool)).size === rules.length, {
  path: ["rules"], error: "Set each tool's permission once.",
});

export type MissionToolPolicy = z.infer<typeof missionToolPolicySchema>;
export type MissionToolDecision = MissionToolPolicy["default"];

export const DEFAULT_MISSION_TOOL_POLICY: MissionToolPolicy = {
  default: "approval",
  rules: [
    { tool: "recall_mission_memory", decision: "allow" },
    { tool: "save_artifact", decision: "allow" },
    { tool: "notify_mission_owner", decision: "allow" },
  ],
};

export function missionToolDecision(policy: MissionToolPolicy, name: string): MissionToolDecision {
  if (name === "mission_report") return "allow";
  return policy.rules.find((rule) => rule.tool === name)?.decision ?? policy.default;
}

export const missionToolNamesSchema = z.array(missionToolName).max(100);

/** Only worker-authored tool approvals use this shape. The model's
 * protocol-level requests can describe an action but cannot bind a call. */
export const approvalCallsSchema = z.array(z.object({
  toolCallId: z.string().min(1).max(255),
  action: missionToolName,
  args: z.unknown().optional(),
})).min(1).max(10).refine(
  (calls) => new Set(calls.map((call) => call.toolCallId)).size === calls.length &&
    new TextEncoder().encode(JSON.stringify(calls.map(({ action, toolCallId }) => ({ action, toolCallId })))).length <= 5000,
);

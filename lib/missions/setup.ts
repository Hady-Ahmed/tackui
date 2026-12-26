import { z } from "zod";

export const missionModelSchema = z.strictObject({
  provider: z.string().trim().min(1).max(160),
  id: z.string().trim().min(1).max(250),
});

export const missionToolNameSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
export const missionToolPermissionSchema = z.enum(["allow", "ask"]);
const identity = {
  source: z.string().min(1).max(200),
  name: missionToolNameSchema,
};
const missionToolSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...identity, kind: z.literal("toolkit"), permission: missionToolPermissionSchema }),
  z.strictObject({ ...identity, kind: z.literal("connector"), permission: missionToolPermissionSchema }),
]);
export type MissionModel = z.infer<typeof missionModelSchema>;
export type MissionTool = z.infer<typeof missionToolSchema>;
export type MissionToolPermission = z.infer<typeof missionToolPermissionSchema>;

export function missionToolKey(tool: Pick<MissionTool, "kind" | "source" | "name">): string {
  return JSON.stringify([tool.kind, tool.source, tool.name]);
}

export const missionToolsSchema = z.array(missionToolSchema).max(500).refine(
  (tools) => new Set(tools.map(missionToolKey)).size === tools.length,
  "Select each tool only once.",
);

export const unavailableToolsSchema = z.array(z.string().max(570)).max(20);

/** Only worker-authored tool approvals use this shape. The model's
 * protocol-level requests can describe an action but cannot bind a call. */
export const approvalCallsSchema = z.array(z.object({
  toolCallId: z.string().min(1).max(255),
  action: missionToolNameSchema,
  args: z.unknown().optional(),
})).min(1).max(10).refine(
  (calls) => new Set(calls.map((call) => call.toolCallId)).size === calls.length &&
    new TextEncoder().encode(JSON.stringify(calls.map(({ action, toolCallId }) => ({ action, toolCallId })))).length <= 5000,
);

/** Journal correlation for trusted tool-level blocker payloads. */
export function approvalToolCallIds(payload: Record<string, unknown>): string[] {
  const calls = approvalCallsSchema.safeParse(payload.toolCalls);
  if (calls.success) return calls.data.map((call) => call.toolCallId);
  const id = payload.toolCallId;
  return typeof id === "string" && id.trim() ? [id] : [];
}

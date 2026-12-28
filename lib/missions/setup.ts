import { toolFunctionNameSchema, toolPermissionSchema, toolSelectionPermissionSchema } from "@/lib/tools/permissions";
import { z } from "zod";
import { APP_ACTION, APP_ACTION_VERSION, isAppSlug } from "@/lib/integrations/composio/contract";

export const missionModelSchema = z.strictObject({
  provider: z.string().trim().min(1).max(160),
  id: z.string().trim().min(1).max(250),
});

export const missionToolNameSchema = toolFunctionNameSchema;
export { toolPermissionSchema as missionToolPermissionSchema };
const identity = {
  source: z.string().min(1).max(200),
  name: missionToolNameSchema,
};
const missionToolSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...identity, kind: z.literal("toolkit"), permission: toolPermissionSchema }),
  z.strictObject({ ...identity, kind: z.literal("connector"), permission: toolPermissionSchema }),
  z.strictObject({
    kind: z.literal("app"),
    source: z.string().refine(isAppSlug),
    name: z.string().regex(APP_ACTION),
    version: z.string().regex(APP_ACTION_VERSION),
    permission: toolPermissionSchema,
  }),
  z.strictObject({
    kind: z.literal("app_bundle"),
    source: z.string().refine(isAppSlug),
    name: z.literal("all_actions"),
    version: z.string().regex(APP_ACTION_VERSION),
    permission: toolPermissionSchema,
    overrides: z.record(z.string().regex(APP_ACTION), toolSelectionPermissionSchema),
  }),
]);
export type MissionModel = z.infer<typeof missionModelSchema>;
export type MissionTool = z.infer<typeof missionToolSchema>;
export type MissionToolPermission = z.infer<typeof toolPermissionSchema>;
export type MissionAppTool = Extract<MissionTool, { kind: "app" | "app_bundle" }>;

export function isMissionAppTool(tool: MissionTool): tool is MissionAppTool {
  return tool.kind === "app" || tool.kind === "app_bundle";
}

export function missionToolKey(tool: Pick<MissionTool, "kind" | "source" | "name">): string {
  return JSON.stringify([tool.kind, tool.source, tool.name]);
}

export const missionToolsSchema = z.array(missionToolSchema).max(500).refine(
  (tools) => new Set(tools.map(missionToolKey)).size === tools.length,
  "Select each tool only once.",
).refine(
  (tools) => {
    const bundles = new Set(tools.filter((tool) => tool.kind === "app_bundle").map((tool) => tool.source));
    return !tools.some((tool) => tool.kind === "app" && bundles.has(tool.source));
  },
  "Select an app as a group or choose its actions individually.",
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

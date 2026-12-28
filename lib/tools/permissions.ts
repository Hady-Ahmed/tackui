import { z } from "zod";
import { APP_ACTION, appSlugForTool } from "@/lib/integrations/composio/contract";

export const toolPermissionSchema = z.enum(["allow", "ask"]);
export type ToolPermission = z.infer<typeof toolPermissionSchema>;
export const toolSelectionPermissionSchema = z.enum(["allow", "ask", "off"]);
export type ToolSelectionPermission = z.infer<typeof toolSelectionPermissionSchema>;
export const toolFunctionNameSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
export type ToolOverrides = Record<string, ToolSelectionPermission>;

export function overridePermission(overrides: ToolOverrides, name: string, value: ToolSelectionPermission, fallback: ToolPermission) {
  const next = { ...overrides };
  if (value === fallback) delete next[name];
  else return { ...next, [name]: value };
  return next;
}

export function excludedOverrides(overrides: ToolOverrides) {
  return Object.fromEntries(Object.entries(overrides).filter(([, value]) => value === "off"));
}

export function selectionPermission(overrides: ToolOverrides | undefined, name: string, fallback: ToolPermission) {
  return overrides && Object.hasOwn(overrides, name) ? overrides[name] : fallback;
}

export const TOOL_PERMISSION_LABELS = {
  allow: "Allow automatically",
  ask: "Ask first",
} satisfies Record<ToolPermission, string>;

// Only selections that need approval are stored. Omission preserves the
// automatic behavior of existing agents and API clients.
export const builderApprovalsSchema = z.strictObject({
  tools: z.array(z.string().trim().min(1).max(200)),
  connectors: z.array(z.string().trim().min(1).max(200)).max(10),
  appActions: z.record(
    z.string().refine((name) => Boolean(appSlugForTool(name))),
    z.record(z.string().regex(APP_ACTION), toolSelectionPermissionSchema),
  ).optional(),
  mcpTools: z.record(
    z.string().min(1).max(200),
    z.record(toolFunctionNameSchema, toolSelectionPermissionSchema),
  ).optional(),
});
export type BuilderApprovals = z.infer<typeof builderApprovalsSchema>;

export function hasBuilderPolicy(approvals?: BuilderApprovals): approvals is BuilderApprovals {
  return Boolean(approvals && (approvals.tools.length || approvals.connectors.length ||
    policyEntries(approvals.appActions).length || policyEntries(approvals.mcpTools).length));
}

function policyEntries(groups?: Record<string, ToolOverrides>) {
  return Object.keys(groups ?? {}).sort().flatMap((source) => {
    const overrides = groups![source];
    const entries = Object.keys(overrides).sort().map((name) => [name, overrides[name]]);
    return entries.length ? [[source, entries]] : [];
  });
}

export function canonicalApprovalPolicy(approvals?: BuilderApprovals): string {
  const apps = policyEntries(approvals?.appActions);
  const mcp = policyEntries(approvals?.mcpTools);
  return JSON.stringify([
    [...new Set(approvals?.tools)].sort(),
    [...new Set(approvals?.connectors)].sort(),
    ...(apps.length || mcp.length ? [apps, mcp] : []),
  ]);
}

export function approvalPolicyMatches(published: unknown, saved?: BuilderApprovals): boolean {
  const policy = builderApprovalsSchema.optional().safeParse(published);
  return policy.success && canonicalApprovalPolicy(policy.data) === canonicalApprovalPolicy(saved);
}

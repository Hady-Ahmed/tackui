import { z } from "zod";

const serverId = z.string().min(1).max(200);

export const mcpToolContractSchema = z.object({
  name: z.string().min(1).max(200),
  signature: z.string().regex(/^[0-9a-f]{64}$/),
});

export const mcpServerContractSchema = z.object({
  id: serverId,
  name: z.string().min(1).max(120),
  approvedServerId: serverId.optional(),
  tools: z.array(mcpToolContractSchema).min(1).max(256),
});

export const mcpSelectionsSchema = z.array(z.object({
  requiredId: serverId,
  serverId,
})).max(10).refine((selections) => new Set(selections.map((item) => item.requiredId)).size === selections.length, {
  message: "Choose one server for each requirement.",
});

export type McpServerContract = z.infer<typeof mcpServerContractSchema>;
export type McpToolContract = z.infer<typeof mcpToolContractSchema>;
export type McpSelections = z.infer<typeof mcpSelectionsSchema>;

export interface McpSetup {
  requirements: {
    id: string;
    name: string;
    tools: string[];
    selectedId?: string;
    approvedServerId?: string;
    error?: string;
  }[];
  servers: { id: string; name: string }[];
}

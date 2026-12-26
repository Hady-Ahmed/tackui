import { createHash } from "node:crypto";
import { z } from "zod";
import { agentosRequest } from "@/lib/agents/builder";
import type { Connector } from "./connector-store";
import type { McpToolContract } from "./mcp-contract";

const discoverySchema = z.object({
  tools: z.array(z.object({
    name: z.string().min(1).max(200),
    parameters: z.record(z.string(), z.unknown()),
  })).max(256),
});

const schemaMaps = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]);
const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaValues = new Set([
  "items", "additionalItems", "additionalProperties", "unevaluatedItems",
  "unevaluatedProperties", "contains", "not", "if", "then", "else", "propertyNames",
]);
const annotations = new Set(["title", "description", "examples", "$comment"]);

function normalizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(normalizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema).flatMap(([keyword, value]: [string, unknown]) => {
    if (annotations.has(keyword)) return [];
    if (schemaMaps.has(keyword) && value && typeof value === "object") {
      const entries = Object.entries(value).map(([key, child]) => [key, normalizeSchema(child)]);
      return [[keyword, Object.fromEntries(entries)]];
    }
    if (schemaLists.has(keyword) || schemaValues.has(keyword)) return [[keyword, normalizeSchema(value)]];
    if (keyword === "required" && Array.isArray(value)) return [[keyword, [...value].sort()]];
    return [[keyword, value]];
  }));
}

function signature(parameters: Record<string, unknown>): string {
  const normalized = JSON.stringify(normalizeSchema(parameters), (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1))
      : value,
  );
  return createHash("sha256").update(normalized).digest("hex");
}

/** Discover tool metadata through the registered, guarded MCP transport. */
export async function discoverMcpTools(connector: Connector): Promise<McpToolContract[]> {
  if (connector.tokenUndecryptable) throw new Error("The saved token needs to be entered again.");
  const result = await agentosRequest<unknown>(
    "POST",
    `/platform/connectors/${encodeURIComponent(connector.id)}/tools`,
    { token: connector.token, include_parameters: true },
  );
  const { tools } = discoverySchema.parse(result);
  return tools.map(({ name, parameters }) => ({ name, signature: signature(parameters) }));
}

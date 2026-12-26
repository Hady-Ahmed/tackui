import { randomUUID } from "node:crypto";
import { z } from "zod";
import { query } from "@/lib/db/pg";

export const approvedMcpAuthMode = z.enum(["none", "bearer"]);

export const approvedMcpFields = z.object({
  name: z.string().trim().min(1).max(120),
  instructions: z.string().trim().max(1000).default(""),
});

export const approvedMcpUrlSchema = z.url({ protocol: /^https?$/ }).max(2000).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !url.href.includes("?") && !url.href.includes("#");
}, "Use an endpoint URL without credentials, query parameters, or a fragment.")
  .transform((value) => new URL(value).href);

export interface ApprovedMcpServer {
  id: string;
  name: string;
  url: string;
  instructions: string;
  authMode: z.infer<typeof approvedMcpAuthMode>;
}

export async function listApprovedMcpServers(): Promise<ApprovedMcpServer[]> {
  const result = await query<ApprovedMcpServer>(
    `SELECT id, name, url, instructions, auth_mode AS "authMode" FROM approved_mcp_servers WHERE is_active = true ORDER BY name, id`,
  );
  return result.rows;
}

export async function addApprovedMcpServer(
  input: Omit<ApprovedMcpServer, "id" | "authMode"> & Pick<Partial<ApprovedMcpServer>, "authMode">,
): Promise<ApprovedMcpServer | null> {
  const restored = await query<ApprovedMcpServer>(
    `UPDATE approved_mcp_servers SET name = $2, instructions = $3, auth_mode = $4, is_active = true
     WHERE url = $1 AND is_active = false RETURNING id, name, url, instructions, auth_mode AS "authMode"`,
    [input.url, input.name, input.instructions, input.authMode ?? "none"],
  );
  if (restored.rows[0]) return restored.rows[0];

  const id = randomUUID();
  const result = await query<ApprovedMcpServer>(
    `INSERT INTO approved_mcp_servers (id, name, url, instructions, auth_mode)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (url) DO NOTHING
     RETURNING id, name, url, instructions, auth_mode AS "authMode"`,
    [id, input.name, input.url, input.instructions, input.authMode ?? "none"],
  );
  return result.rows[0]?.id === id ? result.rows[0] : null;
}

export async function updateApprovedMcpServer(
  id: string, input: Pick<ApprovedMcpServer, "name" | "instructions">,
): Promise<ApprovedMcpServer | null> {
  const result = await query<ApprovedMcpServer>(
    `UPDATE approved_mcp_servers SET name = $2, instructions = $3 WHERE id = $1 AND is_active = true
     RETURNING id, name, url, instructions, auth_mode AS "authMode"`,
    [id, input.name, input.instructions],
  );
  return result.rows[0] ?? null;
}

export async function removeApprovedMcpServer(id: string): Promise<boolean> {
  const result = await query(
    "UPDATE approved_mcp_servers SET is_active = false WHERE id = $1 AND is_active = true",
    [id],
  );
  return (result.rowCount ?? 0) > 0;
}

export function approvedMcpForUrl(
  byUrl: ReadonlyMap<string, ApprovedMcpServer>, url?: string,
): ApprovedMcpServer | undefined {
  // Admin submissions and workspace URLs can differ in host case or default port.
  if (!url || !URL.canParse(url)) return undefined;
  return byUrl.get(new URL(url).href);
}

export function approvedMcpConnectorId(id: string): string {
  return `approved-${id}`;
}

export function approvedMcpCredentialProvider(id: string): string {
  return `mcp_${id}`;
}

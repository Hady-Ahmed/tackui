import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { getConnectorsByNames, nameSchema } from "@/lib/connectors/connector-store";
import { connectorToolCatalog } from "@/lib/connectors/tool-catalog";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;
  const name = nameSchema.safeParse((await params).name);
  if (!name.success) return NextResponse.json({ error: "Invalid MCP server name." }, { status: 400 });
  const connector = (await getConnectorsByNames(user.orgId, [name.data])).get(name.data);
  if (!connector) return NextResponse.json({ error: "MCP server not found." }, { status: 404 });
  const result = await connectorToolCatalog(connector);
  return NextResponse.json(result, { status: "error" in result ? 502 : 200, headers: { "Cache-Control": "no-store" } });
}

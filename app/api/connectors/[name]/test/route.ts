import { NextResponse } from "next/server";
import { canManageAgents, getCurrentUser } from "@/lib/auth/context";
import { getConnectorsByNames } from "@/lib/connectors/connector-store";
import { discoverMcpTools } from "@/lib/connectors/mcp-discovery";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

export async function POST(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await canManageAgents(user))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const limited = checkUserLimit(user.id, "connectorMutate");
  if (limited) return limited;

  const { name } = await params;
  const server = (await getConnectorsByNames(user.orgId, [name])).get(name);
  if (!server) return NextResponse.json({ error: "MCP server not found." }, { status: 404 });
  if (server.tokenUndecryptable) {
    return NextResponse.json({ error: "Enter the bearer token again, then retest the server." }, { status: 409 });
  }
  try {
    const tools = await discoverMcpTools(server);
    return NextResponse.json({ tools: tools.map((tool) => tool.name) });
  } catch {
    return NextResponse.json({ error: "Couldn’t list tools. Check the MCP endpoint URL and bearer token, then try again." }, { status: 502 });
  }
}

import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { getAgent } from "@/lib/agents/agent-store";
import { checkBuilderRunGate } from "@/lib/agents/run-gate";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  const { id } = await params;
  const agent = await getAgent(id, user.orgId);
  if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });

  const { blockers } = await checkBuilderRunGate(user, id, true);
  return NextResponse.json({ blockers }, { headers: { "Cache-Control": "private, no-store" } });
}

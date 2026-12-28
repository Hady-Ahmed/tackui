import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { appActionCatalog } from "@/lib/integrations/composio/action-catalog-http";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;
  return appActionCatalog(request, (await params).slug);
}

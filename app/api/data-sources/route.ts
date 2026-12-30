import { NextResponse } from "next/server";
import { canManageAgents, getCurrentUser } from "@/lib/auth/context";
import { validationFailedResponse } from "@/lib/api/validation";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { createDataSourceSchema } from "@/lib/data-sources/contract";
import { authorizeSourceWrite, checkSourceConnection, sourceError, summarizeSource } from "@/lib/data-sources/routes";
import { createDataSource, listDataSources } from "@/lib/data-sources/store";
import { privateDataSourcesAllowed } from "@/lib/data-sources/service";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return sourceError("Sign in to view data sources.", 401);
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;
  const [sources, canManage] = await Promise.all([listDataSources(user.orgId), canManageAgents(user)]);
  return NextResponse.json({
    sources: sources.map((source) => summarizeSource(source, canManage)),
    canManage,
    allowPrivate: canManage && privateDataSourcesAllowed(),
  });
}

export async function POST(request: Request) {
  const user = await authorizeSourceWrite();
  if (user instanceof Response) return user;
  const parsed = createDataSourceSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return validationFailedResponse(parsed.error);

  const tested = await checkSourceConnection(parsed.data);
  if (tested instanceof Response) return tested;
  const source = await createDataSource(user.orgId, parsed.data);
  if (!source) return sourceError("A data source already uses that name.", 409);
  return NextResponse.json({ ...summarizeSource(source, true), hasReadableObjects: tested.objects.length > 0 }, { status: 201 });
}

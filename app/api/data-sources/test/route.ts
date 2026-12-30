import { NextResponse } from "next/server";
import { validationFailedResponse } from "@/lib/api/validation";
import { testDataSourceSchema } from "@/lib/data-sources/contract";
import { authorizeSourceWrite, checkSourceConnection, resolveSourceDraft } from "@/lib/data-sources/routes";

export async function POST(request: Request) {
  const user = await authorizeSourceWrite();
  if (user instanceof Response) return user;
  const parsed = testDataSourceSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return validationFailedResponse(parsed.error);
  const { id, ...input } = parsed.data;
  const draft = await resolveSourceDraft(user.orgId, input, id);
  if (draft instanceof Response) return draft;
  const checked = await checkSourceConnection(draft.source);
  return checked instanceof Response ? checked : NextResponse.json(checked);
}

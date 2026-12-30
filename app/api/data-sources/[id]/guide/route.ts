import { NextResponse } from "next/server";
import { z } from "zod";
import { validationFailedResponse } from "@/lib/api/validation";
import { dataSourceGuideSchema } from "@/lib/data-sources/contract";
import { authorizeSourceWrite, sourceError, summarizeSource } from "@/lib/data-sources/routes";
import { updateDataSourceGuide } from "@/lib/data-sources/store";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authorizeSourceWrite();
  if (user instanceof Response) return user;
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return sourceError("Data source not found.", 404);
  const guide = dataSourceGuideSchema.safeParse(await request.json().catch(() => null));
  if (!guide.success) return validationFailedResponse(guide.error);
  const source = await updateDataSourceGuide(user.orgId, id, guide.data);
  if (!source) return sourceError("Data source not found.", 404);
  return NextResponse.json(summarizeSource(source, true));
}

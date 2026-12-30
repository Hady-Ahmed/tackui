import { NextResponse } from "next/server";
import { z } from "zod";
import { validationFailedResponse } from "@/lib/api/validation";
import { updateDataSourceSchema } from "@/lib/data-sources/contract";
import { authorizeSourceWrite, checkSourceConnection, resolveSourceDraft, sourceError, summarizeSource } from "@/lib/data-sources/routes";
import { deleteDataSource, updateDataSource } from "@/lib/data-sources/store";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Context) {
  const user = await authorizeSourceWrite();
  if (user instanceof Response) return user;
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return sourceError("Data source not found.", 404);
  const parsed = updateDataSourceSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return validationFailedResponse(parsed.error);
  const draft = await resolveSourceDraft(user.orgId, parsed.data, id);
  if (draft instanceof Response) return draft;
  const checked = await checkSourceConnection(draft.source);
  if (checked instanceof Response) return checked;
  try {
    const source = await updateDataSource(user.orgId, id, draft.source, draft.revision ?? 0);
    if (!source) return sourceError("This source changed. Reload it and try again.", 409);
    return NextResponse.json({ ...summarizeSource(source, true), hasReadableObjects: checked.objects.length > 0 });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505") {
      return sourceError("A data source already uses that name.", 409);
    }
    throw error;
  }
}

export async function DELETE(_request: Request, { params }: Context) {
  const user = await authorizeSourceWrite();
  if (user instanceof Response) return user;
  const { id } = await params;
  if (!z.uuid().safeParse(id).success || !(await deleteDataSource(user.orgId, id))) {
    return sourceError("Data source not found.", 404);
  }
  return new Response(null, { status: 204 });
}

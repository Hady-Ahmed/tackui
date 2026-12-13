import { NextResponse } from "next/server";
import { z } from "zod";
import { runner } from "@/lib/agents/runner-instance";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { isMissionThread, missionThreadResponse } from "@/lib/missions/thread-guard";
import { validationFailedResponse } from "@/lib/api/validation";

const renameSchema = z.object({
  title: z.string().min(1).max(200),
});

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "threadMutate");
  if (limited) return limited;

  const { id } = await params;
  if (await isMissionThread(id, user.orgId)) {
    return missionThreadResponse();
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = renameSchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  const ok = await runner.renameThread(id, parsed.data.title, user.id, user.orgId);
  if (!ok) {
    return NextResponse.json(
      { error: "Thread not found" },
      { status: 404 },
    );
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "threadMutate");
  if (limited) return limited;

  const { id } = await params;
  if (await isMissionThread(id, user.orgId)) {
    return missionThreadResponse();
  }
  const ok = await runner.deleteThread(id, user.id, user.orgId);
  if (!ok) {
    return NextResponse.json(
      { error: "Thread not found" },
      { status: 404 },
    );
  }
  return new NextResponse(null, { status: 204 });
}

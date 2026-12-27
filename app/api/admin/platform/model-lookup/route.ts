import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AgentosError, lookupPlatformModels } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { logError } from "@/lib/log/error";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

const providerSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (user.role !== "admin") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const limited = checkUserLimit(user.id, "adminMutate");
  if (limited) return limited;

  const provider = providerSchema.safeParse(new URL(request.url).searchParams.get("provider"));
  if (!provider.success) return NextResponse.json({ error: "Choose a valid provider." }, { status: 400 });

  try {
    return NextResponse.json(await lookupPlatformModels(provider.data), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof AgentosError) {
      return NextResponse.json({ error: error.status === 404 ? "Live model lookup is unavailable for this provider." : error.message }, { status: error.status });
    }
    logError("[admin/platform] model lookup failed", error);
    return NextResponse.json({ error: "Couldn’t load models. Try again shortly." }, { status: 502 });
  }
}

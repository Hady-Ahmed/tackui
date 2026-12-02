import { NextResponse } from "next/server";
import {
  listTemplates,
  listCatalogSurface,
  createTemplate,
  createTemplateBodySchema,
  toPublicTemplates,
  toPublicTemplate,
} from "@/lib/catalog/template-store";
import { getCurrentUser } from "@/lib/auth/context";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { SSRF_REJECTION_MESSAGE } from "@/lib/config/saas";
import { logError } from "@/lib/log/error";
import { validationFailedResponse } from "@/lib/api/validation";

/**
 * Catalog templates are managed by PLATFORM admins (role === "admin"),
 * not org owners — the catalog is a global, cross-org surface. The
 * admin CRUD reuses the agentMutate/agentRead rate-limit buckets.
 */

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  // ?all=1 (platform admins only) includes deactivated PLATFORM templates
  // for the admin CRUD UI — and stays platform-only: the catalog-admin
  // form is platform-only by contract (builder rows answer BUILDER_MANAGED
  // there), and builder listings are managed by their authors through the
  // publish routes (#414 keeps that surface out of builder scope).
  const url = new URL(request.url);
  const wantsAll = url.searchParams.get("all") === "1";
  if (wantsAll && user.role === "admin") {
    const templates = await listTemplates({ activeOnly: false });
    return NextResponse.json(toPublicTemplates(templates));
  }
  // The default browse list: active platform templates + active builder
  // listings (the catalog UI is the publish flow's designed surface —
  // the #416 list fence was interim; see listCatalogSurface). The viewer
  // is passed so builder entries carry the server-derived takedown bit
  // (#415) — one predicate, two consumers, no drift.
  return NextResponse.json(await listCatalogSurface(user));
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (user.role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const limited = checkUserLimit(user.id, "agentMutate");
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = createTemplateBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  // SSRF guard on the template endpoint — same posture as agent
  // create/edit. Templates are curated by platform admins, but the
  // guard is defense in depth (and self-host platform admins are just
  // the first user).
  try {
    await assertSafeUrl(parsed.data.endpoint);
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      return NextResponse.json({ error: SSRF_REJECTION_MESSAGE }, { status: 400 });
    }
    throw err;
  }

  try {
    const created = await createTemplate(parsed.data);
    return NextResponse.json(toPublicTemplate(created), { status: 201 });
  } catch (err) {
    // PG unique-violation = slug collision (the id is random, so the
    // only unique constraint that can fire is slug).
    if ((err as { code?: string }).code === "23505") {
      return NextResponse.json(
        { error: `A template named "${parsed.data.slug}" already exists.` },
        { status: 409 },
      );
    }
    // Mask internal errors (DB topology/schema leak) — log server-side.
    logError("[catalog] create failed", err);
    return NextResponse.json(
      { error: "Couldn't create the template — please try again." },
      { status: 500 },
    );
  }
}

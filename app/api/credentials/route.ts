/**
 * REST routes for the runner's BYOK credentials.
 *
 * GET    /api/credentials            — saved rows + the live catalog
 * PUT    /api/credentials            — upsert one provider's fields
 *                                      {provider, fields: {name: value}}
 *                                      blank/missing values KEEP the stored
 *                                      ones when a row already exists
 * DELETE /api/credentials/:provider  — remove one provider's credentials
 *
 * Credentials are write-only: GET responses carry field NAMES, never
 * plaintext values.
 *
 * The catalog is DERIVED from the AgentOS platform (lib/credentials/
 * catalog.ts) — never hardcoded. GET degrades gracefully: saved rows always
 * render from the local DB; when the platform is unreachable the catalog
 * comes back null with `catalogError`, and new keys can't be added (PUT is
 * fail-closed — it validates against the live catalog) until it's back.
 * A degraded knowledge signal is a lesser failure the GET still marks
 * (`knowledgeDegraded`): the catalog stays live minus the embedding
 * provider's row, and PUT answers a save for any missing provider with a
 * transient 503 instead of the permanent-looking unknown-provider 400.
 *
 * PUT validates the field set against the provider's derived contract. The
 * semantics are position-aware:
 *  - NEW provider (nothing saved): every declared field required, all
 *    non-empty — a partial contract would pass the run gate and fail
 *    mid-run, so it can't be saved.
 *  - UPDATE (a row exists): submitted blank/missing fields KEEP the stored
 *    values — the merged map must still cover the contract. This is what
 *    makes rotating one field of the X toolkit (e.g. just the access
 *    token) possible without re-typing the other three.
 * A wholly-blank update (nothing to merge in) is rejected: the UI only
 * enables Save when at least one field is filled, and a no-op write would
 * silently look like a rotation.
 *
 * The update merge is serialized per (user, provider) row — the
 * read-merge-write runs in a transaction holding the row's lock, so two
 * concurrent rotations can't silently drop each other's field
 * (last-write-wins on the WHOLE map was the lost-update bug).
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { withTransaction } from "@/lib/db/pg";
import { withKeyedLock, KeyedLockUnavailableError } from "@/lib/db/keyed-lock";
import { logError } from "@/lib/log/error";
import {
  fetchCredentialsCatalog,
  KNOWLEDGE_DEGRADED_SAVE_MESSAGE,
  type CredentialCatalogEntry,
} from "@/lib/credentials/catalog";
import {
  listCredentials,
  setCredential,
  getCredentialDecrypted,
} from "@/lib/credentials/credential-store";
import { approvedMcpCredentialProvider, listApprovedMcpServers } from "@/lib/connectors/approved-mcp";
import { validationFailedResponse } from "@/lib/api/validation";

/**
 * Field values may be blank — a blank (or absent) field means "keep the
 * stored value" when the provider already has a saved row (see PUT). At
 * least one non-blank value is still required so an update is never a
 * silent no-op.
 */
const setCredentialBodySchema = z.object({
  provider: z.string().trim().min(1).max(64),
  fields: z
    .record(z.string(), z.string().max(2000))
    .refine((fields) => Object.values(fields).some((v) => v.trim().length > 0), {
      error: "At least one field is required",
    }),
}).refine(({ provider, fields }) =>
  provider.startsWith("mcp_") || Object.values(fields).every((value) => value.length <= 500),
{ path: ["fields"], error: "Each field must be at most 500 characters" });

/** The catalog wire shape: provider → metadata (Record keeps UI lookups O(1)). */
function catalogToWire(catalog: Record<string, CredentialCatalogEntry>) {
  return Object.fromEntries(
    Object.entries(catalog).map(([provider, entry]) => [
      provider,
      {
        kind: entry.kind,
        keyName: entry.keyName,
        label: entry.label,
        fields: entry.fields,
        ...(entry.setupInstructions && { setupInstructions: entry.setupInstructions }),
      },
    ]),
  );
}

async function approvedMcpCredentials(): Promise<Record<string, CredentialCatalogEntry>> {
  return Object.fromEntries((await listApprovedMcpServers()).flatMap((server) => {
    if (server.authMode !== "bearer") return [];
    const provider = approvedMcpCredentialProvider(server.id);
    const entry: CredentialCatalogEntry = {
      provider, kind: "tool", keyName: `${provider}_token`, label: server.name,
      fields: [{ key: "token", label: "Bearer token" }],
      ...(server.instructions && { setupInstructions: server.instructions }),
    };
    return [[provider, entry]];
  }));
}

/** GET /api/credentials — saved keys (field names only) + the live catalog. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // Same limit as the models/tools reads: the GET also probes the live
  // catalog on the platform side, so it's not a free local-only read.
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  // Saved rows and the catalog are independent: a catalog failure must not
  // blank the saved list (the store is local DB — always available).
  const [creds, catalogResult, mcp] = await Promise.all([
    listCredentials(user.id),
    fetchCredentialsCatalog(),
    approvedMcpCredentials(),
  ]);
  return NextResponse.json({
    credentials: creds.map((c) => ({
      provider: c.provider,
      kind: c.kind,
      hasKey: c.fields.length > 0,
      fields: c.fields,
      updatedAt: c.updatedAt,
    })),
    catalog: catalogResult.catalog || Object.keys(mcp).length ? catalogToWire({ ...catalogResult.catalog, ...mcp }) : null,
    ...(catalogResult.catalogError ? { catalogError: catalogResult.catalogError } : {}),
    ...(catalogResult.knowledgeDegraded ? { knowledgeDegraded: true } : {}),
  });
}

/** PUT /api/credentials — fail-closed against the LIVE catalog + contract. */
export async function PUT(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const limited = checkUserLimit(user.id, "credentialMutate");
  if (limited) return limited;

  const body = await request.json().catch(() => null);
  const parsed = setCredentialBodySchema.safeParse(body);
  if (!parsed.success) {
    return validationFailedResponse(parsed.error);
  }

  // The platform is the single source of truth: a provider it doesn't know
  // (or can't be asked about right now) gets no key saved.
  const provider = parsed.data.provider;
  const { catalog, catalogError, knowledgeDegraded } = provider.startsWith("mcp_")
    ? { catalog: await approvedMcpCredentials(), catalogError: undefined, knowledgeDegraded: false }
    : await fetchCredentialsCatalog();
  if (!catalog) {
    return NextResponse.json(
      { error: catalogError ?? "Can't reach the agent builder — try again shortly." },
      { status: 503 },
    );
  }
  const entry = catalog[parsed.data.provider];
  if (!entry) {
    // A degraded knowledge signal leaves the catalog LIVE but INCOMPLETE —
    // the missing row may be the embedding provider's, and it returns when
    // the signal recovers. In that window a missing provider reads as
    // "can't confirm right now" (retryable 503), never as the
    // permanent-looking `Unknown provider` 400. The route can't know
    // whether the row WOULD have existed, so a made-up provider gets the
    // 503 too during degradation — the accepted cost; with a healthy
    // catalog the 400 below stays byte-identical.
    if (knowledgeDegraded) {
      return NextResponse.json({ error: KNOWLEDGE_DEGRADED_SAVE_MESSAGE }, { status: 503 });
    }
    return NextResponse.json(
      { error: `Unknown provider "${parsed.data.provider}"` },
      { status: 400 },
    );
  }

  // Exact contract match on SUBMITTED keys: unknown field names are
  // rejected even when blank (a typo would silently never deliver).
  const contractKeys = entry.fields.map((f) => f.key).sort();
  const submittedKeys = Object.keys(parsed.data.fields).sort();
  const unknown = submittedKeys.filter((k) => !contractKeys.includes(k));
  if (unknown.length > 0) {
    return NextResponse.json(
      { error: `Unknown field${unknown.length === 1 ? "" : "s"} for ${entry.label}: ${unknown.join(", ")}` },
      { status: 400 },
    );
  }

  // Blank values drop out — they mean "keep the stored value" on update
  // and count as missing on a new provider. At least one non-blank value
  // is guaranteed by the body schema (whitespace-only maps fail it).
  const provided: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.data.fields)) {
    const trimmed = value.trim();
    if (trimmed) provided[key] = trimmed;
  }

  // Position-aware completeness: a NEW provider must carry the full
  // contract; an UPDATE merges the submitted values over the stored ones
  // and only the merged map must cover the contract. The merge base is
  // INTERSECTED with the current contract: fields the stored row carries
  // that the provider's contract no longer declares (catalog changed,
  // stale row) must not ride along into the new write — the saved row
  // should never accumulate fields outside the contract.
  //
  // The read-merge-write runs inside ONE transaction holding the provider
  // row's lock (SELECT ... FOR UPDATE). Unserialized, two concurrent PUTs
  // for the same provider are a classic lost update: both read the stored
  // map, both write their own merge, and the last write silently drops
  // the field the first writer just rotated. The lock serializes the pair
  // and makes the second writer's post-lock read see the first writer's
  // committed map, so both rotations survive. A provider with no row yet
  // has nothing to lock — and no merge hazard: with no stored row the
  // completeness check below forces a FULL contract map, so concurrent
  // first-writes are complete maps whose upsert (unique on
  // user_id+provider) commits atomically either way.
  //
  // The row lock alone would make every blocked PUT pin a pool
  // connection for the duration of its wait — more concurrent rotations
  // of ONE row than PG_POOL_MAX and the excess PUTs time out waiting for
  // a connection. So the per-key in-process semaphore (`withKeyedLock`,
  // keyed by user+provider) is acquired BEFORE the transaction opens:
  // blocked writers queue in-process holding no pool connection, and at
  // most one writer per row is inside `withTransaction`. Writers to
  // different rows (or different users' same provider) use different
  // keys and never block each other.
  try {
    const outcome = await withKeyedLock(
      `credentials:${user.id}:${parsed.data.provider}`,
      () =>
        withTransaction(async (tx) => {
          await tx.query(
            `SELECT fields FROM credentials WHERE user_id = $1 AND provider = $2 FOR UPDATE`,
            [user.id, parsed.data.provider],
          );
          const stored = await getCredentialDecrypted(user.id, parsed.data.provider, tx);
          const storedInContract = Object.fromEntries(
            Object.entries(stored ?? {}).filter(([k]) => contractKeys.includes(k)),
          );
          const fields = { ...storedInContract, ...provided };
          const absent = contractKeys.filter((k) => !(k in fields));
          if (absent.length > 0) {
            const labels = entry.fields
              .filter((f) => absent.includes(f.key))
              .map((f) => f.label)
              .join(", ");
            return { ok: false as const, error: `${entry.label} needs all of its fields: ${labels}` };
          }
          return {
            ok: true as const,
            record: await setCredential(
              { userId: user.id, provider: parsed.data.provider, kind: entry.kind, fields },
              tx,
            ),
          };
        }),
    );
    if (!outcome.ok) {
      return NextResponse.json({ error: outcome.error }, { status: 400 });
    }
    const storedRecord = outcome.record;
    return NextResponse.json({
      provider: storedRecord.provider,
      kind: storedRecord.kind,
      hasKey: true,
      fields: storedRecord.fields,
      updatedAt: storedRecord.updatedAt,
    });
  } catch (err) {
    // The lock's bounded-wait failure (waiter timeout / queue cap, #153)
    // is retryable contention, not a server fault — 503 with the same
    // "please try again" copy, never the generic 500.
    if (err instanceof KeyedLockUnavailableError) {
      return NextResponse.json(
        { error: "Couldn't save the credential — please try again." },
        { status: 503 },
      );
    }
    logError("[credentials] failed to store credential", err, {
      userId: user.id,
    });
    return NextResponse.json(
      { error: "Couldn't save the credential — please try again." },
      { status: 500 },
    );
  }
}

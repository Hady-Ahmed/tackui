/**
 * Knowledge corpus routes for a builder agent — GET (list) + POST (upload)
 * on /api/agents/[id]/knowledge; DELETE on /[contentId].
 *
 * Author-only curation surface — identical to the builder PATCH/DELETE
 * semantics: authorUserId === user.id, 403 otherwise; non-builder/missing
 * rows are 404 (no existence oracle for foreign rows); no admin override.
 * A member runs the agent and retrieves the corpus through runs; only the
 * author curates it.
 *
 * These routes CURATE the corpus only: uploads land in the corpus the
 * agent's config references (the attached KB's storage key, resolved per
 * request) and never publish a config — pointing the agent at a KB is the
 * explicit attachment operation (the attachment route + kb-attachment.ts;
 * until that runs, the author's uploads still land in the agent's resolved
 * corpus and retrieval follows the config's existing ref).
 *
 * tackui proxies the service's /platform/knowledge/* routes with its
 * service token, enforcing the cheap gates FIRST — clean 400s before
 * anything is forwarded (the service is the second gate, not the first):
 * content-length pre-parse gate, the 10 MB post-parse cap, URL shape +
 * https + SSRF guard, and the URL + chunk-params combo (both layers
 * reject it — URL ingest is the platform's single hardened page reader).
 * Only the
 * content-length gate runs before buffering; the
 * post-parse gates read the parsed body. The creator's
 * embedding key is resolved server-side from the credential store and
 * rides in the upload body ONLY — never in a response, a log line, or an
 * error detail.
 *
 * The corpus is addressed by its RESOLVED name (resolveAgentCorpusName in
 * ./lifecycle: the config ref's `knowledge.name`, else the agent's KB row
 * via the KB store, else the by-construction legacy `kb-<component_id>`
 * name) — never the bare component id.
 */
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { SSRF_REJECTION_MESSAGE } from "@/lib/config/saas";
import { getCredentialSecrets } from "@/lib/credentials/credential-store";
import {
  agentosErrorResponse,
  fetchKnowledgeConfig,
  fetchKnowledgeList,
  uploadKnowledgeContent,
  type KnowledgeConfig,
} from "@/lib/agents/builder";
import {
  fieldForDepKey,
  prettifyProviderLabel,
  providerForDepKey,
} from "@/lib/credentials/catalog";
import { resolveAgentCorpusName, resolveCuratedAgent } from "./lifecycle";
import { logError } from "@/lib/log/error";

/** Cheap request hygiene before anything is forwarded (the service
 *  enforces the same caps — this is the clean-400-first gate). */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

/** The multipart-overhead allowance above the 10 MB payload cap — a
 *  content-length header past it is rejected BEFORE formData() buffers
 *  the whole body into memory (chunked bodies and lying headers still
 *  meet the post-parse File.size/byte-length checks). */
const MAX_UPLOAD_CONTENT_LENGTH = 10.5 * 1024 * 1024; // 10.5 MB

/** The extensions the service ships a real reader for (agno's fallback
 *  would ingest binary noise as garbage chunks) — legacy binary .doc is
 *  deliberately ABSENT (agno maps it to DocxReader, which parses the
 *  OOXML .docx container, so a genuine .doc reliably fails ingest; see
 *  the ALLOWED_EXTENSIONS tuple in agent-builder/knowledge_api.py). */
const ALLOWED_EXTENSIONS = [
  ".pdf", ".csv", ".xlsx", ".xls", ".docx", ".pptx", ".json", ".md", ".txt",
];
const ACCEPTED_FORMATS_COPY = `Unsupported file format — accepted formats: ${ALLOWED_EXTENSIONS.join(", ")}`;

/**
 * The pre-capability embedder slot — the single-provider assumption the
 * capability signal predates. A capability answer that names NO provider
 * (knowledge off / an unsupported old deployment / a misconfigured
 * `KNOWLEDGE_EMBEDDER`, whose answer blanks provider and model) keeps this
 * slot: there is no embedder to be provider-correct about, the upload fails
 * downstream either way (the service's own storage/ingest gates, or the
 * attach's contradiction 502), and preserving the exact error the author
 * sees there is not worth inventing a provider that doesn't exist.
 */
const LEGACY_EMBEDDER_PROVIDER = "openai";

function formFile(form: FormData): File | undefined {
  const v = form.get("file");
  return v instanceof File ? v : undefined;
}

function formString(form: FormData, key: string): string | undefined {
  const v = form.get(key);
  return typeof v === "string" ? v : undefined;
}

/** Optional integer form field; blank = absent, junk = the error copy. */
function parseOptionalInt(
  raw: FormDataEntryValue | null,
  label: string,
): { value?: number; error?: string } {
  if (raw === null) return {};
  if (typeof raw !== "string") return { error: `${label} must be an integer.` };
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const n = Number(trimmed);
  if (!Number.isInteger(n)) return { error: `${label} must be an integer.` };
  return { value: n };
}

/** GET /api/agents/[id]/knowledge — the corpus's content list. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;

  const { id } = await params;
  const resolved = await resolveCuratedAgent(id, user.orgId, user.id);
  if ("error" in resolved) return resolved.error;

  // The corpus address is resolved (config ref → KB row → the by-
  // construction legacy name), never the bare component id.
  const corpusName = await resolveAgentCorpusName(resolved.agent, user.orgId);

  let rows;
  try {
    rows = await fetchKnowledgeList(corpusName);
  } catch (err) {
    return agentosErrorResponse(err);
  }
  return NextResponse.json(rows);
}

/** POST /api/agents/[id]/knowledge — one multipart upload (file | text |
 *  url), proxied to the service's ingest with the author's embedding key. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const limited = checkUserLimit(user.id, "knowledgeMutate");
  if (limited) return limited;

  // The content-length pre-parse gate — the size bound the rate limit
  // doesn't provide: rejected BEFORE formData() buffers the whole body
  // into memory. A junk header parses as NaN (no false positive); chunked
  // bodies and lying headers still meet the post-parse checks below.
  const contentLength = Number(request.headers.get("content-length"));
  if (contentLength > MAX_UPLOAD_CONTENT_LENGTH) {
    return NextResponse.json(
      { error: `Request exceeds the ${MAX_UPLOAD_CONTENT_LENGTH / (1024 * 1024)} MB request cap.` },
      { status: 400 },
    );
  }

  const { id } = await params;
  const resolved = await resolveCuratedAgent(id, user.orgId, user.id);
  if ("error" in resolved) return resolved.error;
  const existing = resolved.agent;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "Invalid form body" }, { status: 400 });
  }

  const file = formFile(form);
  const text = formString(form, "text");
  const urlRaw = formString(form, "url");
  const name = formString(form, "name");

  const hasFile = file !== undefined;
  const hasText = text !== undefined && text.length > 0;
  const hasUrl = urlRaw !== undefined && urlRaw.trim().length > 0;
  const sourceCount = (hasFile ? 1 : 0) + (hasText ? 1 : 0) + (hasUrl ? 1 : 0);
  if (sourceCount === 0) {
    return NextResponse.json(
      { error: "Provide a file, text, or url to upload." },
      { status: 400 },
    );
  }
  if (sourceCount > 1) {
    return NextResponse.json(
      { error: "Provide exactly ONE of file, text, or url." },
      { status: 400 },
    );
  }

  // Chunk params (file/text uploads — the service validates the same
  // shapes and applies them only where agno's readers take them).
  const chunkSizeParsed = parseOptionalInt(form.get("chunkSize"), "chunkSize");
  if (chunkSizeParsed.error) {
    return NextResponse.json({ error: chunkSizeParsed.error }, { status: 400 });
  }
  const chunkOverlapParsed = parseOptionalInt(form.get("chunkOverlap"), "chunkOverlap");
  if (chunkOverlapParsed.error) {
    return NextResponse.json({ error: chunkOverlapParsed.error }, { status: 400 });
  }
  const chunkSize = chunkSizeParsed.value;
  const chunkOverlap = chunkOverlapParsed.value;
  if (chunkSize !== undefined && chunkSize < 1) {
    return NextResponse.json({ error: "chunkSize must be at least 1." }, { status: 400 });
  }
  if (chunkOverlap !== undefined && chunkOverlap < 0) {
    return NextResponse.json({ error: "chunkOverlap must be 0 or more." }, { status: 400 });
  }
  if (chunkSize !== undefined && chunkOverlap !== undefined && chunkOverlap >= chunkSize) {
    return NextResponse.json(
      { error: "chunkOverlap must be smaller than chunkSize." },
      { status: 400 },
    );
  }
  // The URL + chunk-params combo is refused at the first gate (#269): URL
  // ingest uses the platform's page reader, attached to the upload (#251) —
  // it owns the reader and its chunking, so forwarded values could never
  // apply — a silent ignore with a 202 would read as success. Invalid params
  // above stay shape-agnostic (400 whatever the source); only the
  // COMBINATION is source-specific.
  if (!hasFile && !hasText && (chunkSize !== undefined || chunkOverlap !== undefined)) {
    return NextResponse.json(
      {
        error:
          "chunkSize/chunkOverlap apply to file and text uploads only — URL ingest uses the platform's page reader. Clear the Advanced chunk fields, or add this content as a file or pasted text.",
      },
      { status: 400 },
    );
  }

  // Per-source validation — before the credential read, before any fetch.
  if (hasFile) {
    const dot = file.name.lastIndexOf(".");
    const suffix = dot > -1 ? file.name.slice(dot).toLowerCase() : "";
    if (!ALLOWED_EXTENSIONS.includes(suffix)) {
      return NextResponse.json({ error: ACCEPTED_FORMATS_COPY }, { status: 400 });
    }
    // The parsed FormData's File carries its size — checked BEFORE
    // anything is forwarded (the parsed body is already buffered; a full
    // stream-proxy refactor is deliberately not wanted here).
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: `File exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB upload cap.` },
        { status: 400 },
      );
    }
  } else if (hasText) {
    if (new TextEncoder().encode(text).byteLength > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: `Text exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB request cap.` },
        { status: 400 },
      );
    }
  } else {
    const url = urlRaw!.trim();
    let parsed: URL;
    try {
      parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("scheme");
      }
    } catch {
      return NextResponse.json(
        { error: "url must be an absolute http(s) URL" },
        { status: 400 },
      );
    }
    // The service's fetch transport pins every redirect to the submitted
    // origin — scheme included (#251) — so an http submission that redirects
    // to https could never be fetched; https is required at the first gate
    // (the service rejects it again at its own).
    if (parsed.protocol !== "https:") {
      return NextResponse.json(
        {
          error:
            "URL ingest requires https — the page fetch allows only same-origin redirects on the submitted origin.",
        },
        { status: 400 },
      );
    }
    // The SSRF guard (user-supplied URL — the gotcha applies verbatim;
    // SaaS mode hard-locks the guard on) runs BEFORE any fetch.
    try {
      await assertSafeUrl(url);
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        return NextResponse.json({ error: SSRF_REJECTION_MESSAGE }, { status: 400 });
      }
      throw err;
    }
  }

  // The corpus address — resolved (config ref → KB row → the by-
  // construction legacy name), never the bare component id. Resolved
  // after the request-shape gates, so an invalid request pays no reads.
  const corpusName = await resolveAgentCorpusName(existing, user.orgId);

  // The embedding key — the author's own key for the embedding provider the
  // deployment's capability signal names (BYOK), resolved with the same
  // dep-key math the run gate applies to the snapshot's knowledge contract:
  // `<provider>_api_key`, vendor via providerForDepKey, field via
  // fieldForDepKey ("api_key" for every single-key shape — the slot the
  // credentials catalog's knowledge extension saves under). Today the
  // signal names "openai", so the resolved key is exactly the pre-#235
  // `secrets["openai"]["api_key"]`; when a second embedder ships, its slot
  // is read instead — no re-hardcode. An author without the key cannot
  // upload: a curation prerequisite, not a run-gate matter. The key is
  // passed to the upload client only — never returned, never logged, never
  // in an error detail.
  let knowledgeCfg: KnowledgeConfig;
  try {
    knowledgeCfg = await fetchKnowledgeConfig();
  } catch (err) {
    // A service read like the upload itself — the same error shaping
    // (the upload would meet the same unreachable service a moment later).
    return agentosErrorResponse(err);
  }
  const depKey = `${knowledgeCfg.provider}_api_key`;
  const vendor = providerForDepKey(depKey);
  const field = fieldForDepKey(vendor, depKey);
  // The unnamed-signal fallback keeps the pre-capability slot (see the
  // LEGACY_EMBEDDER_PROVIDER comment).
  const keyProvider = vendor || LEGACY_EMBEDDER_PROVIDER;
  const providerLabel = prettifyProviderLabel(keyProvider);
  let embeddingKey: string | undefined;
  try {
    const secrets = await getCredentialSecrets(user.id);
    embeddingKey = secrets[keyProvider]?.[field];
  } catch (err) {
    logError("[knowledge] credential read failed", err, {
      agentId: id,
      orgId: user.orgId,
    });
    return NextResponse.json(
      { error: "Couldn't read your saved keys — please try again." },
      { status: 500 },
    );
  }
  if (!embeddingKey) {
    return NextResponse.json(
      {
        error: `This agent's knowledge is embedded with your own ${providerLabel} key — connect one in API keys and try again.`,
      },
      { status: 400 },
    );
  }

  let uploaded;
  try {
    // Chunk params reaching this point are always a file/text upload's —
    // the URL combination was refused at the gate above — so they are
    // forwarded unconditionally when present (the service validates the
    // same shapes and applies them to the file_data reader).
    uploaded = await uploadKnowledgeContent({
      componentId: corpusName,
      ...(file !== undefined
        ? { file }
        : hasText
          ? { text: text! }
          : { url: urlRaw!.trim() }),
      ...(name !== undefined && name.trim() ? { name: name.trim() } : {}),
      ...(chunkSize !== undefined ? { chunkSize } : {}),
      ...(chunkOverlap !== undefined ? { chunkOverlap } : {}),
      embeddingKey,
    });
  } catch (err) {
    return agentosErrorResponse(err);
  }

  // No attach phase — these routes curate the corpus; pointing the
  // agent's config at a KB is the explicit attachment operation. Agents
  // already referencing this corpus retrieve the new doc through their
  // existing ref.
  return NextResponse.json(uploaded, { status: 202 });
}

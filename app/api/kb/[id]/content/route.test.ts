import { beforeEach, describe, it, expect, vi } from "vitest";

// AGENTOS env must be set before lib/config/agentos is imported.
vi.hoisted(() => {
  process.env.AGENTOS_BASE_URL = "http://agentos.test";
  process.env.AGENTOS_JWT_SECRET = "b".repeat(64);
});

// Partial auth mock: getCurrentUser controllable; canManageAgents stays
// REAL (the member-table query is the org-admin half of the curation
// gate, exercised against the seeded pg-mem table below).
const mockGetCurrentUser = vi.fn();
vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, getCurrentUser: (...a: unknown[]) => mockGetCurrentUser(...a) };
});

// Rate limiter always allows (the bucket-name test flips this).
vi.mock("@/lib/ratelimit/middleware", () => ({
  checkUserLimit: vi.fn().mockReturnValue(null),
}));

// The SSRF guard is mocked at the boundary; the rejection test makes it
// throw the mocked module's own UnsafeUrlError (the route's instanceof).
const mockAssertSafeUrl = vi.fn();
vi.mock("@/lib/net/safe-fetch", () => ({
  assertSafeUrl: (...a: unknown[]) => mockAssertSafeUrl(...a),
  UnsafeUrlError: class UnsafeUrlError extends Error {
    constructor(public readonly reason: string) {
      super(reason);
      this.name = "UnsafeUrlError";
    }
  },
}));

// Mock every AgentOS round trip; agentosErrorResponse and the pure helpers
// stay real via importOriginal — the 502/503/4xx shaping is under test.
const mockFetchKnowledgeList = vi.fn();
const mockFetchKnowledgeConfig = vi.fn();
const mockUploadKnowledgeContent = vi.fn();
vi.mock("@/lib/agents/builder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/builder")>();
  return {
    ...actual,
    fetchKnowledgeList: (...a: unknown[]) => mockFetchKnowledgeList(...a),
    fetchKnowledgeConfig: (...a: unknown[]) => mockFetchKnowledgeConfig(...a),
    uploadKnowledgeContent: (...a: unknown[]) => mockUploadKnowledgeContent(...a),
  };
});

// getCredentialSecrets is wrapped but delegates to the real store by
// default (the tests seed credentials through it); the credential-read
// failure test rejects once to exercise the route's 500 branch without
// losing the store for every other test. The test reaches the wrapper
// through vi.mocked — factories run before module-body statements, so
// no handle is captured here.
vi.mock("@/lib/credentials/credential-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/credentials/credential-store")>();
  const real = actual.getCredentialSecrets;
  return {
    ...actual,
    getCredentialSecrets: vi.fn(
      (...a: Parameters<typeof real>) => real(...a),
    ),
  };
});

import { GET, POST } from "./route";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { UnsafeUrlError } from "@/lib/net/safe-fetch";
import { AgentosError } from "@/lib/agents/builder";
import {
  createKnowledgeBase,
  listKnowledgeBases,
  type KbEntry,
} from "@/lib/agents/kb-store";
import {
  setCredential,
  deleteCredential,
  getCredentialSecrets,
} from "@/lib/credentials/credential-store";
import { getSyntheticAdmin, type RequestUser } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";

const KNOWLEDGE_ENABLED = { enabled: true, provider: "openai", model: "text-embedding-3-small" };

let testOrg: string;
let otherOrg: string;
let owner: RequestUser;
let member: RequestUser;
let admin: RequestUser;
let orgAdmin: RequestUser;
let kb: KbEntry;

async function seedMemberRow(userId: string, role: string) {
  await query(
    `INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, $4, now())`,
    [`m-${userId}`, testOrg, userId, role],
  );
}

function getDocs(id: string) {
  return GET(new Request(`http://localhost/api/kb/${id}/content`), {
    params: Promise.resolve({ id }),
  });
}

function postDoc(id: string, form: FormData, headers?: Record<string, string>) {
  return POST(new Request(`http://localhost/api/kb/${id}/content`, {
    method: "POST",
    body: form,
    headers,
  }), { params: Promise.resolve({ id }) });
}

function textForm(body: Record<string, string>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(body)) form.set(k, v);
  return form;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await runMigrations();
  await query(`DELETE FROM knowledge_bases`);
  await query(`DELETE FROM agents`);
  const exists = await query<{ exists: number }>(
    `SELECT count(*)::int as exists FROM information_schema.tables WHERE table_name = 'member'`,
  );
  if ((exists.rows[0]?.exists ?? 0) === 0) {
    await query(
      `CREATE TABLE member (id TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, role TEXT, "createdAt" TIMESTAMPTZ)`,
    );
  }
  await query(`DELETE FROM member`);

  const synthetic = await getSyntheticAdmin();
  testOrg = synthetic.orgId;
  otherOrg = `${testOrg}-other`;
  // The creator is a PLAIN member (role "user"): every owner-path test
  // below proves created_by === user is enough — no org role needed.
  owner = { id: "kb-owner-1", role: "user", orgId: testOrg, name: "Owner", email: null };
  member = { id: "member-1", role: "user", orgId: testOrg, name: "Member", email: null };
  admin = { id: "admin-1", role: "admin", orgId: testOrg, name: "Admin", email: null };
  orgAdmin = { id: "org-admin-1", role: "user", orgId: testOrg, name: "OrgAdmin", email: null };
  await seedMemberRow(orgAdmin.id, "admin");
  await seedMemberRow(member.id, "member");

  mockAssertSafeUrl.mockResolvedValue(undefined);
  mockFetchKnowledgeList.mockResolvedValue([]);
  mockFetchKnowledgeConfig.mockResolvedValue(KNOWLEDGE_ENABLED);
  mockUploadKnowledgeContent.mockResolvedValue({ id: "content-1", name: "Pasted text", status: "processing" });
  kb = await createKnowledgeBase({ name: "Team Docs", createdBy: owner.id }, testOrg);
  mockGetCurrentUser.mockImplementation(async () => owner);
});

describe("GET /api/kb/[id]/content", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await getDocs(kb.id)).status).toBe(401);
  });

  it("rides the agentRead bucket", async () => {
    await getDocs(kb.id);
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "agentRead");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await getDocs(kb.id)).status).toBe(429);
  });

  it("returns 404 for an unknown KB and for a foreign-org KB (no existence oracle)", async () => {
    expect((await getDocs("nope")).status).toBe(404);
    await createKnowledgeBase({ name: "Foreign", createdBy: "someone" }, otherOrg);
    const foreign = (await listKnowledgeBases(otherOrg))[0]!;
    expect((await getDocs(foreign.id)).status).toBe(404);
    expect(mockFetchKnowledgeList).not.toHaveBeenCalled();
  });

  it("returns the corpus list to ANY org member, addressed by the storage_key", async () => {
    const rows = [{ id: "c1", name: "handbook.pdf", status: "completed", size: 10, createdAt: 1, updatedAt: 2 }];
    mockFetchKnowledgeList.mockResolvedValue(rows);
    // A plain member who is neither the owner nor an admin reads freely.
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await getDocs(kb.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rows);
    expect(mockFetchKnowledgeList).toHaveBeenCalledWith(kb.storageKey);
  });

  it("maps a service failure to the same status", async () => {
    mockFetchKnowledgeList.mockRejectedValue(new AgentosError(502, "unavailable"));
    expect((await getDocs(kb.id)).status).toBe(502);
  });
});

describe("POST /api/kb/[id]/content — authz and forwarding", () => {
  it("returns 401 when unauthenticated", async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    expect((await postDoc(kb.id, textForm({ text: "hello" }))).status).toBe(401);
  });

  it("rides the knowledgeMutate bucket", async () => {
    await setCredential({ userId: owner.id, provider: "openai", kind: "llm", fields: { api_key: "sk-owner-1" } });
    await postDoc(kb.id, textForm({ text: "hello" }));
    expect(checkUserLimit).toHaveBeenCalledWith(owner.id, "knowledgeMutate");
  });

  it("returns 429 when the rate limit refuses", async () => {
    vi.mocked(checkUserLimit).mockReturnValueOnce(
      new Response("Rate limited", { status: 429 }) as never,
    );
    expect((await postDoc(kb.id, textForm({ text: "hello" }))).status).toBe(429);
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown KB and for a foreign-org KB", async () => {
    expect((await postDoc("nope", textForm({ text: "x" }))).status).toBe(404);
    await createKnowledgeBase({ name: "Foreign", createdBy: "someone" }, otherOrg);
    const foreign = (await listKnowledgeBases(otherOrg))[0]!;
    expect((await postDoc(foreign.id, textForm({ text: "x" }))).status).toBe(404);
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 403 for an authenticated non-owner org member (admins exempt)", async () => {
    mockGetCurrentUser.mockImplementation(async () => member);
    const res = await postDoc(kb.id, textForm({ text: "x" }));
    expect(res.status).toBe(403);
    // The body names the gate and the remedy — never a bare "Forbidden"
    // (#384: the offered-but-always-403 affordance had a one-word error).
    const body = (await res.json()) as { error: string; code?: string };
    expect(body.error).toContain("owner and org admins");
    expect(body.error).toContain("ask the owner or an org admin");
    // No structured code — the credentials-page link is keyed on the
    // key-gate 400 alone (#485).
    expect(body.code).toBeUndefined();
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("lets the owner upload without any org role (created_by === user), addressed by the storage_key", async () => {
    await setCredential({ userId: owner.id, provider: "openai", kind: "llm", fields: { api_key: "sk-owner-1" } });
    const res = await postDoc(kb.id, textForm({ text: "hello world" }));
    expect(res.status).toBe(202);
    const body = (await res.json()) as { id: string };
    expect(body).toEqual({ id: "content-1", name: "Pasted text", status: "processing" });
    const call = mockUploadKnowledgeContent.mock.calls[0][0] as {
      componentId: string;
      text?: string;
      embeddingKey: string;
    };
    expect(call.componentId).toBe(kb.storageKey);
    expect(call.text).toBe("hello world");
    expect(call.embeddingKey).toBe("sk-owner-1");
    // The embedding key never leaves the server.
    expect(JSON.stringify(body)).not.toContain("sk-owner-1");
    // NO attach phase — these routes curate the corpus; no agent config
    // publish ever runs behind a KB upload.
    expect(mockFetchKnowledgeList).not.toHaveBeenCalled();
  });

  it("lets a platform admin who is not the owner upload", async () => {
    await setCredential({ userId: admin.id, provider: "openai", kind: "llm", fields: { api_key: "sk-admin-1" } });
    mockGetCurrentUser.mockImplementation(async () => admin);
    const res = await postDoc(kb.id, textForm({ text: "hello" }));
    expect(res.status).toBe(202);
    // The key is the ACTOR's — the admin uploading embeds with the
    // admin's own key, not the owner's.
    const call = mockUploadKnowledgeContent.mock.calls[0][0] as { embeddingKey: string };
    expect(call.embeddingKey).toBe("sk-admin-1");
  });

  it("lets an org admin (member-table role) who is not the owner upload", async () => {
    await setCredential({ userId: orgAdmin.id, provider: "openai", kind: "llm", fields: { api_key: "sk-orgadmin-1" } });
    mockGetCurrentUser.mockImplementation(async () => orgAdmin);
    expect((await postDoc(kb.id, textForm({ text: "hello" }))).status).toBe(202);
  });

  it("resolves the embedding key from the capability-named provider's slot", async () => {
    // A non-openai signal reads voyage's slot — the run gate's dep-key
    // math, same as the agent-addressed route.
    await setCredential({ userId: owner.id, provider: "voyage", kind: "tool", fields: { api_key: "vk-voyage-1" } });
    mockFetchKnowledgeConfig.mockResolvedValue({ enabled: true, provider: "voyage", model: "voyage-3" });
    await postDoc(kb.id, textForm({ text: "hello" }));
    const call = mockUploadKnowledgeContent.mock.calls[0][0] as { embeddingKey: string };
    expect(call.embeddingKey).toBe("vk-voyage-1");
    await deleteCredential(owner.id, "voyage");
  });

  it("refuses an actor without the capability-named provider's key (400, copy names the provider)", async () => {
    // Earlier tests in this file saved an openai key for the owner —
    // delete it so the missing-key path is actually exercised.
    await deleteCredential(owner.id, "openai");
    const res = await postDoc(kb.id, textForm({ text: "hello" }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code?: string };
    expect(body.error).toContain("OpenAI");
    expect(body.error).toContain("API keys & tokens");
    // The structured code is the clients' discriminator for the banner's
    // "Manage API keys & tokens →" link (/app/credentials) — the ONLY coded response
    // this route issues (#485).
    expect(body.code).toBe("KB_EMBEDDING_KEY_MISSING");
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("the credential-read failure (500) carries NO code — the key link never rides it", async () => {
    await setCredential({ userId: owner.id, provider: "openai", kind: "llm", fields: { api_key: "sk-owner-1" } });
    vi.mocked(getCredentialSecrets).mockRejectedValueOnce(new Error("credential store read failed"));
    const res = await postDoc(kb.id, textForm({ text: "hello" }));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; code?: string };
    expect(body.error).toContain("Couldn't read your saved keys");
    expect(body.code).toBeUndefined();
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });
});

describe("POST /api/kb/[id]/content — gates (moved verbatim)", () => {
  beforeEach(async () => {
    await setCredential({ userId: owner.id, provider: "openai", kind: "llm", fields: { api_key: "sk-owner-1" } });
  });

  it("rejects an oversized content-length header before formData() buffers it", async () => {
    const res = await postDoc(kb.id, textForm({ text: "hello" }), {
      "content-length": String(11 * 1024 * 1024),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("10.5 MB request cap");
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 400 for a body with no source and for more than one source", async () => {
    const none = await postDoc(kb.id, textForm({ name: "just a name" }));
    expect(none.status).toBe(400);
    const noneBody = (await none.json()) as { error: string; code?: string };
    expect(noneBody.error).toContain("Provide a file, text, or url");
    // Validation failures are code-less — the banner link is keyed on the
    // key-gate 400's structured code alone (#485).
    expect(noneBody.code).toBeUndefined();
    const both = await postDoc(kb.id, textForm({ text: "hello", url: "https://example.com/doc" }));
    expect(both.status).toBe(400);
    const bothBody = (await both.json()) as { error: string; code?: string };
    expect(bothBody.error).toContain("exactly ONE");
    expect(bothBody.code).toBeUndefined();
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 400 with the accepted-formats copy for an unsupported extension", async () => {
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1])], "payload.exe"));
    const res = await postDoc(kb.id, form);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("accepted formats");
    expect(body.error).toContain(".pdf");
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 400 when the file exceeds the 10 MB cap", async () => {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf"));
    const res = await postDoc(kb.id, form);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("10 MB upload cap");
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 400 when the text exceeds the 10 MB cap", async () => {
    const res = await postDoc(kb.id, textForm({ text: "x".repeat(10 * 1024 * 1024 + 1) }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("10 MB request cap");
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("returns 400 for a non-absolute or non-http(s) URL, and for plain http", async () => {
    for (const bad of ["not a url", "ftp://example.com/doc"]) {
      expect((await postDoc(kb.id, textForm({ url: bad }))).status).toBe(400);
    }
    const http = await postDoc(kb.id, textForm({ url: "http://example.com/doc" }));
    expect(http.status).toBe(400);
    const body = (await http.json()) as { error: string };
    expect(body.error).toContain("https");
    expect(body.error).toContain("same-origin");
    expect(mockAssertSafeUrl).not.toHaveBeenCalled();
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("rejects a URL that fails the SSRF guard (private IP)", async () => {
    mockAssertSafeUrl.mockRejectedValue(
      new UnsafeUrlError("hostname resolves to a private address"),
    );
    const res = await postDoc(kb.id, textForm({ url: "https://169.254.169.254/latest/meta-data" }));
    expect(res.status).toBe(400);
    expect(mockAssertSafeUrl).toHaveBeenCalledWith("https://169.254.169.254/latest/meta-data");
    expect(mockUploadKnowledgeContent).not.toHaveBeenCalled();
  });

  it("validates the chunk params and rejects the URL + chunk combo at the first gate", async () => {
    expect((await postDoc(kb.id, textForm({ text: "x", chunkSize: "0" }))).status).toBe(400);
    expect((await postDoc(kb.id, textForm({ text: "x", chunkOverlap: "-1" }))).status).toBe(400);
    expect((await postDoc(kb.id, textForm({ text: "x", chunkSize: "10", chunkOverlap: "10" }))).status).toBe(400);
    expect((await postDoc(kb.id, textForm({ text: "x", chunkSize: "abc" }))).status).toBe(400);
    for (const chunk of [
      { chunkSize: "500" },
      { chunkOverlap: "5" },
      { chunkSize: "500", chunkOverlap: "0" },
    ] as Record<string, string>[]) {
      const combo = await postDoc(kb.id, textForm({ url: "https://example.com/doc", ...chunk }));
      expect(combo.status).toBe(400);
      expect(((await combo.json()) as { error: string }).error).toContain("page reader");
    }
    // The valid chunk params ride file/text uploads through to the service.
    const ok = await postDoc(kb.id, textForm({ text: "x", chunkSize: "512", chunkOverlap: "64" }));
    expect(ok.status).toBe(202);
    const call = mockUploadKnowledgeContent.mock.calls[0][0] as {
      chunkSize?: number; chunkOverlap?: number;
    };
    expect(call.chunkSize).toBe(512);
    expect(call.chunkOverlap).toBe(64);
  });

  it("maps a service 502/503 to the same status through agentosErrorResponse", async () => {
    mockUploadKnowledgeContent.mockRejectedValue(new AgentosError(502, "The agent builder is unavailable right now — please try again shortly."));
    expect((await postDoc(kb.id, textForm({ text: "x" }))).status).toBe(502);
    mockUploadKnowledgeContent.mockRejectedValue(new AgentosError(503, "The agent builder is unavailable right now — please try again shortly."));
    expect((await postDoc(kb.id, textForm({ text: "x" }))).status).toBe(503);
  });

  it("surfaces a service 4xx rejection with tackui's own honest copy — never the service's text, never the key", async () => {
    mockUploadKnowledgeContent.mockRejectedValue(
      new AgentosError(
        422,
        "The agent builder couldn't accept this upload. Check the file and settings — if they look right, this format may not be supported yet.",
        "invalid value for embedding_key: sk-owner-1",
      ),
    );
    const res = await postDoc(kb.id, textForm({ text: "x" }));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe(
      "The agent builder couldn't accept this upload. Check the file and settings — if they look right, this format may not be supported yet.",
    );
    // A permanent rejection never advises a retry.
    expect(body.error).not.toMatch(/try again|refresh|retry/i);
    expect(JSON.stringify(body)).not.toContain("embedding_key");
    expect(JSON.stringify(body)).not.toContain("sk-owner-1");
  });
});

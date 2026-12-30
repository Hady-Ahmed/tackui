import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { deleteDataSource, listDataSources, loadDataSource } from "@/lib/data-sources/store";
import { GET, POST } from "./route";
import { DELETE, PATCH } from "./[id]/route";
import { POST as TEST } from "./test/route";

const mocks = vi.hoisted(() => ({
  currentUser: vi.fn(),
  canManage: vi.fn(),
  validateEndpoint: vi.fn(),
  probe: vi.fn(),
}));
vi.mock("@/lib/auth/context", () => ({
  getCurrentUser: mocks.currentUser,
  canManageAgents: mocks.canManage,
}));
vi.mock("@/lib/data-sources/service", () => ({
  validateDataSourceEndpoint: mocks.validateEndpoint,
  probeDataSource: mocks.probe,
  privateDataSourcesAllowed: () => false,
}));

const owner = { id: "owner", orgId: "data-one" };
const other = { id: "other", orgId: "data-two" };
const source = {
  name: "Production reporting",
  settings: {
    engine: "postgres", host: "db.example.com", port: 5432, database: "production", username: "reader", tls: true,
  },
  secret: "synthetic-db-password",
};
const request = (method: string, body?: unknown) => new Request("http://localhost/api/data-sources", {
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
});
const context = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("DB_ENCRYPTION_KEY", "aa".repeat(32));
  await runMigrations();
  for (const org of [owner, other]) {
    for (const entry of await listDataSources(org.orgId)) await deleteDataSource(org.orgId, entry.id);
  }
  mocks.currentUser.mockResolvedValue(owner);
  mocks.canManage.mockResolvedValue(true);
  mocks.validateEndpoint.mockResolvedValue(undefined);
  mocks.probe.mockResolvedValue({ connected: true, objects: ["reporting.production"] });
});
afterEach(() => vi.unstubAllEnvs());

describe("data sources API", () => {
  it("tests a draft, then saves a validated encrypted connection and redacts its credential", async () => {
    const tested = await TEST(request("POST", source));
    expect(await tested.json()).toEqual({ connected: true, objects: ["reporting.production"] });
    expect(await listDataSources(owner.orgId)).toEqual([]);

    const response = await POST(request("POST", source));
    expect(response.status).toBe(201);
    const saved = await response.json();
    expect(saved).toMatchObject({ name: source.name, engine: "postgres", settings: source.settings });
    expect(saved).not.toHaveProperty("secret");
    const rows = await query<{ secret: string }>("SELECT secret FROM data_sources WHERE id = $1", [saved.id]);
    expect(rows.rows[0].secret).toMatch(/^enc:v1:/);
    expect(await loadDataSource(owner.orgId, saved.id)).toMatchObject({ secret: source.secret });

    mocks.canManage.mockResolvedValue(false);
    expect(await (await GET()).json()).toMatchObject({ sources: [{ id: saved.id, name: source.name, engine: "postgres" }] });
    expect((await (await GET()).json()).sources[0]).not.toHaveProperty("settings");
    expect((await POST(request("POST", source))).status).toBe(403);
  });

  it("preserves credentials when renaming, requires a fresh password for a new endpoint, and supports deletion", async () => {
    const { id } = await (await POST(request("POST", source))).json();
    const renamed = { name: "Production", settings: source.settings };
    const patched = await PATCH(request("PATCH", renamed), context(id));
    expect(patched.status).toBe(200);
    expect(await loadDataSource(owner.orgId, id)).toMatchObject({ name: "Production", secret: source.secret });

    const newHost = { ...renamed, settings: { ...renamed.settings, host: "new.example.com" } };
    expect((await PATCH(request("PATCH", newHost), context(id))).status).toBe(400);
    expect((await PATCH(request("PATCH", { ...newHost, secret: "fresh-credential" }), context(id))).status).toBe(200);
    expect(await loadDataSource(owner.orgId, id)).toMatchObject({ ...newHost, secret: "fresh-credential" });

    mocks.currentUser.mockResolvedValue(other);
    expect((await (await GET()).json()).sources).toEqual([]);
    expect((await PATCH(request("PATCH", source), context(id))).status).toBe(404);
    expect((await DELETE(request("DELETE"), context(id))).status).toBe(404);
    expect((await TEST(request("POST", { ...source, id }))).status).toBe(404);

    mocks.currentUser.mockResolvedValue(owner);
    expect((await DELETE(request("DELETE"), context(id))).status).toBe(204);
    expect((await DELETE(request("DELETE"), context(id))).status).toBe(404);
  });

  it("rejects invalid or failed connections before writing and checks authentication", async () => {
    const validSettings = source.settings;
    expect((await POST(request("POST", { ...source, settings: { ...validSettings, host: "http://internal/path" } }))).status).toBe(400);
    expect(mocks.probe).not.toHaveBeenCalled();
    mocks.probe.mockResolvedValue({ connected: false, reason: "connection" });
    expect((await POST(request("POST", source))).status).toBe(422);
    expect(await listDataSources(owner.orgId)).toEqual([]);
    mocks.currentUser.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await POST(request("POST", source))).status).toBe(401);
  });
});

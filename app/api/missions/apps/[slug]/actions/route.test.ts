import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCurrentUser } from "@/lib/auth/context";
import { listApps, listAppActions } from "@/lib/integrations/composio/client";
import { GET } from "./route";

vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: () => null }));
vi.mock("@/lib/integrations/composio/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/integrations/composio/client")>(),
  listApps: vi.fn(),
  listAppActions: vi.fn(),
}));

function request(slug: string, version?: string) {
  const url = new URL("https://example.test/api/missions/apps/notion/actions");
  if (version !== undefined) url.searchParams.set("version", version);
  return GET(new Request(url), {
    params: Promise.resolve({ slug }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("MISSION_CALLBACK_SECRET", "test-only-mission-callback-secret");
  vi.mocked(getCurrentUser).mockResolvedValue({ id: "user", orgId: "org", name: "User", email: null, role: "user" });
  vi.mocked(listApps).mockResolvedValue([{ slug: "notion", name: "Notion", description: "", actions: 1 }]);
});

afterEach(() => vi.unstubAllEnvs());

it("returns supported actions before the account connects", async () => {
  const actions = [{ slug: "NOTION_SEARCH_NOTION_PAGE", version: "20261211_00", name: "Search Notion", description: "" }];
  vi.mocked(listAppActions).mockResolvedValue(actions);
  const result = await request("notion");
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ actions });
});

it("lists a group's pinned actions and rejects an unpinned version value", async () => {
  vi.mocked(listAppActions).mockResolvedValue([]);
  expect((await request("notion", "latest")).status).toBe(400);
  expect(listAppActions).not.toHaveBeenCalled();
  expect((await request("notion", "20261211_00")).status).toBe(200);
  expect(listAppActions).toHaveBeenCalledWith("notion", "20261211_00");
});

it("rejects unknown and malformed apps before action discovery", async () => {
  expect((await request("another-app")).status).toBe(404);
  expect((await request("../notion")).status).toBe(404);
  expect(listAppActions).not.toHaveBeenCalled();
});

it("protects the catalog and surfaces discovery failures", async () => {
  vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
  expect((await request("notion")).status).toBe(401);
  vi.mocked(listAppActions).mockRejectedValueOnce(new Error("upstream"));
  expect((await request("notion")).status).toBe(502);
});

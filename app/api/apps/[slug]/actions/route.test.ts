import { beforeEach, expect, it, vi } from "vitest";
import { getCurrentUser, getSyntheticAdmin } from "@/lib/auth/context";
import { listApps, listAppActions } from "@/lib/integrations/composio/client";
import { GET } from "./route";

vi.mock("@/lib/auth/context", async (original) => ({
  ...await original<typeof import("@/lib/auth/context")>(),
  getCurrentUser: vi.fn(),
}));
vi.mock("@/lib/integrations/composio/client", () => ({ listApps: vi.fn(), listAppActions: vi.fn() }));

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(getCurrentUser).mockResolvedValue(await getSyntheticAdmin());
  vi.mocked(listApps).mockResolvedValue([{ slug: "notion", name: "Notion", description: "", actions: 1 }]);
  vi.mocked(listAppActions).mockResolvedValue([]);
});

function load(slug: string, query = "") {
  return GET(new Request(`http://localhost/api/apps/${slug}/actions${query}`), { params: Promise.resolve({ slug }) });
}

it("lists a selected app's action catalog without enabling Missions", async () => {
  const response = await load("notion");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actions: [] });
  expect(listAppActions).toHaveBeenCalledWith("notion", undefined);
});

it("validates the requested version and does not look up unknown apps", async () => {
  expect((await load("notion", "?version=invalid")).status).toBe(400);
  expect((await load("unknown")).status).toBe(404);
  expect(listAppActions).not.toHaveBeenCalled();
});

it("requires a signed-in user", async () => {
  vi.mocked(getCurrentUser).mockResolvedValue(null);
  expect((await load("notion")).status).toBe(401);
});

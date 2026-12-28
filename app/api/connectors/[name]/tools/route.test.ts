import { beforeEach, expect, it, vi } from "vitest";
import { getCurrentUser, getSyntheticAdmin } from "@/lib/auth/context";
import { getConnectorsByNames, type Connector } from "@/lib/connectors/connector-store";
import { connectorToolCatalog } from "@/lib/connectors/tool-catalog";
import { GET } from "./route";

vi.mock("@/lib/auth/context", async (original) => ({
  ...await original<typeof import("@/lib/auth/context")>(),
  getCurrentUser: vi.fn(),
}));
vi.mock("@/lib/connectors/connector-store", async (original) => ({
  ...await original<typeof import("@/lib/connectors/connector-store")>(),
  getConnectorsByNames: vi.fn(),
}));
vi.mock("@/lib/connectors/tool-catalog", () => ({ connectorToolCatalog: vi.fn() }));

const connector: Connector = {
  id: "docs", name: "team-docs", orgId: "test-org", url: "https://example.test/mcp",
  token: "", tokenUndecryptable: false, createdAt: "", updatedAt: "",
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(getCurrentUser).mockResolvedValue(await getSyntheticAdmin());
  vi.mocked(getConnectorsByNames).mockResolvedValue(new Map([[connector.name, connector]]));
  vi.mocked(connectorToolCatalog).mockResolvedValue({ id: connector.id, name: connector.name, tools: [{ name: "search" }] });
});

function load(name: string) {
  return GET(new Request("http://localhost/api/connectors/tools"), { params: Promise.resolve({ name }) });
}

it("discovers only the requested workspace server", async () => {
  expect((await load("team-docs")).status).toBe(200);
  expect(getConnectorsByNames).toHaveBeenCalledWith((await getSyntheticAdmin()).orgId, ["team-docs"]);
  expect(connectorToolCatalog).toHaveBeenCalledWith(connector);
});

it("rejects invalid and unknown server names without discovery", async () => {
  expect((await load("with spaces")).status).toBe(400);
  expect((await load("unknown")).status).toBe(404);
  expect(connectorToolCatalog).not.toHaveBeenCalled();
});

it("requires a signed-in user", async () => {
  vi.mocked(getCurrentUser).mockResolvedValue(null);
  expect((await load("team-docs")).status).toBe(401);
});

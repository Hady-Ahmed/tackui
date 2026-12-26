// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import AdminPage from "./page";

/**
 * /admin's tab wiring (#634/#635): the page is one surface with five
 * tabs, so `?tab=models` must render the model providers and
 * `?tab=tools` the toolkits — both through the same header/gate — while
 * an unknown/missing tab falls back to the catalog rather than render
 * nothing. The session/auth gate, the heavy tab bodies (each owns its
 * own data loading) and BackToChat are mocked at the module boundary —
 * this suite pins the tab switch, not the children. RTL cleanup runs in
 * afterEach (vitest's `globals: false` disables auto-cleanup). Follows
 * the repo's page-test template (app/agents/page.test.tsx).
 */

const mockGet = vi.hoisted(() =>
  vi.fn<(name: string) => string | null>(() => null),
);
const mockPush = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ solo: true }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({ get: mockGet }),
}));

// Solo mode (auth-disabled) keeps the gate open without a real session —
// the branch the tunnel serves.
vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession: () => ({ data: auth.solo ? null : { user: { role: "admin" } }, isPending: false }),
  },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: {
      authDisabled: auth.solo,
      user: { id: "local", name: "Local Admin", role: "admin" },
    },
    loading: false,
  }),
}));

vi.mock("@/components/catalog-admin", () => ({
  CatalogAdmin: () => <p>Catalog surface</p>,
}));

vi.mock("@/components/users-admin", () => ({
  UsersAdmin: () => <p>Users surface</p>,
}));

vi.mock("@/components/platform-admin", () => ({
  PlatformAdmin: ({ section }: { section: "models" | "tools" }) => (
    <p>{section === "models" ? "Models surface" : "Tools surface"}</p>
  ),
}));

vi.mock("@/components/back-to-chat", () => ({
  BackToChat: () => <a href="/app">Back to chat</a>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mockGet.mockReset();
  mockGet.mockReturnValue(null);
  mockPush.mockReset();
  auth.solo = true;
});

function tabLinks() {
  return within(screen.getByRole("navigation", { name: "Admin sections" }));
}

function openTab(tab: string) {
  mockGet.mockImplementation((name: string) => (name === "tab" ? tab : null));
  render(<AdminPage />);
}

describe("AdminPage — Catalog, Models, Tools, and Users", () => {
  it("renders the catalog tab by default", () => {
    render(<AdminPage />);

    expect(screen.getByText("Catalog surface")).toBeTruthy();
    expect(screen.queryByText("Users surface")).toBeNull();
    expect(screen.queryByText("Models surface")).toBeNull();
    expect(screen.queryByText("Tools surface")).toBeNull();
    expect(
      tabLinks().getByRole("link", { name: "Catalog" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("renders only Users on ?tab=users and marks that tab", () => {
    auth.solo = false;
    openTab("users");

    expect(screen.getByText("Users surface")).toBeTruthy();
    expect(screen.queryByText("Catalog surface")).toBeNull();
    expect(screen.queryByText("Models surface")).toBeNull();
    expect(screen.queryByText("Tools surface")).toBeNull();
    expect(tabLinks().getByRole("link", { name: "Users" }).getAttribute("aria-current")).toBe("page");
  });

  it("explains the Users tab in solo mode", () => {
    openTab("users");

    expect(screen.getByText("User management is available when sign-in is enabled.")).toBeTruthy();
    expect(screen.queryByText("Users surface")).toBeNull();
  });

  it("renders the Models body on ?tab=models and marks that tab", () => {
    openTab("models");

    expect(screen.getByText("Models surface")).toBeTruthy();
    expect(screen.queryByText("Tools surface")).toBeNull();
    expect(screen.queryByText("Catalog surface")).toBeNull();
    expect(screen.queryByText("Users surface")).toBeNull();
    expect(
      tabLinks().getByRole("link", { name: "Models" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      tabLinks().getByRole("link", { name: "Tools" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("renders the Tools body on ?tab=tools and marks that tab", () => {
    openTab("tools");

    expect(screen.getByText("Tools surface")).toBeTruthy();
    expect(screen.queryByText("Models surface")).toBeNull();
    expect(screen.queryByText("Catalog surface")).toBeNull();
    expect(screen.queryByText("Users surface")).toBeNull();
    expect(
      tabLinks().getByRole("link", { name: "Tools" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      tabLinks().getByRole("link", { name: "Models" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("opens the approved MCP server directory from its own tab", async () => {
    const fetchDirectory = vi.fn().mockResolvedValue(Response.json({
      approvedServers: [{ id: "docs", name: "Document search", url: "https://docs.test/mcp", instructions: "" }],
    }));
    vi.stubGlobal("fetch", fetchDirectory);
    openTab("mcp-servers");

    expect(await screen.findByText("Document search")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve a server" })).toBeTruthy();
    expect(tabLinks().getByRole("link", { name: "MCP servers" }).getAttribute("aria-current")).toBe("page");
    expect(fetchDirectory).toHaveBeenCalledWith("/api/admin/platform/mcp-servers");
  });

  it("falls back to the catalog for an unknown tab value", () => {
    openTab("something-else");

    expect(screen.getByText("Catalog surface")).toBeTruthy();
    expect(screen.queryByText("Models surface")).toBeNull();
    expect(screen.queryByText("Tools surface")).toBeNull();
  });
});

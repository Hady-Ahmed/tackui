// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import AdminPage from "./page";

/**
 * /admin's tab wiring (#634): the page is ONE surface with two tabs, so
 * `?tab=models` must render the Models & tools body under the same
 * header/gate, and an unknown/missing tab must fall back to the catalog
 * rather than render nothing. The session/auth gate, the heavy tab
 * bodies (each owns its own data loading) and BackToChat are mocked at
 * the module boundary — this suite pins the tab switch, not the
 * children. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup). Follows the repo's page-test template
 * (app/agents/page.test.tsx).
 */

const mockGet = vi.hoisted(() =>
  vi.fn<(name: string) => string | null>(() => null),
);
const mockPush = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({ get: mockGet }),
}));

// Solo mode (auth-disabled) keeps the gate open without a real session —
// the branch the tunnel serves.
vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession: () => ({ data: null, isPending: false }),
  },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: () => ({
    config: {
      authDisabled: true,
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
  PlatformAdmin: () => <p>Models surface</p>,
}));

vi.mock("@/components/back-to-chat", () => ({
  BackToChat: () => <a href="/app">Back to chat</a>,
}));

afterEach(() => {
  cleanup();
  mockGet.mockReset();
  mockGet.mockReturnValue(null);
  mockPush.mockReset();
});

function tabLinks() {
  return within(screen.getByRole("navigation", { name: "Admin sections" }));
}

describe("AdminPage — Catalog & users / Models & tools are tabs (#634)", () => {
  it("renders the catalog tab by default", () => {
    render(<AdminPage />);

    expect(screen.getByText("Catalog surface")).toBeTruthy();
    expect(screen.getByText("Users surface")).toBeTruthy();
    expect(screen.queryByText("Models surface")).toBeNull();
    expect(
      tabLinks().getByRole("link", { name: "Catalog & users" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("renders the Models & tools body on ?tab=models", () => {
    mockGet.mockImplementation((name: string) =>
      name === "tab" ? "models" : null,
    );
    render(<AdminPage />);

    expect(screen.getByText("Models surface")).toBeTruthy();
    expect(screen.queryByText("Catalog surface")).toBeNull();
    expect(screen.queryByText("Users surface")).toBeNull();
    expect(
      tabLinks().getByRole("link", { name: "Models & tools" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("falls back to the catalog for an unknown tab value", () => {
    mockGet.mockImplementation((name: string) =>
      name === "tab" ? "something-else" : null,
    );
    render(<AdminPage />);

    expect(screen.getByText("Catalog surface")).toBeTruthy();
    expect(screen.queryByText("Models surface")).toBeNull();
  });
});

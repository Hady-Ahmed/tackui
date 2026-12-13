// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { ConnectionsPage } from "./connections-page";

function connection(overrides: Record<string, unknown> = {}) {
  return {
    provider: "etsy",
    appConfigured: true,
    appName: null,
    status: "connected",
    connected: true,
    shopId: "shop-1",
    shopName: "Copper & Pine",
    scopes: ["listings_r", "listings_w", "shops_r"],
    requiredScopes: ["listings_r", "listings_w", "shops_r"],
    accessExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    lastError: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function connectionResponse(overrides: Record<string, unknown> = {}) {
  return {
    provider: "etsy",
    label: "Etsy",
    callbackUrl: "https://app.example/api/connections/etsy/callback",
    connection: connection(overrides),
  };
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => ReturnType<typeof jsonResponse>,
) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handler(String(input), init),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/app/connections");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ConnectionsPage", () => {
  it("renders the server-built callback URL and the connected shop", async () => {
    stubFetch(() => jsonResponse(connectionResponse()));
    render(<ConnectionsPage />);

    expect(await screen.findByText("Copper & Pine (shop-1)")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(
      screen.getByText("https://app.example/api/connections/etsy/callback"),
    ).toBeTruthy();
    // The URL is the server's, not window.origin (BETTER_AUTH_URL may differ).
    expect(screen.queryByText(/http:\/\/localhost/)).toBeNull();
  });

  it("turns the callback query into a notice and strips it from the URL", async () => {
    window.history.replaceState(
      null,
      "",
      "/app/connections?connection=connected",
    );
    stubFetch(() => jsonResponse(connectionResponse()));
    render(<ConnectionsPage />);

    expect(
      await screen.findByText(
        "Etsy connected. Your agents can use the shop now.",
      ),
    ).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  it("maps a callback failure reason to safe copy", async () => {
    window.history.replaceState(
      null,
      "",
      "/app/connections?connection=error&reason=denied",
    );
    stubFetch(() => jsonResponse(connectionResponse({ status: "disconnected", connected: false, shopId: null, shopName: null })));
    render(<ConnectionsPage />);

    expect(
      await screen.findByText("The Etsy authorization was cancelled."),
    ).toBeTruthy();
  });

  it("asks before replacing an app that would drop the live grant", async () => {
    let saved = false;
    const fetchMock = stubFetch((url, init) => {
      if (url === "/api/connections/etsy/app" && init?.method === "PUT") {
        saved = true;
        return jsonResponse({ connection: connection() });
      }
      return jsonResponse(
        connectionResponse({
          status: saved ? "connected" : "disconnected",
          connected: saved,
          shopId: saved ? "shop-1" : null,
          shopName: saved ? "Copper & Pine" : null,
        }),
      );
    });
    render(<ConnectionsPage />);

    await screen.findByText("App saved");
    fireEvent.change(screen.getByLabelText("Keystring"), {
      target: { value: "new-key" },
    });
    fireEvent.change(screen.getByLabelText("Shared secret"), {
      target: { value: "new-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save app" }));

    const dialog = screen.getByRole("dialog", {
      name: "Replace the Etsy Seller App",
    });
    expect(dialog).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/connections/etsy/app",
      expect.objectContaining({ method: "PUT" }),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Replace app" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/connections/etsy/app",
        expect.objectContaining({ method: "PUT" }),
      ),
    );
    const putCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        url === "/api/connections/etsy/app" && init?.method === "PUT",
    );
    expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({
      keystring: "new-key",
      sharedSecret: "new-secret",
    });
  });

  it("treats a 404 disconnect as already removed", async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url === "/api/connections/etsy" && init?.method === "DELETE") {
        return jsonResponse({ error: "Nothing connected" }, 404);
      }
      return jsonResponse(connectionResponse());
    });
    render(<ConnectionsPage />);

    await screen.findByText("Copper & Pine (shop-1)");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = screen.getByRole("dialog", { name: "Disconnect Etsy" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    expect(
      await screen.findByText("Etsy connection removed."),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/connections/etsy",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});

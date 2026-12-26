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
    accountId: "shop-1",
    accountName: "Copper & Pine",
    scopes: ["listings_r", "listings_w", "shops_r"],
    requiredScopes: ["listings_r", "listings_w", "shops_r"],
    accessExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    lastError: null,
    ...overrides,
  };
}

function providerCard(overrides: Record<string, unknown> = {}) {
  return {
    provider: "etsy",
    label: "Etsy",
    appLabel: "Seller App",
    accountNoun: "shop",
    appFieldsSummary: "keystring and shared secret",
    authorizePath: "/api/connections/etsy/authorize",
    requiredScopes: ["listings_r", "listings_w", "shops_r"],
    callbackUrl: "https://app.example/api/connections/etsy/callback",
    ui: {
      callbackRequiresHttps: true,
      description:
        "Create draft listings for your own shop. You register your own Etsy Seller App — this app never uses a platform-wide shop connection.",
      instructions: [
        {
          before: "Create an app in the ",
          link: {
            label: "Etsy Developer Portal",
            href: "https://www.etsy.com/developers/your-apps",
          },
          after: ".",
        },
        {
          before: "Register this exact callback URL (it must be https):",
          showCallback: true,
        },
      ],
      fields: [
        {
          key: "keystring",
          label: "Keystring",
          kind: "text",
          placeholder: "Your Seller App keystring",
          replacePlaceholder: "Saved — enter a new keystring to replace",
        },
        {
          key: "sharedSecret",
          label: "Shared secret",
          kind: "secret",
          placeholder: "Your Seller App shared secret",
          replacePlaceholder: "Saved — enter a new secret to replace",
        },
      ],
      connectCopy:
        "Connect your Etsy shop to let agents create drafts for it. Approve the draft/read permissions when Etsy asks.",
      connectLabel: "Connect Etsy shop",
      appRequiredHint: "Save your Seller App credentials first.",
      accountFallbackName: "Your Etsy shop",
      replaceTitle: "Replace the Etsy Seller App",
      replaceMessage:
        "Saving new app credentials disconnects the current Etsy shop, because the OAuth grant belongs to the old app. The shop's drafts are not affected. Replace the app?",
      disconnectTitle: "Disconnect Etsy",
      disconnectMessage:
        "Disconnect this Etsy shop? The saved Seller App and OAuth grant are deleted; drafts already on Etsy are untouched. Agents that use Etsy will stop until you connect again.",
    },
    connection: connection(),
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

function providersResponse(cards = [providerCard()]) {
  return { providers: cards };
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
  it("leads with the connected shop and keeps credentials and OAuth under Manage", async () => {
    stubFetch(() => jsonResponse(providersResponse()));
    render(<ConnectionsPage />);

    expect(await screen.findByRole("heading", { name: "Copper & Pine" })).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    const summary = screen.getByText("Manage", { exact: true });
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    expect(screen.getByLabelText("Keystring").closest("details")).toBe(details);
    expect(screen.getByText("OAuth details").closest("details")).toBe(details);
    fireEvent.click(summary);
    expect(
      within(details).getByText("https://app.example/api/connections/etsy/callback"),
    ).toBeTruthy();
    expect(within(details).getByText("shop-1")).toBeTruthy();
    // The URL is the server's, not window.origin (BETTER_AUTH_URL may differ).
    expect(screen.queryByText(/http:\/\/localhost/)).toBeNull();
  });

  it("explains HTTPS and makes shop authorization the next action after saving the app", async () => {
    let saved = false;
    stubFetch((url, init) => {
      if (url === "/api/connections/etsy/app" && init?.method === "PUT") saved = true;
      return jsonResponse(providersResponse([providerCard({
        callbackUrl: "http://localhost:4540/api/connections/etsy/callback",
        connection: connection({ appConfigured: saved, status: "disconnected", connected: false,
          accountName: null, accountId: null, scopes: [], accessExpiresAt: null }),
      })]));
    });
    render(<ConnectionsPage />);

    expect(await screen.findByRole("heading", { name: "1. Register and save your Seller App" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "2. Authorize your shop" })).toBeTruthy();
    expect(screen.getByText(/Etsy requires an HTTPS callback/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Connect Etsy shop" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Keystring"), { target: { value: "local-key" } });
    fireEvent.change(screen.getByLabelText("Shared secret"), { target: { value: "local-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save app" }));

    const authorize = await screen.findByRole("link", { name: "Connect Etsy shop" });
    expect(document.activeElement).toBe(authorize);
    expect(screen.getByText("App saved", { exact: true })).toBeTruthy();
    expect(screen.getByText(/Etsy requires an HTTPS callback/)).toBeTruthy();
    expect(screen.getByLabelText("Keystring").closest("details")?.open).toBe(false);
  });

  it("updates the shop status and offers reconnect when a connection check rejects the grant", async () => {
    let rejected = false;
    stubFetch((url) => {
      if (url === "/api/connections/etsy/test") {
        rejected = true;
        return jsonResponse({ error: "Reconnect your Etsy shop." }, 409);
      }
      return jsonResponse(providersResponse([providerCard({ connection: connection(rejected
        ? { status: "needs_reauth", connected: false } : {}) })]));
    });
    render(<ConnectionsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Check connection" }));
    expect(await screen.findByRole("link", { name: "Reconnect Etsy shop" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Copper & Pine" })).toBeTruthy();
    expect(screen.getByText("Needs reconnect")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Reconnect your Etsy shop.");
  });

  it("turns the callback query into a notice and strips it from the URL", async () => {
    window.history.replaceState(
      null,
      "",
      "/app/connections?connection=connected&provider=etsy",
    );
    stubFetch(() => jsonResponse(providersResponse()));
    render(<ConnectionsPage />);

    expect(
      await screen.findByText(
        "Etsy connected. Your agents can use the shop now.",
      ),
    ).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  it("keeps the conversation return through OAuth and clears only the result parameters", async () => {
    const target = "/app?agent=agent-1&thread=thread-2";
    const search = new URLSearchParams({ return_to: target });
    const setupPath = `/app/connections?${search}#connection-etsy`;
    window.history.replaceState(null, "", setupPath);
    const responses = [providerCard({ connection: connection({ status: "disconnected", connected: false }) })];
    stubFetch(() => jsonResponse(providersResponse(responses)));
    const { unmount } = render(<ConnectionsPage />);
    const authorize = await screen.findByRole("link", { name: "Connect Etsy shop" });
    expect(new URL(authorize.getAttribute("href")!, window.location.origin).searchParams.get("return_to")).toBe(setupPath);
    unmount();

    search.set("connection", "connected");
    search.set("provider", "etsy");
    window.history.replaceState(null, "", `/app/connections?${search}#connection-etsy`);
    stubFetch(() => jsonResponse(providersResponse()));
    render(<ConnectionsPage />);
    const back = await screen.findByRole("link", { name: "Back to conversation" });
    expect(back.getAttribute("href")).toBe(target);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(setupPath);
  });

  it("keeps the settings return through OAuth", async () => {
    const setupPath = "/app/connections?from=account#connection-etsy";
    window.history.replaceState(null, "", setupPath);
    const disconnected = providerCard({ connection: connection({ status: "disconnected", connected: false }) });
    stubFetch(() => jsonResponse(providersResponse([disconnected])));
    const { unmount } = render(<ConnectionsPage fromAccount />);
    expect(screen.getByRole("link", { name: "Back to settings" }).getAttribute("href")).toBe("/app/account");
    const authorize = await screen.findByRole("link", { name: "Connect Etsy shop" });
    expect(new URL(authorize.getAttribute("href")!, window.location.origin).searchParams.get("return_to")).toBe(setupPath);
    unmount();

    window.history.replaceState(null, "", "/app/connections?from=account&connection=connected&provider=etsy#connection-etsy");
    stubFetch(() => jsonResponse(providersResponse()));
    render(<ConnectionsPage fromAccount />);
    await screen.findByText("Etsy connected. Your agents can use the shop now.");
    expect(screen.getByRole("link", { name: "Back to settings" }).getAttribute("href")).toBe("/app/account");
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(setupPath);
  });

  it("maps a callback failure reason to provider copy", async () => {
    window.history.replaceState(
      null,
      "",
      "/app/connections?connection=error&reason=denied&provider=etsy",
    );
    stubFetch(() =>
      jsonResponse(
        providersResponse([
          providerCard({
            connection: connection({
              status: "disconnected",
              connected: false,
              accountId: null,
              accountName: null,
            }),
          }),
        ]),
      ),
    );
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
        providersResponse([
          providerCard({
            connection: connection({
              status: saved ? "connected" : "disconnected",
              connected: saved,
              accountId: saved ? "shop-1" : null,
              accountName: saved ? "Copper & Pine" : null,
            }),
          }),
        ]),
      );
    });
    render(<ConnectionsPage />);

    fireEvent.click(await screen.findByText("Manage", { exact: true }));
    fireEvent.change(screen.getByLabelText("Keystring"), {
      target: { value: "new-key" },
    });
    fireEvent.change(screen.getByLabelText("Shared secret"), {
      target: { value: "new-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Replace app" }));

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

  it("renders and submits a second provider from its server metadata", async () => {
    const example = providerCard({
      provider: "example",
      label: "Example",
      appLabel: "API app",
      accountNoun: "workspace",
      appFieldsSummary: "client id and client secret",
      authorizePath: "/api/connections/example/authorize",
      callbackUrl: "https://app.example/api/connections/example/callback",
      ui: {
        description: "Connect an example workspace.",
        instructions: [
          { before: "Create an API app in the developer console." },
        ],
        fields: [
          {
            key: "clientId",
            label: "Client ID",
            kind: "text",
            placeholder: "Client ID",
            replacePlaceholder: "Saved — enter a new client ID to replace",
          },
          {
            key: "clientSecret",
            label: "Client secret",
            kind: "secret",
            placeholder: "Client secret",
            replacePlaceholder: "Saved — enter a new secret to replace",
          },
        ],
        connectCopy: "Connect a workspace.",
        connectLabel: "Connect workspace",
        appRequiredHint: "Save the API app first.",
        accountFallbackName: "Your workspace",
        replaceTitle: "Replace the API app",
        replaceMessage: "Replace the app?",
        disconnectTitle: "Disconnect Example",
        disconnectMessage: "Disconnect this workspace?",
      },
      connection: connection({
        provider: "example",
        appConfigured: false,
        status: "disconnected",
        connected: false,
        accountId: null,
        accountName: null,
      }),
    });
    const fetchMock = stubFetch((url) => {
      if (url === "/api/connections/example/app") {
        return jsonResponse({ connection: example.connection });
      }
      return jsonResponse(providersResponse([example]));
    });
    render(<ConnectionsPage />);

    await screen.findByText("Example");
    fireEvent.change(screen.getByLabelText("Client ID"), {
      target: { value: "client-1" },
    });
    fireEvent.change(screen.getByLabelText("Client secret"), {
      target: { value: "secret-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save app" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/connections/example/app",
        expect.objectContaining({ method: "PUT" }),
      ),
    );
    const putCall = fetchMock.mock.calls.find(
      ([url]) => url === "/api/connections/example/app",
    );
    expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({
      clientId: "client-1",
      clientSecret: "secret-1",
    });
  });

  it("treats a 404 disconnect as already removed", async () => {
    const fetchMock = stubFetch((url, init) => {
      if (url === "/api/connections/etsy" && init?.method === "DELETE") {
        return jsonResponse({ error: "Nothing connected" }, 404);
      }
      return jsonResponse(providersResponse());
    });
    render(<ConnectionsPage />);

    await screen.findByRole("heading", { name: "Copper & Pine" });
    fireEvent.click(screen.getByText("Manage", { exact: true }));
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

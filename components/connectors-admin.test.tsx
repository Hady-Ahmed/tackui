// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConnectorsAdmin, connectorUpsertPayload } from "./connectors-admin";
import type { PublicConnector } from "@/lib/connectors/connector-store";

/**
 * Two layers:
 *
 * - `connectorUpsertPayload` (the existing pure-helper suite): token
 *   semantics — blank omits (preserve), "" clears, a string replaces.
 *
 * - The component wiring of the connector delete confirm (#518): the
 *   row's Delete opens the shared styled dialog carrying the old ask's
 *   copy verbatim (builder agents that reference the connector stop
 *   until it is re-added), Cancel/Escape/backdrop never fire the
 *   DELETE, the confirmed Delete fires it exactly once (addressed by
 *   the connector NAME — the upsert key) and refreshes the shared list,
 *   and the #503 focus contract holds (opens on Cancel, close restores
 *   to the trigger). Fetch is stubbed per route; the list arrives via
 *   props (the /agents page's lifted state); RTL cleanup in afterEach
 *   (vitest's `globals: false` disables auto-cleanup).
 */

const connector = (): PublicConnector => ({
  id: "c-1",
  name: "github",
  url: "https://mcp.example.com",
  hasToken: true,
  tokenUndecryptable: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

function stubConnectorFetch() {
  const calls = { deletes: [] as string[] };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    if (url === "/api/connectors/github" && method === "DELETE") {
      calls.deletes.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: false, status: 500, json: async () => ({ error: `unrouted fetch: ${method} ${url}` }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

function renderAdmin() {
  const refresh = vi.fn(async () => {});
  render(
    <ConnectorsAdmin connectors={[connector()]} connectorsError={null} refresh={refresh} />,
  );
  return { refresh };
}

describe("connectorUpsertPayload", () => {
  const base = { name: "github", url: "https://mcp.example.com", token: "", clearToken: false };

  it("omits the token field when blank — preserve semantics", () => {
    expect(connectorUpsertPayload(base)).toEqual({ name: "github", url: "https://mcp.example.com" });
  });

  it("sends the token when set — replace semantics", () => {
    expect(connectorUpsertPayload({ ...base, token: " sk-new " })).toEqual({
      name: "github",
      url: "https://mcp.example.com",
      token: "sk-new",
    });
  });

  it("sends an empty string when clearing — clear semantics", () => {
    expect(connectorUpsertPayload({ ...base, token: "sk-new", clearToken: true })).toEqual({
      name: "github",
      url: "https://mcp.example.com",
      token: "",
    });
  });

  it("clearing wins over a typed token", () => {
    expect(connectorUpsertPayload({ ...base, token: "sk-new", clearToken: true })).toEqual({
      name: "github",
      url: "https://mcp.example.com",
      token: "",
    });
  });

  it("trims the name and url", () => {
    expect(connectorUpsertPayload({ ...base, name: " github ", url: " https://mcp.example.com " })).toEqual({
      name: "github",
      url: "https://mcp.example.com",
    });
  });
});

describe("ConnectorsAdmin — the connector delete confirm (#518)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("explains how to restore access after deleting a server and allows cancellation", () => {
    const { calls } = stubConnectorFetch();
    const { refresh } = renderAdmin();

    const trigger = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: 'Delete MCP server "github"' });
    expect(
      within(dialog).getByText(
        'Delete "github"? Agents and missions that use it may stop running. To restore access, add a replacement server and select it in each affected agent or mission.',
      ),
    ).toBeTruthy();
    // Focus lands on Cancel — the safe action on a destructive ask.
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );

    // Escape dismisses = cancel…
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // …the backdrop too…
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    expect(screen.queryByRole("dialog")).toBeNull();
    // …and the dialog's own Cancel.
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    expect(calls.deletes).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("confirming deletes: the DELETE fires exactly once by NAME and the shared list refreshes", async () => {
    const { calls } = stubConnectorFetch();
    const { refresh } = renderAdmin();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.deletes).toEqual(["/api/connectors/github"]));
    expect(calls.deletes).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    // The dialog closes on any outcome.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closing the confirm returns focus to the row's Delete trigger", () => {
    stubConnectorFetch();
    renderAdmin();

    const trigger = screen.getByRole("button", { name: "Delete" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).not.toBe(trigger);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(trigger);
  });
});

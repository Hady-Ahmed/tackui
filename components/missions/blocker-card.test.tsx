// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  PublicMission,
  PublicMissionBlocker,
} from "@/lib/missions/public";
import { MissionBlockerCard } from "./blocker-card";

function mission(overrides: Partial<PublicMission> = {}): PublicMission {
  return {
    id: "m1",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: "t1",
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: null,
    constraints: null,
    status: "blocked",
    pausedReason: null,
    maxCycles: 100,
    cyclesUsed: 3,
    consecutiveFailures: 0,
    stallCount: 0,
    nextWakeAt: new Date().toISOString(),
    wakeReason: "wake",
    quietHours: null,
    minWakeMinutes: 5,
    cycleTimeoutMinutes: 60,
    emailNotifications: false,
    needsAttention: true,
    currentActivity: "Needs you",
    currentActivityAt: null,
    lastActivityAt: null,
    lastReportAt: null,
    plan: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function blocker(
  overrides: Partial<PublicMissionBlocker> = {},
): PublicMissionBlocker {
  return {
    id: "b1",
    kind: "input",
    status: "open",
    title: "Mission needs you",
    detail: "The agent needs a shop name.",
    payload: {},
    createdAt: new Date().toISOString(),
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

function stubFetch(response: ReturnType<typeof jsonResponse>) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The public connection payload the card reads for provider metadata. */
function connectionProvider(body: Record<string, unknown> = {}) {
  return {
    provider: "etsy",
    label: "Etsy",
    appLabel: "Seller App",
    accountNoun: "shop",
    appFieldsSummary: "keystring and shared secret",
    authorizePath: "/api/connections/etsy/authorize",
    ui: {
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
      appRequiredHint: "Save your Seller App credentials first.",
      connectCopy: "Connect your Etsy shop to let agents create drafts for it.",
    },
    connection: { appConfigured: false },
    ...body,
  };
}

function renderCard(current: PublicMissionBlocker, onResolved = vi.fn()) {
  const result = render(
    <MissionBlockerCard
      missionId="m1"
      blocker={current}
      onResolved={onResolved}
    />,
  );
  return { onResolved, rerender: result.rerender };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MissionBlockerCard", () => {
  it("posts answers for an input blocker and reports the queued mission", async () => {
    const fetchMock = stubFetch(
      jsonResponse({ mission: mission({ status: "queued" }), blocker: null }),
    );
    const { onResolved } = renderCard(
      blocker({
        kind: "input",
        payload: {
          request: {
            questions: [
              { key: "shop_name", label: "Shop name", type: "text" },
              {
                key: "style",
                label: "Visual style",
                type: "select",
                options: ["minimal", "bold"],
              },
            ],
          },
        },
      }),
    );

    fireEvent.change(screen.getByLabelText("Shop name"), {
      target: { value: "Copper & Pine" },
    });
    expect(
      screen.getByRole("radiogroup", { name: "Visual style" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "minimal" }));
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));

    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/blockers/b1/resolve",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      resolution: { values: { shop_name: "Copper & Pine", style: "minimal" } },
    });
    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({ status: "queued" }),
      null,
    );
  });

  it("refuses to submit an input blocker with unanswered questions", async () => {
    const fetchMock = stubFetch(jsonResponse({}));
    renderCard(
      blocker({
        payload: {
          request: {
            questions: [
              { key: "shop_name", label: "Shop name", type: "text" },
              { key: "tone", label: "Tone", type: "text" },
            ],
          },
        },
      }),
    );

    fireEvent.change(screen.getByLabelText("Shop name"), {
      target: { value: "Copper & Pine" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Tone");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves a secret write-only through the dedicated route", async () => {
    const fetchMock = stubFetch(
      jsonResponse({ mission: mission({ status: "queued" }), blocker: null }),
    );
    const { onResolved } = renderCard(
      blocker({
        kind: "secret",
        title: "Add credentials for OpenAI",
        detail: "Image generation needs an OpenAI key.",
        payload: {
          provider: "openai",
          fields: [{ key: "api_key", label: "OpenAI API key" }],
        },
      }),
    );

    const input = screen.getByLabelText("OpenAI API key");
    expect(input).toHaveProperty("type", "password");
    fireEvent.change(input, { target: { value: "sk-live-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));

    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/blockers/b1/secret",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      provider: "openai",
      values: { api_key: "sk-live-123" },
    });
    // The value is never echoed back into the card.
    expect(screen.queryByDisplayValue("sk-live-123")).toBeNull();
  });

  it("submits only the credential fields the user retyped", async () => {
    const fetchMock = stubFetch(
      jsonResponse({ mission: mission({ status: "queued" }), blocker: null }),
    );
    renderCard(
      blocker({
        kind: "secret",
        payload: {
          provider: "x",
          fields: [
            { key: "consumer_key", label: "Consumer key" },
            { key: "secret_key", label: "Secret key" },
          ],
        },
      }),
    );

    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: "sk-new" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      provider: "x",
      values: { secret_key: "sk-new" },
    });
  });

  it("omits a touched-then-cleared field so the saved value is kept", async () => {
    const fetchMock = stubFetch(
      jsonResponse({ mission: mission({ status: "queued" }), blocker: null }),
    );
    renderCard(
      blocker({
        kind: "secret",
        payload: {
          provider: "x",
          fields: [
            { key: "consumer_key", label: "Consumer key" },
            { key: "secret_key", label: "Secret key" },
          ],
        },
      }),
    );

    fireEvent.change(screen.getByLabelText("Consumer key"), {
      target: { value: "ck-typo" },
    });
    fireEvent.change(screen.getByLabelText("Consumer key"), {
      target: { value: "" },
    });
    fireEvent.change(screen.getByLabelText("Secret key"), {
      target: { value: "sk-new" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      provider: "x",
      values: { secret_key: "sk-new" },
    });
  });

  it("refreshes the mission when the blocker is already gone", async () => {
    stubFetch(
      jsonResponse(
        { error: "That blocker is no longer open.", code: "MISSION_BLOCKER_NOT_FOUND" },
        404,
      ),
    );
    const onRefresh = vi.fn();
    render(
      <MissionBlockerCard
        missionId="m1"
        blocker={blocker({ kind: "tool", payload: {} })}
        onResolved={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("renders legacy model question aliases as a usable choice form", async () => {
    const fetchMock = stubFetch(
      jsonResponse({ mission: mission({ status: "queued" }), blocker: null }),
    );
    const { onResolved } = renderCard(
      blocker({
        kind: "input",
        payload: {
          request: {
            questions: [
              {
                id: "art_direction",
                question: "Which art direction should I use?",
                type: "single_choice",
                options: ["Warm sunset", "Cool ocean"],
              },
            ],
          },
        },
      }),
    );

    expect(
      screen.getByRole("radiogroup", {
        name: "Which art direction should I use?",
      }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("radio", { name: "Warm sunset" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send answers" }));

    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      resolution: { values: { art_direction: "Warm sunset" } },
    });
  });

  it("does not offer Check again when an input blocker's questions are unreadable", () => {
    const fetchMock = stubFetch(jsonResponse({}));
    const onRefresh = vi.fn();
    render(
      <MissionBlockerCard
        missionId="m1"
        blocker={blocker({
          kind: "input",
          payload: {
            request: { questions: [{ question: "Missing key" }] },
          },
        })}
        onResolved={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByText(/question couldn't be displayed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send answers" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload mission" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("shows the resolver's actor and re-checks a tool blocker", async () => {
    const fetchMock = stubFetch(
      jsonResponse({
        error: "The Etsy toolkit is installed but disabled on this platform.",
        code: "MISSION_BLOCKER_UNRESOLVED",
      }, 409),
    );
    const { onResolved } = renderCard(
      blocker({
        kind: "tool",
        title: "Tool connection needed",
        detail: "The agent has no Etsy toolkit attached.",
        payload: {
          request: { service: "etsy", capability: "create a draft" },
          toolGap: {
            attached: false,
            resolution: "enable_toolkit",
            actor: { kind: "platform_admin", name: null },
            reason: "The Etsy toolkit is installed but disabled on this platform.",
            candidates: [{ label: "Etsy (toolkit)", action: "enable_toolkit" }],
            catalogAvailable: true,
          },
        },
      }),
    );

    expect(
      screen.getByText(/The platform admin can fix this/, { exact: false }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("installed but disabled");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/blockers/b1/resolve",
      expect.objectContaining({ method: "POST" }),
    );
    expect(onResolved).not.toHaveBeenCalled();
  });

  it("does not offer an attach action when the toolkit is already attached", () => {
    stubFetch(jsonResponse({}));
    renderCard(
      blocker({
        kind: "tool",
        title: "Tool connection needed",
        detail: "The agent could not use the toolkit.",
        payload: {
          request: { service: "etsy", capability: "create a draft" },
          toolGap: {
            attached: true,
            resolution: "add_to_agent",
            actor: { kind: "author", name: null },
            reason:
              "Etsy draft is already attached to the agent — retry the mission and it can use it.",
            candidates: [],
            catalogAvailable: true,
          },
        },
      }),
    );

    expect(screen.getAllByText(/already attached/).length).toBeGreaterThan(0);
    expect(screen.getByText("Tool error")).toBeTruthy();
    expect(screen.queryByText(/Resolution:/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Open agents" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Retry mission" }),
    ).toBeTruthy();
  });

  it("records an approval decision with the optional note", async () => {
    const fetchMock = stubFetch(
      jsonResponse({ mission: mission({ status: "queued" }), blocker: null }),
    );
    const { onResolved } = renderCard(
      blocker({
        kind: "approval",
        title: "Approve update_listing",
        detail: "The agent wants to edit a listing.",
        payload: {
          action: "update_listing",
          risk: "Editing a live listing changes what buyers see.",
          args: { listing_id: 123, price: 19.5 },
          toolCallId: "call-1",
        },
      }),
    );

    expect(screen.getAllByText(/update_listing/).length).toBeGreaterThan(0);
    expect(screen.getByText(/what buyers see/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Note for the agent"), {
      target: { value: "Keep the original price." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/missions/m1/approvals/b1",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      accepted: false,
      note: "Keep the original price.",
    });
    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({ status: "queued" }),
      null,
    );
  });

  it("keeps the approval card open when the budget is exhausted", async () => {
    stubFetch(
      jsonResponse(
        {
          error: "The mission's cycle budget is exhausted. Top it up, then approve.",
          code: "MISSION_BUDGET_EXHAUSTED",
        },
        409,
      ),
    );
    const { onResolved } = renderCard(
      blocker({
        kind: "approval",
        title: "Approve publish_listing",
        detail: "Publish the draft.",
        payload: { action: "publish_listing", toolCallId: "call-2" },
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Approve and continue" }),
    );

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/budget is exhausted/),
    );
    expect(onResolved).not.toHaveBeenCalled();
  });

  it("trusts the server's app status over a stale blocker payload", async () => {
    // The card's payload froze `hasAppCredentials: false`; the user then
    // connected from /app/connections. Offering the app form here would
    // silently replace the live app and drop its grant.
    stubFetch(
      jsonResponse(connectionProvider({ connection: { appConfigured: true } })),
    );
    renderCard(
      blocker({
        kind: "connection",
        title: "Connect Etsy",
        detail: "Authorize the shop.",
        payload: {
          provider: "etsy",
          stage: "app_credentials",
          scopes: ["listings_r"],
          hasAppCredentials: false,
        },
      }),
    );

    expect(
      await screen.findByRole("button", { name: "Connect account" }),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Keystring")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save app credentials" })).toBeNull();
  });

  it("keeps the connect action when provider metadata is unavailable", async () => {
    // The blocker payload already says the app is saved; a failed metadata
    // fetch must not fall back to the "save your app credentials" copy and
    // hide the one action the mission needs.
    stubFetch(jsonResponse({ error: "unavailable" }, 503));
    renderCard(
      blocker({
        kind: "connection",
        title: "Connect Etsy",
        detail: "Authorize the shop.",
        payload: {
          provider: "etsy",
          stage: "oauth",
          scopes: ["listings_r"],
          hasAppCredentials: true,
          authUrl: "/api/connections/etsy/authorize",
        },
      }),
    );

    expect(
      await screen.findByRole("button", { name: "Connect account" }),
    ).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: "Retry setup details" }),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Keystring")).toBeNull();
  });

  it("does not spin forever when the app status is unknown", async () => {
    // A payload without `hasAppCredentials` and an unreachable status route
    // must settle on a usable next step, not "Checking…" forever.
    stubFetch(jsonResponse({ error: "unavailable" }, 503));
    renderCard(
      blocker({
        kind: "connection",
        title: "Connect Etsy",
        detail: "Authorize the shop.",
        payload: {
          provider: "etsy",
          stage: "app_credentials",
          scopes: ["listings_r"],
        },
      }),
    );

    expect(await screen.findByText(/Open the/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Retry setup details" }),
    ).toBeTruthy();
    expect(screen.queryByText("Checking the saved connection…")).toBeNull();
  });

  it("renders the Etsy app-credential step and the OAuth connect step", async () => {
    stubFetch(jsonResponse(connectionProvider()));
    const { rerender } = renderCard(
      blocker({
        kind: "connection",
        title: "Connect Etsy",
        detail: "Authorize the shop.",
        payload: {
          provider: "etsy",
          stage: "app_credentials",
          scopes: ["listings_r", "listings_w"],
          hasAppCredentials: false,
          authUrl: "/api/connections/etsy/authorize",
        },
      }),
    );

    expect(screen.getByText(/Etsy — App credentials needed/)).toBeTruthy();
    expect(screen.getByText(/listings_r, listings_w/)).toBeTruthy();
    expect(await screen.findByLabelText("Keystring")).toBeTruthy();
    expect(screen.getByLabelText("Shared secret")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Manage connections" }).getAttribute("href"),
    ).toBe("/app/connections");
    expect(screen.queryByRole("button", { name: "Connect account" })).toBeNull();

    rerender(
      <MissionBlockerCard
        missionId="m1"
        blocker={blocker({
          kind: "connection",
          title: "Connect Etsy",
          detail: "Authorize the shop.",
          payload: {
            provider: "etsy",
            stage: "oauth",
            scopes: ["listings_r", "listings_w"],
            hasAppCredentials: true,
            authUrl: "/api/connections/etsy/authorize",
          },
        })}
        onResolved={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Connect account" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    expect(screen.queryByLabelText("Keystring")).toBeNull();
  });
});

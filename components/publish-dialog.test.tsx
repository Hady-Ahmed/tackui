// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import { PublishDialog } from "./publish-dialog";

/**
 * Component-level wiring of the publish dialog (#414): the KB section's
 * three renderings (author==owner inline toggle with optimistic flip +
 * revert, author≠owner read-only owner line, no-KB no-section), the
 * publish form's prefill and POST, the 409 already-published landing on
 * the published pane, and the unpublish confirm's copy + DELETE flow.
 *
 * The session/org hooks are mocked at the module boundary (the dialog is
 * a client component; the page owns the real hooks); fetch is stubbed
 * per route. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup). Follows the repo's component-test template
 * (components/builder/builder-form.test.tsx).
 */

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { id: "user-1", name: "Ada Lovelace", email: "ada@test.dev" } },
      isPending: false,
    }),
  },
}));

vi.mock("@/lib/billing/use-orgs", () => ({
  useOrgs: () => ({
    orgs: [
      {
        id: "org-1",
        name: "Tack UI",
        slug: "tack-ui",
        role: "owner",
        plan: "pro",
        seats: null,
        memberCount: 3,
      },
    ],
    activeOrgId: "org-1",
    canCreateOrg: false,
    seats: null,
    memberCount: 3,
    refresh: () => {},
  }),
}));

const AGENT: PublicAgent = {
  id: "agent-1",
  name: "Weather Bot",
  description: "Forecasts by city",
  orgId: "org-1",
  authMode: "none",
  hasJwtSecret: false,
  jwtSecretStatus: "none",
  origin: "builder",
  authorUserId: "user-1",
};

const LISTING: PublicBuilderListing = {
  id: "tpl-1",
  slug: "weather-bot",
  name: "Weather Bot",
  tagline: "Live forecasts",
  description: "Forecasts by city",
  origin: "builder",
  isActive: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const KB_MINE = {
  id: "kb-1",
  orgId: "org-1",
  name: "Handbook",
  storageKey: "kb-kb1",
  createdBy: "user-1",
  shareableOnPublish: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const KB_OTHERS = { ...KB_MINE, id: "kb-2", createdBy: "user-2", name: "Wiki" };

type Route = { status: number; body: unknown };

type StubOptions = {
  /** GET publish-state answer: `{listing}` (null = never published). */
  publishState?: Route;
  /** GET attachment answer: `{kb, canCurate, kbOwnerName}`. */
  attachment?: Route;
  /** POST publish result. */
  publishResult?: Route;
  /** PATCH (edit-listing save, #431) result. */
  editResult?: Route;
  /** PATCH /api/kb/[id] result (the shareable toggle). */
  patchResult?: Route;
  /** DELETE (unpublish) result. */
  unpublishResult?: Route;
};

function stubFetch(options: StubOptions) {
  const calls = {
    patchBodies: [] as Array<{ id: string; body: unknown }>,
    publishPosts: [] as unknown[],
    publishPatches: [] as unknown[],
    unpublishDeletes: 0,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const json = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url === `/api/agents/builder/${AGENT.id}/publish` && method === "GET") {
      return json(options.publishState?.body ?? { listing: null }, options.publishState?.status ?? 200);
    }
    if (url === `/api/agents/${AGENT.id}/knowledge/attachment` && method === "GET") {
      return json(
        options.attachment?.body ?? { kb: null, canCurate: false, kbOwnerName: null },
        options.attachment?.status ?? 200,
      );
    }
    if (url === `/api/agents/builder/${AGENT.id}/publish` && method === "POST") {
      calls.publishPosts.push(init?.body ? JSON.parse(String(init.body)) : null);
      const r = options.publishResult;
      if (!r) return json({ error: "unexpected publish POST in this test" }, 500);
      return json(r.body, r.status);
    }
    if (url === `/api/agents/builder/${AGENT.id}/publish` && method === "PATCH") {
      calls.publishPatches.push(init?.body ? JSON.parse(String(init.body)) : null);
      const r = options.editResult;
      if (!r) return json({ error: "unexpected listing PATCH in this test" }, 500);
      return json(r.body, r.status);
    }
    const kbRoute = url.match(/^\/api\/kb\/([^/]+)$/);
    if (kbRoute && method === "PATCH") {
      calls.patchBodies.push({ id: kbRoute[1]!, body: init?.body ? JSON.parse(String(init.body)) : null });
      const r = options.patchResult;
      if (!r) return json({ error: "unexpected kb PATCH in this test" }, 500);
      return json(r.body, r.status);
    }
    if (url === `/api/agents/builder/${AGENT.id}/publish` && method === "DELETE") {
      calls.unpublishDeletes += 1;
      const r = options.unpublishResult;
      if (!r) return json({ error: "unexpected unpublish DELETE in this test" }, 500);
      return json(r.body, r.status);
    }
    return json({ error: `unrouted fetch: ${method} ${url}` }, 500);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

type DialogProps = Parameters<typeof PublishDialog>[0];

function renderDialog(overrides: Partial<DialogProps> = {}) {
  const onStateChange = vi.fn();
  const onClose = vi.fn();
  const onUnauthorized = vi.fn();
  const renderResult = render(
    <PublishDialog
      agent={AGENT}
      initialView="publish"
      currentUserId="user-1"
      onClose={onClose}
      onStateChange={onStateChange}
      onUnauthorized={onUnauthorized}
      {...overrides}
    />,
  );
  return { renderResult, onStateChange, onClose, onUnauthorized };
}

describe("PublishDialog — the KB section (#414)", () => {
  beforeEach(() => {
    stubFetch({});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("author==owner: turning it ON asks inline, then flips optimistically and reverts on failure (#627)", async () => {
    const { fetchMock, calls } = stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: {
        status: 200,
        body: { kb: KB_MINE, canCurate: true, kbOwnerName: "Ada Lovelace" },
      },
      patchResult: { status: 500, body: { error: "Rate limit exceeded. Try again in 5 seconds." } },
    });
    renderDialog();

    // The toggle renders (the KB section exists) and starts OFF.
    const toggle = await screen.findByRole("switch", { name: /shareable on publish/i });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    // The one-line explanation of what installers get is there too.
    expect(screen.getByText(/installers get a copy of these documents/i)).toBeTruthy();

    // The ask is inline (the dialog is already the page's modal): the
    // switch stays OFF and no PATCH fires until Share on publish.
    fireEvent.click(toggle);
    expect(
      screen.getByText(/Make "Handbook" shareable on publish\?/),
    ).toBeTruthy();
    expect(
      screen.getByText(/future installers .* will get a copy/i),
    ).toBeTruthy();
    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect(calls.patchBodies).toHaveLength(0);

    // Confirming: the checkbox flips BEFORE the PATCH resolves...
    fireEvent.click(
      within(
        screen.getByRole("group", { name: "Confirm shareable on publish" }),
      ).getByRole("button", { name: "Share on publish" }),
    );
    expect((toggle as HTMLInputElement).checked).toBe(true);

    // ...the PATCH carries the new value...
    await waitFor(() => expect(calls.patchBodies).toHaveLength(1));
    expect(calls.patchBodies[0]).toEqual({ id: "kb-1", body: { shareableOnPublish: true } });

    // ...and the failure reverts it, surfacing the retryable error.
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
    await screen.findByText(/rate limit exceeded/i);
    expect(fetchMock).toHaveBeenCalledTimes(3); // publish state + attachment + PATCH
  });

  it("the inline ask can be cancelled — nothing flips, no PATCH fires (#627)", async () => {
    const { calls } = stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: {
        status: 200,
        body: { kb: KB_MINE, canCurate: true, kbOwnerName: "Ada Lovelace" },
      },
    });
    renderDialog();

    const toggle = await screen.findByRole("switch", { name: /shareable on publish/i });
    fireEvent.click(toggle);
    fireEvent.click(
      within(
        screen.getByRole("group", { name: "Confirm shareable on publish" }),
      ).getByRole("button", { name: "Cancel" }),
    );

    expect(screen.queryByText(/future installers .* will get a copy/i)).toBeNull();
    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect(calls.patchBodies).toHaveLength(0);
  });

  it("turning it OFF is one click — the safe direction never asks (#627)", async () => {
    const { calls } = stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: {
        status: 200,
        body: {
          kb: { ...KB_MINE, shareableOnPublish: true },
          canCurate: true,
          kbOwnerName: "Ada Lovelace",
        },
      },
      patchResult: { status: 200, body: { ...KB_MINE, shareableOnPublish: false } },
    });
    renderDialog();

    const toggle = await screen.findByRole("switch", { name: /shareable on publish/i });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);

    expect(screen.queryByText(/future installers .* will get a copy/i)).toBeNull();
    await waitFor(() => expect(calls.patchBodies).toHaveLength(1));
    expect(calls.patchBodies[0]).toEqual({ id: "kb-1", body: { shareableOnPublish: false } });
  });

  it("author≠owner: a read-only line naming the owner — no toggle, no client-side derivation", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: {
        status: 200,
        body: { kb: KB_OTHERS, canCurate: false, kbOwnerName: "Grace Hopper" },
      },
    });
    renderDialog();

    // The read-only owner line names the owner (server-derived name).
    await screen.findByText(/owned by grace hopper/i);
    // No switch control anywhere — the toggle is the owner's control.
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("no KB attached: no KB section at all", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Publish to the catalog");
    expect(screen.queryByText(/shareable on publish/i)).toBeNull();
    expect(screen.queryByText(/knowledge base/i)).toBeNull();
  });

  it("legacy no-owner KB: the read-only line falls back to the honest collective", async () => {
    const { ...legacy } = KB_MINE;
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: {
        status: 200,
        body: { kb: { ...legacy, createdBy: undefined }, canCurate: false, kbOwnerName: null },
      },
    });
    renderDialog();
    await screen.findByText(/owned by org admins/i);
    expect(screen.queryByRole("switch")).toBeNull();
  });
});

describe("PublishDialog — the publish flow", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("prefills from the agent, shows the attribution preview, and POSTs the card", async () => {
    const { calls } = stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
      publishResult: { status: 201, body: LISTING },
    });
    const { onStateChange, onClose, renderResult } = renderDialog();

    await screen.findByText("Publish to the catalog");
    // Prefill: the agent's own copy (never published — no listing).
    expect((screen.getByLabelText(/name/i) as HTMLInputElement).value).toBe("Weather Bot");
    expect(
      (screen.getByLabelText(/description/i) as HTMLTextAreaElement).value,
    ).toBe("Forecasts by city");
    // The attribution preview: the session user + active org.
    expect(screen.getByText("by Ada Lovelace · Tack UI")).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/tagline/i), {
      target: { value: "Live forecasts" },
    });
    // fireEvent.submit — the deterministic form-submission trigger (a
    // submit-button click's implicit submission is flaky under jsdom).
    fireEvent.submit(
      renderResult.container.querySelector("form") as HTMLFormElement,
    );

    await waitFor(() => expect(calls.publishPosts).toHaveLength(1));
    expect(calls.publishPosts[0]).toMatchObject({
      name: "Weather Bot",
      tagline: "Live forecasts",
      description: "Forecasts by city",
    });
    await waitFor(() => expect(onStateChange).toHaveBeenCalledWith(LISTING));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("409 already published: lands on the published pane with the error and the View listing link", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
      publishResult: {
        status: 409,
        body: {
          error: 'This agent is already published at /catalog#weather-bot ("Weather Bot").',
          listing: LISTING,
        },
      },
    });
    const { onStateChange, onClose, renderResult } = renderDialog();

    await screen.findByText("Publish to the catalog");
    fireEvent.submit(
      renderResult.container.querySelector("form") as HTMLFormElement,
    );

    // The published pane (with the View listing link), the error text,
    // and NO spurious onStateChange (the 409 changed nothing).
    await screen.findByRole("heading", { name: "Published" });
    await screen.findByText(/already published/i);
    const view = screen.getByText("View listing").closest("a");
    expect(view?.getAttribute("href")).toBe("/catalog#weather-bot");
    expect(onStateChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The published pane offers the Unpublish control.
    expect(screen.getByRole("button", { name: /unpublish/i })).toBeTruthy();
  });

  it("429 rate-limited publish POST: the rate-limit copy surfaces retryably in the form", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
      publishResult: {
        status: 429,
        body: { error: "Rate limit exceeded. Try again in 5 seconds." },
      },
    });
    const { onStateChange, onClose, renderResult } = renderDialog();

    await screen.findByText("Publish to the catalog");
    fireEvent.submit(
      renderResult.container.querySelector("form") as HTMLFormElement,
    );

    // The rate-limit body renders in the dialog — a retryable surface,
    // not a dead-end: the form stays open for another attempt with the
    // submit control re-enabled, and nothing changed state.
    await screen.findByText(/rate limit exceeded/i);
    expect(onStateChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
  });

  it("published state opens at the published pane; Unpublish confirm copy is truthful; DELETE lands on the republish form", async () => {
    const UNPUBLISHED = { ...LISTING, isActive: false };
    const { calls } = stubFetch({
      publishState: { status: 200, body: { listing: LISTING } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
      unpublishResult: { status: 200, body: { ok: true, listing: UNPUBLISHED } },
    });
    const { onStateChange } = renderDialog();

    // Opens at the published pane (initialView "publish" + active listing).
    await screen.findByText("Published");
    expect(screen.getByText(/\/catalog#weather-bot/)).toBeTruthy();

    // Unpublish → the confirm pane, with the truthful copy (installed
    // copies keep their copy; nothing is deleted; their agents pause
    // until republish; republishing turns it back on).
    fireEvent.click(screen.getByRole("button", { name: /unpublish/i }));
    await screen.findByRole("heading", { name: /unpublish.+weather bot/i });
    expect(screen.getByText(/workspaces that installed your agent keep their copy/i)).toBeTruthy();
    expect(screen.getByText(/nothing is deleted/i)).toBeTruthy();
    // The decision-relevant fact the old copy omitted: the pause (runs
    // 402 until republish — never a promise they keep working).
    expect(screen.getByText(/their agents pause until you republish/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^unpublish$/i }));
    await waitFor(() => expect(calls.unpublishDeletes).toBe(1));
    // The row updates from the response; the dialog moves to the
    // re-publish form (prefilled from the stored card copy).
    await waitFor(() => expect(onStateChange).toHaveBeenCalledWith(UNPUBLISHED));
    await screen.findByText("Publish to the catalog");
    expect((screen.getByLabelText(/name/i) as HTMLInputElement).value).toBe("Weather Bot");
  });
});

describe("PublishDialog — edit listing copy while published (#431)", () => {
  // The stored listing copy differs from the agent's own description —
  // the edit form must prefill from the LISTING, never the agent row.
  const STORED = { ...LISTING, description: "Stored listing copy" };

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("the published pane offers Edit listing; it opens the form pre-filled with the stored copy", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: STORED } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Published");
    fireEvent.click(screen.getByRole("button", { name: /edit listing/i }));

    // The edit framing (not "Publish to the catalog"), pre-filled with
    // the STORED card copy — including the description the agent row
    // doesn't carry.
    await screen.findByRole("heading", { name: "Edit listing" });
    expect((screen.getByLabelText(/name/i) as HTMLInputElement).value).toBe("Weather Bot");
    expect((screen.getByLabelText(/tagline/i) as HTMLInputElement).value).toBe("Live forecasts");
    expect(
      (screen.getByLabelText(/description/i) as HTMLTextAreaElement).value,
    ).toBe("Stored listing copy");
    expect(screen.getByRole("button", { name: /^save$/i })).toBeTruthy();
    expect(screen.queryByText("Publish to the catalog")).toBeNull();
    // The attribution preview is publish-flow framing — not on the edit.
    expect(screen.queryByText(/by Ada Lovelace/)).toBeNull();
  });

  it("saving PATCHes the card copy and closes the dialog on 200", async () => {
    const UPDATED = { ...STORED, tagline: "Updated tagline" };
    const { calls } = stubFetch({
      publishState: { status: 200, body: { listing: STORED } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
      editResult: { status: 200, body: UPDATED },
    });
    const { onStateChange, onClose, renderResult } = renderDialog();

    await screen.findByText("Published");
    fireEvent.click(screen.getByRole("button", { name: /edit listing/i }));
    await screen.findByRole("heading", { name: "Edit listing" });
    fireEvent.change(screen.getByLabelText(/tagline/i), {
      target: { value: "Updated tagline" },
    });
    fireEvent.submit(
      renderResult.container.querySelector("form") as HTMLFormElement,
    );

    await waitFor(() => expect(calls.publishPatches).toHaveLength(1));
    expect(calls.publishPatches[0]).toMatchObject({
      name: "Weather Bot",
      tagline: "Updated tagline",
      description: "Stored listing copy",
    });
    await waitFor(() => expect(onStateChange).toHaveBeenCalledWith(UPDATED));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("a PATCH error surfaces in-pane, the form stays open for another attempt", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: STORED } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
      editResult: { status: 400, body: { error: "Tagline is required" } },
    });
    const { onStateChange, onClose, renderResult } = renderDialog();

    await screen.findByText("Published");
    fireEvent.click(screen.getByRole("button", { name: /edit listing/i }));
    await screen.findByRole("heading", { name: "Edit listing" });
    fireEvent.submit(
      renderResult.container.querySelector("form") as HTMLFormElement,
    );

    await screen.findByText(/tagline is required/i);
    expect(onStateChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: /^save$/i }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
  });

  it("cancel returns to the published pane without saving", async () => {
    const { calls } = stubFetch({
      publishState: { status: 200, body: { listing: STORED } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    const { onStateChange, onClose } = renderDialog();

    await screen.findByText("Published");
    fireEvent.click(screen.getByRole("button", { name: /edit listing/i }));
    await screen.findByRole("heading", { name: "Edit listing" });
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));

    await screen.findByText("Published");
    expect(calls.publishPatches).toHaveLength(0);
    expect(onStateChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("PublishDialog — the sealed-copy relabel (#433)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("the publish form's explainer promises a copy — never an editable one", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Publish to the catalog");
    // The relabeled explainer (#433): the installer owns the runtime —
    // own keys, isolated workspace — the recipe stays the author's, and
    // the withdrawal semantics say unpublishing pauses installed copies.
    expect(screen.getByText(/install their own copy of this agent/i)).toBeTruthy();
    expect(screen.getByText(/isolated from yours/i)).toBeTruthy();
    expect(screen.getByText(/installed copies are sealed, their configuration locked/i)).toBeTruthy();
    expect(screen.getByText(/unpublishing the listing pauses them until you republish/i)).toBeTruthy();
    // The over-promise must not survive anywhere in the dialog.
    expect(screen.queryByText(/editable copy/i)).toBeNull();
  });

  it("the published pane's install line is sealed-shape and composes with the Edit listing control", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: LISTING } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Published");
    expect(screen.getByText(/workspaces that install it get their own copy/i)).toBeTruthy();
    expect(screen.getByText(/it runs with their own api keys/i)).toBeTruthy();
    expect(screen.getByText(/the recipe stays yours: installers can't edit it/i)).toBeTruthy();
    // The over-promise must not survive...
    expect(screen.queryByText(/editable copy/i)).toBeNull();
    // ...and the relabel composes with #431's affordance on the pane.
    expect(screen.getByRole("button", { name: /edit listing/i })).toBeTruthy();
  });
});

describe("PublishDialog — dialog focus management (#503)", () => {
  const mountedBackgrounds: HTMLButtonElement[] = [];
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    // cleanup() unmounts React trees but not manually-appended nodes —
    // without this a background button leaks into the next test's DOM.
    for (const el of mountedBackgrounds.splice(0)) el.remove();
  });

  /** A focusable element OUTSIDE the dialog — the background page Tab
   *  must never reach while the dialog claims aria-modal. */
  function mountBackground(): HTMLButtonElement {
    const background = document.createElement("button");
    background.type = "button";
    background.textContent = "background row action";
    document.body.appendChild(background);
    mountedBackgrounds.push(background);
    return background;
  }

  it("the publish form opens with focus on its first field (the Name input)", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Publish to the catalog");
    // The form pane lands in an async commit (the publishState fetch):
    // the dialog is in the DOM before the hook's placement effect lands
    // (parallel load can let the poll win that race), so wait for the
    // placement explicitly instead of assuming findByText implies it —
    // the old "await it, then placement has happened" assumption is the
    // #543-class race CI hit (#555).
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText(/name/i)),
    );
  });

  it("the edit-listing form (opened from the published pane) opens on the Name input too", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: LISTING } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Published");
    fireEvent.click(screen.getByRole("button", { name: /edit listing/i }));
    await screen.findByRole("heading", { name: "Edit listing" });
    expect(document.activeElement).toBe(screen.getByLabelText(/name/i));
  });

  it("the unpublish confirm opens with focus on its Cancel — the safe action", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: LISTING } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Published");
    fireEvent.click(screen.getByRole("button", { name: /unpublish/i }));
    await screen.findByRole("heading", { name: /unpublish.+weather bot/i });
    // The confirm pane's Cancel is the only button so named now.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
  });

  it("Tab cycles within the dialog and never reaches a background control", async () => {
    const background = mountBackground();
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    renderDialog();

    await screen.findByText("Publish to the catalog");
    // The form's focusables run Name → … → Cancel → Publish; forward Tab
    // from the last wraps to the first, Shift+Tab from the first wraps to
    // the last — the background page stays unreachable.
    const publish = screen.getByRole("button", { name: /publish/i });
    fireEvent.keyDown(publish, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByLabelText(/name/i));
    fireEvent.keyDown(screen.getByLabelText(/name/i), {
      key: "Tab",
      shiftKey: true,
    });
    expect(document.activeElement).toBe(publish);
    expect(document.activeElement).not.toBe(background);
  });

  it("closing returns focus to the control that opened the dialog", async () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    document.body.appendChild(trigger);
    trigger.focus();
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    const { renderResult } = renderDialog();

    await screen.findByText("Publish to the catalog");
    renderResult.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("backdrop dismissal stays intact: the overlay closes, a click on the panel never does", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    const { onClose, renderResult } = renderDialog();

    await screen.findByText("Publish to the catalog");
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape dismisses the dialog (#527) — the same close the backdrop performs", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: null } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    const { onClose } = renderDialog();

    await screen.findByText("Publish to the catalog");
    fireEvent.keyDown(window, { key: "Escape" });
    // #527 flipped this suite's deliberate no-op pin: Escape now
    // dismisses the dialog exactly like the backdrop click — the same
    // onClose, pane-blind (the overlay's onClick has no pane condition).
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape dismisses from the unpublish confirm pane too — the pane's Cancel goes back, Escape closes", async () => {
    stubFetch({
      publishState: { status: 200, body: { listing: LISTING } },
      attachment: { status: 200, body: { kb: null, canCurate: false, kbOwnerName: null } },
    });
    const { onClose } = renderDialog();

    await screen.findByText("Published");
    fireEvent.click(screen.getByRole("button", { name: /unpublish/i }));
    await screen.findByRole("heading", { name: /unpublish.+weather bot/i });
    fireEvent.keyDown(window, { key: "Escape" });
    // The confirm pane's own Cancel only returns to the published pane,
    // but the backdrop closes the whole dialog from here — and Escape
    // (#527) mirrors the backdrop, not the pane's Cancel.
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape while the publish POST is in flight is inert — the dismissals lock with the buttons", async () => {
    // The publish POST never resolves, so `submitting` (half of the
    // composed busy flag the overlay's onClick and the Escape listener
    // both gate on) stays true for the whole assertion.
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";
      if (url === `/api/agents/builder/${AGENT.id}/publish` && method === "POST") {
        return new Promise<never>(() => {});
      }
      if (url === `/api/agents/builder/${AGENT.id}/publish` && method === "GET") {
        return { ok: true, status: 200, json: async () => ({ listing: null }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ kb: null, canCurate: false, kbOwnerName: null }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    const { onClose, renderResult } = renderDialog();

    await screen.findByText("Publish to the catalog");
    fireEvent.submit(
      renderResult.container.querySelector("form") as HTMLFormElement,
    );
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: /publishing/i }) as HTMLButtonElement)
          .disabled,
      ).toBe(true),
    );
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    fireEvent.keyDown(window, { key: "Escape" });
    // Mirrors the overlay's busy suppression: neither dismissal lands
    // while the round-trip is in flight.
    expect(onClose).not.toHaveBeenCalled();
  });
});

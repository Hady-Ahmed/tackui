// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { UpgradeDialog } from "./upgrade-dialog";

/**
 * Component-level a11y wiring of the upgrade dialog (#539): the
 * role="dialog" + aria-modal render, the accessible name, and the shared
 * useDialogFocus contract (opens on Cancel — the safe action, since
 * every other focusable is a committed checkout that navigates away to
 * Stripe — Tab trapped, focus restored on close). The dismissal
 * contract (#563): backdrop, Escape and Cancel close; Escape and the
 * backdrop lock while a checkout round-trip is in flight.
 *
 * The billing/orgs hooks are mocked at the module boundary (the dialog
 * is a client component; the page owns the real hooks). Price lookups
 * and Checkout use stubbed fetch. RTL cleanup runs in afterEach (vitest's `globals: false`
 * disables auto-cleanup). Follows the repo's component-test template
 * (components/publish-dialog.test.tsx).
 */

const billingState = vi.hoisted(() => ({ plan: "free", error: false, refresh: vi.fn() }));
vi.mock("@/lib/billing/use-billing", () => ({
  refreshBilling: billingState.refresh,
  useBilling: () => ({
    billing: {
      plan: billingState.plan,
      status: "active",
      seats: null,
      currentPeriodEnd: null,
      limits: {
        maxAgents: 3,
        concurrentRuns: 1,
        runsPerMinute: 5,
        maxMembers: 1,
        canCreateOrg: false,
        label: "Free",
      },
    },
    loading: false,
    error: billingState.error,
  }),
}));

vi.mock("@/lib/billing/use-orgs", () => ({
  useOrgs: () => ({
    orgs: [
      {
        id: "org-1",
        name: "Tack UI",
        slug: "tack-ui",
        role: "owner",
        plan: "free",
        seats: null,
        memberCount: 1,
      },
    ],
    activeOrgId: "org-1",
    canCreateOrg: false,
    seats: null,
    memberCount: 1,
    refresh: () => {},
  }),
}));

type DialogProps = Parameters<typeof UpgradeDialog>[0];

beforeEach(() => {
  billingState.plan = "free";
  billingState.error = false;
  billingState.refresh.mockClear();
  vi.stubGlobal("fetch", vi.fn(() => new Promise<never>(() => {})));
});

afterEach(() => vi.unstubAllGlobals());

function renderDialog(overrides: Partial<DialogProps> = {}) {
  const onClose = vi.fn();
  const renderResult = render(
    <UpgradeDialog open onClose={onClose} {...overrides} />,
  );
  return { renderResult, onClose };
}

describe("UpgradeDialog — Checkout price display", () => {
  afterEach(cleanup);

  it("displays the offer prices returned by the server", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ pro: "$10/mo", team: "$12/seat/mo" })));
    renderDialog();

    expect(await screen.findByText("$10/mo")).toBeTruthy();
    expect(screen.getByText("$12/seat/mo")).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/api/billing/prices", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("does not display the new-purchase rate for a current subscriber's plan", async () => {
    billingState.plan = "pro";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ pro: "$10/mo", team: "$12/seat/mo" })));
    renderDialog();

    expect(await screen.findByText("$12/seat/mo")).toBeTruthy();
    expect(screen.queryByText("$10/mo")).toBeNull();
    expect(screen.getByText("Current")).toBeTruthy();
  });

  it("asks the user to retry when the workspace subscription could not be checked", () => {
    billingState.error = true;
    renderDialog();

    expect(screen.getByRole("alert").textContent).toContain("Couldn’t check your workspace’s subscription.");
    expect((screen.getByRole("button", { name: "Upgrade to Pro" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(billingState.refresh).toHaveBeenCalledOnce();
  });

  it("keeps Checkout available when Stripe prices cannot be displayed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    renderDialog();

    expect(await screen.findAllByText("See price at checkout")).toHaveLength(2);
    expect((screen.getByRole("button", { name: "Upgrade to Pro" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("UpgradeDialog — the dialog role and its name (#539)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders role=dialog + aria-modal, named for the heading it carries", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "Upgrade plan" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });
});

describe("UpgradeDialog — focus management (#539)", () => {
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
    background.textContent = "background menu item";
    document.body.appendChild(background);
    mountedBackgrounds.push(background);
    return background;
  }

  it("opens with focus on Cancel — the safe action, not a checkout CTA", () => {
    renderDialog();
    // The pane's other buttons are committed actions (a checkout
    // navigates away to Stripe); Enter-on-open must not be able to fire
    // one — the confirm convention's Cancel-first posture.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
    // The Pro CTA exists and is armed — focus chose Cancel over a live
    // action, it didn't land there for lack of one.
    expect(
      (screen.getByRole("button", { name: /upgrade to pro/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("Tab cycles within the dialog and never reaches a background control", () => {
    const background = mountBackground();
    renderDialog();

    // The free-plan cycle: Upgrade to Pro → Upgrade to Team → seats
    // input → Cancel. Forward Tab from the first wraps to the last,
    // Shift+Tab from the last wraps to the first — the background page
    // stays unreachable.
    const pro = screen.getByRole("button", { name: /upgrade to pro/i });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    fireEvent.keyDown(pro, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(pro);
    expect(document.activeElement).not.toBe(background);
  });

  it("closing returns focus to the control that opened the dialog", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    document.body.appendChild(trigger);
    trigger.focus();
    const { renderResult } = renderDialog();

    renderResult.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("Escape dismisses the dialog (#563) — the same close the backdrop performs", () => {
    const { onClose } = renderDialog();
    fireEvent.keyDown(window, { key: "Escape" });
    // #563 flipped this suite's deliberate no-op pin: Escape now
    // dismisses the dialog exactly like the backdrop click (same
    // onClose).
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape and the backdrop are inert while a checkout is in flight — Cancel still closes", async () => {
    // The checkout POST never resolves, so `submitting` — the flag the
    // overlay's onClick and the Escape listener both gate on — stays
    // true for the whole assertion.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<never>(() => {})));
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /upgrade to pro/i }));
    await waitFor(() => {
      const redirecting = screen.getByRole("button", {
        name: "Redirecting…",
      }) as HTMLButtonElement;
      expect(redirecting.disabled).toBe(true);
    });

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    // Mirrors the overlay's busy suppression: neither dismissal lands
    // while the round-trip is in flight.
    expect(onClose).not.toHaveBeenCalled();

    const cancel = screen.getByRole("button", {
      name: "Cancel",
    }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("backdrop dismissal stays intact: the overlay closes, a click on the panel never does", () => {
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(screen.getByRole("dialog", { name: "Upgrade plan" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("UpgradeDialog — a checkout completion after dismissal is ignored (#578)", () => {
  // Same location stub as the invite suite's at-cap block: vitest's jsdom
  // worker installs `location` on the global with `configurable: true`
  // (its populateGlobal shim), and `window` IS that global here. The
  // dialog only calls `assign`.
  const originalLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    assign = vi.fn();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = {
      assign,
    } as unknown as Location;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    delete (window as { location?: Location }).location;
    (window as { location?: Location }).location = originalLocation;
  });

  type CheckoutResponse = {
    ok: boolean;
    json: () => Promise<{ url: string }>;
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function armFetch(response: ReturnType<typeof deferred<CheckoutResponse>>) {
    const fetchMock = vi.fn<(init?: RequestInit) => Promise<CheckoutResponse>>(() => response.promise);
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url === "/api/billing/checkout"
      ? fetchMock(init)
      : Promise.resolve(new Response(null, { status: 503 })));
    return fetchMock;
  }

  it("navigates to the Stripe URL when the dialog is still open", async () => {
    const checkout = deferred<CheckoutResponse>();
    const fetchMock = armFetch(checkout);
    renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /upgrade to pro/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledExactlyOnceWith({
      method: "POST",
      signal: expect.any(AbortSignal),
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "org-1" },
      body: JSON.stringify({ plan: "pro" }),
    }));

    await act(async () => {
      checkout.resolve({
        ok: true,
        json: async () => ({ url: "https://checkout.stripe.com/x" }),
      });
    });

    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/x");
  });

  it("does not navigate when the checkout resolves after the dialog was dismissed", async () => {
    const checkout = deferred<CheckoutResponse>();
    const fetchMock = armFetch(checkout);
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: /upgrade to pro/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // The user dismissed the dialog while the round-trip was pending:
    // Cancel stays enabled mid-flight (#563), then the parent closes the
    // open-gated body.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    renderResult.rerender(<UpgradeDialog open={false} onClose={onClose} />);
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      checkout.resolve({
        ok: true,
        json: async () => ({ url: "https://checkout.stripe.com/x" }),
      });
    });

    // The stale closure still runs — only the navigation is suppressed.
    expect(assign).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { UpgradeDialog } from "./upgrade-dialog";

/**
 * Component-level a11y wiring of the upgrade dialog (#539): the
 * role="dialog" + aria-modal render, the accessible name, and the shared
 * useDialogFocus contract (opens on Cancel — the safe action, since
 * every other focusable is a committed checkout that navigates away to
 * Stripe — Tab trapped, focus restored on close). The dismissal
 * contracts are pinned AS-IS: backdrop + Cancel close, no Escape (#527
 * owns any Escape change).
 *
 * The billing/orgs hooks are mocked at the module boundary (the dialog
 * is a client component; the page owns the real hooks); no fetch runs in
 * these tests (checkout is out of scope here). RTL cleanup runs in
 * afterEach (vitest's `globals: false` disables auto-cleanup). Follows
 * the repo's component-test template (components/publish-dialog.test.tsx).
 */

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({
    billing: {
      plan: "free",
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

function renderDialog(overrides: Partial<DialogProps> = {}) {
  const onClose = vi.fn();
  const renderResult = render(
    <UpgradeDialog open onClose={onClose} {...overrides} />,
  );
  return { renderResult, onClose };
}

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

  it("Escape stays this dialog's own business — the focus hook adds no dismissal", () => {
    const { onClose } = renderDialog();
    fireEvent.keyDown(document.body, { key: "Escape" });
    // Pinned as-is: this dialog's dismissal is backdrop + Cancel only;
    // the focus work must not change that (#527 owns any Escape change).
    expect(onClose).not.toHaveBeenCalled();
  });

  it("backdrop dismissal stays intact: the overlay closes, a click on the panel never does", () => {
    const { onClose, renderResult } = renderDialog();

    fireEvent.click(screen.getByRole("dialog", { name: "Upgrade plan" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(renderResult.container.firstElementChild as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

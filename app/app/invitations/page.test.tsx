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
import InvitationsPage from "./page";

/**
 * Wires the invitations page's transport handling (#603) plus the
 * post-action refresh behavior (#610): the list stays mounted while a
 * successful accept/reject reloads, the accepting row stays busy until the
 * reload settles (aria-disabled, never a native disable, so focus stays on
 * the button), and a failed reload shows "the change was saved" copy
 * instead of the transport copy. Better Auth's client rejects on a
 * transport failure (pinned by the #583 probe and the #597 probes), so the
 * unguarded awaits left the page on "Loading…" forever after a failed list
 * fetch and left a row's Accept/Reject buttons disabled forever after a
 * failed action, both with an unhandled rejection.
 *
 * The auth client and the org/invitation hooks are mocked at the module
 * boundary. The page's only other import is the next/link-only BackToChat,
 * which needs no router mock (same as the forgot-password suite). RTL
 * cleanup runs in afterEach (vitest's `globals: false` disables
 * auto-cleanup).
 */

const {
  listUserInvitations,
  acceptInvitation,
  rejectInvitation,
  setActive,
  refreshOrgs,
  refreshInvites,
} = vi.hoisted(() => ({
  listUserInvitations: vi.fn(),
  acceptInvitation: vi.fn(),
  rejectInvitation: vi.fn(),
  setActive: vi.fn(),
  refreshOrgs: vi.fn(),
  refreshInvites: vi.fn(),
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    organization: {
      listUserInvitations,
      acceptInvitation,
      rejectInvitation,
      setActive,
    },
  },
}));

vi.mock("@/lib/billing/use-orgs", () => ({
  useOrgs: () => ({ refresh: refreshOrgs }),
}));

vi.mock("@/lib/billing/use-invitations", () => ({
  useInvitations: () => ({ refresh: refreshInvites }),
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";
const REFRESH_COPY = "Couldn't refresh the list — the change was saved.";

const ACME_INVITE = {
  id: "inv-acme",
  email: "ada@example.com",
  role: "member",
  status: "pending",
  organizationId: "org-acme",
  organizationName: "Acme",
};

const GLOBEX_INVITE = {
  id: "inv-globex",
  email: "ada@example.com",
  role: "admin",
  status: "pending",
  organizationId: "org-globex",
  organizationName: "Globex",
};

/** The invitation row (<li>) carrying the given workspace name. */
function rowFor(name: string): HTMLElement {
  const row = screen.getByText(name).closest("li");
  if (!row) throw new Error(`no <li> found for ${name}`);
  return row;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("InvitationsPage — transport failures (#603)", () => {
  beforeEach(() => {
    listUserInvitations.mockReset();
    acceptInvitation.mockReset();
    rejectInvitation.mockReset();
    setActive.mockReset().mockResolvedValue({ error: null });
    refreshOrgs.mockReset();
    refreshInvites.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("explains the verified email requirement without suggesting a blind retry", async () => {
    listUserInvitations.mockResolvedValueOnce({
      data: null,
      error: { code: "EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION" },
    });

    render(<InvitationsPage />);

    expect(await screen.findByText(/Verify your email address/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("lets the user retry a failed invitation list request", async () => {
    listUserInvitations
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ data: [ACME_INVITE], error: null });

    render(<InvitationsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Acme")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a list rejection shows only the transport copy, never the empty claim", async () => {
    listUserInvitations.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<InvitationsPage />);

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    // Without the `finally`, `loading` stays true and "Loading…" replaces
    // the error state forever.
    expect(screen.queryByText("Loading…")).toBeNull();
    // A failed load is not an empty list (#582): the banner owns the
    // failure and must not be paired with a claim about a list that never
    // loaded.
    expect(screen.queryByText(/No pending invitations/)).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("a successful empty load renders the empty claim", async () => {
    listUserInvitations.mockResolvedValueOnce({ data: [], error: null });

    render(<InvitationsPage />);

    expect(await screen.findByText(/No pending invitations/)).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("an accept rejection shows the transport copy, re-enables the row, and skips the refresh/reload", async () => {
    listUserInvitations.mockResolvedValueOnce({
      data: [ACME_INVITE],
      error: null,
    });
    acceptInvitation.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<InvitationsPage />);

    const accept = (await screen.findByRole("button", {
      name: "Accept",
    })) as HTMLButtonElement;
    const reject = screen.getByRole("button", {
      name: "Reject",
    }) as HTMLButtonElement;
    fireEvent.click(accept);

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    // Without the `finally`, `actioning` stays set to this row's id and
    // both buttons stay aria-disabled. Native disabled is never set (#610).
    await waitFor(() =>
      expect(accept.getAttribute("aria-disabled")).toBeNull(),
    );
    expect(accept.disabled).toBe(false);
    expect(reject.getAttribute("aria-disabled")).toBeNull();
    expect(reject.disabled).toBe(false);
    // A failed accept must not move the membership/seat state or reload.
    expect(refreshOrgs).not.toHaveBeenCalled();
    expect(refreshInvites).not.toHaveBeenCalled();
    expect(listUserInvitations).toHaveBeenCalledTimes(1);
  });

  it("retrying an accept after a transport failure clears the stale banner", async () => {
    listUserInvitations.mockResolvedValue({
      data: [ACME_INVITE],
      error: null,
    });
    const retry = deferred<{ error: null }>();
    acceptInvitation
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockReturnValueOnce(retry.promise);

    render(<InvitationsPage />);

    const accept = (await screen.findByRole("button", {
      name: "Accept",
    })) as HTMLButtonElement;
    fireEvent.click(accept);
    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    await waitFor(() =>
      expect(accept.getAttribute("aria-disabled")).toBeNull(),
    );

    fireEvent.click(accept);
    // The handler clears the prior error before its request, so the banner
    // is gone while the retry is still in flight.
    await waitFor(() => expect(screen.queryByText(TRANSPORT_COPY)).toBeNull());

    retry.resolve({ error: null });
    await waitFor(() => expect(refreshOrgs).toHaveBeenCalledTimes(1));
    expect(acceptInvitation).toHaveBeenCalledTimes(2);
    expect(refreshInvites).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(listUserInvitations).toHaveBeenCalledTimes(2),
    );
  });

  it("a reject rejection shows the transport copy, re-enables the row, and skips the refresh/reload", async () => {
    listUserInvitations.mockResolvedValueOnce({
      data: [ACME_INVITE],
      error: null,
    });
    rejectInvitation.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<InvitationsPage />);

    const accept = (await screen.findByRole("button", {
      name: "Accept",
    })) as HTMLButtonElement;
    const reject = (await screen.findByRole("button", {
      name: "Reject",
    })) as HTMLButtonElement;
    fireEvent.click(reject);

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    await waitFor(() =>
      expect(reject.getAttribute("aria-disabled")).toBeNull(),
    );
    expect(accept.getAttribute("aria-disabled")).toBeNull();
    expect(accept.disabled).toBe(false);
    expect(refreshInvites).not.toHaveBeenCalled();
    expect(refreshOrgs).not.toHaveBeenCalled();
    expect(listUserInvitations).toHaveBeenCalledTimes(1);
  });

  it("a returned list error keeps the server's message, not the transport copy", async () => {
    // A resolved `{ error }` is an HTTP response, not a transport failure:
    // the catch must never own this branch.
    listUserInvitations.mockResolvedValueOnce({
      data: null,
      error: { message: "Invitations are unavailable" },
    });

    render(<InvitationsPage />);

    expect(await screen.findByText("Invitations are unavailable")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    // The server returned an error, so the list did not load — no empty claim.
    expect(screen.queryByText(/No pending invitations/)).toBeNull();
  });

  it("a returned accept error keeps the server's message and still clears the busy row", async () => {
    listUserInvitations.mockResolvedValueOnce({
      data: [ACME_INVITE],
      error: null,
    });
    acceptInvitation.mockResolvedValueOnce({
      error: { message: "No seats left" },
    });

    render(<InvitationsPage />);

    const accept = (await screen.findByRole("button", {
      name: "Accept",
    })) as HTMLButtonElement;
    fireEvent.click(accept);

    expect(await screen.findByText("No seats left")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    await waitFor(() =>
      expect(accept.getAttribute("aria-disabled")).toBeNull(),
    );
    expect(accept.disabled).toBe(false);
    expect(refreshOrgs).not.toHaveBeenCalled();
    expect(listUserInvitations).toHaveBeenCalledTimes(1);
  });

  it("a returned reject error keeps the server's message and still clears the busy row", async () => {
    listUserInvitations.mockResolvedValueOnce({
      data: [ACME_INVITE],
      error: null,
    });
    rejectInvitation.mockResolvedValueOnce({
      error: { message: "Invitation already handled" },
    });

    render(<InvitationsPage />);

    const reject = (await screen.findByRole("button", {
      name: "Reject",
    })) as HTMLButtonElement;
    fireEvent.click(reject);

    expect(await screen.findByText("Invitation already handled")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    await waitFor(() =>
      expect(reject.getAttribute("aria-disabled")).toBeNull(),
    );
    expect(reject.disabled).toBe(false);
    expect(refreshInvites).not.toHaveBeenCalled();
    expect(refreshOrgs).not.toHaveBeenCalled();
    expect(listUserInvitations).toHaveBeenCalledTimes(1);
  });

  it("a successful load still renders the list and a successful accept still refreshes and reloads", async () => {
    listUserInvitations
      .mockResolvedValueOnce({
        data: [ACME_INVITE, GLOBEX_INVITE],
        error: null,
      })
      .mockResolvedValueOnce({ data: [GLOBEX_INVITE], error: null });
    acceptInvitation.mockResolvedValueOnce({ error: null });

    render(<InvitationsPage />);

    await screen.findByText("Acme");
    expect(screen.getByText("Globex")).toBeTruthy();
    expect(screen.getByText("Invited as member")).toBeTruthy();
    expect(screen.getByText("Invited as admin")).toBeTruthy();

    const acmeRow = rowFor("Acme");
    fireEvent.click(within(acmeRow).getByRole("button", { name: "Accept" }));

    await waitFor(() => expect(refreshOrgs).toHaveBeenCalledTimes(1));
    expect(refreshInvites).toHaveBeenCalledTimes(1);
    // The success path reloads the pending list.
    await waitFor(() =>
      expect(listUserInvitations).toHaveBeenCalledTimes(2),
    );
    // The reload returns the remaining org only, as the server would after
    // the accepted invitation is no longer pending.
    await waitFor(() => expect(screen.queryByText("Acme")).toBeNull());
    expect(screen.getByText("Globex")).toBeTruthy();
    expect(screen.queryByText("Invited as member")).toBeNull();
    expect(screen.getByText("Invited as admin")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(screen.getByText("You joined Acme.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Back to chat" })).toBeNull();
  });

  it("a failed refresh after a successful accept keeps the other rows and confirms the workspace joined", async () => {
    listUserInvitations
      .mockResolvedValueOnce({
        data: [ACME_INVITE, GLOBEX_INVITE],
        error: null,
      })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    acceptInvitation.mockResolvedValueOnce({ error: null });

    render(<InvitationsPage />);

    await screen.findByText("Acme");
    const acmeRow = rowFor("Acme");
    fireEvent.click(within(acmeRow).getByRole("button", { name: "Accept" }));

    expect(await screen.findByText(REFRESH_COPY)).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(screen.queryByText("Acme")).toBeNull();
    expect(screen.getByText("You joined Acme.")).toBeTruthy();
    expect(screen.getByText("Globex")).toBeTruthy();
    expect(screen.queryByText(/No pending invitations/)).toBeNull();
  });

  it("keeps the list mounted with a busy indicator while a post-accept refresh runs", async () => {
    const refresh = deferred<{ data: unknown[]; error: null }>();
    listUserInvitations
      .mockResolvedValueOnce({
        data: [ACME_INVITE, GLOBEX_INVITE],
        error: null,
      })
      .mockReturnValueOnce(refresh.promise);
    acceptInvitation.mockResolvedValueOnce({ error: null });

    render(<InvitationsPage />);

    await screen.findByText("Acme");
    fireEvent.click(within(rowFor("Acme")).getByRole("button", { name: "Accept" }));

    await waitFor(() =>
      expect(listUserInvitations).toHaveBeenCalledTimes(2),
    );
    // Both stale rows and the list wrapper stay mounted; only the inline
    // indicator and busy state change — never the full-area spinner.
    expect(screen.getByText("Acme")).toBeTruthy();
    expect(screen.getByText("Globex")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByText("Refreshing…")).toBeTruthy();
    expect(screen.getByRole("list").getAttribute("aria-busy")).toBe("true");

    refresh.resolve({ data: [GLOBEX_INVITE], error: null });
    await waitFor(() => expect(screen.queryByText("Refreshing…")).toBeNull());
    expect(screen.queryByText("Acme")).toBeNull();
    expect(screen.getByText("Globex")).toBeTruthy();
    expect(screen.getByRole("list").getAttribute("aria-busy")).toBeNull();
  });

  it("a returned list error on a post-accept refresh also uses the refresh copy", async () => {
    listUserInvitations
      .mockResolvedValueOnce({
        data: [ACME_INVITE, GLOBEX_INVITE],
        error: null,
      })
      .mockResolvedValueOnce({
        data: null,
        error: { message: "Invitations are unavailable" },
      });
    acceptInvitation.mockResolvedValueOnce({ error: null });

    render(<InvitationsPage />);

    await screen.findByText("Acme");
    fireEvent.click(within(rowFor("Acme")).getByRole("button", { name: "Accept" }));

    expect(await screen.findByText(REFRESH_COPY)).toBeTruthy();
    // The list's server message describes the refresh, not the action —
    // the pinned copy is the useful one here.
    expect(screen.queryByText("Invitations are unavailable")).toBeNull();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(screen.getByText("You joined Acme.")).toBeTruthy();
    expect(screen.queryByText("Acme")).toBeNull();
  });

  it("keeps focus on Accept through the refresh and moves it to Open workspace", async () => {
    const refresh = deferred<{ data: unknown[]; error: null }>();
    listUserInvitations
      .mockResolvedValueOnce({ data: [ACME_INVITE], error: null })
      .mockReturnValueOnce(refresh.promise);
    acceptInvitation.mockResolvedValueOnce({ error: null });

    render(<InvitationsPage />);

    await screen.findByText("Acme");
    const accept = within(rowFor("Acme")).getByRole("button", {
      name: "Accept",
    }) as HTMLButtonElement;
    accept.focus();
    fireEvent.click(accept);

    await waitFor(() =>
      expect(listUserInvitations).toHaveBeenCalledTimes(2),
    );
    // The row is still stale-mounted while the refresh runs: focus stays
    // on the button because it is aria-disabled, never natively disabled.
    expect(rowFor("Acme").getAttribute("aria-busy")).toBe("true");
    expect(accept.getAttribute("aria-disabled")).toBe("true");
    expect(accept.disabled).toBe(false);
    expect(document.activeElement).toBe(accept);

    refresh.resolve({ data: [], error: null });
    await waitFor(() => expect(screen.queryByText("Acme")).toBeNull());
    const open = await screen.findByRole("button", { name: "Open workspace" });
    expect(screen.queryByText(/No pending invitations/)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(open));
  });

  it("opens the workspace named in the confirmation and allows retry when it fails", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { origin: "http://localhost:4540", assign });
    listUserInvitations
      .mockResolvedValueOnce({ data: [ACME_INVITE], error: null })
      .mockResolvedValueOnce({ data: [], error: null });
    acceptInvitation.mockResolvedValueOnce({ error: null });
    setActive.mockResolvedValueOnce({ error: { message: "Couldn't open Acme" } });

    render(<InvitationsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    const open = await screen.findByRole("button", { name: "Open workspace" });
    await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(open);
    expect(await screen.findByText("Couldn't open Acme")).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();

    fireEvent.click(open);
    await waitFor(() => expect(assign).toHaveBeenCalledWith("http://localhost:4540/app"));
    expect(setActive.mock.calls).toEqual([[{ organizationId: "org-acme" }], [{ organizationId: "org-acme" }]]);
  });

  it("a successful reject refreshes the invitations and reloads without refreshing orgs", async () => {
    listUserInvitations
      .mockResolvedValueOnce({
        data: [ACME_INVITE, GLOBEX_INVITE],
        error: null,
      })
      .mockResolvedValueOnce({ data: [GLOBEX_INVITE], error: null });
    rejectInvitation.mockResolvedValueOnce({ error: null });

    render(<InvitationsPage />);

    await screen.findByText("Acme");
    const acmeRow = rowFor("Acme");
    fireEvent.click(within(acmeRow).getByRole("button", { name: "Reject" }));

    await waitFor(() => expect(refreshInvites).toHaveBeenCalledTimes(1));
    expect(refreshOrgs).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(listUserInvitations).toHaveBeenCalledTimes(2),
    );
    await waitFor(() => expect(screen.queryByText("Acme")).toBeNull());
    expect(screen.getByText("Globex")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });
});

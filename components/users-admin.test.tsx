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
import { UsersAdmin } from "./users-admin";

/**
 * Wires the users admin's transport handling (#603), the users-admin slice
 * of the #597-pattern follow-ups, plus the post-action refresh behavior
 * (#610): the table stays mounted while a successful action's reload runs,
 * `/api/auth/config` is only probed on the first load, and a failed reload
 * gets its own "the change was saved" copy instead of the transport copy.
 * Better Auth's client rejects on a transport failure (pinned by the #583
 * probe and the #597 probes), so the unguarded `listUsers` await left the
 * section on "Loading..." forever after a failed load, and the unguarded
 * setRole/ban/unban awaits set no error and never refreshed the table.
 *
 * The auth client is mocked at the module boundary and `/api/auth/config`
 * is stubbed through global fetch. The component renders the desktop table
 * and the mobile card list at the same time (CSS hides one; jsdom has no
 * layout engine), so every row's select and Ban/Unban button appears
 * twice — all row queries are scoped `within` the desktop table. RTL
 * cleanup runs in afterEach (vitest's `globals: false` disables
 * auto-cleanup).
 */

const { useSession, listUsers, setRole, banUser, unbanUser } = vi.hoisted(
  () => ({
    useSession: vi.fn(),
    listUsers: vi.fn(),
    setRole: vi.fn(),
    banUser: vi.fn(),
    unbanUser: vi.fn(),
  }),
);

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: {
    useSession,
    admin: { listUsers, setRole, banUser, unbanUser },
  },
}));

const TRANSPORT_COPY = "Couldn't reach the server — please try again.";
const REFRESH_COPY = "Couldn't refresh the list — the change was saved.";

const SELF = {
  id: "u-self",
  name: "Admin User",
  email: "admin@example.com",
  role: "admin",
  banned: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const ADA = {
  id: "u-ada",
  name: "Ada Lovelace",
  email: "ada@example.com",
  role: "user",
  banned: false,
  createdAt: "2026-01-02T00:00:00.000Z",
};

const BOB = {
  id: "u-bob",
  name: "Bob Stone",
  email: "bob@example.com",
  role: "user",
  banned: true,
  createdAt: "2026-01-03T00:00:00.000Z",
};

/** Stub `/api/auth/config`; every other URL is a loud unrouted failure. */
function stubConfig(
  options: { authDisabled?: boolean; reject?: boolean } = {},
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "/api/auth/config") {
      if (options.reject) throw new TypeError("Failed to fetch");
      return {
        ok: true,
        status: 200,
        json: async () => ({ authDisabled: options.authDisabled ?? false }),
      };
    }
    return {
      ok: false,
      status: 500,
      json: async () => ({ error: `unrouted fetch: ${url}` }),
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The desktop table — the only one in jsdom's single DOM. */
function table() {
  return screen.getByRole("table");
}

/** The desktop table's wrapper, which carries the list-level busy state. */
function tableWrapper(): HTMLElement {
  const wrapper = table().parentElement;
  if (!wrapper) throw new Error("table has no wrapper");
  return wrapper;
}

/** One user's desktop row, scoped to the table so the mobile card twin
 *  (same name, select and button) can't produce a duplicate match. */
function rowFor(name: string): HTMLElement {
  const row = within(table()).getByText(name).closest("tr");
  if (!row) throw new Error(`no <tr> found for ${name}`);
  return row;
}

function selectFor(name: string): HTMLSelectElement {
  return within(rowFor(name)).getByRole("combobox") as HTMLSelectElement;
}

function confirm(label: "Change role" | "Ban user") {
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: label }));
}

function changeRole(select: HTMLSelectElement, role: "user" | "admin") {
  fireEvent.change(select, { target: { value: role } });
  confirm("Change role");
}

function ban(name: string) {
  fireEvent.click(within(rowFor(name)).getByRole("button", { name: "Ban" }));
  confirm("Ban user");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Shape of a list-users response, for the deferred post-action refresh. */
type ListResult = {
  data: { users: unknown[] } | null;
  error: { message?: string } | null;
};

describe("UsersAdmin — transport failures (#603)", () => {
  beforeEach(() => {
    useSession.mockReturnValue({
      data: {
        user: {
          id: SELF.id,
          name: SELF.name,
          email: SELF.email,
          role: SELF.role,
        },
      },
    });
    listUsers.mockReset();
    setRole.mockReset();
    banUser.mockReset();
    unbanUser.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a list rejection shows the transport copy and leaves no forever Loading state", async () => {
    stubConfig();
    listUsers.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<UsersAdmin />);

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    // Without the `finally`, `loading` stays true and the early return
    // replaces the error banner with "Loading..." forever.
    expect(screen.queryByText("Loading...")).toBeNull();
    // A failed load must not claim an empty list it never saw (#582).
    expect(screen.queryByText("Users (0)")).toBeNull();
    expect(screen.queryByText("No users found.")).toBeNull();
  });

  it("a returned list error keeps the server's message, not the transport copy", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: null,
      error: { message: "User listing is unavailable" },
    });

    render(<UsersAdmin />);

    expect(await screen.findByText("User listing is unavailable")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(screen.queryByText("Users (0)")).toBeNull();
    expect(screen.queryByText("No users found.")).toBeNull();
  });

  it("a successful empty list still renders the zero count and empty message", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({ data: { users: [] }, error: null });

    render(<UsersAdmin />);

    expect(await screen.findByText("No users found.")).toBeTruthy();
    expect(screen.getByText("Users (0)")).toBeTruthy();
  });

  it("auth-disabled config clears loading without calling listUsers", async () => {
    stubConfig({ authDisabled: true });

    render(<UsersAdmin />);

    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
    expect(screen.getByText("Users (0)")).toBeTruthy();
    expect(listUsers).not.toHaveBeenCalled();
  });

  it("a failed config probe is ignored and the list still loads", async () => {
    stubConfig({ reject: true });
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, ADA] },
      error: null,
    });

    render(<UsersAdmin />);

    expect(await screen.findByText("Users (2)")).toBeTruthy();
    expect(within(table()).getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("names the user and explains both platform role changes before any request", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, ADA, { ...BOB, role: "admin" }] },
      error: null,
    });
    render(<UsersAdmin />);

    const promote = await waitFor(() => selectFor(ADA.name));
    expect(within(table()).getByRole("columnheader", { name: "Platform role" })).toBeTruthy();
    expect(promote.getAttribute("aria-label")).toBe(`Platform role for ${ADA.name}`);
    promote.focus();
    fireEvent.change(promote, { target: { value: "admin" } });
    const dialog = screen.getByRole("dialog", { name: "Change platform role" });
    expect(within(dialog).getByText(/Make Ada Lovelace \(ada@example.com\) a platform admin/)).toBeTruthy();
    expect(within(dialog).getByText(/manage users, catalog listings, models, and tools/)).toBeTruthy();
    expect(setRole).not.toHaveBeenCalled();
    expect(promote.value).toBe("user");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(promote);

    fireEvent.change(selectFor(BOB.name), { target: { value: "user" } });
    const demotion = screen.getByRole("dialog", { name: "Change platform role" });
    expect(within(demotion).getByText(/Bob Stone \(bob@example.com\) to User/)).toBeTruthy();
    expect(within(demotion).getByText(/removes their platform admin permissions/)).toBeTruthy();
    fireEvent.keyDown(within(demotion).getByRole("button", { name: "Cancel" }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setRole).not.toHaveBeenCalled();
  });

  it("names the account and explains that a ban ends access until unbanned", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null });
    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    const button = within(rowFor(ADA.name)).getByRole("button", { name: "Ban" });
    button.focus();
    fireEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: "Ban user" });
    expect(within(dialog).getByText(/Ban Ada Lovelace \(ada@example.com\)/)).toBeTruthy();
    expect(within(dialog).getByText(/signed out and blocked from signing in to this deployment until you unban them/)).toBeTruthy();
    expect(banUser).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(banUser).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it("a setRole rejection shows the transport copy, keeps the row, and does not reload", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, ADA] },
      error: null,
    });
    setRole.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<UsersAdmin />);

    const select = await waitFor(() => selectFor("Ada Lovelace"));
    changeRole(select, "admin");

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    expect(setRole).toHaveBeenCalledWith({ userId: ADA.id, role: "admin" });
    // A failed mutation leaves the table exactly as it was: no reload, the
    // row still present, and the controlled select back on its stored role.
    expect(listUsers).toHaveBeenCalledTimes(1);
    expect(within(table()).getByText("Ada Lovelace")).toBeTruthy();
    expect(selectFor("Ada Lovelace").value).toBe("user");
  });

  it("a returned setRole error keeps the server's message and does not reload", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, ADA] },
      error: null,
    });
    setRole.mockResolvedValueOnce({
      error: { message: "Admins can't be demoted here" },
    });

    render(<UsersAdmin />);

    const select = await waitFor(() => selectFor("Ada Lovelace"));
    changeRole(select, "admin");

    expect(await screen.findByText("Admins can't be demoted here")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(listUsers).toHaveBeenCalledTimes(1);
  });

  it("a ban rejection shows the transport copy, keeps the row, and does not reload", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, ADA] },
      error: null,
    });
    banUser.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    expect(banUser).toHaveBeenCalledWith({ userId: ADA.id });
    expect(unbanUser).not.toHaveBeenCalled();
    expect(listUsers).toHaveBeenCalledTimes(1);
    expect(within(rowFor("Ada Lovelace")).getByText("Active")).toBeTruthy();
  });

  it("an unban rejection shows the transport copy, keeps the row, and does not reload", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, BOB] },
      error: null,
    });
    unbanUser.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    fireEvent.click(
      within(rowFor("Bob Stone")).getByRole("button", { name: "Unban" }),
    );

    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();
    expect(unbanUser).toHaveBeenCalledWith({ userId: BOB.id });
    expect(banUser).not.toHaveBeenCalled();
    expect(listUsers).toHaveBeenCalledTimes(1);
    expect(within(rowFor("Bob Stone")).getByText("Banned")).toBeTruthy();
  });

  it("retrying a role change clears the stale transport banner", async () => {
    stubConfig();
    listUsers.mockResolvedValue({
      data: { users: [SELF, ADA] },
      error: null,
    });
    const retry = deferred<{ error: null }>();
    setRole
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockReturnValueOnce(retry.promise);

    render(<UsersAdmin />);

    const select = await waitFor(() => selectFor("Ada Lovelace"));
    changeRole(select, "admin");
    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();

    changeRole(select, "admin");
    // The handler clears the prior error before its request, so the banner
    // is gone while the retry is still in flight.
    await waitFor(() => expect(screen.queryByText(TRANSPORT_COPY)).toBeNull());

    retry.resolve({ error: null });
    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    expect(setRole).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("a successful setRole reloads the list", async () => {
    stubConfig();
    listUsers.mockResolvedValue({
      data: { users: [SELF, ADA] },
      error: null,
    });
    setRole.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    const select = await waitFor(() => selectFor("Ada Lovelace"));
    changeRole(select, "admin");

    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    expect(setRole).toHaveBeenCalledWith({ userId: ADA.id, role: "admin" });
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("a successful ban reloads the list and the row reflects the new status", async () => {
    stubConfig();
    listUsers
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null })
      .mockResolvedValueOnce({
        data: { users: [SELF, { ...ADA, banned: true }] },
        error: null,
      });
    banUser.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");

    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    expect(banUser).toHaveBeenCalledWith({ userId: ADA.id });
    // The reloaded banned row (desktop + mobile twins) replaces the Ban
    // action with Unban.
    await waitFor(() => expect(screen.getAllByText("Banned")).toHaveLength(2));
    expect(
      within(rowFor("Ada Lovelace")).getByRole("button", { name: "Unban" }),
    ).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("retrying a ban clears the stale transport banner", async () => {
    stubConfig();
    listUsers.mockResolvedValue({
      data: { users: [SELF, ADA] },
      error: null,
    });
    const retry = deferred<{ error: null }>();
    banUser
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockReturnValueOnce(retry.promise);

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");
    expect(await screen.findByText(TRANSPORT_COPY)).toBeTruthy();

    ban("Ada Lovelace");
    await waitFor(() => expect(screen.queryByText(TRANSPORT_COPY)).toBeNull());

    retry.resolve({ error: null });
    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    expect(banUser).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("a failed refresh after a successful ban keeps the stale table and shows the refresh copy", async () => {
    stubConfig();
    listUsers
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    banUser.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");

    expect(await screen.findByText(REFRESH_COPY)).toBeTruthy();
    // The succeeded action's reload failed: the loaded table must stay,
    // the copy must say the change was saved rather than blame the action,
    // and the page must not claim an empty list it never saw.
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(screen.getByText("Users (2)")).toBeTruthy();
    expect(within(table()).getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.queryByText("No users found.")).toBeNull();
  });

  it("keeps the table mounted with a busy indicator while a post-action refresh runs", async () => {
    stubConfig();
    const refresh = deferred<ListResult>();
    listUsers
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null })
      .mockReturnValueOnce(refresh.promise);
    setRole.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    const select = await waitFor(() => selectFor("Ada Lovelace"));
    changeRole(select, "admin");

    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    // The old rows and count stay put; only the small inline indicator and
    // the container's busy state change — never the full-area spinner.
    expect(screen.getByText("Users (2)")).toBeTruthy();
    expect(within(table()).getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(screen.getByText("Refreshing…")).toBeTruthy();
    expect(tableWrapper().getAttribute("aria-busy")).toBe("true");

    refresh.resolve({
      data: { users: [SELF, { ...ADA, role: "admin" }] },
      error: null,
    });
    await waitFor(() => expect(screen.queryByText("Refreshing…")).toBeNull());
    expect(tableWrapper().getAttribute("aria-busy")).toBeNull();
    expect(selectFor("Ada Lovelace").value).toBe("admin");
  });

  it("probes /api/auth/config only on the first load, never on a refresh", async () => {
    const fetchMock = stubConfig();
    listUsers.mockResolvedValue({
      data: { users: [SELF, ADA] },
      error: null,
    });
    banUser.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");
    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));

    const configCalls = fetchMock.mock.calls.filter(
      ([input]) => String(input) === "/api/auth/config",
    );
    expect(configCalls).toHaveLength(1);
  });

  it("a returned error on a post-action refresh also uses the refresh copy", async () => {
    stubConfig();
    listUsers
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null })
      .mockResolvedValueOnce({
        data: null,
        error: { message: "User listing is unavailable" },
      });
    banUser.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");

    expect(await screen.findByText(REFRESH_COPY)).toBeTruthy();
    // The list's server message describes the refresh, not the action —
    // the pinned copy is the useful one here.
    expect(screen.queryByText("User listing is unavailable")).toBeNull();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(within(table()).getByText("Ada Lovelace")).toBeTruthy();
  });

  it("locks the confirmation through the refresh and returns focus to the account action", async () => {
    stubConfig();
    const refresh = deferred<ListResult>();
    listUsers
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null })
      .mockReturnValueOnce(refresh.promise);
    banUser.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    const banTrigger = within(rowFor("Ada Lovelace")).getByRole("button", {
      name: "Ban",
    }) as HTMLButtonElement;
    banTrigger.focus();
    fireEvent.click(banTrigger);
    confirm("Ban user");

    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    expect(rowFor("Ada Lovelace").getAttribute("aria-busy")).toBe("true");
    expect(banTrigger.getAttribute("aria-disabled")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "Ban user" });
    expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Banning…" }));
    expect(banUser).toHaveBeenCalledTimes(1);

    refresh.resolve({
      data: { users: [SELF, { ...ADA, banned: true }] },
      error: null,
    });
    await waitFor(() =>
      expect(
        within(rowFor("Ada Lovelace")).getByRole("button", { name: "Unban" }),
      ).toBeTruthy(),
    );
    await waitFor(() =>
      expect(rowFor("Ada Lovelace").getAttribute("aria-busy")).toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(within(rowFor("Ada Lovelace")).getByRole("button", { name: "Unban" }));
  });

  it("restores focus to the role select when the confirmed change refreshes", async () => {
    stubConfig();
    const refresh = deferred<ListResult>();
    listUsers
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null })
      .mockReturnValueOnce(refresh.promise);
    setRole.mockResolvedValueOnce({ error: null });

    render(<UsersAdmin />);

    const select = await waitFor(() => selectFor("Ada Lovelace"));
    select.focus();
    changeRole(select, "admin");

    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    expect(rowFor("Ada Lovelace").getAttribute("aria-busy")).toBe("true");
    expect(select.getAttribute("aria-disabled")).toBe("true");
    expect(select.disabled).toBe(false);
    expect(screen.getByRole("dialog", { name: "Change platform role" })).toBeTruthy();

    refresh.resolve({
      data: { users: [SELF, { ...ADA, role: "admin" }] },
      error: null,
    });
    await waitFor(() => expect(selectFor("Ada Lovelace").value).toBe("admin"));
    await waitFor(() => expect(select.getAttribute("aria-disabled")).toBeNull());
    expect(document.activeElement).toBe(select);
  });

  it("a later action clears a stale refresh-failure banner", async () => {
    stubConfig();
    listUsers
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null })
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ data: { users: [SELF, ADA] }, error: null });
    const retry = deferred<{ error: null }>();
    banUser
      .mockResolvedValueOnce({ error: null })
      .mockReturnValueOnce(retry.promise);

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");
    expect(await screen.findByText(REFRESH_COPY)).toBeTruthy();

    ban("Ada Lovelace");
    // The handler clears both error lanes before its request, so the stale
    // refresh copy is gone while the retry is still in flight.
    await waitFor(() => expect(screen.queryByText(REFRESH_COPY)).toBeNull());

    retry.resolve({ error: null });
    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(3));
    expect(screen.queryByText(REFRESH_COPY)).toBeNull();
  });

  it("a returned list error without a message uses the load fallback", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({ data: null, error: {} });

    render(<UsersAdmin />);

    expect(await screen.findByText("Failed to load users")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
    expect(screen.queryByText("No users found.")).toBeNull();
  });

  it("a returned role error without a message uses the role fallback", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, ADA] },
      error: null,
    });
    setRole.mockResolvedValueOnce({ error: {} });

    render(<UsersAdmin />);

    const select = await waitFor(() => selectFor("Ada Lovelace"));
    changeRole(select, "admin");

    expect(await screen.findByText("Failed to set role")).toBeTruthy();
    expect(screen.queryByText(TRANSPORT_COPY)).toBeNull();
  });

  it("a returned ban error without a message uses the ban fallback", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, ADA] },
      error: null,
    });
    banUser.mockResolvedValueOnce({ error: {} });

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    ban("Ada Lovelace");

    expect(await screen.findByText("Failed to ban user")).toBeTruthy();
    expect(screen.queryByText("Failed to unban user")).toBeNull();
  });

  it("a returned unban error without a message uses the unban fallback", async () => {
    stubConfig();
    listUsers.mockResolvedValueOnce({
      data: { users: [SELF, BOB] },
      error: null,
    });
    unbanUser.mockResolvedValueOnce({ error: {} });

    render(<UsersAdmin />);

    await screen.findByText("Users (2)");
    fireEvent.click(
      within(rowFor("Bob Stone")).getByRole("button", { name: "Unban" }),
    );

    expect(await screen.findByText("Failed to unban user")).toBeTruthy();
    expect(screen.queryByText("Failed to ban user")).toBeNull();
  });
});

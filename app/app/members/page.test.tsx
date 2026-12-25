// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { OrgMember } from "@/lib/org-members";
import MembersPage from "./page";

/**
 * One role indicator per member row (#491): the row used to render a
 * static role pill AND the role <select> side by side for managers —
 * "Member Member Remove". The select now renders exactly when the
 * viewer may change that member's role (a manager, not the member
 * themself, and on owner rows another owner — the server blocks admins
 * from touching owners); the static badge renders in every other case
 * (read-only viewers, self rows, owner rows seen by non-owner
 * managers) and keeps showing the raw role text.
 *
 * The page's data hooks (session, auth config, orgs,
 * billing) and the org-members wrappers are mocked at the module
 * boundary (next/navigation too); back-to-chat is stubbed. RTL cleanup
 * runs in afterEach (vitest's `globals: false` disables auto-cleanup).
 * Follows the repo's component-test template
 * (components/builder/builder-form.test.tsx, app/agents/page.test.tsx).
 */

const h = vi.hoisted(() => ({
  role: { value: "owner" },
  sessionUserId: { value: "user-me" },
  members: {
    value: [] as Array<{
      id: string;
      userId: string;
      role: string;
      email: string;
      name: string;
    }>,
  },
  invitations: {
    value: [] as Array<{
      id: string;
      email: string;
      role: string;
      status: string;
    }>,
  },
  listInvitations: vi.fn(),
}));

// The router payload is hoisted once (the app/agents/page.test.tsx
// discipline). The other hook mocks return fresh objects per call — fine
// here: the page's effects key only on primitives (configLoading,
// config?.authDisabled, router), never on payload object identity.
const stableRouter = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn(),
}));

const sessionHook = vi.hoisted(() =>
  vi.fn(() => ({
    data: {
      user: { id: h.sessionUserId.value, name: "Me", email: "me@example.com" },
    },
    isPending: false,
  })),
);

const authConfigHook = vi.hoisted(() =>
  vi.fn<
    () => {
      config: { authDisabled: boolean } | null;
      loading: boolean;
    }
  >(() => ({
    config: {
      emailAndPassword: false,
      social: [],
      oidc: false,
      authDisabled: false,
      emailVerification: false,
      user: null,
    },
    loading: false,
  })),
);

const orgsHook = vi.hoisted(() =>
  vi.fn<
    () => {
      orgs: Array<{
        id: string;
        name: string;
        slug: string;
        role: string;
        plan: string;
        seats: number | null;
        memberCount: number;
      }>;
      activeOrgId: string;
      canCreateOrg: boolean;
      seats: number | null;
      memberCount: number;
      refresh: () => void;
    }
  >(() => ({
    orgs: [
      {
        id: "org-1",
        name: "Acme",
        slug: "acme",
        role: h.role.value,
        plan: "self-host",
        seats: null,
        memberCount: 0,
      },
    ],
    activeOrgId: "org-1",
    canCreateOrg: false,
    seats: null,
    memberCount: 0,
    refresh: () => {},
  })),
);

vi.mock("next/navigation", () => ({ useRouter: () => stableRouter }));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { useSession: sessionHook },
}));

vi.mock("@/lib/auth/use-auth-config", () => ({
  useAuthConfig: authConfigHook,
}));

vi.mock("@/lib/billing/use-orgs", () => ({ useOrgs: orgsHook }));

vi.mock("@/lib/billing/use-billing", () => ({
  useBilling: () => ({ billing: null, loading: false }),
}));

vi.mock("@/components/back-to-chat", () => ({ BackToChat: () => null }));

vi.mock("@/components/invite-dialog", () => ({
  InviteDialog: ({ open, onInvited }: { open: boolean; onInvited: () => void }) => open
    ? <button type="button" onClick={onInvited}>Send test invite</button> : null,
}));

vi.mock("@/lib/org-members", () => ({
  listMembers: () => Promise.resolve({ data: h.members.value, error: null }),
  listInvitations: h.listInvitations,
  removeMember: vi.fn(() =>
    Promise.resolve({ data: { memberId: "" }, error: null }),
  ),
  updateMemberRole: vi.fn(() =>
    Promise.resolve({ data: { memberId: "" }, error: null }),
  ),
  cancelInvitation: vi.fn(() =>
    Promise.resolve({ data: { invitationId: "" }, error: null }),
  ),
}));

let memberSeq = 0;
function member(overrides: Partial<OrgMember> = {}): OrgMember {
  memberSeq += 1;
  return {
    id: `member-${memberSeq}`,
    userId: `user-${memberSeq}`,
    role: "member",
    email: `user-${memberSeq}@example.com`,
    name: `User ${memberSeq}`,
    ...overrides,
  };
}

function renderPage() {
  return render(<MembersPage />);
}

/** The member row (<li>) carrying the given email address. */
async function rowFor(email: string) {
  const cell = await screen.findByText(email);
  const row = cell.closest("li");
  if (!row) throw new Error(`no <li> found for ${email}`);
  return row;
}

describe("MembersPage — one role indicator per row (#491)", () => {
  beforeEach(() => {
    memberSeq = 0;
    h.role.value = "owner";
    h.sessionUserId.value = "user-me";
    h.members.value = [];
    h.invitations.value = [];
    h.listInvitations.mockReset().mockImplementation(async () => ({ data: h.invitations.value, error: null }));
  });

  afterEach(() => {
    cleanup();
  });

  it("a manager viewing a member's row gets the role select — not badge + select", async () => {
    // Owner-viewer: the owner can change a plain member's role, so the
    // row shows the select (preselected to the current role) and no
    // pill next to it.
    h.members.value = [
      member({
        id: "m-me",
        userId: "user-me",
        role: "owner",
        name: "Me",
        email: "me@example.com",
      }),
      member({
        id: "m-alice",
        userId: "user-alice",
        role: "member",
        name: "Alice",
        email: "alice@example.com",
      }),
    ];
    renderPage();

    const aliceRow = await rowFor("alice@example.com");
    const select = within(aliceRow).getByRole("combobox");
    expect((select as HTMLSelectElement).value).toBe("member");
    expect(within(aliceRow).queryByText("member")).toBeNull();
    expect(aliceRow.querySelectorAll("span.rounded-full")).toHaveLength(0);

    // The manager's own row keeps the badge — role changes are hidden
    // on self, so the badge is the row's single indicator.
    const meRow = await rowFor("me@example.com");
    expect(within(meRow).queryByRole("combobox")).toBeNull();
    expect(within(meRow).getByText("owner")).toBeTruthy();
    expect(meRow.querySelectorAll("span.rounded-full")).toHaveLength(1);
  });

  it("a read-only viewer gets the badge — no select anywhere", async () => {
    h.role.value = "member";
    h.members.value = [
      member({
        id: "m-me",
        userId: "user-me",
        role: "member",
        name: "Me",
        email: "me@example.com",
      }),
      member({
        id: "m-alice",
        userId: "user-alice",
        role: "member",
        name: "Alice",
        email: "alice@example.com",
      }),
    ];
    renderPage();

    await rowFor("alice@example.com");
    expect(h.listInvitations).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Invite member" })).toBeNull();
    expect(screen.getByRole("button", { name: "Leave" })).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    // Every row still shows its role text, as the static pill.
    const badges = screen.getAllByText("member");
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      expect(badge.className).toContain("rounded-full");
    }
  });

  it("a non-owner manager sees the owner row's badge — the select stays off it", async () => {
    // Viewer is an admin (can manage members) but not an owner: the
    // server blocks admins from changing owners' roles, so the owner
    // row gets the badge while a regular member's row still gets the
    // select.
    h.role.value = "admin";
    h.members.value = [
      member({
        id: "m-me",
        userId: "user-me",
        role: "admin",
        name: "Me",
        email: "me@example.com",
      }),
      member({
        id: "m-owner",
        userId: "user-owner",
        role: "owner",
        name: "Olive",
        email: "owner@example.com",
      }),
      member({
        id: "m-bob",
        userId: "user-bob",
        role: "member",
        name: "Bob",
        email: "bob@example.com",
      }),
    ];
    renderPage();

    const ownerRow = await rowFor("owner@example.com");
    expect(within(ownerRow).queryByRole("combobox")).toBeNull();
    expect(within(ownerRow).getByText("owner")).toBeTruthy();
    expect(ownerRow.querySelectorAll("span.rounded-full")).toHaveLength(1);

    // Contrast within the same roster: a non-owner member's row is
    // still manageable.
    const bobRow = await rowFor("bob@example.com");
    expect(within(bobRow).getByRole("combobox")).toBeTruthy();
  });

  it("keeps the roster when the invitations request fails", async () => {
    h.members.value = [member({ email: "owner@example.com" })];
    h.listInvitations.mockResolvedValueOnce({ data: null, error: { message: "Invitations unavailable" } });
    renderPage();
    expect(await rowFor("owner@example.com")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toBe("Invitations unavailable");
  });

  it("lets owners invite from the roster and refreshes pending invitations after sending", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Invite member" }));
    h.invitations.value = [{ id: "invite-1", email: "teammate@example.com", role: "member", status: "pending" }];
    fireEvent.click(screen.getByRole("button", { name: "Send test invite" }));
    expect(await screen.findByText("teammate@example.com")).toBeTruthy();
  });

  it("the viewer's own row shows the badge — no select on self", async () => {
    h.members.value = [
      member({
        id: "m-me",
        userId: "user-me",
        role: "admin",
        name: "Me",
        email: "me@example.com",
      }),
    ];
    renderPage();

    const meRow = await rowFor("me@example.com");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(within(meRow).getByText("admin")).toBeTruthy();
    expect(meRow.querySelectorAll("span.rounded-full")).toHaveLength(1);
  });
});

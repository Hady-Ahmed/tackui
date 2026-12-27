# Auth & Orgs

Authentication (Better Auth), access control, and workspace (org) management.

Sign-in and password recovery show a next step when the request fails. If a
workspace change cannot be confirmed, refresh the workspace or invitation list
to check its current state before retrying.

## Overview

Auth is powered by [Better Auth](https://better-auth.com) with:

- **Email/password** sign-up/sign-in
- **Social login** (Google, GitHub) — only enabled if env vars are set
- **OIDC SSO** via `genericOAuth` plugin — for self-hosters with their own IdP
  (Keycloak, Authentik, Okta, Entra, etc.)
- **Organizations** via `organization` plugin — personal-org pattern: every
  user gets a personal workspace on signup. Agents and threads are scoped to
  the active org. Enables team invites + multi-workspace switching.
- **Admin roles** via `admin` plugin — `admin` (platform superuser) and `user`
  roles. Org-scoped roles (owner/admin/member) come from the `organization`
  plugin.
- **Auth-disabled mode** — `AUTH_DISABLED=true` makes everyone the single
  admin. A real solo org row is created on boot so `org_id` is always
  populated (NOT NULL on all tables). Useful for local dev or single-user
  self-hosted deployments.

Session-cookie `secure` is pinned to `NODE_ENV === "production"` (not Better
Auth's `secure: "auto"` default, which depends on proxy header forwarding).

Better Auth's built-in rate limiting (sign-in/sign-up per-IP limits) and the
app-level layers are documented in [security.md](./security.md#rate-limiting).

## Auth architecture

The full request-flow diagram (auth + API routing) lives in
[architecture.md](./architecture.md#request-flow).

The `app/api/auth/[...all]/route.ts` handler mounts Better Auth; the enabled
providers are exposed to the login UI via `GET /api/auth/config`
(`lib/auth/use-auth-config.ts` fetches it once per page load).

Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET` to enable
**Continue with SSO** on both sign-in and sign-up pages. OIDC can be the only
configured external provider. Register the exact
`{BETTER_AUTH_URL}/api/auth/callback/oidc` URL with the identity provider.

### Boot

- `BETTER_AUTH_SECRET` — the app **throws on boot** if unset when
  `AUTH_DISABLED !== "true"`. Prevents silent session forgery via a
  publicly-known fallback. The `"solo-mode-no-sessions"` fallback constant in
  `lib/auth/auth.ts` is unreachable by construction when auth is enabled — a
  tripwire against a future refactor removing the boot throw.
- Better Auth's tables are created automatically on boot (`ensureAuthTables()`
  in `instrumentation.ts`); see
  [architecture.md](./architecture.md#postgres-auth--agent-store) for the
  shared pool.
- **First user becomes admin (self-host bring-up only):** the
  `databaseHooks.user.create.after` hook in `lib/auth/auth.ts` promotes the
  first user to `admin` role — but ONLY when `SAAS_MODE` is not `true`.
  On the hosted service the admin is created exclusively by the operator
  script (`npm run create-admin`, which also marks the email verified): an
  automatic bootstrap would make the first person to sign up on the
  hosted product an instance admin.
  Personal org + owner membership creation happens in the
  `databaseHooks.session.create.before` hook (`lib/auth/personal-org.ts`) —
  it checks if the user already has an owner membership; if not (first
  signup — `user.create.after` is deferred to post-transaction by Better
  Auth so it hasn't run yet), it creates the org + member rows, then sets
  `activeOrganizationId` on the session. This ensures every auth path (email
  signup, login, social, OIDC) gets a correct `activeOrganizationId`. The
  `npm run create-admin` script can also create/promote an admin explicitly.
  **Connection-affinity invariant:** the hook's reads and writes MUST go
  through Better Auth's transaction-scoped adapter (resolved via
  `getCurrentAdapter(ctx.context.adapter)` — the base adapter outside a
  transaction), never through the app's shared `query()` pool. Email
  signup wraps user + account + session in one transaction on a dedicated
  connection; a pool write inside that hook cannot see the uncommitted
  user row, so the `member.userId` FK check fails and rolls back the whole
  signup — while the autocommitted `organization` row stays behind as an
  orphan (#208). Deployments with SMTP configured never noticed: there
  signup creates no session, so the hook's create branch doesn't run.
  The regression tests in `lib/auth/personal-org.test.ts` run against a
  real Postgres for exactly this reason — pg-mem cannot emulate
  cross-connection transaction visibility, so it cannot reproduce the
  failure.
- Solo mode creates a real org row on boot (`lib/auth/solo-org.ts` —
  `ensureSoloOrg`) so `org_id` is always populated.

### Request user resolution

- `getCurrentUser()` (`lib/auth/context.ts`) — resolves the user from the
  session cookie via `auth.api.getSession()`. Used by REST API routes. Returns
  `getSyntheticAdmin()` (async, resolves the solo org id) when
  `AUTH_DISABLED=true`.
- `getRequestUser(request)` — same but takes a `Request` object. Used by the
  CopilotKit runtime route.
- Both resolve the session's active workspace against current memberships
  in Postgres. If that selection was lost, the request is rejected and the
  session moves to the oldest remaining workspace the user owns, or to their
  oldest remaining membership. The next request uses the repaired session.
  The repair leaves a concurrent workspace switch in place. An account
  without memberships can sign in again to provision its personal workspace.
- `getRunnerUser()` (`lib/auth/request-context.ts`) — reads the user from
  `AsyncLocalStorage`. Used by `PostgresAgentRunner` (which has no access to
  the request). The ALS context is set by wrapping the CopilotKit handler in
  `runWithUserAsync()` in the runtime route. Carries `orgId` alongside
  `id`/`role`/`name`/`email`.
- `getSyntheticAdmin()` (`lib/auth/context.ts`) — async, resolves the solo
  org id from the DB on first call (see `lib/auth/solo-org.ts`). The synthetic
  admin has `orgId` populated so all scoping code works identically in solo
  mode and SaaS mode.

## Access control

- **Platform admin** (`admin` role from the `admin` plugin): Superuser for
  user management in the **Users** tab (`/admin?tab=users`). **Platform role**
  changes and **Ban** require confirming the account name and effect. A ban
  revokes the user's sessions and blocks sign-in until an admin unbans them.
  Can manage agents in their own org (same as org owners). Does
  NOT bypass org scoping for threads or agents — sees only their own org's
  data.
- **Org owner/admin** (from the `organization` plugin's `member` table): Can
  manage agents (create/edit/delete) in their own org. Can use all agents and
  see their own threads in the org. Cannot manage users (platform-level).
- **Org member**: Can use agents and their own threads, and can build and
  manage their own agents with the agent builder. Cannot connect their own
  backend URLs or manage other users' agents.
- **Agent management authorization:** `canManageAgents(user)` in
  `lib/auth/context.ts` — returns true for platform admins (short-circuit) or
  org owners/admins (via `member` table lookup). Used by POST/PATCH/DELETE
  `/api/agents` routes. The client mirrors this via
  `GET /api/auth/can-manage-agents` → `useCanManageAgents()` hook. In an
  empty chat workspace, `GET /api/agents/onboarding` checks available
  setup paths. Creating a starter agent is the first action when the builder
  is available and has a model. The catalog action appears when the viewer
  can install a listing on the current plan, and becomes the first action
  when the builder is unavailable. Workspace managers can also connect an
  existing AG-UI agent. Members with no available setup path are directed to
  a workspace admin. The builder publish-state
  read (`GET /api/agents/builder/[id]/publish`) widens its gate the same
  way (#502): the author OR `canManageAgents` — the same set that can
  already delete the agent row — so an org admin deleting a member's
  published agent sees the installer blast-radius disclosure before
  confirming. Publication (POST/PATCH on that route) stays author-only.
- **Org scoping:** Agents and threads are scoped by `org_id` (NOT NULL on
  `agents` + `thread_metadata`). `listAgents(orgId)`, `getAgent(id, orgId)`,
  `listThreads()` (filters cache by `organizationId === orgId`) all scope by
  the user's active org. The session's active org authorizes access only
  while the user is still a member, for every role.
- **Thread scoping:** Threads are scoped per user + per org. `listThreads`
  filters by `createdById === userId && organizationId === orgId` via ALS.
  `deleteThread`/`renameThread` check ownership (owner or org-mate). The
  same `threadVisible` rule also guards the run and connect paths
  (`startRun` resolves existence + ownership from Postgres; `startConnect`
  fails closed on cache miss) — see
  [security.md](./security.md#thread-visibility-cross-tenant-isolation)
  for the authoritative rule. No bypass for any role.

## Account settings

Open **Account settings** from the user menu in chat. `/app/account` shows
the signed-in user's email, saves display-name edits through Better Auth's
`updateUser`, and links to **API keys & tokens** and **Connections**. Those pages show
**Back to settings** when opened from this page. Better Auth
updates the session user on save so the chat sidebar shows the new name.
The user menu also offers pending invitations, instance admin settings when
permitted, and sign-out. Solo mode keeps the local admin entry.

## Org switcher, invitations, member management

(SaaS team plan + self-host multi-user.)

- `components/org-switcher.tsx` — separate control in the chat sidebar.
  Shows the active workspace even for a single workspace, with a **Members**
  link in the menu. When billing is configured, the menu also offers **New
  workspace**, plan and seat labels, and the active workspace's billing actions.
  Switching calls `authClient.organization.setActive` then hard-navigates
  to `/app`.
- `components/new-workspace-dialog.tsx` — create-new-workspace modal,
  opened from the switcher when billing is configured. Calls
  `authClient.organization.create`. New workspaces start on Free (3
  agents, 1 member, no invites); upgrade to Team from the switcher
  after switching to the new workspace.
- `components/invite-dialog.tsx` — invite-by-email modal for org
  owners/admins. Calls `authClient.organization.inviteMember`. Shows a
  live seats-remaining counter from `/api/org`; the server-side
  invitation hook checks current membership before creating a new invitation
  and returns `PLAN_SEAT_LIMIT` when full. Better Auth rechecks the cap when
  the invitee accepts. At the cap the
  pane keeps the cap banner and its Cancel exit and offers a **Manage
  seats** button that opens the Stripe Customer Portal (`POST
  /api/billing/portal`) — the only place seats actually increase — with
  a friendly retryable error shown inline if the portal can't open.
  After a successful invite the success pane names the recipient and
  offers **Invite another** (a fresh form, confirmation kept above it) and
  **Done** (closes), with initial focus on Done. Self-host (`seats:
  null`) still shows the normal form.
- `app/app/invitations/page.tsx` — accept/reject pending invitations
  (`authClient.organization.listUserInvitations` +
  `acceptInvitation`/`rejectInvitation`). Reads `organizationName`
  (top-level string in better-auth's response, not a nested object).
  Acceptance confirms the workspace by name. **Open workspace** activates
  it and reloads chat with that workspace's data. Accept and reject both
  refresh the account-menu badge and clear the handled invitation.
- `app/app/members/page.tsx` — roster and workspace member management.
  Starts on the active workspace and offers tabs for two to four workspaces
  or a picker for five or more. The selection applies to this page. It
  leaves the active chat workspace in place. Owners and admins can **Invite
  member** when the selected workspace's effective plan supports invitations.
  The dialog names the destination and the pending list refreshes after sending.
  The billing portal is available from the invitation dialog for the active
  workspace. The roster loads independently of pending invitations, which
  only workspace owners and admins can request. Roster via `listMembers` — one role indicator per
  row: the role select for viewers who can change the role, a static
  badge otherwise (read-only viewers, self rows, owner rows seen by
  non-owner managers). **What can each role do?** explains permissions.
  Role changes and removals require confirmation that names the member
  and workspace. Remove a member via `removeMember`; change a member's role
  (member↔admin↔owner) via `updateMemberRole` — the Owner option
  appears in the dropdown only when the viewer is an owner, enabling
  ownership transfer: promote someone to owner, then Leave (the Leave
  button appears once `ownerCount > 1`). Cancel a pending invitation
  via `cancelInvitation` + `resetInvitationsCache`. Non-admins see
  only the roster + a **Leave** button on their own row (self-removal
  via `leaveWorkspace` — better-auth guards the sole-owner case with
  `YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER`; the UI hides
  the Leave button entirely when the viewer is the sole owner rather
  than offering a dead button). The Remove button hides when the
  target is an owner and the viewer isn't (server blocks admins from
  removing owners). The page refreshes the workspace data after membership
  and invitation changes so the invite dialog uses current seat counts. An **over-limit
  banner** (amber) surfaces the post-cancellation state where a
  downgraded Team org has more members than the Free 1-member cap —
  informational only. The invitation hook blocks new invites and
  `membershipLimit` checks acceptance. In SaaS, a Postgres advisory lock
  covers the seat check and acceptance per workspace across app replicas.
  If the last seat fills, the other invitation stays pending. Redirects to `/app` under solo
  mode (no multi-user meaning). **Invite member** is available for self-host
  workspaces and Team plans. Billing buttons
  (Upgrade plan + Manage subscription) in the switcher follow the server's
  `canManageAgents` check. The menu names the active workspace and the server
  rejects billing actions if that workspace changed in another tab.
- `lib/org-members.ts` — typed wrappers around the better-auth
  organization client (`listMembers`, `removeMember`, `leaveWorkspace`,
  `updateMemberRole` (accepts `"owner"` for ownership transfer),
  `listInvitations` (filters to `status === "pending"` — better-auth
  returns all invitations incl. accepted/rejected/cancelled, never
  deleting rows), `cancelInvitation`). Reads and member mutations carry
  the selected workspace ID. Cancellation uses the invitation ID and
  Better Auth authorizes it against the invitation's workspace. These helpers return
  `{data, error}` with the error `code` preserved so the UI can map
  `YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER` and
  `YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER` to friendly messages.
  No new API routes — these call `/api/auth/organization/*` via the
  mounted better-auth handler. Permission checks (owner/admin can
  remove; sole owner can't leave; non-admins blocked) are enforced
  server-side by better-auth; the page only hides controls for
  non-admins, the backstop is server-side. Removing a member needs no
  plan-enforcement check — it only ever increases `seatsRemaining`;
  seat checks read the live member count, so removal frees a seat.
- `app/api/org/route.ts` — GET returning the user's orgs + roles +
  per-org plan/seats/memberCount + active org + canCreateOrg
  (read-only aggregate — LEFT JOINs `subscriptions` so Free orgs appear
  with `plan: "free"`). Creation + invites go through the better-auth
  client directly (the server-side gates enforce the plan).

## Email verification + password reset

Env-gated via `RESEND_API_KEY` (`lib/email/` — `client.ts` Resend singleton +
`EMAIL_ENABLED` flag, `templates.ts` builders). When set:
`requireEmailVerification: true`, `requireLocalEmailVerified: true`,
`sendVerificationEmail` + `sendResetPassword` callbacks via Resend,
`/verify-email` callback page, `/forgot-password` + `/reset-password` flow
pages, signup shows "check your email" screen. When unset: graceful fallback
(no verification, accounts work immediately, forgot-password link hidden).

- `sendOnSignIn: false` — verification email is NOT auto-sent on every login
  attempt (avoids spam). Instead, the login page catches the 403 "email not
  verified" error and shows a "Resend verification email" button.
- The `sendVerificationEmail` callback sends users to `/verify-email`
  for both automatic signup emails and manual resends. It preserves a
  validated local destination, such as the catalog listing that led to
  signup, so the user can continue there after signing in.
- The `/verify-email` page does NOT call `authClient.verifyEmail()` — Better
  Auth verifies the token server-side before redirecting. The page just
  checks for `?error=` param (failure) vs no error (success).
- Login + signup redirect from `useEffect`, never from render (avoids React
  warnings + a brief form flash), and use `window.location.href` (hard
  navigation) after
  successful auth to avoid client-side session hydration races.
- Password reset request calls `authClient.requestPasswordReset`
  (anti-enumeration); the reset form reads `?token=` and calls
  `authClient.resetPassword`.
- Invitations send email when configured (`invitationEmail` template).
  Better Auth requires a verified account email to list invitations. On
  deployments without Resend, recipients can use the pending-invitations
  badge after signing in through a provider that verifies their email.
  Invitations explains the requirement when the account email is unverified.

## Future / extension points

- **Account settings page (link/unlink providers):** let signed-in users add
  password access to a social-only account, or link additional social
  providers to a password account. Better Auth supports this server-side via
  `/api/auth/link-password` and `/api/auth/link-social` — needs UI.

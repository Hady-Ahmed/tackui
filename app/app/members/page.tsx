"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useOrgs, type OrgMembership } from "@/lib/billing/use-orgs";
import { useBilling } from "@/lib/billing/use-billing";
import { getPlanLimits } from "@/lib/billing/plans";
import { resetInvitationsCache } from "@/lib/billing/use-invitations";
import { authClient } from "@/lib/auth/auth-client";
import { BackToChat } from "@/components/back-to-chat";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InviteDialog } from "@/components/invite-dialog";
import {
  listMembers,
  removeMember,
  leaveWorkspace,
  updateMemberRole,
  listInvitations,
  cancelInvitation,
  type OrgMember,
  type SentInvitation,
  type OrgMemberError,
} from "@/lib/org-members";

/**
 * Members can see the workspace roster. Owners and admins can also
 * manage roles and invitations, subject to Better Auth's permissions.
 *
 * Uses better-auth's organization client via lib/org-members.ts. The
 * server-side permission checks (owner/admin can remove; sole owner
 * can't leave; non-admins blocked) are enforced by better-auth — this
 * page only hides the controls for non-admins, the backstop is
 * server-side.
 *
 * Solo mode (AUTH_DISABLED=true) redirects to /app — there's no
 * multi-user meaning when everyone is the single synthetic admin.
 */
const ONLY_OWNER_CODE = "YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER";

const WORKSPACE_ROLES = {
  member: { label: "Member", access: "use workspace agents and view the roster" },
  admin: { label: "Admin", access: "manage agents, send invitations, and change roles for members and admins" },
  owner: { label: "Owner", access: "manage the workspace and grant ownership to others" },
} as const;
type WorkspaceRole = keyof typeof WORKSPACE_ROLES;
type MemberChange =
  | { type: "role"; member: OrgMember; from: WorkspaceRole; to: WorkspaceRole }
  | { type: "remove"; member: OrgMember };

export default function MembersPage() {
  const { config, loading: configLoading } = useAuthConfig();
  const { orgs, activeOrgId, loading: orgsLoading, refresh: refreshOrgs } = useOrgs();
  const router = useRouter();
  const [viewedOrgId, setViewedOrgId] = useState<string>();
  const id = useId();
  const activeOrg = orgs.find((org) => org.id === activeOrgId);
  const viewedOrg = orgs.find((org) => org.id === viewedOrgId) ?? activeOrg ?? orgs[0];
  const workspaces = activeOrg ? [activeOrg, ...orgs.filter((org) => org.id !== activeOrgId)] : orgs;
  const useTabs = workspaces.length > 1 && workspaces.length <= 4;

  useEffect(() => {
    if (!configLoading && config?.authDisabled) router.replace("/app");
  }, [configLoading, config?.authDisabled, router]);

  if (config?.authDisabled) return null;

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-2xl px-4 py-6 text-zinc-900 md:px-6 md:py-10 dark:text-zinc-100">
        <header className="mb-6 flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">Members</h1>
          <BackToChat />
        </header>

        {configLoading || (!viewedOrg && orgsLoading) ? (
          <p role="status" className="text-sm text-zinc-500">Loading workspaces…</p>
        ) : !viewedOrg ? (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm text-zinc-500">Couldn&apos;t load your workspaces.</p>
            <button type="button" className="text-sm underline" onClick={refreshOrgs}>Retry</button>
          </div>
        ) : (
          <>
            {useTabs ? (
              <div role="tablist" aria-label="Workspaces" className="mb-5 flex gap-1 overflow-x-auto rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900">
                {workspaces.map((org, index) => {
                  const selected = org.id === viewedOrg.id;
                  return (
                    <button
                      key={org.id}
                      id={`${id}-${org.id}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={`${id}-roster`}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setViewedOrgId(org.id)}
                      onKeyDown={(event) => {
                        const { key } = event;
                        if (key !== "Home" && key !== "End" && key !== "ArrowLeft" && key !== "ArrowRight") return;
                        event.preventDefault();
                        let next = 0;
                        if (key === "End") next = workspaces.length - 1;
                        if (key === "ArrowLeft") next = (index + workspaces.length - 1) % workspaces.length;
                        if (key === "ArrowRight") next = (index + 1) % workspaces.length;
                        setViewedOrgId(workspaces[next].id);
                        event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
                      }}
                      className="min-h-9 max-w-60 shrink-0 truncate rounded-md px-3 text-sm font-medium text-zinc-600 hover:text-zinc-950 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 aria-selected:bg-white aria-selected:text-zinc-950 aria-selected:shadow-xs dark:text-zinc-400 dark:hover:text-zinc-100 dark:aria-selected:bg-zinc-800 dark:aria-selected:text-zinc-50"
                      title={org.name}
                    >
                      {org.name}
                    </button>
                  );
                })}
              </div>
            ) : workspaces.length > 1 && (
              <label className="mb-5 block max-w-sm text-sm font-medium">
                Workspace
                <select value={viewedOrg.id} onChange={(event) => setViewedOrgId(event.target.value)}
                  className="mt-1 block w-full rounded-lg border border-zinc-300 px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900">
                  {workspaces.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
                </select>
              </label>
            )}

            <div id={useTabs ? `${id}-roster` : undefined} role={useTabs ? "tabpanel" : undefined}
              aria-labelledby={useTabs ? `${id}-${viewedOrg.id}` : undefined} tabIndex={useTabs ? 0 : undefined}>
              <WorkspaceRoster
                key={viewedOrg.id}
                workspace={viewedOrg}
                isActive={viewedOrg.id === activeOrgId}
                refreshOrgs={refreshOrgs}
                onLeaveWorkspace={() => {
                  refreshOrgs();
                  if (viewedOrg.id === activeOrgId) {
                    router.push("/app");
                    router.refresh();
                  } else {
                    setViewedOrgId((selected) => selected === viewedOrg.id ? activeOrgId : selected);
                  }
                }}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function WorkspaceRoster({ workspace, isActive, refreshOrgs, onLeaveWorkspace }: {
  workspace: OrgMembership;
  isActive: boolean;
  refreshOrgs: () => void;
  onLeaveWorkspace: () => void;
}) {
  const { billing, loading: billingLoading } = useBilling();
  const { data: session } = authClient.useSession();
  const organizationId = workspace.id;

  const [members, setMembers] = useState<OrgMember[]>([]);
  const [invitations, setInvitations] = useState<SentInvitation[]>([]);
  const [loading, setLoading] = useState(true);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [invitationError, setInvitationError] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actioning, setActioning] = useState<string | null>(null);
  const [memberChange, setMemberChange] = useState<MemberChange | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const myId = session?.user?.id;
  const roles = workspace.role.split(",").map((role) => role.trim());
  const amOwner = roles.includes("owner");
  const canManage = amOwner || roles.includes("admin");
  const limits = getPlanLimits(workspace.plan);
  const canInvite = canManage && limits.maxMembers === null;
  const ownerCount = members.filter((m) =>
    m.role.split(",").map((r) => r.trim()).includes("owner"),
  ).length;
  const memberCap = limits.maxMembers ?? workspace.seats;
  const overMemberCap =
    canManage && memberCap !== null && members.length > memberCap;

  const loadRoster = useCallback(() => {
    return listMembers(organizationId).then(
      (result) => {
        setRosterError(result.error?.message ?? null);
        if (!result.error) setMembers(result.data ?? []);
      },
      () => setRosterError("Couldn't load workspace members. Try again."),
    ).finally(() => setLoading(false));
  }, [organizationId]);

  const latestInvitationRequest = useRef(0);
  const loadPendingInvitations = useCallback(() => {
    const request = ++latestInvitationRequest.current;
    return listInvitations(organizationId).then(
      (result) => {
        if (request !== latestInvitationRequest.current) return;
        setInvitationError(result.error?.message ?? null);
        if (!result.error) setInvitations(result.data ?? []);
      },
      () => {
        if (request === latestInvitationRequest.current) setInvitationError("Couldn't load pending invitations. Try again.");
      },
    );
  }, [organizationId]);

  useEffect(() => {
    void loadRoster();
  }, [loadRoster]);
  useEffect(() => {
    if (canManage) void loadPendingInvitations();
  }, [canManage, loadPendingInvitations]);

  function messageFor(err: OrgMemberError, fallback: string): string {
    if (err.code === ONLY_OWNER_CODE) {
      return "You're the only owner — transfer ownership or delete the workspace first.";
    }
    if (
      err.code === "YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER" ||
      err.code === "UNAUTHORIZED"
    ) {
      return "You don't have permission to do that.";
    }
    return fallback;
  }

  async function confirmMemberChange() {
    if (!memberChange || actioning) return;
    const { member } = memberChange;
    const removing = memberChange.type === "remove";
    setActioning(member.id);
    setError(null);
    setNotice(null);
    try {
      const result = memberChange.type === "remove"
        ? await removeMember(member.id, organizationId)
        : await updateMemberRole(member.id, memberChange.to, organizationId);
      if (result.error) {
        setError(messageFor(result.error, removing ? "Failed to remove member" : "Failed to update role"));
        return;
      }
      setNotice(removing ? "Member removed." : "Role updated.");
      if (removing) refreshOrgs();
      await loadRoster();
    } catch {
      setError("Couldn't reach the server. Try again.");
    } finally {
      setActioning(null);
      setMemberChange(null);
    }
  }

  async function onLeave(member: OrgMember) {
    if (actioning) return;
    setActioning(member.id);
    setError(null);
    setNotice(null);
    try {
      const result = await leaveWorkspace(organizationId);
      if (result.error) {
        setError(messageFor(result.error, "Couldn’t leave the workspace. Try again."));
        return;
      }
      onLeaveWorkspace();
    } catch {
      setError("Couldn’t confirm whether you left. Refresh your workspace list before retrying.");
    } finally {
      setActioning(null);
    }
  }

  async function onCancel(inv: SentInvitation) {
    if (actioning) return;
    setActioning(inv.id);
    setError(null);
    setNotice(null);
    try {
      const result = await cancelInvitation(inv.id);
      if (result.error) {
        setError(messageFor(result.error, "Couldn’t cancel the invitation. Try again."));
        return;
      }
      setNotice("Invitation cancelled.");
      resetInvitationsCache();
      refreshOrgs();
      await loadPendingInvitations();
    } catch {
      setError("Couldn’t confirm the cancellation. Refresh pending invitations before retrying.");
    } finally {
      setActioning(null);
    }
  }

  const removing = memberChange?.type === "remove";
  const affectedPerson = memberChange?.member.name || memberChange?.member.email || "this member";
  const confirmationMessage = memberChange?.type === "role"
    ? `Change ${affectedPerson}’s role in ${workspace.name} from ${WORKSPACE_ROLES[memberChange.from].label} to ${WORKSPACE_ROLES[memberChange.to].label}? They’ll be able to ${WORKSPACE_ROLES[memberChange.to].access}.`
    : `Remove ${affectedPerson} from ${workspace.name}? They’ll lose access to this workspace.`;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3 dark:border-zinc-800">
        <div className="min-w-0">
          <h2 className="break-words text-lg font-semibold">{workspace.name}</h2>
          {(isActive || workspace.seats !== null) && (
            <p className="mt-0.5 text-sm text-zinc-500 dark:text-zinc-400">
              {isActive && "Active in chat"}
              {isActive && workspace.seats !== null && " · "}
              {workspace.seats !== null && `${workspace.memberCount}/${workspace.seats} seats`}
            </p>
          )}
        </div>
        {canInvite && (
          <button type="button" onClick={() => setInviteOpen(true)} disabled={actioning !== null}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50">
            Invite member
          </button>
        )}
      </div>

      {canInvite && !memberChange && (
        <InviteDialog
          open={inviteOpen}
          workspace={workspace}
          canManageSeats={isActive && !billingLoading && billing !== null}
          onClose={() => setInviteOpen(false)}
          onInvited={() => {
            refreshOrgs();
            void loadPendingInvitations();
          }}
        />
      )}

      {memberChange && (
        <ConfirmDialog
          label={removing ? "Remove member" : "Change member role"}
          message={confirmationMessage}
          confirmLabel={removing ? "Remove member" : "Change role"}
          confirmingLabel={removing ? "Removing…" : "Saving…"}
          tone={removing ? "danger" : "primary"}
          busy={actioning !== null}
          onCancel={() => setMemberChange(null)}
          onConfirm={() => void confirmMemberChange()}
        />
      )}

      {error && (
        <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="mt-4 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300">
          {notice}
        </div>
      )}

      {loading ? (
        <p className="mt-8 text-sm text-zinc-500">Loading…</p>
      ) : (
        <>
          {/* Over-limit banner — surfaces the post-cancellation state
              where a downgraded Team org has more members than the
              Free 1-member cap. Informational only; nothing breaks,
              the server blocks new invites until the owner removes
              members or upgrades. */}
          {overMemberCap && (
            <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
              This workspace is over the {limits.label} plan&apos;s{" "}
              {memberCap}-member limit. Remove {members.length - memberCap}{" "}
              member{members.length - memberCap === 1 ? "" : "s"} to get within the limit.
              {billing && (isActive ? " You can also upgrade from the workspace switcher." : " Switch to this workspace in chat before upgrading its plan.")}
            </div>
          )}

          {/* Members roster */}
          <h3 className="sr-only">Workspace roster</h3>
          {canManage && !rosterError && (
            <details className="my-2 text-sm text-zinc-600 dark:text-zinc-400">
              <summary className="w-fit cursor-pointer rounded px-1 py-1 font-medium">What can each role do?</summary>
              <dl className="mt-1 space-y-1.5 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                {Object.values(WORKSPACE_ROLES).map(({ label, access }) => (
                  <div key={label} className="grid grid-cols-[4.5rem_1fr] gap-2">
                    <dt className="font-medium text-zinc-900 dark:text-zinc-100">{label}</dt>
                    <dd className="first-letter:uppercase">{access}.</dd>
                  </div>
                ))}
              </dl>
            </details>
          )}
          {rosterError ? (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <p role="alert" className="text-sm text-red-700 dark:text-red-300">{rosterError}</p>
              <button type="button" onClick={() => void loadRoster()} className="text-sm underline">Retry</button>
            </div>
          ) : members.length === 0 ? (
            <p className="mt-2 text-sm text-zinc-500">No members found.</p>
          ) : (
            <ul className="mt-2 divide-y divide-zinc-200 dark:divide-zinc-800">
              {members.map((m) => {
                const isMe = m.userId === myId;
                const memberRoles = m.role.split(",").map((role) => role.trim());
                const isOwner = memberRoles.includes("owner");
                const currentRole = isOwner ? "owner" : memberRoles.includes("admin") ? "admin" : "member";
                // Exactly when the viewer may change this member's role:
                // a manager, not the member themself, and on owner rows
                // another owner (the server blocks admins from touching
                // owners). The row renders ONE role indicator — this
                // select when it allows, the static badge otherwise
                // (#491).
                const canChangeRole =
                  canManage && !isMe && (!isOwner || amOwner);
                return (
                  <li
                    key={m.id}
                    className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium">
                        {m.name || m.email || "Unknown"}
                        {isMe && (
                          <span className="ml-2 text-xs text-zinc-400">(you)</span>
                        )}
                      </p>
                      <p className="truncate text-sm text-zinc-500">
                        {m.email}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {!canChangeRole && (
                        <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-xs font-medium capitalize text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                          {m.role}
                        </span>
                      )}

                      {/* Role change — hidden on self; on owner rows
                          only shown to other owners (server blocks
                          admins from touching owners). Includes the
                          "Owner" option only when the viewer is an
                          owner, enabling ownership transfer: promote
                          someone to owner, then Leave (appears once
                          ownerCount > 1). */}
                      {canChangeRole && (
                        <select
                          value={currentRole}
                          aria-label={`Role for ${m.name || m.email}`}
                          onChange={(event) => {
                            const to = event.target.value as WorkspaceRole;
                            if (currentRole !== to) setMemberChange({ type: "role", member: m, from: currentRole, to });
                          }}
                          disabled={actioning !== null}
                          className="rounded-lg border border-zinc-300 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                        >
                          <option value="member">Member</option>
                          <option value="admin">Admin</option>
                          {amOwner && <option value="owner">Owner</option>}
                        </select>
                      )}

                      {/* Leave (self) — hidden for the sole owner (the
                          server blocks it with the only-owner error; no
                          point offering a dead button). */}
                      {isMe && !(isOwner && ownerCount <= 1) && (
                        <button
                          onClick={() => onLeave(m)}
                          disabled={actioning !== null}
                          className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300"
                        >
                          {actioning === m.id ? "Leaving…" : "Leave"}
                        </button>
                      )}

                      {/* Remove (admin/owner only, not self, not an owner
                          unless the viewer is also an owner — the server
                          blocks admins from removing owners). */}
                      {canManage && !isMe && (!isOwner || amOwner) && (
                        <button
                          onClick={() => setMemberChange({ type: "remove", member: m })}
                          disabled={actioning !== null}
                          className="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-medium text-red-600 disabled:opacity-50 dark:border-red-800 dark:text-red-400"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {/* Pending invitations */}
          {canManage && (invitations.length > 0 || invitationError) && (
            <>
              <h3 className="mt-8 text-sm font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                Pending invitations
              </h3>
              {invitationError && (
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <p role="alert" className="text-sm text-red-700 dark:text-red-300">{invitationError}</p>
                  <button type="button" onClick={() => void loadPendingInvitations()} className="text-sm underline">Retry invitations</button>
                </div>
              )}
              <ul className="mt-2 divide-y divide-zinc-200 dark:divide-zinc-800">
                {invitations.map((inv) => (
                  <li
                    key={inv.id}
                    className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium">{inv.email}</p>
                      <p className="text-sm text-zinc-500">
                        Invited as {inv.role}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-950 dark:text-amber-300">
                        pending
                      </span>
                      <button
                        onClick={() => onCancel(inv)}
                        disabled={actioning !== null}
                        className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300"
                      >
                        {actioning === inv.id ? "Cancelling…" : "Cancel invite"}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </>
  );
}

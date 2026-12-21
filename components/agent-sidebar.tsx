"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useThreads, useAgent } from "@copilotkit/react-core/v2";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";
import type { RequiredPlan } from "@/lib/catalog/catalog.config";
import { planSatisfies, type PlanId } from "@/lib/billing/plans";
import { useBilling } from "@/lib/billing/use-billing";
import { ConfirmDialog } from "./confirm-dialog";
import { AccountMenu } from "./account-menu";
import { ThemeToggle } from "./theme-toggle";
import { MissionList } from "./missions/mission-list";

function planLabel(required: RequiredPlan): string {
  return required === "pro" ? "Pro" : "Team";
}

/**
 * Resolved state-dot spec for an agent's avatar corner — null = no dot.
 * Precedence: Paused (amber) > plan-locked (blue). Removed agents get no
 * dot (the "Removed" chip carries it); healthy managed agents get none
 * either. No reachability dot: a green probe only proves the endpoint
 * answered *something* — not that the agent works — so it read as false
 * reassurance. Dead endpoints surface at run time, and the edit surface
 * keeps an explicit "Test connection" button. Shared by the expanded
 * rows and the collapsed rail — one source of truth for the precedence
 * order.
 */
interface DotSpec {
  cls: string;
  title: string;
  aria: string;
}

function agentDot(agent: PublicAgent, plan: string | null): DotSpec | null {
  const removed = Boolean(agent.templateRemovedAt);
  const paused = !removed && Boolean(agent.templateUnpublished);
  // Plan-gated install whose template's requiredPlan outranks the
  // viewer's plan (gated-after-install, or the org downgraded).
  // SaaS-only: plan is null without billing; self-host never gates.
  const planLocked =
    !removed &&
    !paused &&
    plan != null &&
    !!agent.templateRequiredPlan &&
    !planSatisfies(plan as PlanId, agent.templateRequiredPlan);
  if (paused) {
    return {
      cls: "bg-amber-400",
      title: "Paused — the listing is unpublished",
      aria: "Paused — the listing is unpublished",
    };
  }
  if (planLocked && agent.templateRequiredPlan) {
    const label = planLabel(agent.templateRequiredPlan);
    return {
      cls: "bg-blue-500",
      title: `Requires the ${label} plan`,
      aria: `Requires the ${label} plan`,
    };
  }
  return null;
}

/**
 * The state dot as a corner overlay on the row avatar (white ring keeps
 * it legible where it crosses the avatar's edge). `titled` adds the
 * hover tooltip + aria label — the expanded rows use it; the collapsed
 * rail omits it since its button title/aria covers the whole tile.
 */
function AgentDot({ dot, titled = true }: { dot: DotSpec; titled?: boolean }) {
  return (
    <span
      // role="img": aria-label on a bare span is ignored by assistive
      // tech — the img role makes the status announcement land.
      role="img"
      className={`absolute -bottom-0.5 -right-0.5 inline-block h-2 w-2 rounded-full border border-white dark:border-zinc-950 ${dot.cls}`}
      title={titled ? dot.title : undefined}
      aria-label={titled ? dot.aria : undefined}
    />
  );
}

interface AgentSidebarProps {
  agents: PublicAgent[];
  activeAgent: string;
  activeThreadId: string;
  onSelectAgent: (id: string) => void;
  onNewChat: () => void;
  onSelectThread: (threadId: string) => void;
  missions: PublicMission[];
  /** False when the missions API is unavailable (503) — hide the section. */
  missionsEnabled: boolean;
  activeMissionId: string | null;
  onSelectMission: (id: string) => void;
  onNewMission: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function AgentSidebar({
  agents,
  activeAgent,
  activeThreadId,
  onSelectAgent,
  onNewChat,
  onSelectThread,
  missions,
  missionsEnabled,
  activeMissionId,
  onSelectMission,
  onNewMission,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
}: AgentSidebarProps) {
  // The viewer's org plan (null when billing isn't configured —
  // self-host, or SaaS without Stripe). Cached module-level and already
  // fetched by the AccountMenu in this sidebar, so no extra request.
  const { billing } = useBilling();
  const plan = billing?.plan ?? null;

  const selectAgentAndClose = useCallback(
    (id: string) => {
      onSelectAgent(id);
      onCloseMobile();
    },
    [onSelectAgent, onCloseMobile],
  );
  const newChatAndClose = useCallback(() => {
    onNewChat();
    onCloseMobile();
  }, [onNewChat, onCloseMobile]);
  const selectThreadAndClose = useCallback(
    (threadId: string) => {
      onSelectThread(threadId);
      onCloseMobile();
    },
    [onSelectThread, onCloseMobile],
  );
  const selectMissionAndClose = useCallback(
    (id: string) => {
      onSelectMission(id);
      onCloseMobile();
    },
    [onSelectMission, onCloseMobile],
  );
  const newMissionAndClose = useCallback(() => {
    onNewMission();
    onCloseMobile();
  }, [onNewMission, onCloseMobile]);

  return (
    <>
      {/* Desktop sidebar — inline, collapsible. Hidden on mobile (<md). */}
      <aside
        className={`hidden md:flex flex-col overflow-hidden border-r border-zinc-200 bg-white transition-[width] duration-200 ease-in-out dark:border-zinc-800 dark:bg-zinc-950 ${
          collapsed ? "w-14 items-center py-3" : "w-64"
        }`}
      >
        {collapsed ? (
          <CollapsedContent
            agents={agents}
            activeAgent={activeAgent}
            plan={plan}
            missions={missions}
            missionsEnabled={missionsEnabled}
            activeMissionId={activeMissionId}
            onSelectMission={onSelectMission}
            onNewMission={onNewMission}
            onSelectAgent={onSelectAgent}
            onNewChat={onNewChat}
            onToggleCollapse={onToggleCollapse}
          />
        ) : (
          <ExpandedContent
            agents={agents}
            activeAgent={activeAgent}
            activeThreadId={activeThreadId}
            plan={plan}
            missions={missions}
            missionsEnabled={missionsEnabled}
            activeMissionId={activeMissionId}
            onSelectMission={onSelectMission}
            onNewMission={onNewMission}
            onSelectAgent={onSelectAgent}
            onNewChat={onNewChat}
            onSelectThread={onSelectThread}
            onToggleCollapse={onToggleCollapse}
          />
        )}
      </aside>

      {/* Mobile drawer — fixed overlay with backdrop. Always rendered
          and animated via CSS transform/opacity (no mount/unmount
          flicker). Hidden on desktop (md:hidden). */}
      <div className="md:hidden">
        <div
          className={`fixed inset-0 z-40 bg-black/40 transition-opacity duration-200 ease-in-out ${
            mobileOpen ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
          onClick={onCloseMobile}
          aria-hidden="true"
        />
        <aside
          className={`fixed inset-y-0 left-0 z-50 flex w-64 flex-col overflow-hidden border-r border-zinc-200 bg-white shadow-xl transition-[transform,visibility] duration-200 ease-in-out dark:border-zinc-800 dark:bg-zinc-950 ${
            mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full"
          }`}
        >
          <ExpandedContent
            agents={agents}
            activeAgent={activeAgent}
            activeThreadId={activeThreadId}
            plan={plan}
            missions={missions}
            missionsEnabled={missionsEnabled}
            activeMissionId={activeMissionId}
            onSelectMission={selectMissionAndClose}
            onNewMission={newMissionAndClose}
            onSelectAgent={selectAgentAndClose}
            onNewChat={newChatAndClose}
            onSelectThread={selectThreadAndClose}
            onToggleCollapse={onCloseMobile}
            isMobile
          />
        </aside>
      </div>
    </>
  );
}

function ExpandedContent({
  agents,
  activeAgent,
  activeThreadId,
  plan,
  missions,
  missionsEnabled,
  activeMissionId,
  onSelectMission,
  onNewMission,
  onSelectAgent,
  onNewChat,
  onSelectThread,
  onToggleCollapse,
  isMobile = false,
}: {
  agents: PublicAgent[];
  activeAgent: string;
  activeThreadId: string;
  /** Viewer's org plan (null when billing isn't configured — never gate). */
  plan: string | null;
  missions: PublicMission[];
  missionsEnabled: boolean;
  activeMissionId: string | null;
  onSelectMission: (id: string) => void;
  onNewMission: () => void;
  onSelectAgent: (id: string) => void;
  onNewChat: () => void;
  onSelectThread: (threadId: string) => void;
  onToggleCollapse: () => void;
  isMobile?: boolean;
}) {
  const missionThreadIds = new Set(missions.map((mission) => mission.threadId));
  // The mission view takes over <main>; don't keep the previous agent or
  // thread row highlighted as if it were the selected surface too.
  const missionActive = activeMissionId !== null;
  return (
    <>
      <div className="flex items-center justify-between border-b border-zinc-200 p-4 dark:border-zinc-800">
        <div>
          <h1 className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
            TackUI
          </h1>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            Unified agent frontend
          </p>
        </div>
        <button
          onClick={onToggleCollapse}
          title={isMobile ? "Close sidebar" : "Collapse sidebar"}
          className="shrink-0 rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          aria-label={isMobile ? "Close sidebar" : "Collapse sidebar"}
        >
          {isMobile ? (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 16 16"
              fill="currentColor"
              className="h-4 w-4"
            >
              <path
                fillRule="evenodd"
                d="M4.22 4.22a.75.75 0 0 1 1.06 0L8 6.94l2.72-2.72a.75.75 0 1 1 1.06 1.06L9.06 8l2.72 2.72a.75.75 0 1 1-1.06 1.06L8 9.06l-2.72 2.72a.75.75 0 0 1-1.06-1.06L6.94 8 4.22 5.28a.75.75 0 0 1 0-1.06Z"
                clipRule="evenodd"
              />
            </svg>
          ) : (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 16 16"
              fill="currentColor"
              className="h-4 w-4"
            >
              <path
                fillRule="evenodd"
                d="M9.78 4.22a.75.75 0 0 1 0 1.06L7.06 8l2.72 2.72a.75.75 0 1 1-1.06 1.06L5.47 8.53a.75.75 0 0 1 0-1.06l3.25-3.25a.75.75 0 0 1 1.06 0Z"
                clipRule="evenodd"
              />
            </svg>
          )}
        </button>
      </div>

      <div className="p-3">
        <button
          onClick={onNewChat}
          className="flex w-full items-center justify-center rounded-lg border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          + New Chat
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-2 pb-4">
        <div className="flex items-center gap-1 px-2 py-1">
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-400">
            Agents
          </p>
          <div className="ml-auto flex items-center gap-0.5">
            <Link
              href="/app/catalog"
              title="Browse catalog"
              aria-label="Browse catalog"
              className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
            >
              {/* Open-book glyph — the agent catalog. */}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 16 16"
                fill="currentColor"
                className="h-4 w-4"
                aria-hidden="true"
              >
                <path d="M7.25 3.68772C6.25693 3.24568 5.15715 3 4 3C3.44413 3 2.9015 3.05669 2.37757 3.16462C2.15412 3.21064 2 3.4115 2 3.63964V11.6344C2 11.9794 2.34235 12.2215 2.67903 12.1459C3.10405 12.0504 3.54614 12 4 12C5.1977 12 6.31344 12.3509 7.25 12.9556V3.68772Z" />
                <path d="M8.75 12.9556C9.68656 12.3509 10.8023 12 12 12C12.4539 12 12.8959 12.0504 13.321 12.1459C13.6577 12.2215 14 11.9794 14 11.6344V3.63964C14 3.4115 13.8459 3.21064 13.6224 3.16462C13.0985 3.05669 12.5559 3 12 3C10.8428 3 9.74308 3.24568 8.75 3.68772V12.9556Z" />
              </svg>
            </Link>
            <Link
              href="/knowledge"
              title="Knowledge bases"
              aria-label="Knowledge bases"
              className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
            >
              {/* Database glyph — the knowledge bases (the reusable
                  document corpora agents attach in the builder). */}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 16 16"
                fill="currentColor"
                className="h-4 w-4"
                aria-hidden="true"
              >
                <path d="M8 7c3.314 0 6-1.343 6-3s-2.686-3-6-3-6 1.343-6 3 2.686 3 6 3Z" />
                <path d="M8 8.5c1.84 0 3.579-.37 4.914-1.037A6.33 6.33 0 0 0 14 6.78V8c0 1.657-2.686 3-6 3S2 9.657 2 8V6.78c.346.273.72.5 1.087.683C4.42 8.131 6.16 8.5 8 8.5Z" />
                <path d="M8 12.5c1.84 0 3.579-.37 4.914-1.037.366-.183.74-.41 1.086-.684V12c0 1.657-2.686 3-6 3s-6-1.343-6-3v-1.22c.346.273.72.5 1.087.683C4.42 12.131 6.16 12.5 8 12.5Z" />
              </svg>
            </Link>
            <Link
              href="/agents?add=1"
              title="Add agent"
              aria-label="Add agent"
              className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
            >
              {/* Plus glyph — the one agent entry point: opens /agents with
                  the add panel open (builder form by default; org admins
                  can flip to the connect-your-own-backend form). Members
                  build agents here too — the builder is
                  member-accessible. */}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="currentColor"
                className="h-4 w-4"
                aria-hidden="true"
              >
                <path d="M12 5.25a.75.75 0 0 1 .75.75v5.25H18a.75.75 0 0 1 0 1.5h-5.25V18a.75.75 0 0 1-1.5 0v-5.25H6a.75.75 0 0 1 0-1.5h5.25V6a.75.75 0 0 1 .75-.75Z" />
              </svg>
            </Link>
          </div>
        </div>
        <ul className="space-y-0.5">
          {agents.map((agent) => {
            const removed = Boolean(agent.templateRemovedAt);
            // Deactivated template (reversible kill switch) — distinct
            // from tombstones: re-show restores the agent.
            const paused = !removed && Boolean(agent.templateUnpublished);
            // Plan-gated install whose template's requiredPlan outranks
            // the viewer's plan (gated-after-install, or the org
            // downgraded) — the third silently-dead state. Not muted:
            // unlike Removed/Paused it's recoverable by upgrading.
            // SaaS-only: plan is null without billing; self-host never
            // gates. Chip precedence: Removed > Paused > plan-locked.
            const planLocked =
              plan != null &&
              !removed &&
              !paused &&
              !!agent.templateRequiredPlan &&
              !planSatisfies(plan as PlanId, agent.templateRequiredPlan);
            // Both dead states get the same muted row treatment (bg +
            // opacity); the chip tells them apart.
            const muted = removed || paused;
            // State dot for the avatar's corner (shared resolver with
            // the collapsed rail): amber = Paused, blue = plan-locked,
            // probe colors for manual agents; removed + healthy managed
            // agents show none.
            const dot = agentDot(agent, plan);
            // Hover completes the clamped subtitle: managed agents get
            // the live tagline (whose tail the 2-line clamp may hide)
            // plus the description — the tooltip renders the newlines
            // as breaks, and a blank line separates the two. Everyone
            // else (manual/tombstoned — no template fields annotated)
            // just the description.
            const hoverTitle =
              [agent.templateTagline, agent.templateDescription]
                .filter(Boolean)
                .join("\n\n") || agent.description;
            return (
              <li key={agent.id}>
                <button
                  onClick={() => onSelectAgent(agent.id)}
                  title={hoverTitle}
                  className={`flex w-full flex-col items-start rounded-lg px-3 py-2 text-left transition-colors ${
                    activeAgent === agent.id && !missionActive
                      ? "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300"
                      : muted
                        ? "bg-zinc-100/70 text-zinc-700 hover:bg-zinc-200/70 dark:bg-zinc-900/70 dark:text-zinc-300 dark:hover:bg-zinc-800/70"
                        : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  } ${removed ? "opacity-60" : muted ? "opacity-70" : ""}`}
                >
                  <div className="flex w-full items-center gap-2">
                    {/* Avatar in the old dot spot — every row gets the
                        same left structure, so healthy managed agents no
                        longer sit on an invisible spacer that shifted
                        their titles. Emoji = the template's icon (live-
                        stamped on GET /api/agents, no re-install); no
                        icon = the catalog-style first-letter
                        placeholder. The state dot rides the corner. */}
                    <div className="relative shrink-0">
                      {agent.templateIcon ? (
                        <span
                          className="flex h-6 w-6 items-center justify-center text-lg leading-none"
                          aria-hidden="true"
                        >
                          {agent.templateIcon}
                        </span>
                      ) : (
                        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-100 text-[11px] font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                          {agent.name.charAt(0).toUpperCase()}
                        </span>
                      )}
                      {dot && <AgentDot dot={dot} />}
                    </div>
                    <span className="text-sm font-medium">{agent.name}</span>
                    {removed && (
                      <span className="ml-auto shrink-0 rounded-full bg-zinc-200 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                        Removed
                      </span>
                    )}
                    {paused && (
                      <span className="ml-auto shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-950 dark:text-amber-300">
                        Paused
                      </span>
                    )}
                    {planLocked && agent.templateRequiredPlan && (
                      <span
                        className="ml-auto shrink-0 rounded-full bg-blue-600 px-1.5 py-0.5 text-[10px] font-medium text-white"
                        title={`Requires the ${planLabel(
                          agent.templateRequiredPlan,
                        )} plan — your workspace's plan doesn't include it. Past chats stay viewable.`}
                      >
                        🔒 {planLabel(agent.templateRequiredPlan)}
                      </span>
                    )}
                  </div>
                  <span className="mt-0.5 line-clamp-2 whitespace-pre-line text-xs text-zinc-400">
                    {removed
                      ? "No longer available — past chats remain viewable"
                      : paused
                        ? // Actor-neutral (#432): the pause is reached by
                          // every unpublish authority (author unpublish,
                          // the auto-unpublish on the author deleting
                          // their agent, org-admin governance, platform
                          // takedown) and the installer's row cannot tell
                          // them apart — naming a wrong actor would send
                          // the appeal to the wrong door.
                          "This listing is currently unpublished — it may come back."
                        : // Managed agents show the live template's
                          // tagline (annotateAgentTemplateState stamps it
                          // on GET /api/agents) so template edits show up
                          // without a re-install; tombstones/manual agents
                          // fall back to the row's own description.
                          (agent.templateTagline ?? agent.description)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        {missionsEnabled && (
          <MissionList
            missions={missions}
            agents={agents}
            activeMissionId={activeMissionId}
            onSelectMission={onSelectMission}
            onNewMission={onNewMission}
          />
        )}

        {activeAgent && (
          <ConversationList
            agentId={activeAgent}
            activeThreadId={missionActive ? "" : activeThreadId}
            missionThreadIds={missionThreadIds}
            onSelectThread={onSelectThread}
            onNewChat={onNewChat}
          />
        )}
      </nav>

      <div className="border-t border-zinc-200 p-3 dark:border-zinc-800">
        <AccountMenu />
        <ThemeToggle />
      </div>
    </>
  );
}

function CollapsedContent({
  agents,
  activeAgent,
  plan,
  missions,
  missionsEnabled,
  activeMissionId,
  onSelectMission,
  onNewMission,
  onSelectAgent,
  onNewChat,
  onToggleCollapse,
}: {
  agents: PublicAgent[];
  activeAgent: string;
  /** Viewer's org plan (null when billing isn't configured — never gate). */
  plan: string | null;
  missions: PublicMission[];
  missionsEnabled: boolean;
  activeMissionId: string | null;
  onSelectMission: (id: string) => void;
  onNewMission: () => void;
  onSelectAgent: (id: string) => void;
  onNewChat: () => void;
  onToggleCollapse: () => void;
}) {
  return (
    <>
      <button
        onClick={onToggleCollapse}
        title="Expand sidebar"
        className="mb-3 rounded p-1.5 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
        aria-label="Expand sidebar"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 16 16"
          fill="currentColor"
          className="h-4 w-4"
        >
          <path
            fillRule="evenodd"
            d="M6.22 4.22a.75.75 0 0 1 1.06 0l3.25 3.25a.75.75 0 0 1 0 1.06L7.28 11.78a.75.75 0 1 1-1.06-1.06L8.94 8 6.22 5.28a.75.75 0 0 1 0-1.06Z"
            clipRule="evenodd"
          />
        </svg>
      </button>

      <button
        onClick={onNewChat}
        title="New chat"
        className="mb-3 flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-200 text-lg text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        aria-label="New chat"
      >
        +
      </button>

      <nav className="flex flex-1 flex-col items-center gap-1 overflow-y-auto">
        {agents.map((agent) => {
          const isActive =
            activeAgent === agent.id && activeMissionId === null;
          const removed = Boolean(agent.templateRemovedAt);
          const paused = !removed && Boolean(agent.templateUnpublished);
          // Plan-locked (see ExpandedContent) — recoverable, so no mute;
          // the blue dot + tooltip carry the state.
          const planLocked =
            plan != null &&
            !removed &&
            !paused &&
            !!agent.templateRequiredPlan &&
            !planSatisfies(plan as PlanId, agent.templateRequiredPlan);
          const muted = removed || paused;
          // State dot on the avatar's corner — shared resolver with the
          // expanded rows (amber = Paused, blue = plan-locked, probe
          // colors for manual agents; managed agents without a flag show
          // none — never probed).
          const dot = agentDot(agent, plan);
          const lockedLabel = agent.templateRequiredPlan
            ? planLabel(agent.templateRequiredPlan)
            : "";
          return (
            <button
              key={agent.id}
              onClick={() => onSelectAgent(agent.id)}
              title={
                removed
                  ? `${agent.name} (removed)`
                  : paused
                    ? `${agent.name} (paused — the listing is unpublished)`
                    : planLocked
                      ? `${agent.name} (requires the ${lockedLabel} plan)`
                      : agent.name
              }
              className={`relative flex h-9 w-9 items-center justify-center rounded-full text-sm font-medium transition-colors ${
                isActive
                  ? "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300"
                  : muted
                    ? "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
                    : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              } ${removed ? "opacity-50" : muted ? "opacity-60" : ""}`}
              aria-label={
                removed
                  ? `${agent.name} (removed)`
                  : paused
                    ? `${agent.name} (paused — the listing is unpublished)`
                    : planLocked
                      ? `${agent.name} (requires the ${lockedLabel} plan)`
                      : agent.name
              }
            >
              {agent.templateIcon ? (
                <span className="text-lg leading-none" aria-hidden="true">
                  {agent.templateIcon}
                </span>
              ) : (
                agent.name.charAt(0).toUpperCase()
              )}
              {/* State dot rides the avatar's corner — same overlay
                  treatment as the expanded rows (AgentDot's `titled` is
                  off here; the button's own title/aria covers the tile). */}
              {dot && <AgentDot dot={dot} titled={false} />}
            </button>
          );
        })}
      </nav>

      {missionsEnabled && (
        <MissionList
          collapsed
          missions={missions}
          agents={agents}
          activeMissionId={activeMissionId}
          onSelectMission={onSelectMission}
          onNewMission={onNewMission}
        />
      )}

      <div className="mt-2 flex flex-col items-center gap-1">
        <Link
          href="/agents?add=1"
          title="Add agent"
          className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          aria-label="Add agent"
        >
          {/* Plus glyph — the one agent entry point: opens /agents with the
              add panel open (builder form by default; org admins can flip
              to the connect-your-own-backend form). Members build agents
              here too — the builder is member-accessible. */}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="currentColor"
            className="h-4 w-4"
            aria-hidden="true"
          >
            <path d="M12 5.25a.75.75 0 0 1 .75.75v5.25H18a.75.75 0 0 1 0 1.5h-5.25V18a.75.75 0 0 1-1.5 0v-5.25H6a.75.75 0 0 1 0-1.5h5.25V6a.75.75 0 0 1 .75-.75Z" />
          </svg>
        </Link>
        <Link
          href="/app/catalog"
          title="Browse catalog"
          className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          aria-label="Browse catalog"
        >
          {/* Open-book glyph — the agent catalog. */}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 16 16"
            fill="currentColor"
            className="h-4 w-4"
            aria-hidden="true"
          >
            <path d="M7.25 3.68772C6.25693 3.24568 5.15715 3 4 3C3.44413 3 2.9015 3.05669 2.37757 3.16462C2.15412 3.21064 2 3.4115 2 3.63964V11.6344C2 11.9794 2.34235 12.2215 2.67903 12.1459C3.10405 12.0504 3.54614 12 4 12C5.1977 12 6.31344 12.3509 7.25 12.9556V3.68772Z" />
            <path d="M8.75 12.9556C9.68656 12.3509 10.8023 12 12 12C12.4539 12 12.8959 12.0504 13.321 12.1459C13.6577 12.2215 14 11.9794 14 11.6344V3.63964C14 3.4115 13.8459 3.21064 13.6224 3.16462C13.0985 3.05669 12.5559 3 12 3C10.8428 3 9.74308 3.24568 8.75 3.68772V12.9556Z" />
          </svg>
        </Link>
        <Link
          href="/knowledge"
          title="Knowledge bases"
          className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          aria-label="Knowledge bases"
        >
          {/* Database glyph — the knowledge bases (the reusable document
              corpora agents attach in the builder). */}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 16 16"
            fill="currentColor"
            className="h-4 w-4"
            aria-hidden="true"
          >
            <path d="M8 7c3.314 0 6-1.343 6-3s-2.686-3-6-3-6 1.343-6 3 2.686 3 6 3Z" />
            <path d="M8 8.5c1.84 0 3.579-.37 4.914-1.037A6.33 6.33 0 0 0 14 6.78V8c0 1.657-2.686 3-6 3S2 9.657 2 8V6.78c.346.273.72.5 1.087.683C4.42 8.131 6.16 8.5 8 8.5Z" />
            <path d="M8 12.5c1.84 0 3.579-.37 4.914-1.037.366-.183.74-.41 1.086-.684V12c0 1.657-2.686 3-6 3s-6-1.343-6-3v-1.22c.346.273.72.5 1.087.683C4.42 12.131 6.16 12.5 8 12.5Z" />
          </svg>
        </Link>
      </div>

      <div className="mt-2 flex flex-col items-center gap-1">
        <ThemeToggle collapsed />
        <AccountMenu collapsed />
      </div>
    </>
  );
}

function ConversationList({
  agentId,
  activeThreadId,
  missionThreadIds,
  onSelectThread,
  onNewChat,
}: {
  agentId: string;
  activeThreadId: string;
  missionThreadIds: ReadonlySet<string>;
  onSelectThread: (threadId: string) => void;
  onNewChat: () => void;
}) {
  const { threads, isLoading, refetchThreads } = useThreads({ agentId });
  const { agent } = useAgent({ agentId });
  // Mission threads are run by the worker, not the chat runtime; they are
  // surfaced in the Missions section, never as ordinary conversations.
  const visibleThreads = (threads ?? []).filter(
    (thread) => !missionThreadIds.has(thread.id),
  );
  const refetchRef = useRef(refetchThreads);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    refetchRef.current = refetchThreads;
  }, [refetchThreads]);

  useEffect(() => {
    if (!agent) return;
    const subscription = agent.subscribe({
      onRunFinalized: () => refetchRef.current(),
      onRunFailed: () => refetchRef.current(),
    });
    return () => subscription.unsubscribe();
  }, [agent]);

  useEffect(() => {
    if (editingId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingId]);

  const startRename = (threadId: string, currentName: string) => {
    setEditingId(threadId);
    setEditValue(currentName || "");
    setError(null);
  };

  const cancelRename = () => {
    setEditingId(null);
    setEditValue("");
    setError(null);
  };

  const [renaming, setRenaming] = useState(false);

  const submitRename = async (threadId: string) => {
    // In-flight guard: a double-Enter or double-click on ✓ must not fire
    // the PATCH twice.
    if (renaming) return;
    const title = editValue.trim();
    if (!title) {
      cancelRename();
      return;
    }
    setRenaming(true);
    try {
      const res = await fetch(`/api/threads/${threadId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(
          (typeof data === "object" && data && "error" in data
            ? String((data as { error: unknown }).error)
            : null) || "Rename failed",
        );
        return;
      }
      cancelRename();
      refetchThreads();
    } catch {
      // Network failure must not die silently — same copy as the other
      // mutating surfaces.
      setError("Couldn't reach the server — please try again.");
    } finally {
      setRenaming(false);
    }
  };

  const [pendingDelete, setPendingDelete] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  /** The row's Delete click (#518): opens the styled confirm with the
   *  conversation's display name captured at ask time, instead of the
   *  native `confirm()`. */
  const requestDelete = (threadId: string, name: string) => {
    setPendingDelete({ id: threadId, name });
  };

  /** The dialog's confirmed Delete — the SAME delete mechanics the
   *  native confirm used to gate (#518 changes the ask, not the
   *  delete). The dialog stays up and locks while the round-trip is in
   *  flight, and closes on any outcome — an error surfaces on the
   *  list's error banner behind the dismissed dialog. */
  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    const threadId = pendingDelete.id;
    setDeleting(true);
    try {
      const res = await fetch(`/api/threads/${threadId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(
          (typeof data === "object" && data && "error" in data
            ? String((data as { error: unknown }).error)
            : null) || "Delete failed",
        );
        setPendingDelete(null);
        return;
      }
      setPendingDelete(null);
      if (threadId === activeThreadId) onNewChat();
      refetchThreads();
    } catch {
      // Network failure must not die silently — same copy as the other
      // mutating surfaces.
      setError("Couldn't reach the server — please try again.");
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const cancelDelete = () => {
    if (!deleting) setPendingDelete(null);
  };

  if (isLoading) {
    return (
      <div className="mt-4">
        <p className="px-2 py-1 text-xs font-medium uppercase tracking-wide text-zinc-400">
          Conversations
        </p>
        <div className="px-3 py-2 text-xs text-zinc-400">Loading...</div>
      </div>
    );
  }

  if (!threads || visibleThreads.length === 0) {
    return (
      <div className="mt-4">
        <p className="px-2 py-1 text-xs font-medium uppercase tracking-wide text-zinc-400">
          Conversations
        </p>
        <div className="px-3 py-2 text-xs text-zinc-400">
          No conversations yet
        </div>
      </div>
    );
  }

  return (
    <div className="mt-4">
      <p className="px-2 py-1 text-xs font-medium uppercase tracking-wide text-zinc-400">
        Conversations
      </p>
      {error && (
        <p className="mx-2 mb-1 rounded bg-red-50 px-2 py-1 text-[11px] text-red-600 dark:bg-red-950 dark:text-red-400">
          {error}
        </p>
      )}
      <ul className="space-y-0.5">
        {visibleThreads.map((thread) => {
          const isEditing = editingId === thread.id;
          const name = thread.name || "New conversation";

          if (isEditing) {
            return (
              <li
                key={thread.id}
                className="flex items-center gap-1 rounded-lg px-2 py-1"
              >
                <input
                  ref={editInputRef}
                  value={editValue}
                  onChange={(e) => setEditValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      submitRename(thread.id);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelRename();
                    }
                  }}
                  maxLength={200}
                  className="w-full rounded border border-blue-400 bg-white px-2 py-1 text-sm outline-none dark:bg-zinc-900 dark:text-zinc-50"
                />
                <button
                  onClick={() => submitRename(thread.id)}
                  disabled={renaming}
                  title="Save"
                  className="shrink-0 text-xs font-medium text-green-600 hover:underline disabled:opacity-50 dark:text-green-400"
                >
                  ✓
                </button>
                <button
                  onClick={cancelRename}
                  title="Cancel"
                  className="shrink-0 text-xs font-medium text-zinc-400 hover:underline"
                >
                  ✕
                </button>
              </li>
            );
          }

          return (
            <li
              key={thread.id}
              className={`group flex items-center gap-1 rounded-lg pr-1 transition-colors ${
                activeThreadId === thread.id
                  ? "bg-zinc-100 dark:bg-zinc-800"
                  : "hover:bg-zinc-50 dark:hover:bg-zinc-900"
              }`}
            >
              <button
                onClick={() => onSelectThread(thread.id)}
                className={`flex-1 truncate px-3 py-2 text-left text-sm ${
                  activeThreadId === thread.id
                    ? "font-medium text-zinc-900 dark:text-zinc-50"
                    : "text-zinc-600 dark:text-zinc-400"
                }`}
              >
                {name}
              </button>
              <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                <button
                  onClick={() => startRename(thread.id, name)}
                  title="Rename"
                  aria-label={`Rename conversation ${name}`}
                  className="rounded px-1 py-1 text-xs text-zinc-400 hover:text-zinc-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:text-zinc-200"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 16 16"
                    fill="currentColor"
                    className="h-3.5 w-3.5"
                    aria-hidden="true"
                  >
                    <path d="M11.06.94a1.5 1.5 0 0 0-2.12 0l-7.5 7.5a1.5 1.5 0 0 0-.44 1.06v2.5a.75.75 0 0 0 .75.75h2.5a1.5 1.5 0 0 0 1.06-.44l7.5-7.5a1.5 1.5 0 0 0 0-2.12l-1.75-1.75ZM3.75 12L9 6.75 10.25 8 5 13.25H3.75V12Z" />
                  </svg>
                </button>
                <button
                  onClick={() => requestDelete(thread.id, name)}
                  title="Delete"
                  aria-label={`Delete conversation ${name}`}
                  className="rounded px-1 py-1 text-xs text-zinc-400 hover:text-red-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:text-red-400"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 16 16"
                    fill="currentColor"
                    className="h-3.5 w-3.5"
                    aria-hidden="true"
                  >
                    <path
                      fillRule="evenodd"
                      d="M5 2.5A.5.5 0 0 1 5.5 2H10.5a.5.5 0 0 1 .5.5V4h2.5a.5.5 0 0 1 0 1H13v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5h-.5a.5.5 0 0 1 0-1H5V2.5Zm1 1V4h4V3.5H6ZM5 6.5a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0v-5Zm3 0a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0v-5Zm3 0a.5.5 0 0 1 1 0v5a.5.5 0 0 1-1 0v-5Z"
                      clipRule="evenodd"
                    />
                  </svg>
                </button>
              </span>
            </li>
          );
        })}
      </ul>

      {/* The conversation delete confirm (#518) — the shared styled
          dialog instead of the native `confirm()`: names the victim,
          real Cancel/Delete buttons, Escape and backdrop dismiss =
          cancel, and the buttons lock while the DELETE round-trip is in
          flight. */}
      {pendingDelete && (
        <ConfirmDialog
          label={`Delete conversation "${pendingDelete.name}"`}
          message={`Delete conversation "${pendingDelete.name}"? This cannot be undone.`}
          confirmLabel="Delete"
          confirmingLabel="Deleting…"
          busy={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={cancelDelete}
        />
      )}
    </div>
  );
}

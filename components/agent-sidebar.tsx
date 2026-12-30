"use client";

import { useCallback, useEffect, useId, useRef, useState, type Ref } from "react";
import Link from "next/link";
import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";
import type { RequiredPlan } from "@/lib/catalog/catalog.config";
import { planSatisfies, type PlanId } from "@/lib/billing/plans";
import { useBilling } from "@/lib/billing/use-billing";
import { ConversationList } from "./conversation-list";
import { SidebarActionMenu } from "./sidebar-action-menu";
import { AccountMenu } from "./account-menu";
import { OrgSwitcher } from "./org-switcher";
import { ThemeToggle } from "./theme-toggle";
import { MissionList } from "./missions/mission-list";
import { missionNeedsYou } from "./missions/mission-display";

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
export type SidebarTab = "chat" | "missions";

interface AgentSidebarProps {
  agents: PublicAgent[];
  activeAgent: string;
  activeThreadId: string;
  directChatEnabled: boolean;
  workspaceSwitchHref?: () => Promise<string>;
  editHref?: (agent: PublicAgent) => string | undefined;
  onEditNavigate?: () => void;
  onSelectAgent: (id: string) => void;
  onNewChat: () => void;
  onSelectThread: (threadId: string) => void;
  missions: PublicMission[];
  missionsEnabled: boolean;
  activeMissionId: string | null;
  onSelectMission: (id: string) => void;
  onNewMission: () => void;
  tab: SidebarTab;
  onTabChange: (tab: SidebarTab) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500";
const sidebarButton = `rounded-md text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100 ${focusRing}`;

export function AgentSidebar({
  agents,
  activeAgent,
  activeThreadId,
  directChatEnabled,
  workspaceSwitchHref,
  editHref,
  onEditNavigate,
  onSelectAgent,
  onNewChat,
  onSelectThread,
  missions,
  missionsEnabled,
  activeMissionId,
  onSelectMission,
  onNewMission,
  tab,
  onTabChange,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
}: AgentSidebarProps) {
  const { billing } = useBilling();
  const plan = billing?.plan ?? null;
  const [browseAgents, setBrowseAgents] = useState(false);
  const [search, setSearch] = useState("");
  const agentList = useRef<HTMLUListElement>(null);
  const browseButton = useRef<HTMLButtonElement>(null);
  const browseHeading = useRef<HTMLHeadingElement>(null);
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    if (!input) return;
    const target = window.matchMedia?.("(pointer: coarse)").matches ? browseHeading.current : input;
    target?.focus({ preventScroll: true });
  }, []);
  const id = useId();

  useEffect(() => {
    if (agentList.current) agentList.current.scrollTop = 0;
  }, [activeAgent]);

  const selectedTab = missionsEnabled ? tab : "chat";
  const needsAttention = missions.filter(missionNeedsYou).length;
  const canBrowseAgents = agents.length > 3;
  const showAgentBrowser = browseAgents && canBrowseAgents;
  const query = search.trim().toLocaleLowerCase();
  const matchingAgents = showAgentBrowser ? agents
    .filter((agent) => [agent.name, agent.description, agent.templateTagline, agent.templateDescription]
      .some((value) => value?.toLocaleLowerCase().includes(query)))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })) : [];

  const selectAgent = (agentId: string) => {
    setBrowseAgents(false);
    setSearch("");
    onSelectAgent(agentId);
    onCloseMobile();
  };
  const closeBrowser = () => {
    setBrowseAgents(false);
    setSearch("");
    requestAnimationFrame(() => browseButton.current?.focus({ preventScroll: true }));
  };
  const selectThread = (threadId: string) => {
    onSelectThread(threadId);
    onCloseMobile();
  };
  const newChat = () => {
    setBrowseAgents(false);
    setSearch("");
    onNewChat();
    onCloseMobile();
  };
  const newMission = () => {
    onNewMission();
    onCloseMobile();
  };
  const selectMission = (missionId: string) => {
    onSelectMission(missionId);
    onCloseMobile();
  };

  return (
    <>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 bg-black/40 md:hidden" onClick={onCloseMobile} aria-hidden="true" />
      )}
      <aside
        aria-label="Chat sidebar"
        className={`fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col overflow-hidden border-r border-zinc-200 bg-white shadow-xl transition-[transform,visibility] duration-200 ease-in-out md:static md:z-auto md:visible md:translate-x-0 md:shadow-none dark:border-zinc-800 dark:bg-zinc-950 ${
          mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full"
        } ${collapsed ? "md:hidden" : ""}`}
      >
        <div className="flex shrink-0 items-center justify-between px-4 pb-3 pt-4">
          <h1 className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">TackUI</h1>
          <button type="button" onClick={onCloseMobile} className={`p-2 md:hidden ${sidebarButton}`} aria-label="Close sidebar">
            <SidebarIcon name="close" />
          </button>
          <button type="button" onClick={onToggleCollapse} className={`hidden p-2 md:block ${sidebarButton}`} aria-label="Collapse sidebar" title="Collapse sidebar">
            <SidebarIcon name="back" />
          </button>
        </div>

        <div className="shrink-0 px-3 [&:has(>div)]:pb-3">
          <OrgSwitcher billing={billing} workspaceSwitchHref={workspaceSwitchHref} />
        </div>

        {missionsEnabled && (
          <SidebarTabs id={id} tab={selectedTab} onChange={onTabChange} needsAttention={needsAttention} />
        )}

        <div
          id={`${id}-chat-panel`}
          role={missionsEnabled ? "tabpanel" : undefined}
          aria-labelledby={missionsEnabled ? `${id}-chat-tab` : undefined}
          hidden={selectedTab !== "chat"}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="shrink-0 px-3 pb-2 pt-1">
            <PrimarySidebarAction label="New chat" onClick={newChat} />
          </div>

          {directChatEnabled && (
            <div className="shrink-0 px-2">
              <DirectChatsButton active={activeAgent === DIRECT_CHAT_ID}
                onClick={() => selectAgent(DIRECT_CHAT_ID)} />
            </div>
          )}

          {showAgentBrowser && (
            <nav aria-label="Agent browser" className="sidebar-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              <section aria-label="All agents" onKeyDown={(event) => {
                if (event.key === "Escape") closeBrowser();
              }}>
                <button type="button" onClick={closeBrowser} className={`mb-2 flex min-h-9 items-center gap-1.5 px-2 text-sm ${sidebarButton}`}>
                  <SidebarIcon name="back" />
                  Back to chat
                </button>
                <h2 ref={browseHeading} tabIndex={-1} className="px-2 text-sm font-semibold text-zinc-900 dark:text-zinc-100">All agents</h2>
                <KnowledgeLink />
                <div className="px-2 py-2">
                  <input
                    type="search"
                    aria-label="Search agents"
                    placeholder="Search agents"
                    value={search}
                    ref={focusSearch}
                    onChange={(event) => setSearch(event.target.value)}
                    className="w-full rounded-lg border border-zinc-200 bg-transparent px-2.5 py-2 text-sm text-zinc-900 placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-blue-500 dark:border-zinc-700 dark:text-zinc-100 dark:placeholder:text-zinc-400"
                  />
                </div>
                {matchingAgents.length > 0 ? (
                  <AgentRows agents={matchingAgents} activeAgent={activeAgent} plan={plan} onSelectAgent={selectAgent} editHref={editHref} onEditNavigate={onEditNavigate} browse />
                ) : (
                  <p role="status" className="px-2 py-3 text-sm text-zinc-600 dark:text-zinc-400">No agents match your search.</p>
                )}
              </section>
            </nav>
          )}

          <nav hidden={showAgentBrowser} aria-label="Chat navigation" className="sidebar-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            <section aria-label="Agents" className="pb-2">
              <div className="flex min-h-9 items-center justify-between gap-1 px-2">
                <h2 className="text-xs font-semibold text-zinc-600 dark:text-zinc-400">Agents</h2>
                <AddAgentMenu />
              </div>
              {agents.length > 0 && (
                <AgentRows agents={agents} activeAgent={activeAgent} plan={plan} onSelectAgent={selectAgent} editHref={editHref} onEditNavigate={onEditNavigate} listRef={agentList} />
              )}
              {canBrowseAgents && (
                <button
                  type="button" ref={browseButton}
                  onClick={() => setBrowseAgents(true)}
                  className={`mt-1 flex min-h-9 w-full items-center gap-2 px-3 text-left text-sm font-medium ${sidebarButton}`}
                >
                  All agents <span className="text-xs tabular-nums text-zinc-500 dark:text-zinc-400">{agents.length}</span>
                  <span className="ml-auto rotate-180"><SidebarIcon name="back" /></span>
                </button>
              )}
              <KnowledgeLink />
              <DataSourcesLink />
            </section>
            {activeAgent && (
              <ConversationList
                key={activeAgent} agentId={activeAgent} activeThreadId={activeThreadId}
                missionThreadIds={new Set(missions.map((mission) => mission.threadId))}
                onSelectThread={selectThread} onNewChat={onNewChat}
              />
            )}
          </nav>
        </div>

        {missionsEnabled && (
          <div
            id={`${id}-missions-panel`} role="tabpanel" aria-labelledby={`${id}-missions-tab`}
            hidden={selectedTab !== "missions"}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="shrink-0 px-3 pb-2 pt-1">
              <PrimarySidebarAction label="New mission" onClick={newMission} />
            </div>
            <nav aria-label="Mission history" className="sidebar-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              <KnowledgeLink />
              <MissionList missions={missions} activeMissionId={activeMissionId} onSelectMission={selectMission} onNewMission={newMission} inTab />
            </nav>
          </div>
        )}

        <div className="shrink-0 border-t border-zinc-200 p-2 dark:border-zinc-800">
          <div className="px-1">
            <AccountMenu />
            <ThemeToggle />
          </div>
        </div>
      </aside>

      {collapsed && (
        <aside aria-label="Collapsed sidebar" className="hidden w-14 shrink-0 flex-col items-center overflow-hidden border-r border-zinc-200 bg-white px-1 py-2.5 md:flex dark:border-zinc-800 dark:bg-zinc-950">
          <button type="button" onClick={onToggleCollapse} className={`mb-2 p-2 ${sidebarButton}`} aria-label="Expand sidebar" title="Expand sidebar">
            <span className="block rotate-180"><SidebarIcon name="back" /></span>
          </button>
          <div className="shrink-0 [&:has(>div)]:mb-2">
            <OrgSwitcher compact billing={billing} workspaceSwitchHref={workspaceSwitchHref} />
          </div>
          {missionsEnabled && <SidebarTabs id={`${id}-rail`} tab={selectedTab} onChange={onTabChange} needsAttention={needsAttention} compact />}
          <div
            id={`${id}-rail-chat-panel`}
            role={missionsEnabled ? "tabpanel" : undefined}
            aria-labelledby={missionsEnabled ? `${id}-rail-chat-tab` : undefined}
            hidden={selectedTab !== "chat"}
            className="flex min-h-0 w-full flex-1 flex-col items-center"
          >
            <PrimarySidebarAction label="New chat" onClick={newChat} compact />
            {directChatEnabled && (
              <div className="mt-2 shrink-0">
                <DirectChatsButton active={activeAgent === DIRECT_CHAT_ID}
                  onClick={() => selectAgent(DIRECT_CHAT_ID)} compact />
              </div>
            )}
            <nav aria-label="Agents" className="sidebar-scrollbar mt-2 flex w-full flex-1 flex-col items-center gap-1 overflow-y-auto">
              <AgentTiles agents={agents} activeAgent={activeAgent} plan={plan} onSelectAgent={selectAgent} />
            </nav>
            {canBrowseAgents && (
              <button type="button" aria-label="All agents" title="All agents" className={`p-2 ${sidebarButton}`} onClick={() => {
                setBrowseAgents(true);
                onToggleCollapse();
              }}>
                <SidebarIcon name="search" />
              </button>
            )}
            <AddAgentMenu compact />
            <KnowledgeLink compact />
            <DataSourcesLink compact />
          </div>
          {missionsEnabled && (
            <div
              id={`${id}-rail-missions-panel`} role="tabpanel" aria-labelledby={`${id}-rail-missions-tab`}
              hidden={selectedTab !== "missions"}
              className="flex min-h-0 w-full flex-1 flex-col items-center"
            >
              <PrimarySidebarAction label="New mission" onClick={newMission} compact />
              <KnowledgeLink compact />
              <MissionList missions={missions} activeMissionId={activeMissionId} onSelectMission={selectMission} onNewMission={newMission} collapsed inTab />
            </div>
          )}
          <div className="mt-2 flex shrink-0 flex-col items-center gap-1 border-t border-zinc-200 pt-2 dark:border-zinc-800">
            <ThemeToggle collapsed />
            <AccountMenu collapsed />
          </div>
        </aside>
      )}
    </>
  );
}

function SidebarTabs({ id, tab, onChange, needsAttention, compact = false }: {
  id: string;
  tab: SidebarTab;
  onChange: (tab: SidebarTab) => void;
  needsAttention: number;
  compact?: boolean;
}) {
  const chatRef = useRef<HTMLButtonElement>(null);
  const missionsRef = useRef<HTMLButtonElement>(null);
  return (
    <div
      role="tablist" aria-label="Workspace views" aria-orientation={compact ? "vertical" : "horizontal"}
      className={compact
        ? "mb-2 flex w-full shrink-0 flex-col gap-0.5"
        : "mx-3 mb-2 grid shrink-0 grid-cols-2 gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-900"}
    >
      {(["chat", "missions"] as const).map((value) => {
        const selected = value === tab;
        const label = value === "chat" ? "Chat" : "Missions";
        const count = value === "missions" ? needsAttention : 0;
        const ariaLabel = count ? `${label}, ${count} ${count === 1 ? "mission needs" : "missions need"} attention` : label;
        return (
          <button
            key={value} type="button" role="tab" id={`${id}-${value}-tab`} aria-controls={`${id}-${value}-panel`}
            ref={value === "chat" ? chatRef : missionsRef}
            aria-selected={selected} aria-label={ariaLabel} title={compact ? ariaLabel : undefined} tabIndex={selected ? 0 : -1}
            onClick={() => onChange(value)}
            onKeyDown={(event) => {
              const arrows = compact ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
              if (!arrows.includes(event.key) && event.key !== "Home" && event.key !== "End") return;
              event.preventDefault();
              const next = event.key === "Home" ? "chat" : event.key === "End" ? "missions" : value === "chat" ? "missions" : "chat";
              onChange(next);
              (next === "chat" ? chatRef : missionsRef).current?.focus();
            }}
            className={`relative flex min-h-8 items-center justify-center gap-1.5 rounded-md font-medium ${focusRing} ${compact ? "text-[10px]" : "text-sm"} ${
              selected
                ? "bg-white text-zinc-950 shadow-xs dark:bg-zinc-800 dark:text-zinc-50"
                : "text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-zinc-100"
            }`}
          >
            {label}
            {count > 0 && (compact
              ? <span aria-hidden="true" className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-amber-500" />
              : <span aria-hidden="true" className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-amber-800 dark:bg-amber-950 dark:text-amber-300">{count}</span>)}
          </button>
        );
      })}
    </div>
  );
}

function PrimarySidebarAction({ label, onClick, compact }: { label: string; onClick: () => void; compact?: boolean }) {
  return (
    <button
      type="button" onClick={onClick} aria-label={label} title={compact ? label : undefined}
      className={`flex min-h-9 items-center justify-center gap-2 rounded-lg border border-zinc-200 bg-white text-sm font-medium text-zinc-900 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800 ${focusRing} ${compact ? "w-9" : "w-full max-md:min-h-11"}`}
    >
      <SidebarIcon name="add" />
      {!compact && label}
    </button>
  );
}

function DirectChatsButton({ active, onClick, compact }: { active: boolean; onClick: () => void; compact?: boolean }) {
  return (
    <button
      type="button" onClick={onClick} aria-label="Direct chats" aria-current={active ? "true" : undefined}
      title={compact ? "Direct chats" : undefined}
      className={`flex min-h-9 items-center rounded-lg text-sm font-medium transition-colors ${focusRing} ${
        compact ? "w-9 justify-center" : "w-full gap-2 px-3 text-left max-md:min-h-11"
      } ${
        active
          ? "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300"
          : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
      }`}
    >
      <SidebarIcon name="chat" />
      {!compact && "Direct chats"}
    </button>
  );
}

function AddAgentMenu({ compact }: { compact?: boolean }) {
  return (
    <SidebarActionMenu
      label="Add agent"
      actions={[
        { label: "Create an agent", href: "/agents?add=1" },
        { label: "Browse catalog", href: "/app/catalog" },
      ]}
      className={`flex min-h-9 items-center gap-1.5 px-2 text-xs font-medium max-md:min-h-11 ${sidebarButton}`}
      align={compact ? "start" : "end"}
    >
      <SidebarIcon name="add" />
      {!compact && "Add agent"}
    </SidebarActionMenu>
  );
}

function KnowledgeLink({ compact }: { compact?: boolean }) {
  return (
    <Link
      href="/knowledge" aria-label="Knowledge bases" title={compact ? "Knowledge bases" : undefined}
      className={`flex min-h-9 items-center gap-2 px-2.5 text-sm font-medium max-md:min-h-11 ${sidebarButton}`}
    >
      <SidebarIcon name="knowledge" />
      {!compact && "Knowledge bases"}
    </Link>
  );
}

function DataSourcesLink({ compact }: { compact?: boolean }) {
  return (
    <Link href="/app/data-sources" aria-label="Data sources" title={compact ? "Data sources" : undefined}
      className={`flex min-h-9 items-center gap-2 px-2.5 text-sm font-medium max-md:min-h-11 ${sidebarButton}`}>
      <SidebarIcon name="database" />
      {!compact && "Data sources"}
    </Link>
  );
}

function SidebarIcon({ name }: { name: "add" | "back" | "chat" | "close" | "database" | "knowledge" | "search" }) {
  return (
    <svg viewBox="0 0 20 20" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === "add" && <path d="M10 4v12M4 10h12" />}
      {name === "back" && <path d="m12 5-5 5 5 5" />}
      {name === "chat" && <path d="M16.5 9.5a6.5 6.5 0 0 1-9.5 5.8L3.5 16.5l1.2-3.5A6.5 6.5 0 1 1 16.5 9.5Z" />}
      {name === "close" && <path d="m5 5 10 10M15 5 5 15" />}
      {name === "database" && <><ellipse cx="10" cy="4.5" rx="5.75" ry="2.5" /><path d="M4.25 4.5v11c0 1.4 2.57 2.5 5.75 2.5s5.75-1.1 5.75-2.5v-11m-11.5 5.5c0 1.4 2.57 2.5 5.75 2.5s5.75-1.1 5.75-2.5" /></>}
      {name === "knowledge" && <><path d="M7 3.5H5a1.5 1.5 0 0 0-1.5 1.5v9A1.5 1.5 0 0 0 5 15.5h2" /><rect x="7" y="3.5" width="9.5" height="13" rx="1.5" /><path d="M10 7h3.5M10 10h3.5" /></>}
      {name === "search" && <><circle cx="8.5" cy="8.5" r="4.5" /><path d="m12 12 4 4" /></>}
    </svg>
  );
}

function AgentRows({ agents, activeAgent, plan, onSelectAgent, editHref, onEditNavigate, browse = false, listRef }: {
  agents: PublicAgent[];
  activeAgent: string;
  editHref?: AgentSidebarProps["editHref"];
  onEditNavigate?: AgentSidebarProps["onEditNavigate"];
  plan: string | null;
  onSelectAgent: (id: string) => void;
  browse?: boolean;
  listRef?: Ref<HTMLUListElement>;
}) {
  return (
    <ul
      ref={listRef}
      aria-label={browse ? undefined : "Agents by recent use"}
      className={browse ? "space-y-0.5" : "sidebar-scrollbar max-h-[10.75rem] space-y-0.5 overflow-y-auto"}
    >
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
        const href = editHref?.(agent);
        const selected = activeAgent === agent.id;
        return (
          <li key={agent.id} className="group/agent relative">
            <button
              type="button"
              onClick={() => onSelectAgent(agent.id)}
              aria-current={selected ? "true" : undefined}
              title={hoverTitle}
              className={`flex w-full flex-col items-start justify-center rounded-lg px-3 text-left transition-colors ${focusRing} ${browse ? "py-2" : "h-14 py-1.5"} ${href ? "pr-12" : ""} ${
                selected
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
                <span className="min-w-0 truncate text-sm font-medium">{agent.name}</span>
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
              <span className={`mt-0.5 w-full wrap-anywhere text-xs text-zinc-600 dark:text-zinc-400 ${browse ? "line-clamp-2" : "line-clamp-1"}`}>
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
            {href && (
              <Link
                href={href}
                prefetch={false}
                aria-label={`Edit ${agent.name}`}
                title={`Edit ${agent.name}`}
                onNavigate={onEditNavigate}
                className={`absolute right-1 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center ${sidebarButton} ${
                  selected ? "" : "pointer-fine:opacity-0 group-hover/agent:opacity-100 group-focus-within/agent:opacity-100"
                }`}
              >
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="size-4">
                  <path d="m15 5 4 4M4 20l4-.8L20 7a1.4 1.4 0 0 0 0-2L19 4a1.4 1.4 0 0 0-2 0L5 16l-1 4Z" />
                </svg>
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function AgentTiles({ agents, activeAgent, plan, onSelectAgent }: {
  agents: PublicAgent[];
  activeAgent: string;
  plan: string | null;
  onSelectAgent: (id: string) => void;
}) {
  return (
    <>
      {agents.map((agent) => {
        const isActive = activeAgent === agent.id;
        const removed = Boolean(agent.templateRemovedAt);
        const paused = !removed && Boolean(agent.templateUnpublished);
        // Plan-locked — recoverable, so no mute;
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
            className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-medium transition-colors ${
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
    </>
  );
}

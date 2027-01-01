"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CopilotChat, CopilotChatConfigurationProvider, useCopilotKit } from "@copilotkit/react-core/v2";
import { AgentSidebar, type SidebarTab } from "./agent-sidebar";
import { FirstAgent } from "./first-agent";
import { DirectChatSetup, DirectChatView } from "./direct-chat";
import {
  DIRECT_CHAT_FREE_UNAVAILABLE, DIRECT_CHAT_FREE_UNAVAILABLE_MESSAGE, DIRECT_CHAT_ID, DIRECT_CHAT_KEY_REQUIRED,
} from "@/lib/agents/direct-chat";
import { FREE_ROUTER_LIMIT_MESSAGE, FREE_ROUTER_LIMIT_REACHED } from "@/lib/agents/free-router";
import { MobileAwareTextArea } from "./mobile-aware-textarea";
import { OpeningConversation } from "./conversation-chat-view";
import { AttachmentConversationView } from "./attachment-conversation-view";
import { HitlHandlers } from "./hitl/approval-card";
import { ToolRenders } from "./tools/tool-renders";
import { CREDENTIALS_PAGE_LABEL } from "@/lib/credentials/label";
import { useBilling } from "@/lib/billing/use-billing";
import { UpgradeDialog } from "./upgrade-dialog";
import { MissionView } from "./missions/mission-view";
import { NewMissionDialog } from "./missions/new-mission-dialog";
import { classifyRunFailure, GENERIC_RUN_FAILURE_MESSAGE, isModelApiKeyRejection, MODEL_API_KEY_REJECTED } from "@/lib/agents/run-failure-copy";
import { agentSetupItems, chatSetupHref, type AgentSetupItem, type ChatSetupAction } from "@/lib/agents/chat-setup";
import { AgentSetupChecklist, useAgentSetup } from "./agent-setup-checklist";
import { canConfigureInstalledMcp, canEditOwnBuilderAgent, chatHref, installedMcpHref } from "@/lib/agents/agent-navigation";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";
import { ChatSetupDraftContext, hasSetupDraft, saveSetupDraft, setupDraftKey, type ChatSetupDraft } from "./chat-setup-draft";

/** Stable slot identity so CopilotChat's memoized input slot doesn't churn
 *  on every ChatShell render. */
const CHAT_INPUT_SLOT = { textArea: MobileAwareTextArea };

const ChatAgentContext = createContext<PublicAgent | undefined>(undefined);

function AgentWelcomeMessage() {
  const agent = useContext(ChatAgentContext);
  const description = agent?.templateTagline?.trim() || agent?.description.trim();

  return (
    <div className="w-full max-w-lg wrap-anywhere text-center">
      <h1 className="text-xl font-medium text-balance sm:text-2xl">
        {agent ? `Chat with ${agent.name}` : "New chat"}
      </h1>
      {description && (
        <p className="mt-2 line-clamp-2 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
          {description}
        </p>
      )}
    </div>
  );
}

const CHAT_WELCOME_SLOT = { welcomeMessage: AgentWelcomeMessage };

type ChatThread = { id: string; restoreHistory: boolean };

function newChatThread(): ChatThread {
  return { id: crypto.randomUUID(), restoreHistory: false };
}

async function lookupChatThread(
  agentId: string,
  threadId: string,
  draftWorkspace?: string,
  signal?: AbortSignal,
): Promise<ChatThread | null> {
  const lookup = new URLSearchParams({ agentId, threadId });
  const href = `/api/threads?${lookup}`;
  const response = signal ? await fetch(href, { signal }) : await fetch(href);
  if (!response.ok) throw new Error("Couldn’t open conversation");
  const data = await response.json();
  if (Array.isArray(data?.threads) && data.threads.some((thread: { id: string }) => thread.id === threadId)) {
    return { id: threadId, restoreHistory: true };
  }
  if (draftWorkspace !== undefined && hasSetupDraft(setupDraftKey(draftWorkspace, agentId, threadId))) {
    return { id: threadId, restoreHistory: false };
  }
  return null;
}

/** Remove one query param without dropping the others — the agent and
 *  mission deep links can arrive together and each loader strips only its
 *  own. */
function stripQueryParam(name: string): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(name)) return;
  url.searchParams.delete(name);
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(null, "", next);
}

/** Keep the open mission in the URL so refreshes and OAuth/app-setup round
 *  trips return to the same mission instead of dropping back to chat. */
function setMissionQueryParam(id: string | null): void {
  const url = new URL(window.location.href);
  if (id) {
    if (url.searchParams.get("mission") === id) return;
    url.searchParams.set("mission", id);
  } else {
    if (!url.searchParams.has("mission")) return;
    url.searchParams.delete("mission");
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(null, "", next);
}

function agentsByRecentUse(agents: PublicAgent[], recentIds: readonly string[]): PublicAgent[] {
  const ranks = new Map(recentIds.map((id, index) => [id, index]));
  return [...agents].sort((a, b) => (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size));
}

function readRecentAgents(workspaceId: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(`recentChatAgents:${workspaceId}`) ?? "[]");
    return Array.isArray(value) ? Array.from(new Set(value.filter((id): id is string => typeof id === "string"))) : [];
  } catch {
    return [];
  }
}

function rememberAgent(workspaceId: string, id: string, recentIds: readonly string[]): string[] {
  const next = [id, ...recentIds.filter((previousId) => previousId !== id)];
  try {
    localStorage.setItem(`recentChatAgents:${workspaceId}`, JSON.stringify(next));
  } catch {
    // The current workspace still keeps its ordering when storage is unavailable.
  }
  return next;
}

export function ChatShell({ directChatEnabled = true, initialDirectThreadId, initialAgentRequested = false }: {
  directChatEnabled?: boolean;
  initialDirectThreadId?: string;
  initialAgentRequested?: boolean;
}) {
  const router = useRouter();
  const { data: session } = authClient.useSession();
  const { config } = useAuthConfig();
  const currentUserId = session?.user.id ?? config?.user?.id ?? null;
  const [agents, setAgents] = useState<PublicAgent[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  // The agent list failed to load (network error / non-401 failure) —
  // distinct from the empty state so a failure is retryable instead of
  // reading as "no agents configured".
  const [loadError, setLoadError] = useState(false);
  // Resolve agent links against the workspace before mounting a composer.
  const [activeAgent, setActiveAgent] = useState(directChatEnabled && !initialAgentRequested ? DIRECT_CHAT_ID : "");
  const recentAgents = useRef<{ workspaceId: string; ids: string[] } | null>(null);
  const [activeThread, setActiveThread] = useState(newChatThread);
  const [directRestore, setDirectRestore] = useState<"pending" | "error" | null>(
    initialDirectThreadId ? "pending" : null,
  );
  const [missions, setMissions] = useState<PublicMission[]>([]);
  const [missionsEnabled, setMissionsEnabled] = useState(false);
  const [missionsLoadError, setMissionsLoadError] = useState(false);
  const [activeMissionId, setActiveMissionId] = useState<string | null>(null);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("chat");
  const [newMissionOpen, setNewMissionOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  // Run failure banner state. `code` carries the server error code for
  // 402 paywall gates (quota exhausted / plan-locked) so the banner can
  // restyle and offer the UpgradeDialog inline — the conversion ask
  // surfaces exactly where the user hit the limit, not behind the
  // account menu.
  const [runError, setRunError] = useState<{
    msg: string;
    code: string | null;
    items: AgentSetupItem[];
    retry?: () => Promise<void>;
  } | null>(null);
  const readComposer = useRef<(() => ChatSetupDraft) | null>(null);
  const registerComposer = useCallback((read: () => ChatSetupDraft) => {
    readComposer.current = read;
    return () => { if (readComposer.current === read) readComposer.current = null; };
  }, []);
  const getComposerDraft = useCallback(() => readComposer.current?.(), []);
  const [setupOpening, setSetupOpening] = useState(false);
  const [setupError, setSetupError] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  // null billing = billing not configured (self-host / SaaS-without-Stripe)
  // — the upgrade affordance only renders when checkout can actually run.
  const { billing } = useBilling();

  // Read the persisted collapsed state AFTER hydration to avoid a
  // server/client mismatch (server has no window/localStorage).
  // Uses ref indirection to satisfy react-hooks/set-state-in-effect.
  const applyStoredCollapsed = useRef(() => {
    const stored = localStorage.getItem("sidebarCollapsed");
    if (stored === "true") setSidebarCollapsed(true);
  });
  useEffect(() => {
    applyStoredCollapsed.current();
  }, []);

  const finishDirectRestore = useCallback(() => {
    if (!initialDirectThreadId) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("agent") === DIRECT_CHAT_ID && params.get("thread") === initialDirectThreadId) {
      stripQueryParam("agent");
      stripQueryParam("thread");
    }
    setDirectRestore(null);
  }, [initialDirectThreadId]);

  useEffect(() => {
    if (directRestore !== "pending" || !initialDirectThreadId) return;
    const controller = new AbortController();
    void lookupChatThread(DIRECT_CHAT_ID, initialDirectThreadId, "", controller.signal)
      .then((thread) => {
        if (controller.signal.aborted) return;
        if (thread) setActiveThread(thread);
        finishDirectRestore();
      })
      .catch(() => {
        if (!controller.signal.aborted) setDirectRestore("error");
      });
    return () => controller.abort();
  }, [directRestore, initialDirectThreadId, finishDirectRestore]);

  // The agent-list fetch, shared by mount, window-focus refetches, and the
  // error pane's Retry button. On failure it surfaces a retryable error
  // instead of sitting on "Loading agents..." forever.
  // Focus refetches are gated by staleness: refetch only if the last
  // fetch is older than FOCUS_REFETCH_MIN_MS. Without the gate, every
  // alt-tab and every dev hot-reload remount fired a GET — bursts of
  // requests the user never consciously made, enough to trip the
  // per-minute agentRead limit. Mount fetches stay ungated.
  const lastFetchAtRef = useRef(0);
  const FOCUS_REFETCH_MIN_MS = 30_000;
  const loadAgents = useCallback(async () => {
    lastFetchAtRef.current = Date.now();
    try {
      const res = await fetch("/api/agents");
      if (res.status === 401) {
        // Solo mode never 401s, so this only fires when auth is enabled.
        // Stays on the loading pane — navigation takes over from here.
        router.push("/login");
        return;
      }
      if (!res.ok) {
        setLoadError(true);
        return;
      }
      const list: PublicAgent[] = await res.json();
      const workspaceId = list[0]?.orgId;
      const availableIds = new Set(list.map((agent) => agent.id));
      const previous = recentAgents.current;
      const savedIds = workspaceId
        ? previous?.workspaceId === workspaceId ? previous.ids : readRecentAgents(workspaceId)
        : [];
      let recentIds = savedIds.filter((id) => availableIds.has(id));
      // One-shot deep link: /app?agent=<id> selects a specific agent (the
      // builder's "Save & open in chat"). The param is stripped via
      // replaceState so a refresh or a focus refetch doesn't re-trigger
      // the selection.
      const params = new URLSearchParams(window.location.search);
      const requested = params.get("agent");
      const requestedThread = params.get("thread");
      const directReturn = requested === DIRECT_CHAT_ID && requestedThread === initialDirectThreadId;
      const linked = !directReturn && requested && (availableIds.has(requested) ||
        (directChatEnabled && requested === DIRECT_CHAT_ID)) ? requested : "";
      if (linked && requestedThread) {
        const draftWorkspace = linked === DIRECT_CHAT_ID ? "" : workspaceId;
        const thread = await lookupChatThread(linked, requestedThread, draftWorkspace).catch(() => null);
        if (thread) setActiveThread(thread);
      }
      if (linked) stripQueryParam("agent");
      if (requestedThread && !directReturn) stripQueryParam("thread");
      const defaultAgent = directChatEnabled ? DIRECT_CHAT_ID : recentIds[0] ?? list[0]?.id ?? "";
      if (workspaceId && ((linked && linked !== DIRECT_CHAT_ID) || (!directChatEnabled && !recentIds.length && defaultAgent))) {
        recentIds = rememberAgent(workspaceId, linked || defaultAgent, recentIds);
      }
      recentAgents.current = workspaceId ? { workspaceId, ids: recentIds } : null;
      setAgents(agentsByRecentUse(list, recentIds));
      setActiveAgent((prev) => linked ||
        (previous?.workspaceId === workspaceId && availableIds.has(prev) ? prev : defaultAgent));
      setHasLoaded(true);
      setLoadError(false);
    } catch {
      // Network failure (offline, tab hidden mid-flight).
      setLoadError(true);
    }
  }, [directChatEnabled, initialDirectThreadId, router]);

  // Ref indirection satisfies react-hooks/set-state-in-effect (the same
  // pattern applyStoredCollapsed uses below): the effect calls through the
  // ref, and the ref is refreshed whenever the callback changes.
  const loadAgentsRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    loadAgentsRef.current = loadAgents;
    void loadAgentsRef.current();
    const onFocus = () => {
      if (Date.now() - lastFetchAtRef.current < FOCUS_REFETCH_MIN_MS) return;
      void loadAgentsRef.current?.();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [loadAgents]);

  // The missions list is the sidebar's data source and the deep-link
  // resolver. It polls every 15s while the tab is visible and refetches on
  // focus (staleness-gated) so another tab's launch or completion shows up
  // without a reload.
  const lastMissionsFetchAtRef = useRef(0);
  const MISSION_LIST_POLL_MS = 15_000;
  const loadMissions = useCallback(async () => {
    lastMissionsFetchAtRef.current = Date.now();
    const requested = new URLSearchParams(window.location.search).get("mission");
    try {
      const res = await fetch("/api/missions");
      if (res.status === 401) {
        setMissionsEnabled(false);
        return;
      }
      if (!res.ok) {
        const body = res.status === 503 ? await res.json().catch(() => null) : null;
        if (body?.code === "MISSIONS_NOT_CONFIGURED") {
          setMissionsEnabled(false);
          setMissions([]);
          setMissionsLoadError(false);
          return;
        }
        throw new Error("Mission list request failed");
      }
      const list: PublicMission[] = await res.json();
      if (!Array.isArray(list)) throw new Error("Invalid mission list");
      setMissions(list);
      setMissionsEnabled(true);
      setMissionsLoadError(false);
      if (requested) {
        if (list.some((mission) => mission.id === requested)) {
          setActiveMissionId(requested);
          setSidebarTab("missions");
        } else {
          stripQueryParam("mission");
        }
      }
    } catch {
      setMissionsEnabled(true);
      setMissionsLoadError(true);
      if (requested) setSidebarTab("missions");
    }
  }, []);

  const loadMissionsRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    loadMissionsRef.current = loadMissions;
    void loadMissionsRef.current();
    const onFocus = () => {
      if (
        Date.now() - lastMissionsFetchAtRef.current <
        MISSION_LIST_POLL_MS
      ) {
        return;
      }
      void loadMissionsRef.current?.();
    };
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadMissionsRef.current?.();
    }, MISSION_LIST_POLL_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [loadMissions]);

  const handleNewChat = useCallback(() => {
    finishDirectRestore();
    setActiveThread(newChatThread());
    setSidebarTab("chat");
    setMissionQueryParam(null);
    setRunError(null);
  }, [finishDirectRestore]);

  const handleSelectAgent = useCallback((id: string) => {
    const usage = recentAgents.current;
    if (usage && id !== DIRECT_CHAT_ID) {
      const ids = rememberAgent(usage.workspaceId, id, usage.ids);
      recentAgents.current = { workspaceId: usage.workspaceId, ids };
      setAgents((previous) => agentsByRecentUse(previous, ids));
    }
    setActiveAgent(id);
    handleNewChat();
  }, [handleNewChat]);

  const handleSelectThread = useCallback((threadId: string) => {
    finishDirectRestore();
    setActiveThread({ id: threadId, restoreHistory: true });
    setSidebarTab("chat");
    setMissionQueryParam(null);
    setRunError(null);
  }, [finishDirectRestore]);

  const handleSelectMission = useCallback((id: string) => {
    setActiveMissionId(id);
    setSidebarTab("missions");
    setMissionQueryParam(id);
    setRunError(null);
    setMobileOpen(false);
  }, []);

  const handleMissionChanged = useCallback((mission: PublicMission) => {
    setMissions((previous) => {
      const index = previous.findIndex((item) => item.id === mission.id);
      if (index === -1) return [mission, ...previous];
      const next = [...previous];
      next[index] = mission;
      return next;
    });
  }, []);

  const handleMissionCreated = useCallback(
    (mission: PublicMission) => {
      handleMissionChanged(mission);
      setActiveMissionId(mission.id);
      setSidebarTab("missions");
      setMissionQueryParam(mission.id);
      setNewMissionOpen(false);
    },
    [handleMissionChanged],
  );

  const handleMissionDeleted = useCallback(
    (id: string) => {
      setMissions((previous) => previous.filter((mission) => mission.id !== id));
      if (activeMissionId === id) {
        setActiveMissionId(null);
        setMissionQueryParam(null);
      }
    },
    [activeMissionId],
  );

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem("sidebarCollapsed", String(next));
      return next;
    });
  }, []);

  const handleSidebarTabChange = (tab: SidebarTab) => {
    setSidebarTab(tab);
    setMissionQueryParam(tab === "missions" ? activeMissionId : null);
  };

  const currentAgent = agents.find((agent) => agent.id === activeAgent);
  const checkedSetup = useAgentSetup(currentAgent?.origin === "builder" && currentAgent.sourceTemplateId &&
    !currentAgent.templateRemovedAt && !currentAgent.templateUnpublished ? currentAgent.id : undefined);
  const setupItems = runError?.items.length ? runError.items : checkedSetup ?? [];
  const draftWorkspace = activeAgent === DIRECT_CHAT_ID ? "" : currentAgent?.orgId;
  const draftKey = draftWorkspace === undefined ? "" : setupDraftKey(draftWorkspace, activeAgent, activeThread.id);
  async function openSetup(action: ChatSetupAction) {
    if (!currentAgent || setupOpening) return;
    setSetupOpening(true);
    setSetupError(false);
    const returnTo = chatHref(activeAgent, activeThread.id);
    try {
      await saveSetupDraft(draftKey, currentUserId, getComposerDraft() ?? { text: "", files: [] });
      window.history.replaceState(null, "", returnTo);
      const href = action.page === "/app/mcp-servers" && canConfigureInstalledMcp(currentAgent, currentUserId)
        ? installedMcpHref(activeAgent, activeThread.id)
        : chatSetupHref(action, returnTo);
      router.push(href);
    } catch {
      setSetupError(true);
      setSetupOpening(false);
    }
  }
  const activeAgentName = activeAgent === DIRECT_CHAT_ID ? "Direct chat" : currentAgent?.name ?? "Chat";
  const activeMission = missions.find(
    (mission) => mission.id === activeMissionId,
  );
  const showMissions = missionsEnabled && sidebarTab === "missions";

  async function workspaceSwitchHref() {
    if (showMissions || activeAgent !== DIRECT_CHAT_ID) return "/app";
    if (directRestore && initialDirectThreadId) return chatHref(DIRECT_CHAT_ID, initialDirectThreadId);
    if (currentUserId) {
      // A saved conversation can still be reopened if this tab cannot
      // store a draft.
      await saveSetupDraft(draftKey, currentUserId, getComposerDraft() ?? { text: "", files: [] })
        .catch(() => {});
    }
    return chatHref(DIRECT_CHAT_ID, activeThread.id);
  }

  // Banner styling + upgrade affordance, derived from the forwarded 402
  // code. Paywall 402s (quota exhausted / plan-locked) aren't errors —
  // they get the calm blue info banner on every plan. The Upgrade button
  // only renders when an upgrade actually helps: a plan-lock always has
  // a higher purchasable tier, but a quota cap is only raisable from
  // free — pro and team share one paid quota, so Team wouldn't raise it
  // (matching the server's free-tier-only upgrade clause in the 402).
  const runErrorIsPaywall =
    runError?.code === "AGENT_QUOTA_EXCEEDED" ||
    runError?.code === "PLAN_AGENT_LOCKED";
  const showRunUpgrade =
    runErrorIsPaywall &&
    !!billing &&
    (runError?.code === "PLAN_AGENT_LOCKED" || billing.plan === "free");

  function showRunError(msg: string, code?: string, items?: AgentSetupItem[], retry?: () => Promise<void>) {
    setRunError(msg ? { msg, code: code ?? null, items: items ?? [], retry } : null);
  }

  return (
    // h-dvh, not h-screen: on phones 100vh includes the strip behind the
    // browser's URL bar/toolbar, so an h-screen shell grows past the
    // visible viewport and the document scrolls — the composer's bottom
    // ends up under the browser chrome. dvh tracks the visible viewport.
    <div data-chat-shell className="flex h-dvh w-full overflow-hidden overscroll-none bg-zinc-50 dark:bg-black">
      <AgentSidebar
        agents={agents}
        activeAgent={activeAgent}
        directChatEnabled={directChatEnabled}
        workspaceSwitchHref={workspaceSwitchHref}
        activeThreadId={activeThread.id}
        editHref={(agent) => {
          if (!canEditOwnBuilderAgent(agent, currentUserId)) return undefined;
          const params = new URLSearchParams({ edit: agent.id, fromAgent: activeAgent, fromThread: activeThread.id });
          return `/agents?${params}`;
        }}
        onEditNavigate={() => {
          // Browser Back and the editor's explicit return both restore history.
          if (activeAgent) window.history.replaceState(null, "", chatHref(activeAgent, activeThread.id));
        }}
        onSelectAgent={handleSelectAgent}
        onNewChat={handleNewChat}
        onSelectThread={handleSelectThread}
        missions={missions}
        missionsEnabled={missionsEnabled}
        activeMissionId={activeMissionId}
        onSelectMission={handleSelectMission}
        onNewMission={() => setNewMissionOpen(true)}
        tab={sidebarTab}
        onTabChange={handleSidebarTabChange}
        collapsed={sidebarCollapsed}
        onToggleCollapse={toggleSidebar}
        mobileOpen={mobileOpen}
        onCloseMobile={() => setMobileOpen(false)}
      />
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Mobile top bar — hamburger + active agent name. Hidden on
            desktop (md+). shrink-0 keeps it from being squeezed when the
            message area needs the remaining height. */}
        <div className="flex shrink-0 items-center gap-2 border-b border-zinc-200 px-3 py-2 md:hidden dark:border-zinc-800">
          <button
            onClick={() => setMobileOpen(true)}
            className="rounded-lg p-1.5 text-zinc-600 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
            aria-label="Open sidebar"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 16 16"
              fill="currentColor"
              className="h-5 w-5"
            >
              <path
                fillRule="evenodd"
                d="M2 4.75A.75.75 0 0 1 2.75 4h10.5a.75.75 0 0 1 0 1.5H2.75A.75.75 0 0 1 2 4.75ZM2 8a.75.75 0 0 1 .75-.75h10.5a.75.75 0 0 1 0 1.5H2.75A.75.75 0 0 1 2 8ZM2.75 11.25a.75.75 0 0 0 0 1.5h10.5a.75.75 0 0 0 0-1.5H2.75Z"
                clipRule="evenodd"
              />
            </svg>
          </button>
          <span className="truncate text-sm font-medium text-zinc-700 dark:text-zinc-200">
            {showMissions ? (activeMission?.title ?? "Missions") : activeAgentName}
          </span>
        </div>
        {!showMissions && loadError && (
          <div role="alert" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            Couldn’t load your agents.{" "}
            <button type="button" className="font-medium underline" onClick={() => void loadAgents()}>Try again</button>
          </div>
        )}
        {showMissions && missionsLoadError && (
          <div role="alert" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
            Couldn’t refresh the mission list.{" "}
            <button type="button" className="font-medium underline" onClick={() => void loadMissions()}>Try again</button>
          </div>
        )}
        {showMissions && activeMissionId ? (
          <MissionView
            key={activeMissionId}
            missionId={activeMissionId}
            onMissionChanged={handleMissionChanged}
            onMissionDeleted={handleMissionDeleted}
          />
        ) : showMissions ? (
          missionsLoadError ? null : <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">Missions</h2>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              {missions.length > 0 ? "Select a mission from the sidebar." : "Set a goal for a mission to work on in the background."}
            </p>
            {missions.length === 0 && (
              <button type="button" onClick={() => setNewMissionOpen(true)} className="mt-2 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700">
                New mission
              </button>
            )}
          </div>
        ) : directRestore ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-sm text-zinc-600 dark:text-zinc-300">
            {directRestore === "pending" ? <OpeningConversation /> : (
              <>
                <p role="alert">Couldn’t open this conversation.</p>
                <button type="button" className="font-medium underline" onClick={() => setDirectRestore("pending")}>Try again</button>
              </>
            )}
          </div>
        ) : !activeAgent ? (
          loadError ? null : hasLoaded ? <FirstAgent /> :
            <p role="status" className="m-auto text-sm text-zinc-600 dark:text-zinc-300">Loading agents…</p>
        ) : (
          <>
            {setupItems.length > 0 && (
              <AgentSetupChecklist items={setupItems} onAction={(action) => void openSetup(action)}
                opening={setupOpening} draftError={setupError} />
            )}
            {runError && !runError.items.length && runError.code !== DIRECT_CHAT_KEY_REQUIRED && (
              <div
                role="alert"
                className={`flex flex-wrap items-start justify-between gap-3 border-b px-4 py-2.5 text-sm ${
                  runErrorIsPaywall
                    ? // Quota/plan 402 — the paywall moment, not an error:
                      // calm blue info styling keeps the Upgrade button as
                      // the single accent instead of fighting it with red.
                      "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-300"
                    : "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
                }`}
              >
                <div className="min-w-0 space-y-2">
                  <p>{runError.msg}</p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  {runError.code === MODEL_API_KEY_REJECTED && (
                    <>
                      <a className="text-xs font-medium underline" href="/app/credentials" target="_blank" rel="noreferrer">
                        {CREDENTIALS_PAGE_LABEL}
                      </a>
                      {runError.retry && (
                        <button type="button" className="text-xs font-medium underline" onClick={() => void runError.retry?.()}>
                          Retry message
                        </button>
                      )}
                    </>
                  )}
                  {showRunUpgrade && (
                    <button
                      type="button"
                      onClick={() => setUpgradeOpen(true)}
                      className="rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white transition-all hover:bg-blue-700 active:scale-[0.98]"
                    >
                      Upgrade
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setRunError(null)}
                    aria-label="Dismiss"
                    className={
                      runErrorIsPaywall
                        ? "text-blue-400 hover:text-blue-600 dark:text-blue-400 dark:hover:text-blue-200"
                        : "text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-200"
                    }
                  >
                    ✕
                  </button>
                </div>
              </div>
            )}
            {currentAgent && <>
              <HitlHandlers agentId={activeAgent} />
              <ToolRenders agentId={activeAgent} />
            </>}
            <ChatAgentContext.Provider value={currentAgent}>
              <ChatSetupDraftContext.Provider value={{
                key: draftKey,
                userId: currentUserId,
                failed: runError?.code === MODEL_API_KEY_REJECTED ? null : runError,
                onSubmit: () => { setRunError(null); setSetupError(false); setSetupOpening(false); },
                registerComposer,
                getComposerDraft,
              }}>
                {currentAgent ? (
                  <AgentChat
                    agentId={activeAgent}
                    modelDepKey={currentAgent.requirements?.model.depKey}
                    thread={activeThread}
                    onRunError={showRunError}
                  />
                ) : (
                  <DirectChatSetup keyRequired={runError?.code === DIRECT_CHAT_KEY_REQUIRED}
                    clearKeyError={() => setRunError((error) => error?.code === DIRECT_CHAT_KEY_REQUIRED ? null : error)}>
                    <AgentChat agentId={DIRECT_CHAT_ID} thread={activeThread} onRunError={showRunError} />
                  </DirectChatSetup>
                )}
              </ChatSetupDraftContext.Provider>
            </ChatAgentContext.Provider>
          </>
        )}
      </main>
      <UpgradeDialog open={upgradeOpen} onClose={() => setUpgradeOpen(false)} />
      <NewMissionDialog
        open={newMissionOpen}
        onClose={() => setNewMissionOpen(false)}
        onCreated={handleMissionCreated}
      />
    </div>
  );
}

function AgentChat({
  agentId,
  modelDepKey,
  thread,
  onRunError,
}: {
  agentId: string;
  modelDepKey?: string | null;
  thread: ChatThread;
  onRunError: (msg: string, code?: string, items?: AgentSetupItem[], retry?: () => Promise<void>) => void;
}) {
  const { copilotkit } = useCopilotKit();

  useLayoutEffect(() => {
    return () => {
      const agent = copilotkit.getAgent(agentId);
      if (!agent) return;
      if (!thread.restoreHistory) void agent.detachActiveRun().catch(() => {});
      if (agent.messages.length > 0) agent.setMessages([]);
      agent.setState({});
      agent.pendingInterrupts = [];
    };
  }, [agentId, copilotkit, thread.id, thread.restoreHistory]);

  return (
    <CopilotChatConfigurationProvider
      key={`${agentId}:${thread.id}`}
      agentId={agentId}
      threadId={thread.id}
      hasExplicitThreadId={thread.restoreHistory}
    >
      <CopilotChat
        agentId={agentId}
        className="min-h-0 flex-1"
        chatView={agentId === DIRECT_CHAT_ID ? DirectChatView : AttachmentConversationView}
        input={CHAT_INPUT_SLOT}
        welcomeScreen={CHAT_WELCOME_SLOT}
        onError={(event) => {
          // CopilotChat's onError is a union: either the AG-UI error event
          // ({ error, code, context }) or a passthrough React SyntheticEvent.
          // Discriminate: the AG-UI event carries an `error` field (an Error).
          if (!("error" in event)) return;
          const error = event.error;
          // Ignore user-initiated cancels and empty aborts.
          const msg = error?.message ?? "";
          if (
            error?.name === "AbortError" ||
            msg === "Fetch is aborted" ||
            msg === "signal is aborted without reason" ||
            msg === "component unmounted" ||
            msg === ""
          ) {
            return;
          }
          const status = (error as Error & { status?: number }).status;
          const payload = (error as Error & { payload?: unknown }).payload;
          const serverMsg = payload && typeof payload === "object" && "error" in payload &&
            typeof payload.error === "string" ? payload.error : undefined;
          const code =
            payload && typeof payload === "object" && "code" in payload
              ? String((payload as { code: unknown }).code)
              : (error as Error & { code?: string }).code ?? ("code" in event ? event.code : undefined);
          if (code === FREE_ROUTER_LIMIT_REACHED) {
            onRunError(FREE_ROUTER_LIMIT_MESSAGE, code);
            return;
          }
          if (agentId === DIRECT_CHAT_ID && code === DIRECT_CHAT_FREE_UNAVAILABLE) {
            onRunError(serverMsg ?? DIRECT_CHAT_FREE_UNAVAILABLE_MESSAGE, code);
            return;
          }
          if (code === DIRECT_CHAT_KEY_REQUIRED) {
            onRunError("Add an API key for this model to send your message.", code);
            return;
          }
          if (agentId === DIRECT_CHAT_ID && (status === 400 || status === 404 || code === "DIRECT_CHAT_MODEL_UNAVAILABLE")) {
            onRunError("That model is unavailable. Choose another model.");
            return;
          }
          const agent = copilotkit.getAgent(agentId);
          const failedMessage = agent?.messages.at(-1);
          const retry = isModelApiKeyRejection(code) && agent && failedMessage?.role === "user"
            ? async () => {
              if (agent.isRunning || agent.threadId !== thread.id || agent.messages.at(-1)?.id !== failedMessage.id) return;
              onRunError("");
              try {
                await copilotkit.runAgent({ agent });
              } catch {
                onRunError(failure.message, failure.code, [], retry);
              }
            }
            : undefined;
          // HTTP-backed failures (rate limits, plan/quota gates, removed
          // agents) carry the server's human-friendly message. The 402's
          // error code is forwarded so the parent can decide banner styling
          // and whether an Upgrade affordance applies (it needs the org's
          // plan for that, which lives here as billing state in the parent).
          // Server-minted author-actionable copies (unreachable backend,
          // undecryptable credential) exact-match the shared constants and
          // pass through verbatim; everything else gets the generic banner
          // — deliberately NOT the raw error message: non-HTTP errors can
          // carry internal details (URLs, stack fragments).
          if (msg === "Thread already running" || ("context" in event &&
            event.context?.runtimeErrorCode === "THREAD_ALREADY_RUNNING")) {
            onRunError("Another reply is running in this conversation. Wait for it to finish, then try again.");
            return;
          }
          const failure = classifyRunFailure({
            status,
            serverMsg,
            code,
            errorMessage: msg,
            modelDepKey,
          });
          const message = agentId === DIRECT_CHAT_ID && failure.message === GENERIC_RUN_FAILURE_MESSAGE
            ? "The model didn’t finish responding. Check the conversation before trying again."
            : failure.message;
          onRunError(message, failure.code,
            failure.code === "AGENT_REQUIREMENTS_MISSING" ? agentSetupItems(payload) : [], retry);
        }}
      />
    </CopilotChatConfigurationProvider>
  );
}

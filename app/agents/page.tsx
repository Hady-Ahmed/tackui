"use client";

import { useState, useEffect, useCallback, useRef, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import type {
  PublicAgent,
  AgentAuthMode,
  AgentSecretStatus,
} from "@/lib/agents/agents.config";
import { BackToChat } from "@/components/back-to-chat";
import { BuilderForm } from "@/components/builder/builder-form";
import {
  extractErrorMessage,
  sortTools,
  type BuilderToolOption,
  type CredentialsState,
  type PlatformModel,
} from "@/components/builder/builder-config";
import { canChangeInstalledKnowledge, canConfigureInstalledMcp, canEditOwnBuilderAgent, chatHref, installedMcpHref } from "@/lib/agents/agent-navigation";
import { InstalledAgentKnowledgeDialog } from "@/components/installed-agent-knowledge-dialog";
import { InstalledMcpDialog } from "@/components/installed-mcp-dialog";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { UpgradeDialog } from "@/components/upgrade-dialog";
import { PublishDialog } from "@/components/publish-dialog";
import { BuilderUpdateDialog } from "@/components/builder-update-dialog";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import { useBilling } from "@/lib/billing/use-billing";
import type { PublicConnector } from "@/lib/connectors/connector-store";
import {
  TEST_HELP,
  TestBadge,
  useTestResults,
  type TestResult,
} from "@/components/test-connection";

type FormState = {
  name: string;
  description: string;
  endpoint: string;
  authMode: AgentAuthMode;
  jwtSecret: string;
  jwtScopes: string;
};

const emptyForm: FormState = {
  name: "",
  description: "",
  endpoint: "",
  authMode: "none",
  jwtSecret: "",
  jwtScopes: "",
};

/** Which form the panel is showing. "builder" = the agent builder form
 *  (member-accessible, create or edit); "custom" = the endpoint/JWT form
 *  for connecting an existing AG-UI backend (org-admin gated). */
type PanelKind = "builder" | "custom";

/** The agent being edited, when the panel is in edit mode. The name is
 *  snapshotted from the table row so the panel heading renders instantly
 *  (the builder form fetches the full definition itself). */
type Editing = {
  id: string;
  kind: PanelKind;
  name: string;
  hasJwtSecret: boolean;
  jwtSecretStatus: AgentSecretStatus;
};

function builderEditing(agent: PublicAgent): Editing {
  return { id: agent.id, kind: "builder", name: agent.name, hasJwtSecret: false, jwtSecretStatus: "none" };
}

/**
 * /agents — the one workspace agent-management surface. Three agent kinds,
 * one page: builder agents (created here via the embedded agent builder
 * form — member-accessible, author-only edits), custom endpoint agents
 * (org-admin only), and catalog installs (curator-managed, no local
 * edits). The panel above the table shows the correct form per kind.
 * Wrapped in Suspense because the inner page reads ?add=1 via
 * useSearchParams (Next requires a boundary on statically prerendered
 * routes).
 */
export default function AgentsPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <AgentsPageInner />
    </Suspense>
  );
}

function PageLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-50 dark:bg-black">
      <p className="text-sm text-zinc-400">Loading...</p>
    </div>
  );
}

/** Which pane the publish dialog opens at: the publish form ("publish"),
 *  or the unpublish confirm for a live listing ("unpublish"). */
type PublishDialogTarget = {
  agent: PublicAgent;
  initialView: "publish" | "unpublish";
};

/** Per-row publish state (#414), fetched lazily for builder rows the
 *  viewer can act on destructively or authorially — the author's own
 *  rows (the publish affordance) and, since #502, every builder row a
 *  manager can DELETE (the confirm's installer blast-radius line). The
 *  publish GET is addressed by the AGENT id, so the row needs no
 *  listing-id handle; absent = not yet fetched (the row renders nothing
 *  from the state until its read lands, so rows the viewer can't act on
 *  never flicker a control). */
type RowPublishState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; listing: PublicBuilderListing | null };

/** The row delete-confirm dialog's captured target (#484): which agent
 *  the dialog is asking about, and whether the ask-time #414
 *  publish-state read answered a live listing — the blast-radius line
 *  fires only on that answer (unknown states never claim one). The
 *  shared dialog renders only `name` + `liveCatalogListing`
 *  (its own minimal DeleteConfirmTarget); `id` is page-business —
 *  the DELETE call the confirm gates addresses it. */
type DeleteConfirmTarget = {
  id: string;
  name: string;
  liveCatalogListing: boolean;
};

function AgentsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const addParam = searchParams.get("add");
  const initialKind = searchParams.get("kind") === "custom" ? "custom" : "builder";
  const starterParam = searchParams.get("preset") === "starter";
  const editParam = searchParams.get("edit");
  const knowledgeParam = searchParams.get("knowledge");
  const mcpParam = searchParams.get("mcp");
  const fromAgent = searchParams.get("fromAgent");
  const fromThread = searchParams.get("fromThread");
  const returnToChat = fromAgent ? chatHref(fromAgent, fromThread) : undefined;
  const { data: session, isPending } = authClient.useSession();
  const { config } = useAuthConfig();
  const { canManage, loading: canManageLoading } = useCanManageAgents();
  const { billing } = useBilling();
  const [agents, setAgents] = useState<PublicAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  // The add panel's kind (builder default — the headline flow). Only
  // meaningful while !editing; admins can flip it, members see the
  // builder form only (custom agents are org-admin created).
  const [addKind, setAddKind] = useState<PanelKind>("builder");
  const [startWithPreset, setStartWithPreset] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Plan-cap paywall on the custom-endpoint form — same moment the builder
  // form handles with its UpgradeDialog (both forms live on this page; the
  // handling must not depend on which tab the admin had open).
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const { formTest, rowTests, runFormTest, runRowTest, resetFormTest } =
    useTestResults();
  const [formOpen, setFormOpen] = useState(false);
  // One-shot latch so ?add=1 opens the add panel exactly once (sidebar +
  // chat empty-state CTA). Render-time adjustment — covers both direct
  // URL visits and hydration, and never closes a panel the user opened
  // manually afterwards.
  const [openedFromAddParam, setOpenedFromAddParam] = useState(false);
  if (addParam === "1" && !editParam && !openedFromAddParam) {
    setOpenedFromAddParam(true);
    setAddKind(initialKind);
    setStartWithPreset(starterParam && initialKind === "builder");
    setFormOpen(true);
  }
  const panelRef = useRef<HTMLDivElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const focusListAfterClose = useRef(false);

  // The signed-in user id — drives the author-only Edit gate on builder
  // rows (same rule the backend PATCH/DELETE enforce).
  const currentUserId = session?.user.id ?? config?.user?.id ?? null;
  const [knowledgeTarget, setKnowledgeTarget] = useState<PublicAgent | null>(null);
  const [knowledgeNotice, setKnowledgeNotice] = useState(false);
  const knowledgeAgent = knowledgeTarget ?? agents.find(
    (agent) => agent.id === knowledgeParam && canChangeInstalledKnowledge(agent, currentUserId),
  );
  const [handledEdit, setHandledEdit] = useState<string | null>(null);
  if (editParam && editParam !== handledEdit && !loading && !listError && currentUserId) {
    setHandledEdit(editParam);
    const requested = agents.find((agent) => agent.id === editParam);
    if (requested && canEditOwnBuilderAgent(requested, currentUserId)) {
      setEditing(builderEditing(requested));
      setError(null);
      setFormOpen(true);
    } else {
      setError("This agent is unavailable to edit.");
    }
  }

  // Per-row publish state + the publish dialog (#414). The state fetch
  // fires for builder rows the viewer can act on: their own (the
  // publish affordance — the route's author branch) and, since #502,
  // every builder row a manager can delete (the route answers for
  // canManageAgents — the DELETE route's own gate — so the confirm's
  // blast-radius line has its data). A plain member's non-authored rows
  // issue no request at all (the route would 403 them — the fetch gate
  // mirrors the response gate).
  const [publishStates, setPublishStates] = useState<Record<string, RowPublishState>>({});
  const publishStatesRef = useRef(publishStates);
  useEffect(() => {
    publishStatesRef.current = publishStates;
  }, [publishStates]);
  const [publishDialog, setPublishDialog] = useState<PublishDialogTarget | null>(null);

  // The row delete-confirm dialog (#484) — the styled replacement for the
  // native `confirm()`. The target is captured at ask time (name +
  // blast-radius branch, see requestDelete); `deleting` locks the
  // buttons and the dismissals while the DELETE round-trip is in flight.
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmTarget | null>(null);
  const [deleting, setDeleting] = useState(false);

  // The sync dialog (#435) + its success toast. The toast auto-dismisses
  // on the same clock pattern as platform-admin's saved-catalog notice —
  // a success line that lingers forever is just noise.
  const [syncDialog, setSyncDialog] = useState<PublicAgent | null>(null);
  const [syncToast, setSyncToast] = useState<string | null>(null);
  const syncToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const timer = syncToastTimer;
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const fetchPublishState = useCallback(
    async (agentId: string) => {
      setPublishStates((prev) => ({ ...prev, [agentId]: { kind: "loading" } }));
      try {
        const res = await fetch(`/api/agents/builder/${agentId}/publish`);
        if (res.status === 401) {
          router.push("/login");
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setPublishStates((prev) => ({ ...prev, [agentId]: { kind: "error" } }));
          return;
        }
        setPublishStates((prev) => ({
          ...prev,
          [agentId]: {
            kind: "ready",
            listing: (data as { listing?: PublicBuilderListing | null }).listing ?? null,
          },
        }));
      } catch {
        setPublishStates((prev) => ({ ...prev, [agentId]: { kind: "error" } }));
      }
    },
    [router],
  );

  // Kick the lazy reads as actionable builder rows land in the list —
  // the author's own rows, and every builder row when the viewer
  // manages the org (#502: the delete confirm's blast-radius line needs
  // the row's state at ask time, resolved BEFORE the click — a read
  // landing mid-dialog can't flip the copy the user is reading, so the
  // fetch rides the list like the author flow's does, not the click).
  // Ref indirection satisfies react-hooks/set-state-in-effect (the
  // loader sets state after its fetch resolves — the same pattern as the
  // page's other loaders).
  const fetchPublishStateRef = useRef(fetchPublishState);
  useEffect(() => {
    fetchPublishStateRef.current = fetchPublishState;
  }, [fetchPublishState]);
  useEffect(() => {
    for (const a of agents) {
      const fetchable =
        canEditBuilderRow(a, currentUserId) ||
        (canManage && a.origin === "builder");
      if (fetchable && publishStatesRef.current[a.id] === undefined) {
        void fetchPublishStateRef.current(a.id);
      }
    }
  }, [agents, currentUserId, canManage]);

  /** A publish/unpublish landed inside the dialog — the row's state
   *  updates from the response (no refetch round-trip). */
  const handlePublishStateChange = useCallback(
    (agentId: string, listing: PublicBuilderListing | null) => {
      setPublishStates((prev) => ({ ...prev, [agentId]: { kind: "ready", listing } }));
    },
    [],
  );

  /** The edited agent's #414 listing as the builder form's delete-confirm
   *  input (#432): the listing only when the row's publish-state read
   *  landed (ready); undefined while loading/error/absent — the form
   *  never warns off an unknown state. */
  const builderFormListing = (
    agentId: string,
  ): PublicBuilderListing | null | undefined => {
    const state = publishStates[agentId];
    return state?.kind === "ready" ? state.listing : undefined;
  };

  // Both session/config guards on this page — the redirect gate below
  // and the catalog-loader effect further down — key on VALUE
  // primitives, not the session/config objects (#472, #473): whether a
  // guard re-runs must not depend on the referential stability of
  // authClient.useSession() or useAuthConfig() — neither library
  // documents that stability (both are stable today by accident), and a
  // regression would re-run an effect on every render (for the loader,
  // refetching all four catalogs each time). The booleans map 1:1 to
  // the truthiness checks the objects previously fed the guards.
  const sessionReady = Boolean(session);
  const configReady = Boolean(config);
  const authDisabled = config?.authDisabled ?? false;

  useEffect(() => {
    if (isPending || !configReady) return;
    // In solo mode (AUTH_DISABLED=true) the server treats every visitor
    // as the synthetic admin — grant full access without redirecting.
    if (authDisabled) return;
    if (!sessionReady) {
      router.push("/login");
      return;
    }
    // Members may view the table and edit their OWN builder agents here
    // (the builder is member-accessible); the admin-only surfaces —
    // custom endpoint agents, connector management, deletes — gate their
    // controls individually (and the backend enforces the same lines).
  }, [isPending, sessionReady, configReady, authDisabled, router]);

  const fetchAgents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/agents");
      if (res.status === 401) {
        // Session expired server-side — the login page is the honest
        // surface (retrying here would fail forever).
        router.push("/login");
        return;
      }
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      setAgents(await res.json());
      setListError(null);
    } catch {
      // A failed list fetch must not render as "No agents yet" — that's
      // a false claim (the agents may exist) with no way forward. The
      // error pane below offers a retry; a 401 redirects via the login
      // push above.
      setListError("Couldn't reach the server — please try again.");
    } finally {
      setLoading(false);
    }
  }, [router]);

  const fetchRef = useRef(fetchAgents);
  useEffect(() => {
    fetchRef.current = fetchAgents;
  }, [fetchAgents]);

  useEffect(() => {
    fetchRef.current();
  }, []);

  /** A confirmed sync (#435) landed: refetch the list (the stamp bumped,
   *  so the badge and its preview recompute — and a Paused chip the
   *  sync response wouldn't carry re-annotates too) and toast the
   *  success copy on the shared auto-dismiss clock. */
  const handleSynced = useCallback(() => {
    fetchRef.current();
    if (syncToastTimer.current) clearTimeout(syncToastTimer.current);
    syncToastTimer.current = setTimeout(
      () => setSyncToast(null),
      6000,
    );
    setSyncToast("Your copy is up to date.");
  }, []);

  /** A refused merge confirm (#470): the row behind the dialog is stale
   *  — refetch WITHOUT the success toast so a no-longer-offered checkbox
   *  disappears (nothing synced, nothing to toast). */
  const handleSyncRefused = useCallback(() => {
    fetchRef.current();
  }, []);

  // The two platform catalogs + the user-scoped badge/palette data —
  // fetched ONCE per page visit and passed down into the builder form
  // (and, for connectors, the ConnectorsAdmin section below). The form
  // used to re-fetch all four on every panel open and every tab flip
  // (the kind toggle swaps the form component, remounting it); the lift
  // pays the cost once per visit instead, which also kills the
  // collapsed-value flash while the model default landed — the
  // key-aware default waits on credentials (connectivity comes from
  // hasKey), so form-owned credentials delayed it until after the
  // flicker. In-page mutations refresh through the callbacks (the key
  // form's save, connector create/update/delete); staleness across
  // tabs/windows is accepted — changes made outside this page show on
  // the next /agents load.
  const [models, setModels] = useState<PlatformModel[] | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [tools, setTools] = useState<BuilderToolOption[] | null>(null);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [credentials, setCredentials] = useState<CredentialsState | null>(null);
  const [connectors, setConnectors] = useState<PublicConnector[] | null>(null);
  const [connectorsError, setConnectorsError] = useState<string | null>(null);

  const loadModels = useCallback(async () => {
    try {
      const res = await fetch("/api/models");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setModelsError(extractErrorMessage(data, `Failed to load models (${res.status})`));
        return;
      }
      setModels(Array.isArray(data.models) ? data.models : []);
      setModelsError(null);
    } catch {
      // Own-proxy failure — without this the dropdowns sit empty forever.
      setModelsError("Couldn't reach the server — try again shortly.");
    }
  }, []);

  const loadTools = useCallback(async () => {
    try {
      const res = await fetch("/api/tools");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setToolsError(extractErrorMessage(data, `Failed to load tools (${res.status})`));
        return;
      }
      // Sorted at load (not per render): the palette renders in the
      // deterministic (toolkit, label) order for the whole visit.
      setTools(Array.isArray(data.tools) ? sortTools(data.tools) : []);
      setToolsError(null);
    } catch {
      // Own-proxy failure — without this the toolkit list sits empty forever.
      setToolsError("Couldn't reach the server — try again shortly.");
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    await Promise.all([loadModels(), loadTools()]);
  }, [loadModels, loadTools]);

  // Credentials feed the model/tool key badges AND the key-aware model
  // default (the first model of the first connected provider). No error
  // state — a failed fetch degrades to "not saved" badges on purpose;
  // the runner can retry from the key form, which has its own error
  // path (the same contract as the form-owned loader this replaced).
  const loadCredentials = useCallback(async () => {
    try {
      const res = await fetch("/api/credentials");
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const hasKey: Record<string, boolean> = {};
      for (const c of Array.isArray(data.credentials) ? data.credentials : []) {
        hasKey[c.provider] = true;
      }
      setCredentials({ hasKey, catalog: data.catalog ?? {} });
    } catch {
      // Deliberate degradation — see the comment above.
    }
  }, []);

  const loadConnectors = useCallback(async () => {
    try {
      const res = await fetch("/api/connectors");
      if (!res.ok) {
        // An outage is NOT the empty state: "No connectors yet" would be
        // a confident false claim (the org's connectors exist — the page
        // just can't see them). Leave connectors null; both consumers
        // (the builder palette, the admin section) render the error.
        const data = await res.json().catch(() => ({}));
        setConnectorsError(
          extractErrorMessage(data, `Failed to load connectors (${res.status})`),
        );
        return;
      }
      const data = await res.json().catch(() => ({}));
      setConnectors(Array.isArray(data.connectors) ? data.connectors : []);
      setConnectorsError(null);
    } catch {
      setConnectorsError("Couldn't reach the server — please try again.");
    }
  }, []);

  useEffect(() => {
    // Same signed-in condition the page renders by (the render gate
    // below): these routes 401 an anonymous visitor, so nothing may fire
    // until the session resolves — or, in solo mode (AUTH_DISABLED), the
    // auth config confirms authDisabled. Waiting for the config to land
    // too keeps the load one-shot: a signed-in visitor whose config
    // lands after their session would otherwise re-run this effect and
    // refetch all four catalogs. The deps are the value primitives
    // hoisted above precisely so this one-shot load doesn't ride two
    // libraries' object-identity discipline (#472).
    if (isPending || !configReady || (!sessionReady && !authDisabled)) return;
    // Wrapper indirection satisfies react-hooks/set-state-in-effect (the
    // loaders set state after their fetches resolve — same pattern as
    // users-admin).
    const load = async () => {
      await Promise.all([loadCatalog(), loadCredentials(), loadConnectors()]);
    };
    load();
  }, [isPending, sessionReady, configReady, authDisabled, loadCatalog, loadCredentials, loadConnectors]);

  // Bring the panel into view when it opens, when the edit target
  // changes, or when the kind toggle swaps the form.
  useEffect(() => {
    if (formOpen) {
      panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (focusListAfterClose.current) {
      focusListAfterClose.current = false;
      listHeadingRef.current?.focus();
    }
  }, [formOpen, editing?.id, addKind]);

  const updateForm = (patch: Partial<FormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
    resetFormTest();
  };

  const startEditCustom = (agent: PublicAgent) => {
    setEditing({
      id: agent.id,
      kind: "custom",
      name: agent.name,
      hasJwtSecret: agent.hasJwtSecret,
      jwtSecretStatus: agent.jwtSecretStatus,
    });
    setForm({
      name: agent.name,
      description: agent.description,
      // Edit is only reachable for non-managed, non-builder agents (the
      // other rows hide the button), but the type is optional — default
      // defensively.
      endpoint: agent.endpoint ?? "",
      // Never pre-fill secrets. The fields start empty; submitting
      // blank omits them from the PATCH (preserving the stored values).
      // hasJwtSecret drives helper text below.
      authMode: agent.authMode,
      jwtSecret: "",
      jwtScopes: agent.jwtScopes?.join(", ") ?? "",
    });
    setError(null);
    resetFormTest();
    setFormOpen(true);
  };

  const startEditBuilder = (agent: PublicAgent) => {
    setEditing(builderEditing(agent));
    setError(null);
    setFormOpen(true);
  };

  const closePanel = () => {
    if (editing?.kind === "builder") focusListAfterClose.current = true;
    setForm(emptyForm);
    setStartWithPreset(false);
    setEditing(null);
    setError(null);
    resetFormTest();
    setFormOpen(false);
    if (editParam) {
      const remaining = new URLSearchParams(searchParams.toString());
      remaining.delete("edit");
      remaining.delete("add");
      const query = remaining.toString();
      router.replace(query ? `/agents?${query}` : "/agents", { scroll: false });
    }
  };

  const closeKnowledgeDialog = () => {
    setKnowledgeTarget(null);
    if (!knowledgeParam) return;
    const remaining = new URLSearchParams(searchParams.toString());
    remaining.delete("knowledge");
    const query = remaining.toString();
    router.replace(query ? `/agents?${query}` : "/agents", { scroll: false });
  };

  // Header-button toggle: opening from closed starts a clean builder
  // panel (the headline flow); closing (Cancel path) resets any
  // in-progress add or edit.
  const toggleForm = () => {
    if (formOpen) {
      closePanel();
    } else {
      setError(null);
      setAddKind("builder");
      setFormOpen(true);
    }
  };

  // The kind toggle (add flow only): flipping swaps the form below it
  // immediately — no second click — and discards whatever was typed in
  // the other form (both are short; a confirm dialog would be worse).
  const flipAddKind = () => {
    const next: PanelKind = panelIsBuilder ? "custom" : "builder";
    setAddKind(next);
    setStartWithPreset(false);
    setForm(emptyForm);
    setError(null);
    resetFormTest();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);

    const payload = {
      name: form.name,
      description: form.description,
      endpoint: form.endpoint,
      // authMode is always sent (defaults to "none"). jwtSecret follows
      // the same blank-preserve pattern — only sent when non-blank, so
      // blank submit on PATCH keeps the existing value.
      authMode: form.authMode,
      ...(form.jwtSecret ? { jwtSecret: form.jwtSecret } : {}),
      // jwtScopes: comma-separated text → string[]. Always sent (even
      // when empty) so clearing the field clears the stored value —
      // unlike jwtSecret, scopes are config, not a secret, so blank
      // means "remove all scopes", not "keep existing".
      jwtScopes: form.jwtScopes.split(",").map((s) => s.trim()).filter(Boolean),
    };

    try {
      const url = editing ? `/api/agents/${editing.id}` : "/api/agents";
      const method = editing ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || `Request failed (${res.status})`);
        // Same paywall moment the builder form handles: the plan-cap 402
        // opens the upgrade dialog for org admins instead of leaving a
        // dead-end error message.
        if (data.code === "PLAN_AGENT_LIMIT" && canManage && billing) setUpgradeOpen(true);
        return;
      }

      await fetchAgents();
      closePanel();
    } catch {
      // A network throw is not a server-reported error — without this
      // catch the button silently does nothing (unhandled rejection).
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  /** The row's Delete/Remove click (#484): opens the styled confirm
   *  dialog instead of the old native `confirm()`. The blast-radius
   *  branch is resolved HERE, at ask time, and captured into the
   *  dialog's target — a read landing mid-dialog can't flip the copy
   *  the user is reading. */
  const requestDelete = (id: string, name?: string) => {
    // Managed agents keep their config on the server (the catalog row is
    // a reference), so removal is just "this workspace stops having it".
    const label = name ?? id;
    // The live-listing warning (#432) rides the #414 publish-state read:
    // deleting a builder agent whose catalog listing is live also
    // unpublishes it and tombstones every installer's copy into Removed
    // (#416, #481) — the confirm says so only when the read landed and
    // answers live. Since #502 the read answers for org managers too
    // (the same set this Delete button admits), so an admin deleting a
    // member's published agent gets the same disclosure the author
    // does; a state that never landed (still loading, failed read, or a
    // non-manager viewer the fetch gate skips) keeps the plain confirm
    // — silence is not a false claim.
    const row = agents.find((a) => a.id === id);
    const state = publishStates[id];
    setDeleteConfirm({
      id,
      name: label,
      liveCatalogListing:
        row?.origin === "builder" &&
        state?.kind === "ready" &&
        (state.listing?.isActive ?? false),
    });
  };

  /** The dialog's confirmed Delete — the SAME delete mechanics the
   *  native confirm used to gate (#484 changes the ask, not the
   *  delete): the route, the error strings and the refetch are
   *  untouched. The dialog closes on any outcome — an error surfaces on
   *  the page's error banner (the surface this flow always used), now
   *  visible behind the dismissed dialog. */
  const confirmDelete = async () => {
    if (!deleteConfirm || deleting) return;
    const { id } = deleteConfirm;
    setDeleting(true);
    try {
      const res = await fetch(`/api/agents/${id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || "Delete failed");
        setDeleteConfirm(null);
        return;
      }
      if (editing?.id === id) closePanel();
      setDeleteConfirm(null);
      await fetchAgents();
    } catch {
      setError("Couldn't reach the server — please try again.");
      setDeleteConfirm(null);
    } finally {
      setDeleting(false);
    }
  };

  const cancelDelete = () => {
    if (!deleting) setDeleteConfirm(null);
  };

  const handleBuilderSaved = (saved: PublicAgent) => {
    if (!editing) {
      router.push(chatHref(saved.id));
      return;
    }
    setEditing(builderEditing(saved));
    setAgents((previous) => previous.map((agent) => agent.id === saved.id ? { ...agent, ...saved } : agent));
  };
  const handleBuilderDeleted = () => {
    void fetchAgents();
    closePanel();
  };

  if (isPending || !config || canManageLoading || (!session && !config.authDisabled)) {
    return <PageLoading />;
  }

  const showPanel = formOpen;
  const panelIsBuilder = editing ? editing.kind === "builder" : addKind === "builder" || !canManage;
  const editedBuilder = editing?.kind === "builder"
    ? agents.find((agent) => agent.id === editing.id && canEditOwnBuilderAgent(agent, currentUserId))
    : undefined;
  const mcpAgent = agents.find((agent) => agent.id === mcpParam && canConfigureInstalledMcp(agent, currentUserId));

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-10">
        <header className="mb-8 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">
              Agents
            </h1>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
              Add, edit, or remove this workspace&apos;s agents. Build a new
              one with the agent builder, or connect your own AG-UI backend.
            </p>
          </div>
          <BackToChat href={returnToChat} />
        </header>

        {error && (
          <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </div>
        )}

        <section className="mb-10">
          <div className="mb-4 flex items-center justify-between gap-3">
            <h2 ref={listHeadingRef} tabIndex={-1} className="text-sm font-semibold uppercase tracking-wide text-zinc-400 outline-none">
              {/* The count only renders once loading resolved — "(0)" during
                  the fetch reads as data loss on slow connections. */}
              {loading ? "Configured agents" : `Configured agents (${agents.length})`}
            </h2>
            {(!formOpen || editing?.kind !== "builder") && (
              <button
                type="button"
                onClick={toggleForm}
                className="shrink-0 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                {formOpen ? "Close" : "+ Add agent"}
              </button>
            )}
          </div>

          {showPanel && (
            <div
              ref={panelRef}
              className="mb-6 scroll-mt-4 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950"
            >
              {/* Kind toggle — the add flow only (an edit is always the
                  edited agent's kind). Org-admin only: custom endpoint
                  agents are admin-created, so members get the builder
                  form straight away with no toggle. Flipping discards
                  the other form's input (see flipAddKind). */}
              {!editing && canManage && (
                <div
                  className="mb-5 flex w-fit gap-1 rounded-lg bg-zinc-100 p-1 dark:bg-zinc-900"
                  role="tablist"
                  aria-label="Agent type"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={panelIsBuilder}
                    onClick={!panelIsBuilder ? flipAddKind : undefined}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      panelIsBuilder
                        ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-950 dark:text-zinc-50"
                        : "text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
                    }`}
                  >
                    Create a new agent
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={!panelIsBuilder}
                    onClick={panelIsBuilder ? flipAddKind : undefined}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      !panelIsBuilder
                        ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-950 dark:text-zinc-50"
                        : "text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
                    }`}
                  >
                    Connect an existing agent
                  </button>
                </div>
              )}

              {editing && (
                <div className="mb-4">
                  <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                    Edit {editing.name}
                  </h3>
                </div>
              )}

              {panelIsBuilder ? (
                <BuilderForm
                  key={editing?.id ?? "create"}
                  mode={editing?.kind === "builder" ? "edit" : "create"}
                  startWithPreset={startWithPreset}
                  agentId={editing?.kind === "builder" ? editing.id : undefined}
                  publishListing={
                    editing && editing.kind === "builder"
                      ? builderFormListing(editing.id)
                      : undefined
                  }
                  models={models}
                  modelsError={modelsError}
                  tools={tools}
                  toolsError={toolsError}
                  retryCatalogs={loadCatalog}
                  credentials={credentials}
                  refreshCredentials={loadCredentials}
                  connectors={connectors}
                  connectorsError={connectorsError}
                  retryConnectors={loadConnectors}
                  onSaved={handleBuilderSaved}
                  onPublish={editedBuilder ? () => setPublishDialog({ agent: editedBuilder, initialView: "publish" }) : undefined}
                  onOpenChat={() => {
                    if (editing) router.push(chatHref(editing.id, editing.id === fromAgent ? fromThread : null));
                  }}
                  onDeleted={handleBuilderDeleted}
                  onCancel={closePanel}
                />
              ) : (
                <form
                  onSubmit={handleSubmit}
                  className="space-y-4"
                >
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field label="Name" required>
                      <input
                        value={form.name}
                        onChange={(e) => updateForm({ name: e.target.value })}
                        required
                        className={inputClass()}
                        placeholder="Research Agent"
                      />
                    </Field>
                    <Field label="Description" required>
                      <input
                        value={form.description}
                        onChange={(e) => updateForm({ description: e.target.value })}
                        required
                        className={inputClass()}
                        placeholder="LangGraph-powered web research assistant"
                      />
                    </Field>
                  </div>

                  <Field label="Endpoint" required hint="full URL including port">
                    <input
                      value={form.endpoint}
                      onChange={(e) => updateForm({ endpoint: e.target.value })}
                      required
                      type="url"
                      className={inputClass()}
                      placeholder="http://localhost:8001/agent"
                    />
                  </Field>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field
                      label="Auth mode"
                      hint={
                        form.authMode === "jwt"
                          ? "Runtime mints a short-lived JWT per run, signed with the secret below, sent as Authorization: Bearer"
                          : "No auth — the agent endpoint is anonymous. User id is forwarded via forwardedProps.user_id"
                      }
                    >
                      <select
                        value={form.authMode}
                        onChange={(e) => {
                          const authMode = e.target.value as AgentAuthMode;
                          updateForm({ authMode, jwtSecret: "", jwtScopes: "" });
                        }}
                        className={inputClass()}
                      >
                        <option value="none">None (anonymous)</option>
                        <option value="jwt">JWT (HS256)</option>
                      </select>
                    </Field>
                    {form.authMode === "jwt" && (
                      <>
                        <Field
                          label="JWT secret"
                          hint={
                            editing && editingSecretUndecryptable() ? (
                              <span className="font-medium text-amber-600 dark:text-amber-400">
                                Stored secret can&apos;t be decrypted — the
                                encryption key may have changed. Runs fail
                                until it is re-saved: type a new value below
                                and update the agent.
                              </span>
                            ) : editing && editingHasJwtSecret()
                              ? "Key set ✓ — leave blank to keep existing, type a new value to replace"
                              : "Shared HS256 secret (≥32 chars). Set this to the same value as your backend's JWT verification key."
                          }
                        >
                          <input
                            value={form.jwtSecret}
                            onChange={(e) => updateForm({ jwtSecret: e.target.value })}
                            type="password"
                            minLength={32}
                            className={inputClass()}
                            placeholder={
                              editing && editingHasJwtSecret()
                                ? "(unchanged)"
                                : "at least 32 characters"
                            }
                          />
                        </Field>
                        <Field
                          label="JWT scopes"
                          hint="Comma-separated, e.g. agents:run. Only needed if your backend has authorization=True enabled — otherwise leave blank."
                        >
                          <input
                            value={form.jwtScopes}
                            onChange={(e) => updateForm({ jwtScopes: e.target.value })}
                            className={inputClass()}
                            placeholder="agents:run"
                          />
                        </Field>
                      </>
                    )}
                  </div>

                  <p className="text-xs text-zinc-500">
                    Need an agent backend?{" "}
                    <a
                      href="https://docs.ag-ui.com/quickstart/server"
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue-600 hover:underline dark:text-blue-400"
                    >
                      AG-UI quickstart →
                    </a>
                    {" · "}
                    <a
                      href="https://github.com/ag-ui-protocol/ag-ui"
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue-600 hover:underline dark:text-blue-400"
                    >
                      Browse 19 integrations →
                    </a>
                  </p>

                  <div className="flex flex-wrap items-center gap-2 pt-2">
                    <button
                      type="submit"
                      disabled={submitting}
                      className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                    >
                      {submitting
                        ? "Saving..."
                        : editing
                          ? "Update agent"
                          : "Create agent"}
                    </button>
                    <button
                      type="button"
                      onClick={closePanel}
                      className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => runFormTest(form.endpoint)}
                      disabled={
                        formTest.status === "loading" || !form.endpoint
                      }
                      className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      title={TEST_HELP}
                    >
                      {formTest.status === "loading" ? "Testing..." : "Test connection"}
                    </button>
                    <span
                      className="ml-1 inline-flex cursor-help text-zinc-400 transition-colors hover:text-zinc-600 dark:hover:text-zinc-300"
                      title={TEST_HELP}
                      aria-label="What does Test connection check?"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        viewBox="0 0 16 16"
                        fill="currentColor"
                        className="h-4 w-4"
                        aria-hidden="true"
                      >
                        <path
                          fillRule="evenodd"
                          d="M8 15A7 7 0 1 0 8 1a7 7 0 0 0 0 14Zm0-9a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM7 7a.75.75 0 0 0 0 1.5h.25v2.5H7a.75.75 0 0 0 0 1.5h2a.75.75 0 0 0 0-1.5h-.25v-3A.75.75 0 0 0 8 7H7Z"
                          clipRule="evenodd"
                        />
                      </svg>
                    </span>
                    <TestBadge result={formTest} />
                  </div>
                </form>
              )}
            </div>
          )}

          {/* Over-limit banner — surfaces the post-cancellation state
              where a downgraded Team org has more agents than the Free
              3-agent cap. Informational only; existing agents keep
              running, the server blocks new ones until the owner
              removes agents or upgrades. Tombstones (removed catalog
              agents kept for history) don't count toward the cap. */}
          {!loading &&
            canManage &&
            billing !== null &&
            billing.limits.maxAgents !== null &&
            (() => {
              const liveAgents = agents.filter((a) => !a.templateRemovedAt);
              return liveAgents.length > billing.limits.maxAgents ? (
                <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
                  Your workspace is over the {billing.limits.label} plan&apos;s{" "}
                  {billing.limits.maxAgents}-agent limit. Remove{" "}
                  {liveAgents.length - billing.limits.maxAgents} agent
                  {liveAgents.length - billing.limits.maxAgents === 1 ? "" : "s"} or
                  upgrade in the account menu.
                </div>
              ) : null;
            })()}

          {loading ? (
            <p className="text-sm text-zinc-400">Loading...</p>
          ) : listError ? (
            <div className="rounded-xl border border-red-200 bg-red-50 px-6 py-8 text-center dark:border-red-900 dark:bg-red-950">
              <p className="text-sm text-red-700 dark:text-red-300">{listError}</p>
              <button
                type="button"
                onClick={() => fetchRef.current()}
                className="mt-3 rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-900"
              >
                Retry
              </button>
            </div>
          ) : agents.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 px-6 py-8 text-center dark:border-zinc-800">
              <p className="text-sm text-zinc-400">
                No agents yet — new ones appear in the chat sidebar immediately.
              </p>
              {!formOpen && (
                <button
                  type="button"
                  onClick={toggleForm}
                  className="mt-3 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  Add your first agent
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Desktop table — hidden on mobile. */}
              <div className="hidden overflow-hidden rounded-xl border border-zinc-200 md:block dark:border-zinc-800">
                <table className="w-full text-left text-sm">
                  <thead className="bg-zinc-100 text-xs uppercase tracking-wide text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
                    <tr>
                      <th className="px-4 py-2">Name</th>
                      <th className="px-4 py-2">Endpoint</th>
                      <th className="px-4 py-2 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                    {agents.map((agent) => (
                      <AgentRow
                        key={agent.id}
                        agent={agent}
                        rowTest={rowTests[agent.id] ?? { status: "idle" }}
                        canManage={canManage === true}
                        currentUserId={currentUserId}
                        onEdit={startEditBuilder}
                        onEditCustom={startEditCustom}
                        onTest={(id, endpoint) => runRowTest(id, endpoint)}
                        rowTestLoading={rowTests[agent.id]?.status === "loading"}
                        onDelete={requestDelete}
                        publishState={publishStates[agent.id]}
                        onOpenPublish={(a, initialView) => setPublishDialog({ agent: a, initialView })}
                        onRetryPublish={(id) => void fetchPublishState(id)}
                        onSync={setSyncDialog}
                        onChangeKnowledge={setKnowledgeTarget}
                      />
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Mobile card list — stacked per agent. Hidden on desktop. */}
              <ul className="space-y-3 md:hidden">
                {agents.map((agent) => (
                  <AgentCard
                    key={agent.id}
                    agent={agent}
                    rowTest={rowTests[agent.id] ?? { status: "idle" }}
                    canManage={canManage === true}
                    currentUserId={currentUserId}
                    onEdit={startEditBuilder}
                    onEditCustom={startEditCustom}
                    onTest={(id, endpoint) => runRowTest(id, endpoint)}
                    rowTestLoading={rowTests[agent.id]?.status === "loading"}
                    onDelete={requestDelete}
                    publishState={publishStates[agent.id]}
                    onOpenPublish={(a, initialView) => setPublishDialog({ agent: a, initialView })}
                    onRetryPublish={(id) => void fetchPublishState(id)}
                    onSync={setSyncDialog}
                    onChangeKnowledge={setKnowledgeTarget}
                  />
                ))}
              </ul>
            </>
          )}
        </section>

        {config.authDisabled && canManage && (
          <Link href="/app/mcp-servers" className="text-sm font-medium text-blue-700 hover:underline dark:text-blue-400">
            Manage MCP servers
          </Link>
        )}
        <UpgradeDialog open={upgradeOpen} onClose={() => setUpgradeOpen(false)} />

        {/* The row delete confirm (#484) — the styled replacement for the
            native `confirm()`: the shared components/delete-confirm-dialog
            (since #501 also the builder form's edit-panel delete), single-
            sourced copy (lib/catalog/delete-confirm.ts), same delete
            mechanics, real Cancel/Delete buttons, Escape and backdrop
            dismiss = cancel. */}
        {deleteConfirm && (
          <DeleteConfirmDialog
            target={deleteConfirm}
            deleting={deleting}
            onConfirm={() => void confirmDelete()}
            onCancel={cancelDelete}
          />
        )}

        {/* The publish/unpublish dialog (#414) — author-gated rows open it;
            the dialog resolves the fresh listing state and the KB section. */}
        {publishDialog && (
          <PublishDialog
            agent={publishDialog.agent}
            initialView={publishDialog.initialView}
            currentUserId={currentUserId}
            onClose={() => setPublishDialog(null)}
            onStateChange={(listing) =>
              handlePublishStateChange(publishDialog.agent.id, listing)
            }
            onUnauthorized={() => router.push("/login")}
          />
        )}
        {mcpAgent && (
          <InstalledMcpDialog key={mcpAgent.id} agent={mcpAgent} canManage={canManage === true}
            onClose={() => router.replace(returnToChat ?? "/agents")}
            onSaved={() => {
              void fetchAgents();
              router.replace(returnToChat ?? "/agents");
            }} />
        )}

        {/* The sync dialog (#435) — the row's Update available affordance
            opens it; a confirmed sync refetches the list (the badge and
            its preview recompute) and toasts, while a refused merge
            confirm (#470) refetches without the toast. The open dialog
            renders the CURRENT list's row for that id — the captured
            snapshot would keep the stale preview alive after a refresh
            (#470's dead-checkbox linger); if the row vanished entirely
            (deleted mid-dialog) the captured object keeps the dialog
            open and its confirm honestly 404s via the route. */}
        {syncDialog && (
          <BuilderUpdateDialog
            agent={agents.find((a) => a.id === syncDialog.id) ?? syncDialog}
            onClose={() => setSyncDialog(null)}
            onSynced={handleSynced}
            onRefresh={handleSyncRefused}
            onUnauthorized={() => router.push("/login")}
            canManage={canManage === true}
          />
        )}

        {/* The sync's success toast (#435) — polite live region so screen
            readers hear it; auto-dismisses on the shared clock pattern. */}
        {knowledgeAgent && (
          <InstalledAgentKnowledgeDialog
            key={knowledgeAgent.id}
            agent={knowledgeAgent}
            onClose={closeKnowledgeDialog}
            onSaved={() => {
              setKnowledgeNotice(true);
              void fetchAgents();
            }}
          />
        )}
        {knowledgeNotice && (
          <p role="status" className="mt-4 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300">
            Knowledge base changed.
          </p>
        )}
        {syncToast && (
          <div
            role="status"
            aria-live="polite"
            className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-green-200 bg-green-50 px-4 py-2 text-sm font-medium text-green-700 shadow-lg dark:border-green-900 dark:bg-green-950 dark:text-green-300"
          >
            {syncToast}
          </div>
        )}
      </div>
    </div>
  );

  function editingHasJwtSecret(): boolean {
    return editing?.hasJwtSecret ?? false;
  }

  function editingSecretUndecryptable(): boolean {
    return editing?.jwtSecretStatus === "undecryptable";
  }
}

/* ---------------------------------------------------------------------- */
/* Row rendering — desktop table row + mobile card. One source of truth   */
/* for the per-kind action gates:                                         */
/*   builder rows  → Edit for the author only (members and admins alike), */
/*                   no Test (no client-visible endpoint to probe),       */
/*                   Delete for org admins;                               */
/*   custom rows   → Edit + Test for org admins (custom agents are        */
/*                   admin-created);                                      */
/*   managed rows  → no Edit, no Test (curator-owned), Delete labelled    */
/*                   "Remove".                                            */
/* ---------------------------------------------------------------------- */

type RowActionProps = {
  agent: PublicAgent;
  rowTest: TestResult,
  canManage: boolean;
  currentUserId: string | null;
  onEdit: (agent: PublicAgent) => void;
  onEditCustom: (agent: PublicAgent) => void;
  onTest: (id: string, endpoint: string) => void;
  rowTestLoading: boolean;
  onDelete: (id: string, name?: string) => void;
  /** The row's lazily-fetched publish state (#414) — undefined while the
   *  read hasn't landed (nothing renders). */
  publishState?: RowPublishState;
  /** Opens the publish dialog: "publish" (form, from "Publish…" or a
   *  republish) or "unpublish" (confirm pane, from a live listing's
   *  Unpublish control). Author-only — callers render the affordance
   *  under canEditBuilderRow, the same gate the dialog's fetches are
   *  behind. */
  onOpenPublish: (agent: PublicAgent, initialView: "publish" | "unpublish") => void;
  onRetryPublish: (agentId: string) => void;
  /** Opens the sync dialog (#435) on the row — the "Update available"
   *  affordance's click target. Author-gated by the same predicate the
   *  sync route enforces (canEditBuilderRow). */
  onSync: (agent: PublicAgent) => void;
  onChangeKnowledge: (agent: PublicAgent) => void;
};

function canEditBuilderRow(
  agent: PublicAgent,
  currentUserId: string | null,
): boolean {
  return agent.origin === "builder" && agent.authorUserId === currentUserId;
}

function AgentRow({
  agent,
  rowTest,
  canManage,
  currentUserId,
  onEdit,
  onEditCustom,
  onTest,
  rowTestLoading,
  onDelete,
  publishState,
  onOpenPublish,
  onRetryPublish,
  onSync,
  onChangeKnowledge,
}: RowActionProps) {
  const managed = Boolean(agent.sourceTemplateId);
  const isBuilder = agent.origin === "builder";
  const removed = Boolean(agent.templateRemovedAt);
  const paused = !removed && Boolean(agent.templateUnpublished);
  const canEdit = !managed && (isBuilder ? canEditBuilderRow(agent, currentUserId) : canManage);
  return (
    <tr className="bg-white dark:bg-zinc-950">
      <td className="px-4 py-3 font-medium text-zinc-900 dark:text-zinc-50">
        {agent.name}
        {managed && <CatalogChip removed={removed} paused={paused} />}
        {/* The sync affordance (#435) — installer's own rows only (the
            sync route 403s anyone else; the flag is server-suppressed
            for paused/removed rows already, so the badge alone gates the
            problem states out). */}
        {agent.builderUpdateAvailable && canEditBuilderRow(agent, currentUserId) && (
          <UpdateAvailableControl agent={agent} onSync={onSync} />
        )}
      </td>
      <td className="px-4 py-3 font-mono text-xs text-zinc-600 dark:text-zinc-400">
        {/* Managed agents carry no endpoint in the API — the curator's
            URL never leaves the server. Builder agents run on the
            platform — the endpoint concept doesn't apply to them. */}
        {managed ? (
          <span className="font-sans text-zinc-400">Managed by catalog</span>
        ) : isBuilder ? (
          <span className="font-sans text-zinc-400">Built with the agent builder</span>
        ) : (
          agent.endpoint
        )}
      </td>
      <td className="px-4 py-3 text-right">
        {agent.knowledgeLocked && <span className="mr-2 text-xs text-zinc-500 dark:text-zinc-400">Knowledge locked</span>}
        {canChangeInstalledKnowledge(agent, currentUserId) && (
          <button onClick={() => onChangeKnowledge(agent)} className="mr-2 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400">
            Change knowledge base
          </button>
        )}
        {canConfigureInstalledMcp(agent, currentUserId) && (
          <Link href={installedMcpHref(agent.id)} className="mr-2 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400">
            Set up MCP servers
          </Link>
        )}
        {canEdit && (
          <button
            onClick={() => (isBuilder ? onEdit(agent) : onEditCustom(agent))}
            className="mr-2 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            Edit
          </button>
        )}
        {canEdit && isBuilder && (
          <PublishControl
            agent={agent}
            state={publishState}
            onOpen={onOpenPublish}
            onRetry={() => onRetryPublish(agent.id)}
          />
        )}
        {!managed && !isBuilder && (
          <button
            onClick={() => onTest(agent.id, agent.endpoint ?? "")}
            disabled={rowTestLoading}
            className="mr-2 text-xs font-medium text-zinc-600 hover:underline disabled:opacity-50 dark:text-zinc-400"
            title={TEST_HELP}
          >
            {rowTestLoading ? "Testing..." : "Test"}
          </button>
        )}
        {canManage && (
          <button
            onClick={() => onDelete(agent.id, agent.name)}
            className="text-xs font-medium text-red-600 hover:underline dark:text-red-400"
          >
            {managed ? "Remove" : "Delete"}
          </button>
        )}
        {!managed && !isBuilder && <TestBadge result={rowTest} inline />}
      </td>
    </tr>
  );
}

/**
 * The row's publish affordance (#414) — the author's two controls on one
 * surface, per the listing state: a never/un-published agent gets
 * "Publish…" (opening the dialog at the form, prefilled), a live listing
 * gets the "Published" chip + "Unpublish" (opening the dialog at the
 * confirm pane). Renders nothing until the lazy state read lands; a
 * failed read renders a muted retry line rather than silently hiding the
 * affordance (the KB page's counts posture).
 */
function PublishControl({
  agent,
  state,
  onOpen,
  onRetry,
}: {
  agent: PublicAgent;
  state: RowPublishState | undefined;
  onOpen: (agent: PublicAgent, initialView: "publish" | "unpublish") => void;
  onRetry: () => void;
}) {
  if (!state || state.kind === "loading") return null;
  if (state.kind === "error") {
    return (
      <button
        type="button"
        onClick={onRetry}
        title="Couldn't load the publish state — click to retry."
        className="mr-2 text-xs text-zinc-400 hover:underline"
      >
        Publish unavailable
      </button>
    );
  }
  if (state.listing?.isActive) {
    return (
      <>
        <span
          className="mr-2 inline-block rounded-full bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300"
          title={`Live in the catalog at /catalog#${state.listing.slug}`}
        >
          Published
        </span>
        <button
          type="button"
          onClick={() => onOpen(agent, "unpublish")}
          className="mr-2 text-xs font-medium text-zinc-600 hover:underline dark:text-zinc-400"
        >
          Unpublish
        </button>
      </>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpen(agent, "publish")}
      className="mr-2 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
    >
      Publish…
    </button>
  );
}

/**
 * The row's sync affordance (#435) — a subtle green badge-button on a
 * builder INSTALL whose server stamp (`builderUpdateAvailable`, #434)
 * says the author's agent is newer than the copy's last sync. An
 * OPPORTUNITY state, not a problem state: green (the connected chip's
 * color) rather than the sidebar chip precedence's zinc/amber — and
 * deliberately NOT a sidebar chip. Rendered only for the viewer who
 * owns the copy (the sync route's own gate); the flag is
 * server-suppressed for paused/removed rows and a missing source.
 * Hidden once up to date: the sync bumps the stamp and the refetched
 * list loses the flag.
 */
function UpdateAvailableControl({
  agent,
  onSync,
}: {
  agent: PublicAgent;
  onSync: (agent: PublicAgent) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSync(agent)}
      title="The author updated this agent — sync your copy."
      className="ml-2 rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700 transition-colors hover:bg-green-200 dark:bg-green-950 dark:text-green-300 dark:hover:bg-green-900"
    >
      Update available
    </button>
  );
}

function AgentCard({
  agent,
  rowTest,
  canManage,
  currentUserId,
  onEdit,
  onEditCustom,
  onTest,
  rowTestLoading,
  onDelete,
  publishState,
  onOpenPublish,
  onRetryPublish,
  onSync,
  onChangeKnowledge,
}: RowActionProps) {
  const managed = Boolean(agent.sourceTemplateId);
  const isBuilder = agent.origin === "builder";
  const removed = Boolean(agent.templateRemovedAt);
  const paused = !removed && Boolean(agent.templateUnpublished);
  const canEdit = !managed && (isBuilder ? canEditBuilderRow(agent, currentUserId) : canManage);
  return (
    <li className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium text-zinc-900 dark:text-zinc-50">
            {agent.name}
            {managed && <CatalogChip removed={removed} paused={paused} />}
            {/* Same sync affordance as the desktop row (#435). */}
            {agent.builderUpdateAvailable && canEditBuilderRow(agent, currentUserId) && (
              <UpdateAvailableControl agent={agent} onSync={onSync} />
            )}
          </p>
        </div>
      </div>
      {!managed && !isBuilder && (
        <p className="mt-2 truncate font-mono text-xs text-zinc-600 dark:text-zinc-400">
          {agent.endpoint}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {agent.knowledgeLocked && <span className="text-xs text-zinc-500 dark:text-zinc-400">Knowledge locked</span>}
        {canChangeInstalledKnowledge(agent, currentUserId) && (
          <button onClick={() => onChangeKnowledge(agent)} className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400">
            Change knowledge base
          </button>
        )}
        {canConfigureInstalledMcp(agent, currentUserId) && (
          <Link href={installedMcpHref(agent.id)} className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400">
            Set up MCP servers
          </Link>
        )}
        {canEdit && (
          <button
            onClick={() => (isBuilder ? onEdit(agent) : onEditCustom(agent))}
            className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            Edit
          </button>
        )}
        {canEdit && isBuilder && (
          <PublishControl
            agent={agent}
            state={publishState}
            onOpen={onOpenPublish}
            onRetry={() => onRetryPublish(agent.id)}
          />
        )}
        {!managed && !isBuilder && (
          <button
            onClick={() => onTest(agent.id, agent.endpoint ?? "")}
            disabled={rowTestLoading}
            className="text-xs font-medium text-zinc-600 hover:underline disabled:opacity-50 dark:text-zinc-400"
            title={TEST_HELP}
          >
            {rowTestLoading ? "Testing..." : "Test"}
          </button>
        )}
        {canManage && (
          <button
            onClick={() => onDelete(agent.id, agent.name)}
            className="text-xs font-medium text-red-600 hover:underline dark:text-red-400"
          >
            {managed ? "Remove" : "Delete"}
          </button>
        )}
        {!managed && !isBuilder && <TestBadge result={rowTest} inline />}
      </div>
    </li>
  );
}

function CatalogChip({
  removed,
  paused,
}: {
  removed: boolean;
  paused: boolean;
}) {
  // Mirrors the sidebar's chip treatment: zinc = tombstoned (removed
  // from the catalog, past chats stay viewable — inactive, not an
  // error), amber = paused (reversible kill switch),
  // blue = live catalog install.
  const state = removed
    ? {
        label: "Removed",
        cls: "bg-zinc-200 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
      }
    : paused
      ? {
          label: "Paused",
          cls: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300",
        }
      : {
          label: "Catalog",
          cls: "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300",
        };
  return (
    <span
      className={`ml-2 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${state.cls}`}
    >
      {state.label}
    </span>
  );
}

function Field({
  label,
  hint,
  required,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {label}
        {required && <span className="ml-0.5 text-red-500">*</span>}
      </span>
      {children}
      {hint && (
        <span className="mt-1 block text-[11px] text-zinc-400">{hint}</span>
      )}
    </label>
  );
}

function inputClass(disabled = false): string {
  return [
    "w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors",
    "focus:border-blue-500 focus:ring-1 focus:ring-blue-500",
    "dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50",
    disabled ? "opacity-60" : "",
  ].join(" ");
}

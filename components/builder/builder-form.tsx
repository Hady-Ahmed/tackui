"use client";

/**
 * The agent builder form — create + edit for builder-origin agents
 * (Phase 1 "create your own agents"). Embedded by the /agents management
 * page (the builder's only surface); the page owns the chrome, this
 * component owns the definition.
 *
 * Member-accessible: any signed-in org member can build an agent — the
 * runtime config (endpoint + JWT) resolves from platform env at run time,
 * so the form only carries the definition (name/description/instructions
 * + model + tools + connectors). Editing and deleting are author-only
 * ("You can only edit agents you created") — enforced by the backend and
 * mirrored here.
 *
 * Wire contracts (server side lives in lib/agents/builder.ts):
 *  - create  → POST /api/agents/builder  {name, description, instructions,
 *             model:{provider,id}, tools:[{name}], connectors:[names]}
 *  - update  → PATCH /api/agents/builder/[id]  (all fields optional, at
 *             least one required; model/tools/connectors replace wholesale;
 *             the current instructions live in the AgentOS config, not the
 *             local store — the edit GET reads them back for the prefill,
 *             and a blank field preserves them)
 *  - badges  → GET /api/credentials (hasKey per provider + catalog),
 *             GET /api/connectors — all four loads (models, tools,
 *             credentials, connectors) are lifted to the /agents page —
 *             fetched once per page visit, passed down as props (every
 *             panel open and tab flip used to re-run all four fetches);
 *             in-page mutations refresh through the refresh callbacks
 *
 * The 402s the run gate produces (missing connector, missing BYOK key,
 * daily quota) surface at run time in the chat; this form front-loads
 * them: the model/tool badges show the key state and the connector
 * section carries the run-gate copy ("an org admin needs to add it before
 * the agent can run").
 */

import { excludedOverrides, overridePermission, type ToolPermission, type ToolSelectionPermission } from "@/lib/tools/permissions";
import { BuilderCapabilityPermissions } from "./capability-permissions";
import { appSlugForTool } from "@/lib/integrations/composio/contract";
import { DataSourcesPicker } from "./data-sources-picker";
import { BuilderAppsPicker } from "./apps-picker";
import { FREE_ROUTER_LABEL, FREE_ROUTER_MODEL, FREE_ROUTER_NOTE, isFreeRouterModel } from "@/lib/agents/free-router";
import { CREDENTIALS_PAGE_LABEL } from "@/lib/credentials/label";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicConnector } from "@/lib/connectors/connector-store";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import {
  DeleteConfirmDialog,
  type DeleteConfirmTarget,
} from "@/components/delete-confirm-dialog";
import { UpgradeDialog } from "@/components/upgrade-dialog";
import { ToolkitRow, BuilderToolRow } from "./tool-picker";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import { useBilling } from "@/lib/billing/use-billing";
import {
  BUILDER_CONNECTORS_MAX,
  buildCreatePayload,
  builderFormApprovals,
  catalogEmptyCopy,
  catalogErrorCopy,
  createBlockedByEmptyModels,
  buildEditPayload,
  extractErrorMessage,
  findModel,
  groupModelsByProvider,
  searchToolkitGroups,
  hasProcessingDocs,
  KNOWLEDGE_ATTACHMENT_MALFORMED_ERROR,
  KNOWLEDGE_CAPABILITY_MALFORMED_ERROR,
  KNOWLEDGE_POLL_MS,
  knowledgeCapabilityState,
  knowledgeHiddenCopy,
  knowledgeKeyBadge,
  modelKeyState,
  pickDefaultModel,
  prettySlug,
  providerMeta,
  staleModelCopy,
  toolKeyState,
  validateBuilderForm,
  withoutSelections,
  type BuilderFormState,
  type BuilderToolOption,
  type CredentialsState,
  type KnowledgeAttachmentState,
  type KnowledgeBaseSummary,
  type KnowledgeCapability,
  type KnowledgeDocRow,
  type KnowledgeKeyBadge,
  type PlatformModel,
  type ToolkitGroup,
} from "./builder-config";

const starterPreset = {
  name: "General Assistant",
  description: "Helps you plan tasks, draft text, and answer questions.",
  instructions: "Give clear, practical answers. Ask a focused question when the goal is unclear. Keep responses concise and say when you’re unsure.",
};

export function BuilderForm({
  mode,
  startWithPreset = false,
  agentId,
  models,
  modelsError,
  tools,
  toolsError,
  retryCatalogs,
  credentials,
  refreshCredentials,
  connectors,
  connectorsError,
  retryConnectors,
  onSaved,
  onPublish,
  onOpenChat,
  onDeleted,
  publishListing,
  onCancel,
}: {
  mode: "create" | "edit";
  startWithPreset?: boolean;
  agentId?: string;
  /**
   * The platform model/tool catalogs and the user-scoped badge/palette
   * data (credentials, connectors) — all lifted to the /agents page and
   * fetched once per page visit; null while the page-level fetch is in
   * flight. The page is the single source of truth for this form AND the
   * ConnectorsAdmin section, so a connector added there shows up in the
   * palette without a re-fetch. The connect flow and connector mutations
   * refresh through the callbacks below.
   */
  models: PlatformModel[] | null;
  modelsError: string | null;
  tools: BuilderToolOption[] | null;
  toolsError: string | null;
  /** Re-fetch the two lifted catalogs — the catalog banner's Retry. */
  retryCatalogs: () => Promise<void>;
  /**
   * hasKey per provider + the credentials catalog — the key badges'
   * source and the key-aware model default's connectivity signal.
   */
  credentials: CredentialsState | null;
  /** Re-fetch credentials — the KeyForm save's success path, so a newly
   *  connected key updates the page state (re-rendering the badges and
   *  re-running the model-default effect). */
  refreshCredentials: () => Promise<void>;
  connectors: PublicConnector[] | null;
  connectorsError: string | null;
  /** Re-fetch connectors — the palette error banner's Retry. */
  retryConnectors: () => Promise<void>;
  /** Lets the parent open a created agent or refresh the edited row. */
  onSaved: (agent: PublicAgent) => void;
  onPublish?: () => void;
  onOpenChat: () => void;
  /** A successful delete (edit mode only). The parent refreshes the table. */
  onDeleted?: () => void;
  /**
   * The edited agent's catalog listing from the parent's #414 publish-
   * state read (undefined while the read is in flight/failed or the
   * parent holds no state; null when the agent has none). Powers the
   * delete-confirm's live-listing warning (#432): deleting an agent
   * whose listing is live also unpublishes it, pausing every
   * installer's runs — the confirm says so only when it KNOWS the
   * listing is live, never on a guess. The form never fetches this
   * itself; the page is the single source.
   */
  publishListing?: PublicBuilderListing | null;
  /** Close the form and return to the agents list. */
  onCancel: () => void;
}) {
  const { data: session, isPending } = authClient.useSession();
  const { config } = useAuthConfig();
  const { canManage } = useCanManageAgents();
  const { billing } = useBilling();
  // Platform admin (or solo synthetic admin) — gates the "Models" link
  // next to the picker. Deliberately NOT canManage: that gate spans
  // org owners/admins, but the catalog is global and only platform admins
  // may edit it.
  const isPlatformAdmin = config?.authDisabled || session?.user?.role === "admin";

  // Palette search — filters the rendered rows only. Selections live in
  // form.tools, so hiding a row never drops it from the agent's payload.
  const [toolQuery, setToolQuery] = useState("");
  // Which toolkit groups are drilled in — default collapsed; the row's
  // checkbox covers the common "take the whole toolkit" case.
  const [expandedToolkits, setExpandedToolkits] = useState<
    Record<string, boolean>
  >({});
  // The catalog-failure Retry button's in-flight flag — without it the
  // click gives no feedback and a double-click fires duplicate fetches.
  const [retryingCatalog, setRetryingCatalog] = useState(false);
  const [agent, setAgent] = useState<PublicAgent | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [usingStarter, setUsingStarter] = useState(mode === "create" && startWithPreset);
  const [form, setForm] = useState<BuilderFormState>(() => ({
    name: "",
    description: "",
    instructions: "",
    model: null,
    tools: [],
    connectors: [],
    ...(mode === "create" && startWithPreset ? starterPreset : {}),
  }));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [planCap, setPlanCap] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  // The edit-panel delete's confirm dialog (#501) — the styled ask
  // shared with the /agents row action (#484). The target is captured
  // at ask time (name + blast-radius branch, see requestDelete);
  // `deleting` locks the dialog's buttons and dismissals while the
  // DELETE round-trip is in flight.
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [keyProvider, setKeyProvider] = useState<string | null>(null);
  /** Bumped on every Connect click (#629) — KeyForm's scroll/focus effect
   *  keys on it, so re-clicking a shortcut while the form is already open
   *  re-reveals it too (a provider change alone would miss the same-row
   *  re-click). Deliberately NOT part of KeyForm's React key: the nonce
   *  must never remount the form and drop a half-typed key. */
  const [keyFormOpenNonce, setKeyFormOpenNonce] = useState(0);
  const [keySaving, setKeySaving] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  /* -------------------------------------------------------------------- */
  /* Knowledge section state (#236 — picker + live view)                   */
  /* -------------------------------------------------------------------- */
  // The capability + attachment state are form-owned (per-open — they
  // address THIS agent), unlike the four lifted page loads.
  const [knowledgeCapability, setKnowledgeCapability] =
    useState<KnowledgeCapability | null>(null);
  const [knowledgeCapabilityError, setKnowledgeCapabilityError] =
    useState<string | null>(null);
  const [kbList, setKbList] = useState<KnowledgeBaseSummary[] | null>(null);
  const [kbListError, setKbListError] = useState<string | null>(null);
  const [attachmentState, setAttachmentState] = useState<KnowledgeAttachmentState>({ kind: "loading" });
  // Null means use the saved attachment. An empty string stages a detach.
  const [knowledgeDraftId, setKnowledgeDraftId] = useState<string | null>(null);
  const [retryingAttachment, setRetryingAttachment] = useState(false);
  const [retryingCapability, setRetryingCapability] = useState(false);
  const [attachmentConflict, setAttachmentConflict] = useState(false);
  const [reviewedAttachmentChange, setReviewedAttachmentChange] = useState(false);

  // Opens the connect form and clears any stale inline error — the error
  // belongs to the (provider-keyed) form, not the page. The nonce bump
  // re-runs the form's own scroll/focus effect (#629): the card renders
  // below the builder's actions, so on a long form it can open entirely
  // below the fold, and a second click on the same provider must reveal
  // it again.
  const openKeyForm = (provider: string) => {
    setKeyProvider(provider);
    setKeyError(null);
    setKeyFormOpenNonce((n) => n + 1);
  };

  const currentUserId = session?.user.id ?? config?.user?.id ?? null;

  /* -------------------------------------------------------------------- */
  /* Data loading                                                          */
  /* -------------------------------------------------------------------- */

  const loadAgent = useCallback(async () => {
    if (!agentId) return;
    try {
      const res = await fetch(`/api/agents/${agentId}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAgentError(extractErrorMessage(data, "Agent not found"));
        return;
      }
      if (!data || typeof data.id !== "string") {
        setAgentError("Couldn’t read the agent settings. Reopen the editor to try again.");
        return;
      }
      setAgent(data);
      // Prefill the edit form from the agent's requirements snapshot. The
      // instructions are read back from the AgentOS component config by
      // the GET route (they're never stored locally) — the owner's
      // tweakable system prompt, prefilled like name/description. When
      // the platform is unreachable the field is omitted and starts
      // blank, which the PATCH contract preserves as "keep current" —
      // and the catalog-error banner below disables the submit anyway,
      // so the blank case can't silently save.
      const a = data as PublicAgent | undefined;
      const req = a?.requirements;
      setForm({
        name: a?.name ?? "",
        description: a?.description ?? "",
        instructions: a?.instructions ?? "",
        model: req ? { provider: req.model.provider, id: req.model.id } : null,
        tools: req?.tools.map((t) => t.name) ?? [],
        // The form's connector state holds org-facing NAMES; the snapshot
        // carries {id, name} pairs.
        connectors: req?.connectors.map((c) => c.name) ?? [],
        approvals: builderFormApprovals(req),
        dataSourceIds: a?.dataSourceIds,
      });
    } catch {
      // Without this, edit mode strands on "Loading…" forever.
      setAgentError("Couldn't reach the server — try again shortly.");
    }
  }, [agentId]);

  // Prefer a model whose provider is connected once its credentials arrive.
  // With the starter preset, a catalog with only one model can also fill the
  // selection. Preserve any choice the user has already made.
  useEffect(() => {
    if (mode !== "create" || !models) return;
    // Wrapper indirection satisfies react-hooks/set-state-in-effect (same
    // pattern as the loaders below).
    const apply = async () => {
      const connected = credentials && pickDefaultModel(models, credentials.hasKey);
      const def = connected || (usingStarter && models.length === 1 ? models[0] : null);
      if (def)
        setForm((prev) =>
          prev.model ? prev : { ...prev, model: { provider: def.provider, id: def.id } },
        );
    };
    void apply();
  }, [mode, models, credentials, usingStarter]);

  useEffect(() => {
    if (isPending) return;
    // Wrapper indirection satisfies react-hooks/set-state-in-effect (the
    // loader sets state after its fetch resolves — same pattern as
    // users-admin). All four data loads are the PARENT's problem now
    // (lifted — fetched once per page visit); only the per-agent edit
    // prefill stays form-owned — it is legitimately per-open.
    const load = async () => {
      if (mode === "edit") await loadAgent();
    };
    load();
  }, [isPending, mode, loadAgent]);

  /* -------------------------------------------------------------------- */
  /* Knowledge — capability, attachment, KB-list + corpus loads             */
  /*                                                                        */
  /* Read the deployment capability and the saved attachment.              */
  /* -------------------------------------------------------------------- */

  const loadKnowledgeCapability = useCallback(async () => {
    try {
      const url = mode === "edit" && agentId
        ? `/api/agents/${agentId}/knowledge/config`
        : "/api/knowledge/config";
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setKnowledgeCapabilityError(
          extractErrorMessage(data, `Failed to load the knowledge settings (${res.status})`),
        );
        return;
      }
      // A 2xx body of literal `null` parses successfully (the catch above
      // never fires) — storing it would write the state's own in-flight
      // sentinel and read "loading" forever, the one corrupted flavor the
      // classifier's `null` arm cannot see (#310). Refuse any non-object
      // 2xx body the same way a malformed shape is refused; `null` in
      // state keeps meaning "in flight".
      if (data === null || typeof data !== "object") {
        setKnowledgeCapabilityError(KNOWLEDGE_CAPABILITY_MALFORMED_ERROR);
        return;
      }
      setKnowledgeCapability(data as KnowledgeCapability);
      setKnowledgeCapabilityError(null);
    } catch {
      setKnowledgeCapabilityError("Couldn't reach the server — try again shortly.");
    }
  }, [mode, agentId]);

  // Read the saved attachment without overwriting an in-progress selection.
  const loadAttachedKb = useCallback(async () => {
    if (!agentId) return false;
    try {
      const res = await fetch(`/api/agents/${agentId}/knowledge/attachment`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAttachmentState({
          kind: "error",
          error: extractErrorMessage(
            data,
            `Failed to load the agent's knowledge base (${res.status})`,
          ),
        });
        return false;
      }
      // Fail-closed on a corrupted answer, same discipline as the
      // capability loaders: a 2xx body that isn't the `{kb, canCurate}`
      // shape is an error posture, never a "none" read — and the missing
      // curation bit is part of that (a guessed posture could render
      // controls that always 403, or hide controls a curator should
      // have).
      if (data === null || typeof data !== "object" || !("kb" in data)) {
        setAttachmentState({ kind: "error", error: KNOWLEDGE_ATTACHMENT_MALFORMED_ERROR });
        return false;
      }
      const canCurate = (data as { canCurate?: unknown }).canCurate;
      if (typeof canCurate !== "boolean") {
        setAttachmentState({ kind: "error", error: KNOWLEDGE_ATTACHMENT_MALFORMED_ERROR });
        return false;
      }
      const kbRaw = (data as { kb?: unknown }).kb;
      if (kbRaw === null) {
        setAttachmentState({ kind: "none" });
        return true;
      }
      if (
        typeof kbRaw !== "object" ||
        typeof (kbRaw as KnowledgeBaseSummary).id !== "string" ||
        typeof (kbRaw as KnowledgeBaseSummary).name !== "string"
      ) {
        setAttachmentState({ kind: "error", error: KNOWLEDGE_ATTACHMENT_MALFORMED_ERROR });
        return false;
      }
      const kb = kbRaw as KnowledgeBaseSummary;
      setAttachmentState({ kind: "attached", kb, canCurate });
      return true;
    } catch {
      setAttachmentState({
        kind: "error",
        error: "Couldn't reach the server — try again shortly.",
      });
      return false;
    }
  }, [agentId]);

  /** (Re-)load the org's KB list — the picker's options. */
  const loadKbList = useCallback(async () => {
    try {
      const res = await fetch("/api/kb");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setKbListError(
          extractErrorMessage(data, `Failed to load the knowledge bases (${res.status})`),
        );
        return;
      }
      if (!Array.isArray(data)) {
        setKbListError("Couldn't read the knowledge-base list — try again shortly.");
        return;
      }
      setKbList((data as KnowledgeBaseSummary[]).filter((kb) => !kb.knowledgeLocked));
      setKbListError(null);
    } catch {
      setKbListError("Couldn't reach the server — try again shortly.");
    }
  }, []);

  useEffect(() => {
    async function loadKnowledge() {
      await Promise.all([loadKnowledgeCapability(), mode === "edit" && loadAttachedKb()]);
    }
    void loadKnowledge();
  }, [mode, loadKnowledgeCapability, loadAttachedKb]);

  /* -------------------------------------------------------------------- */
  /* Derived                                                               */
  /* -------------------------------------------------------------------- */

  const isBuilder = mode === "create" || agent?.origin === "builder";
  const isAuthor =
    mode === "create" || (Boolean(agent) && agent?.authorUserId === currentUserId);
  // Non-builder / non-author agents are not addressable here — the backend
  // PATCH also 403s, this is the UI mirror (defense in depth: the /agents
  // table only renders Edit on the author's own builder rows).
  const notAllowed = mode === "edit" && Boolean(agent) && (!isBuilder || !isAuthor);
  // A snapshot-less row: the stored requirements blob failed to parse and
  // was dropped at read (an older-format save). The run gate 402s these
  // with "open it in the agent builder and save it again" — this flag
  // turns that instruction into something the form can actually do: the
  // PATCH must carry a FULL config (model + tools + connectors), because
  // there is no snapshot to diff against and no snapshot to preserve
  // fields from. See handleSubmit + the banner in the form body.
  const staleSnapshot =
    mode === "edit" && agent !== null && agent.requirements === undefined;
  const groups = models ? groupModelsByProvider(models) : [];
  const selectedModel = form.model
    ? findModel(models ?? [], form.model.provider, form.model.id)
    : null;
  // The model options for the selected provider — undefined when the
  // provider itself isn't in the catalog (edit mode, removed provider).
  const modelProvider = form.model?.provider ?? null;
  const providerGroup = modelProvider
    ? groups.find((g) => g.provider === modelProvider)
    : undefined;
  const freeRouterSelected = isFreeRouterModel(form.model);
  const staleCopy = staleModelCopy(form.model, models, modelsError);
  const modelState = modelKeyState(
    form.model
      ? {
          provider: form.model.provider,
          platformTier: selectedModel?.platformTier ?? false,
          requiresKey: selectedModel?.requiresKey ?? true,
          depKey: selectedModel?.depKey ?? null,
        }
      : null,
    credentials,
  );
  const fieldErrors = validateBuilderForm(form, mode);
  // The builder is disabled on this deployment (AGENTOS_BASE_URL unset)
  // or whenever the platform catalogs can't be fetched — models or tools
  // — since the definition would be validated against a stale palette.
  const builderDisabled =
    (modelsError !== null && models === null) || (toolsError !== null && tools === null);
  // An empty model catalog can't produce a valid create (model is
  // required) — the submit stays disabled and the picker explains why.
  const createDisabled = createBlockedByEmptyModels(mode, models, modelsError);
  const modelsEmptyCopy = catalogEmptyCopy("models", models, modelsError);
  const toolsEmptyCopy = catalogEmptyCopy("tools", tools, toolsError);
  // The palette's rendered groups — the loaded catalog under the search
  // query. Empty list ≠ empty catalog: the no-match state is its own copy.
  const visibleGroups = searchToolkitGroups(tools ?? [], toolQuery);

  const knowledgeCap = knowledgeCapabilityState(knowledgeCapability, knowledgeCapabilityError);
  const kbListRequestedRef = useRef(false);
  useEffect(() => {
    if (knowledgeCap.kind !== "available" || kbListRequestedRef.current) return;
    kbListRequestedRef.current = true;
    async function load() {
      await loadKbList();
    }
    void load();
  }, [knowledgeCap.kind, loadKbList]);

  const attachedKb = attachmentState.kind === "attached" ? attachmentState.kb : null;
  const attachedKbId = attachedKb?.id ?? "";
  const attachmentReady = mode === "create" || attachmentState.kind === "none" || attachmentState.kind === "attached";
  const selectedKbId = knowledgeDraftId ?? attachedKbId;
  const selectedKb = kbList?.find((kb) => kb.id === selectedKbId)
    ?? (attachedKb?.id === selectedKbId ? attachedKb : null);
  const canCurateSelected = selectedKb?.id === attachedKbId && attachmentState.kind === "attached"
    ? attachmentState.canCurate
    : Boolean(currentUserId && selectedKb?.createdBy === currentUserId) || canManage === true;
  const knowledgePending = selectedKbId !== attachedKbId;
  const knowledgeBlocked = attachmentConflict || retryingAttachment || (
    knowledgePending && (!attachmentReady || knowledgeCap.kind !== "available" || Boolean(selectedKbId && !selectedKb))
  );
  const documents = useKnowledgeDocumentSummary(
    knowledgeCap.kind === "available" && attachmentReady ? selectedKb?.id ?? null : null,
  );
  const knowledgeBadge = knowledgeCap.kind === "available" && selectedKb
    ? knowledgeKeyBadge(documents.rows, knowledgeCap.provider, credentials, modelState)
    : null;
  // The edit-mode baseline: the agent's stored definition (instructions
  // prefill means the diff is computed against the real current value).
  const original = agent?.requirements
    ? {
        name: agent.name,
        description: agent.description,
        instructions: agent.instructions ?? "",
        model: { provider: agent.requirements.model.provider, id: agent.requirements.model.id },
        tools: agent.requirements.tools.map((t) => t.name),
        // The form's connector state holds org-facing NAMES (the picker's
        // vocabulary); the snapshot carries {id, name} pairs — map to
        // names so the edit diff compares like with like.
        connectors: agent.requirements.connectors.map((c) => c.name),
        approvals: builderFormApprovals(agent.requirements),
        dataSourceIds: agent.dataSourceIds,
      }
    : null;

  const noChanges =
    mode === "edit" &&
    !staleSnapshot &&
    original !== null &&
    !knowledgePending &&
    Object.keys(buildEditPayload(form, original)).length === 0;

  /* -------------------------------------------------------------------- */
  /* Actions                                                               */
  /* -------------------------------------------------------------------- */

  const updateForm = (patch: Partial<BuilderFormState>) => {
    setSavedNotice(false);
    setForm((prev) => ({ ...prev, ...patch }));
  };

  function permissionFor(kind: "tools" | "connectors", name: string): ToolPermission {
    return form.approvals?.[kind].includes(name) ? "ask" : "allow";
  }

  function setPermission(kind: "tools" | "connectors", name: string, permission: ToolPermission) {
    setPermissions(kind, [name], permission);
  }

  function setPermissions(kind: "tools" | "connectors", names: string[], permission: ToolPermission) {
    setSavedNotice(false);
    setForm((prev) => {
      const approvals = prev.approvals ?? { tools: [], connectors: [] };
      const included = new Set(names.filter((name) => prev[kind].includes(name)));
      const selected = approvals[kind].filter((key) => !included.has(key));
      if (permission === "ask") selected.push(...included);
      const group = kind === "tools" ? "appActions" : "mcpTools";
      const overrides = approvals[group];
      return { ...prev, approvals: {
        ...approvals,
        [kind]: selected,
        ...(overrides ? { [group]: Object.fromEntries(
          Object.entries(overrides).map(([source, entries]) => [source, included.has(source) ? excludedOverrides(entries) : entries]),
        ) } : {}),
      } };
    });
  }

  function setActionPermission(kind: "tools" | "connectors", source: string, action: string, permission: ToolSelectionPermission) {
    setSavedNotice(false);
    setForm((prev) => {
      const approvals = prev.approvals ?? { tools: [], connectors: [] };
      const group = kind === "tools" ? "appActions" : "mcpTools";
      const fallback = approvals[kind].includes(source) ? "ask" : "allow";
      const overrides = { ...approvals[group] };
      const actions = overridePermission(overrides[source] ?? {}, action, permission, fallback);
      return { ...prev, approvals: { ...approvals, [group]: { ...overrides, [source]: actions } } };
    });
  }

  const toggleTool = (name: string) => {
    setSavedNotice(false);
    setForm((prev) => {
      if (prev.tools.includes(name)) return withoutSelections(prev, "tools", [name]);
      return { ...prev, tools: [...prev.tools, name] };
    });
  };

  /** Toolkit-level selection: checked = every tool of the toolkit,
   *  unchecked = none (the easy path); the drill-in panel curates
   *  individuals. Computed inside the updater so rapid clicks never
   *  act on a stale form.tools. */
  const toggleToolkit = (tools: BuilderToolOption[]) => {
    setSavedNotice(false);
    const names = tools.map((t) => t.name);
    setForm((prev) => {
      if (names.every((n) => prev.tools.includes(n)))
        return withoutSelections(prev, "tools", names);
      const set = new Set(prev.tools);
      for (const n of names) set.add(n);
      return { ...prev, tools: [...set] };
    });
  };

  /** Drill in/out of a toolkit — expansion only (#628). Exploring a
   *  toolkit's contents must never change the selection; the toolkit
   *  checkbox and the tool rows are the only selection controls. */
  const toggleToolkitExpand = (group: ToolkitGroup) => {
    const slug = group.toolkit;
    setExpandedToolkits((prev) => ({ ...prev, [slug]: !prev[slug] }));
  };

  const toggleConnector = (name: string) => {
    setSavedNotice(false);
    setForm((prev) => {
      if (prev.connectors.includes(name))
        return withoutSelections(prev, "connectors", [name]);
      if (prev.connectors.length >= BUILDER_CONNECTORS_MAX) return prev;
      return { ...prev, connectors: [...prev.connectors, name] };
    });
  };

  const saveKey = async (provider: string, fields: Record<string, string>) => {
    setKeySaving(true);
    setKeyError(null);
    try {
      const res = await fetch("/api/credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, fields }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        // Inline in KeyForm, not the page-level banner: the user's cursor
        // is at the key form (possibly several screens below the banner) —
        // an error only visible up top reads as a silent no-op.
        setKeyError(extractErrorMessage(data, "Failed to save the key"));
        return false;
      }
      await refreshCredentials();
      return true;
    } catch {
      setKeyError("Couldn't reach the server — please try again.");
      return false;
    } finally {
      setKeySaving(false);
    }
  };

  /* -------------------------------------------------------------------- */
  /* Knowledge actions                                                     */
  /* -------------------------------------------------------------------- */

  const retryAttachment = async () => {
    setRetryingAttachment(true);
    try {
      if (await loadAttachedKb() && attachmentConflict) {
        setReviewedAttachmentChange(true);
        setAttachmentConflict(false);
        setError(null);
      }
    } finally {
      setRetryingAttachment(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (notAllowed || saving || knowledgeBlocked || noChanges || builderDisabled || createDisabled) return;
    setSavedNotice(false);
    if (Object.keys(fieldErrors).length) {
      setErrors(fieldErrors);
      return;
    }
    setErrors({});
    setError(null);
    setSaving(true);
    try {
      const body = mode === "create"
        ? { ...buildCreatePayload(form), ...(selectedKb ? { knowledgeBaseId: selectedKb.id } : {}) }
        : {
          ...buildEditPayload(form, original),
          ...(knowledgePending ? {
            knowledgeBase: { id: selectedKbId || null, expectedId: attachedKbId || null },
          } : {}),
        };
      const url = mode === "create" ? "/api/agents/builder" : `/api/agents/builder/${agentId}`;
      const res = await fetch(url, {
        method: mode === "create" ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 402) {
          // Plan-cap paywall — "Your plan allows up to N agents. Upgrade
          // to add more." Admins get the upgrade dialog (checkout is
          // org-admin gated); members get the error + a pointer to
          // their org admin.
          setError(typeof data.error === "string" ? data.error : "Request failed");
          if (data.code === "PLAN_AGENT_LIMIT") {
            setPlanCap(Boolean(billing));
            if (canManage && billing) setUpgradeOpen(true);
          }
          return;
        }
        if (data.code === "KNOWLEDGE_ATTACHMENT_CHANGED") setAttachmentConflict(true);
        setError(extractErrorMessage(data, `Request failed (${res.status})`));
        return;
      }
      const saved = data as PublicAgent;
      if (mode === "edit") {
        // The PATCH returns the saved row. The prompt lives in the builder
        // service, so keep the submitted value (or the previous prompt).
        const instructions = body.instructions ?? agent?.instructions ?? "";
        setAgent({ ...saved, instructions });
        setForm((previous) => previous === form
          ? { ...form, name: saved.name, description: saved.description, instructions }
          : previous);
        if (knowledgePending) {
          setAttachmentState(selectedKb
            ? { kind: "attached", kb: selectedKb, canCurate: canCurateSelected }
            : { kind: "none" });
          setKnowledgeDraftId(null);
          setReviewedAttachmentChange(false);
        }
        setSavedNotice(true);
      }
      onSaved(saved);
    } catch {
      // Own-proxy failure — without this the Save button silently does
      // nothing on a network error.
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSaving(false);
    }
  };

  /** The edit-panel "Delete agent" click (#501): opens the same styled
   *  confirm dialog as the /agents row action (#484) instead of the old
   *  native `confirm()`. The blast-radius branch is resolved HERE, at
   *  ask time, and captured into the dialog's target — from the
   *  parent's #414 publish-state read (publishListing), so a re-render
   *  can't flip the copy the user is reading; unknown states never
   *  claim a listing (#432). */
  const requestDelete = () => {
    if (!agentId) return;
    setDeleteConfirm({
      name: agent?.name ?? agentId,
      liveCatalogListing: publishListing?.isActive === true,
    });
  };

  /** The dialog's confirmed Delete — the SAME delete mechanics the
   *  native confirm used to gate (#501 changes the ask, not the
   *  delete): the route, the error strings and the onDeleted callback
   *  are untouched. The dialog closes on any outcome — an error
   *  surfaces on the form's error banner (the surface this flow always
   *  used), now visible behind the dismissed dialog. Same posture as
   *  the /agents row delete's confirmDelete (#484). */
  const confirmDelete = async () => {
    if (!agentId || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/agents/builder/${agentId}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(extractErrorMessage(data, "Delete failed"));
        setDeleteConfirm(null);
        return;
      }
      setDeleteConfirm(null);
      onDeleted?.();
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

  /* -------------------------------------------------------------------- */
  /* Render                                                                */
  /* -------------------------------------------------------------------- */

  if (
    isPending ||
    !config ||
    (!session && !config.authDisabled) ||
    (mode === "edit" && !agent && !agentError)
  ) {
    return (
      <div className="flex items-center justify-center py-10">
        <p className="text-sm text-zinc-400">Loading…</p>
      </div>
    );
  }

  if (notAllowed) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-6 text-center dark:border-zinc-800 dark:bg-zinc-950">
        <p className="text-sm font-medium text-zinc-900 dark:text-zinc-50">
          You can only edit agents you created.
        </p>
        <button
          type="button"
          onClick={onCancel}
          className="mt-3 inline-block text-sm text-blue-600 hover:underline dark:text-blue-400"
        >
          Back to the agents list
        </button>
      </div>
    );
  }

  if (agentError) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-6 text-center dark:border-zinc-800 dark:bg-zinc-950">
        <p className="text-sm text-zinc-500 dark:text-zinc-400">{agentError}</p>
        {/* A transient 429 or blip is one click from recoverable — without
            a Retry the only way back is a full round-trip through the list
            page. Same affordance as the catalog banner's Retry. */}
        <div className="mt-3 flex items-center justify-center gap-4">
          <button
            type="button"
            onClick={() => {
              setAgentError(null);
              void loadAgent();
            }}
            className="text-sm text-blue-600 hover:underline dark:text-blue-400"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="text-sm text-blue-600 hover:underline dark:text-blue-400"
          >
            Back to the agents list
          </button>
        </div>
      </div>
    );
  }

  const formError = error && (
    <div
      role="alert"
      className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
    >
      <p>{error}</p>
      {attachmentConflict && (
        <button
          type="button"
          onClick={() => void retryAttachment()}
          disabled={retryingAttachment}
          className="mt-1 font-medium underline underline-offset-2 disabled:opacity-50"
        >
          {retryingAttachment ? "Checking…" : "Check current attachment"}
        </button>
      )}
      {planCap && !canManage && (
        <p className="mt-1 text-xs">
          An org admin needs to upgrade to add more agents.
        </p>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      {builderDisabled && (
        <div className="rounded-lg border border-zinc-200 bg-white px-4 py-3 text-sm text-zinc-500 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400">
          <div className="flex items-center justify-between gap-3">
            <span>{catalogErrorCopy(modelsError, toolsError)}</span>
            {/* Same recovery affordance as the admin page's Retry —
                without it the only path out is a full browser reload. */}
            <button
              type="button"
              onClick={() => {
                // Errors stay up until the retry resolves — the page's
                // loaders re-set them on failure; success lifts the
                // banner by setting the catalogs. Clearing them here
                // would flash the form enabled with empty dropdowns.
                setRetryingCatalog(true);
                void retryCatalogs().finally(() => setRetryingCatalog(false));
              }}
              disabled={retryingCatalog}
              className="shrink-0 rounded-md border border-zinc-300 px-3 py-1 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-900"
            >
              {retryingCatalog ? "Retrying…" : "Retry"}
            </button>
          </div>
        </div>
      )}

      {staleSnapshot && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          This agent was saved by an older version of the agent builder and
          can&apos;t run until it&apos;s saved again. Its model, tools and
          connectors have been cleared below — pick them again (the same ones
          are fine), then save.
        </div>
      )}

      {mode === "create" && formError}

      <form
        onSubmit={handleSubmit}
        className="space-y-6 rounded-xl border border-zinc-200 bg-white p-4 sm:p-6 dark:border-zinc-800 dark:bg-zinc-950"
      >
        {mode === "edit" && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onOpenChat}
                disabled={saving || deleting || knowledgeBlocked || !noChanges}
                className="rounded-lg border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                Open in chat
              </button>
              {onPublish && (
                <button
                  type="button"
                  onClick={onPublish}
                  disabled={saving || deleting || !noChanges}
                  title={!noChanges ? "Save changes before publishing" : undefined}
                  className="rounded-lg border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  {publishListing?.isActive ? "Manage listing" : "Publish to catalog"}
                </button>
              )}
              <button
                type="button"
                onClick={onCancel}
                aria-label="Close editor"
                title="Close editor"
                disabled={saving || deleting}
                className="ml-auto inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className="size-4">
                  <path d="m4 4 8 8m0-8-8 8" />
                </svg>
                <span className="hidden sm:inline">Close editor</span>
              </button>
            </div>
            <div className="sticky top-0 z-10 -mx-4 flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-white px-4 py-2 dark:border-zinc-800 dark:bg-zinc-950 sm:-mx-6 sm:px-6">
              <button
                type="submit"
                disabled={saving || deleting || knowledgeBlocked || builderDisabled || noChanges}
                className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save changes"}
              </button>
              <span role="status" className="text-sm text-zinc-600 dark:text-zinc-300">
                {savedNotice && noChanges ? "Changes saved" : !noChanges && !staleSnapshot && !saving ? "Unsaved changes" : ""}
              </span>
              {formError}
            </div>
          </>
        )}

        {mode === "create" && !builderDisabled && (usingStarter || Boolean(models?.length)) && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
            <div>
              <p className="text-sm font-medium text-zinc-900 dark:text-zinc-50">General Assistant preset</p>
              <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
                {usingStarter ? "Review the details and choose a model for your first chat." : "Start with a name, description, and instructions you can edit."}
              </p>
            </div>
            {!usingStarter && (
              <button
                type="button"
                onClick={() => {
                  setUsingStarter(true);
                  updateForm({
                    name: form.name.trim() ? form.name : starterPreset.name,
                    description: form.description.trim() ? form.description : starterPreset.description,
                    instructions: form.instructions.trim() ? form.instructions : starterPreset.instructions,
                  });
                }}
                className="shrink-0 rounded-md border border-zinc-300 px-2.5 py-1.5 text-xs font-medium text-zinc-800 hover:bg-white dark:border-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-800"
              >
                Use starter preset
              </button>
            )}
          </div>
        )}

        {/* Identity */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Name" required error={errors.name}>
            <input
              value={form.name}
              onChange={(e) => updateForm({ name: e.target.value })}
              maxLength={100}
              required
              className={inputClass()}
              placeholder="Research Assistant"
            />
          </Field>
          <Field
            label="Description"
            required
            error={errors.description}
            hint="Shown in the sidebar under the agent's name"
          >
            <input
              value={form.description}
              onChange={(e) => updateForm({ description: e.target.value })}
              maxLength={300}
              required
              className={inputClass()}
              placeholder="Finds sources and summarizes them"
            />
          </Field>
        </div>

        <Field
          label="Instructions"
          required={mode === "create"}
          error={errors.instructions}
          hint="The system prompt — how the agent behaves."
        >
          <textarea
            value={form.instructions}
            onChange={(e) => updateForm({ instructions: e.target.value })}
            maxLength={8000}
            rows={6}
            required={mode === "create"}
            className={inputClass()}
            placeholder="You are a research assistant. Find sources and summarize them."
          />
        </Field>

        {/* Model picker — provider, then model. The provider decides whose
            API key the run needs, so it's an explicit first choice, and the
            two selects can never disagree: changing the provider resets the
            model to that provider's default (first localeCompare-sorted
            entry — tier ordering is dormant).
            The model select holds raw ids — no combined provider:id value,
            so a model id containing a colon (e.g. OpenRouter's ":free"
            suffix) round-trips exactly. */}
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Provider" required>
              <select
                value={form.model?.provider ?? ""}
                onChange={(e) => {
                  const provider = e.target.value;
                  const group = groups.find((g) => g.provider === provider);
                  // Re-selecting the stale placeholder must keep the
                  // model — it's the row that keeps the collapsed state
                  // informative; clearing it would blank the form.
                  if (form.model && provider === form.model.provider) return;
                  updateForm({
                    model: group
                      ? { provider, id: group.models[0].id }
                      : null,
                  });
                }}
                className={inputClass()}
              >
                {/* A removed provider (edit mode) can't render as an
                    offered option — show it as an explicit placeholder
                    row so the collapsed state stays informative. The
                    option value IS the stale provider, so the controlled
                    select matches it (a value="" placeholder never
                    matches and renders blank). An EMPTY catalog gets the
                    same treatment with honest copy — it's the first-run
                    state, not a removal, so "no longer offered" would be
                    a claim we can't back; but a value="" placeholder
                    here would render the select BLANK (the saved
                    provider matches no option), which is worse than a
                    neutral label. While the catalog is still LOADING the
                    saved provider renders as its plain value — no claim,
                    just no blank flash. */}
                {form.model && models === null ? (
                  <option value={form.model.provider}>{form.model.provider}</option>
                ) : form.model &&
                  models !== null &&
                  models.length > 0 &&
                  !providerGroup ? (
                  <option value={form.model.provider}>
                    {prettySlug(form.model.provider)} (no longer offered)
                  </option>
                ) : form.model && models !== null && models.length === 0 ? (
                  <option value={form.model.provider}>
                    {prettySlug(form.model.provider)} (no models are enabled yet)
                  </option>
                ) : (
                  <option value="">Select a provider…</option>
                )}
                {groups.map((g) => (
                  <option key={g.provider} value={g.provider}>
                    {/* The value stays the raw slug (the PATCH contract);
                        the LABEL is prettified — members see "Openai
                        Responses", not the internal door slug. Same
                        convention as the key badges. */}
                    {g.provider === FREE_ROUTER_MODEL.provider ? "OpenRouter (free)" : prettySlug(g.provider)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Model" required error={errors.model}>
              <select
                value={
                  form.model && selectedModel
                    ? form.model.id
                    : form.model && models === null
                      ? form.model.id // loading — show the saved value, never blank
                      : ""
                }
                onChange={(e) => {
                  // The placeholder rows carry an empty value — selecting
                  // them again must not write an empty model id.
                  if (e.target.value && form.model)
                    updateForm({ model: { provider: form.model.provider, id: e.target.value } });
                }}
                disabled={!providerGroup}
                className={inputClass(!providerGroup)}
              >
                {/* Stale saved model: not in the catalog anymore, so it
                    renders as an explicit placeholder row and the notice
                    below explains the gap. Guarded on models !== null —
                    while loading, the catalog can't have judged the model
                    stale yet (the saved value renders plainly so the
                    select never blanks) — and on a NON-empty catalog: an
                    empty one is the first-run state, not a removal. */}
                {form.model && models === null && (
                  <option value={form.model.id}>{form.model.id}</option>
                )}
                {form.model && models !== null && models.length > 0 && !selectedModel && (
                  <option value="">{form.model.id} (no longer offered)</option>
                )}
                {!form.model && <option value="">Pick a provider first…</option>}
                {form.model && models !== null && models.length === 0 && (
                  <option value="">No models are enabled yet</option>
                )}
                {providerGroup?.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {isFreeRouterModel(m) ? FREE_ROUTER_LABEL : m.id}
                  </option>
                ))}
              </select>
              {modelsEmptyCopy && (
                <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                  {modelsEmptyCopy}
                </p>
              )}
              {staleCopy && (
                <p className="mt-1.5 text-xs text-amber-600 dark:text-amber-400">{staleCopy}</p>
              )}
            </Field>
          </div>
          <div>
            {freeRouterSelected && (
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                {FREE_ROUTER_NOTE}{" "}
                <a className="underline" href="/app/credentials" target="_blank" rel="noreferrer">Add API key</a>
              </p>
            )}
            <ModelKeySetup
              state={modelState}
              onConnect={() => {
                // modelKeyState already resolved the credential provider
                // from the model's declared dep key — the VENDOR ("azure"),
                // not the model's door slug ("azure-claude"). The
                // credentials catalog collapses a vendor's doors into one
                // entry, so opening the key form at the door slug misses
                // the providerMeta lookup → KeyForm renders null (the
                // button that opens nothing).
                if (modelState?.status === "missing" && modelState.provider) {
                  openKeyForm(modelState.provider);
                }
              }}
            />
          </div>
          {/* Platform admins manage what this picker offers — the
              Models tab on /admin. Hidden from org admins/members: the
              catalog is global and they can't edit it. */}
          {isPlatformAdmin && (
            <Link
              href="/admin?tab=models"
              className="text-xs text-blue-600 hover:underline dark:text-blue-400"
            >
              Models
            </Link>
          )}
        </div>

        <BuilderAppsPicker
          selected={form.tools.flatMap((name) => {
            const slug = appSlugForTool(name);
            if (!slug) return [];
            return [{ slug, name: agent?.requirements?.tools.find((tool) => tool.name === name)?.label ?? slug }];
          })}
          toggle={toggleTool}
          permissionFor={(name) => permissionFor("tools", name)}
          setPermission={(name, permission) => setPermission("tools", name, permission)}
          actionOverrides={form.approvals?.appActions}
          setActionPermission={(app, action, permission) => setActionPermission("tools", app, action, permission)}
        />

        <BuilderDisclosure title="Tools" selected={form.tools.filter((name) => !appSlugForTool(name)).length} error={errors.tools}>
          <div className="space-y-2">
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Add individual capabilities such as web search. Some tools require an API key.
            </p>
            {(tools ?? []).length > 0 && (
              <input
                type="search"
                value={toolQuery}
                onChange={(e) => setToolQuery(e.target.value)}
                placeholder="Search tools…"
                aria-label="Search tools"
                className={inputClass()}
              />
            )}
            {visibleGroups.map((group) => {
              // Partial selections (edit-mode snapshots) show the
              // checkbox's mixed state; full = all, none = unchecked.
              const included = group.all.filter((t) =>
                form.tools.includes(t.name),
              );
              // Real toolkits share one credential contract, so the badge
              // derives once per toolkit — from any member. The degenerate
              // "Other tools" group can mix contracts, so it gets no badge
              // on the header; the badge is per-tool inside the drill-in.
              const degenerate = group.toolkit === "";
              const keyState = degenerate
                ? null
                : toolKeyState(group.tools[0], credentials);
              const open = expandedToolkits[group.toolkit] ?? false;
              return (
                <ToolkitRow
                  key={group.toolkit || "other-tools"}
                  group={group}
                  checked={included.length}
                  total={group.all.length}
                  expanded={open}
                  keyState={keyState}
                  onToggle={() => toggleToolkit(group.all)}
                  onExpand={() => toggleToolkitExpand(group)}
                  bulk={{
                    permissions: included.map(({ name }) => permissionFor("tools", name)),
                    onChange: (permission) => setPermissions("tools", group.all.map(({ name }) => name), permission),
                  }}
                  onConnect={() => {
                    // Same guard KeyBadge renders by — only a catalog-known
                    // provider gets a Connect flow (a drifted slug would
                    // open an empty KeyForm).
                    if (keyState?.status === "missing" && keyState.provider) {
                      openKeyForm(keyState.provider);
                    }
                  }}
                  renderTool={(tool) => {
                    // Real toolkits keep their rows badge-free (the
                    // toolkit-level badge carries the shared contract);
                    // the degenerate "Other tools" group mixes contracts,
                    // so each row derives — and owns — its own badge.
                    const toolKey = degenerate
                      ? toolKeyState(tool, credentials)
                      : null;
                    return (
                      <BuilderToolRow
                        key={tool.name}
                        tool={tool}
                        checked={form.tools.includes(tool.name)}
                        onToggle={() => toggleTool(tool.name)}
                        permission={permissionFor("tools", tool.name)}
                        onPermission={(permission) => setPermission("tools", tool.name, permission)}
                        keyState={toolKey}
                        onConnect={() => {
                          // Same guard KeyBadge renders by — only a
                          // catalog-known provider gets a Connect flow.
                          if (
                            toolKey?.status === "missing" &&
                            toolKey.provider
                          ) {
                            openKeyForm(toolKey.provider);
                          }
                        }}
                      />
                    );
                  }}
                />
              );
            })}
            {toolsEmptyCopy && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">{toolsEmptyCopy}</p>
            )}
            {tools !== null && tools.length > 0 && visibleGroups.length === 0 && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                No tools match &ldquo;{toolQuery.trim()}&rdquo;.
              </p>
            )}
          </div>
          {tools && tools.length > 0 && (
            <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
              Each selected tool adds context to a run, which can increase response time and cost.
            </p>
          )}
        </BuilderDisclosure>

        <DataSourcesPicker selected={form.dataSourceIds ?? []} canManage={Boolean(canManage)}
          onChange={(ids) => updateForm({ dataSourceIds: ids })} />

        <BuilderDisclosure
          title="MCP servers"
          selected={form.connectors.length}
          error={errors.connectors}
          unavailable={Boolean(connectorsError)}
        >
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <p className="text-zinc-500 dark:text-zinc-400">Give this agent access to tools from shared workspace servers.</p>
              {canManage && (
                <div className="flex flex-wrap gap-3">
                  <Link href="/app/mcp-servers" target="_blank" rel="noreferrer" className="font-medium text-blue-700 hover:underline dark:text-blue-400">
                    Manage MCP servers
                  </Link>
                  <button type="button" onClick={retryConnectors} className="font-medium text-blue-700 hover:underline dark:text-blue-400">
                    Refresh servers
                  </button>
                </div>
              )}
            </div>
            {connectorsError ? (
              // Error ≠ empty: a failed fetch must not claim "No connectors
              // yet" — the org's connectors may exist, the page just can't
              // see them. Same retry affordance as the catalog banner.
              <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950">
                <span className="text-xs text-red-700 dark:text-red-300">{connectorsError}</span>
                <button
                  type="button"
                  onClick={retryConnectors}
                  className="shrink-0 text-xs font-medium text-red-700 underline underline-offset-2 dark:text-red-300"
                >
                  Retry
                </button>
              </div>
            ) : (connectors ?? []).length === 0 ? (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {canManage
                  ? "No MCP servers in this workspace yet."
                  : "A workspace owner or admin can add MCP servers for you to use."}
              </p>
            ) : (
              (connectors ?? []).map((c) => (
                <div
                  key={c.name}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700"
                >
                  <label className="flex min-w-40 flex-1 cursor-pointer items-start gap-2">
                    <input
                      type="checkbox"
                      checked={form.connectors.includes(c.name)}
                      onChange={() => toggleConnector(c.name)}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded border-zinc-300 text-blue-600 dark:border-zinc-600"
                    />
                    {/* Name and URL get their own lines: on one line at
                        phone widths the two truncating spans both collapsed
                        to a few characters ("conte…" / "https://mcp.conte…")
                        and the row stopped identifying its connector (#619). */}
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="min-w-0 break-all font-medium text-zinc-900 dark:text-zinc-50">
                          {c.name}
                        </span>
                        {c.hasToken ? (
                          <span className="shrink-0 rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                            Workspace token saved
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-zinc-400">
                        {c.url}
                      </span>
                    </span>
                  </label>
                  {form.connectors.includes(c.name) && (
                    <BuilderCapabilityPermissions kind="mcp" source={c.name} name={c.name}
                      permission={permissionFor("connectors", c.name)}
                      overrides={form.approvals?.mcpTools?.[c.name]}
                      onBulkChange={(permission) => setPermission("connectors", c.name, permission)}
                      onChange={(tool, permission) => setActionPermission("connectors", c.name, tool, permission)} />
                  )}
                </div>
              ))
            )}
            {(connectors ?? []).length > 0 && !canManage && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Ask a workspace owner or admin if you need another server.
              </p>
            )}
            {(connectors ?? []).length > 0 && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Up to {BUILDER_CONNECTORS_MAX} MCP servers per agent.
              </p>
            )}
          </div>
        </BuilderDisclosure>

        {knowledgeCap.kind !== "loading" && (
          <fieldset className="min-w-0 space-y-2 border-0 p-0">
            {knowledgeCap.kind === "unreachable" && (
              <KnowledgeError
                message={knowledgeCap.error}
                busy={retryingCapability}
                onRetry={() => {
                  setRetryingCapability(true);
                  void loadKnowledgeCapability().finally(() => setRetryingCapability(false));
                }}
              />
            )}
            {knowledgeCap.kind === "hidden" && (
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                {knowledgeHiddenCopy(knowledgeCap.reason)}
              </p>
            )}
            {knowledgeCap.kind === "available" && (
              <>
                {attachmentReady ? (
                  <KnowledgePickerView
                    kbs={kbList ?? []}
                    kbsError={kbListError}
                    loading={kbList === null && kbListError === null}
                    attachedKb={attachedKb}
                    selectedId={selectedKbId}
                    disabled={saving || attachmentConflict}
                    onSelect={(id) => {
                      setKnowledgeDraftId(id === attachedKbId ? null : id);
                      setSavedNotice(false);
                    }}
                    onRetryList={() => void loadKbList()}
                    documents={documents}
                    canManageDocuments={canCurateSelected}
                    pending={knowledgePending}
                    reviewedChange={reviewedAttachmentChange}
                    badge={knowledgeBadge?.show ? (
                      <KnowledgeKeyBadgeView
                        badge={knowledgeBadge}
                        onConnect={() => {
                          if (knowledgeBadge.provider) openKeyForm(knowledgeBadge.provider);
                        }}
                      />
                    ) : null}
                  />
                ) : attachmentState.kind === "error" ? (
                  <KnowledgeError message={attachmentState.error} busy={retryingAttachment} onRetry={() => void retryAttachment()} />
                ) : (
                  <p className="text-xs text-zinc-600 dark:text-zinc-400">Loading the attached knowledge base…</p>
                )}
              </>
            )}
          </fieldset>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-2">
          {mode === "create" && (
            <button
              type="submit"
              disabled={saving || knowledgeBlocked || builderDisabled || createDisabled}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Create agent"}
            </button>
          )}
          {mode === "create" && (
            <button
              type="button"
              onClick={onCancel}
              disabled={saving}
              className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
          )}
          {mode === "edit" && (
            <button
              type="button"
              onClick={requestDelete}
              disabled={saving}
              className="ml-auto rounded-lg border border-red-200 px-4 py-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950"
            >
              Delete agent
            </button>
          )}
        </div>
      </form>

      {keyProvider && credentials && (
        <KeyForm
          // Remount per provider: the form's field state must not bleed
          // from one provider's contract into the next (different field
          // keys, different required sets).
          key={keyProvider}
          meta={providerMeta(credentials.catalog, keyProvider)}
          openNonce={keyFormOpenNonce}
          saving={keySaving}
          error={keyError}
          onSave={async (fields) => {
            const ok = await saveKey(keyProvider, fields);
            if (ok) setKeyProvider(null);
          }}
          onClose={() => setKeyProvider(null)}
        />
      )}

      {billing && canManage && (
        <UpgradeDialog open={upgradeOpen} onClose={() => setUpgradeOpen(false)} />
      )}

      {/* The edit-panel delete confirm (#501) — the same styled dialog the
          /agents row action uses (#484): single-sourced copy, real
          Cancel/Delete buttons, Escape and backdrop dismiss = cancel, and
          the buttons lock while the DELETE round-trip is in flight. */}
      {deleteConfirm && (
        <DeleteConfirmDialog
          target={deleteConfirm}
          deleting={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={cancelDelete}
        />
      )}

    </div>
  );
}

/* ---------------------------------------------------------------------- */
/* Subcomponents                                                          */
/* ---------------------------------------------------------------------- */

/**
 * The model's key state — "Runs on your {label} key" when the runner has
 * the provider key, nothing for keyless providers (e.g. ollama), and a
 * warning when the model needs a key the runner hasn't connected yet (the
 * run gate 402s on that). (TIER DORMANCY: the old "Runs on the platform
 * key" badge died with the builder BYOK-only rule — wakes at Phase 3.)
 */
const modelKeyPages = new Map([
  ["openai", "https://platform.openai.com/api-keys"],
  ["anthropic", "https://platform.claude.com/keys/api-keys"],
  ["google", "https://aistudio.google.com/apikey"],
  ["openrouter", "https://openrouter.ai/settings/keys"],
  ["deepseek", "https://platform.deepseek.com/api_keys"],
  ["groq", "https://console.groq.com/keys"],
]);

function ModelKeySetup({
  state,
  onConnect,
}: {
  state: ReturnType<typeof modelKeyState>;
  onConnect: () => void;
}) {
  if (!state) return null;
  if (state.status === "none") return null;
  if (state.status === "connected") {
    return (
      <span className="rounded-full bg-green-100 px-2 py-1 text-[11px] font-medium text-green-700 dark:bg-green-950 dark:text-green-300">
        Runs on your {state.providerLabel} key
      </span>
    );
  }
  const keyPage = state.provider ? modelKeyPages.get(state.provider) : undefined;
  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900">
      <p className="font-medium text-zinc-900 dark:text-zinc-50">
        This model needs your {state.providerLabel} API key to chat.
      </p>
      <p className="mt-1 text-zinc-600 dark:text-zinc-400">
        {state.provider
          ? "Create a key in your provider’s developer account, then add it to TackUI. You can save the agent while you set up the key."
          : "Ask your platform admin how to set up a key for this model."}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        {state.provider && (
          <button
            type="button"
            onClick={onConnect}
            className="inline-flex min-h-9 items-center rounded-md bg-blue-600 px-3 py-2 font-medium text-white hover:bg-blue-700"
          >
            Add {state.providerLabel} key
          </button>
        )}
        {keyPage && (
          <a href={keyPage} target="_blank" rel="noreferrer" className="font-medium text-blue-700 hover:underline dark:text-blue-400">
            Get an API key from {state.providerLabel}
          </a>
        )}
      </div>
    </div>
  );
}

/**
 * The inline BYOK key form — the provider's credentials the runner is
 * missing. Renders one input per field of the provider's derived contract
 * (single-key providers have one; multi-credential toolkits like X have
 * several — every field is required, a partial contract can't be saved).
 * (The credentials catalog is the source of truth for labels; the
 * plaintext never leaves this form.)
 *
 * The card renders below the builder's action row, so on a long form it
 * opens entirely below the fold (#629). Every open — the mount and each
 * Connect click (the parent's nonce) — brings it into view and puts the
 * caret in the first field. Focus uses `preventScroll` so the field is
 * ready immediately and the card's centering isn't fought by the
 * browser's own focus scroll.
 */
function KeyForm({
  meta,
  openNonce,
  saving,
  error,
  onSave,
  onClose,
}: {
  meta: {
    kind: string;
    keyName: string;
    label: string;
    fields: { key: string; label: string }[];
  } | null;
  openNonce: number;
  saving: boolean;
  error: string | null;
  onSave: (fields: Record<string, string>) => void;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const panelRef = useRef<HTMLDivElement | null>(null);
  const firstFieldRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    firstFieldRef.current?.focus({ preventScroll: true });
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    panelRef.current?.scrollIntoView?.({
      block: "center",
      behavior: reducedMotion ? "auto" : "smooth",
    });
  }, [openNonce]);
  if (!meta) return null;
  const fields = meta.fields.length > 0 ? meta.fields : [{ key: "api_key", label: "API key" }];
  const complete = fields.every((f) => (values[f.key] ?? "").trim().length > 0);
  // Trim on save for parity with the credentials page — a pasted key with
  // a trailing newline must not save broken here.
  const trimmedValues = () =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]));
  const setField = (key: string, value: string) =>
    setValues((prev) => ({ ...prev, [key]: value }));
  return (
    <div
      ref={panelRef}
      className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-zinc-900 dark:text-zinc-50">
            Add {meta.label} {fields.length > 1 ? "credentials" : "API key"}
          </p>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {meta.kind === "tool"
              ? "Stored for your account — used by the agent's tool calls."
              : "Stored for your account — the agent runs on it."}
            {" "}
            <Link
              href="/app/credentials"
              className="underline"
            >
              Manage {CREDENTIALS_PAGE_LABEL} →
            </Link>
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="text-xs text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
          aria-label="Close"
        >
          ✕
        </button>
      </div>
      <div className="mt-3 space-y-2">
        {fields.map((field, index) => (
          <input
            key={field.key}
            ref={index === 0 ? firstFieldRef : undefined}
            type="password"
            value={values[field.key] ?? ""}
            onChange={(e) => setField(field.key, e.target.value)}
            placeholder={`${meta.label} ${field.label}`}
            aria-label={`${meta.label} ${field.label}`}
            className={inputClass()}
          />
        ))}
        {error && (
          // Inline, right where the user is looking — the page-level
          // banner is several screens away from this form.
          <p className="text-[11px] text-red-600 dark:text-red-400" role="alert">
            {error}
          </p>
        )}
        <button
          type="button"
          disabled={saving || !complete}
          onClick={() => onSave(trimmedValues())}
          className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
        >
          {saving ? "Saving…" : fields.length > 1 ? "Save credentials" : "Save key"}
        </button>
      </div>
    </div>
  );
}

/**
 * The knowledge section header's key badge — the same three states as
 * ModelKeySetup (connected → the green "runs on" chip; missing → the
 * amber demand + connect shortcut), minus the null case (the badge is
 * computed only when the capability is available and only rendered when
 * `show` — the dedupe against the model's badge lives in
 * knowledgeKeyBadge).
 */
function KnowledgeKeyBadgeView({
  badge,
  onConnect,
}: {
  badge: KnowledgeKeyBadge;
  onConnect: () => void;
}) {
  if (badge.connected) {
    return (
      <span className="rounded-full bg-green-100 px-2 py-1 text-[11px] font-medium text-green-700 dark:bg-green-950 dark:text-green-300">
        Runs on your {badge.providerLabel} key
      </span>
    );
  }
  return (
    <span className="text-[11px] text-amber-600 dark:text-amber-400">
      Needs your {badge.providerLabel} key —{" "}
      {badge.provider ? (
        <button
          type="button"
          onClick={onConnect}
          className="cursor-pointer underline underline-offset-2 hover:text-amber-800 dark:hover:text-amber-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500"
        >
          connect one
        </button>
      ) : null}
    </span>
  );
}

function KnowledgePickerView({
  kbs, kbsError, loading, attachedKb, selectedId, disabled, onSelect, onRetryList,
  documents, canManageDocuments, pending, reviewedChange, badge,
}: {
  kbs: KnowledgeBaseSummary[];
  kbsError: string | null;
  loading: boolean;
  attachedKb: KnowledgeBaseSummary | null;
  selectedId: string;
  disabled: boolean;
  onSelect: (id: string) => void;
  onRetryList: () => void;
  documents: ReturnType<typeof useKnowledgeDocumentSummary>;
  canManageDocuments: boolean;
  pending: boolean;
  reviewedChange: boolean;
  badge: ReactNode;
}) {
  const options = attachedKb && !kbs.some((kb) => kb.id === attachedKb.id)
    ? [attachedKb, ...kbs]
    : kbs;
  const hasSelection = options.some((kb) => kb.id === selectedId);
  const unavailable = disabled || loading || Boolean(kbsError);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="kb-picker" className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
          Knowledge base
        </label>
        {badge}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <select
          id="kb-picker"
          value={selectedId}
          disabled={unavailable}
          aria-describedby={pending ? "kb-pending" : undefined}
          onChange={(event) => onSelect(event.target.value)}
          className={`${inputClass(unavailable)} min-w-44 flex-1`}
        >
          <option value="">No knowledge base</option>
          {selectedId && !hasSelection && <option value={selectedId}>Knowledge base unavailable</option>}
          {options.map((kb) => <option key={kb.id} value={kb.id}>{kb.name}</option>)}
        </select>
        {hasSelection && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {documents.rows && !documents.error && (
              <span className="text-xs text-zinc-600 dark:text-zinc-400">
                {documents.rows.length} {documents.rows.length === 1 ? "document" : "documents"}
              </span>
            )}
            <Link
              href={`/knowledge?kb=${encodeURIComponent(selectedId)}`}
              target="_blank"
              rel="noreferrer"
              className="rounded-md py-1.5 text-sm font-medium text-blue-700 hover:underline dark:text-blue-400"
            >
              {canManageDocuments ? "Manage documents" : "View documents"}
            </Link>
          </div>
        )}
      </div>
      {pending && (
        <p id="kb-pending" className="text-xs text-zinc-600 dark:text-zinc-400">
          {reviewedChange && (attachedKb ? `Currently attached: ${attachedKb.name}. ` : "No knowledge base is currently attached. ")}
          {!selectedId
            ? "This agent will stop using its knowledge base after you save."
            : hasSelection
              ? "This agent will use the selected knowledge base after you save."
              : "Choose an available knowledge base before saving."}
        </p>
      )}
      {loading && <p className="text-xs text-zinc-600 dark:text-zinc-400">Loading knowledge bases…</p>}
      {kbsError && <KnowledgeError message={kbsError} onRetry={onRetryList} />}
      {documents.error && <KnowledgeError message={documents.error} onRetry={documents.retry} />}
      {!loading && !kbsError && !hasSelection && (
        <Link href="/knowledge" target="_blank" rel="noreferrer" className="text-xs font-medium text-blue-700 underline dark:text-blue-400">
          Create a knowledge base →
        </Link>
      )}
    </div>
  );
}

function KnowledgeError({ message, onRetry, busy = false }: {
  message: string;
  onRetry: () => void;
  busy?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
      <span>{message}</span>
      <button type="button" onClick={onRetry} disabled={busy} className="shrink-0 font-medium underline underline-offset-2 disabled:opacity-50">
        {busy ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
}

function useKnowledgeDocumentSummary(kbId: string | null) {
  const [result, setResult] = useState<{ id: string; rows: KnowledgeDocRow[] | null; error: string | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!kbId) return;
    let request: AbortController | undefined;
    let poll: ReturnType<typeof setTimeout> | undefined;
    async function refresh(id: string) {
      request?.abort();
      clearTimeout(poll);
      const controller = new AbortController();
      request = controller;
      try {
        const response = await fetch(`/api/kb/${encodeURIComponent(id)}/content`, { signal: controller.signal });
        const data = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!response.ok || !Array.isArray(data)) {
          setResult({ id, rows: null, error: extractErrorMessage(data, "Couldn't load the document count.") });
          return;
        }
        const rows = data as KnowledgeDocRow[];
        setResult({ id, rows, error: null });
        if (hasProcessingDocs(rows)) poll = setTimeout(() => void refresh(id), KNOWLEDGE_POLL_MS);
      } catch {
        if (!controller.signal.aborted) setResult({ id, rows: null, error: "Couldn't load the document count." });
      }
    }
    const onFocus = () => void refresh(kbId);
    onFocus();
    window.addEventListener("focus", onFocus);
    return () => {
      request?.abort();
      clearTimeout(poll);
      window.removeEventListener("focus", onFocus);
    };
  }, [kbId, attempt]);
  return {
    rows: result?.id === kbId ? result?.rows ?? null : null,
    error: result?.id === kbId ? result?.error ?? null : null,
    retry: () => setAttempt((previous) => previous + 1),
  };
}

function BuilderDisclosure({ title, selected, error, unavailable, children }: {
  title: string;
  selected: number;
  error?: string;
  unavailable?: boolean;
  children: ReactNode;
}) {
  return (
    <details open={error ? true : undefined} className="group rounded-lg border border-zinc-200 dark:border-zinc-800">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:text-zinc-200 dark:hover:bg-zinc-900 [&::-webkit-details-marker]:hidden">
        <span className="font-medium">{title}</span>
        <span className="ml-auto text-xs text-zinc-600 dark:text-zinc-400">
          {unavailable ? "Unavailable" : `${selected} selected`}
        </span>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-4 group-open:rotate-180">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </summary>
      <fieldset className="min-w-0 space-y-2 px-3 pb-3 pt-1">
        <legend className="sr-only">{title}</legend>
        {error && <p className="text-xs text-red-700 dark:text-red-400">{error}</p>}
        {children}
      </fieldset>
    </details>
  );
}

function Field({ label, hint, required, error, children }: {
  label: string;
  hint?: string;
  required?: boolean;
  error?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {label}
        {required && <span className="text-red-500"> *</span>}
      </span>
      {children}
      {error && (
        <span className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{error}</span>
      )}
      {hint && !error && (
        <span className="mt-1 block text-[11px] text-zinc-400">{hint}</span>
      )}
    </label>
  );
}

function inputClass(disabled = false): string {
  return [
    "w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors",
    "focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50",
    disabled ? "cursor-not-allowed opacity-60" : "",
  ].join(" ");
}

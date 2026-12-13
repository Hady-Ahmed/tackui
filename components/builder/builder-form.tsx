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

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicConnector } from "@/lib/connectors/connector-store";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import {
  DeleteConfirmDialog,
  type DeleteConfirmTarget,
} from "@/components/delete-confirm-dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { UpgradeDialog } from "@/components/upgrade-dialog";
import { ExpandableText } from "@/components/expandable-text";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import { useBilling } from "@/lib/billing/use-billing";
import {
  BUILDER_CONNECTORS_MAX,
  buildCreatePayload,
  buildKnowledgeUploadForm,
  catalogEmptyCopy,
  catalogErrorCopy,
  createBlockedByEmptyModels,
  buildEditPayload,
  extractErrorMessage,
  filterTools,
  findModel,
  groupModelsByProvider,
  groupToolsByToolkit,
  hasKbEmbeddingKeyMissingCode,
  hasProcessingDocs,
  KNOWLEDGE_ATTACHMENT_ACTION_LABEL,
  KNOWLEDGE_ATTACHMENT_MALFORMED_ERROR,
  KNOWLEDGE_CAPABILITY_MALFORMED_ERROR,
  KNOWLEDGE_FAILED_HINT,
  KNOWLEDGE_FILE_ACCEPT,
  KNOWLEDGE_FILE_TYPE_HINT,
  KNOWLEDGE_MAX_UPLOAD_BYTES,
  KNOWLEDGE_POLL_MS,
  KNOWLEDGE_STAGED_NOTE,
  KNOWLEDGE_URL_HINT,
  knowledgeAttachmentAction,
  knowledgeCapabilityState,
  knowledgeDateLabel,
  knowledgeFileError,
  knowledgeHiddenCopy,
  knowledgeKeyBadge,
  knowledgeListEmptyCopy,
  knowledgeSizeLabel,
  knowledgeStatusChip,
  knowledgeTextError,
  knowledgeUrlChunkError,
  knowledgeUrlError,
  modelKeyState,
  parseKnowledgeChunkFields,
  pickDefaultModel,
  prettySlug,
  providerMeta,
  staleModelCopy,
  toolKeyState,
  validateBuilderForm,
  type BuilderFormState,
  type BuilderToolOption,
  type CredentialsState,
  type KnowledgeAttachmentAction,
  type KnowledgeAttachmentState,
  type KnowledgeBaseSummary,
  type KnowledgeCapability,
  type KnowledgeCapabilityState,
  type KnowledgeChunkParse,
  type KnowledgeDocRow,
  type KnowledgeKeyBadge,
  type KnowledgeUploadSource,
  type PlatformModel,
  type ToolKeyState,
  type ToolkitGroup,
} from "./builder-config";

export function BuilderForm({
  mode,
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
  onDeleted,
  publishListing,
  onCancel,
}: {
  mode: "create" | "edit";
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
  /**
   * A successful create/save. The panel closes and the parent navigates
   * to /app?agent=<id> — "save & open in chat".
   */
  onSaved: (agent: PublicAgent) => void;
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
  /** The Cancel button — the parent closes the panel. */
  onCancel: () => void;
}) {
  const { data: session, isPending } = authClient.useSession();
  const { config } = useAuthConfig();
  const { canManage } = useCanManageAgents();
  const { billing } = useBilling();
  // Platform admin (or solo synthetic admin) — gates the "Models & tools"
  // link next to the picker. Deliberately NOT canManage: that gate spans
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
  const [form, setForm] = useState<BuilderFormState>({
    name: "",
    description: "",
    instructions: "",
    model: null,
    tools: [],
    connectors: [],
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [planCap, setPlanCap] = useState(false);
  const [saving, setSaving] = useState(false);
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
  const [knowledgeDocs, setKnowledgeDocs] = useState<KnowledgeDocRow[] | null>(null);
  const [knowledgeDocsError, setKnowledgeDocsError] = useState<string | null>(null);
  // The DEPLOYMENT capability signal (GET /api/knowledge/config) — the
  // create-mode section's gate. Create mode has no agent id to address the
  // per-agent proxy with, and the capability is deployment-wide anyway;
  // edit mode keeps the per-agent flow above untouched (#282).
  const [deploymentCapability, setDeploymentCapability] =
    useState<KnowledgeCapability | null>(null);
  const [deploymentCapabilityError, setDeploymentCapabilityError] =
    useState<string | null>(null);
  // The org's KB list — the picker's options (GET /api/kb, oldest first).
  // null + no error = still loading; an error keeps the picker with only
  // the "no knowledge base" option and a Retry (a failed list fetch must
  // not read as "no knowledge bases exist").
  const [kbList, setKbList] = useState<KnowledgeBaseSummary[] | null>(null);
  const [kbListError, setKbListError] = useState<string | null>(null);
  // Edit mode: the agent's attached KB, resolved from the config ref by
  // the attachment GET. Tri-state, fail-closed — an error state is
  // distinct from "none" so a failed read can never render as
  // "unattached" (the UI would offer attaching while a ref exists).
  const [attachmentState, setAttachmentState] = useState<KnowledgeAttachmentState>(
    { kind: "loading" },
  );
  // The currently-attached KB id, mirrored to a ref so the doc-list
  // loader/poll always addresses the CURRENT attachment even when invoked
  // from a timer scheduled before a switch (the closure would capture a
  // stale id otherwise). Set synchronously alongside the state above.
  const attachedKbIdRef = useRef<string | null>(null);
  // Bumped synchronously alongside every id-ref write (the moment the
  // attachment actually changes): a doc-list fetch that was in flight
  // across an attach/switch/detach must never write the OLD KB's rows
  // over the new attachment's list, so the loader drops any response
  // whose generation advanced before it resolved. NOT bumped when a
  // re-read fails without a mutation having landed — the attachment
  // didn't change, so loads still in flight for the unchanged
  // attachment remain valid (the doc-list Retry path keeps them).
  const kbDocsGenerationRef = useRef(0);
  // The picker's selection: edit mode = the pending attach/switch/detach
  // target ("" = "no knowledge base"); create mode = the staged choice
  // applied by the save flow (the attachment route needs a SAVED agent —
  // it author-gates through the agent's author).
  const [selectedKbId, setSelectedKbId] = useState("");
  const [stagedKbId, setStagedKbId] = useState<string | null>(null);
  // Edit mode: an attach/switch/detach publish in flight.
  const [kbBusy, setKbBusy] = useState(false);
  // The attachment-error Retry button's in-flight flag — without it the
  // click gives no feedback and a double-click fires duplicate re-reads
  // (the catalog-failure Retry's `retryingCatalog` pattern).
  const [retryingAttachment, setRetryingAttachment] = useState(false);
  // The capability banner's Retry button's in-flight flag — without it
  // the click gives no feedback and a double-click fires duplicate
  // capability GETs (the same `retryingCatalog` pattern).
  const [retryingCapability, setRetryingCapability] = useState(false);
  // Create mode: the deployment-capability banner's Retry button's
  // in-flight flag — without it the click gives no feedback and a
  // double-click fires duplicate deployment capability GETs (the same
  // `retryingCapability` pattern; the two banners render from disjoint
  // modes, so they never need a shared flag).
  const [retryingDeploymentCapability, setRetryingDeploymentCapability] =
    useState(false);
  // Create mode: the agent the save flow created while its staged attach
  // failed — the form stays open with Retry/Skip instead of navigating
  // (the attach failure must be visible and retryable without losing the
  // form state, and the submit button must not re-create the agent).
  const [createdAgent, setCreatedAgent] = useState<PublicAgent | null>(null);
  // Upload/delete errors render INSIDE the section (the page-level banner
  // is far from the user's cursor here — same rule as the KeyForm's
  // inline error).
  const [knowledgeActionError, setKnowledgeActionErrorState] = useState<string | null>(null);
  const [knowledgeActionErrorNeedsKeyLink, setKnowledgeActionErrorNeedsKeyLinkState] = useState(false);
  const [knowledgeUploading, setKnowledgeUploading] = useState(false);
  const [knowledgeDeletingId, setKnowledgeDeletingId] = useState<string | null>(null);
  // The styled doc-delete confirm's pending target (#518) — the whole
  // row captured at ask time (the copy names the document); null = no
  // ask open.
  const [pendingDocDelete, setPendingDocDelete] = useState<KnowledgeDocRow | null>(null);
  // The paste-text row + URL row + Advanced disclosure inputs.
  const [pasteText, setPasteText] = useState("");
  const [pasteName, setPasteName] = useState("");
  const [knowledgeUrl, setKnowledgeUrl] = useState("");
  // Blank strings = omitted (the platform's own defaults apply — the
  // agno defaults differ per chunker, so the UI invents no number).
  const [chunkSizeText, setChunkSizeText] = useState("");
  const [chunkOverlapText, setChunkOverlapText] = useState("");
  // The file picker is uncontrolled; clearing `.value` after each round
  // lets the same file be re-picked after an error.
  const knowledgeFileInputRef = useRef<HTMLInputElement | null>(null);

  /** Every knowledge-action error flows through here so the "Manage keys
   *  →" flag can only ride the error that earned it: the upload's
   *  key-gate 400 (its body carries the route's structured code). Any
   *  other error — client-side validation, a delete/attach failure, a
   *  network blip — clears the flag, so the link never renders beside an
   *  unrelated message. */
  const setKnowledgeActionError = (
    message: string | null,
    needsKeyLink = false,
  ) => {
    setKnowledgeActionErrorState(message);
    setKnowledgeActionErrorNeedsKeyLinkState(needsKeyLink);
  };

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
      });
    } catch {
      // Without this, edit mode strands on "Loading…" forever.
      setAgentError("Couldn't reach the server — try again shortly.");
    }
  }, [agentId]);

  // The key-aware default (create mode) — once BOTH the catalog and the
  // credentials have arrived, preselect the first model of the first
  // connected provider (pickDefaultModel; no keys → no default, the
  // select stays on its placeholder). Lives here, not in a loader: both
  // are props now, and the default must react to a key connected inside
  // the dialog (refreshCredentials updates the page state → new prop
  // value) the same way the loader's version reacted to the catalog
  // arriving. The setForm guard (prev.model ? prev) keeps user edits
  // never overridden — the effect only fills an empty selection.
  useEffect(() => {
    if (mode !== "create" || !models || !credentials) return;
    // Wrapper indirection satisfies react-hooks/set-state-in-effect (same
    // pattern as the loaders below).
    const apply = async () => {
      const def = pickDefaultModel(models, credentials.hasKey);
      if (def)
        setForm((prev) =>
          prev.model ? prev : { ...prev, model: { provider: def.provider, id: def.id } },
        );
    };
    void apply();
  }, [mode, models, credentials]);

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
  /* Two capability flows, deliberately separate: edit mode addresses the   */
  /* per-agent proxy (the agent's own URL), create mode addresses the       */
  /* deployment-level route once per mount (there is no agent id yet).      */
  /* The corpus loads are KB-addressed: curation hits the attached KB's     */
  /* own routes (/api/kb/[id]/content), never an agent-addressed proxy.     */
  /* -------------------------------------------------------------------- */

  const loadKnowledgeCapability = useCallback(async () => {
    if (!agentId) return;
    try {
      const res = await fetch(`/api/agents/${agentId}/knowledge/config`);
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
  }, [agentId]);

  /**
   * (Re-)load the attached KB from the attachment GET — the config ref is
   * the ONLY home of the attachment truth, so the picker's selection and
   * the live view's target re-resolve here after every lifecycle action.
   * Sets the id ref synchronously alongside the state (the doc-list
   * loader reads the ref, and a timer scheduled before a switch must
   * address the CURRENT attachment, never a stale one). The doc-list
   * generation bumps at the same instant as the ref write — NOT at
   * entry: until the answer lands the attachment hasn't changed, so a
   * doc-list fetch resolving inside the round trip is still legitimate
   * (the UI still shows the old KB attached), and a FAILED re-read that
   * follows no landed mutation must not invalidate loads that remain
   * correct for the unchanged attachment.
   *
   * A landed answer also resets the doc-list state, synchronously with
   * the attachment write (#390): while a read is failing, the section
   * is hidden but not idle — a poll tick or armed refresh that outlived
   * a landed mutation (whose re-read a later retry re-does) can park the
   * OLD corpus's rows (or its error) in the doc-list state, since no
   * bump ever fires for them. Resetting in the same commit as the
   * attachment write means those rows are never the live view's rendered
   * state under the attachment this answer reveals. Returns whether the
   * read landed — the attachment-error Retry reloads the doc list only
   * then (a re-read that fails again keeps the banner up with the
   * section hidden, its doc-list state untouched).
   */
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
        // Unattach/dangling: the attachment truth changes HERE — advance
        // the generation synchronously with the ref write so every
        // doc-list fetch that predates this instant is dropped, and
        // reset the doc-list state in the same commit — rows a
        // pre-mutation fetch parked while the section was hidden must
        // not survive the reveal (#390).
        kbDocsGenerationRef.current += 1;
        attachedKbIdRef.current = null;
        setSelectedKbId("");
        setKnowledgeDocs(null);
        setKnowledgeDocsError(null);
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
      // Attach/switch: the attachment truth changes HERE — advance the
      // generation synchronously with the ref write so every doc-list
      // fetch that predates this instant (including one that STARTED
      // while this re-read was in flight and read the OLD ref) is
      // dropped, and reset the doc-list state in the same commit — rows
      // a pre-mutation fetch parked while the section was hidden must
      // not survive the reveal (#390).
      kbDocsGenerationRef.current += 1;
      attachedKbIdRef.current = kb.id;
      setSelectedKbId(kb.id);
      setKnowledgeDocs(null);
      setKnowledgeDocsError(null);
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
      setKbList(data as KnowledgeBaseSummary[]);
      setKbListError(null);
    } catch {
      setKbListError("Couldn't reach the server — try again shortly.");
    }
  }, []);

  /**
   * (Re-)load the attached KB's corpus list. Returns the rows (or null on
   * failure/no attachment) — callers use the return value to settle
   * post-mutation state. Addresses the CURRENT attachment via the id ref,
   * so a poll/refresh scheduled before a switch lands on the new KB.
   *
   * Generation-guarded: the generation is captured at entry and the
   * response is dropped if the attachment changed since (the
   * `loadAttachedKb` ref write bumps it) — a list fetch left in flight
   * by a switch/detach must never write the old KB's rows (or its
   * error) over the new attachment's state.
   */
  const loadKnowledgeDocs = useCallback(async (): Promise<KnowledgeDocRow[] | null> => {
    const kbId = attachedKbIdRef.current;
    const generation = kbDocsGenerationRef.current;
    if (!kbId) return null;
    try {
      const res = await fetch(`/api/kb/${kbId}/content`);
      const data = await res.json().catch(() => ({}));
      if (kbDocsGenerationRef.current !== generation) return null;
      if (!res.ok) {
        setKnowledgeDocsError(
          extractErrorMessage(data, `Failed to load the document list (${res.status})`),
        );
        return null;
      }
      const rows = Array.isArray(data) ? (data as KnowledgeDocRow[]) : [];
      setKnowledgeDocs(rows);
      setKnowledgeDocsError(null);
      return rows;
    } catch {
      if (kbDocsGenerationRef.current !== generation) return null;
      setKnowledgeDocsError("Couldn't reach the server — try again shortly.");
      return null;
    }
  }, []);

  useEffect(() => {
    if (mode !== "edit" || !agentId) return;
    // Wrapper indirection satisfies react-hooks/set-state-in-effect.
    // The attachment resolves BEFORE the doc list — the corpus loader
    // addresses whatever the attachment read landed on.
    const load = async () => {
      await Promise.all([loadKnowledgeCapability(), loadAttachedKb()]);
      await loadKnowledgeDocs();
    };
    load();
  }, [mode, agentId, loadKnowledgeCapability, loadAttachedKb, loadKnowledgeDocs]);

  /**
   * The create-mode capability load — the DEPLOYMENT signal, fetched ONCE
   * per create-mode mount (ref-guarded: no polling, no re-fetch on
   * re-renders). A failure lands in deploymentCapabilityError, which the
   * preview reads as "unreachable → keep the preview" — a fetch failure
   * must never read as "knowledge is off" (the per-agent route's
   * contract, same posture here).
   */
  const deploymentCapabilityLoadedRef = useRef(false);
  const loadDeploymentCapability = useCallback(async () => {
    try {
      const res = await fetch("/api/knowledge/config");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDeploymentCapabilityError(
          extractErrorMessage(data, `Failed to load the knowledge settings (${res.status})`),
        );
        return;
      }
      // Identical guard to loadKnowledgeCapability — a 2xx body of
      // literal `null` would write the in-flight sentinel and stall the
      // preview's gate on "loading" forever (#310). The refusal lands in
      // the error posture, which the preview reads as "keep showing".
      if (data === null || typeof data !== "object") {
        setDeploymentCapabilityError(KNOWLEDGE_CAPABILITY_MALFORMED_ERROR);
        return;
      }
      setDeploymentCapability(data as KnowledgeCapability);
      setDeploymentCapabilityError(null);
    } catch {
      setDeploymentCapabilityError("Couldn't reach the server — try again shortly.");
    }
  }, []);

  useEffect(() => {
    if (mode !== "create" || deploymentCapabilityLoadedRef.current) return;
    deploymentCapabilityLoadedRef.current = true;
    // Wrapper indirection satisfies react-hooks/set-state-in-effect.
    const load = async () => {
      await loadDeploymentCapability();
    };
    void load();
  }, [mode, loadDeploymentCapability]);

  // Status polling — agno ingests async, so a just-uploaded row reads
  // "processing" until the service finishes. While any row is
  // processing, re-poll the list on an interval; the effect stops (and
  // clears the timer) the moment every row is settled — and on unmount.
  const anyDocProcessing = knowledgeDocs ? hasProcessingDocs(knowledgeDocs) : false;
  useEffect(() => {
    if (!anyDocProcessing) return;
    let cancelled = false;
    const tick = async () => {
      await loadKnowledgeDocs();
    };
    void tick();
    const timer = setInterval(() => {
      if (!cancelled) void tick();
    }, KNOWLEDGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [anyDocProcessing, loadKnowledgeDocs]);

  /**
   * One delayed re-fetch after a landed upload. The service writes the
   * contents row in its background task after the 202 — the immediate
   * load can lose that race and see no new row, and if no other row is
   * processing the poll never engages, leaving the just-uploaded doc
   * invisible. The timer is replaced (never stacked) by a rapid second
   * upload and cleared on unmount.
   */
  const knowledgeRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleKnowledgeRefresh = useCallback(() => {
    if (knowledgeRefreshTimerRef.current) clearTimeout(knowledgeRefreshTimerRef.current);
    knowledgeRefreshTimerRef.current = setTimeout(() => {
      knowledgeRefreshTimerRef.current = null;
      void loadKnowledgeDocs();
    }, KNOWLEDGE_POLL_MS);
  }, [loadKnowledgeDocs]);
  useEffect(
    () => () => {
      if (knowledgeRefreshTimerRef.current) clearTimeout(knowledgeRefreshTimerRef.current);
    },
    [],
  );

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
  const visibleGroups = tools
    ? groupToolsByToolkit(filterTools(tools, toolQuery))
    : [];

  // --- Knowledge (one capability state per mode: edit reads the
  // per-agent signal, create the deployment signal) ---
  const knowledgeCap: KnowledgeCapabilityState | null =
    mode === "edit" && agentId
      ? knowledgeCapabilityState(knowledgeCapability, knowledgeCapabilityError)
      : mode === "create"
        ? knowledgeCapabilityState(deploymentCapability, deploymentCapabilityError)
        : null;
  // The KB list loads once the picker can render (capability available) —
  // one fetch per open; the list error banner's Retry re-runs the loader
  // directly.
  const kbListRequestedRef = useRef(false);
  useEffect(() => {
    if (knowledgeCap?.kind !== "available" || kbListRequestedRef.current) return;
    kbListRequestedRef.current = true;
    const load = async () => {
      await loadKbList();
    };
    void load();
  }, [knowledgeCap, loadKbList]);
  // The staged choice's display name (create mode's note) — looked up in
  // the picker's list, null when the row is missing (a stale staged id).
  const kbName = (kbId: string): string | null =>
    kbList?.find((kb) => kb.id === kbId)?.name ?? null;
  // The picker's selection tracks the attachment truth — synced INSIDE
  // loadAttachedKb (the only attachmentState writer), so after the initial
  // resolve and after every lifecycle action the select snaps back to
  // "what is attached" (a failed action's selection is undone with it).
  // Edit mode only: the live view's target.
  const attachedKb = attachmentState.kind === "attached" ? attachmentState.kb : null;
  // Whether the viewer may curate the ATTACHED KB — the server-derived
  // bit from the attachment GET (#384). The doc list renders for any
  // member (reads are member-wide); only the upload rows and per-doc
  // delete are gated, so a non-curating author (a colleague's KB) never
  // sees affordances that would always 403.
  const attachedKbCuratable =
    attachmentState.kind === "attached" ? attachmentState.canCurate : false;
  const pickerAction: KnowledgeAttachmentAction | null =
    mode === "edit" && kbList !== null && attachmentState.kind !== "loading"
      ? knowledgeAttachmentAction(
          attachedKb?.id ?? null,
          selectedKbId === "" ? null : selectedKbId,
        )
      : null;
  const knowledgeBadge =
    mode === "edit" && knowledgeCap?.kind === "available" && attachedKb
      ? knowledgeKeyBadge(
          knowledgeDocs,
          knowledgeCap.provider,
          credentials,
          modelState,
        )
      : null;
  const knowledgeDocsEmptyCopy = knowledgeListEmptyCopy(
    knowledgeDocs,
    knowledgeDocsError,
  );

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
      }
    : null;

  // "Save changes" with a zero diff silently navigates to chat (the
  // parent treats it like a save — close + open in chat). Label the
  // button honestly when nothing is changed — EXCEPT on a stale snapshot,
  // where the click genuinely re-publishes the full config and must keep
  // saying "Save changes" (that's the unworkable-402 remedy's whole point).
  const noChanges =
    mode === "edit" &&
    !staleSnapshot &&
    original !== null &&
    Object.keys(buildEditPayload(form, original)).length === 0;

  /* -------------------------------------------------------------------- */
  /* Actions                                                               */
  /* -------------------------------------------------------------------- */

  const updateForm = (patch: Partial<BuilderFormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const toggleTool = (name: string) => {
    setForm((prev) => {
      if (prev.tools.includes(name)) return { ...prev, tools: prev.tools.filter((t) => t !== name) };
      return { ...prev, tools: [...prev.tools, name] };
    });
  };

  /** Toolkit-level selection: checked = every tool of the toolkit,
   *  unchecked = none (the easy path); the drill-in panel curates
   *  individuals. Computed inside the updater so rapid clicks never
   *  act on a stale form.tools. */
  const toggleToolkit = (group: ToolkitGroup) => {
    const names = group.tools.map((t) => t.name);
    setForm((prev) => {
      if (names.every((n) => prev.tools.includes(n)))
        return { ...prev, tools: prev.tools.filter((n) => !names.includes(n)) };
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
    setForm((prev) => {
      if (prev.connectors.includes(name))
        return { ...prev, connectors: prev.connectors.filter((c) => c !== name) };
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

  /**
   * One upload (file | text | url) → POST /api/kb/[id]/content on the
   * ATTACHED KB (curation is KB-addressed; it never touches the agent's
   * config). Client pre-checks mirror the route's cheap gates (instant
   * feedback); the route re-validates everything. `withChunk` carries the
   * parsed Advanced fields. Returns whether the upload was accepted.
   */
  const uploadKnowledge = async (
    source: KnowledgeUploadSource,
    chunk: KnowledgeChunkParse,
  ): Promise<boolean> => {
    const kbId = attachedKbIdRef.current;
    if (!kbId) return false;
    setKnowledgeUploading(true);
    setKnowledgeActionError(null);
    try {
      const body = buildKnowledgeUploadForm(
        source,
        chunk.ok ? { chunkSize: chunk.chunkSize, chunkOverlap: chunk.chunkOverlap } : undefined,
      );
      const res = await fetch(`/api/kb/${kbId}/content`, {
        method: "POST",
        body,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // The key-gate 400's structured code earns the banner its
        // "Manage keys →" link; every other status renders plain.
        setKnowledgeActionError(
          extractErrorMessage(data, `Upload failed (${res.status})`),
          hasKbEmbeddingKeyMissingCode(data),
        );
        return false;
      }
      return true;
    } catch {
      setKnowledgeActionError("Couldn't reach the server — please try again.");
      return false;
    } finally {
      setKnowledgeUploading(false);
    }
  };

  /** The file picker's change — validate every picked file, then upload
   *  each one sequentially (the route takes exactly one file per
   *  request). The list refresh happens once, after the last upload. */
  const handleKnowledgeFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const picked = Array.from(files);
    for (const file of picked) {
      const problem = knowledgeFileError(file);
      if (problem) {
        setKnowledgeActionError(problem);
        if (knowledgeFileInputRef.current) knowledgeFileInputRef.current.value = "";
        return;
      }
    }
    const chunk = parseKnowledgeChunkFields(chunkSizeText, chunkOverlapText);
    if (!chunk.ok) {
      setKnowledgeActionError(chunk.error);
      if (knowledgeFileInputRef.current) knowledgeFileInputRef.current.value = "";
      return;
    }
    let anyOk = false;
    for (const file of picked) {
      const ok = await uploadKnowledge({ kind: "file", file }, chunk);
      if (!ok) {
        break; // the error is on screen; stop the batch there
      }
      anyOk = true;
    }
    if (knowledgeFileInputRef.current) knowledgeFileInputRef.current.value = "";
    // Unconditional: a batch that stopped at file 3 of 5 still landed
    // files 1-2 — their rows must show even though the batch stopped.
    await loadKnowledgeDocs();
    // The 202'd doc's contents row is written by the service's background
    // task AFTER the response — the immediate load above can lose that
    // race and see no new row (and, if no other row is processing, no
    // poll engages and nothing would ever refresh). One delayed re-fetch
    // per landed upload closes the gap.
    if (anyOk) scheduleKnowledgeRefresh();
  };

  /** The paste-text row's Add. */
  const handleKnowledgeText = async () => {
    const problem = knowledgeTextError(pasteText);
    if (problem) {
      setKnowledgeActionError(problem);
      return;
    }
    if (!pasteName.trim()) {
      setKnowledgeActionError("Name the document so it's findable in the list.");
      return;
    }
    const chunk = parseKnowledgeChunkFields(chunkSizeText, chunkOverlapText);
    if (!chunk.ok) {
      setKnowledgeActionError(chunk.error);
      return;
    }
    const ok = await uploadKnowledge(
      { kind: "text", text: pasteText.trim(), name: pasteName.trim() },
      chunk,
    );
    if (ok) {
      setPasteText("");
      setPasteName("");
      await loadKnowledgeDocs();
      scheduleKnowledgeRefresh();
    }
  };

  /** The URL row's Add. */
  const handleKnowledgeUrl = async () => {
    const problem = knowledgeUrlError(knowledgeUrl);
    if (problem) {
      setKnowledgeActionError(problem);
      return;
    }
    const chunk = parseKnowledgeChunkFields(chunkSizeText, chunkOverlapText);
    if (!chunk.ok) {
      setKnowledgeActionError(chunk.error);
      return;
    }
    // Fail-fast (#269): chunk settings on a URL upload are refused before
    // any request — the platform's page reader owns chunking, so the
    // values could never apply.
    const chunkProblem = knowledgeUrlChunkError(chunk);
    if (chunkProblem) {
      setKnowledgeActionError(chunkProblem);
      return;
    }
    const ok = await uploadKnowledge(
      { kind: "url", url: knowledgeUrl.trim() },
      chunk,
    );
    if (ok) {
      setKnowledgeUrl("");
      await loadKnowledgeDocs();
      scheduleKnowledgeRefresh();
    }
  };

  /**
   * The delete flow (#518), confirm separated from the attempt: the
   * row's Delete opens the styled confirm with the document captured at
   * ask time, instead of the native `confirm()`. The KB-addressed
   * DELETE is pure corpus curation (no config half to fail after
   * landing — docs/knowledge-bases.md) and the service delete is
   * idempotent — a failure just surfaces its error, and the list reload
   * either way is the truth. The dialog stays up and locks while the
   * round-trip is in flight, and closes on any outcome — an error
   * surfaces in the section's inline band behind the dismissed dialog.
   */
  const requestDocDelete = (doc: KnowledgeDocRow) => {
    setPendingDocDelete(doc);
  };

  const confirmDocDelete = async () => {
    if (!pendingDocDelete || knowledgeDeletingId !== null) return;
    const doc = pendingDocDelete;
    const kbId = attachedKbIdRef.current;
    if (!kbId) {
      setPendingDocDelete(null);
      return;
    }
    setKnowledgeDeletingId(doc.id);
    setKnowledgeActionError(null);
    try {
      const res = await fetch(`/api/kb/${kbId}/content/${encodeURIComponent(doc.id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setKnowledgeActionError(extractErrorMessage(data, `Delete failed (${res.status})`));
      }
    } catch {
      setKnowledgeActionError("Couldn't reach the server — please try again.");
    } finally {
      setKnowledgeDeletingId(null);
      setPendingDocDelete(null);
      await loadKnowledgeDocs();
    }
  };

  const cancelDocDelete = () => {
    if (knowledgeDeletingId === null) setPendingDocDelete(null);
  };

  /**
   * The picker's lifecycle action (edit mode) — one publish per action:
   * attach/switch = PUT (the route switches in one publish when the agent
   * is attached to a different KB), detach = DELETE. The 409 the publish
   * machinery returns means "the config changed under you — reload";
   * 503 = a bounded-wait lock/timeout, retryable; 400 = knowledge
   * disabled — all surface verbatim through the inline error.
   */
  const applyAttachment = async () => {
    if (!agentId || !pickerAction) return;
    setKbBusy(true);
    setKnowledgeActionError(null);
    try {
      const res =
        pickerAction === "detach"
          ? await fetch(`/api/agents/${agentId}/knowledge/attachment`, { method: "DELETE" })
          : await fetch(`/api/agents/${agentId}/knowledge/attachment`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ kbId: selectedKbId }),
            });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setKnowledgeActionError(
          extractErrorMessage(data, `Couldn't update the agent's knowledge base (${res.status})`),
        );
        return;
      }
      // Re-read the ref truth (the route answers the updated agent, not
      // the KB row) and reset the doc list for the new attachment — stale
      // rows of the previous corpus must never render for the new one.
      // The reload follows only a landed re-read (#402): a failed one
      // wrote nothing, so reloading then would address the old ref and
      // fetch the retired corpus behind the hidden section.
      setKnowledgeDocs(null);
      if (await loadAttachedKb()) await loadKnowledgeDocs();
    } catch {
      setKnowledgeActionError("Couldn't reach the server — please try again.");
    } finally {
      setKbBusy(false);
    }
  };

  /**
   * The attachment-error banner's Retry — re-sync the section to server
   * truth (#390). The failed read that raised the banner leaves the
   * attachment truth untouched by design, so when a mutation had already
   * landed the doc-list state can hold rows (or an error) a pre-mutation
   * fetch parked behind the hidden section — nothing bumped, so the
   * guard had no reason to drop it. The reset inside `loadAttachedKb`
   * wipes that state in the same commit that re-renders the live view,
   * and this reload then fetches the (possibly new) corpus: the parked
   * rows are never the section's rendered state under the retried
   * attachment, which a competing fetch alone could not promise. A
   * re-read that fails again keeps the banner up with the section
   * hidden — the reload only follows a landed answer.
   */
  const retryAttachment = async () => {
    if (await loadAttachedKb()) await loadKnowledgeDocs();
  };

  /**
   * Create mode's staged attach — the agent now exists (the save flow
   * created it), so the attachment route is addressable. A failure keeps
   * the form open: the error renders inline, Retry re-fires the idempotent
   * PUT, Skip abandons the attach (the agent stays created, unattached).
   */
  const attachStagedKb = async (created: PublicAgent, kbId: string): Promise<boolean> => {
    setKbBusy(true);
    setKnowledgeActionError(null);
    try {
      const res = await fetch(`/api/agents/${created.id}/knowledge/attachment`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kbId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setKnowledgeActionError(
          extractErrorMessage(
            data,
            `The agent was created, but attaching the knowledge base failed (${res.status}) — retry below.`,
          ),
        );
        return false;
      }
      return true;
    } catch {
      setKnowledgeActionError(
        "The agent was created, but attaching the knowledge base failed — check your connection and retry below.",
      );
      return false;
    } finally {
      setKbBusy(false);
    }
  };

  const retryStagedAttach = async () => {
    if (!createdAgent || !stagedKbId) return;
    if (await attachStagedKb(createdAgent, stagedKbId)) onSaved(createdAgent);
  };

  const skipStagedAttach = () => {
    if (!createdAgent) return;
    onSaved(createdAgent);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (notAllowed) return;
    if (Object.keys(fieldErrors).length) {
      setErrors(fieldErrors);
      return;
    }
    setErrors({});
    setError(null);
    setSaving(true);
    try {
      const body =
        mode === "create" ? buildCreatePayload(form) : buildEditPayload(form, original);
      // Edit mode with no changes → nothing to publish; the parent treats
      // it like a save (close + open in chat). Never fires for a stale
      // snapshot — buildEditPayload sends the full config there (see its
      // docstring), which is the point: "just save it again" must work
      // even with zero edits.
      if (mode === "edit" && Object.keys(body).length === 0 && agent) {
        onSaved(agent);
        return;
      }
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
            setPlanCap(true);
            if (canManage) setUpgradeOpen(true);
          }
          return;
        }
        setError(extractErrorMessage(data, `Request failed (${res.status})`));
        return;
      }
      const saved = data as PublicAgent;
      if (mode === "create" && stagedKbId) {
        // The staged picker choice applies now that the agent exists (the
        // attachment route author-gates through a SAVED agent). A failure
        // keeps the form open — createdAgent drives the Retry/Skip block,
        // and the submit button stays disabled so the click can never
        // create a duplicate agent.
        if (await attachStagedKb(saved, stagedKbId)) {
          onSaved(saved);
        } else {
          setCreatedAgent(saved);
        }
        return;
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

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
        >
          <p>{error}</p>
          {planCap && !canManage && (
            <p className="mt-1 text-xs">
              An org admin needs to upgrade to add more agents.
            </p>
          )}
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="space-y-6 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950"
      >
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
                    {prettySlug(g.provider)}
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
                    {m.id}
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
            <ModelKeyBadge
              state={modelState}
              onConnect={() => {
                // modelKeyState already resolved the credential provider
                // from the model's declared dep key — the VENDOR ("azure"),
                // not the model's door slug ("azure-claude"). The
                // credentials catalog collapses a vendor's doors into one
                // entry, so opening the key form at the door slug misses
                // the providerMeta lookup → KeyForm renders null (the
                // "connect one" button that opens nothing).
                if (modelState?.status === "missing" && modelState.provider) {
                  openKeyForm(modelState.provider);
                }
              }}
            />
          </div>
          {/* Platform admins manage what this picker offers — the
              Models & tools page (/admin/platform). Hidden from org
              admins/members: the catalog is global and they can't edit
              it. */}
          {isPlatformAdmin && (
            <Link
              href="/admin/platform"
              className="text-xs text-blue-600 hover:underline dark:text-blue-400"
            >
              Models &amp; tools
            </Link>
          )}
        </div>

        {/* Tool palette — the platform's tool catalog (GET /api/tools,
            proxied from the AgentOS /platform/tools), grouped by toolkit —
            the display-layer view of what /admin/platform already shapes.
            Adding a tool to the platform's allowlist shows up here with
            zero code. Search filters both levels (a toolkit matches on its
            slug/label, a function on label/description); the selection
            (form.tools) is unaffected — a hidden tool keeps its slot. */}
        <Field
          label="Tools"
          asGroup
          info="Many tools increase the context sent with every run — slower responses, higher cost."
          hint={
            tools && tools.length > 0
              ? form.tools.length > 0
                ? `${form.tools.length} of ${tools.length} tools selected — the agent can use them at run time.`
                : `${tools.length} tools available — select the ones the agent can use at run time.`
              : "Select tools — the agent can use them at run time."
          }
          error={errors.tools}
        >
          <div className="space-y-2">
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
              const checked = group.tools.filter((t) =>
                form.tools.includes(t.name),
              ).length;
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
                  checked={checked}
                  expanded={open}
                  keyState={keyState}
                  onToggle={() => toggleToolkit(group)}
                  onExpand={() => toggleToolkitExpand(group)}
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
        </Field>

        {/* Connectors */}
        <Field
          label="Connectors"
          asGroup
          hint={
            connectors && connectors.length > 0 && !connectorsError
              ? `${connectors.length} available — MCP servers the agent can use at run time, managed by org admins.`
              : "MCP servers the agent can use at run time — managed by org admins."
          }
          error={errors.connectors}
        >
          <div className="space-y-2">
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
                No connectors yet.{" "}
                {canManage ? (
                  // Same page — the Connectors section is right below this
                  // form; the link just brings it into view. Intercepted so
                  // it GLIDES there (scrollIntoView) instead of the raw
                  // anchor's instant teleport — the same smooth motion the
                  // panel uses when it opens. The href stays for semantics
                  // (middle-click, no-JS fallbacks).
                  <a
                    href="#connectors"
                    onClick={(e) => {
                      e.preventDefault();
                      document
                        .getElementById("connectors")
                        ?.scrollIntoView({ behavior: "smooth", block: "start" });
                    }}
                    className="text-blue-600 hover:underline dark:text-blue-400"
                  >
                    Add one below ↓
                  </a>
                ) : (
                  "An org admin needs to add connectors before the agent can run."
                )}
              </p>
            ) : (
              (connectors ?? []).map((c) => (
                <label
                  key={c.name}
                  className="flex cursor-pointer items-start gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-sm transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
                >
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
                    <span className="flex min-w-0 items-start gap-2">
                      <span className="min-w-0 break-all font-medium text-zinc-900 dark:text-zinc-50">
                        {c.name}
                      </span>
                      {c.hasToken ? (
                        <span className="shrink-0 rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700 dark:bg-green-950 dark:text-green-300">
                          token ✓
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-zinc-400">
                      {c.url}
                    </span>
                  </span>
                </label>
              ))
            )}
            {(connectors ?? []).length > 0 && !canManage && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Missing a connector? An org admin needs to add it before the agent can run.
              </p>
            )}
            {(connectors ?? []).length > 0 && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Up to {BUILDER_CONNECTORS_MAX} connectors per agent.
              </p>
            )}
          </div>
        </Field>

        {/* Knowledge — the attachment picker (both modes) + the attached
            KB's live view (edit mode). The picker attaches ONE org KB
            through the explicit attachment lifecycle (attach/switch/detach,
            one publish per action); curation (upload/delete) addresses the
            KB's OWN routes (/api/kb/[id]/content) and never touches the
            agent's config; creating/renaming/deleting KBs lives on the
            /knowledge page (the link-out) — never in the agent form. The
            old create-mode inert preview (#259) is retired: the picker is
            a REAL pre-save affordance — attach an existing org KB now,
            staged until the save applies it (the attachment route
            author-gates through a SAVED agent). Capability gating (#282)
            governs the whole section per mode: hidden → the one-line
            explanation, unreachable → the error banner with Retry (a
            failed signal fetch must never read as "knowledge is off"), and
            edit mode's attachment read is fail-closed the same way — a
            failed attachment GET is an error banner, never a false
            "unattached" picker. */}
        {mode === "create" && knowledgeCap && knowledgeCap.kind !== "loading" && (
          <fieldset className="min-w-0 space-y-2 border-0 p-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Knowledge
              </span>
            </div>

            {knowledgeCap.kind === "unreachable" && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950">
                <span className="text-xs text-red-700 dark:text-red-300">
                  {knowledgeCap.error}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    // Same in-flight pattern as the edit-mode capability
                    // banner's Retry — the flag keeps a rapid double-click
                    // from racing duplicate deployment capability GETs.
                    setRetryingDeploymentCapability(true);
                    void loadDeploymentCapability().finally(() =>
                      setRetryingDeploymentCapability(false),
                    );
                  }}
                  disabled={retryingDeploymentCapability}
                  className="shrink-0 text-xs font-medium text-red-700 underline underline-offset-2 disabled:opacity-50 dark:text-red-300"
                >
                  {retryingDeploymentCapability ? "Retrying…" : "Retry"}
                </button>
              </div>
            )}

            {knowledgeCap.kind === "hidden" && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {knowledgeHiddenCopy(knowledgeCap.reason)}
              </p>
            )}

            {knowledgeCap.kind === "available" && (
              <div className="space-y-3">
                {knowledgeActionError && (
                  <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                    {knowledgeActionError}
                    {knowledgeActionErrorNeedsKeyLink && (
                      // The banner names what's missing; this closes the
                      // loop with the fix — the same affordance the chat
                      // 402 banner uses. The leading space rides the flag
                      // so plain errors render byte-identical to before.
                      <>
                        {" "}
                        <Link
                          href="/app/credentials"
                          className="font-medium underline underline-offset-2 hover:opacity-80"
                        >
                          Manage keys →
                        </Link>
                      </>
                    )}
                  </p>
                )}
                {createdAgent && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                    <span>
                      The agent was created — only attaching the knowledge base
                      didn&apos;t complete.
                    </span>
                    <button
                      type="button"
                      onClick={() => void retryStagedAttach()}
                      disabled={kbBusy || !stagedKbId}
                      className="font-medium underline underline-offset-2 disabled:opacity-50"
                    >
                      Retry attach
                    </button>
                    <button
                      type="button"
                      onClick={skipStagedAttach}
                      className="underline underline-offset-2"
                    >
                      Skip — open in chat
                    </button>
                  </div>
                )}
                <KnowledgePickerView
                  kbs={kbList}
                  kbsError={kbListError}
                  loading={kbList === null && kbListError === null}
                  selectedId={stagedKbId ?? ""}
                  disabled={saving || kbBusy}
                  action={null}
                  onSelect={setStagedKbId}
                  onApply={() => {}}
                  onRetryList={() => void loadKbList()}
                  // The staged note reads "is attached when you save the
                  // agent" — false once the agent EXISTS and the attach
                  // failed (the amber block above says so), so the note
                  // is suppressed in that state.
                  staged={
                    createdAgent || !stagedKbId ? null : kbName(stagedKbId)
                  }
                />
              </div>
            )}
          </fieldset>
        )}
        {mode === "edit" && knowledgeCap && knowledgeCap.kind !== "loading" && (
          <fieldset className="min-w-0 space-y-2 border-0 p-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Knowledge
              </span>
              {knowledgeBadge?.show && (
                <KnowledgeKeyBadgeView
                  badge={knowledgeBadge}
                  onConnect={() => {
                    // Same guard KeyBadge renders by — only a catalog-known
                    // provider gets a Connect flow (a drifted slug would
                    // open an empty KeyForm).
                    if (knowledgeBadge.provider) openKeyForm(knowledgeBadge.provider);
                  }}
                />
              )}
            </div>
            <p className="text-[11px] text-zinc-400">
              Attach one of your organization&apos;s knowledge bases — documents
              the agent can search at run time.
            </p>

            {knowledgeCap.kind === "unreachable" && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950">
                <span className="text-xs text-red-700 dark:text-red-300">
                  {knowledgeCap.error}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    // Same in-flight pattern as the attachment banner's
                    // Retry — the flag keeps a rapid double-click from
                    // racing duplicate capability GETs.
                    setRetryingCapability(true);
                    void loadKnowledgeCapability().finally(() =>
                      setRetryingCapability(false),
                    );
                  }}
                  disabled={retryingCapability}
                  className="shrink-0 text-xs font-medium text-red-700 underline underline-offset-2 disabled:opacity-50 dark:text-red-300"
                >
                  {retryingCapability ? "Retrying…" : "Retry"}
                </button>
              </div>
            )}

            {knowledgeCap.kind === "hidden" && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {knowledgeHiddenCopy(knowledgeCap.reason)}
              </p>
            )}

            {knowledgeCap.kind === "available" && (
              <div className="space-y-3">
                {knowledgeActionError && (
                  <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                    {knowledgeActionError}
                    {knowledgeActionErrorNeedsKeyLink && (
                      // The banner names what's missing; this closes the
                      // loop with the fix — the same affordance the chat
                      // 402 banner uses. The leading space rides the flag
                      // so plain errors render byte-identical to before.
                      <>
                        {" "}
                        <Link
                          href="/app/credentials"
                          className="font-medium underline underline-offset-2 hover:opacity-80"
                        >
                          Manage keys →
                        </Link>
                      </>
                    )}
                  </p>
                )}

                {/* The attachment read — fail-closed: loading renders a
                    quiet line, an error renders the banner with Retry.
                    Neither may read as "unattached" (the picker would
                    offer attaching while a ref exists — the config-vs-UI
                    mismatch the attachment lifecycle exists to prevent). */}
                {attachmentState.kind === "loading" && (
                  <p className="text-[11px] text-zinc-400">
                    Loading the attached knowledge base…
                  </p>
                )}
                {attachmentState.kind === "error" && (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950">
                    <span className="text-xs text-red-700 dark:text-red-300">
                      {attachmentState.error}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        // Same in-flight pattern as the catalog banner's
                        // Retry — the flag keeps a rapid double-click
                        // from racing duplicate re-reads.
                        setRetryingAttachment(true);
                        void retryAttachment().finally(() =>
                          setRetryingAttachment(false),
                        );
                      }}
                      disabled={retryingAttachment}
                      className="shrink-0 text-xs font-medium text-red-700 underline underline-offset-2 disabled:opacity-50 dark:text-red-300"
                    >
                      {retryingAttachment ? "Retrying…" : "Retry"}
                    </button>
                  </div>
                )}

                {(attachmentState.kind === "none" ||
                  attachmentState.kind === "attached") && (
                  <KnowledgePickerView
                    kbs={kbList}
                    kbsError={kbListError}
                    loading={kbList === null && kbListError === null}
                    selectedId={selectedKbId}
                    // Uploads and switches don't interleave: a switch
                    // mid-batch would redirect the remaining files (the
                    // upload helper re-reads the KB id per call).
                    disabled={kbBusy || knowledgeUploading}
                    action={pickerAction}
                    onSelect={setSelectedKbId}
                    onApply={() => void applyAttachment()}
                    onRetryList={() => void loadKbList()}
                    staged={null}
                  />
                )}

                {/* The live view — the attached KB's doc list for any
                    member (reads are member-wide), with the curation
                    surface (upload + delete) only for a viewer the KB's
                    own curation gate admits — the server-derived
                    `canCurate` bit (#384). A non-curating author — an
                    agent author attaching a colleague's KB — gets the
                    truthful read-only note instead of upload/delete
                    affordances that would always 403; the picker above
                    stays theirs (attach/switch/detach is the author's
                    agent edit, independent of KB curation). Upload-into-
                    an-attached-empty-KB just works; the KB stays
                    attached whether or not it has documents. */}
                {attachedKb && (
                  <>
                    <p className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                      Documents in {attachedKb.name}
                    </p>
                    {!attachedKbCuratable && (
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">
                        You can view this knowledge base but not change it —
                        only its owner and org admins can add or remove
                        documents.
                      </p>
                    )}
                    {/* Upload rows — three labeled sources (files / pasted
                        text / web page). Each is one POST (the route takes
                        exactly one source). Curators only (#384). */}
                    {attachedKbCuratable && (
                      <div className="space-y-4 rounded-lg border border-zinc-200 px-3 py-3 dark:border-zinc-700">
                        <div className="space-y-1.5">
                          <p className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                            Files
                          </p>
                          {/* The native input is sr-only — the dashed row is the
                              visible picker (a bare file input reads as a text
                              field and was missed in the first live pass). */}
                          <label
                            className={`flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-zinc-300 px-3 py-3 text-xs text-zinc-600 transition-colors hover:border-zinc-400 hover:bg-zinc-50 focus-within:border-blue-500 dark:border-zinc-600 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 ${
                              knowledgeUploading ? "pointer-events-none opacity-50" : ""
                            }`}
                          >
                            <input
                              ref={knowledgeFileInputRef}
                              type="file"
                              multiple
                              accept={KNOWLEDGE_FILE_ACCEPT}
                              disabled={knowledgeUploading}
                              onChange={(e) => void handleKnowledgeFiles(e.target.files)}
                              aria-label="Upload files"
                              className="sr-only"
                            />
                            <span>Choose files…</span>
                          </label>
                          <p className="text-[11px] text-zinc-400">
                            {KNOWLEDGE_FILE_TYPE_HINT}
                          </p>
                        </div>

                        <div className="space-y-1.5">
                          <p className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                            Paste text
                          </p>
                          <input
                            value={pasteName}
                            onChange={(e) => setPasteName(e.target.value)}
                            maxLength={200}
                            placeholder="Document name"
                            aria-label="Pasted text document name"
                            className={inputClass()}
                          />
                          <textarea
                            value={pasteText}
                            onChange={(e) => setPasteText(e.target.value)}
                            rows={3}
                            placeholder="Paste the document's text here…"
                            aria-label="Paste text to add as a document"
                            maxLength={KNOWLEDGE_MAX_UPLOAD_BYTES}
                            className={inputClass()}
                          />
                          {/* Directly under the textarea it submits — "Add text"
                              next to the name field read as a second document
                              flow in the first live pass. */}
                          <button
                            type="button"
                            onClick={() => void handleKnowledgeText()}
                            disabled={knowledgeUploading}
                            className="rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                          >
                            Add text
                          </button>
                        </div>

                        <div className="space-y-1.5">
                          <p className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                            Web page
                          </p>
                          <div className="flex gap-2">
                            <input
                              value={knowledgeUrl}
                              onChange={(e) => setKnowledgeUrl(e.target.value)}
                              placeholder="https://example.com/page"
                              aria-label="Page URL to add as a document"
                              className={inputClass()}
                            />
                            <button
                              type="button"
                              onClick={() => void handleKnowledgeUrl()}
                              disabled={knowledgeUploading}
                              className="shrink-0 rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                            >
                              Add URL
                            </button>
                          </div>
                          <p className="text-[11px] text-zinc-400">{KNOWLEDGE_URL_HINT}</p>
                        </div>

                        {/* Advanced — chunk fields. Blank = the platform's own
                            defaults (agno's defaults differ per chunker, so the
                            UI shows blanks rather than inventing a number).
                            Applies to files and pasted text; a URL upload
                            carrying chunk params is rejected (#269) — agno's
                            URL auto-detection owns the reader. */}
                        <details className="text-xs text-zinc-500 dark:text-zinc-400">
                          <summary className="cursor-pointer select-none">
                            Advanced — chunk size and overlap
                          </summary>
                          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <Field label="Chunk size" hint="Leave blank for the default">
                              <input
                                type="number"
                                min={1}
                                value={chunkSizeText}
                                onChange={(e) => setChunkSizeText(e.target.value)}
                                aria-label="Chunk size"
                                className={inputClass()}
                              />
                            </Field>
                            <Field label="Chunk overlap" hint="Leave blank for the default">
                              <input
                                type="number"
                                min={0}
                                value={chunkOverlapText}
                                onChange={(e) => setChunkOverlapText(e.target.value)}
                                aria-label="Chunk overlap"
                                className={inputClass()}
                              />
                            </Field>
                          </div>
                          <p className="mt-2">
                            Applies to files and pasted text — the platform&apos;s
                            own defaults apply when left blank. URL uploads use the
                            platform&apos;s page reader, so chunk settings
                            don&apos;t apply to them.
                          </p>
                        </details>
                      </div>
                    )}

                    {/* The corpus's doc list — rows with status chips, polling
                        while any row processes (the effect above), delete with
                        confirm for a curator (#384 gates the button the same
                        way). A failed fetch renders the error banner, not
                        an empty-list claim. */}
                    {knowledgeDocsError ? (
                      <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950">
                        <span className="text-xs text-red-700 dark:text-red-300">
                          {knowledgeDocsError}
                        </span>
                        <button
                          type="button"
                          onClick={() => void loadKnowledgeDocs()}
                          className="shrink-0 text-xs font-medium text-red-700 underline underline-offset-2 dark:text-red-300"
                        >
                          Retry
                        </button>
                      </div>
                    ) : knowledgeDocsEmptyCopy ? (
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">
                        {knowledgeDocsEmptyCopy}
                      </p>
                    ) : knowledgeDocs ? (
                      <div className="space-y-1">
                        {knowledgeDocs.map((doc) => (
                          <KnowledgeDocRowView
                            key={doc.id}
                            doc={doc}
                            canDelete={attachedKbCuratable}
                            deleting={knowledgeDeletingId === doc.id}
                            onDelete={() => requestDocDelete(doc)}
                          />
                        ))}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            )}
          </fieldset>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-2">
          <button
            type="submit"
            disabled={
              saving ||
              builderDisabled ||
              createDisabled ||
              // The agent exists (its staged attach failed) — the submit
              // must never re-create it; Retry/Skip own the flow now.
              (mode === "create" && createdAgent !== null)
            }
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
          >
            {saving
              ? "Saving…"
              : mode === "create"
                ? "Create agent"
                : noChanges
                  ? "Open in chat"
                  : "Save changes"}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            Cancel
          </button>
          {mode === "edit" && (
            <button
              type="button"
              onClick={requestDelete}
              // A delete firing mid-PATCH would race the save's own
              // compensations — same mutual exclusion as save/delete on
              // the credentials page.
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

      {/* The knowledge doc delete confirm (#518) — the same shared shell
          for the row-level Delete in the docs list. The copy states what
          a DOC delete actually does (docs/knowledge-bases.md): pure
          corpus curation — attached agents keep their config ref and
          keep working, they just stop seeing this document. The
          KB-level delete cascade's blast-radius copy is a DIFFERENT
          operation's ask and is never rendered here. */}
      {pendingDocDelete && (
        <ConfirmDialog
          label={`Delete "${pendingDocDelete.name}" from the knowledge base`}
          message={`Delete "${pendingDocDelete.name}" from this knowledge base? This cannot be undone. Agents attached to this knowledge base keep working — they just stop seeing this document.`}
          confirmLabel="Delete"
          confirmingLabel="Deleting…"
          busy={knowledgeDeletingId !== null}
          onConfirm={() => void confirmDocDelete()}
          onCancel={cancelDocDelete}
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
function ModelKeyBadge({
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
  return (
    <span className="text-[11px] text-amber-600 dark:text-amber-400">
      Needs your {state.providerLabel} key —{" "}
      {state.provider ? (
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

/**
 * One palette row — a whole toolkit: checkbox + toolkit label + "N tools"
 * count + key badge + expand chevron. All tools in a real toolkit share
 * one credential contract (single-key toolkits have one field; multi-
 * credential ones like X have several), so the key badge derives once per
 * toolkit — from any member — and the Connect flow lives at the toolkit
 * level. The degenerate "Other tools" group can mix contracts, so its
 * header carries no badge — each row inside derives and owns its own.
 *
 * The checkbox is the easy toggle: check = all tools selected, uncheck =
 * none, partial = indeterminate (edit-mode snapshots carry partial
 * selections; the native checkbox needs a ref to set `indeterminate`).
 * The chevron (and the toolkit name) is the drill-in: expand shows the
 * toolkit's individual tools as simple checked rows (BuilderToolRow —
 * badge-free in real toolkits, no cap state; the tool-level toggle is
 * just a normal toggle). Expanding never changes the selection (#628) —
 * exploring a toolkit must not add its tools to the agent.
 */
function ToolkitRow({
  group,
  checked,
  expanded,
  keyState,
  onToggle,
  onExpand,
  onConnect,
  renderTool,
}: {
  group: ToolkitGroup;
  /** Number of the group's tools currently selected — drives the
   *  checkbox's three states (all / partial / none). */
  checked: number;
  expanded: boolean;
  /** Null for the degenerate "Other tools" group — mixed credential
   *  contracts, so the header carries no badge (each row does). */
  keyState: ToolKeyState | null;
  onToggle: () => void;
  onExpand: () => void;
  onConnect: () => void;
  renderTool: (tool: BuilderToolOption) => React.ReactNode;
}) {
  const total = group.tools.length;
  const all = checked === total;
  const partial = checked > 0 && !all;
  const degenerate = group.toolkit === "";
  const inputRef = (el: HTMLInputElement | null) => {
    if (el) el.indeterminate = partial;
  };
  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-700">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-sm">
        <input
          ref={inputRef}
          type="checkbox"
          checked={all}
          onChange={onToggle}
          // The degenerate group's label already says "tools" — appending
          // another would read "Select all Other tools tools".
          aria-label={
            degenerate
              ? `Select all ${group.label}`
              : `Select all ${group.label} tools`
          }
          className="h-4 w-4 shrink-0 rounded border-zinc-300 text-blue-600 dark:border-zinc-600"
        />
        <button
          type="button"
          onClick={onExpand}
          aria-expanded={expanded}
          // min-w keeps the name readable when the key badge is long: the
          // badge (shrink-0) wraps below rather than squeezing the name to
          // zero at phone widths (#619 — #483's truncate alone let this
          // happen).
          className="flex min-w-[7rem] flex-1 cursor-pointer items-center gap-2 text-left"
        >
          <span className="min-w-0 truncate font-medium text-zinc-900 dark:text-zinc-50">
            {group.label}
          </span>
          <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
            {total} tools
          </span>
        </button>
        <button
          type="button"
          onClick={onExpand}
          aria-expanded={expanded}
          aria-label={expanded ? `Collapse ${group.label}` : `Expand ${group.label}`}
          className="shrink-0 cursor-pointer rounded p-1 text-zinc-400 hover:bg-zinc-50 hover:text-zinc-600 dark:hover:bg-zinc-900 dark:hover:text-zinc-300"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            className={`transition-transform ${expanded ? "rotate-180" : ""}`}
            aria-hidden
          >
            <path
              d="M6 9l6 6 6-6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        {/* The degenerate group has no header badge — null keyState
            renders nothing; each row inside owns its own. Kept LAST and
            allowed to wrap: at phone widths it takes its own line
            (right-aligned) instead of crowding out the toolkit name. */}
        {keyState && <KeyBadge state={keyState} onConnect={onConnect} />}
      </div>
      {expanded && (
        <div className="space-y-2 border-t border-zinc-200 px-3 py-2 dark:border-zinc-700">
          {group.tools.map(renderTool)}
        </div>
      )}
    </div>
  );
}

/**
 * One expanded tool row inside a toolkit — checkbox + label on the
 * first line, the description clamped at two lines (ExpandableText —
 * "Show more / Show less" renders only when the text actually overflows)
 * indented beneath. Single-line by design: no cap state (the tools cap
 * is gone — many tools are a cost tradeoff, noted on the Tools header,
 * not a limit) and no key badge in real toolkits (the toolkit-level
 * badge carries the shared credential contract). Exception: the
 * degenerate "Other tools" group mixes credential contracts, so the
 * caller passes each row's own key state there and its Connect flow
 * opens the same KeyForm.
 */
function BuilderToolRow({
  tool,
  checked,
  onToggle,
  keyState,
  onConnect,
}: {
  tool: BuilderToolOption;
  checked: boolean;
  onToggle: () => void;
  /** Set only inside the degenerate "Other tools" group — real toolkits
   *  keep the shared toolkit-level badge and badge-free rows. */
  keyState?: ToolKeyState | null;
  onConnect?: () => void;
}) {
  return (
    <label
      className={`flex flex-wrap cursor-pointer items-start gap-x-2 gap-y-1 rounded-lg border px-3 py-2 text-sm transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-900 ${
        checked
          ? "border-blue-200 dark:border-blue-900"
          : "border-zinc-200 dark:border-zinc-700"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        aria-label={tool.label}
        onChange={onToggle}
        className="mt-0.5 h-4 w-4 shrink-0 rounded border-zinc-300 text-blue-600 dark:border-zinc-600"
      />
      <div className="min-w-[7rem] flex-1">
        <span className="block truncate font-medium text-zinc-900 dark:text-zinc-50">
          {tool.label}
        </span>
        {tool.description ? (
          <ExpandableText
            text={tool.description}
            lines={2}
            className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400"
          />
        ) : null}
      </div>
      {keyState ? (
        <KeyBadge state={keyState} onConnect={onConnect ?? (() => {})} />
      ) : null}
    </label>
  );
}

/**
 * The tool palette's key badge — per tool: no key (free), the runner's own
 * credentials connected, or missing credentials (the run gate 402s).
 */
function KeyBadge({
  state,
  onConnect,
}: {
  state: ReturnType<typeof toolKeyState>;
  onConnect: () => void;
}) {
  if (state.status === "none") return null;
  if (state.status === "connection") {
    return (
      <span className="ml-auto flex shrink-0 items-center gap-1">
        <span className="rounded-full bg-sky-100 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:bg-sky-950 dark:text-sky-300">
          Requires {state.providerLabel} connection
        </span>
        <a
          href="/app/connections"
          className="text-[10px] underline underline-offset-2 hover:text-sky-800 dark:hover:text-sky-300"
        >
          Connect
        </a>
      </span>
    );
  }
  if (state.status === "connected") {
    return (
      <span className="ml-auto shrink-0 rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700 dark:bg-green-950 dark:text-green-300">
        {state.providerLabel} key ✓
      </span>
    );
  }
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1">
      <span className="rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-950 dark:text-red-300">
        Needs your {state.providerLabel} key
      </span>
      {state.provider ? (
        <button
          type="button"
          onClick={onConnect}
          className="cursor-pointer text-[10px] underline underline-offset-2 hover:text-red-800 dark:hover:text-red-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500"
        >
          Connect
        </button>
      ) : null}
    </span>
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
            Connect {fields.length > 1 ? `${meta.label} credentials` : `a ${meta.label} key`}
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
              Manage your API keys →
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
 * ModelKeyBadge (connected → the green "runs on" chip; missing → the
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

/**
 * The Knowledge section's picker — one org KB per agent (0..1), attached
 * through the explicit attachment lifecycle. The select lists the org's
 * KBs (GET /api/kb, oldest first) plus the "no knowledge base" option;
 * edit mode renders an action button for the verb the (selected,
 * attached) pair implies (attach / switch / detach — one publish per
 * click), create mode stages the choice for the save flow instead (the
 * attachment route author-gates through a SAVED agent, so nothing is
 * published pre-save). The link-out points at the KB-management page —
 * creating, renaming and deleting knowledge bases live ONLY there, never
 * in the agent form. A failed KB-list fetch keeps the picker (with only
 * the none option) under an error banner — a failed list fetch must not
 * read as "no knowledge bases exist".
 */
function KnowledgePickerView({
  kbs,
  kbsError,
  loading,
  selectedId,
  disabled,
  action,
  onSelect,
  onApply,
  onRetryList,
  staged,
}: {
  kbs: KnowledgeBaseSummary[] | null;
  kbsError: string | null;
  /** True while the list fetch is in flight (null list, no error). */
  loading: boolean;
  /** The select's value — "" is the "no knowledge base" option. */
  selectedId: string;
  disabled: boolean;
  /** The verb the (selected, attached) pair implies — null when the
   *  selection matches the attachment (no button) or in create mode
   *  (nothing publishes pre-save). */
  action: KnowledgeAttachmentAction | null;
  onSelect: (kbId: string) => void;
  onApply: () => void;
  onRetryList: () => void;
  /** Create mode: the staged KB's display name for the save-applies note. */
  staged: string | null;
}) {
  return (
    <div className="space-y-1.5">
      <label
        htmlFor="kb-picker"
        className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
      >
        Knowledge base
      </label>
      <div className="flex gap-2">
        <select
          id="kb-picker"
          value={selectedId}
          disabled={disabled || loading}
          onChange={(e) => onSelect(e.target.value)}
          className={inputClass(disabled || loading)}
        >
          <option value="">No knowledge base</option>
          {(kbs ?? []).map((kb) => (
            <option key={kb.id} value={kb.id}>
              {kb.name}
            </option>
          ))}
        </select>
        {action && (
          <button
            type="button"
            onClick={onApply}
            disabled={disabled}
            className="shrink-0 rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            {KNOWLEDGE_ATTACHMENT_ACTION_LABEL[action]}
          </button>
        )}
      </div>
      {loading && (
        <p className="text-[11px] text-zinc-400">Loading knowledge bases…</p>
      )}
      {kbsError && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950">
          <span className="text-xs text-red-700 dark:text-red-300">
            {kbsError}
          </span>
          <button
            type="button"
            onClick={onRetryList}
            className="shrink-0 text-xs font-medium text-red-700 underline underline-offset-2 dark:text-red-300"
          >
            Retry
          </button>
        </div>
      )}
      {!loading && !kbsError && kbs !== null && kbs.length === 0 && (
        <p className="text-[11px] text-zinc-400">No knowledge bases yet.</p>
      )}
      {staged && (
        <p className="text-[11px] text-zinc-400">
          &ldquo;{staged}&rdquo; {KNOWLEDGE_STAGED_NOTE}
        </p>
      )}
      <p className="text-[11px] text-zinc-400">
        <Link
          href="/knowledge"
          className="text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-blue-400"
        >
          Create a knowledge base →
        </Link>
      </p>
    </div>
  );
}

/**
 * One document row of the corpus — name + status chip (processing /
 * ready / partial / failed; no chip on a row predating a status write),
 * the document's description as a muted truncated second line when the
 * row carries one (absent for pasted text — its name IS what the user
 * typed), size, upload date, and delete-with-confirm for a curator
 * (`canDelete` — the server-derived curation bit; a non-curating viewer's
 * row renders without the control, #384). A failed row
 * carries the captured failure reason when the service stored one (agno's
 * classified ``status_message`` — e.g. an expired key's "authentication
 * (HTTP 401)") plus the re-upload guidance inline (the upload creates a
 * NEW content row — there is no resume, so the copy says so plainly). A
 * partial row carries agno's classified partial reason the same way ("N
 * of M chunks were embedded; Z failed and are not retrievable…") — the
 * bare amber chip never leaves the author guessing how incomplete the
 * row is.
 */
function KnowledgeDocRowView({
  doc,
  canDelete,
  deleting,
  onDelete,
}: {
  doc: KnowledgeDocRow;
  canDelete: boolean;
  deleting: boolean;
  onDelete: () => void;
}) {
  const chip = knowledgeStatusChip(doc.status);
  const size = knowledgeSizeLabel(doc.size);
  return (
    <div className="rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700">
      <div className="flex flex-wrap items-center gap-2">
        {/* Same mobile full-width name line as /knowledge (#622) — the
            builder live view duplicates this row. */}
        <span className="min-w-0 flex-1 basis-full break-words font-medium text-zinc-900 sm:basis-auto dark:text-zinc-50">
          {doc.name}
        </span>
        {chip && (
          <span
            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${chip.className}`}
          >
            {chip.label}
          </span>
        )}
        {size && <span className="shrink-0 text-xs text-zinc-400">{size}</span>}
        <span className="shrink-0 text-xs text-zinc-400">
          {knowledgeDateLabel(doc.createdAt)}
        </span>
        {canDelete && (
          <button
            type="button"
            onClick={onDelete}
            disabled={deleting}
            className="shrink-0 text-xs font-medium text-red-600 hover:underline disabled:opacity-50 dark:text-red-400"
          >
            {deleting ? "Deleting…" : "Delete"}
          </button>
        )}
      </div>
      {doc.description ? (
        // Two clamped lines with a Show more/less toggle when the text
        // overflows (#625) — the old single truncate line cut a long
        // description off with no way to read the rest.
        <ExpandableText
          text={doc.description}
          lines={2}
          className="mt-1 text-xs text-zinc-500 dark:text-zinc-400"
        />
      ) : null}
      {doc.status === "failed" && (
        <div className="mt-1 space-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          {doc.statusMessage ? (
            <p className="break-words">{doc.statusMessage}</p>
          ) : null}
          <p>{KNOWLEDGE_FAILED_HINT}</p>
        </div>
      )}
      {doc.status === "partial" && doc.statusMessage ? (
        // agno writes a classified reason on PARTIAL rows too ("N of M
        // chunks were embedded; Z failed and are not retrievable…") —
        // the same captured-reason paragraph the failed branch renders,
        // in the same position under the header line, so the bare amber
        // chip never leaves the author guessing how incomplete the row
        // is. The failed remedy does NOT ride along (something was kept
        // — agno's own copy says re-ingest), so the reason rides alone;
        // absent (the wire allows null) the chip stays bare.
        <p className="mt-1 break-words text-[11px] text-zinc-500 dark:text-zinc-400">
          {doc.statusMessage}
        </p>
      ) : null}
    </div>
  );
}

function Field({
  label,
  hint,
  required,
  error,
  info,
  children,
  asGroup,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  error?: string;
  /** Optional hover tooltip on the header — a small ⓘ icon (the
   *  codebase's title-attribute pattern) next to the label. Used for the
   *  technical context/cost note on the Tools section (no cap). */
  info?: string;
  children: React.ReactNode;
  /** Checkbox-group variant: renders fieldset/legend instead of a label.
   *  REQUIRED for groups of checkboxes — a <label> wrapping them would
   *  wire the heading to the FIRST checkbox (clicking the title text
   *  toggles it; screen readers announce the whole group as that one
   *  control). */
  asGroup?: boolean;
}) {
  const title = (
    <>
      {label}
      {required && <span className="text-red-500"> *</span>}
      {info && (
        <span
          className="ml-1.5 cursor-help align-middle text-zinc-400"
          title={info}
        >
          ⓘ
        </span>
      )}
    </>
  );
  if (asGroup) {
    return (
      // min-w-0 matters: <fieldset> has a legacy UA rule (min-width:
      // min-content) that makes it refuse to shrink below its content's
      // text width — long nowrap-truncated rows (tool descriptions,
      // connector URLs) would blow the whole section out past the card
      // edge instead of truncating.
      <fieldset className="min-w-0 border-0 p-0">
        <legend className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
          {title}
        </legend>
        {children}
        {error && (
          <span className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{error}</span>
        )}
        {hint && !error && (
          <span className="mt-1 block text-[11px] text-zinc-400">{hint}</span>
        )}
      </fieldset>
    );
  }
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {title}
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

"use client";

/**
 * PublishDialog — the author's publish/unpublish surface for one builder
 * agent (#414). The builder editor and /agents row both open this dialog,
 * which resolves the listing's current state.
 *
 * On open it fetches, in parallel:
 * - `GET /api/agents/builder/[id]/publish` — the author's listing state
 *   (null = never published; isActive false = unpublished, whose stored
 *   card copy prefills the form for the re-publish edit).
 * - `GET /api/agents/[id]/knowledge/attachment` — the agent's attached KB
 *   (`{kb, canCurate, kbOwnerName}`), the publish dialog's KB section:
 *   - no KB → sharing is disabled, and the lock is still configurable;
 *   - the KB owner can include its documents for this listing when saving;
 *   - other authors can publish with an empty base for installers.
 *
 * Panes: the publish form (also the EDIT-LISTING form when the listing
 * is live — #431: same fields, saving via PATCH on the publish
 * subresource, no unpublish pause), the published state (listing link +
 * Edit listing + the unpublish entry), and the unpublish confirm (copy
 * notes that installed copies keep their copy — nothing is deleted —
 * though their agents pause until republish; the listing just leaves
 * the catalog). Publish POST answers are handled per the route's
 * documented semantics: 201/200 show the published pane; 409 "already
 * published" switches to the published pane (the response names the
 * listing, so the author can open it); 409 state
 * errors, 429s and 5xx/transport failures surface as retryable/exitable
 * error copy per the form conventions (extractErrorMessage, network →
 * "please try again"). PATCH answers: 200 closes the dialog (the row
 * updates from the response); errors surface in-pane like the form's.
 * The form MODE is derived from the listing state: a LIVE listing's form
 * is the edit form (PATCH — POST on a live listing is the 409 path);
 * an unpublished/never-published listing's form is the publish form
 * (POST). Editing stays author-copy only — the agent's own row is
 * never written from here.
 *
 * The authz posture mirrors the routes: the dialog is only opened for
 * author-owned rows; a stale render (role revoked, listing changed
 * elsewhere) meets the route's 403/404/409 and the error surfaces — no
 * client-side re-derivation of any server gate.
 *
 * Focus is the shared useDialogFocus contract (#503): the form panes
 * open on their first field, the unpublish confirm on its Cancel, Tab
 * cycles within the dialog, and close returns focus to the row control
 * that opened it. Escape and the backdrop click share one dismissal —
 * `onClose` from any pane — and lock together while busy (#527): the
 * Escape listener gates on the same composed busy flag the overlay's
 * onClick reads, so Escape mid-flight is as inert as a backdrop click
 * mid-flight.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { RefObject } from "react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import { authClient } from "@/lib/auth/auth-client";
import { useOrgs } from "@/lib/billing/use-orgs";
import { extractErrorMessage } from "@/components/builder/builder-config";
import { CatalogCardCopy } from "@/components/catalog-card-copy";
import { ModalShell } from "@/components/modal-shell";
import { attributionLine } from "@/lib/catalog/catalog.config";
import { useDialogFocus } from "@/components/use-dialog-focus";

/** The attached KB as the dialog reads it — a subset of the full KbEntry
 *  the attachment GET returns (same discipline as the picker's
 *  KnowledgeBaseSummary). */
interface AttachedKb {
  id: string;
  name: string;
  /** The owner's user id — the author==owner toggle gate. Absent on
   *  legacy backfilled rows (admin-curated only). */
  createdBy?: string;
}

/** The KB section's read state — tri-state and fail-closed (a failed or
 *  malformed read is an error, never a false "no KB attached": the
 *  section would silently vanish while a KB rides the publish). */
type KbSectionState =
  | { kind: "loading" }
  | { kind: "error"; error: string }
  | { kind: "ready"; kb: AttachedKb | null; kbOwnerName: string | null };

/** The error copy for a 2xx attachment response whose body isn't the
 *  `{kb, canCurate, kbOwnerName}` answer (fail-closed). */
const KB_SECTION_MALFORMED_ERROR =
  "Couldn't read the knowledge-base info — try again shortly.";

type PublishState =
  | { kind: "loading" }
  | { kind: "error"; error: string }
  | {
      kind: "ready";
      listing: PublicBuilderListing | null;
      blockedMcpServers?: string[];
      catalogTokenServers?: string[];
    };

type Pane = "form" | "published" | "confirm" | "blocked";

/** The card copy the publish form edits (the wire body's shape). */
interface PublishCard {
  name: string;
  tagline: string;
  description: string;
  icon: string;
  sharedKnowledgeBaseId?: string | null;
  knowledgeLocked?: boolean;
}

export function PublishDialog({
  agent,
  initialView,
  currentUserId,
  onClose,
  onStateChange,
  onUnauthorized,
}: {
  /** The builder agent being published (the row the dialog opened from). */
  agent: PublicAgent;
  /** "unpublish" opens straight at the confirm pane when a live listing
   *  exists (the row's Unpublish control); "publish" opens the form. */
  initialView: "publish" | "unpublish";
  /** The viewer's user id — the author==owner gate for the KB toggle. */
  currentUserId: string | null;
  onClose: () => void;
  /** A publish/unpublish landed — the parent updates the row's state
   *  from the response (no refetch round-trip). */
  onStateChange: (listing: PublicBuilderListing | null) => void;
  /** Fired when any fetch answers 401 — the page redirects to /login. */
  onUnauthorized: () => void;
}) {
  const [state, setState] = useState<PublishState>({ kind: "loading" });
  const [kbState, setKbState] = useState<KbSectionState>({ kind: "loading" });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The user-navigated pane override; null = derive from the fresh state.
  const [paneOverride, setPaneOverride] = useState<Pane | null>(null);
  // The attribution preview — "by <you> · <org>". Both are client-side
  // facts here (the dialog is the AUTHOR's own surface): the session
  // carries the user's name, useOrgs the active org's.
  const { data: session } = authClient.useSession();
  const { orgs, activeOrgId } = useOrgs();
  const authorName = session?.user?.name ?? null;
  const orgName = orgs.find((o) => o.id === activeOrgId)?.name ?? null;

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    setPaneOverride(null);
    try {
      const res = await fetch(`/api/agents/builder/${agent.id}/publish`);
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setState({
          kind: "error",
          error: extractErrorMessage(
            data,
            `Couldn't load the publish state (${res.status})`,
          ),
        });
        return;
      }
      const listing = (data as { listing?: PublicBuilderListing | null }).listing ?? null;
      setState({
        kind: "ready", listing,
        blockedMcpServers: data.blockedMcpServers,
        catalogTokenServers: data.catalogTokenServers,
      });
    } catch {
      setState({
        kind: "error",
        error: "Couldn't reach the server — please try again.",
      });
    }
  }, [agent.id, onUnauthorized]);

  const loadKb = useCallback(async () => {
    setKbState({ kind: "loading" });
    try {
      const res = await fetch(`/api/agents/${agent.id}/knowledge/attachment`);
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setKbState({
          kind: "error",
          error: extractErrorMessage(
            data,
            `Couldn't load the knowledge-base info (${res.status})`,
          ),
        });
        return;
      }
      // Fail-closed shape guard (the KB page's counts posture): a 2xx
      // body that isn't the attachment answer is an error, never a false
      // "no knowledge base attached".
      const raw = data as { kb?: unknown; kbOwnerName?: unknown };
      const kb = raw.kb;
      if (kb === null || kb === undefined) {
        setKbState({ kind: "ready", kb: null, kbOwnerName: null });
        return;
      }
      if (
        typeof kb === "object" &&
        typeof (kb as AttachedKb).id === "string" &&
        typeof (kb as AttachedKb).name === "string"
      ) {
        setKbState({
          kind: "ready",
          kb: kb as AttachedKb,
          kbOwnerName: typeof raw.kbOwnerName === "string" ? raw.kbOwnerName : null,
        });
        return;
      }
      setKbState({ kind: "error", error: KB_SECTION_MALFORMED_ERROR });
    } catch {
      setKbState({
        kind: "error",
        error: "Couldn't reach the server — please try again.",
      });
    }
  }, [agent.id, onUnauthorized]);

  // Wrapper indirection satisfies react-hooks/set-state-in-effect (the
  // loaders set state after their fetches resolve — same pattern as the
  // agents page's loaders).
  const loadRef = useRef(load);
  const loadKbRef = useRef(loadKb);
  useEffect(() => {
    loadRef.current = load;
    loadKbRef.current = loadKb;
  }, [load, loadKb]);
  useEffect(() => {
    const initial = async () => {
      await Promise.all([loadRef.current(), loadKbRef.current()]);
    };
    void initial();
  }, []);

  const ready = state.kind === "ready" ? state : null;
  const listing = ready?.listing ?? null;
  const blockedMcpServers = ready?.blockedMcpServers ?? [];
  const catalogTokenServers = ready?.catalogTokenServers ?? [];
  const pane: Pane | null =
    !ready
      ? null
      : (paneOverride ??
        (listing?.isActive
          ? initialView === "unpublish"
            ? "confirm"
            : "published"
          : blockedMcpServers.length ? "blocked" : "form"));

  const retry = () => {
    setError(null);
    void load();
    void loadKb();
  };

  const handlePublish = async (card: PublishCard) => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/builder/${agent.id}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: card.name,
          tagline: card.tagline,
          description: card.description,
          // Icon optional → absent clears it (the card falls back to the
          // first-letter placeholder).
          ...(card.icon ? { icon: card.icon } : {}),
          sharedKnowledgeBaseId: card.sharedKnowledgeBaseId,
          knowledgeLocked: card.knowledgeLocked,
        }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (data.code === "CATALOG_MCP_NOT_APPROVED") {
        setState({ kind: "ready", listing, blockedMcpServers: data.blockedMcpServers });
        setPaneOverride("blocked");
        return;
      }
      if (res.status === 409 && isListing(data?.listing)) {
        // A concurrent publish already made this listing live.
        setState({ kind: "ready", listing: data.listing, catalogTokenServers });
        setPaneOverride("published");
        setError("This agent is already published.");
        return;
      }
      if (!res.ok) {
        setError(extractErrorMessage(data, `Publish failed (${res.status})`));
        return;
      }
      if (!isListing(data)) {
        setError("Couldn't read the published listing — reopen the dialog to check its status.");
        return;
      }
      onStateChange(data);
      setState({ kind: "ready", listing: data, catalogTokenServers });
      setPaneOverride("published");
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Edit-listing save (#431) — PATCH on the publish subresource applies
   * the submitted card copy to the LIVE listing without unpublishing.
   * Same wire body as the publish POST (icon absent clears it); 200
   * closes the dialog with the row updated from the response; errors
   * surface in-pane exactly like the publish form's.
   */
  const handleEditListing = async (card: PublishCard) => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/builder/${agent.id}/publish`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: card.name,
          tagline: card.tagline,
          description: card.description,
          // Icon optional → absent clears it (the card falls back to the
          // first-letter placeholder).
          ...(card.icon ? { icon: card.icon } : {}),
          sharedKnowledgeBaseId: card.sharedKnowledgeBaseId,
          knowledgeLocked: card.knowledgeLocked,
        }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(extractErrorMessage(data, `Listing update failed (${res.status})`));
        return;
      }
      onStateChange(data as PublicBuilderListing);
      onClose();
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleUnpublish = async () => {
    if (!listing) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/builder/${agent.id}/publish`, {
        method: "DELETE",
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(extractErrorMessage(data, `Unpublish failed (${res.status})`));
        return;
      }
      const unpublished = isListing(data?.listing) ? data.listing : { ...listing, isActive: false };
      onStateChange(unpublished);
      setState({ kind: "ready", listing: unpublished, blockedMcpServers, catalogTokenServers });
      // Onto the re-publish form, prefilled from the stored card copy —
      // unpublish is the reversible switch, and the next click is a tweak
      // + republish.
      setPaneOverride(blockedMcpServers.length ? "blocked" : "form");
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const busy = submitting;

  /**
   * The form's mode (#431): a LIVE listing's form is the edit-listing
   * form (PATCH — POST on a live listing is the documented 409 path);
   * an unpublished/never-published listing's form is the publish form
   * (POST). One derivation for the submit handler, the labels and the
   * cancel behavior — they can't drift apart.
   */
  const editing = Boolean(listing?.isActive);

  // Focus management (#503) — the shared useDialogFocus on the panel:
  // forms open on their first field (the Name input), the unpublish
  // confirm on its Cancel — the safe action — other panes take the
  // first-focusable fallback. The pane is the reset key, so a switch
  // (published → confirm → edit form) re-places focus per pane while
  // the open trigger keeps its claim on the close restore.
  const panelRef = useRef<HTMLDivElement>(null);
  const formNameRef = useRef<HTMLInputElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, {
    initialFocus: () =>
      pane === "form"
        ? formNameRef.current
        : pane === "confirm"
          ? confirmCancelRef.current
          : null,
    resetKey: pane,
  });

  // Escape = the backdrop's dismissal (#527): `onClose` from any pane,
  // gated on the same busy flag the overlay's onClick reads — the
  // listener detaches while a save is in flight,
  // mirroring the backdrop's `busy ? undefined : onClose`. The focus
  // hook owns only Tab (it ignores every other key), so this window
  // listener composes with the trap rather than fighting it.
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <ModalShell
      label={`Publish ${agent.name}`}
      panelRef={panelRef}
      panelClassName={`max-h-[90dvh] w-full overflow-y-auto ${pane === "form" ? "max-w-3xl" : "max-w-lg"}`}
      onDismiss={busy ? undefined : onClose}
    >
      {state.kind === "loading" ? (
        <p className="text-sm text-zinc-400">Loading…</p>
      ) : state.kind === "error" ? (
        <div>
          <p className="text-sm text-red-700 dark:text-red-300">{state.error}</p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={retry}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700"
            >
              Retry
            </button>
          </div>
        </div>
      ) : pane === "blocked" ? (
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">Replace or remove custom MCP servers</h2>
          <McpPublishingNotice servers={blockedMcpServers} />
          <div className="flex justify-end">
            <button type="button" onClick={onClose}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700">
              Back to agent
            </button>
          </div>
        </div>
      ) : pane === "form" ? (
        <PublishFormPane
          key={listing?.id ?? "new"}
          agent={agent}
          listing={listing}
          editing={editing}
          authorName={authorName}
          orgName={orgName}
          kbState={kbState}
          catalogTokenServers={catalogTokenServers}
          currentUserId={currentUserId}
          submitting={submitting}
          error={error}
          initialFocusRef={formNameRef}
          onRetryKb={() => void loadKb()}
          onSubmit={editing ? handleEditListing : handlePublish}
          onCancel={
            editing
              ? () => {
                  setError(null);
                  setPaneOverride("published");
                }
              : onClose
          }
        />
      ) : pane === "published" && listing ? (
        <PublishedPane
          listing={listing}
          blockedMcpServers={blockedMcpServers}
          error={error}
          onEdit={() => {
            setError(null);
            setPaneOverride("form");
          }}
          onUnpublish={() => {
            setError(null);
            setPaneOverride("confirm");
          }}
          onClose={onClose}
        />
      ) : pane === "confirm" && listing ? (
        <UnpublishConfirmPane
          listing={listing}
          error={error}
          submitting={submitting}
          cancelRef={confirmCancelRef}
          onUnpublish={handleUnpublish}
          onCancel={() => {
            setError(null);
            setPaneOverride("published");
          }}
        />
      ) : null}
    </ModalShell>
  );
}

function isListing(value: unknown): value is PublicBuilderListing {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PublicBuilderListing).slug === "string"
  );
}

/* ---------------------------------------------------------------------- */
/* Panes                                                                  */
/* ---------------------------------------------------------------------- */

/**
 * The publish form — also the edit-listing form when the listing is
 * live (#431): same fields, prefill priority and KB section; `editing`
 * switches the framing (heading, intro, submit label) and routes the
 * save through the dialog's PATCH handler. Prefill priority: an
 * existing (possibly unpublished) listing's stored card copy — the
 * author already authored it — else the agent's own name/description as
 * the starting point. Keyed by listing id so a state change (e.g. the
 * 409 → published → unpublish → form flow) remounts with the fresh copy.
 */
function PublishFormPane({
  agent,
  listing,
  editing,
  authorName,
  orgName,
  kbState,
  catalogTokenServers,
  currentUserId,
  submitting,
  error,
  initialFocusRef,
  onRetryKb,
  onSubmit,
  onCancel,
}: {
  agent: PublicAgent;
  listing: PublicBuilderListing | null;
  /** Live-listing edit mode (#431): the save PATCHes instead of
   *  publishing, and the copy frames the edit, not a first publish. */
  editing: boolean;
  authorName: string | null;
  orgName: string | null;
  kbState: KbSectionState;
  catalogTokenServers: string[];
  currentUserId: string | null;
  submitting: boolean;
  error: string | null;
  /** The dialog's initial-focus target — the form's first field (#503). */
  initialFocusRef: RefObject<HTMLInputElement | null>;
  onRetryKb: () => void;
  onSubmit: (card: PublishCard) => void;
  onCancel: () => void;
}) {
  const [card, setCard] = useState<PublishCard>({
    // The LISTING's card copy is the prefill (it exists across an
    // unpublish cycle); a first publish starts from the agent's own copy.
    name: listing?.name ?? agent.name,
    tagline: listing?.tagline ?? "",
    description: listing?.description ?? agent.description,
    icon: listing?.icon ?? "",
    knowledgeLocked: Boolean(listing?.knowledgeLocked),
  });
  const update = (patch: Partial<PublishCard>) =>
    setCard((prev) => ({ ...prev, ...patch }));
  const kb = kbState.kind === "ready" ? kbState.kb : null;
  const canShare = Boolean(kb && currentUserId && kb.createdBy === currentUserId);
  // The checked choice belongs to a specific KB, even if attachment loading is retried.
  const [shareChoice, setShareChoice] = useState<string | null | undefined>(
    listing?.sharedKnowledgeBaseId,
  );
  const shareDocuments = Boolean(canShare && kb?.id === shareChoice);
  const sharedKnowledgeBaseId = kbState.kind === "ready"
    ? (shareDocuments ? kb?.id : null)
    : undefined;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!submitting) onSubmit({ ...card, sharedKnowledgeBaseId });
      }}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        {editing ? "Edit listing" : "Publish to the catalog"}
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {editing
          ? "Changes to the card appear in the catalog when you save."
          : "Installers get their own copy and use their own API keys. You manage the agent’s configuration."}
      </p>

      {catalogTokenServers.length > 0 && (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          Catalog users will need their own {catalogTokenServers.length === 1 ? "token" : "tokens"} for{" "}
          <span className="font-medium text-zinc-900 dark:text-zinc-100">
            {new Intl.ListFormat("en").format(catalogTokenServers)}
          </span>.
        </p>
      )}

      {error && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="mt-5 grid items-start gap-5 md:grid-cols-2 md:gap-6">
        <div className="space-y-3">
          <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Listing name<span className="ml-0.5 text-red-500">*</span>
              </span>
              <input
                ref={initialFocusRef}
                value={card.name}
                onChange={(e) => update({ name: e.target.value })}
                required
                maxLength={100}
                className={dialogInputClass()}
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Icon <span className="font-normal text-zinc-500 dark:text-zinc-400">(optional)</span>
              </span>
              <input
                value={card.icon}
                onChange={(e) => update({ icon: e.target.value })}
                maxLength={8}
                placeholder="Emoji"
                className={dialogInputClass()}
              />
            </label>
          </div>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Tagline<span className="ml-0.5 text-red-500">*</span>
            </span>
            <input
              value={card.tagline}
              onChange={(e) => update({ tagline: e.target.value })}
              required
              maxLength={200}
              placeholder="Summarize what the agent helps with"
              className={dialogInputClass()}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Description<span className="ml-0.5 text-red-500">*</span>
            </span>
            <textarea
              value={card.description}
              onChange={(e) => update({ description: e.target.value })}
              required
              maxLength={2000}
              rows={4}
              className={dialogInputClass()}
            />
          </label>
          <KbSection
            kbState={kbState}
            canShare={canShare}
            shareDocuments={shareDocuments}
            knowledgeLocked={Boolean(card.knowledgeLocked)}
            submitting={submitting}
            onShareChange={(checked) => setShareChoice(checked ? kb?.id : null)}
            onLockChange={(checked) => update({ knowledgeLocked: checked })}
            onRetry={onRetryKb}
          />
          {Boolean(agent.requirements?.connectors.length) && (
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Installers will see the names of the required MCP servers and tools. They’ll choose their own workspace servers and credentials.
            </p>
          )}
        </div>

        <section aria-label="Catalog card preview" className="min-w-0">
          <p className="mb-2 text-xs font-medium text-zinc-700 dark:text-zinc-300">Catalog card preview</p>
          <div className="rounded-xl border border-zinc-200 p-5 dark:border-zinc-800">
            <CatalogCardCopy
              name={card.name.trim() || "Agent name"}
              icon={card.icon.trim()}
              byline={attributionLine(authorName, orgName)}
              tagline={card.tagline.trim()}
              description={card.description.trim()}
            />
          </div>
        </section>
      </div>

      <div className="sticky -bottom-6 -mx-6 -mb-6 mt-5 flex justify-end gap-2 border-t border-zinc-200 bg-white px-6 py-3 dark:border-zinc-800 dark:bg-zinc-950">
        <button
          type="button"
          onClick={onCancel}
          disabled={submitting}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={submitting}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
        >
          {submitting
            ? editing
              ? "Saving…"
              : "Publishing…"
            : editing
              ? "Save"
              : "Publish"}
        </button>
      </div>
    </form>
  );
}

function KbSection({
  kbState, canShare, shareDocuments, knowledgeLocked, submitting, onShareChange, onLockChange, onRetry,
}: {
  kbState: KbSectionState;
  canShare: boolean;
  shareDocuments: boolean;
  knowledgeLocked: boolean;
  submitting: boolean;
  onShareChange: (checked: boolean) => void;
  onLockChange: (checked: boolean) => void;
  onRetry: () => void;
}) {
  const shareHintId = useId();
  const lockHintId = useId();
  const kb = kbState.kind === "ready" ? kbState.kb : null;
  const owner = kb?.createdBy && kbState.kind === "ready"
    ? kbState.kbOwnerName ?? "another member"
    : "org admins";
  return (
    <fieldset className="space-y-3 rounded-lg border border-zinc-200 px-3 pb-3 pt-1 text-xs dark:border-zinc-700">
      <legend className="px-1 font-medium text-zinc-700 dark:text-zinc-300">Knowledge</legend>
      <div>
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={shareDocuments} disabled={submitting || !canShare}
            onChange={(event) => onShareChange(event.target.checked)} aria-describedby={shareHintId} className="accent-blue-600" />
          Share documents
        </label>
        <p id={shareHintId} className="mt-1 pl-5 text-zinc-600 dark:text-zinc-400">
          {kbState.kind === "loading" ? "Checking the attached knowledge base…" :
            kbState.kind === "error" ? kbState.error :
            !kb ? "Attach a knowledge base to share documents." :
            !canShare ? `Only the owner can share “${kb.name}”. It is owned by ${owner}.` :
            shareDocuments ? `Installers get their own copy of the documents in “${kb.name}”.` :
            "Your documents stay private."}
        </p>
        {kbState.kind === "error" && (
          <button type="button" onClick={onRetry} className="ml-5 mt-1 font-medium text-blue-700 hover:underline dark:text-blue-400">
            Retry
          </button>
        )}
      </div>
      <div>
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={knowledgeLocked} disabled={submitting}
            onChange={(event) => onLockChange(event.target.checked)} aria-describedby={lockHintId} className="accent-blue-600" />
          Lock knowledge
        </label>
        <p id={lockHintId} className="mt-1 pl-5 text-zinc-600 dark:text-zinc-400">
          {knowledgeLocked
            ? (shareDocuments ? "Installers can use these documents in chat. They can’t add, edit, or delete documents, switch to another knowledge base, or detach this one." : "The agent installs without a knowledge base. Installers can’t attach one.")
            : "Installers can edit their documents, switch bases, or use the agent without a base."}
        </p>
      </div>
    </fieldset>
  );
}

function McpPublishingNotice({ servers }: { servers: string[] }) {
  return (
    <div className="space-y-2 text-sm text-zinc-700 dark:text-zinc-300">
      <p>Catalog agents can only use platform-approved MCP servers. These servers can still be used in your workspace:</p>
      <ul className="list-inside list-disc font-medium">
        {servers.map((name) => <li key={name} className="break-words">{name}</li>)}
      </ul>
      <p>Open MCP servers to connect an approved server, then replace or remove the servers listed above in the agent editor and save.</p>
      <a href="/app/mcp-servers?add=1" target="_blank" rel="noreferrer" className="inline-block font-medium text-blue-700 hover:underline dark:text-blue-400">
        Open MCP servers (new tab)
      </a>
    </div>
  );
}

function PublishedPane({
  listing,
  blockedMcpServers,
  error,
  onEdit,
  onUnpublish,
  onClose,
}: {
  listing: PublicBuilderListing;
  blockedMcpServers: string[];
  error: string | null;
  onEdit: () => void;
  onUnpublish: () => void;
  onClose: () => void;
}) {
  return (
    <div>
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        {blockedMcpServers.length ? "Hidden from catalog" : "Published"}
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {blockedMcpServers.length
          ? `“${listing.name}” will appear again when it uses only approved servers.`
          : `“${listing.name}” is live in the catalog.`}
      </p>
      {!!blockedMcpServers.length && <div className="mt-3"><McpPublishingNotice servers={blockedMcpServers} /></div>}
      {error && (
        <div role="status" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Close
        </button>
        <button
          type="button"
          onClick={onEdit}
          className="rounded-lg border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Edit listing
        </button>
        {!blockedMcpServers.length && <a
          href={`/app/catalog#${listing.slug}`}
          className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700"
        >
          View listing
        </a>}
      </div>
      <div className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800">
        <button
          type="button"
          onClick={onUnpublish}
          className="rounded px-1 py-1 text-xs font-medium text-zinc-600 hover:text-red-700 hover:underline dark:text-zinc-400 dark:hover:text-red-300"
        >
          Unpublish
        </button>
      </div>
    </div>
  );
}

function UnpublishConfirmPane({
  listing,
  error,
  submitting,
  cancelRef,
  onUnpublish,
  onCancel,
}: {
  listing: PublicBuilderListing;
  error: string | null;
  submitting: boolean;
  /** The dialog's initial-focus target — the confirm's Cancel, the safe
   *  action (#503). */
  cancelRef: RefObject<HTMLButtonElement | null>;
  onUnpublish: () => void;
  onCancel: () => void;
}) {
  return (
    <div>
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        Unpublish &ldquo;{listing.name}&rdquo;?
      </h2>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
        The listing leaves the catalog and new installs stop. Workspaces
        that installed your agent keep their copy — nothing is deleted —
        though their agents pause until you republish. Republishing this
        agent turns it back on.
      </p>
      {error && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          ref={cancelRef}
          onClick={onCancel}
          disabled={submitting}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onUnpublish}
          disabled={submitting}
          className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-50"
        >
          {submitting ? "Unpublishing…" : "Unpublish"}
        </button>
      </div>
    </div>
  );
}

function dialogInputClass(): string {
  return [
    "w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors",
    "focus:border-blue-500 focus:ring-1 focus:ring-blue-500",
    "dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50",
  ].join(" ");
}

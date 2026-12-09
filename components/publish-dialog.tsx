"use client";

/**
 * PublishDialog — the author's publish/unpublish surface for one builder
 * agent (#414). Opened from the agent's own row on /agents ("Publish…",
 * or "Unpublish" when a live listing exists — the issue's two controls on
 * one surface, both routed through this dialog because the dialog is the
 * only place that resolves the fresh listing state).
 *
 * On open it fetches, in parallel:
 * - `GET /api/agents/builder/[id]/publish` — the author's listing state
 *   (null = never published; isActive false = unpublished, whose stored
 *   card copy prefills the form for the re-publish edit).
 * - `GET /api/agents/[id]/knowledge/attachment` — the agent's attached KB
 *   (`{kb, canCurate, kbOwnerName}`), the publish dialog's KB section:
 *   - no KB → no KB section at all;
 *   - the viewer IS the KB owner → the inline "Shareable on publish"
 *     toggle (optimistic flip through the same PATCH /api/kb/[id] route
 *     the /knowledge page's toggle uses — one fact, two surfaces), with
 *     the one-line explanation of what installers get. Turning it ON
 *     asks inline first (#627 — it discloses the corpus to future
 *     installers); turning it OFF stays one click;
 *   - a different owner → a read-only line NAMING them (server-derived
 *     `kbOwnerName` — ids never leave the server), per the pinned
 *     author==owner-only toggle contract.
 *
 * Panes: the publish form (also the EDIT-LISTING form when the listing
 * is live — #431: same fields, saving via PATCH on the publish
 * subresource, no unpublish pause), the published state (listing link +
 * Edit listing + the unpublish entry), and the unpublish confirm (copy
 * notes that installed copies keep their copy — nothing is deleted —
 * though their agents pause until republish; the listing just leaves
 * the catalog). Publish POST answers are handled per the route's
 * documented semantics: 201/200 close the dialog; 409 "already
 * published" switches to the published pane (the response names the
 * listing, so the author lands on the unpublish control); 409 state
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

import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicBuilderListing } from "@/lib/catalog/template-store";
import { authClient } from "@/lib/auth/auth-client";
import { useOrgs } from "@/lib/billing/use-orgs";
import {
  SHAREABLE_ON_PUBLISH_CONFIRM,
  shareableOnPublishQuestion,
} from "@/lib/agents/shareable-on-publish";
import { extractErrorMessage } from "@/components/builder/builder-config";
import { ModalShell } from "@/components/modal-shell";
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
  shareableOnPublish: boolean;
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
  | { kind: "ready"; listing: PublicBuilderListing | null };

type Pane = "form" | "published" | "confirm";

/** The card copy the publish form edits (the wire body's shape). */
interface PublishCard {
  name: string;
  tagline: string;
  description: string;
  icon: string;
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
  // The KB toggle's optimistic flip + revert-on-failure pair.
  const [toggling, setToggling] = useState(false);
  const [kbError, setKbError] = useState<string | null>(null);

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
      setState({ kind: "ready", listing });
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
        typeof (kb as AttachedKb).name === "string" &&
        typeof (kb as AttachedKb).shareableOnPublish === "boolean"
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
  const pane: Pane | null =
    !ready
      ? null
      : (paneOverride ??
        (listing?.isActive
          ? initialView === "unpublish"
            ? "confirm"
            : "published"
          : "form"));

  const retry = () => {
    setError(null);
    setKbError(null);
    void load();
    void loadKb();
  };

  /** The KB toggle — one optimistic flip, reverted on any failure. The
   *  SAME column the /knowledge page's toggle edits (PATCH /api/kb/[id]
   *  `shareableOnPublish`), so the two surfaces can't drift. */
  const toggleShareable = async (kb: AttachedKb) => {
    if (toggling) return;
    const next = !kb.shareableOnPublish;
    setToggling(true);
    setKbError(null);
    setKbState((prev) =>
      prev.kind === "ready" && prev.kb?.id === kb.id
        ? { ...prev, kb: { ...prev.kb, shareableOnPublish: next } }
        : prev,
    );
    const revert = () =>
      setKbState((prev) =>
        prev.kind === "ready" && prev.kb?.id === kb.id
          ? { ...prev, kb: { ...prev.kb, shareableOnPublish: kb.shareableOnPublish } }
          : prev,
      );
    try {
      const res = await fetch(`/api/kb/${kb.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareableOnPublish: next }),
      });
      if (res.status === 401) {
        revert();
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        revert();
        setKbError(
          extractErrorMessage(
            data,
            "Couldn't update the knowledge base's shareable setting — please try again.",
          ),
        );
        return;
      }
    } catch {
      revert();
      setKbError("Couldn't reach the server — please try again.");
    } finally {
      setToggling(false);
    }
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
        }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && isListing(data?.listing)) {
        // "Already published" names the existing listing — land the
        // author on the published pane, where the unpublish control is.
        setState({ kind: "ready", listing: data.listing });
        setPaneOverride("published");
        setError(
          extractErrorMessage(data, "This agent is already published."),
        );
        return;
      }
      if (!res.ok) {
        setError(extractErrorMessage(data, `Publish failed (${res.status})`));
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
      setState({ kind: "ready", listing: unpublished });
      // Onto the re-publish form, prefilled from the stored card copy —
      // unpublish is the reversible switch, and the next click is a tweak
      // + republish.
      setPaneOverride("form");
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const busy = submitting || toggling;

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
  // listener detaches while a round-trip or the KB toggle is in flight,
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
      panelClassName="max-h-[90vh] w-full max-w-lg overflow-y-auto"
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
      ) : pane === "form" ? (
        <PublishFormPane
          key={listing?.id ?? "new"}
          agent={agent}
          listing={listing}
          editing={editing}
          authorName={authorName}
          orgName={orgName}
          kbState={kbState}
          kbError={kbError}
          currentUserId={currentUserId}
          submitting={submitting}
          error={error}
          initialFocusRef={formNameRef}
          onToggleShareable={toggleShareable}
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
          error={error}
          submitting={submitting}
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
  kbError,
  currentUserId,
  submitting,
  error,
  initialFocusRef,
  onToggleShareable,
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
  kbError: string | null;
  currentUserId: string | null;
  submitting: boolean;
  error: string | null;
  /** The dialog's initial-focus target — the form's first field (#503). */
  initialFocusRef: RefObject<HTMLInputElement | null>;
  onToggleShareable: (kb: AttachedKb) => void;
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
  });
  const update = (patch: Partial<PublishCard>) =>
    setCard((prev) => ({ ...prev, ...patch }));
  const ownerIsViewer = Boolean(
    kbState.kind === "ready" &&
      kbState.kb &&
      currentUserId &&
      kbState.kb.createdBy === currentUserId,
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(card);
      }}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        {editing ? "Edit listing" : "Publish to the catalog"}
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {editing ? (
          // #431: the copy is author-authored listing metadata, editable
          // while published — no unpublish, no pause for installers.
          "You’re editing the published listing’s card copy — your changes go live immediately, without unpublishing. Your agent’s configuration keeps live-tracking."
        ) : (
          <>
            Anyone browsing the catalog can install their own copy of this
            agent — it runs with their own API keys in their own workspace,
            isolated from yours. The recipe stays yours: installed copies
            are sealed, their configuration locked — and unpublishing the
            listing pauses them until you republish. The listing copy below
            is yours to author; your agent&apos;s configuration keeps
            live-tracking.
          </>
        )}
      </p>
      {!editing && (
        <p className="mt-2 text-xs font-medium text-zinc-600 dark:text-zinc-300">
          {attributionPreview(authorName, orgName)}
        </p>
      )}

      {error && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="mt-4 space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            Name<span className="ml-0.5 text-red-500">*</span>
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
            Tagline<span className="ml-0.5 text-red-500">*</span>
          </span>
          <input
            value={card.tagline}
            onChange={(e) => update({ tagline: e.target.value })}
            required
            maxLength={200}
            placeholder="One line that sells the agent"
            className={dialogInputClass()}
          />
          <span className="mt-1 block text-[11px] text-zinc-400">
            The card&apos;s one-line summary.
          </span>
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
          <span className="mt-1 block text-[11px] text-zinc-400">
            What the agent does. Line breaks render on the card.
          </span>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            Icon <span className="font-normal text-zinc-400">(optional)</span>
          </span>
          <input
            value={card.icon}
            onChange={(e) => update({ icon: e.target.value })}
            maxLength={8}
            placeholder="🌦️"
            className={dialogInputClass()}
          />
          <span className="mt-1 block text-[11px] text-zinc-400">
            One emoji — the card falls back to the first letter without one.
          </span>
        </label>
      </div>

      <KbSection
        kbState={kbState}
        kbError={kbError}
        ownerIsViewer={ownerIsViewer}
        submitting={submitting}
        onToggle={onToggleShareable}
        onRetry={onRetryKb}
      />

      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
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

/** The KB section — only when the agent has a knowledge base attached. */
function KbSection({
  kbState,
  kbError,
  ownerIsViewer,
  submitting,
  onToggle,
  onRetry,
}: {
  kbState: KbSectionState;
  kbError: string | null;
  ownerIsViewer: boolean;
  submitting: boolean;
  onToggle: (kb: AttachedKb) => void;
  onRetry: () => void;
}) {
  // The inline ask (#627) — enabling discloses the corpus to future
  // installers, so the switch waits here; disabling stays one click.
  const [confirming, setConfirming] = useState(false);
  if (kbState.kind === "loading") return null;
  if (kbState.kind === "error") {
    return (
      <div className="mt-4 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-700">
        <p className="text-xs text-red-700 dark:text-red-300">{kbState.error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-1 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          Retry
        </button>
      </div>
    );
  }
  const kb = kbState.kb;
  if (!kb) return null; // No KB attached → no KB section at all.
  if (!ownerIsViewer) {
    // The pinned contract: the inline toggle is the OWNER's control. A
    // different owner sees the read-only line naming them (server-derived
    // display name; the legacy no-owner fallback mirrors the KB page's).
    const owner = kbOwnerFallback(kb, kbState.kbOwnerName);
    return (
      <div className="mt-4 rounded-lg border border-zinc-200 px-3 py-2.5 dark:border-zinc-700">
        <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
          Knowledge base &ldquo;{kb.name}&rdquo; is owned by {owner} — they
          decide whether its documents install with your agent.
        </p>
      </div>
    );
  }
  return (
    <div className="mt-4 rounded-lg border border-zinc-200 px-3 py-2.5 dark:border-zinc-700">
      <label className="flex items-start gap-2.5">
        <input
          type="checkbox"
          role="switch"
          checked={kb.shareableOnPublish}
          disabled={submitting}
          onChange={() => {
            if (kb.shareableOnPublish) {
              onToggle(kb);
              return;
            }
            setConfirming(true);
          }}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-zinc-300 text-blue-600 dark:border-zinc-600"
          aria-label="Shareable on publish"
        />
        <span className="min-w-0">
          <span className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            Shareable on publish
          </span>
          <span className="mt-0.5 block text-[11px] text-zinc-500 dark:text-zinc-400">
            On: installers get a copy of these documents. Off: installers
            get an empty knowledge base to fill with their own.
          </span>
        </span>
      </label>
      {/* The ask appears inline (the dialog already owns the page's one
          modal — useDialogFocus forbids co-mounted traps): the switch
          stays OFF, no PATCH fires until Share on publish. */}
      {confirming && !kb.shareableOnPublish && (
        <div
          role="group"
          aria-label="Confirm shareable on publish"
          className="mt-3 rounded-md border border-blue-200 bg-blue-50 px-3 py-2.5 dark:border-blue-900 dark:bg-blue-950"
        >
          <p className="text-[11px] text-zinc-700 dark:text-zinc-300">
            {shareableOnPublishQuestion(kb.name)}
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={submitting}
              className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirming(false);
                onToggle(kb);
              }}
              disabled={submitting}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {SHAREABLE_ON_PUBLISH_CONFIRM}
            </button>
          </div>
        </div>
      )}
      {kbError && (
        <p className="mt-2 text-[11px] text-red-600 dark:text-red-400" role="alert">
          {kbError}
        </p>
      )}
    </div>
  );
}

/** The read-only owner line's name, null-safe (legacy no-owner rows and
 *  unresolvable names — same fallback family as the KB page's owner cell). */
function kbOwnerFallback(kb: AttachedKb, kbOwnerName: string | null): string {
  if (!kb.createdBy) return "org admins";
  return kbOwnerName ?? "another member";
}

function attributionPreview(
  authorName: string | null,
  orgName: string | null,
): string {
  return `by ${authorName ?? "you"}${orgName ? ` · ${orgName}` : ""}`;
}

function PublishedPane({
  listing,
  error,
  submitting,
  onEdit,
  onUnpublish,
  onClose,
}: {
  listing: PublicBuilderListing;
  error: string | null;
  submitting: boolean;
  /** Opens the edit-listing form (#431) — the card copy is author-
   *  authored listing metadata, editable while published. */
  onEdit: () => void;
  onUnpublish: () => void;
  onClose: () => void;
}) {
  return (
    <div>
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        Published
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        &ldquo;{listing.name}&rdquo; is live in the catalog at{" "}
        <span className="font-mono text-xs">/catalog#{listing.slug}</span>.
        Workspaces that install it get their own copy — it runs with their
        own API keys. The recipe stays yours: installers can&apos;t edit
        it.
      </p>
      {error && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Close
        </button>
        <a
          href={`/catalog#${listing.slug}`}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          View listing
        </a>
        <button
          type="button"
          onClick={onEdit}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Edit listing
        </button>
        <button
          type="button"
          onClick={onUnpublish}
          disabled={submitting}
          className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-700 disabled:opacity-50 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200"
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

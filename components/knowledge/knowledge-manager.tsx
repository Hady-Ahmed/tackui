"use client";

/**
 * KnowledgeManager — the /knowledge page's surface (the batch's
 * KB-first-class wrap-up). Knowledge bases are resources in their own
 * right: created, renamed, deleted, and curated HERE, solo — never in
 * the agent form (the builder form's Knowledge section is a picker plus
 * a live view that links out to this page).
 *
 * Three sub-surfaces, one file:
 * - the org list (GET /api/kb) with per-KB doc + used-by counts, filled
 *   in lazily from the detail endpoint and degraded PER ROW (a count
 *   that can't be read renders "—" with a retry, never 0 — the
 *   fail-closed posture the detail route itself pins);
 * - the create form (name required; the creator becomes the owner
 *   server-side) and per-row rename;
 * - the delete-confirm dialog listing every attached agent (the detail
 *   endpoint's used-by list), fetched fresh at open time — the cascade
 *   itself re-scans server-side and is the authoritative truth;
 * - the curation panel: the doc list, the upload form, and
 *   per-doc delete, addressed to the KB's OWN content routes. Owner +
 *   org admins mutate; other org members read (a read-only panel with
 *   a one-line explanation — the same pinned matrix the routes
 *   enforce).
 *
 * Empty KBs are legal and manageable — a KB may exist before any
 * attachment and before any document lands.
 *
 * The authz rendering is derived client-side from the same inputs the
 * routes gate on: `createdBy === viewer || canManageAgents` (a legacy
 * backfilled row with no recorded owner is admin-curated only). The
 * buttons are HIDDEN for non-curators — consistent with the /agents
 * page's per-row gates — and every mutation still treats a 403/404 as
 * a possible stale render: the error surfaces AND the list re-fetches,
 * so a revoked role or a concurrently deleted row heals the view
 * instead of leaving a dead button.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ExpandableText } from "@/components/expandable-text";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  SHAREABLE_ON_PUBLISH_CONFIRM,
  SHAREABLE_ON_PUBLISH_CONFIRMING,
  shareableOnPublishDialogLabel,
  shareableOnPublishQuestion,
} from "@/lib/agents/shareable-on-publish";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";
import { KnowledgeAgentActions } from "./knowledge-agent-actions";
import {
  buildKnowledgeUploadForm,
  extractErrorMessage,
  hasKbEmbeddingKeyMissingCode,
  hasProcessingDocs,
  KNOWLEDGE_FAILED_HINT,
  KNOWLEDGE_FILE_ACCEPT,
  KNOWLEDGE_FILE_TYPE_HINT,
  KNOWLEDGE_MAX_UPLOAD_BYTES,
  KNOWLEDGE_POLL_MS,
  KNOWLEDGE_URL_HINT,
  knowledgeDateLabel,
  knowledgeFileError,
  knowledgeListEmptyCopy,
  knowledgeSizeLabel,
  knowledgeStatusChip,
  knowledgeTextError,
  knowledgeUrlError,
  parseKnowledgeChunkFields,
  type KnowledgeChunkParse,
  type KnowledgeDocRow,
  type KnowledgeUploadSource,
} from "@/components/builder/builder-config";

/** One KB row as the list route delivers it (a full `KbEntry`; the type
 *  names only what the UI reads — same discipline as the picker's
 *  KnowledgeBaseSummary). */
interface KbRow {
  id: string;
  name: string;
  storageKey: string;
  /** The member who created/owns the KB. Absent on legacy backfilled
   *  rows — admin-curated only. */
  createdBy?: string;
  /**
   * Owner-controlled shareability for the publish flow (#414): when on,
   * catalog installs of a builder agent using this KB carry a COPY of
   * its documents; when off (the default — new KBs share nothing), the
   * install creates an empty KB. Flippable here by the owner + org
   * admins (the same predicate the PATCH route enforces); the publish
   * dialog's inline toggle edits the SAME column.
   */
  shareableOnPublish: boolean;
  createdAt: string;
  updatedAt: string;
}

/** One agent attached to a KB (the detail endpoint's used-by mapping). */
interface KbUsedByAgent {
  id: string;
  name: string;
}

/** Per-row count state — the lazy detail fill. `loading` renders "…";
 *  `error` renders "—" with a per-row retry (NEVER a 0 — a count that
 *  can't be read must not understate usage); `ok` carries both counts —
 *  non-optional: a reached-but-unset count would render as the false 0
 *  the fail-closed design forbids. */
type KbCounts =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ok"; docCount: number; usedBy: KbUsedByAgent[] };

/** The error copy for a 2xx detail response whose body isn't the detail
 *  answer (fail-closed — zeros would read as "no documents, no
 *  agents", a confident false claim). */
const KB_COUNTS_MALFORMED_ERROR =
  "Couldn't read the knowledge base's counts — try again shortly.";

export function KnowledgeManager({
  currentUserId,
  canManage,
  onUnauthorized,
}: {
  /** The viewer's user id — the owner half of the curation gate. */
  currentUserId: string | null;
  /** canManageAgents — the admin half (platform admins + org
   *  owners/admins). */
  canManage: boolean;
  /** Fired when any fetch answers 401 — the page redirects to /login
   *  (retrying here would fail forever; same contract as /agents). */
  onUnauthorized: () => void;
}) {
  const [kbs, setKbs] = useState<KbRow[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<string, KbCounts>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  /** The row being renamed inline (its input value rides in renameName). */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameName, setRenameName] = useState("");
  const [renaming, setRenaming] = useState(false);
  /** Row-level action errors (rename, shareable toggle) — rendered under
   *  the list. */
  const [actionError, setActionError] = useState<string | null>(null);
  /** The KB whose shareable toggle is mid-PATCH (one at a time — a second
   *  flip of the same row during flight would race the revert). */
  const [shareableBusyId, setShareableBusyId] = useState<string | null>(null);
  /** The KB whose "turn shareable ON" ask is open (#627). Enabling is
   *  a disclosure — future installers get a copy — so it asks first;
   *  disabling stops future copies and stays one click. */
  const [pendingShareableKb, setPendingShareableKb] = useState<KbRow | null>(null);
  /** The KB whose curation panel is open (null = closed). */
  const [openKbId, setOpenKbId] = useState<string | null>(null);
  const handledKbLink = useRef(false);
  /** The KB whose delete-confirm dialog is open. */
  const [deletingKb, setDeletingKb] = useState<KbRow | null>(null);

  /** The curation gate per row — the exact rule the routes enforce
   *  (resolveCuratedKb): the KB's owner, or canManageAgents. A legacy
   *  row with no recorded owner falls through to admin-only. */
  const canCurate = useCallback(
    (kb: KbRow) => kb.createdBy === currentUserId || canManage,
    [currentUserId, canManage],
  );

  const fetchKbs = useCallback(async () => {
    try {
      const res = await fetch("/api/kb");
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // A failed list fetch must not render as "No knowledge bases
        // yet" — that's a confident false claim. The error pane below
        // offers a retry.
        setListError(
          extractErrorMessage(data, `Failed to load the knowledge bases (${res.status})`),
        );
        return;
      }
      if (!Array.isArray(data)) {
        setListError("Couldn't read the knowledge-base list — try again shortly.");
        return;
      }
      const rows = data as KbRow[];
      setKbs(rows);
      if (!handledKbLink.current) {
        handledKbLink.current = true;
        const requested = new URLSearchParams(window.location.search).get("kb");
        if (requested && rows.some((kb) => kb.id === requested)) setOpenKbId(requested);
      }
      setListError(null);
    } catch {
      setListError("Couldn't reach the server — please try again.");
    }
  }, [onUnauthorized]);

  const fetchRef = useRef(fetchKbs);
  useEffect(() => {
    fetchRef.current = fetchKbs;
  }, [fetchKbs]);

  useEffect(() => {
    fetchRef.current();
  }, []);

  /**
   * The lazy counts fill — one detail GET per KB, fired in parallel for
   * the rows that lack an entry. The list renders immediately from
   * GET /api/kb (cheap, picker-compatible); the counts arrive after.
   * Each detail costs 1 doc-list read + the used-by ref scan (one
   * config read per knowledge-enabled builder agent), so the page pays
   * N×(1+A) service reads per visit — acceptable for a management page
   * with a handful of KBs, and deliberately NOT moved into the list
   * route: the builder form's picker consumes GET /api/kb on every
   * agent edit and must never trigger the scan.
   */
  const loadCounts = useCallback(
    async (targets: KbRow[]) => {
      await Promise.all(
        targets.map(async (kb) => {
          setCounts((prev) => ({ ...prev, [kb.id]: { status: "loading" } }));
          try {
            const res = await fetch(`/api/kb/${kb.id}`);
            if (res.status === 401) {
              onUnauthorized();
              return;
            }
            const data = (await res.json().catch(() => ({}))) as unknown;
            if (!res.ok) {
              setCounts((prev) => ({
                ...prev,
                [kb.id]: {
                  status: "error",
                  error: extractErrorMessage(
                    data,
                    `Failed to load the counts (${res.status})`,
                  ),
                },
              }));
              return;
            }
            // Fail-closed shape guard: a 2xx body that isn't the detail
            // answer is an error posture, never zeros (#295's posture,
            // applied to counts).
            const body = data as { docs?: unknown; usedBy?: unknown };
            const docsRaw = body?.docs;
            const usedByRaw = body?.usedBy;
            if (!Array.isArray(docsRaw) || !Array.isArray(usedByRaw) || !usedByRaw.every((agent) =>
              typeof agent?.id === "string" && typeof agent?.name === "string",
            )) {
              setCounts((prev) => ({
                ...prev,
                [kb.id]: { status: "error", error: KB_COUNTS_MALFORMED_ERROR },
              }));
              return;
            }
            setCounts((prev) => ({
              ...prev,
              [kb.id]: {
                status: "ok",
                docCount: docsRaw.length,
                usedBy: usedByRaw as KbUsedByAgent[],
              },
            }));
          } catch {
            setCounts((prev) => ({
              ...prev,
              [kb.id]: {
                status: "error",
                error: "Couldn't reach the server — try again shortly.",
              },
            }));
          }
        }),
      );
    },
    [onUnauthorized],
  );

  // Fill counts for rows that lack an entry (initial load and newly
  // created rows; existing entries — including per-row errors — are
  // never silently re-fired; the retry affordance owns those).
  useEffect(() => {
    if (!kbs) return;
    const pending = kbs.filter((kb) => counts[kb.id] === undefined);
    if (pending.length > 0) void loadCounts(pending);
  }, [kbs, counts, loadCounts]);

  const retryCounts = (kb: KbRow) => {
    void loadCounts([kb]);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = createName.trim();
    if (!name) {
      setCreateError("Name the knowledge base first.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const res = await fetch("/api/kb", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setCreateError(
          extractErrorMessage(data, `Couldn't create the knowledge base (${res.status})`),
        );
        return;
      }
      if (typeof data.id !== "string") {
        setCreateError("Couldn't open the new knowledge base. Reload the list to find it.");
        return;
      }
      const created = data as KbRow;
      setKbs((prev) => [...(prev ?? []).filter((kb) => kb.id !== created.id), created]);
      setOpenKbId(created.id);
      setCreateName("");
      setCreateOpen(false);
      await fetchKbs();
    } catch {
      setCreateError("Couldn't reach the server — please try again.");
    } finally {
      setCreating(false);
    }
  };

  const startRename = (kb: KbRow) => {
    setRenamingId(kb.id);
    setRenameName(kb.name);
    setActionError(null);
  };

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingId) return;
    const name = renameName.trim();
    if (!name) {
      setActionError("The name can't be empty.");
      return;
    }
    setRenaming(true);
    try {
      const res = await fetch(`/api/kb/${renamingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setActionError(extractErrorMessage(data, `Rename failed (${res.status})`));
        // A 403/404 after a stale render (a revoked role, a row deleted
        // elsewhere) — surface the error AND refresh, so the dead
        // button heals instead of persisting.
        if (res.status === 403 || res.status === 404) void fetchKbs();
        return;
      }
      setRenamingId(null);
      await fetchKbs();
    } catch {
      setActionError("Couldn't reach the server — please try again.");
    } finally {
      setRenaming(false);
    }
  };

  /**
   * The row's shareable-on-publish toggle (#414) — owner + org admins
   * only (canCurate, the same predicate the PATCH route's
   * resolveCuratedKb enforces). Optimistic: the row flips immediately,
   * reverted on ANY failure (the toggle is a promise the server hasn't
   * accepted yet until the 200 lands). 403/404 after a stale render —
   * revoked role, cascade-deleted row — heal via the list re-fetch
   * (same as the rename handler).
   */
  const toggleShareable = async (kb: KbRow) => {
    if (shareableBusyId) return;
    const next = !kb.shareableOnPublish;
    setShareableBusyId(kb.id);
    setActionError(null);
    setKbs((prev) =>
      prev
        ? prev.map((k) =>
            k.id === kb.id ? { ...k, shareableOnPublish: next } : k,
          )
        : prev,
    );
    const revert = () =>
      setKbs((prev) =>
        prev
          ? prev.map((k) =>
              k.id === kb.id
                ? { ...k, shareableOnPublish: kb.shareableOnPublish }
                : k,
            )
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
        setActionError(
          extractErrorMessage(
            data,
            `Couldn't update the shareable setting (${res.status})`,
          ),
        );
        if (res.status === 403 || res.status === 404) void fetchKbs();
        return;
      }
    } catch {
      revert();
      setActionError("Couldn't reach the server — please try again.");
    } finally {
      setShareableBusyId(null);
    }
  };

  /** The switch's entry point (#627): ON is the disclosure direction and
   *  opens the ask; OFF stops future copies and flips immediately. */
  const requestShareableToggle = (kb: KbRow) => {
    if (shareableBusyId) return;
    if (kb.shareableOnPublish) {
      void toggleShareable(kb);
      return;
    }
    setActionError(null);
    setPendingShareableKb(kb);
  };

  /** The ask's confirm (#627) — hands the captured row to the optimistic
   *  toggle, then closes. A failed PATCH still closes: the revert and the
   *  error under the list are the toggle's existing contract. */
  const confirmShareable = async () => {
    const kb = pendingShareableKb;
    if (!kb) return;
    await toggleShareable(kb);
    setPendingShareableKb(null);
  };

  /** The delete dialog succeeded — the row is gone (the cascade ran).
   *  Drop its state and refresh; an open curation panel for it closes. */
  const handleDeleted = async (kbId: string) => {
    setDeletingKb(null);
    setCounts((prev) => {
      const next = { ...prev };
      delete next[kbId];
      return next;
    });
    if (openKbId === kbId) setOpenKbId(null);
    await fetchKbs();
  };

  /** A mutation answered 403/404 — the viewer's own render is stale
   *  (role revoked / row deleted elsewhere). The list re-fetch is the
   *  heal; the error itself is surfaced by the caller. */
  const handleAuthzStale = useCallback(() => {
    void fetchKbs();
  }, [fetchKbs]);

  /** The curation panel landed documents — invalidate the row's counts
   *  so the effect re-fires the (cheap for one row) detail fetch. */
  const handleDocsChanged = useCallback((kbId: string) => {
    setCounts((prev) => {
      const next = { ...prev };
      delete next[kbId];
      return next;
    });
  }, []);

  const openKb = kbs?.find((kb) => kb.id === openKbId) ?? null;
  const openDetails = openKb ? counts[openKb.id] : undefined;

  return (
    <div>
      {createOpen ? (
        <form
          onSubmit={handleCreate}
          className="mb-6 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950"
        >
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
            New knowledge base
          </h2>
          <div className="mt-3 flex flex-wrap items-start gap-2">
            <label className="min-w-0 flex-1">
              <span className="sr-only">Name</span>
              <input
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                maxLength={100}
                required
                placeholder="Team handbook"
                aria-label="Knowledge base name"
                className={inputClass()}
              />
            </label>
            <button
              type="submit"
              disabled={creating}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {creating ? "Creating…" : "Create"}
            </button>
            <button
              type="button"
              onClick={() => {
                setCreateOpen(false);
                setCreateError(null);
              }}
              className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
          </div>
          {createError && (
            <p className="mt-2 text-xs text-red-600 dark:text-red-400">{createError}</p>
          )}
        </form>
      ) : null}

      {openKb && (
        <div className="mb-6">
          <KbCurationPanel
            key={openKb.id}
            kb={openKb}
            canCurate={canCurate(openKb)}
            onUnauthorized={onUnauthorized}
            onDocsChanged={handleDocsChanged}
            onAuthzStale={handleAuthzStale}
            onClose={() => setOpenKbId(null)}
            agentActions={(
              <KnowledgeAgentActions
                kb={openKb}
                agents={openDetails?.status === "ok" ? openDetails.usedBy : undefined}
                useError={openDetails?.status === "error"}
                currentUserId={currentUserId}
                onUnauthorized={onUnauthorized}
                onAttached={(previousKbId) => {
                  handleDocsChanged(openKb.id);
                  if (previousKbId && previousKbId !== openKb.id) handleDocsChanged(previousKbId);
                }}
                onRetry={() => retryCounts(openKb)}
              />
            )}
          />
        </div>
      )}

      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-400">
          {/* The count only renders once loading resolved — "(0)" during
              the fetch reads as data loss on slow connections. */}
          {kbs === null ? "Knowledge bases" : `Knowledge bases (${kbs.length})`}
        </h2>
        {!createOpen && (
          <button
            type="button"
            onClick={() => {
              setCreateOpen(true);
              setActionError(null);
            }}
            className="shrink-0 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            + New knowledge base
          </button>
        )}
      </div>

      {actionError && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {actionError}
        </div>
      )}

      {kbs === null && !listError ? (
        <p className="text-sm text-zinc-400">Loading…</p>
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
      ) : kbs !== null && kbs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-200 px-6 py-8 text-center dark:border-zinc-800">
          <p className="text-sm text-zinc-400">
            No knowledge bases yet — create one to give your builder agents
            searchable documents.
          </p>
        </div>
      ) : kbs ? (
        <ul className="space-y-3">
          {kbs.map((kb) => {
            const kbCounts = counts[kb.id];
            const curatable = canCurate(kb);
            return (
              <li
                key={kb.id}
                className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950"
              >
                <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between md:gap-4">
                  <div className="min-w-0">
                    {renamingId === kb.id ? (
                      <form onSubmit={handleRename} className="flex flex-wrap items-center gap-2">
                        <label className="min-w-0 flex-1">
                          <span className="sr-only">Name</span>
                          <input
                            value={renameName}
                            onChange={(e) => setRenameName(e.target.value)}
                            maxLength={100}
                            required
                            aria-label="Knowledge base name"
                            className={inputClass()}
                          />
                        </label>
                        <button
                          type="submit"
                          disabled={renaming}
                          className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                        >
                          {renaming ? "Saving…" : "Save"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenamingId(null)}
                          className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <p className="font-medium text-zinc-900 dark:text-zinc-50">{kb.name}</p>
                    )}
                    <p
                      className="mt-1 text-xs text-zinc-500 dark:text-zinc-400"
                      title={kb.createdBy ?? undefined}
                    >
                      {ownerLabel(kb, currentUserId)}
                      {" · Created "}
                      {new Date(kb.createdAt).toLocaleDateString()}
                      {/* The counts live on the meta line (#623) — inside the
                          right-hand action cluster they made that cluster too
                          wide to sit beside the name, so it wrapped under the
                          row and split the actions across two lines. */}
                      {kbCounts !== undefined && (
                        <>
                          <span className="mx-1.5">·</span>
                          <span className="whitespace-nowrap">
                            <CountCell
                              counts={kbCounts}
                              render={(n) => (
                                <>
                                  {n.docCount} doc{n.docCount === 1 ? "" : "s"}
                                </>
                              )}
                              onRetry={() => retryCounts(kb)}
                            />
                          </span>
                          <span className="mx-1.5">·</span>
                          <span className="whitespace-nowrap">
                            <CountCell
                              counts={kbCounts}
                              render={(n) => (
                                <>
                                  used by {n.usedByCount} agent
                                  {n.usedByCount === 1 ? "" : "s"}
                                </>
                              )}
                              onRetry={() => retryCounts(kb)}
                            />
                          </span>
                        </>
                      )}
                    </p>
                  </div>
                  <div className="flex flex-col items-start gap-2 md:flex-row md:items-start md:justify-end md:gap-4">
                    <ShareableCell
                      kb={kb}
                      curatable={curatable}
                      busy={shareableBusyId === kb.id}
                      onToggle={() => requestShareableToggle(kb)}
                    />
                    {/* One nowrap group (#623) — Open/Rename/Delete are
                        individual flex children no more; no ancestor wrap
                        can split them across lines. */}
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setOpenKbId(openKbId === kb.id ? null : kb.id)}
                        className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        aria-expanded={openKbId === kb.id}
                      >
                        {openKbId === kb.id ? "Close" : "Open"}
                      </button>
                      {curatable && (
                        <>
                          <button
                            type="button"
                            onClick={() => startRename(kb)}
                            className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                          >
                            Rename
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setActionError(null);
                              setDeletingKb(kb);
                            }}
                            className="text-xs font-medium text-red-600 hover:underline dark:text-red-400"
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {deletingKb && (
        <KbDeleteDialog
          kb={deletingKb}
          onUnauthorized={onUnauthorized}
          onAuthzStale={handleAuthzStale}
          onClose={() => setDeletingKb(null)}
          onDeleted={() => void handleDeleted(deletingKb.id)}
        />
      )}

      {/* Turning shareable ON is a disclosure (#627) — the ask names the
          consequence and the confirm is primary-toned, not a destructive
          red: nothing is deleted, the owner can turn it back off. */}
      {pendingShareableKb && (
        <ConfirmDialog
          label={shareableOnPublishDialogLabel(pendingShareableKb.name)}
          message={shareableOnPublishQuestion(pendingShareableKb.name)}
          confirmLabel={SHAREABLE_ON_PUBLISH_CONFIRM}
          confirmingLabel={SHAREABLE_ON_PUBLISH_CONFIRMING}
          tone="primary"
          busy={shareableBusyId !== null}
          onConfirm={() => void confirmShareable()}
          onCancel={() => setPendingShareableKb(null)}
        />
      )}
    </div>
  );
}

/** The owner cell — the ownership RELATION the client can actually see.
 *  The KB row records the owner's user id; org member names aren't
 *  resolvable client-side (the members roster is the admin members
 *  page's surface), so the column answers the question it exists for —
 *  "can I curate this?" — with the raw id as the hover tooltip. */
function ownerLabel(kb: KbRow, currentUserId: string | null): string {
  if (!kb.createdBy) return "No recorded owner — org admins manage it";
  return kb.createdBy === currentUserId
    ? "Owned by you"
    : "Owned by another member";
}

/**
 * The row's "Shareable on publish" cell (#414). Curatable viewers (the
 * KB's owner + org admins — canCurate, the PATCH route's own gate) get
 * the toggle; everyone else gets the read-only state (the fact is
 * public to the org — what an install would carry — the CONTROL isn't).
 * Default off: every KB shares nothing until its owner says so.
 */
function ShareableCell({
  kb,
  curatable,
  busy,
  onToggle,
}: {
  kb: KbRow;
  curatable: boolean;
  busy: boolean;
  onToggle: () => void;
}) {
  if (!curatable) {
    return (
      <span
        className="text-xs text-zinc-500 dark:text-zinc-400"
        title="Only the knowledge base's owner or org admins can change this."
      >
        <span className="mx-1.5">·</span>
        Shareable on publish: {kb.shareableOnPublish ? "On" : "Off"}
      </span>
    );
  }
  // The explanation is a VISIBLE hint line — tooltip-only text is
  // invisible on touch — carrying the same copy the publish dialog's
  // inline toggle shows (the two surfaces stay one fact). The switch
  // references it via aria-describedby; the id is per-row (kb.id is the
  // row's PK, unique in the list).
  const hintId = `shareable-hint-${kb.id}`;
  return (
    <span className="flex flex-col items-start gap-0.5">
      <label className="flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
        <input
          type="checkbox"
          role="switch"
          checked={kb.shareableOnPublish}
          disabled={busy}
          onChange={onToggle}
          aria-label={`Shareable on publish — ${kb.name}`}
          aria-describedby={hintId}
          className="h-3.5 w-3.5 shrink-0 rounded border-zinc-300 text-blue-600 disabled:opacity-50 dark:border-zinc-600"
        />
        Shareable on publish
      </label>
      <span
        id={hintId}
        className="max-w-72 text-[11px] text-zinc-500 dark:text-zinc-400"
      >
        On: installers get a copy of these documents. Off: installers get
        an empty knowledge base to fill with their own.
      </span>
    </span>
  );
}

/** One count cell — "…" while loading, the rendered value when read,
 *  and "—" with a retry and the VISIBLE failure copy on error (never a
 *  0: a count that can't be read must not understate usage — the detail
 *  route's own fail-closed posture, carried to the row). */
function CountCell({
  counts,
  render,
  onRetry,
}: {
  counts: KbCounts | undefined;
  render: (n: { docCount: number; usedByCount: number }) => React.ReactNode;
  onRetry: () => void;
}) {
  if (!counts || counts.status === "loading") return <span aria-label="Loading counts">…</span>;
  if (counts.status === "error") {
    // The failure copy is a VISIBLE hint line — tooltip-only text is
    // invisible on touch (#567) — mirroring ShareableCell's hint-line
    // idiom: same text scale, hint below the control. inline-flex (not
    // ShareableCell's block-level flex) because both counts cells share
    // one inline flow with the "·" separator — block boxes here would
    // strand it on its own line. The hint renders only in this branch,
    // so non-error rows keep their single-line height.
    return (
      <span className="inline-flex flex-col items-start gap-0.5">
        <span className="whitespace-nowrap">
          —{" "}
          <button
            type="button"
            onClick={onRetry}
            className="text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-blue-400"
          >
            retry
          </button>
        </span>
        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{counts.error}</span>
      </span>
    );
  }
  return (
    <span>
      {render({
        docCount: counts.docCount,
        usedByCount: counts.usedBy.length,
      })}
    </span>
  );
}

/* ---------------------------------------------------------------------- */
/* The curation panel — one KB's doc list + uploads, standalone.          */
/*                                                                        */
/* Mirrors the builder form's live view (upload rows, Advanced chunk      */
/* disclosure, status chips, polling, delete confirm) WITHOUT extracting  */
/* shared components from the form — the pure helpers in                  */
/* builder-config.ts are reused; the JSX is page-local. Owner + org       */
/* admins mutate; other org members get the read-only list.               */
/* ---------------------------------------------------------------------- */

function KbCurationPanel({
  kb,
  canCurate,
  onUnauthorized,
  onDocsChanged,
  onAuthzStale,
  onClose,
  agentActions,
}: {
  kb: KbRow;
  canCurate: boolean;
  onUnauthorized: () => void;
  /** Landed documents changed the corpus — the parent invalidates the
   *  row's lazy counts. */
  onDocsChanged: (kbId: string) => void;
  /** A mutation answered 403/404 — the parent re-fetches the list so a
   *  stale render heals. */
  onAuthzStale: () => void;
  onClose: () => void;
  agentActions: ReactNode;
}) {
  const [docs, setDocs] = useState<KnowledgeDocRow[] | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [actionError, setActionErrorState] = useState<string | null>(null);
  const [actionErrorNeedsKeyLink, setActionErrorNeedsKeyLinkState] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // The styled doc-delete confirm's pending target (#518) — the whole
  // row captured at ask time (the copy names the document); null = no
  // ask open.
  const [pendingDocDelete, setPendingDocDelete] = useState<KnowledgeDocRow | null>(null);
  const [addingDocs, setAddingDocs] = useState(false);
  const [uploadSource, setUploadSource] = useState<KnowledgeUploadSource["kind"]>("file");
  const [keyStatus, setKeyStatus] = useState<
    { kind: "loading" | "disabled" | "error" }
    | { kind: "ready" | "missing"; label: string }
  >({ kind: "loading" });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const addDocsRef = useRef<HTMLButtonElement>(null);
  const [pasteName, setPasteName] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [url, setUrl] = useState("");
  const [chunkSizeText, setChunkSizeText] = useState("");
  const [chunkOverlapText, setChunkOverlapText] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const checkKey = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch("/api/knowledge/config?includeKey=1", { signal });
      if (signal?.aborted) return;
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) throw new Error("Could not check the embedding key");
      const data = await res.json();
      if (signal?.aborted) return;
      if (data.enabled === false) {
        setKeyStatus({ kind: "disabled" });
      } else if (typeof data.key?.label === "string" && typeof data.key.connected === "boolean") {
        setKeyStatus({ kind: data.key.connected ? "ready" : "missing", label: data.key.label });
      } else {
        setKeyStatus({ kind: "error" });
      }
    } catch {
      if (!signal?.aborted) setKeyStatus({ kind: "error" });
    }
  }, [onUnauthorized]);

  useEffect(() => {
    if (!canCurate) return;
    const controller = new AbortController();
    async function load() {
      await checkKey(controller.signal);
    }
    void load();
    return () => controller.abort();
  }, [canCurate, checkKey]);

  const closeUpload = () => {
    setAddingDocs(false);
    addDocsRef.current?.focus();
  };

  /** Every action error flows through here so the "Manage keys →" flag
   *  can only ride the error that earned it: the upload's key-gate 400
   *  (its body carries the route's structured code). Any other error —
   *  client-side validation, a delete failure, a network blip — clears
   *  the flag, so the link never renders beside an unrelated message. */
  const setActionError = (message: string | null, needsKeyLink = false) => {
    setActionErrorState(message);
    setActionErrorNeedsKeyLinkState(needsKeyLink);
  };

  const loadDocs = useCallback(async (): Promise<KnowledgeDocRow[] | null> => {
    try {
      const res = await fetch(`/api/kb/${kb.id}/content`);
      if (res.status === 401) {
        onUnauthorized();
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDocsError(
          extractErrorMessage(data, `Failed to load the document list (${res.status})`),
        );
        return null;
      }
      const rows = Array.isArray(data) ? (data as KnowledgeDocRow[]) : [];
      setDocs(rows);
      setDocsError(null);
      return rows;
    } catch {
      setDocsError("Couldn't reach the server — try again shortly.");
      return null;
    }
  }, [kb.id, onUnauthorized]);

  useEffect(() => {
    // Wrapper indirection satisfies react-hooks/set-state-in-effect
    // (same pattern as the agents page's loaders).
    const load = async () => {
      await loadDocs();
    };
    void load();
  }, [loadDocs]);

  // Poll while any row is processing — agno ingests async (big PDFs
  // take seconds). Settled statuses (completed/partial/failed/null)
  // never re-arm the timer.
  const anyDocProcessing = docs ? hasProcessingDocs(docs) : false;
  useEffect(() => {
    if (!anyDocProcessing) return;
    let cancelled = false;
    const tick = async () => {
      await loadDocs();
    };
    void tick();
    const timer = setInterval(() => {
      if (!cancelled) void tick();
    }, KNOWLEDGE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [anyDocProcessing, loadDocs]);

  // One delayed re-fetch after a landed upload — the service writes the
  // contents row in its background task after the 202, so the immediate
  // load can lose that race; replaced (never stacked) by a rapid second
  // upload, cleared on unmount.
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void loadDocs();
    }, KNOWLEDGE_POLL_MS);
  }, [loadDocs]);
  useEffect(
    () => () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    },
    [],
  );

  /** One upload (file | text | url) → POST /api/kb/[id]/content. The
   *  actor's embedding key resolves server-side from their credentials —
   *  never in the browser's body. Returns whether it was accepted. The
   *  busy flag is the CALLER's: single-shot callers wrap this with
   *  setUploading(true)/false; the multi-file batch holds the flag
   *  across the whole loop (a per-file reset would flicker the inputs
   *  enabled between files). */
  const performUpload = async (
    source: KnowledgeUploadSource,
    chunk: KnowledgeChunkParse,
  ): Promise<boolean> => {
    setActionError(null);
    try {
      const body = buildKnowledgeUploadForm(
        source,
        chunk.ok ? { chunkSize: chunk.chunkSize, chunkOverlap: chunk.chunkOverlap } : undefined,
      );
      const res = await fetch(`/api/kb/${kb.id}/content`, { method: "POST", body });
      if (res.status === 401) {
        onUnauthorized();
        return false;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // The key-gate 400's structured code earns the banner its
        // "Manage keys →" link; every other status renders plain.
        setActionError(
          extractErrorMessage(data, `Upload failed (${res.status})`),
          hasKbEmbeddingKeyMissingCode(data),
        );
        // 403 = the viewer's curatable-ness changed (stale render);
        // 404 = the KB is gone. The parent's re-fetch heals the list.
        if (res.status === 403 || res.status === 404) onAuthzStale();
        return false;
      }
      return true;
    } catch {
      setActionError("Couldn't reach the server — please try again.");
      return false;
    }
  };

  /** Single-shot upload with the busy flag held for the one call. */
  const uploadDoc = async (
    source: KnowledgeUploadSource,
    chunk: KnowledgeChunkParse,
  ): Promise<boolean> => {
    setUploading(true);
    try {
      return await performUpload(source, chunk);
    } finally {
      setUploading(false);
    }
  };

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const picked = Array.from(files);
    for (const file of picked) {
      const problem = knowledgeFileError(file);
      if (problem) {
        setActionError(problem);
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }
    }
    const chunk = parseKnowledgeChunkFields(chunkSizeText, chunkOverlapText);
    if (!chunk.ok) {
      setActionError(chunk.error);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    let uploaded = 0;
    setUploading(true);
    try {
      for (const file of picked) {
        const ok = await performUpload({ kind: "file", file }, chunk);
        if (!ok) break; // the error is on screen; stop the batch there
        uploaded += 1;
      }
    } finally {
      setUploading(false);
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
    // Unconditional: a batch that stopped at file 3 of 5 still landed
    // files 1-2 — their rows must show even though the batch stopped.
    await loadDocs();
    onDocsChanged(kb.id);
    if (uploaded > 0) scheduleRefresh();
    if (uploaded === picked.length) closeUpload();
  };

  const handleText = async () => {
    const problem = knowledgeTextError(pasteText);
    if (problem) {
      setActionError(problem);
      return;
    }
    if (!pasteName.trim()) {
      setActionError("Name the document so it's findable in the list.");
      return;
    }
    const chunk = parseKnowledgeChunkFields(chunkSizeText, chunkOverlapText);
    if (!chunk.ok) {
      setActionError(chunk.error);
      return;
    }
    const ok = await uploadDoc(
      { kind: "text", text: pasteText.trim(), name: pasteName.trim() },
      chunk,
    );
    if (ok) {
      setPasteText("");
      setPasteName("");
      closeUpload();
      await loadDocs();
      onDocsChanged(kb.id);
      scheduleRefresh();
    }
  };

  const handleUrl = async () => {
    const problem = knowledgeUrlError(url);
    if (problem) {
      setActionError(problem);
      return;
    }
    const ok = await uploadDoc(
      { kind: "url", url: url.trim() },
      parseKnowledgeChunkFields("", ""),
    );
    if (ok) {
      setUrl("");
      closeUpload();
      await loadDocs();
      onDocsChanged(kb.id);
      scheduleRefresh();
    }
  };

  /**
   * The delete flow (#518), confirm separated from the attempt: the
   * row's Delete opens the styled confirm with the document captured at
   * ask time, instead of the native `confirm()`. The KB-addressed
   * DELETE is pure corpus curation (no config half to fail after
   * landing — docs/knowledge-bases.md; the service delete is
   * idempotent), so the re-fetched list is the truth either way. The
   * dialog stays up and locks while the round-trip is in flight, and
   * closes on any outcome — an error surfaces in the panel's inline
   * band behind the dismissed dialog.
   */
  const requestDocDelete = (doc: KnowledgeDocRow) => {
    setPendingDocDelete(doc);
  };

  const confirmDocDelete = async () => {
    if (!pendingDocDelete || deletingId !== null) return;
    const doc = pendingDocDelete;
    setDeletingId(doc.id);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/kb/${kb.id}/content/${encodeURIComponent(doc.id)}`,
        { method: "DELETE" },
      );
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setActionError(extractErrorMessage(data, `Delete failed (${res.status})`));
        if (res.status === 403 || res.status === 404) onAuthzStale();
      }
    } catch {
      setActionError("Couldn't reach the server — please try again.");
    } finally {
      setDeletingId(null);
      setPendingDocDelete(null);
      await loadDocs();
      onDocsChanged(kb.id);
    }
  };

  const cancelDocDelete = () => {
    if (deletingId === null) setPendingDocDelete(null);
  };

  const docsEmptyCopy = docs?.length === 0 ? "No documents yet." : knowledgeListEmptyCopy(docs, docsError);
  const uploadId = `kb-${kb.id}-upload`;
  const canAdd = keyStatus.kind === "ready" || keyStatus.kind === "error";

  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-6 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="break-words text-base font-semibold text-zinc-900 focus:outline-none dark:text-zinc-50"
          >
            {kb.name}
          </h2>
          {/* The storage key is support copy, not user-facing identity —
              its raw value rides the hover tooltip (#486); the subtitle
              shows the human info the list rows already carry. */}
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            {"Created "}
            {new Date(kb.createdAt).toLocaleDateString()}
            <span className="mx-1.5">·</span>
            <span
              className="cursor-help transition-colors hover:text-zinc-700 dark:hover:text-zinc-200"
              title={kb.storageKey}
            >
              Storage key
            </span>
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Close
        </button>
      </div>

      {!canCurate && (
        <p className="mb-4 text-xs text-zinc-500 dark:text-zinc-400">
          Only the knowledge base&apos;s owner and org admins can add or
          remove documents — you&apos;re viewing it read-only.
        </p>
      )}

      {actionError && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {actionError}
          {actionErrorNeedsKeyLink && (
            // The banner names what's missing; this closes the loop with
            // the fix — the same affordance the chat 402 banner uses. The
            // leading space rides the flag so plain errors render
            // byte-identical to before.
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
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Existing documents{docs ? ` (${docs.length})` : ""}
        </h3>
        {canCurate && (
          <button
            ref={addDocsRef}
            type="button"
            aria-expanded={addingDocs}
            aria-controls={uploadId}
            disabled={!canAdd || uploading}
            onClick={() => setAddingDocs(!addingDocs)}
            className="rounded-lg bg-zinc-900 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            {uploading ? "Uploading…" : "Add documents"}
          </button>
        )}
      </div>
      {canCurate && keyStatus.kind !== "ready" && keyStatus.kind !== "loading" && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-zinc-100 px-3 py-2.5 text-sm text-zinc-700 dark:bg-zinc-900 dark:text-zinc-200">
          {keyStatus.kind === "disabled" ? (
            <p>Document uploads are unavailable on this deployment.</p>
          ) : (
            <>
              <p>
                {keyStatus.kind === "missing"
                  ? `Connect your ${keyStatus.label} API key to add documents.`
                  : "Couldn’t check your API key. You can check again or try an upload."}
              </p>
              {keyStatus.kind === "missing" && (
                <Link
                  href="/app/credentials"
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium underline underline-offset-2 hover:opacity-80"
                >
                  Manage keys
                </Link>
              )}
              <button
                type="button"
                onClick={() => void checkKey()}
                className="font-medium underline underline-offset-2 hover:opacity-80"
              >
                Check again
              </button>
            </>
          )}
        </div>
      )}
      {docsError ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-900 dark:bg-red-950">
          <span className="text-xs text-red-700 dark:text-red-300">{docsError}</span>
          <button
            type="button"
            onClick={() => void loadDocs()}
            className="shrink-0 text-xs font-medium text-red-700 underline underline-offset-2 dark:text-red-300"
          >
            Retry
          </button>
        </div>
      ) : docsEmptyCopy ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{docsEmptyCopy}</p>
      ) : docs ? (
        <div className="space-y-1">
          {docs.map((doc) => (
            <DocRowView
              key={doc.id}
              doc={doc}
              canDelete={canCurate}
              deleting={deletingId === doc.id}
              onDelete={() => requestDocDelete(doc)}
            />
          ))}
        </div>
      ) : null}

      {canCurate && (
        <div id={uploadId} hidden={!addingDocs || !canAdd} className="mt-4">
          {addingDocs && canAdd && (
            <div className="space-y-4 rounded-lg border border-zinc-200 px-3 py-3 dark:border-zinc-700">
              <div role="group" aria-label="Document source" className="flex flex-wrap gap-1">
                {([
                  ["file", "Files"],
                  ["text", "Paste text"],
                  ["url", "Web page"],
                ] as const).map(([source, label]) => (
                  <button
                    key={source}
                    type="button"
                    aria-pressed={uploadSource === source}
                    disabled={uploading}
                    onClick={() => {
                      setUploadSource(source);
                      setActionError(null);
                    }}
                    className="rounded-md px-3 py-1.5 text-sm font-medium text-zinc-600 transition-colors hover:bg-zinc-100 aria-pressed:bg-zinc-200 aria-pressed:text-zinc-900 disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:aria-pressed:bg-zinc-800 dark:aria-pressed:text-white"
                  >
                    {label}
                  </button>
                ))}
              </div>
              {uploadSource === "file" && (
                <div className="space-y-1.5">
                  <label
                    className={`flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-zinc-300 px-3 py-3 text-xs text-zinc-600 transition-colors hover:border-zinc-400 hover:bg-zinc-50 focus-within:border-blue-500 dark:border-zinc-600 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 ${
                      uploading ? "pointer-events-none opacity-50" : ""
                    }`}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept={KNOWLEDGE_FILE_ACCEPT}
                      disabled={uploading}
                      onChange={(e) => void handleFiles(e.target.files)}
                      aria-label="Upload files"
                      className="sr-only"
                    />
                    <span>Choose files…</span>
                  </label>
                  <p className="text-[11px] text-zinc-400">{KNOWLEDGE_FILE_TYPE_HINT}</p>
                </div>
              )}
              {uploadSource === "text" && (
                <div className="space-y-1.5">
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
                  <button
                    type="button"
                    onClick={() => void handleText()}
                    disabled={uploading}
                    className="rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    Add text
                  </button>
                </div>
              )}
              {uploadSource === "url" && (
                <div className="space-y-1.5">
                  <div className="flex gap-2">
                    <input
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      placeholder="https://example.com/page"
                      aria-label="Page URL to add as a document"
                      className={inputClass()}
                    />
                    <button
                      type="button"
                      onClick={() => void handleUrl()}
                      disabled={uploading}
                      className="shrink-0 rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      Add URL
                    </button>
                  </div>
                  <p className="text-[11px] text-zinc-400">{KNOWLEDGE_URL_HINT}</p>
                </div>
              )}
              {uploadSource !== "url" && (
                <details className="text-xs text-zinc-500 dark:text-zinc-400">
                  <summary className="cursor-pointer select-none">
                    Advanced — chunk size and overlap
                  </summary>
                  <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                        Chunk size
                      </span>
                      <input
                        type="number"
                        min={1}
                        value={chunkSizeText}
                        onChange={(e) => setChunkSizeText(e.target.value)}
                        aria-label="Chunk size"
                        className={inputClass()}
                      />
                      <span className="mt-1 block text-[11px] text-zinc-400">
                        Leave blank for the default
                      </span>
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                        Chunk overlap
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={chunkOverlapText}
                        onChange={(e) => setChunkOverlapText(e.target.value)}
                        aria-label="Chunk overlap"
                        className={inputClass()}
                      />
                      <span className="mt-1 block text-[11px] text-zinc-400">
                        Leave blank for the default
                      </span>
                    </label>
                  </div>
                  <p className="mt-2">
                    Leave these blank to use the default settings for files and pasted text.
                  </p>
                </details>
              )}
            </div>
          )}
        </div>
      )}

      {agentActions}

      {/* The doc delete confirm (#518) — the shared styled dialog instead
          of the native `confirm()`: names the document and states what a
          DOC delete actually does (docs/knowledge-bases.md) — pure
          corpus curation; attached agents keep their config ref and
          keep working, they just stop seeing this document. The
          KB-level delete cascade's blast-radius copy is a DIFFERENT
          operation's ask (the KB row's Delete dialog above) and is
          never rendered here. */}
      {pendingDocDelete && (
        <ConfirmDialog
          label={`Delete "${pendingDocDelete.name}" from the knowledge base`}
          message={`Delete "${pendingDocDelete.name}" from this knowledge base? This cannot be undone. Agents attached to this knowledge base keep working — they just stop seeing this document.`}
          confirmLabel="Delete"
          confirmingLabel="Deleting…"
          busy={deletingId !== null}
          onConfirm={() => void confirmDocDelete()}
          onCancel={cancelDocDelete}
        />
      )}
    </div>
  );
}

/** One document row — name + status chip, description second line, size,
 *  upload date, delete-with-confirm. A failed row carries the captured
 *  failure reason plus the re-upload guidance (a re-upload creates a NEW
 *  row — there is no resume); a partial row carries agno's classified
 *  partial reason the same way. Mirrors the builder form's live view
 *  row via the shared pure helpers (chip/size/date mapping). */
function DocRowView({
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
        {/* Phones put the name on its own full-width line (#622): with every
            meta item `shrink-0`, a shared line collapsed the name to ~68px
            and `break-words` stacked it one fragment per line. `basis-full`
            claims the row below `sm`, `sm:basis-auto` restores the inline
            layout at desktop widths. */}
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
        <ExpandableText
          text={doc.description}
          lines={2}
          className="mt-1 text-xs text-zinc-500 dark:text-zinc-400"
        />
      ) : null}
      {doc.status === "failed" && (
        <div className="mt-1 space-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          {doc.statusMessage ? <p className="break-words">{doc.statusMessage}</p> : null}
          <p>{KNOWLEDGE_FAILED_HINT}</p>
        </div>
      )}
      {doc.status === "partial" && doc.statusMessage ? (
        <p className="mt-1 break-words text-[11px] text-zinc-500 dark:text-zinc-400">
          {doc.statusMessage}
        </p>
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------------- */
/* The delete-confirm dialog — lists the detail scan's agents,            */
/* states the cascade and the re-check guarantee, and only enables        */
/* Delete once the used-by list has loaded.                               */
/* ---------------------------------------------------------------------- */

function KbDeleteDialog({
  kb,
  onUnauthorized,
  onAuthzStale,
  onClose,
  onDeleted,
}: {
  kb: KbRow;
  onUnauthorized: () => void;
  /** The DELETE answered 403/404 (stale render) — the parent re-fetches
   *  the list behind the dialog. */
  onAuthzStale: () => void;
  onClose: () => void;
  onDeleted: () => void;
}) {
  // The used-by list is fetched FRESH at open time: the dialog lists the
  // detail scan's results, and agents can attach after the page loaded.
  // It re-fetches after a failed delete too — the displayed blast radius
  // must not drift between attempts. The cascade itself re-scans under
  // the attachment lock server-side — the dialog's guarantee copy leans
  // on that re-check; the scan makes the delete exact.
  const [usedBy, setUsedBy] = useState<KbUsedByAgent[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [docCount, setDocCount] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadUsedBy = useCallback(async () => {
    setUsedBy(null);
    setLoadError(null);
    try {
      const res = await fetch(`/api/kb/${kb.id}`);
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = (await res.json().catch(() => ({}))) as unknown;
      if (!res.ok) {
        // 404 on a member-readable detail is definitive: the KB was
        // deleted elsewhere while the stale row (and this dialog) sat
        // behind it — heal the list, not just the dialog.
        if (res.status === 404) onAuthzStale();
        setLoadError(
          extractErrorMessage(data, `Failed to load the usage (${res.status})`),
        );
        return;
      }
      const body = data as { docs?: unknown; usedBy?: unknown };
      const usedByRaw = body?.usedBy;
      const docsRaw = body?.docs;
      if (!Array.isArray(usedByRaw)) {
        setLoadError("Couldn't read the knowledge base's usage — try again shortly.");
        return;
      }
      setUsedBy(usedByRaw as KbUsedByAgent[]);
      setDocCount(Array.isArray(docsRaw) ? docsRaw.length : null);
    } catch {
      setLoadError("Couldn't reach the server — please try again.");
    }
  }, [kb.id, onUnauthorized, onAuthzStale]);

  useEffect(() => {
    const load = async () => {
      await loadUsedBy();
    };
    void load();
  }, [loadUsedBy]);

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(`/api/kb/${kb.id}`, { method: "DELETE" });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(extractErrorMessage(data, `Delete failed (${res.status})`));
        if (res.status === 403 || res.status === 404) onAuthzStale();
        // The pre-attempt used-by list may have drifted since it loaded
        // (agents attach/detach independently) — a failed attempt
        // re-checks it so the next decision reads the current blast
        // radius, not the open-time one. The fresh fetch re-gates Delete.
        void loadUsedBy();
        return;
      }
      onDeleted();
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setDeleting(false);
    }
  };

  // Focus management (#503, adopted #526) — the shared useDialogFocus on
  // the panel: this confirm opens on Cancel — the safe action, so Enter
  // can't fire the delete by accident. The footer Cancel renders in
  // every pane (loading, loaded, load-error), so one ref is the stable
  // target and the explicit focus lands there even in the load-error
  // pane, where Retry renders first. No resetKey: the confirm's natural
  // target is pane-invariant, and re-placing on the failed-delete
  // re-check would yank focus off the re-enabling Delete a keyboard
  // user is retrying. The trigger that opened the dialog keeps the
  // close-restore claim.
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, { initialFocus: () => cancelRef.current });

  return (
    <ModalShell
      label={`Delete ${kb.name}`}
      panelRef={panelRef}
      panelClassName="w-full max-w-md"
      onDismiss={deleting ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        Delete &ldquo;{kb.name}&rdquo;?
      </h2>

      {loadError ? (
        <div className="mt-3">
          <p className="text-sm text-red-700 dark:text-red-300">{loadError}</p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => void loadUsedBy()}
              className="rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 transition-colors hover:bg-red-100 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-900"
            >
              Retry
            </button>
          </div>
        </div>
      ) : usedBy === null ? (
        <p className="mt-3 text-sm text-zinc-500 dark:text-zinc-400">
          Checking which agents use it…
        </p>
      ) : (
        <>
          <p className="mt-3 text-sm text-zinc-600 dark:text-zinc-300">
            Deleting this knowledge base detaches every agent using it,
            permanently deletes{" "}
            {docCount === null
              ? "its documents"
              : docCount === 1
                ? "its 1 document"
                : `its ${docCount} documents`}
            , and removes the knowledge base itself. This cannot be
            undone. Every agent is re-checked at deletion time, so
            nothing that still uses this knowledge base is missed.
          </p>
          <div className="mt-3 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-700">
            <p className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
              Agents using it now ({usedBy.length})
            </p>
            {usedBy.length === 0 ? (
              <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                No agents are using it.
              </p>
            ) : (
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-zinc-600 dark:text-zinc-300">
                {usedBy.map((agent) => (
                  <li key={agent.id}>{agent.name}</li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}

      {error && (
        <p className="mt-3 text-sm text-red-700 dark:text-red-300">{error}</p>
      )}

      <div className="mt-4 flex justify-end gap-2">
        <button
          type="button"
          ref={cancelRef}
          onClick={onClose}
          disabled={deleting}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Cancel
        </button>
        <button
          type="button"
          // Deleting with the blast radius unknown (the used-by fetch
          // failed or is still in flight) defeats the confirm's
          // purpose — Delete stays disabled until the list resolves.
          disabled={deleting || usedBy === null}
          onClick={() => void handleDelete()}
          className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-50"
        >
          {deleting ? "Deleting…" : "Delete knowledge base"}
        </button>
      </div>
    </ModalShell>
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

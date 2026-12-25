"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { PublicAgent } from "@/lib/agents/agents.config";
import { extractErrorMessage } from "@/components/builder/builder-config";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";
import { McpSetupFields, mcpSetupSelections, setMcpSelection } from "@/components/mcp-setup-dialog";
import type { McpSelections, McpSetup } from "@/lib/connectors/mcp-contract";

/**
 * The sync-confirm dialog (#435) — the installer's one "Update available"
 * affordance on a /agents row for a builder install, opening from the
 * row's badge (server-stamped `builderUpdateAvailable`, #434). Shows the
 * STRUCTURAL delta the sync would pull (`builderUpdatePreview`, computed
 * server-side — no round-trip, no source-config read) and confirms into
 * `POST /api/agents/builder/[id]/sync` (#434).
 *
 * STRUCTURAL FACTS ONLY — the sealed-copies pin: the installer can never
 * read the recipe, so the dialog must not either. It renders the
 * preview's model old→new, tool names added/removed, the
 * "instructions updated" flag (never the text), the knowledge line (the
 * sync KEEPS the copy's own corpus and embedder), and the credential
 * needs the new tools bring — every one of them already visible at run
 * time in the chat transcript. Pinned by a test that asserts no
 * instruction content renders anywhere in the dialog.
 *
 * Wire contract: 200 closes with the parent's success toast ("Your copy
 * is up to date."); only the coded `AGENT_SYNC_CONFLICT` 409 is a state
 * race (a concurrent write won the version guard between opening the
 * dialog and confirming) → the issue's race copy; every OTHER 409 is a
 * state block with the route's own actionable copy (paused listing, the
 * author's model gone, no update available — and the #436 embedder
 * refusal, which rides this path verbatim) surfaced verbatim — both
 * with the button re-enabled (the #431 form pattern); 401 re-enters
 * auth (the publish dialog's convention); transport failures surface
 * the network copy.
 *
 * The merge checkbox (#436): unchecked by default, below the facts list,
 * visible only when `knowledgeMergeAvailable` (both snapshots carry a
 * knowledge contract). Checking it makes the confirm POST include
 * `{ mergeDocuments: true }`; unchecked, the POST stays body-less —
 * #434's wire shape unchanged. The dialog renders no new fact for the
 * merge itself (the facts list is the preview; the merge is an action).
 *
 * The confirm-time re-check (#463): the checkbox rides the dialog-open
 * listing snapshot (presence-only on both requirements snapshots) while
 * the route's embedder gate (#450) refuses on contract VERIFIABILITY, so
 * a checked confirm re-reads GET /api/agents first and refuses the
 * flagged POST locally when the fresh row no longer reports the merge —
 * this NARROWS the drift window (never closes it: the crash-window
 * sub-case can still reach the route, whose fail-closed 409 remains the
 * backstop, as do hand-built requests). A re-check whose own fetch
 * fails opens into the POST. A state-block 409 that does reach the
 * route with the flag set unchecks the box before surfacing the route's
 * copy verbatim — the visible retry converges instead of re-failing.
 * Either refusal (#470) also fires the optional `onRefresh` — the
 * parent refetches its rows fire-and-forget, without the success toast
 * (nothing synced), and re-renders this dialog from the FRESH row (the
 * page resolves the open dialog's row against the refetched list) — so
 * a checkbox that is no longer offered clears itself on the re-render.
 *
 * Focus is the shared useDialogFocus contract (#503): opens on Cancel —
 * the safe action, so Enter can't start the sync by accident (the sync
 * is a committed switch, not the default) — traps Tab while open, and
 * returns focus to the row badge that opened it on close. Escape and
 * the backdrop click share one dismissal — `onClose` — and lock
 * together while the sync round-trip is in flight (#527): the Escape
 * listener gates on the same submitting flag the overlay's onClick
 * reads.
 */
const SYNC_RACE_ERROR =
  "The author's agent changed since you opened this — review and try again.";

/**
 * The optional author-documents merge (#436): the checkbox's exact label —
 * adds-only by contract, default UNCHECKED (the corpus is the installer's
 * property; additions to it are opt-in per update even though they're
 * additive). Shown only when both sides carry knowledge contracts
 * (`knowledgeMergeAvailable` — no corpus on either side → no checkbox).
 */
const MERGE_LABEL =
  "Also add the author's new knowledge-base documents (adds only — never removes yours.)";

/**
 * The confirm-time re-check's refusal copy (#463): the checkbox rode the
 * dialog-open listing, and the fresh listing no longer offers the merge.
 * No flagged request was sent — nothing changed — so the box is
 * unchecked with this copy and the retry (one more confirm) syncs
 * without the merge.
 */
const MERGE_UNAVAILABLE_COPY =
  "The author's documents can no longer be merged into this update — nothing was changed. Confirm again to sync without them.";

/**
 * #463 — the confirm-time merge re-check: is the merge still on offer
 * according to the server's CURRENT row (the same annotate path the
 * checkbox's visibility was stamped from)? The dialog-open snapshot is
 * presence-only, while the sync route's embedder gate (#450) is
 * fail-closed on contract verifiability — a snapshot that drifted since
 * the dialog opened would otherwise turn a confirmed, flagged sync into
 * a refused one. A re-check whose OWN fetch fails (network, 5xx, an
 * expired session — anything non-ok or thrown) fails OPEN on purpose:
 * this is a freshness optimization, not a gate, and blocking a
 * confirmed sync on the re-check's transport would trade one papercut
 * for another — the route's fail-closed 409 remains the backstop. The
 * other half is fail-CLOSED on the body: a 200 row whose annotate no
 * longer stamps a preview reads as not-offered — the same predicate the
 * checkbox's visibility rode, just fresh. This narrows the drift window
 * for real users; it does not close it (the crash-window sub-case —
 * availability still true, contract unverifiable — can still reach the
 * route), and hand-built requests were always the route's problem.
 */
async function mergeStillOffered(agentId: string): Promise<boolean> {
  try {
    // The per-agent row runs the same annotate the org listing does
    // (app/api/agents/[id]/route.ts) — one-row payload, same signal.
    const fresh = await fetch(`/api/agents/${agentId}`);
    if (!fresh.ok) return true;
    const row = (await fresh.json()) as PublicAgent;
    return Boolean(row.builderUpdatePreview?.knowledgeMergeAvailable);
  } catch {
    return true;
  }
}

export function BuilderUpdateDialog({
  agent,
  onClose,
  onSynced,
  onRefresh,
  onUnauthorized,
  canManage = false,
}: {
  agent: PublicAgent;
  onClose: () => void;
  /** The sync landed — the parent refreshes the row and shows the toast. */
  onSynced: () => void;
  /** A refused merge confirm (#470) — the parent refetches its rows
   *  fire-and-forget, WITHOUT the success toast (nothing synced), so a
   *  checkbox that is no longer offered disappears on the re-render. */
  onRefresh?: () => void;
  onUnauthorized: () => void;
  canManage?: boolean;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mergeDocuments, setMergeDocuments] = useState(false);
  const [mcpSetup, setMcpSetup] = useState<McpSetup | null>(null);
  const [mcpSelections, setMcpSelections] = useState<McpSelections>([]);
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, { initialFocus: () => cancelButtonRef.current });

  // Escape = the backdrop's dismissal (#527): `onClose`, gated on the
  // same submitting flag the overlay's onClick reads — the listener
  // detaches while the sync round-trip is in flight, mirroring the
  // backdrop's `submitting ? undefined : onClose`. The focus hook owns
  // only Tab (it ignores every other key), so this window listener
  // composes with the trap rather than fighting it.
  useEffect(() => {
    if (submitting) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [submitting, onClose]);

  const preview = agent.builderUpdatePreview;

  async function sync() {
    setSubmitting(true);
    setError(null);
    try {
      // #463 — the confirm-time re-check, on the flagged path only (the
      // unchecked confirm keeps #434's single-POST shape). A refusal
      // here means NO request was sent: nothing changed, and the retry
      // is one confirm away.
      if (mergeDocuments && !(await mergeStillOffered(agent.id))) {
        // Uncheck so the visible retry converges (one more confirm runs
        // WITHOUT the merge instead of re-failing identically); the
        // dialog stays open for that retry. The parent's row still
        // reports the merge available, so ask it to refetch (#470,
        // fire-and-forget): a checkbox that is no longer offered
        // disappears on the re-render — if it is still offered, the
        // unchecked state plus this copy is the UX.
        setMergeDocuments(false);
        onRefresh?.();
        setError(MERGE_UNAVAILABLE_COPY);
        return;
      }
      // The flag rides the body ONLY when checked: the unchecked POST
      // keeps #434's body-less wire shape byte-for-byte (absent, not
      // false — an old route sees an unchanged request).
      const res = await fetch(`/api/agents/builder/${agent.id}/sync`, {
        method: "POST",
        ...(mergeDocuments || mcpSetup
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...(mergeDocuments && { mergeDocuments: true }),
                ...(mcpSetup && { mcpServers: mcpSelections }),
              }),
            }
          : {}),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === "MCP_SETUP_REQUIRED" && data.mcpSetup) {
          setMcpSetup(data.mcpSetup);
          setMcpSelections(mcpSetupSelections(data.mcpSetup));
          return;
        }
        // #463 — a state-block 409 that DID reach the route with the flag
        // set (the #450 embedder refusals ride this path): uncheck before
        // surfacing the route's copy so the visible retry converges —
        // one more confirm runs without the merge. Transient failures
        // keep the box: the race 409 and the 429/5xx copies ask the user
        // to retry the same request.
        if (
          mergeDocuments &&
          res.status === 409 &&
          data.code !== "AGENT_SYNC_CONFLICT"
        ) {
          setMergeDocuments(false);
          // The refused flagged sync leaves the parent's row stale too
          // (#470) — refetch fire-and-forget so the cleared box (and any
          // drifted badge/stamps) re-render from fresh state.
          onRefresh?.();
        }
        // Only the mid-air conflict (a concurrent write raced the sync)
        // gets the race copy — every other 409 is a STATE block with the
        // route's own actionable copy (paused listing, the author's model
        // gone, no update available), surfaced verbatim.
        setError(
          res.status === 409 && data.code === "AGENT_SYNC_CONFLICT"
            ? SYNC_RACE_ERROR
            : extractErrorMessage(
                data,
                "Couldn't sync this agent — please try again.",
              ),
        );
        return;
      }
      onSynced();
      onClose();
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <ModalShell
      label={`Update ${agent.name}`}
      panelRef={panelRef}
      panelClassName="max-h-[90vh] w-full max-w-md overflow-y-auto"
      onDismiss={submitting ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        The author updated this agent
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        Sync “{agent.name}” with the author&apos;s latest configuration.
      </p>

      {preview && (
        <ul className="mt-4 space-y-1.5 text-sm text-zinc-700 dark:text-zinc-300">
          {preview.instructionsUpdated && (
            <li>Instructions updated</li>
          )}
          {preview.modelFrom && preview.modelTo && (
            <li>
              Model updated: {preview.modelFrom} → {preview.modelTo}
            </li>
          )}
          {preview.toolsAdded.length > 0 && (
            <li>Adds tools: {preview.toolsAdded.join(", ")}</li>
          )}
          {preview.toolsRemoved.length > 0 && (
            <li>Removes tools: {preview.toolsRemoved.join(", ")}</li>
          )}
          {preview.connectorsChanged && <li>MCP server requirements changed</li>}
          {preview.knowledgeContractChanged && (
            <li>
              The author&apos;s agent uses a different knowledge setup — your
              copy keeps its own knowledge base and embedder.
            </li>
          )}
        </ul>
      )}

      {mcpSetup && (
        <div className="mt-4 space-y-2">
          <h3 className="text-sm font-semibold">Set up MCP servers for this update</h3>
          <McpSetupFields setup={mcpSetup} selections={mcpSelections} canManage={canManage} busy={submitting}
            onChange={(id, server) => setMcpSelections((previous) => setMcpSelection(previous, id, server))} />
        </div>
      )}

      {/* The optional author-documents merge (#436) — an ACTION, not a
          preview fact: the facts list above does not change. Opt-in per
          update, unchecked by default (the corpus is the installer's
          property), and shown only when both sides carry knowledge
          contracts to merge. */}
      {preview?.knowledgeMergeAvailable && (
        <label className="mt-4 flex items-start gap-2.5 text-sm text-zinc-700 dark:text-zinc-300">
          <input
            type="checkbox"
            checked={mergeDocuments}
            onChange={(e) => setMergeDocuments(e.target.checked)}
            disabled={submitting}
            className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
          />
          <span>{MERGE_LABEL}</span>
        </label>
      )}

      {preview?.newCredentialNeeds.map((need) => (
        <p
          key={need.tool}
          className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300"
        >
          {need.credentials.length > 1 ? (
            <>
              Adds {need.tool}, which needs {need.providerLabel}{" "}
              credentials —{" "}
            </>
          ) : (
            <>
              Adds {need.tool}, which needs a {need.providerLabel} key —{" "}
            </>
          )}
          <Link
            href="/app/credentials"
            className="font-medium underline underline-offset-2"
          >
            Manage keys
          </Link>
        </p>
      ))}

      <p className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">
        Your conversations and knowledge base stay yours.
      </p>

      {error && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          ref={cancelButtonRef}
          onClick={onClose}
          disabled={submitting}
          className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={sync}
          disabled={submitting || mcpSelections.some(({ serverId }) => !serverId)}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
        >
          {submitting ? "Updating…" : mcpSetup ? "Check and update" : "Update now"}
        </button>
      </div>
    </ModalShell>
  );
}

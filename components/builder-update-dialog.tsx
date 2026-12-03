"use client";

import { useState } from "react";
import Link from "next/link";
import type { PublicAgent } from "@/lib/agents/agents.config";
import { extractErrorMessage } from "@/components/builder/builder-config";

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
 * author's model gone, no update available) surfaced verbatim — both
 * with the button re-enabled (the #431 form pattern); 401 re-enters
 * auth (the publish dialog's convention); transport failures surface
 * the network copy.
 */
const SYNC_RACE_ERROR =
  "The author's agent changed since you opened this — review and try again.";

export function BuilderUpdateDialog({
  agent,
  onClose,
  onSynced,
  onUnauthorized,
}: {
  agent: PublicAgent;
  onClose: () => void;
  /** The sync landed — the parent refreshes the row and shows the toast. */
  onSynced: () => void;
  onUnauthorized: () => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preview = agent.builderUpdatePreview;

  async function sync() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/builder/${agent.id}/sync`, {
        method: "POST",
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={submitting ? undefined : onClose}
    >
      <div
        className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl border border-zinc-200 bg-white p-6 shadow-xl dark:border-zinc-800 dark:bg-zinc-950"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Update ${agent.name}`}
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
            {preview.knowledgeContractChanged && (
              <li>
                The author&apos;s agent uses a different knowledge setup — your
                copy keeps its own knowledge base and embedder.
              </li>
            )}
          </ul>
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
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={sync}
            disabled={submitting}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
          >
            {submitting ? "Updating…" : "Update now"}
          </button>
        </div>
      </div>
    </div>
  );
}

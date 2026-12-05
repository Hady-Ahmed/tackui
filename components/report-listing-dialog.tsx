"use client";

/**
 * ReportListingDialog — the report affordance's dialog (#415). Opened
 * from a builder-origin card on /app/catalog (any authenticated member
 * can report; the button renders on builder cards only — platform
 * templates are operator-curated and out of moderation scope).
 *
 * The form pins the contract the route enforces: a reason PRESET is
 * required (no default — submit stays disabled until one is picked),
 * the optional note is length-capped client-side (maxLength 500, with a
 * live counter) and zod-capped server-side. A 201 lands on a success
 * pane ("Report filed"); 401 fires the page's redirect hook; a 429
 * surfaces the body's error as-is (retryable, the publish dialog's
 * convention); other failures surface extractErrorMessage with a
 * "please try again" fallback.
 *
 * No dedupe by design: every submit is a row (the issue pins the row
 * shape); the per-user catalogReport rate limit bounds pumping.
 */

import { useRef, useState } from "react";
import { extractErrorMessage } from "@/components/builder/builder-config";
import { useDialogFocus } from "@/components/use-dialog-focus";

/** The reason presets — the same set the route's zod enum enforces.
 *  Keys are the wire values; labels are what the radios render. */
const REASONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "spam", label: "Spam" },
  { value: "inappropriate", label: "Inappropriate content" },
  { value: "misleading", label: "Misleading" },
  { value: "other", label: "Other" },
];

/** Client-side mirror of the store's REPORT_NOTE_MAX — the textarea
 *  hard-caps input, so the server cap is the backstop, not the UX. */
const NOTE_MAX = 500;

export function ReportListingDialog({
  listingId,
  listingName,
  onClose,
  onUnauthorized,
}: {
  listingId: string;
  listingName: string;
  onClose: () => void;
  /** Fired when the route answers 401 — the page redirects to /login. */
  onUnauthorized?: () => void;
}) {
  const [reason, setReason] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filed, setFiled] = useState(false);

  // Focus management (#503, adopted #526) — the shared useDialogFocus on
  // the panel: the form opens on its first field. The reason presets are
  // the form's first controls, so the hook's first-focusable fallback
  // already lands on the first radio — no explicit target ref needed.
  // The pane is the reset key: filing re-places focus onto the success
  // pane's Close (the only focusable it renders) while the trigger that
  // opened the dialog keeps its claim on the close restore.
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef, { resetKey: filed ? "filed" : "form" });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/catalog/${listingId}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason,
          // Optional field: absent when empty (stores NULL, not "").
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(extractErrorMessage(data, `Couldn't file the report (${res.status})`));
        return;
      }
      setFiled(true);
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={submitting ? undefined : onClose}
    >
      <div
        ref={panelRef}
        className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-6 shadow-xl dark:border-zinc-800 dark:bg-zinc-950"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Report ${listingName}`}
      >
        {filed ? (
          <div>
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
              Report filed
            </h2>
            <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
              Thank you — a platform admin will review
              &ldquo;{listingName}&rdquo;.
            </p>
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700"
              >
                Close
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={submit}>
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
              Report &ldquo;{listingName}&rdquo;
            </h2>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
              Tell a platform admin what&apos;s wrong with this listing.
            </p>

            {error && (
              <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
                {error}
              </div>
            )}

            <fieldset className="mt-4 space-y-2">
              <legend className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Reason<span className="ml-0.5 text-red-500">*</span>
              </legend>
              {REASONS.map((r) => (
                <label
                  key={r.value}
                  className="flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300"
                >
                  <input
                    type="radio"
                    name="report-reason"
                    value={r.value}
                    checked={reason === r.value}
                    onChange={() => setReason(r.value)}
                    className="h-4 w-4 border-zinc-300 text-blue-600"
                  />
                  {r.label}
                </label>
              ))}
            </fieldset>

            <label className="mt-4 block">
              <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Details <span className="font-normal text-zinc-400">(optional)</span>
              </span>
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={NOTE_MAX}
                rows={3}
                placeholder="Anything that helps the review"
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors focus:border-blue-500 focus:ring-1 focus:ring-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50"
              />
              <span className="mt-1 block text-[11px] text-zinc-400">
                {note.length}/{NOTE_MAX}
              </span>
            </label>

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
                type="submit"
                disabled={!reason || submitting}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {submitting ? "Submitting…" : "Submit report"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

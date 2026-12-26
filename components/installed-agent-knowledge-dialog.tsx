"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { extractErrorMessage, type KnowledgeBaseSummary } from "@/components/builder/builder-config";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";
import type { PublicAgent } from "@/lib/agents/agents.config";

type LoadedKnowledge = { kb: KnowledgeBaseSummary | null; canCurate: boolean; options: KnowledgeBaseSummary[] };

export function InstalledAgentKnowledgeDialog({
  agent,
  onClose,
  onSaved,
}: {
  agent: PublicAgent;
  onClose: () => void;
  onSaved: () => void;
}) {
  const router = useRouter();
  const labelId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLSelectElement>(null);
  const [data, setData] = useState<LoadedKnowledge | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const attachmentUrl = `/api/agents/${encodeURIComponent(agent.id)}/knowledge/attachment`;
  useDialogFocus(panelRef, { resetKey: data ? "ready" : error ? "error" : "loading", initialFocus: () => pickerRef.current });

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const [attachment, bases] = await Promise.all([
          fetch(attachmentUrl, { signal: controller.signal }),
          fetch("/api/kb", { signal: controller.signal }),
        ]);
        if (controller.signal.aborted) return;
        if (attachment.status === 401 || bases.status === 401) {
          router.push("/login");
          return;
        }
        if (!attachment.ok || !bases.ok) throw new Error("Couldn’t load knowledge bases.");
        const [current, options] = await Promise.all([attachment.json(), bases.json()]);
        if (controller.signal.aborted) return;
        setData({
          kb: current.kb,
          canCurate: current.canCurate,
          options: (options as KnowledgeBaseSummary[]).filter((kb) => !kb.knowledgeLocked),
        });
        setSelectedId(current.kb?.id ?? "");
      } catch {
        if (!controller.signal.aborted) setError("Couldn’t load knowledge bases. Try again.");
      }
    }
    void load();
    return () => controller.abort();
  }, [attachmentUrl, attempt, router]);

  useEffect(() => {
    if (saving) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [onClose, saving]);

  async function save() {
    if (!data || selectedId === (data.kb?.id ?? "") || saving || needsReload) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(attachmentUrl, {
        method: selectedId ? "PUT" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(selectedId ? { kbId: selectedId } : {}), expectedKbId: data.kb?.id ?? null }),
      });
      if (response.status === 401) {
        router.push("/login");
        return;
      }
      if (!response.ok) {
        setError(extractErrorMessage(await response.json().catch(() => null), "Couldn’t change the knowledge base. Try again."));
        if (response.status === 409 || response.status === 404) setNeedsReload(true);
        return;
      }
      onSaved();
      onClose();
    } catch {
      setError("Couldn’t change the knowledge base. Try again.");
    } finally {
      setSaving(false);
    }
  }

  function reload() {
    setData(null);
    setError(null);
    setNeedsReload(false);
    setAttempt((previous) => previous + 1);
  }

  const options = data?.kb && !data.options.some((kb) => kb.id === data.kb?.id)
    ? [data.kb, ...data.options]
    : data?.options;
  return (
    <ModalShell
      label={`Change knowledge base for ${agent.name}`}
      panelRef={panelRef}
      panelClassName="max-h-[90dvh] w-full max-w-lg overflow-y-auto"
      onDismiss={saving ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">Change knowledge base</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        {agent.name} will search the documents in the base you choose. Removing the attachment keeps its documents in your workspace.
      </p>
      {data ? (
        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label htmlFor={labelId} className="mt-4 block text-sm font-medium">Knowledge base</label>
          <select id={labelId} ref={pickerRef} value={selectedId} disabled={saving || needsReload}
            onChange={(event) => setSelectedId(event.target.value)}
            className="mt-1 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900">
            <option value="">No knowledge base</option>
            {options?.map((kb) => <option key={kb.id} value={kb.id}>{kb.name}</option>)}
          </select>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {selectedId && (
              <a href={`/knowledge?kb=${encodeURIComponent(selectedId)}`} target="_blank" rel="noreferrer"
                className="font-medium text-blue-700 hover:underline dark:text-blue-400">
                {data.kb?.id === selectedId && data.canCurate ? "Manage documents" : "View documents"}
              </a>
            )}
            {!options?.length && <a href="/knowledge" className="font-medium text-blue-700 hover:underline dark:text-blue-400">Create a knowledge base</a>}
          </div>
          {error && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{error}</p>}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" disabled={saving} onClick={onClose}
              className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium dark:border-zinc-700">
              Cancel
            </button>
            {needsReload ? (
              <button type="button" onClick={reload} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white">Reload</button>
            ) : (
              <button type="submit" disabled={saving || selectedId === (data.kb?.id ?? "")}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50">
                {saving ? "Saving…" : "Save changes"}
              </button>
            )}
          </div>
        </form>
      ) : (
        <div className="mt-4 text-sm">
          {error ? <p role="alert" className="text-red-700 dark:text-red-300">{error}</p> : <p role="status">Loading knowledge bases…</p>}
          <div className="mt-4 flex justify-end gap-3">
            <button type="button" onClick={onClose}>Cancel</button>
            {error && <button type="button" onClick={reload} className="font-medium text-blue-700 dark:text-blue-400">Retry</button>}
          </div>
        </div>
      )}
    </ModalShell>
  );
}

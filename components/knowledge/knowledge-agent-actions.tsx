"use client";

import Link from "next/link";
import { useEffect, useId, useState, type FormEvent } from "react";
import { extractErrorMessage, type KnowledgeBaseSummary } from "@/components/builder/builder-config";
import type { PublicAgent } from "@/lib/agents/agents.config";

type AgentLink = Pick<PublicAgent, "id" | "name">;

export function KnowledgeAgentActions({ kb, agents, useError, currentUserId, onUnauthorized, onAttached, onRetry }: {
  kb: KnowledgeBaseSummary;
  agents: AgentLink[] | undefined;
  useError: boolean;
  currentUserId: string | null;
  onUnauthorized: () => void;
  onAttached: (previousKbId: string | null) => void;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <section aria-label="Attached agents" className="mt-5 border-t border-zinc-200 pt-5 dark:border-zinc-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Attached agents</h3>
        {currentUserId && !open && !kb.knowledgeLocked && (
          <button type="button" className={secondaryButton} onClick={() => setOpen(true)}>Attach to agent</button>
        )}
      </div>
      {agents?.length ? (
        <ul className="mt-2 divide-y divide-zinc-200/70 dark:divide-zinc-800">
          {agents.map((agent) => (
            <li key={agent.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span className="min-w-0 break-words text-zinc-800 dark:text-zinc-200">{agent.name}</span>
              <Link
                href={`/app?agent=${encodeURIComponent(agent.id)}`}
                aria-label={`Try in chat with ${agent.name}`}
                className="inline-flex min-h-10 shrink-0 items-center rounded-md px-2 font-medium text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-blue-400"
              >
                Try in chat <span aria-hidden="true" className="ml-1">→</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : useError ? (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
          Couldn&apos;t load attached agents. <button type="button" className="font-medium underline" onClick={onRetry}>Retry</button>
        </p>
      ) : (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
          {agents ? "No agents attached yet." : "Loading attached agents…"}
        </p>
      )}
      {open && currentUserId && !kb.knowledgeLocked && (
        <AgentAttachmentForm
          kb={kb}
          currentUserId={currentUserId}
          alreadyAttached={agents ?? []}
          onUnauthorized={onUnauthorized}
          onClose={() => setOpen(false)}
          onAttached={(previousKbId) => {
            onAttached(previousKbId);
            setOpen(false);
          }}
        />
      )}
    </section>
  );
}

const secondaryButton = "inline-flex min-h-10 items-center justify-center rounded-lg border border-zinc-200 px-3 text-sm font-medium text-zinc-800 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800";

function AgentAttachmentForm({ kb, currentUserId, alreadyAttached, onUnauthorized, onClose, onAttached }: {
  kb: KnowledgeBaseSummary;
  currentUserId: string;
  alreadyAttached: AgentLink[];
  onUnauthorized: () => void;
  onClose: () => void;
  onAttached: (previousKbId: string | null) => void;
}) {
  const fieldId = useId();
  const [candidates, setCandidates] = useState<AgentLink[] | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [review, setReview] = useState<{ agentId: string; kb: KnowledgeBaseSummary | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function loadAgents() {
      try {
        const response = await fetch("/api/agents", { signal: controller.signal });
        if (response.status === 401) return onUnauthorized();
        const body = await response.json();
        if (!response.ok || !Array.isArray(body)) throw new Error("Couldn't load your agents. Try again.");
        if (controller.signal.aborted) return;
        setCandidates((body as PublicAgent[]).filter((agent) =>
          agent.origin === "builder" && agent.authorUserId === currentUserId && !agent.templateRemovedAt && !agent.knowledgeLocked,
        ));
      } catch {
        if (!controller.signal.aborted) setError("Couldn't load your agents. Try again.");
      }
    }
    void loadAgents();
    return () => controller.abort();
  }, [currentUserId, onUnauthorized, attempt]);

  useEffect(() => {
    if (!selectedId) return;
    const controller = new AbortController();
    async function loadAttachment() {
      try {
        const response = await fetch(`/api/agents/${encodeURIComponent(selectedId)}/knowledge/attachment`, { signal: controller.signal });
        if (response.status === 401) return onUnauthorized();
        const body = await response.json();
        if (!response.ok) throw new Error(extractErrorMessage(body, "Couldn't check this agent's knowledge base."));
        if (body?.kb !== null && (typeof body?.kb?.id !== "string" || typeof body.kb.name !== "string")) {
          throw new Error("Couldn't check this agent's knowledge base.");
        }
        if (!controller.signal.aborted) setReview({ agentId: selectedId, kb: body.kb });
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Couldn't check this agent's knowledge base.");
      }
    }
    void loadAttachment();
    return () => controller.abort();
  }, [selectedId, onUnauthorized, attempt]);

  const checked = review?.agentId === selectedId ? review : null;
  const alreadyUsesKb = checked?.kb?.id === kb.id;
  const choices = candidates?.filter((agent) => !alreadyAttached.some((attached) => attached.id === agent.id));

  async function attach(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!checked || saving || alreadyUsesKb) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/agents/${encodeURIComponent(checked.agentId)}/knowledge/attachment`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kbId: kb.id, expectedKbId: checked.kb?.id ?? null }),
      });
      if (response.status === 401) return onUnauthorized();
      if (!response.ok) {
        if (response.status === 409 || response.status === 403 || response.status === 404) setReview(null);
        throw new Error(extractErrorMessage(await response.json().catch(() => null), "Couldn't attach the knowledge base. Try again."));
      }
      onAttached(checked.kb?.id ?? null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't attach the knowledge base. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="mt-3 space-y-3" onSubmit={attach}>
      {choices?.length ? (
        <>
          <label htmlFor={fieldId} className="block text-sm font-medium text-zinc-700 dark:text-zinc-200">Choose a builder agent</label>
          <select
            id={fieldId}
            value={selectedId}
            disabled={saving}
            onChange={(event) => { setSelectedId(event.target.value); setError(null); setReview(null); }}
            className="w-full max-w-md rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
          >
            <option value="">Select an agent</option>
            {choices.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
          {!checked && selectedId && !error && <p role="status" className="text-sm text-zinc-600 dark:text-zinc-300">Checking this agent&apos;s attachment…</p>}
          {alreadyUsesKb ? (
            <Link className="text-sm font-medium text-blue-700 hover:underline dark:text-blue-400" href={`/app?agent=${encodeURIComponent(selectedId)}`}>Try in chat</Link>
          ) : checked?.kb && (
            <p className="text-sm text-zinc-700 dark:text-zinc-200">This agent currently uses <strong>{checked.kb.name}</strong>. Switching will attach <strong>{kb.name}</strong> in its place.</p>
          )}
        </>
      ) : candidates ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          {candidates.length ? "All of your builder agents are attached." : "You need a builder agent you own to attach this base."}{" "}
          <Link href="/agents?add=1" className="font-medium text-blue-700 underline dark:text-blue-400">Create an agent</Link>
        </p>
      ) : !error && <p role="status" className="text-sm text-zinc-600 dark:text-zinc-300">Loading your agents…</p>}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {error && !checked && (
          <button type="button" className={secondaryButton} onClick={() => { setError(null); setAttempt((n) => n + 1); }}>Retry</button>
        )}
        {choices?.length ? (
          <button type="submit" disabled={saving || !checked || alreadyUsesKb} className="min-h-10 rounded-lg bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50">
            {saving ? "Saving attachment…" : checked?.kb && !alreadyUsesKb ? "Switch knowledge base" : "Attach knowledge base"}
          </button>
        ) : null}
        <button type="button" className={secondaryButton} disabled={saving} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

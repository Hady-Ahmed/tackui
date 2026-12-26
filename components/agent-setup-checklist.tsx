"use client";

import { useEffect, useState } from "react";
import { agentSetupItems, type AgentSetupItem, type ChatSetupAction } from "@/lib/agents/chat-setup";

export function useAgentSetup(agentId?: string): AgentSetupItem[] | null {
  const [checked, setChecked] = useState<{ id: string; items: AgentSetupItem[] } | null>(null);
  useEffect(() => {
    if (!agentId) return;
    const controller = new AbortController();
    const check = async () => {
      try {
        const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/setup`, { signal: controller.signal });
        if (!res.ok) return;
        const data = await res.json();
        if (!controller.signal.aborted) setChecked({ id: agentId, items: agentSetupItems(data) });
      } catch {
        // The run gate is still authoritative if the setup preview is unavailable.
      }
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void check();
    };
    void check();
    window.addEventListener("pageshow", onPageShow);
    return () => {
      controller.abort();
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [agentId]);
  return checked?.id === agentId ? checked?.items ?? null : null;
}

export function AgentSetupChecklist({ items, onAction, opening, draftError }: {
  items: AgentSetupItem[];
  onAction: (action: ChatSetupAction) => void;
  opening: boolean;
  draftError: boolean;
}) {
  return (
    <section aria-label="Finish setup" className="max-h-[32dvh] shrink-0 overflow-y-auto border-b border-zinc-200 bg-zinc-50 px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="mx-auto max-w-3xl">
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Finish setup</h2>
        <ul className="mt-1 divide-y divide-zinc-200 dark:divide-zinc-800">
          {items.map(({ key, message, action }) => (
            <li key={key} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2 text-sm">
              <span className="min-w-0 flex-[1_1_16rem] text-zinc-700 dark:text-zinc-300">{message}</span>
              {action && (
                <button type="button" disabled={opening} onClick={() => onAction(action)}
                  className="rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-blue-400 dark:hover:bg-zinc-800">
                  {action.label}
                </button>
              )}
            </li>
          ))}
        </ul>
        {draftError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">Couldn’t save your draft for setup. Try again.</p>}
      </div>
    </section>
  );
}

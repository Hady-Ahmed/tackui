"use client";

import { useId, useRef, useState } from "react";
import { FREE_ROUTER_LABEL, FREE_ROUTER_NOTE } from "@/lib/agents/free-router";
import { prettifyProviderLabel } from "@/lib/credentials/label";
import { hasCoarsePointer } from "@/lib/ui/pointer";
import { groupModelsByProvider } from "./builder/builder-config";
import { ModalShell } from "./modal-shell";
import { useDialogFocus } from "./use-dialog-focus";

type ModelOption = {
  id: string;
  provider: string;
  adapter: string;
  value: string;
  needsKey: boolean;
  free: boolean;
};

export function DirectChatModelPicker({ models, providers, selected, onClose, onSelect, onAddKey }: {
  models: ModelOption[];
  providers: Record<string, { label: string }>;
  selected?: string;
  onClose: () => void;
  onSelect: (value: string) => void;
  onAddKey?: () => void;
}) {
  const [query, setQuery] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  useDialogFocus(panel, { initialFocus: () => hasCoarsePointer() ? closeButton.current : input.current });

  const terms = query.trim().toLowerCase().split(/\s+/);
  const groups = groupModelsByProvider(models).flatMap(({ provider, models }) => {
    const label = provider === "openrouter" ? "OpenRouter" : providers[provider]?.label ?? prettifyProviderLabel(provider);
    const counts = new Map<string, number>();
    for (const model of models) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
    const matches = models.flatMap((model) => {
      const adapter = prettifyProviderLabel(model.adapter);
      const name = model.free ? FREE_ROUTER_LABEL : model.id;
      const text = `${name} ${model.id} ${label} ${provider} ${adapter} ${model.adapter}`.toLowerCase();
      return terms.every((term) => text.includes(term))
        ? [{ ...model, name, variant: !model.free && (counts.get(model.id) ?? 0) > 1 ? adapter : undefined }]
        : [];
    });
    if (!matches.length) return [];
    const freeIndex = matches.findIndex((model) => model.free);
    if (freeIndex > 0) matches.unshift(...matches.splice(freeIndex, 1));
    return [{ provider, label, models: matches, hasFree: freeIndex >= 0 }];
  }).sort((a, b) => Number(b.hasFree) - Number(a.hasFree) || a.label.localeCompare(b.label));

  return (
    <ModalShell label="Choose a model" panelRef={panel} panelClassName="w-full max-w-lg"
      onDismiss={onClose}>
      <div className="flex max-h-[min(32rem,calc(90dvh_-_3rem))] flex-col gap-3" onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}>
        <div className="flex shrink-0 items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">Choose a model</h2>
          <button ref={closeButton} type="button" onClick={onClose}
            className="min-h-9 rounded-lg px-2 text-sm text-zinc-600 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-zinc-300 dark:hover:bg-zinc-800">
            Close
          </button>
        </div>
        <input
          ref={input} type="search" aria-label="Search models or providers"
          placeholder="Search models or providers…" value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && groups.length === 1 && groups[0].models.length === 1) {
              event.preventDefault();
              onSelect(groups[0].models[0].value);
            }
          }}
          className="min-h-11 w-full shrink-0 rounded-lg border border-zinc-300 bg-transparent px-3 text-sm focus-visible:outline-2 focus-visible:outline-blue-600 dark:border-zinc-700"
        />
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-1 pb-1 scroll-pt-10">
          {groups.map((group) => (
            <section key={group.provider} aria-labelledby={`${id}-${group.provider}`}>
              <h3 id={`${id}-${group.provider}`}
                className="sticky top-0 z-10 mb-1 rounded-md border-b border-zinc-200 bg-zinc-100 px-2 py-1.5 text-sm font-semibold text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100">
                {group.label}
              </h3>
              <ul>
                {group.models.map((model) => (
                  <li key={model.value}>
                    <button
                      type="button"
                      aria-current={model.value === selected ? "true" : undefined}
                      aria-label={[model.name, model.variant, model.needsKey && "API key required"].filter(Boolean).join(" ")}
                      aria-describedby={model.free ? `${id}-free-model-note` : undefined}
                      onClick={() => onSelect(model.value)}
                      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 aria-[current=true]:bg-blue-50 aria-[current=true]:text-blue-800 dark:hover:bg-zinc-800 dark:aria-[current=true]:bg-blue-950 dark:aria-[current=true]:text-blue-200"
                    >
                      <span className="min-w-0 flex-1 break-all">
                        {model.name}
                        {model.free && (
                          <span id={`${id}-free-model-note`} className="block break-normal text-xs text-zinc-600 dark:text-zinc-400">
                            {FREE_ROUTER_NOTE}
                          </span>
                        )}
                        {model.variant && <span className="block text-xs text-zinc-600 dark:text-zinc-400">{model.variant}</span>}
                      </span>
                      {model.needsKey && <span className="shrink-0 text-xs text-zinc-600 dark:text-zinc-400">API key required</span>}
                      {model.value === selected && (
                        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5">
                          <path d="m3 8 3 3 7-7" />
                        </svg>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {groups.length === 0 && <p role="status" className="px-2 py-3 text-sm text-zinc-600 dark:text-zinc-400">No matching models.</p>}
        </div>
        {onAddKey && (
          <button type="button" onClick={onAddKey}
            className="min-h-9 shrink-0 self-start rounded-lg px-2 text-sm font-medium text-zinc-700 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-zinc-200 dark:hover:bg-zinc-800">
            Add an API key
          </button>
        )}
      </div>
    </ModalShell>
  );
}

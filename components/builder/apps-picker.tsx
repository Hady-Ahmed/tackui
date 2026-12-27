"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { appToolName, matchesApp, type ComposioApp } from "@/lib/integrations/composio/contract";

const PAGE_SIZE = 12;

export function BuilderAppsPicker({ selected, toggle }: {
  selected: { slug: string; name: string }[];
  toggle: (tool: string) => void;
}) {
  const [catalog, setCatalog] = useState<ComposioApp[] | null>(null);
  const [open, setOpen] = useState(selected.length > 0);
  const [refresh, setRefresh] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState(false);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);

  useEffect(() => {
    if (!open || catalog !== null) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/apps?view=builder", { signal: controller.signal });
        if (!response.ok) throw new Error();
        const body = await response.json() as { apps: ComposioApp[]; enabled: boolean };
        setCatalog(body.apps);
        setEnabled(body.enabled);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [open, catalog, refresh]);

  const chosen = new Set(selected.map(({ slug }) => slug));
  const bySlug = new Map((catalog ?? []).map((app) => [app.slug, app]));
  for (const app of selected) {
    if (!bySlug.has(app.slug)) bySlug.set(app.slug, { ...app, actions: 0, description: "" });
  }
  const matches = [...bySlug.values()].filter((app) => matchesApp(app, search))
    .sort((a, b) => Number(chosen.has(b.slug)) - Number(chosen.has(a.slug)));

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
      <summary className="cursor-pointer text-sm font-medium">
        Apps {selected.length > 0 && <span className="ml-1 text-zinc-500">({selected.length} selected)</span>}
      </summary>
      <p className="my-3 text-xs text-zinc-600 dark:text-zinc-400">
        Each person running this agent connects their own accounts.
      </p>
      {error && <p className="mb-2 text-xs text-red-700 dark:text-red-400">
        Couldn’t load available apps.{" "}
        <button type="button" className="underline" onClick={() => { setError(false); setRefresh((value) => value + 1); }}>Try again</button>
      </p>}
      {open && catalog === null && !error && <p role="status" className="mb-2 text-xs text-zinc-500">Loading apps…</p>}
      {catalog !== null && !enabled && <p className="mb-2 text-xs text-zinc-500">Ask your TackUI administrator to enable Apps.</p>}
      {enabled && (
        <input type="search" aria-label="Search apps for this agent" placeholder="Search apps…" value={search}
          onChange={(event) => { setSearch(event.target.value); setLimit(PAGE_SIZE); }}
          className="mb-2 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" />
      )}
      <ul className="space-y-1">
        {matches.slice(0, limit).map((app) => (
          <li key={app.slug}>
            <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-900">
              <input type="checkbox" checked={chosen.has(app.slug)}
                onChange={() => toggle(appToolName(app.slug))} />
              {app.name}
            </label>
          </li>
        ))}
      </ul>
      {enabled && matches.length === 0 && <p className="text-xs text-zinc-500">No matching apps.</p>}
      {matches.length > limit && (
        <button type="button" onClick={() => setLimit((size) => size + PAGE_SIZE)} className="mt-2 text-sm underline">Show more apps</button>
      )}
      <Link href="/app/apps" target="_blank" rel="noopener noreferrer" className="mt-3 block text-xs underline">Manage connected apps</Link>
    </details>
  );
}

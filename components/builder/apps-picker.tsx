"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { ToolOverrides, ToolPermission, ToolSelectionPermission } from "@/lib/tools/permissions";
import { BuilderCapabilityPermissions } from "./capability-permissions";
import { AppLogo } from "@/components/app-logo";
import { appToolName, matchesApp, type AppConnectionStatus, type ComposioApp } from "@/lib/integrations/composio/contract";

const PAGE_SIZE = 6;
type BuilderApp = ComposioApp & { status?: AppConnectionStatus };
type Catalog = { enabled: boolean; apps: BuilderApp[] };

function connectionRank(status: BuilderApp["status"]) {
  if (status === "connected") return 0;
  if (status === "reconnect") return 1;
  return 2;
}

export function BuilderAppsPicker({ selected, toggle, permissionFor, setPermission, actionOverrides, setActionPermission }: {
  selected: { slug: string; name: string }[];
  toggle: (tool: string) => void;
  permissionFor?: (tool: string) => ToolPermission;
  setPermission?: (tool: string, permission: ToolPermission) => void;
  actionOverrides?: Record<string, ToolOverrides>;
  setActionPermission?: (app: string, action: string, permission: ToolSelectionPermission) => void;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [open, setOpen] = useState(selected.length > 0);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const selectedFilter = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open || catalog !== null) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/apps?view=builder", { signal: controller.signal });
        if (!response.ok) throw new Error();
        setCatalog(await response.json() as Catalog);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [open, catalog, refresh]);

  const chosen = new Set(selected.map(({ slug }) => slug));
  const bySlug = new Map((catalog?.apps ?? []).map((app) => [app.slug, app]));
  for (const app of selected) {
    if (!bySlug.has(app.slug)) bySlug.set(app.slug, { ...app, actions: 0, description: "" });
  }
  const matches = [...bySlug.values()]
    .filter((app) => (!selectedOnly || chosen.has(app.slug)) && matchesApp(app, search))
    .sort((a, b) => connectionRank(a.status) - connectionRank(b.status));

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group rounded-lg border border-zinc-200 dark:border-zinc-800">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:text-zinc-200 dark:hover:bg-zinc-900 [&::-webkit-details-marker]:hidden">
        <span className="font-medium">Apps</span>
        <span className="ml-auto text-xs text-zinc-600 dark:text-zinc-400">{selected.length} selected</span>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-4 group-open:rotate-180">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </summary>
      <fieldset className="min-w-0 space-y-3 px-3 pb-3 pt-1">
        <legend className="sr-only">Apps</legend>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Each person running this agent uses their own connected accounts.
          </p>
          <Link href="/app/apps" target="_blank" rel="noopener noreferrer"
            className="text-xs font-medium text-zinc-700 underline underline-offset-2 dark:text-zinc-300">Manage connections</Link>
        </div>
        {error && <p role="alert" className="text-xs text-red-700 dark:text-red-400">
          Couldn’t load available apps.{" "}
          <button type="button" className="underline" onClick={() => { setError(false); setRefresh((value) => value + 1); }}>Try again</button>
        </p>}
        {open && catalog === null && !error && <p role="status" className="text-xs text-zinc-600 dark:text-zinc-400">Loading apps…</p>}
        {catalog?.enabled === false && <p className="text-xs text-zinc-600 dark:text-zinc-400">Ask your TackUI administrator to enable Apps.</p>}
        {catalog?.enabled && (
          <div className="flex flex-wrap items-center gap-2">
            <input type="search" aria-label="Search apps for this agent" placeholder="Search apps…" value={search}
              onChange={(event) => { setSearch(event.target.value); setLimit(PAGE_SIZE); }}
              className="min-h-10 min-w-36 flex-1 rounded-lg border border-zinc-300 px-3 text-sm placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:placeholder:text-zinc-400" />
            <button ref={selectedFilter} type="button" aria-pressed={selectedOnly}
              onClick={() => { setSelectedOnly((value) => !value); setLimit(PAGE_SIZE); }}
              className="min-h-10 rounded-lg border border-zinc-300 px-3 text-sm font-medium hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 aria-pressed:border-blue-500 aria-pressed:bg-blue-50 aria-pressed:text-blue-800 dark:border-zinc-700 dark:hover:bg-zinc-800 dark:aria-pressed:border-blue-500 dark:aria-pressed:bg-blue-950 dark:aria-pressed:text-blue-200">
              Selected only
            </button>
          </div>
        )}
        {matches.length > 0 && (
          <ul className="divide-y divide-zinc-200/80 dark:divide-zinc-800">
            {matches.slice(0, limit).map((app) => (
              <li key={app.slug} className="flex flex-wrap items-center gap-x-2">
                <label className="flex min-h-12 min-w-44 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-zinc-100 has-checked:bg-blue-50 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-blue-500 dark:hover:bg-zinc-900 dark:has-checked:bg-blue-950/40">
                  <AppLogo key={app.logoUrl} name={app.name} logoUrl={app.logoUrl} compact />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                      <span className="min-w-0 wrap-break-word text-sm font-medium">{app.name}</span>
                      {app.status === "connected" && <span className="flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />Connected
                      </span>}
                      {app.status === "reconnect" && <span className="text-xs font-medium text-amber-800 dark:text-amber-400">Sign-in needed</span>}
                    </span>
                    {app.description && <span className="mt-0.5 block truncate text-xs text-zinc-600 dark:text-zinc-400">{app.description}</span>}
                  </span>
                  <input type="checkbox" aria-label={app.name} checked={chosen.has(app.slug)}
                    onChange={(event) => {
                      if (selectedOnly && !event.currentTarget.checked) selectedFilter.current?.focus();
                      toggle(appToolName(app.slug));
                    }} className="size-4 shrink-0 accent-blue-600" />
                </label>
                {chosen.has(app.slug) && setActionPermission && (
                  <BuilderCapabilityPermissions kind="app" source={app.slug} name={app.name}
                    permission={permissionFor?.(appToolName(app.slug)) ?? "allow"}
                    overrides={actionOverrides?.[appToolName(app.slug)]}
                    onBulkChange={setPermission ? (permission) => setPermission(appToolName(app.slug), permission) : undefined}
                    onChange={(action, permission) => setActionPermission(appToolName(app.slug), action, permission)} />
                )}
              </li>
            ))}
          </ul>
        )}
        {catalog?.enabled && matches.length === 0 && <p className="text-xs text-zinc-600 dark:text-zinc-400">
          {selectedOnly ? (search.trim() ? "No selected apps match your search." : "No apps selected for this agent.") : "No matching apps."}
        </p>}
        {matches.length > limit && (
          <button type="button" onClick={() => setLimit((size) => size + PAGE_SIZE)}
            className="min-h-9 rounded-lg border border-zinc-300 px-3 text-sm font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800">Show more apps</button>
        )}
      </fieldset>
    </details>
  );
}

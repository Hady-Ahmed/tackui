"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { fetchDataSources, type DataSourcesResponse } from "@/components/data-sources-page";
import { DATA_SOURCE_ENGINES, DATA_SOURCE_MAX } from "@/lib/data-sources/contract";

export function DataSourcesPicker({ selected, onChange, canManage }: {
  selected: string[];
  onChange: (ids: string[]) => void;
  canManage: boolean;
}) {
  const [opened, setOpened] = useState(false);
  const [data, setData] = useState<DataSourcesResponse | null>(null);
  const [error, setError] = useState(false);
  const load = useCallback((signal?: AbortSignal) => fetchDataSources(signal)
    .then((next) => {
      if (signal?.aborted) return;
      setData(next);
      setError(false);
    })
    .catch(() => {
      if (!signal?.aborted) setError(true);
    }), []);
  useEffect(() => {
    if (!opened) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [opened, load]);

  return (
    <details onToggle={(event) => setOpened(event.currentTarget.open)} className="rounded-lg border border-zinc-200 dark:border-zinc-800">
      <summary className="cursor-pointer rounded-lg px-3 py-3 text-sm font-semibold text-zinc-900 focus-visible:outline-2 focus-visible:outline-blue-500 dark:text-zinc-100">
        Data sources
        {selected.length > 0 && <span className="ml-2 font-normal text-zinc-600 dark:text-zinc-400">{selected.length} selected</span>}
      </summary>
      <div className="space-y-3 border-t border-zinc-200 px-3 py-3 text-sm dark:border-zinc-800">
        <p className="text-zinc-600 dark:text-zinc-400">Choose the databases this agent can read. Anyone who runs the agent uses the saved connection’s permissions.</p>
        {!data && !error && <p role="status" className="text-zinc-600 dark:text-zinc-400">Loading data sources…</p>}
        {error && <p role="alert">Couldn’t load data sources. <button type="button" className="font-medium underline" onClick={() => void load()}>Retry</button></p>}
        {data?.sources.length === 0 && <p className="text-zinc-600 dark:text-zinc-400">{canManage ? "Connect a database to make it available here." : "Ask a workspace admin to connect a database."}</p>}
        {data?.sources.map((source) => (
          <label key={source.id} className="flex min-h-11 items-center gap-3 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800">
            <input className="size-4 shrink-0 accent-blue-600" type="checkbox" checked={selected.includes(source.id)}
              disabled={!selected.includes(source.id) && selected.length >= DATA_SOURCE_MAX}
              onChange={(event) => onChange(event.target.checked ? [...selected, source.id] : selected.filter((id) => id !== source.id))} />
            <span className="min-w-0 break-words"><span className="font-medium">{source.name}</span> <span className="text-zinc-600 dark:text-zinc-400">{DATA_SOURCE_ENGINES[source.engine].label}</span></span>
          </label>
        ))}
        {data && selected.filter((id) => !data.sources.some((source) => source.id === id)).map((id) => (
          <div key={id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 px-3 py-2 dark:border-amber-800">
            <p>A saved source is unavailable.</p>
            <button type="button" className="font-medium underline" onClick={() => onChange(selected.filter((entry) => entry !== id))}>Detach source</button>
          </div>
        ))}
        {selected.length >= DATA_SOURCE_MAX && <p className="text-zinc-600 dark:text-zinc-400">You can attach up to {DATA_SOURCE_MAX} sources.</p>}
        <div className="flex flex-wrap items-center gap-4">
          <Link href={canManage && !data?.sources.length ? "/app/data-sources?add=1" : "/app/data-sources"} target="_blank" rel="noopener"
            className="font-medium text-blue-700 hover:underline dark:text-blue-400">{canManage ? (data?.sources.length ? "Manage data sources" : "Add data source") : "View workspace data sources"}</Link>
          {canManage && <button type="button" className="font-medium text-zinc-600 hover:underline dark:text-zinc-400" onClick={() => void load()}>Refresh list</button>}
        </div>
      </div>
    </details>
  );
}

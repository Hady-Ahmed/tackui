"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { BackToChat } from "@/components/back-to-chat";
import { appAuthorizePath, matchesApp, type ComposioApp } from "@/lib/integrations/composio/contract";

type AppEntry = ComposioApp & { status: "available" | "connected" | "reconnect" };
type Catalog = { enabled: boolean; apps: AppEntry[] };

export function AppsCatalog({ app, returnTo, fromAccount, connection }: {
  app?: string;
  returnTo: string;
  fromAccount: boolean;
  connection?: "connected" | "error";
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [search, setSearch] = useState(app ?? "");
  const [error, setError] = useState("");
  const [pageSize, setPageSize] = useState(24);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/apps", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        setCatalog(await response.json() as Catalog);
      } catch {
        if (!controller.signal.aborted) setError("Couldn’t load apps. Try again shortly.");
      }
    }
    void load();
    return () => controller.abort();
  }, [refresh]);

  async function disconnect(entry: AppEntry) {
    setBusy(entry.slug);
    setError("");
    try {
      const response = await fetch(`/api/apps/${encodeURIComponent(entry.slug)}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      setCatalog((current) => current && ({
        ...current, apps: current.apps.map((app) => app.slug === entry.slug ? { ...app, status: "available" } : app),
      }));
    } catch {
      setError(`Couldn’t disconnect ${entry.name}. Try again shortly.`);
    } finally {
      setBusy(null);
    }
  }

  const results = (catalog?.apps ?? []).filter((entry) => matchesApp(entry, search))
    .sort((a, b) => Number(b.status !== "available") - Number(a.status !== "available"));

  return (
    <main className="mx-auto min-h-dvh max-w-5xl px-4 py-8 text-zinc-900 sm:px-8 dark:text-zinc-100">
      <header className="mb-7 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Apps</h1>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">Connect an account once and use it with agents that have access to the app.</p>
        </div>
        <BackToChat href={returnTo !== "/app/apps" ? returnTo : fromAccount ? "/app/account" : "/app"}
          label={fromAccount ? "Account settings" : "Back to chat"} />
      </header>

      {connection === "connected" && <p role="status" className="mb-4 text-sm text-emerald-700 dark:text-emerald-400">Account connected.</p>}
      {connection === "error" && <p role="alert" className="mb-4 text-sm text-red-700 dark:text-red-400">The connection couldn’t be verified. Start the connection again from this page.</p>}
      {error && (
        <p role="alert" className="mb-4 text-sm text-red-700 dark:text-red-400">
          {error}{" "}
          <button type="button" className="underline" onClick={() => { setError(""); setRefresh((value) => value + 1); }}>Try again</button>
        </p>
      )}
      {!catalog && !error && <p role="status" className="text-sm text-zinc-500">Loading apps…</p>}
      {catalog?.enabled === false && <p className="text-sm text-zinc-600 dark:text-zinc-400">Ask your TackUI administrator to enable the Apps catalog.</p>}
      {catalog?.enabled && (
        <>
          <input type="search" aria-label="Search apps" placeholder="Search apps…" value={search}
            onChange={(event) => { setSearch(event.target.value); setPageSize(24); }}
            className="mb-5 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900" />
          {results.length === 0 && <p className="text-sm text-zinc-600 dark:text-zinc-400">{search.trim() ? "No matching apps." : "No apps available."}</p>}
          <ul className="grid gap-3 sm:grid-cols-2">
            {results.slice(0, pageSize).map((entry) => (
              <li key={entry.slug} className="flex flex-col gap-4 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
                <div>
                  <h2 className="font-semibold">{entry.name}</h2>
                  {entry.description && <p className="mt-1 line-clamp-2 text-sm text-zinc-600 dark:text-zinc-400">{entry.description}</p>}
                  {entry.actions > 0 && <p className="mt-2 text-xs text-zinc-500">{entry.actions} supported actions</p>}
                </div>
                <div className="mt-auto flex items-center justify-between gap-2">
                  {entry.status === "connected"
                    ? <span className="text-sm text-emerald-700 dark:text-emerald-400">Connected</span>
                    : <a href={`${appAuthorizePath(entry.slug)}?${new URLSearchParams({ return_to: returnTo })}`}
                        aria-label={`${entry.status === "reconnect" ? "Reconnect" : "Connect"} ${entry.name}`}
                        className="rounded-lg bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white dark:bg-zinc-100 dark:text-zinc-900">
                        {entry.status === "reconnect" ? "Reconnect" : "Connect"}
                      </a>}
                  {entry.status !== "available" && (
                    <button type="button" disabled={busy !== null} aria-label={`Disconnect ${entry.name}`}
                      onClick={() => void disconnect(entry)} className="text-sm text-zinc-600 underline dark:text-zinc-400">
                      {busy === entry.slug ? "Disconnecting…" : "Disconnect"}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {results.length > pageSize && <button type="button" onClick={() => setPageSize((size) => size + 24)}
            className="mt-5 rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700">Show more apps</button>}
        </>
      )}
      <Link href="/app/connections" className="mt-6 inline-block text-sm text-zinc-600 underline dark:text-zinc-400">Manage other connections</Link>
    </main>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AppLogo } from "@/components/app-logo";
import { DemoIcon } from "@/components/demo/demo-icon";
import styles from "@/components/marketing.module.css";
import { BackToChat } from "@/components/back-to-chat";
import { SidebarActionMenu } from "@/components/sidebar-action-menu";
import { authRedirectHref } from "@/lib/auth/auth-redirect";
import { appAuthorizePath, matchesApp, type AppConnectionStatus, type ComposioApp } from "@/lib/integrations/composio/contract";

type AppEntry = ComposioApp & { status?: AppConnectionStatus };
type Catalog = { enabled: boolean; apps: AppEntry[] };
type AppsCatalogProps = {
  app?: string;
  returnTo: string;
  fromAccount: boolean;
  connection?: "connected" | "error";
} | { publicCatalog: { enabled: boolean; apps: ComposioApp[] } | null };

const actionClass = "inline-flex min-h-10 items-center justify-center rounded-lg border border-zinc-300 px-3 text-sm font-medium text-zinc-800 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-800";

function AppRow({ entry, returnQuery, busy, onDisconnect }: {
  entry: AppEntry;
  returnQuery: string | null;
  busy: string | null;
  onDisconnect: (entry: AppEntry) => void;
}) {
  const isPublic = returnQuery === null;
  const connected = !isPublic && entry.status === "connected";
  const reconnect = !isPublic && entry.status === "reconnect";
  const connectLabel = reconnect ? "Reconnect" : "Connect";
  const connectHref = isPublic
    ? authRedirectHref("/signup", `/app/apps?${new URLSearchParams({ app: entry.slug })}`)
    : `${appAuthorizePath(entry.slug)}?${returnQuery}`;

  return (
    <li className={`flex min-w-0 items-center gap-3 ${isPublic ? styles.appRow : "border-b border-zinc-200/80 py-2.5 dark:border-zinc-800"}`}>
      <AppLogo key={entry.logoUrl} name={entry.name} logoUrl={entry.logoUrl} />
      <div className="min-w-0 flex-1">
        <h3 className="wrap-break-word text-sm font-semibold">{entry.name}</h3>
        {entry.description && <p className={`mt-0.5 line-clamp-2 wrap-break-word text-sm leading-snug ${isPublic ? styles.muted : "text-zinc-600 dark:text-zinc-400"}`}>{entry.description}</p>}
        {connected && <p className="mt-1 flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />Connected
        </p>}
        {reconnect && <p className="mt-1 text-xs font-medium text-amber-800 dark:text-amber-400">Sign-in needed</p>}
      </div>
      <div className="flex shrink-0 flex-col items-stretch gap-1.5">
        {!connected && (
          <a href={connectHref} aria-label={`${connectLabel} ${entry.name}`}
            className={isPublic ? styles.compactAction : actionClass}>
            {connectLabel}
          </a>
        )}
        {(connected || reconnect) && (
          <SidebarActionMenu label={`Manage ${entry.name}`} className={actionClass} disabled={busy !== null}
            actions={[{ label: "Disconnect", ariaLabel: `Disconnect ${entry.name}`, danger: true, onSelect: () => onDisconnect(entry) }]}>
            {busy === entry.slug ? "Disconnecting…" : "Manage"}
          </SidebarActionMenu>
        )}
      </div>
    </li>
  );
}

export function AppsCatalog(props: AppsCatalogProps) {
  const isPublic = "publicCatalog" in props;
  const workspace = isPublic ? null : props;
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [search, setSearch] = useState(workspace?.app ?? "");
  const [error, setError] = useState("");
  const [pageSize, setPageSize] = useState(24);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState(workspace?.connection === "connected" ? "Account connected." : "");
  const searchInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isPublic) return;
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
  }, [isPublic, refresh]);

  async function disconnect(entry: AppEntry) {
    setBusy(entry.slug);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/apps/${encodeURIComponent(entry.slug)}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      setCatalog((current) => current && ({
        ...current, apps: current.apps.map((app) => app.slug === entry.slug ? { ...app, status: "available" } : app),
      }));
      setNotice(`${entry.name} disconnected.`);
      searchInput.current?.focus();
    } catch {
      setError(`Couldn’t disconnect ${entry.name}. Open Manage to try again.`);
    } finally {
      setBusy(null);
    }
  }

  const data = isPublic ? props.publicCatalog : catalog;
  const entries: AppEntry[] = data?.apps ?? [];
  const selected = search === workspace?.app ? entries.find((entry) => entry.slug === search) : undefined;
  const results = selected ? [selected] : entries.filter((entry) => matchesApp(entry, search));
  const saved = results.filter((entry) => !isPublic && (entry.status === "connected" || entry.status === "reconnect"))
    .sort((a, b) => Number(b.status === "connected") - Number(a.status === "connected"));
  const available = results.filter((entry) => isPublic || !entry.status || entry.status === "available");
  const returnQuery = workspace ? new URLSearchParams({ return_to: workspace.returnTo }).toString() : null;
  const Container = isPublic ? "div" : "main";
  const mutedClass = isPublic ? styles.muted : "text-zinc-600 dark:text-zinc-400";

  function renderApp(entry: AppEntry) {
    return <AppRow key={entry.slug} entry={entry} returnQuery={returnQuery} busy={busy}
      onDisconnect={(app) => void disconnect(app)} />;
  }

  return (
    <Container className={isPublic ? undefined : "mx-auto min-h-dvh max-w-5xl px-4 py-7 text-zinc-900 sm:px-8 sm:py-10 dark:text-zinc-100"}>
      <header className={isPublic ? styles.pageIntro : "mb-6 flex items-start justify-between gap-3"}>
        <div>
          <h1 className={isPublic ? styles.pageTitle : "text-3xl font-semibold tracking-tight"}>Apps</h1>
          <p className={isPublic ? undefined : `mt-2 text-sm ${mutedClass}`}>
            {isPublic ? "Find the apps you want to use with your TackUI agents." : "Connect an account once and use it with agents that have access to the app."}
          </p>
        </div>
        {workspace && <BackToChat href={workspace.returnTo !== "/app/apps" ? workspace.returnTo : workspace.fromAccount ? "/app/account" : "/app"}
          label={workspace.fromAccount ? "Account settings" : "Back to chat"} />}
      </header>

      {notice && <p role="status" className="mb-4 text-sm text-emerald-700 dark:text-emerald-400">{notice}</p>}
      {workspace?.connection === "error" && <p role="alert" className="mb-4 text-sm text-red-700 dark:text-red-400">The connection couldn’t be verified. Start the connection again from this page.</p>}
      {error && (
        <p role="alert" className="mb-4 text-sm text-red-700 dark:text-red-400">
          {error}{" "}
          {!catalog && <button type="button" className="underline" onClick={() => { setError(""); setRefresh((value) => value + 1); }}>Try again</button>}
        </p>
      )}
      {isPublic && !data && (
        <p role="alert" className={`text-sm ${styles.muted}`}>
          Couldn’t load apps. <a href="/apps" className={styles.textLink}>Try again</a>
        </p>
      )}
      {!isPublic && !catalog && !error && <p role="status" className="text-sm text-zinc-500">Loading apps…</p>}
      {data?.enabled === false && <p className={`text-sm ${mutedClass}`}>
        {isPublic ? "The Apps catalog is currently unavailable." : "Ask your TackUI administrator to enable the Apps catalog."}
      </p>}
      {data?.enabled && (
        <>
          <div className={isPublic ? styles.appSearch : "mb-6"}>
            {isPublic && <DemoIcon name="search" className={styles.searchIcon} />}
            <input ref={searchInput} type="search" aria-label="Search apps" placeholder="Search apps…" value={search}
              onChange={(event) => { setSearch(event.target.value); setPageSize(24); }}
              className={isPublic ? styles.searchInput : "min-h-11 w-full rounded-lg border border-zinc-300 bg-white px-3 text-sm placeholder:text-zinc-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500 dark:border-zinc-700 dark:bg-zinc-900 dark:placeholder:text-zinc-400"} />
          </div>
          {results.length === 0 && <p className={`text-sm ${mutedClass}`}>{search.trim() ? "No matching apps." : "No apps available."}</p>}
          {saved.length > 0 && (
            <section aria-labelledby="your-apps" className="mb-8">
              <h2 id="your-apps" className="text-lg font-semibold tracking-tight">Your apps</h2>
              <ul className="mt-1 grid gap-x-8 md:grid-cols-2">{saved.map(renderApp)}</ul>
            </section>
          )}
          {available.length > 0 && (
            <section aria-labelledby="explore-apps">
              <h2 id="explore-apps" className={isPublic ? styles.cardTitle : "text-lg font-semibold tracking-tight"}>Explore apps</h2>
              <ul className={`grid md:grid-cols-2 ${isPublic ? styles.appList : "mt-1 gap-x-8"}`}>{available.slice(0, pageSize).map(renderApp)}</ul>
              {available.length > pageSize && <button type="button" onClick={() => setPageSize((size) => size + 24)}
                className={`mt-5 ${isPublic ? styles.secondaryAction : actionClass}`}>Show more apps</button>}
            </section>
          )}
        </>
      )}
      {workspace && <Link href="/app/connections" className="mt-6 inline-block text-sm text-zinc-600 underline dark:text-zinc-400">Manage other connections</Link>}
    </Container>
  );
}

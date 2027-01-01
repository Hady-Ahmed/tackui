"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { BackToChat } from "@/components/back-to-chat";
import { WorkspaceDataNav } from "@/components/workspace-data-nav";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { extractErrorMessage } from "@/components/builder/builder-config";
import {
  DATA_SOURCE_ENGINES, DATA_SOURCE_GUIDE_FIELDS, dataSourceGuideFields, dataSourceGuideSchema,
  testDataSourceSchema, type DataSourceEngine, type DataSourceSettings, type DataSourceSummary,
} from "@/lib/data-sources/contract";

export interface DataSourcesResponse {
  sources: DataSourceSummary[];
  canManage: boolean;
  allowPrivate: boolean;
}

const input = "w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-sm text-zinc-900 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/30 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100";
const primary = "rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:opacity-50";
const secondary = "rounded-lg border border-zinc-300 px-4 py-2.5 text-sm font-medium hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800";
const muted = "text-sm text-zinc-600 dark:text-zinc-400";
const errorStyle = "rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200";

export async function fetchDataSources(signal?: AbortSignal): Promise<DataSourcesResponse> {
  const res = await fetch("/api/data-sources", { signal, cache: "no-store" });
  if (!res.ok) throw new Error("Couldn’t load data sources.");
  return res.json();
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="grid min-w-0 content-start gap-1.5 text-sm font-medium">
    {label}
    {children}
    {hint && <span className="text-xs font-normal text-zinc-600 dark:text-zinc-400">{hint}</span>}
  </label>;
}

function initialSettings(engine: DataSourceEngine): DataSourceSettings {
  if (engine === "snowflake") {
    return { engine, account: "", username: "", database: "", warehouse: "" };
  }
  return { engine, host: "", port: DATA_SOURCE_ENGINES[engine].port, database: "", username: "", tls: true };
}

function SourceEditor({ source, allowPrivate, onSaved, onCancel }: {
  source?: DataSourceSummary;
  allowPrivate: boolean;
  onSaved: (source: DataSourceSummary & { hasReadableObjects: boolean }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(source?.name ?? "");
  const [settings, setSettings] = useState(source?.settings ?? initialSettings("postgres"));
  const [port, setPort] = useState(settings.engine === "snowflake" ? "" : String(settings.port));
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sample, setSample] = useState<string[] | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => nameRef.current?.focus(), []);

  function edit(next: DataSourceSettings) {
    setSettings(next);
    setSample(null);
    setError(null);
  }

  async function submit(mode: "test" | "save") {
    if (busy || !formRef.current?.reportValidity()) return;
    const connection = settings.engine === "snowflake" ? settings : { ...settings, port: Number(port) };
    const parsed = testDataSourceSchema.safeParse({
      id: source?.id, name, settings: connection, ...(secret ? { secret } : {}),
    });
    setError(null);
    if (!parsed.success) {
      setSample(null);
      setError(parsed.error.issues[0]?.message ?? "Check the connection settings.");
      return;
    }
    const { id, ...body } = parsed.data;
    setBusy(mode);
    try {
      const endpoint = mode === "test" ? "/api/data-sources/test" : id ? `/api/data-sources/${id}` : "/api/data-sources";
      const response = await fetch(endpoint, {
        method: mode === "save" && id ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "test" ? parsed.data : body),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        setSample(null);
        setError(extractErrorMessage(result, "Couldn’t connect to the database. Try again."));
        return;
      }
      if (mode === "test") setSample(result.objects);
      else onSaved(result);
    } catch {
      setSample(null);
      setError("Couldn’t reach TackUI. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    void submit("save");
  }

  return (
    <section aria-labelledby="source-editor" className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900 sm:p-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="source-editor" className="text-lg font-semibold">{source ? "Edit data source" : "Connect a database"}</h2>
          <p className={`mt-1 ${muted}`}>Use a dedicated read-only database login.</p>
        </div>
        <button type="button" onClick={onCancel} disabled={!!busy} className="shrink-0 rounded-md px-2 py-1 text-sm font-medium text-zinc-600 hover:underline focus-visible:outline-2 focus-visible:outline-blue-500 disabled:opacity-50 dark:text-zinc-300">Cancel</button>
      </div>
      <form ref={formRef} onSubmit={save} className="mt-5 space-y-5">
        <fieldset disabled={busy !== null} className="grid gap-4 sm:grid-cols-2">
          <Field label="Source name" hint="Agent authors will see this name in the builder.">
            <input ref={nameRef} className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Production reporting" required maxLength={100} />
          </Field>
          <Field label="Database engine">
            <select className={input} value={settings.engine} onChange={(e) => {
              const next = initialSettings(e.target.value as DataSourceEngine);
              edit(next);
              setPort(next.engine === "snowflake" ? "" : String(next.port));
              setSecret("");
            }}>
              {Object.entries(DATA_SOURCE_ENGINES).map(([id, engine]) => <option key={id} value={id}>{engine.label}</option>)}
            </select>
          </Field>
          {settings.engine === "snowflake" ? (
            <>
              <Field label="Account identifier" hint="Use the organization-account format from Snowflake.">
                <input className={input} value={settings.account} required placeholder="myorg-myaccount" onChange={(e) => edit({ ...settings, account: e.target.value })} />
              </Field>
              <Field label="Warehouse">
                <input className={input} value={settings.warehouse} required onChange={(e) => edit({ ...settings, warehouse: e.target.value })} />
              </Field>
              <Field label="Role (optional)" hint="Leave blank to use the login’s default role.">
                <input className={input} value={settings.role ?? ""} onChange={(e) => edit({ ...settings, role: e.target.value })} />
              </Field>
            </>
          ) : (
            <>
              <Field label="Host" hint="Enter the database hostname without a connection URL.">
                <input className={input} value={settings.host} required placeholder="db.example.com" onChange={(e) => edit({ ...settings, host: e.target.value })} />
              </Field>
              <Field label="Port">
                <input className={input} value={port} type="number" inputMode="numeric" min={1} max={65535} required onChange={(e) => { setPort(e.target.value); setSample(null); setError(null); }} />
              </Field>
            </>
          )}
          <Field label="Database name">
            <input className={input} value={settings.database} required onChange={(e) => edit({ ...settings, database: e.target.value })} />
          </Field>
          <Field label="Username">
            <input className={input} value={settings.username} autoComplete="off" required onChange={(e) => edit({ ...settings, username: e.target.value })} />
          </Field>
          <div className="sm:col-span-2">
            <Field
              label={settings.engine === "snowflake" ? "Private key (PEM)" : "Password"}
              hint={source ? "Leave blank to keep the current credential when the connection settings are unchanged." : settings.engine === "snowflake" ? "Paste the unencrypted PEM key for a Snowflake service user." : "TackUI saves this credential for future connections and never shows it again."}
            >
              {settings.engine === "snowflake" ? (
                <textarea className={`${input} font-mono`} rows={4} value={secret} spellCheck={false} required={!source}
                  onChange={(e) => { setSecret(e.target.value); setSample(null); setError(null); }} />
              ) : (
                <input className={input} type="password" value={secret} required={!source} autoComplete="new-password"
                  onChange={(e) => { setSecret(e.target.value); setSample(null); setError(null); }} />
              )}
            </Field>
          </div>
          {allowPrivate && settings.engine !== "snowflake" && (
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input type="checkbox" className="size-4 accent-blue-600" checked={settings.tls} onChange={(e) => edit({ ...settings, tls: e.target.checked })} />
              Require a verified TLS connection
            </label>
          )}
        </fieldset>
        {error && <p role="alert" className={errorStyle}>{error}</p>}
        {sample && (
          <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
            <p className="font-semibold">Connection successful</p>
            <p className="mt-1 break-words">{sample.length ? `Objects found include ${sample.join(", ")}.` : "Didn’t find any tables or views. Check this login’s grants before attaching the source."}</p>
          </div>
        )}
        <div className="space-y-3 border-t border-zinc-200 pt-4 dark:border-zinc-800">
          <p className={muted}>Anyone in this workspace who runs an agent with this source can query data the saved login can read.</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => void submit("test")} disabled={!!busy} className={secondary}>{busy === "test" ? "Testing…" : "Test connection"}</button>
            <button type="submit" disabled={!!busy} className={primary}>{busy === "save" ? "Checking and saving…" : "Save data source"}</button>
          </div>
        </div>
      </form>
    </section>
  );
}

const guideExamples = {
  whenToUse: "Use for daily oil and gas volumes by well or field.",
  importantTables: "reporting.daily_production — one row per well per day. Join reporting.wells on well_id for field names.",
  definitionsAndCaveats: "Oil is in barrels. Gas is in Mcf. The current day is incomplete until the next morning.",
};

function SourceGuideEditor({ source, onSaved, onCancel }: {
  source: DataSourceSummary;
  onSaved: (source: DataSourceSummary) => void;
  onCancel: () => void;
}) {
  const [guide, setGuide] = useState(source.guide ?? dataSourceGuideSchema.parse({}));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const firstField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => firstField.current?.focus(), []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setError(null);
    const parsed = dataSourceGuideSchema.safeParse(guide);
    if (!parsed.success) {
      setError("Check the guide text and field lengths, then try again.");
      return;
    }
    setSaving(true);
    try {
      const response = await fetch(`/api/data-sources/${source.id}/guide`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed.data),
      });
      const result = await response.json().catch(() => null);
      if (response.ok) onSaved(result);
      else setError(extractErrorMessage(result, "Couldn’t save the source guide. Try again."));
    } catch {
      setError("Couldn’t reach TackUI. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="guide-editor" className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900 sm:p-6">
      <h2 id="guide-editor" className="break-words text-lg font-semibold">Source guide for {source.name}</h2>
      <p className={`mt-1 max-w-xl ${muted}`}>Agents receive this guide whenever they run with this source attached. Workspace members can view it. Keep credentials out of the guide.</p>
      <form onSubmit={save} className="mt-5 space-y-4">
        <fieldset disabled={saving} className="grid gap-4">
          {dataSourceGuideFields.map((field) => (
            <Field key={field} label={DATA_SOURCE_GUIDE_FIELDS[field].label}>
              <textarea className={`${input} resize-y font-normal placeholder:text-zinc-500 dark:placeholder:text-zinc-400`}
                ref={field === "whenToUse" ? firstField : undefined}
                rows={field === "whenToUse" ? 3 : 4} maxLength={DATA_SOURCE_GUIDE_FIELDS[field].maxLength} placeholder={guideExamples[field]}
                value={guide[field]} onChange={(event) => setGuide({ ...guide, [field]: event.target.value })} />
            </Field>
          ))}
        </fieldset>
        <p className={muted}>{source.guide ? "Leave any section blank. To remove the guide, clear all three sections and save." : "Fill in any sections that would help an agent use this source."}</p>
        {error && <p role="alert" className={errorStyle}>{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" disabled={saving} className={primary}>{saving ? "Saving…" : "Save guide"}</button>
          <button type="button" onClick={onCancel} disabled={saving} className={secondary}>Cancel</button>
        </div>
      </form>
    </section>
  );
}

type Editor = { kind: "connection"; source?: DataSourceSummary } | { kind: "guide"; source: DataSourceSummary };

export function DataSourcesPage({ openCreate = false, returnTo }: { openCreate?: boolean; returnTo?: string }) {
  const [data, setData] = useState<DataSourcesResponse | null>(null);
  const [editor, setEditor] = useState<Editor | null>(openCreate ? { kind: "connection" } : null);
  const [remove, setRemove] = useState<DataSourceSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; warning?: boolean } | null>(null);
  const editorTarget = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(openCreate);

  const refresh = useCallback((signal?: AbortSignal) => fetchDataSources(signal)
    .then((next) => {
      if (signal?.aborted) return;
      setData(next);
      setError(null);
    })
    .catch(() => {
      if (!signal?.aborted) setError("Couldn’t load data sources.");
    }), []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);
  useEffect(() => {
    if (editor && data?.canManage) editorTarget.current?.scrollIntoView?.({ block: "nearest" });
  }, [editor, data?.canManage]);

  useLayoutEffect(() => {
    if (editor || !restoreFocus.current) return;
    const trigger = returnFocus.current;
    const target = trigger?.isConnected && !trigger.disabled ? trigger : addButton.current;
    target?.focus();
    returnFocus.current = null;
    restoreFocus.current = false;
  }, [editor]);

  function openEditor(next: Editor, trigger: HTMLButtonElement | null) {
    returnFocus.current = trigger;
    restoreFocus.current = true;
    setNotice(null);
    setEditor(next);
  }

  function saveSource(source: DataSourceSummary, nextNotice: NonNullable<typeof notice>) {
    setData((previous) => previous && { ...previous, sources: [...previous.sources.filter((row) => row.id !== source.id), source].sort((a, b) => a.name.localeCompare(b.name)) });
    setNotice(nextNotice);
    setEditor(null);
  }

  async function deleteSource() {
    if (!remove || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const response = await fetch(`/api/data-sources/${remove.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Couldn’t remove that source. Refresh and try again.");
      setData((previous) => previous && { ...previous, sources: previous.sources.filter((source) => source.id !== remove.id) });
      setNotice({ message: `${remove.name} was removed.` });
      setRemove(null);
    } catch {
      setError("Couldn’t remove that source. Try again.");
      setRemove(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="min-h-dvh bg-zinc-50 text-zinc-900 dark:bg-black dark:text-zinc-100">
      <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6 sm:py-10">
        <header className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">Workspace data</h1>
          <BackToChat href={returnTo} label={returnTo ? "Back to conversation" : undefined} />
        </header>
        <WorkspaceDataNav current="sources" />
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className={`max-w-lg ${muted}`}>Connect workspace databases so agents can answer questions using the data those connections can read.</p>
          </div>
          {data?.canManage && !editor && <button ref={addButton} type="button" className={primary} onClick={() => openEditor({ kind: "connection" }, null)}>Add data source</button>}
        </div>
        {error && <div role="alert" className={errorStyle}>{error} <button type="button" className="ml-1 font-semibold underline" onClick={() => void refresh()}>Refresh</button></div>}
        {notice && <p role="status" className={notice.warning
          ? "rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
          : "text-sm text-emerald-800 dark:text-emerald-300"}>{notice.message}</p>}
        {!data && !error && <p role="status" className={muted}>Loading data sources…</p>}
        {data && (
          <div className="space-y-4">
            {!data.canManage && <p className={muted}>Ask a workspace admin to add or change a connection.</p>}
            {data.sources.length > 0 && (
              <ul aria-label="Workspace data sources" className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
                {data.sources.map((source) => (
                  <li key={source.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div className="min-w-0">
                      <p className="break-words font-semibold">{source.name}</p>
                      <p className={muted}>{DATA_SOURCE_ENGINES[source.engine].label}</p>
                    </div>
                    {data.canManage && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button type="button" aria-label={`${source.guide ? "Edit" : "Add"} guide for ${source.name}`} className={secondary} disabled={editor !== null}
                          onClick={(event) => openEditor({ kind: "guide", source }, event.currentTarget)}>{source.guide ? "Edit guide" : "Add guide"}</button>
                        <button type="button" aria-label={`Edit ${source.name}`} className={secondary} disabled={editor !== null}
                          onClick={(event) => openEditor({ kind: "connection", source }, event.currentTarget)}>Edit</button>
                        <button type="button" aria-label={`Remove ${source.name}`} disabled={editor !== null} className="rounded-lg px-3 py-2.5 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-300 dark:hover:bg-red-950/50" onClick={() => setRemove(source)}>Remove</button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {!editor && data.sources.length === 0 && (
              <div className="rounded-xl border border-dashed border-zinc-300 px-6 py-8 dark:border-zinc-700">
                <h2 className="font-semibold">No databases connected</h2>
                <p className={`mt-1 ${muted}`}>Once a database is connected, choose it under Data sources in the agent builder.</p>
              </div>
            )}
            {data.sources.length > 0 && <Link href="/agents" className="text-sm font-medium text-blue-700 hover:underline dark:text-blue-400">Open agent builder</Link>}
          </div>
        )}
        {editor && data?.canManage && (
          <div ref={editorTarget}>
            {editor.kind === "guide" ? (
              <SourceGuideEditor source={editor.source} onCancel={() => setEditor(null)} onSaved={(source) => {
                saveSource(source, { message: source.guide ? `Guide saved for ${source.name}.` : `Guide cleared for ${source.name}.` });
              }} />
            ) : (
              <SourceEditor source={editor.source} allowPrivate={data.allowPrivate} onCancel={() => setEditor(null)}
                onSaved={({ hasReadableObjects, ...source }) => saveSource(source, hasReadableObjects
                  ? { message: `${source.name} is ready to attach in the agent builder.` }
                  : { message: `${source.name} was saved. Ask the database owner to check the login’s grants before attaching it.`, warning: true })} />
            )}
          </div>
        )}
        {remove && (
          <ConfirmDialog label={`Remove ${remove.name}`}
            message={`Remove ${remove.name} from this workspace? Agents using it will need to detach it or choose another source before they can run.`}
            confirmLabel="Remove data source" confirmingLabel="Removing…" busy={deleting}
            onConfirm={() => void deleteSource()} onCancel={() => setRemove(null)} />
        )}
      </div>
    </main>
  );
}

"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ApprovedMcpServer } from "@/lib/connectors/approved-mcp";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { extractErrorMessage } from "@/components/builder/builder-config";

const endpoint = "/api/admin/platform/mcp-servers";
const empty: ApprovedMcpServer = { id: "", name: "", url: "", instructions: "", authMode: "none" };
const inputClass = "mt-1 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const linkClass = "text-sm font-medium text-blue-700 hover:underline dark:text-blue-400";
const buttonClass = "rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50";

export function ApprovedMcpAdmin() {
  const [servers, setServers] = useState<ApprovedMcpServer[] | null>(null);
  const [form, setForm] = useState<ApprovedMcpServer | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<ApprovedMcpServer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => fetch(endpoint).then(async (response) => {
    if (!response.ok) throw new Error();
    const data = await response.json();
    setServers(data.approvedServers);
    setError(null);
  }).catch(() => setError("Couldn’t load approved MCP servers.")), []);

  useEffect(() => { void load(); }, [load]);

  async function mutate(method: "POST" | "PATCH" | "DELETE", body: Partial<ApprovedMcpServer>) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        setError(extractErrorMessage(await response.json().catch(() => null), "Couldn’t save that change. Try again."));
        setPendingRemoval(null);
        return;
      }
      setForm(null);
      setPendingRemoval(null);
      await load();
    } catch {
      setError("Couldn’t reach TackUI. Try again.");
      setPendingRemoval(null);
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    const { id, name, url, instructions, authMode } = form;
    void mutate(id ? "PATCH" : "POST", { name, instructions, ...(id ? { id } : { url, authMode }) });
  }

  return (
    <section className="max-w-3xl space-y-5" aria-labelledby="approved-mcp-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-lg">
          <h2 id="approved-mcp-heading" className="text-lg font-semibold">Approved MCP servers</h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            Approve servers that catalog agents can use. Catalog agents use these endpoints directly. Servers that need a bearer token use each person’s own token.
          </p>
        </div>
        {!form && <button type="button" className={buttonClass} onClick={() => { setError(null); setForm(empty); }}>Approve a server</button>}
      </div>
      {error && <div role="alert" className="text-sm text-red-700 dark:text-red-300">
        {error} {servers === null && <button type="button" onClick={() => void load()} className={linkClass}>Try again</button>}
      </div>}
      {form && (
        <form onSubmit={save} className="space-y-4 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-950 sm:p-5">
          <h3 className="font-medium">{form.id ? "Edit approved server" : "Approve an MCP server"}</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-sm font-medium">Display name
              <input className={inputClass} value={form.name} required maxLength={120}
                onChange={(event) => setForm({ ...form, name: event.target.value })} />
            </label>
            <label className="text-sm font-medium">MCP endpoint URL
              <input className={inputClass} type="url" readOnly={Boolean(form.id)} value={form.url} required maxLength={2000}
                onChange={(event) => setForm({ ...form, url: event.target.value })} />
            </label>
          </div>
          <label className="block text-sm font-medium">Authentication in catalog agents
            <select className={inputClass} disabled={Boolean(form.id)} value={form.authMode}
              onChange={(event) => setForm({ ...form, authMode: event.target.value === "bearer" ? "bearer" : "none" })}>
              <option value="none">No credentials needed</option>
              <option value="bearer">Each user adds a bearer token</option>
            </select>
          </label>
          <label className="block text-sm font-medium">Setup instructions <span className="font-normal text-zinc-500">(optional)</span>
            <textarea className={inputClass} rows={2} value={form.instructions} maxLength={1000}
              onChange={(event) => setForm({ ...form, instructions: event.target.value })} />
            <span className="mt-1 block text-xs font-normal text-zinc-600 dark:text-zinc-400">Tell users where to get their token or what access is needed. Keep credentials out of these instructions.</span>
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" className={buttonClass} disabled={busy}>{busy ? "Saving…" : form.id ? "Save changes" : "Approve server"}</button>
            <button type="button" className={linkClass} disabled={busy} onClick={() => setForm(null)}>Cancel</button>
          </div>
        </form>
      )}
      {servers === null && !error && <p role="status" className="text-sm text-zinc-500">Loading approved MCP servers…</p>}
      {servers?.length === 0 && <p className="rounded-lg border border-dashed border-zinc-300 p-4 text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-400">There are no approved MCP servers yet.</p>}
      {!!servers?.length && (
        <ul className="divide-y divide-zinc-200 rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-950">
          {servers.map((server) => <li key={server.id} className="flex flex-wrap items-start justify-between gap-3 p-4">
            <div className="min-w-0">
              <p className="font-medium">{server.name}</p>
              <p className="break-all text-sm text-zinc-600 dark:text-zinc-400">{server.url}</p>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">{server.authMode === "bearer" ? "Personal bearer token" : "No credentials needed"}</p>
              {server.instructions && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-zinc-600 dark:text-zinc-400">{server.instructions}</p>}
            </div>
            <div className="flex shrink-0 gap-3">
              <button type="button" className={linkClass} disabled={busy} onClick={() => { setError(null); setForm(server); }}>Edit</button>
              <button type="button" className="text-sm font-medium text-red-700 hover:underline dark:text-red-400" disabled={busy} onClick={() => setPendingRemoval(server)}>Remove approval</button>
            </div>
          </li>)}
        </ul>
      )}
      {pendingRemoval && (
        <ConfirmDialog
          label={`Remove approval for ${pendingRemoval.name}?`}
          message="Listings that use this endpoint will be hidden from the catalog until the author replaces it or it’s approved again. Installed copies using the approved endpoint will pause. Saved workspace connections stay in place."
          confirmLabel="Remove approval"
          confirmingLabel="Removing…"
          busy={busy}
          onConfirm={() => void mutate("DELETE", { id: pendingRemoval.id })}
          onCancel={() => setPendingRemoval(null)}
        />
      )}
    </section>
  );
}

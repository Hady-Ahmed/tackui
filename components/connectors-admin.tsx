"use client";

import { useState } from "react";
import type { ApprovedMcpServer } from "@/lib/connectors/approved-mcp";
import type { PublicConnector } from "@/lib/connectors/connector-store";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { extractErrorMessage } from "@/components/builder/builder-config";

interface FormState {
  name: string;
  url: string;
  token: string;
  clearToken: boolean;
  editing: PublicConnector | null;
  approvedId?: string;
}

const newServer: FormState = { name: "", url: "", token: "", clearToken: false, editing: null };

function approvedForm(server?: ApprovedMcpServer): FormState {
  if (!server) return newServer;
  const name = server.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 100);
  return { ...newServer, name, url: server.url, approvedId: server.id };
}

export function ConnectorsAdmin({
  connectors,
  connectorsError,
  refresh,
  openCreate = false,
  approvedServers = [],
  initialApproved,
  isSaas = false,
}: {
  connectors: PublicConnector[] | null;
  connectorsError: string | null;
  refresh: () => Promise<void>;
  openCreate?: boolean;
  approvedServers?: ApprovedMcpServer[];
  initialApproved?: ApprovedMcpServer;
  isSaas?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(() => openCreate ? approvedForm(initialApproved) : null);
  const selectedApproved = approvedServers.find(({ id }) => id === form?.approvedId);
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // The styled delete confirm's pending target (#518) — the connector
  // captured at ask time; null = no ask open.
  const [pendingDelete, setPendingDelete] = useState<PublicConnector | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ id: string; tools?: string[]; error?: string } | null>(null);

  const openEdit = (connector: PublicConnector) => {
    setForm({
      name: connector.name,
      url: connector.url,
      token: "",
      clearToken: false,
      editing: connector,
    });
    setFieldErrors({});
    setError(null);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    // Client-side validation mirrors the store's zod schemas. The regex
    // check is conditional so an empty name reports "required", not the
    // charset rule (the second check used to overwrite the first — the
    // first thing an empty-form submitter saw was the wrong answer).
    const errors: Record<string, string> = {};
    if (!form.name.trim()) errors.name = "Name is required";
    else if (!/^[\w-]+$/.test(form.name.trim())) errors.name = "Name must be a-z, 0-9, - or _";
    if (!form.editing && connectors?.some(({ name }) => name === form.name.trim())) {
      errors.name = "A server with this name already exists. Choose a different name or edit the existing server.";
    }
    if (!form.url.trim()) errors.url = "URL is required";
    if (Object.keys(errors).length) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      const res = await fetch("/api/connectors", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(connectorUpsertPayload(form)),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(extractErrorMessage(data, `Couldn’t save the MCP server (${res.status}).`));
        return;
      }
      setForm(null);
      setTestResult(null);
      await refresh();
    } catch {
      setError("Couldn't reach the server — please try again.");
    } finally {
      setSaving(false);
    }
  };

  /** The row's Delete click (#518): opens the styled confirm with the
   *  connector captured at ask time, instead of the native `confirm()`. */
  const requestRemove = (connector: PublicConnector) => {
    setPendingDelete(connector);
  };

  /** The dialog's confirmed Delete — the SAME delete mechanics the
   *  native confirm used to gate (#518 changes the ask, not the
   *  delete). The dialog stays up and locks while the round-trip is in
   *  flight, and closes on any outcome — an error surfaces on the
   *  section's error band behind the dismissed dialog. */
  const confirmRemove = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(
        `/api/connectors/${encodeURIComponent(pendingDelete.name)}`,
        {
          method: "DELETE",
        },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(extractErrorMessage(data, `Failed to delete the connector (${res.status})`));
        setPendingDelete(null);
        return;
      }
      setPendingDelete(null);
      await refresh();
    } catch {
      setError("Couldn't reach the server — please try again.");
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const cancelRemove = () => {
    if (!deleting) setPendingDelete(null);
  };

  async function testConnection(server: PublicConnector) {
    setTesting(server.id);
    setTestResult(null);
    try {
      const res = await fetch(`/api/connectors/${encodeURIComponent(server.name)}/test`, { method: "POST" });
      const data = await res.json();
      setTestResult(res.ok
        ? { id: server.id, tools: data.tools }
        : { id: server.id, error: extractErrorMessage(data, "Couldn’t test the MCP server.") });
    } catch {
      setTestResult({ id: server.id, error: "Couldn’t reach TackUI. Try again." });
    } finally {
      setTesting(null);
    }
  }

  return (
    <section id="connectors" className="scroll-mt-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">MCP servers</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Add a server once, then select it to give an agent or mission access to its tools.
            Everyone in this workspace can use the servers you set up. Agents can use custom servers here.
            Publishing to the catalog requires platform-approved servers.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setForm(newServer);
            setFieldErrors({});
            setError(null);
          }}
          className="shrink-0 rounded-lg border border-zinc-200 bg-white px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          Add MCP server
        </button>
      </div>

      {connectorsError && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {connectorsError}
          <button type="button" onClick={() => void refresh()} className="font-medium underline">Try again</button>
        </div>
      )}

      {error && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </div>
      )}

      {form && (
        <form
          onSubmit={save}
          className="mb-6 rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950"
        >
          {!form.editing && approvedServers.length > 0 && (
            <div className="mb-4 space-y-2">
              <Field label="Choose a server" hint="Approved servers can be used in catalog agents.">
                <select value={form.approvedId ?? ""} className={inputClass()}
                  onChange={(event) => {
                    setForm(approvedForm(approvedServers.find(({ id }) => id === event.target.value)));
                    setFieldErrors({});
                    setError(null);
                  }}>
                  <option value="">Custom server</option>
                  {approvedServers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </Field>
              {selectedApproved?.instructions && <p className="whitespace-pre-wrap text-sm text-zinc-600 dark:text-zinc-400">{selectedApproved.instructions}</p>}
            </div>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label="Name"
              error={fieldErrors.name}
              hint={
                form.editing
                  ? "This name is fixed after you add the server."
                  : "Choose a recognizable name using letters, digits, hyphens or underscores."
              }
            >
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className={inputClass(Boolean(form.editing))}
                placeholder="github"
                disabled={Boolean(form.editing)}
              />
            </Field>
            <Field
              label="MCP endpoint URL"
              error={fieldErrors.url}
              hint={isSaas ? "Use a publicly reachable Streamable HTTP endpoint." : "Use the server’s Streamable HTTP endpoint."}
            >
              <input
                value={form.url}
                readOnly={Boolean(selectedApproved)}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
                className={inputClass()}
                placeholder="https://mcp.example.com/mcp"
              />
            </Field>
          </div>
          <Field
            label="Bearer token (optional)"
            hint={form.editing?.hasToken ? "Leave blank to keep the saved token." : "Enter a token if this server requires authentication."}
          >
            <input
              type="password"
              value={form.token}
              onChange={(e) => setForm({ ...form, token: e.target.value })}
              className={inputClass()}
              placeholder="Bearer token (optional)"
            />
          </Field>
          {form.editing?.hasToken && (
            <label className="mt-2 flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
              <input
                type="checkbox"
                checked={form.clearToken}
                onChange={(e) => setForm({ ...form, clearToken: e.target.checked })}
                className="h-4 w-4 rounded border-zinc-300 text-blue-600 dark:border-zinc-600"
              />
              Clear the stored token
            </label>
          )}
          {form.clearToken && (
            <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
              The stored token will be cleared on save.
            </p>
          )}
          <div className="mt-4 flex items-center gap-3">
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save server"}
            </button>
            <button
              type="button"
              onClick={() => setForm(null)}
              className="rounded-lg border border-zinc-200 px-4 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {connectors === null && !connectorsError && (
        <p className="text-sm text-zinc-400">Loading…</p>
      )}
      {connectors !== null && (
        <ul className="space-y-2">
          {connectors.map((c) => (
            <li
              key={c.name}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950"
            >
              <div className="min-w-0">
                <p className="font-medium text-zinc-900 dark:text-zinc-50">{c.name}</p>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">{c.approvedName ? `Approved for catalog · ${c.approvedName}` : "Workspace only"}</p>
                <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">{c.url}</p>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={
                    c.tokenUndecryptable
                      ? "rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                      : "rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                  }
                >
                  {c.tokenUndecryptable ? "Token needs attention" : c.hasToken ? "Token saved" : "No token"}
                </span>
                <button
                  type="button"
                  disabled={testing !== null}
                  onClick={() => void testConnection(c)}
                  className="text-xs font-medium text-blue-700 hover:underline disabled:opacity-50 dark:text-blue-400"
                >
                  {testing === c.id ? "Testing…" : "Test connection"}
                </button>
                <button
                  type="button"
                  onClick={() => openEdit(c)}
                  className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Edit
                </button>
                <button
                  type="button"
                  onClick={() => requestRemove(c)}
                  className="text-xs font-medium text-red-600 hover:underline dark:text-red-400"
                >
                  Delete
                </button>
              </div>
              {testResult?.id === c.id && (
                <div className="basis-full border-t border-zinc-200 pt-2 text-sm dark:border-zinc-800" role="status">
                  {testResult.error ? (
                    <p className="text-red-700 dark:text-red-300">{testResult.error}</p>
                  ) : (
                    <details className="text-zinc-600 dark:text-zinc-300">
                      <summary className="cursor-pointer font-medium">
                        Connected · {testResult.tools?.length ?? 0} {testResult.tools?.length === 1 ? "tool" : "tools"} found
                      </summary>
                      {testResult.tools?.length ? (
                        <ul className="mt-2 list-inside list-disc text-xs">
                          {testResult.tools.map((tool) => <li key={tool}>{tool}</li>)}
                        </ul>
                      ) : <p className="mt-2 text-xs">This server didn’t offer any tools.</p>}
                    </details>
                  )}
                </div>
              )}
            </li>
          ))}
          {connectors.length === 0 && (
            <li className="rounded-xl border border-dashed border-zinc-200 px-4 py-6 text-center text-sm text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
              No MCP servers in this workspace yet.
            </li>
          )}
        </ul>
      )}

      {pendingDelete && (
        <ConfirmDialog
          label={`Delete MCP server "${pendingDelete.name}"`}
          message={`Delete "${pendingDelete.name}"? Agents and missions that use it may stop running. To restore access, add a replacement server and select it in each affected agent or mission.`}
          confirmLabel="Delete"
          confirmingLabel="Deleting…"
          busy={deleting}
          onConfirm={() => void confirmRemove()}
          onCancel={cancelRemove}
        />
      )}
    </section>
  );
}

/**
 * The PUT /api/connectors body. Token semantics: a blank token field omits
 * the field entirely (preserve), the "Clear token" checkbox sends "" to
 * clear it, and a typed value replaces it.
 */
export function connectorUpsertPayload(form: {
  name: string;
  url: string;
  token: string;
  clearToken: boolean;
}): { name: string; url: string; token?: string } {
  if (form.clearToken) return { name: form.name.trim(), url: form.url.trim(), token: "" };
  if (form.token.trim()) return { name: form.name.trim(), url: form.url.trim(), token: form.token.trim() };
  return { name: form.name.trim(), url: form.url.trim() };
}

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {label}
      </span>
      {children}
      {error && (
        <span className="mt-1 block text-[11px] text-red-600 dark:text-red-400">{error}</span>
      )}
      {hint && !error && (
        <span className="mt-1 block text-[11px] text-zinc-400">{hint}</span>
      )}
    </label>
  );
}

function inputClass(disabled = false): string {
  return [
    "w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 outline-none transition-colors",
    "focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50",
    disabled ? "opacity-60" : "",
  ].join(" ");
}

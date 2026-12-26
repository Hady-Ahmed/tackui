"use client";

import { useEffect, useRef, useState } from "react";
import { useDialogFocus } from "@/components/use-dialog-focus";
import { ModalShell } from "@/components/modal-shell";
import type { McpSelections, McpSetup } from "@/lib/connectors/mcp-contract";

export function McpSetupFields({
  setup,
  selections,
  onChange,
  canManage,
  busy,
}: {
  setup: McpSetup;
  selections: McpSelections;
  onChange: (requiredId: string, serverId: string) => void;
  canManage: boolean;
  busy: boolean;
}) {
  const [refreshed, setRefreshed] = useState<McpSetup["servers"] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const servers = refreshed ?? setup.servers;
  async function refreshServers() {
    setRefreshing(true);
    setRefreshMessage(null);
    try {
      const response = await fetch("/api/connectors");
      if (!response.ok) throw new Error("Couldn’t refresh the server list.");
      const data = await response.json();
      setRefreshed(data.connectors);
      setRefreshMessage("Server list refreshed.");
    } catch {
      setRefreshMessage("Couldn’t refresh the server list. Try again.");
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Choose a connection from your workspace. We’ll check that it offers the tools and inputs this agent needs.
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
        {canManage && setup.requirements.some(({ approvedServerId }) => !approvedServerId) && (
          <a href="/app/mcp-servers?add=1" target="_blank" rel="noreferrer" className="font-medium text-blue-700 hover:underline dark:text-blue-400">
            Add MCP server (opens in a new tab)
          </a>
        )}
        {!canManage && (
          <p className="text-zinc-600 dark:text-zinc-400">Ask a workspace owner or admin to add any missing servers.</p>
        )}
        <button type="button" disabled={busy || refreshing} onClick={() => void refreshServers()} className="font-medium text-blue-700 hover:underline disabled:opacity-50 dark:text-blue-400">
          {refreshing ? "Refreshing…" : "Refresh servers"}
        </button>
      </div>
      {refreshMessage && <p role="status" className="text-xs text-zinc-600 dark:text-zinc-400">{refreshMessage}</p>}
      {setup.requirements.map((requirement) => {
        const selected = selections.find(({ requiredId }) => requiredId === requirement.id);
        const selectedId = selected?.serverId ?? "";
        const visibleId = servers.some(({ id }) => id === selectedId) ? selectedId : "";
        return (
          <fieldset key={requirement.id} className="space-y-2 rounded-lg border border-zinc-200 px-3 pb-3 dark:border-zinc-800">
            <legend className="px-1 text-sm font-medium">{requirement.name}</legend>
            {!!requirement.tools.length && (
              <details className="text-xs text-zinc-600 dark:text-zinc-400">
                <summary className="cursor-pointer">{requirement.tools.length} required {requirement.tools.length === 1 ? "tool" : "tools"}</summary>
                <ul className="mt-1 list-inside list-disc">
                  {requirement.tools.map((name) => <li key={name} className="break-all">{name}</li>)}
                </ul>
              </details>
            )}
            <label className="block space-y-1 text-xs font-medium">
              Workspace server
              <select
                aria-label={`Workspace server for ${requirement.name}`}
                value={visibleId}
                disabled={busy}
                onChange={(event) => onChange(requirement.id, event.target.value)}
                className="mt-1 block w-full rounded-md border border-zinc-300 bg-white px-2.5 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
              >
                <option value="">{servers.length ? "Choose a server…" : "No servers in this workspace"}</option>
                {servers.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            {canManage && requirement.approvedServerId && (
              <a href={`/app/mcp-servers?approved=${encodeURIComponent(requirement.approvedServerId)}`}
                target="_blank" rel="noreferrer" className="inline-block text-xs font-medium text-blue-700 hover:underline dark:text-blue-400">
                Connect {requirement.name} (opens in a new tab)
              </a>
            )}
            {requirement.error && selectedId === (requirement.selectedId ?? "") && (
              <p role="alert" className="break-words text-xs text-red-700 dark:text-red-300">{requirement.error}</p>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}

export function mcpSetupSelections(setup: McpSetup): McpSelections {
  return setup.requirements.map(({ id, selectedId }) => ({ requiredId: id, serverId: selectedId ?? "" }));
}

export function setMcpSelection(selections: McpSelections, requiredId: string, serverId: string): McpSelections {
  return selections.map((selection) => selection.requiredId === requiredId ? { requiredId, serverId } : selection);
}

export function McpSetupDialog({
  name, setup, canManage, busy, error, submitLabel, onSubmit, onClose,
}: {
  name: string;
  setup: McpSetup;
  canManage: boolean;
  busy: boolean;
  error?: string | null;
  submitLabel: string;
  onSubmit: (selections: McpSelections) => void;
  onClose: () => void;
}) {
  const [selections, setSelections] = useState(() => mcpSetupSelections(setup));
  const ref = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(ref, { initialFocus: () => cancelRef.current });
  useEffect(() => {
    if (busy) return;
    const keydown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [busy, onClose]);

  return (
    <ModalShell label="Set up MCP servers" panelRef={ref} panelClassName="max-h-[90dvh] w-full max-w-lg space-y-4 overflow-auto"
      onDismiss={busy ? undefined : onClose}>
        <div>
          <h2 className="text-lg font-semibold">Set up MCP servers</h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{name}</p>
        </div>
        <McpSetupFields setup={setup} selections={selections} canManage={canManage} busy={busy}
          onChange={(id, server) => setSelections((previous) => setMcpSelection(previous, id, server))} />
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" ref={cancelRef} disabled={busy} onClick={onClose} className="rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700">Cancel</button>
          <button type="button" disabled={busy || selections.some(({ serverId }) => !serverId)} onClick={() => onSubmit(selections)}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50">
            {busy ? "Checking servers…" : submitLabel}
          </button>
        </div>
    </ModalShell>
  );
}

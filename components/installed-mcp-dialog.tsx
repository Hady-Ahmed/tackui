"use client";

import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { McpSetupDialog } from "@/components/mcp-setup-dialog";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { McpSelections, McpSetup } from "@/lib/connectors/mcp-contract";

export function InstalledMcpDialog({ agent, canManage, onClose, onSaved }: {
  agent: PublicAgent;
  canManage: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [setup, setSetup] = useState<McpSetup | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const id = agent.id;
  const request = useCallback((mcpServers?: McpSelections) => fetch(`/api/agents/builder/${encodeURIComponent(id)}/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repairMcp: true, mcpServers }),
  })
    .then(async (response) => {
      const data = await response.json();
      if (data.code === "MCP_SETUP_REQUIRED" && data.mcpSetup) {
        setSetup(data.mcpSetup);
        return false;
      }
      if (!response.ok) {
        setError(data.error || "Couldn’t set up MCP servers.");
        return false;
      }
      return data.updated === true;
    })
    .catch(() => {
      setError("Couldn’t reach the server. Try again.");
      return false;
    })
    .finally(() => setBusy(false)), [id]);
  useEffect(() => { void request(); }, [request]);
  async function submit(selections?: McpSelections) {
    setBusy(true);
    setError(null);
    if (await request(selections)) onSaved();
  }

  if (!setup) {
    return <ConfirmDialog label="Set up MCP servers" message={error ?? "Checking this agent’s MCP server requirements…"}
      confirmLabel="Try again" confirmingLabel="Checking…" busy={busy} onCancel={onClose}
      onConfirm={() => void submit()} />;
  }

  return <McpSetupDialog name={agent.name} setup={setup} canManage={canManage} busy={busy} error={error}
    onClose={onClose} submitLabel="Check and save" onSubmit={(selections) => void submit(selections)} />;
}

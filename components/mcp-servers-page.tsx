"use client";

import { useCallback, useEffect, useState } from "react";
import { BackToChat } from "@/components/back-to-chat";
import { ConnectorsAdmin } from "@/components/connectors-admin";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import type { ApprovedMcpServer } from "@/lib/connectors/approved-mcp";
import type { PublicConnector } from "@/lib/connectors/connector-store";

export function McpServersPage({ openCreate, approvedId, isSaas, returnTo }: { openCreate: boolean; approvedId?: string; isSaas: boolean; returnTo?: string }) {
  const { canManage, loading } = useCanManageAgents();
  const [servers, setServers] = useState<PublicConnector[] | null>(null);
  const [approvedServers, setApprovedServers] = useState<ApprovedMcpServer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => fetch("/api/connectors")
    .then(async (response) => {
      if (!response.ok) throw new Error("Couldn’t load MCP servers.");
      const data = await response.json();
      setServers(data.connectors);
      setApprovedServers(data.approvedServers ?? []);
      setError(null);
    })
    .catch(() => setError("Couldn’t load MCP servers.")), []);

  useEffect(() => {
    if (canManage) void load();
  }, [canManage, load]);

  return (
    <main className="min-h-dvh bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-3xl px-4 py-6 md:px-6 md:py-10">
        <div className="mb-6 flex justify-end"><BackToChat href={returnTo} /></div>
        {loading ? (
          <p role="status" className="text-sm text-zinc-500">Loading MCP servers…</p>
        ) : canManage ? (
          servers === null && !error ? <p role="status" className="text-sm text-zinc-500">Loading MCP servers…</p> : (
            <ConnectorsAdmin connectors={servers} connectorsError={error} refresh={load} openCreate={openCreate}
              approvedServers={approvedServers} initialApproved={approvedServers.find(({ id }) => id === approvedId)} isSaas={isSaas} />
          )
        ) : (
          <>
            <h1 className="text-2xl font-semibold">MCP servers</h1>
            <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
              A workspace owner or admin can add or change MCP servers. You can select available servers in the agent builder.
            </p>
          </>
        )}
      </div>
    </main>
  );
}

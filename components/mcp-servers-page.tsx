"use client";

import { useCallback, useEffect, useState } from "react";
import { BackToChat } from "@/components/back-to-chat";
import { ConnectorsAdmin } from "@/components/connectors-admin";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import type { PublicConnector } from "@/lib/connectors/connector-store";

export function McpServersPage({ openCreate, isSaas, returnTo }: { openCreate: boolean; isSaas: boolean; returnTo?: string }) {
  const { canManage, loading } = useCanManageAgents();
  const [servers, setServers] = useState<PublicConnector[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => fetch("/api/connectors")
    .then(async (response) => {
      if (!response.ok) throw new Error("Couldn’t load MCP servers.");
      const data = await response.json();
      setServers(data.connectors);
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
          <ConnectorsAdmin connectors={servers} connectorsError={error} refresh={load} openCreate={openCreate} isSaas={isSaas} />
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

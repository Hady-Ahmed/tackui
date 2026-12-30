import { isDeepStrictEqual } from "node:util";
import { NextResponse } from "next/server";
import { AgentosError } from "@/lib/agents/builder";
import { canManageAgents, getCurrentUser } from "@/lib/auth/context";
import { UnsafeUrlError } from "@/lib/net/safe-fetch";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import type { DataSourceGuide, DataSourceInput, DataSourceSummary } from "./contract";
import { probeDataSource, validateDataSourceEndpoint } from "./service";
import { getDataSource, loadDataSource } from "./store";

export function sourceError(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

export function summarizeSource(source: Pick<DataSourceInput, "name" | "settings"> & { id: string; guide: DataSourceGuide | null }, showSettings: boolean): DataSourceSummary {
  return {
    id: source.id,
    name: source.name,
    engine: source.settings.engine,
    ...(source.guide ? { guide: source.guide } : {}),
    ...(showSettings ? { settings: source.settings } : {}),
  };
}

export async function authorizeSourceWrite() {
  const user = await getCurrentUser();
  if (!user) return sourceError("Sign in to manage data sources.", 401);
  const limited = checkUserLimit(user.id, "connectorMutate");
  if (limited) return limited;
  if (!(await canManageAgents(user))) return sourceError("Ask a workspace admin to manage data sources.", 403);
  return user;
}

export async function resolveSourceDraft(orgId: string, draft: Omit<DataSourceInput, "secret"> & { secret?: string }, id?: string) {
  const existing = id ? await getDataSource(orgId, id) : null;
  if (id && !existing) return sourceError("Data source not found.", 404);
  if (draft.secret) return { source: { ...draft, secret: draft.secret }, revision: existing?.revision };
  if (!existing || !isDeepStrictEqual(draft.settings, existing.settings)) {
    return sourceError("Enter a credential for these connection settings.", 400);
  }
  try {
    const saved = await loadDataSource(orgId, existing.id);
    if (!saved || saved.revision !== existing.revision) return sourceError("This source changed. Reload it and try again.", 409);
    return { source: { ...draft, secret: saved.secret }, revision: saved.revision };
  } catch {
    return sourceError("Enter the database credential again to reconnect this source.", 422);
  }
}

export async function checkSourceConnection(source: DataSourceInput) {
  try {
    await validateDataSourceEndpoint(source.settings);
    const result = await probeDataSource(source);
    if (!result.connected) {
      const errors = {
        endpoint: "This database address isn’t reachable from this deployment. Check the host and network access.",
        connection: "Couldn’t connect. Check the server, database, credentials, and TLS settings.",
        driver: "This database driver is unavailable on the agent server.",
      };
      return sourceError(errors[result.reason], result.reason === "driver" ? 503 : 422);
    }
    return result;
  } catch (error) {
    if (error instanceof UnsafeUrlError) {
      return sourceError("Use a reachable public database with TLS. For a private database, ask your deployment operator about private endpoints.", 400);
    }
    if (error instanceof AgentosError) {
      return sourceError("The agent server couldn’t test this connection. Try again shortly.", 503);
    }
    throw error;
  }
}

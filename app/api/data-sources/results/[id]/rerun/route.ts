import { z } from "zod";
import { getAgent } from "@/lib/agents/agent-store";
import { AgentosError, agentosRequest } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { loadSavedQuery } from "@/lib/data-sources/saved-query";
import { loadDataSource } from "@/lib/data-sources/store";
import { appBaseUrl } from "@/lib/integrations/oauth";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { savedResultReference } from "@/lib/tools/query-result";

const identifier = z.string().min(1).max(200);
const originalQueryRequest = z.strictObject({
  thread: identifier,
  toolCallId: identifier,
  runId: identifier.optional(),
});
const rerunRequest = originalQueryRequest.extend({
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});

const headers = { "Cache-Control": "private, no-store" };
const missing = "The original query is unavailable. Open the conversation and run a new query.";
const sourceUnavailable = "The original data source is no longer attached or available.";
const failed = "Could not rerun the query. Check the data source and try again.";

function failure(error: string, status: number) {
  return Response.json({ error }, { status, headers });
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return failure("Sign in to check this query.", 401);

  const limited = checkUserLimit(user.id, "dataSourceResultRead");
  if (limited) return limited;

  const id = z.uuid().safeParse((await params).id);
  const input = originalQueryRequest.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!id.success || !input.success) return failure("Invalid query rerun request.", 400);

  try {
    const original = await loadSavedQuery({ ...input.data, resultId: id.data }, user);
    return original ? new Response(null, { status: 204, headers }) : failure(missing, 404);
  } catch {
    return failure("Could not check the original query. Try again.", 502);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return failure("Sign in to rerun this query.", 401);

  if (request.headers.get("origin") !== new URL(appBaseUrl(new URL(request.url).origin)).origin) {
    return failure("Invalid request origin.", 403);
  }
  const limited = checkUserLimit(user.id, "dataSourceResultRerun");
  if (limited) return limited;

  const id = z.uuid().safeParse((await params).id);
  const input = rerunRequest.safeParse(await request.json().catch(() => null));
  if (!id.success || !input.success) return failure("Invalid query rerun request.", 400);

  try {
    const original = await loadSavedQuery({ ...input.data, resultId: id.data }, user);
    if (!original) return failure(missing, 404);
    const agent = await getAgent(original.agentId, user.orgId);
    if (agent?.origin !== "builder" || !agent.dataSourceIds?.includes(original.source_id)) {
      return failure(sourceUnavailable, 404);
    }
    const source = await loadDataSource(user.orgId, original.source_id);
    if (!source) return failure(sourceUnavailable, 404);
    const payload = await agentosRequest<unknown>("POST", `/platform/data-source-results/${id.data}/rerun`, {
      org_id: user.orgId,
      user_id: user.id,
      thread_id: input.data.thread,
      source: { id: source.id, name: source.name, settings: source.settings, secret: source.secret },
      query: original.query,
      chart: original.chart,
      ...(input.data.expiresAt && { expected_expires_at: input.data.expiresAt }),
    }, { timeoutMs: 45_000 });
    const result = savedResultReference.safeParse(payload);
    if (!result.success || result.data.result_id !== id.data || result.data.thread_id !== input.data.thread) {
      return failure(failed, 502);
    }
    return Response.json(result.data, { headers });
  } catch (error) {
    if (error instanceof AgentosError && error.status === 429) {
      return failure("Larger queries are temporarily limited. Wait a moment and try again.", 429);
    }
    return failure(failed, 502);
  }
}

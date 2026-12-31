import { z } from "zod";
import { query } from "@/lib/db/pg";
import { SAVED_QUERY_TOOL, savedResultReference } from "@/lib/tools/query-result";

const callArguments = z.object({
  source_id: z.uuid(),
  query: z.record(z.string(), z.json()),
  chart: z.record(z.string(), z.json()).nullish(),
});

interface SavedQueryOrigin {
  thread: string;
  runId?: string;
  toolCallId: string;
  resultId: string;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

export async function loadSavedQuery(origin: SavedQueryOrigin, user: { id: string; orgId: string }) {
  const { thread, runId, toolCallId, resultId } = origin;
  // Pre-existing tool results have a call ID but no run ID. Check the conversation's own
  // stored result event in that case. New references find the original run by its index.
  const match = runId ? "ar.run_id = $4" : "ar.events @> $4::jsonb";
  const lookup = runId ?? JSON.stringify([{ type: "TOOL_CALL_RESULT", toolCallId }]);
  const { rows } = await query<{ agent_id: string; events: unknown[] }>(
    `SELECT tm.agent_id, ar.events
     FROM agent_runs ar JOIN thread_metadata tm ON tm.thread_id = ar.thread_id
     WHERE ar.thread_id = $1 AND tm.user_id = $2 AND tm.org_id = $3 AND ${match}
       AND NOT EXISTS (SELECT 1 FROM deleted_threads WHERE thread_id = $1)
     ORDER BY ar.id DESC LIMIT 1`,
    [thread, user.id, user.orgId, lookup],
  );
  const original = rows[0];
  if (!original) return null;

  let args: string[] | undefined;
  for (const event of original.events) {
    if (!event || typeof event !== "object" || !("type" in event) ||
        !("toolCallId" in event) || event.toolCallId !== toolCallId) continue;
    if (event.type === "TOOL_CALL_START") {
      if (args || !("toolCallName" in event) || event.toolCallName !== SAVED_QUERY_TOOL) return null;
      args = [];
    }
    if (event.type === "TOOL_CALL_ARGS" && args && "delta" in event && typeof event.delta === "string") {
      args.push(event.delta);
    }
    if (event.type === "TOOL_CALL_RESULT" && args && "content" in event && typeof event.content === "string") {
      const result = savedResultReference.safeParse(parseJson(event.content));
      if (!result.success || result.data.result_id !== resultId || result.data.thread_id !== thread) return null;
      const inputs = callArguments.safeParse(parseJson(args.join("")));
      return inputs.success ? { ...inputs.data, agentId: original.agent_id } : null;
    }
  }
  return null;
}

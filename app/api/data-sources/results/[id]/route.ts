import { z } from "zod";
import { AgentosError, agentosRequest } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { query } from "@/lib/db/pg";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { queryResultCsv, savedResultExport, savedResultRead } from "@/lib/tools/query-result";

const search = z.object({
  thread: z.string().min(1).max(200),
  page: z.string().regex(/^(?:[1-9]|10)$/).transform(Number).default(1),
  chart: z.literal("1").optional(),
  download: z.literal("1").optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});

const privateHeaders = { "Cache-Control": "private, no-store" };

function failure(error: string, status: number) {
  return Response.json({ error }, { status, headers: privateHeaders });
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return failure("Sign in to view this query result.", 401);

  const url = new URL(request.url);
  const input = search.safeParse(Object.fromEntries(url.searchParams));
  const id = z.uuid().safeParse((await params).id);
  if (!input.success || !id.success) return failure("Invalid query result request.", 400);

  const { thread, page, chart, download, expiresAt } = input.data;
  const limited = checkUserLimit(user.id, download ? "dataSourceResultExport" : "dataSourceResultRead");
  if (limited) return limited;

  const { rowCount } = await query("SELECT 1 FROM deleted_threads WHERE thread_id = $1", [thread]);
  if (rowCount) return failure("This query result is unavailable or has expired.", 404);

  try {
    const payload = await agentosRequest<unknown>("POST", `/platform/data-source-results/${id.data}`, {
      org_id: user.orgId,
      user_id: user.id,
      thread_id: thread,
      page,
      include_chart: Boolean(chart),
      export: Boolean(download),
      ...(expiresAt && { expected_expires_at: expiresAt }),
    });
    if (!download) {
      const parsed = savedResultRead.safeParse(payload);
      if (!parsed.success) return failure("The query result could not be loaded.", 502);
      if ("status" in parsed.data) {
        const conversation = await query(
          "SELECT 1 FROM thread_metadata WHERE thread_id = $1 AND org_id = $2 AND user_id = $3",
          [thread, user.orgId, user.id],
        );
        if (!conversation.rowCount) return failure("This query result is unavailable or has expired.", 404);
      }
      return Response.json(parsed.data, { headers: privateHeaders });
    }
    const parsed = savedResultExport.safeParse(payload);
    if (!parsed.success || parsed.data.rows.length !== parsed.data.row_count) {
      return failure("The complete query result could not be downloaded.", 502);
    }
    return new Response(queryResultCsv(parsed.data), {
      headers: {
        ...privateHeaders,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="query-results.csv"',
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof AgentosError && error.status === 409) {
      return failure("This query result has been refreshed.", 409);
    }
    return error instanceof AgentosError && error.status === 404
      ? failure("This query result is unavailable or has expired.", 404)
      : failure("The query result could not be loaded. Try again.", 502);
  }
}

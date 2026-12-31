import { z } from "zod";
import { AgentosError, agentosResponse } from "@/lib/agents/builder";
import { getCurrentUser } from "@/lib/auth/context";
import { query } from "@/lib/db/pg";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { QUERY_SQL_FILENAME } from "@/lib/tools/query-result";

const privateHeaders = { "Cache-Control": "private, no-store" };
const missing = "This SQL download is unavailable or has expired.";
const failed = "Could not download the SQL. Try again.";

function failure(error: string, status: number) {
  return Response.json({ error }, { status, headers: privateHeaders });
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return failure("Sign in to download this SQL.", 401);

  const id = z.uuid().safeParse((await params).id);
  const thread = z.string().min(1).max(200).safeParse(new URL(request.url).searchParams.get("thread"));
  if (!id.success || !thread.success) return failure("Invalid SQL download request.", 400);
  const limited = checkUserLimit(user.id, "dataSourceResultExport");
  if (limited) return limited;

  try {
    const { rowCount } = await query("SELECT 1 FROM deleted_threads WHERE thread_id = $1", [thread.data]);
    if (rowCount) return failure(missing, 404);

    const upstream = await agentosResponse("POST", `/platform/data-source-sql/${id.data}`, {
      org_id: user.orgId, user_id: user.id, thread_id: thread.data,
    });
    if (!upstream.body) return failure(failed, 502);
    return new Response(upstream.body, {
      headers: {
        ...privateHeaders,
        "Content-Type": "application/sql; charset=utf-8",
        "Content-Disposition": `attachment; filename="${QUERY_SQL_FILENAME}"`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return error instanceof AgentosError && error.status === 404 ? failure(missing, 404) : failure(failed, 502);
  }
}

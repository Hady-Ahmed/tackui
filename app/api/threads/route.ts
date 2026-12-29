import { z } from "zod";
import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import { runner } from "@/lib/agents/runner-instance";
import { getCurrentUser } from "@/lib/auth/context";
import { runWithUser } from "@/lib/auth/request-context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { validationFailedResponse } from "@/lib/api/validation";
import { query } from "@/lib/db/pg";

const querySchema = z.object({
  agentId: z.string().trim().min(1).max(200),
  threadId: z.string().min(1).max(200).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).default(25),
  cursor: z.string().max(2048).optional(),
});
const cursorSchema = z.tuple([z.iso.datetime(), z.string().min(1)]);

function descending(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const limited = checkUserLimit(user.id, "threadRead");
  if (limited) return limited;

  const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return validationFailedResponse(parsed.error);

  const { agentId, threadId, limit, cursor } = parsed.data;
  if (threadId) {
    // A conversation saved on another app instance may not be in this
    // runner's sidebar cache yet. Resolve the return link from Postgres.
    const { rows } = await query<{ id: string; name: string | null }>(
      `SELECT thread_id AS id, title AS name
       FROM thread_metadata
       WHERE thread_id = $1 AND agent_id = $2
         AND (($2 = $5 AND user_id = $4)
           OR ($2 <> $5 AND org_id = $3 AND (user_id = $4 OR user_id IS NULL OR user_id = '')))
         AND EXISTS (SELECT 1 FROM agent_runs WHERE thread_id = $1)
         AND NOT EXISTS (SELECT 1 FROM missions WHERE thread_id = $1)`,
      [threadId, agentId, user.orgId, user.id, DIRECT_CHAT_ID],
    );
    if (rows.length === 0 && agentId === DIRECT_CHAT_ID) {
      // A first reply that is still streaming may only be in the runner's
      // cache. The owner can reconnect while the run is being persisted.
      const live = runWithUser(user, () => runner.listThreads()).find(
        (thread) => thread.id === threadId && thread.agentId === DIRECT_CHAT_ID && !thread.archived,
      );
      if (live) rows.push({ id: live.id, name: live.name });
    }
    return Response.json({ threads: rows, nextCursor: null });
  }
  let boundary: z.infer<typeof cursorSchema> | undefined;
  if (cursor !== undefined) {
    try {
      boundary = cursorSchema.parse(JSON.parse(cursor));
    } catch {
      return Response.json({ error: "Invalid conversation cursor" }, { status: 400 });
    }
  }

  await runner.awaitRefreshed();
  const threads = runWithUser(user, () => runner.listThreads());
  const page = threads
    .filter((thread) => {
      if (thread.agentId !== agentId || thread.archived) return false;
      if (!boundary) return true;
      const [updatedAt, id] = boundary;
      return thread.updatedAt < updatedAt || (thread.updatedAt === updatedAt && thread.id < id);
    })
    .sort((a, b) => descending(a.updatedAt, b.updatedAt) || descending(a.id, b.id))
    .slice(0, limit + 1);
  const last = page[limit - 1];

  return Response.json({
    threads: page.slice(0, limit).map(({ id, name }) => ({ id, name })),
    nextCursor: page.length > limit ? JSON.stringify([last.updatedAt, last.id]) : null,
  });
}

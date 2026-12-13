/**
 * Mission-thread guards shared by the CopilotKit runtime and the normal
 * thread routes.
 *
 * A mission thread is driven only by the mission worker. A browser run on it
 * would bypass the mission's budget, approval, and report protocol, and the
 * normal thread routes could tombstone the id and brick a live mission. The
 * worker calls `runner.run()` directly, so refusing these HTTP entry points
 * does not affect it.
 */

import { getMissionByThreadId } from "./store";

export function missionThreadResponse(): Response {
  return Response.json(
    {
      error:
        "Mission threads are driven by the mission worker, not the chat runtime.",
      code: "MISSION_THREAD",
    },
    { status: 409 },
  );
}

export async function isMissionThread(
  threadId: string,
  orgId?: string,
): Promise<boolean> {
  return (await getMissionByThreadId(threadId, orgId)) !== null;
}

/**
 * Inspect a run-shaped CopilotKit request body for a mission thread. Uses
 * `request.clone()` — `request.json()` would consume the body the runtime
 * still needs. A malformed body is left to the runtime to reject.
 */
export async function missionRunThreadResponse(
  request: Request,
): Promise<Response | null> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const threadId = (body as { threadId?: unknown }).threadId;
  if (typeof threadId !== "string" || threadId.length === 0) return null;
  if (!(await isMissionThread(threadId))) return null;
  return missionThreadResponse();
}

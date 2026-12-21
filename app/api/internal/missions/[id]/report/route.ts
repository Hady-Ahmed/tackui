/**
 * POST /api/internal/missions/:id/report — the dispatcher's mission-report
 * callback (plan §7.3/§9). Machine-to-machine: no session, no cookies.
 *
 * Auth is the mission token in `Authorization: Bearer <token>` ONLY. A
 * valid token is bound to one mission/cycle/org/user; the route re-checks
 * every binding against the stored rows, so a token minted for one cycle
 * can never write a report onto another. Query-string and body tokens are
 * ignored outright (they would land in access logs).
 *
 * Deliberately narrow: it stores a report only when the cycle has none and
 * NEVER mutates mission or cycle status. A late report — even for a cycle
 * the worker already settled — is accepted, because the corrective-retry
 * and dossier-reconciliation paths read `mission_cycles.report` regardless
 * of terminal status. The worker owns state; this endpoint is a mailbox.
 */

import { NextResponse } from "next/server";
import { validationFailedResponse } from "@/lib/api/validation";
import {
  appendMissionEvent,
  getMission,
  getMissionCycle,
  setCycleReportIfAbsent,
} from "@/lib/missions/store";
import { heldTaskError, isOpenTask } from "@/lib/missions/tasks";
import { missionReportSubmissionSchema } from "@/lib/missions/schemas";
import {
  MissionTokenInvalidError,
  MissionTokenNotConfiguredError,
  missionCallbackConfigured,
  verifyMissionCallbackToken,
} from "@/lib/missions/token";
import type { MissionCallbackClaims } from "@/lib/missions/token";
import { checkUserLimit } from "@/lib/ratelimit/middleware";

/** Report bodies are small (state is capped at 8 KB by the schema). */
const MAX_REPORT_BODY_BYTES = 64 * 1024;

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

/** Method guard: the callback is POST-only. */
function methodNotAllowed(): NextResponse {
  return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
}

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;

/** Exactly `Authorization: Bearer <token>`; anything else is unauthenticated. */
function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match?.[1] ?? null;
}

type BoundedBody = { ok: true; text: string } | { ok: false };

/**
 * Read the request body with a hard byte cap. A `content-length` header is
 * advisory (a chunked or lying request can omit/understate it), so the
 * stream is counted as it arrives and cancelled the moment it crosses the
 * cap — the route never buffers an unbounded body in memory.
 */
async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<BoundedBody> {
  const body = request.body;
  if (!body) return { ok: true, text: "" };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } finally {
    reader.releaseLock();
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  // Missions are optional infrastructure: the app boots without the
  // callback secret, and this route degrades to 503 rather than throwing.
  if (!missionCallbackConfigured()) {
    return jsonResponse(
      {
        error: "Mission callbacks are not configured.",
        code: "MISSIONS_NOT_CONFIGURED",
      },
      503,
    );
  }

  const token = readBearerToken(request);
  if (!token) {
    return jsonResponse(
      {
        error: "Missing or malformed Authorization header.",
        code: "MISSION_TOKEN_INVALID",
      },
      401,
    );
  }

  let claims: MissionCallbackClaims;
  try {
    claims = verifyMissionCallbackToken(token);
  } catch (err) {
    if (err instanceof MissionTokenNotConfiguredError) {
      // The secret was unset between the check above and verification.
      return jsonResponse(
        { error: err.message, code: err.code },
        503,
      );
    }
    if (err instanceof MissionTokenInvalidError) {
      return jsonResponse({ error: err.message, code: err.code }, 401);
    }
    throw err;
  }

  // Token-authenticated machine traffic is keyed by the token's user, not a
  // session. The per-IP flood cap in proxy.ts applies on top.
  const limited = checkUserLimit(claims.userId, "missionCallback");
  if (limited) {
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }

  const { id } = await params;
  if (claims.missionId !== id) {
    return jsonResponse(
      {
        error: "Token is not bound to this mission.",
        code: "MISSION_TOKEN_MISMATCH",
      },
      403,
    );
  }

  // A missing mission row means deleted (deletion removes the row and
  // tombstones its thread) — the callback has nowhere to write.
  const mission = await getMission(id);
  if (!mission) {
    return jsonResponse(
      { error: "Mission not found.", code: "MISSION_NOT_FOUND" },
      404,
    );
  }
  if (mission.userId !== claims.userId || mission.orgId !== claims.orgId) {
    return jsonResponse(
      {
        error: "Token is not bound to this mission's owner.",
        code: "MISSION_TOKEN_MISMATCH",
      },
      403,
    );
  }
  if (mission.status === "cancelled") {
    return jsonResponse(
      { error: "Mission is cancelled.", code: "MISSION_CANCELLED" },
      409,
    );
  }

  const cycle = await getMissionCycle(claims.cycleId);
  if (!cycle) {
    return jsonResponse(
      { error: "Mission cycle not found.", code: "MISSION_CYCLE_NOT_FOUND" },
      404,
    );
  }
  if (cycle.missionId !== mission.id) {
    return jsonResponse(
      {
        error: "Token cycle does not belong to this mission.",
        code: "MISSION_TOKEN_MISMATCH",
      },
      403,
    );
  }

  // 64 KB cap: content-length first (cheap reject of honest oversized
  // callers), then a streaming count of what actually arrives (a missing,
  // chunked, or lying header must not bypass it or buffer unbounded data).
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REPORT_BODY_BYTES) {
    return jsonResponse(
      {
        error: `Report body exceeds ${MAX_REPORT_BODY_BYTES} bytes.`,
        code: "REPORT_TOO_LARGE",
      },
      413,
    );
  }
  const bounded = await readBodyWithLimit(request, MAX_REPORT_BODY_BYTES);
  if (!bounded.ok) {
    return jsonResponse(
      {
        error: `Report body exceeds ${MAX_REPORT_BODY_BYTES} bytes.`,
        code: "REPORT_TOO_LARGE",
      },
      413,
    );
  }
  const text = bounded.text;

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return jsonResponse(
      { error: "Invalid JSON body.", code: "INVALID_REPORT" },
      400,
    );
  }
  const parsed = missionReportSubmissionSchema.safeParse(body);
  if (!parsed.success) {
    const invalid = validationFailedResponse(parsed.error);
    invalid.headers.set("Cache-Control", "no-store");
    return invalid;
  }
  // A paused model resumes with the old prompt. Keep its tool outcome,
  // never its stale snapshot. A fresh cycle reconciles the current backlog.
  const report = cycle.resumedFrom ? {
    status: "continue" as const,
    summary: parsed.data.summary,
    next_step: "Verify the resumed tool outcome and update the current plan.",
    artifacts: parsed.data.artifacts,
    memories: parsed.data.memories,
    plan: mission.plan,
    state: {},
  } : parsed.data;

  // Validate before filling the mailbox so the agent can correct its call.
  // A duplicate may refer to a plan that has already advanced.
  if (!cycle.report) {
    const tasks = report.plan ?? [];
    if (cycle.pendingTaskId) {
      const error = report.status === "blocked"
        ? "A request is already open. Leave new obstacles in task notes and report continue."
        : heldTaskError(mission.plan, tasks, cycle.pendingTaskId);
      if (error) return jsonResponse({ error, code: "TASK_PENDING" }, 400);
    }
    const ids = new Set(tasks.map((task) => task.id));
    const missing = mission.plan.filter((task) =>
      task.id !== undefined && isOpenTask(task) && !ids.has(task.id),
    );
    if (missing.length) {
      return jsonResponse({
        error: `Keep open tasks in plan or explicitly mark them done or cancelled: ${missing.map((task) => task.id).join(", ")}.`,
        code: "MISSING_OPEN_TASKS",
      }, 400);
    }
    if (!cycle.pendingTaskId && !mission.schedule && report.status === "done" &&
        tasks.some(isOpenTask)) {
      return jsonResponse({
        error: "Resolve open tasks before finishing this mission, or report continue, wait or blocked.",
        code: "UNFINISHED_TASKS",
      }, 400);
    }
  }

  // Idempotent mailbox write: only the FIRST report for a cycle is stored;
  // a late report on a settled cycle is still accepted. Status is never
  // touched here.
  const stored = await setCycleReportIfAbsent(cycle.id, report);

  // Journal the receipt only — never the report body (it may contain
  // mission-facing text and state). `stored: false` records a duplicate
  // that did not overwrite the authoritative report.
  await appendMissionEvent(
    mission.id,
    "report_received",
    { cycleId: cycle.id, status: report.status, stored },
    cycle.id,
  );

  return jsonResponse({ ok: true, cycle_id: cycle.id, stored });
}

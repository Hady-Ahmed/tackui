import { query } from "@/lib/db/pg";
import { sendEmail } from "@/lib/email/client";
import {
  missionNotificationEmail,
  type MissionEmailKind,
} from "@/lib/email/templates";
import { logWarn } from "@/lib/log/error";
import type { Mission } from "./types";

export interface MissionNotificationInput {
  /** The mission AFTER the transition (title/opt-in are current). */
  mission: Pick<
    Mission,
    "id" | "title" | "userEmail" | "emailNotifications"
  >;
  kind: MissionEmailKind;
  /**
   * Stable dedupe key. Blocked events use the blocker id (a mission can be
   * blocked twice after a resolve); terminal events use the cycle id.
   */
  key: string;
  /** Human pause reason, already safe to show (never a raw error payload). */
  reason?: string | null;
}

function appBaseUrl(): string {
  const base =
    process.env.BETTER_AUTH_URL ||
    process.env.APP_URL ||
    "http://localhost:3000";
  return base.replace(/\/+$/, "");
}

/**
 * Send one opt-in mission email, at most once per dedupe key.
 *
 * The marker is a `notification_sent` mission event claimed with
 * `ON CONFLICT DO NOTHING` against the unique `(mission, payload->>'key')`
 * index, so a worker retry (or two workers settling the same lease) cannot
 * send twice. Email is best-effort: a missing RESEND_API_KEY makes
 * `sendEmail` a no-op, and a DB/send failure is logged, never surfaced as a
 * cycle failure. Delivery is at-most-once: the marker is claimed before the
 * provider call, so a transient send failure is not retried. In-app
 * needs-attention is independent and always written by the transition itself.
 */
export async function notifyMissionTransition(
  input: MissionNotificationInput,
): Promise<boolean> {
  const { mission } = input;
  if (!mission.emailNotifications || !mission.userEmail) return false;

  try {
    const claimed = await query<{ id: number }>(
      `INSERT INTO mission_events (mission_id, cycle_id, type, payload)
       VALUES ($1, NULL, 'notification_sent', $2::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        mission.id,
        JSON.stringify({ key: input.key, kind: input.kind }),
      ],
    );
    if ((claimed.rowCount ?? 0) === 0) return false;

    await query(
      `UPDATE missions
       SET last_notified_status = $2, last_notified_at = now()
       WHERE id = $1`,
      [mission.id, input.kind],
    );

    await sendEmail(
      mission.userEmail,
      missionNotificationEmail({
        kind: input.kind,
        title: mission.title,
        reason: input.reason,
        missionUrl: `${appBaseUrl()}/app?mission=${encodeURIComponent(mission.id)}`,
      }),
    );
    return true;
  } catch (err) {
    logWarn("[missions] notification failed", err, { missionId: mission.id });
    return false;
  }
}

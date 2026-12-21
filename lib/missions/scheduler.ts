/**
 * Mission scheduler — claim and lease recovery, the two operations that make
 * the worker a crash-safe supervisor.
 *
 * Claim semantics (plan §8.1), all deliberate:
 * - The candidate query's per-user cap subquery is a PRE-FILTER only: its
 *   snapshot may miss a just-committed claim (under-claim, safe) but cannot
 *   over-claim. The authoritative count happens AFTER the per-user advisory
 *   lock, in a fresh statement.
 * - A capped candidate is rolled back and the next candidate is tried; a
 *   user at cap must never park the whole worker.
 * - The whole claim is a transaction, not a single autocommit statement:
 *   `pg_advisory_xact_lock` is held through the update, and READ COMMITTED's
 *   snapshot is refreshed by the counting statement.
 * - `FOR UPDATE SKIP LOCKED` + the advisory lock make two concurrent claimers
 *   safe: the loser skips the row (or blocks on the user lock and then sees
 *   the running row in its count).
 *
 * pg-mem does not implement `FOR UPDATE SKIP LOCKED`; the claim/lease tests
 * use the real Postgres harness (lib/db/test-postgres.ts).
 */

import { releaseTriggerEvents } from "./trigger-events";
import { logError } from "@/lib/log/error";
import { query, withTransaction } from "@/lib/db/pg";
import type { Mission } from "./types";
import { redeliverCycleMessagesTx, rowToMission, transitionMissionTx, type MissionRow } from "./store";

export interface ClaimOptions {
  /** Stable worker id for the lease owner column. */
  workerId: string;
  /** Lease TTL in milliseconds. */
  leaseTtlMs: number;
  /** Max concurrent cycles per user across all their missions. */
  maxConcurrentPerUser: number;
  /** Bounded candidate attempts so a capped user cannot park the worker. */
  maxAttempts?: number;
}

class CappedCandidateError extends Error {
  readonly missionId: string;
  constructor(missionId: string) {
    super(`user at cap for mission ${missionId}`);
    this.name = "CappedCandidateError";
    this.missionId = missionId;
  }
}

/**
 * Claim one due mission, or null when nothing is claimable. Tries up to
 * `maxAttempts` candidates, skipping users already at their concurrency cap.
 */
export async function claimDueMission(
  options: ClaimOptions,
): Promise<Mission | null> {
  const tried: string[] = [];
  const attempts = options.maxAttempts ?? 20;
  for (let i = 0; i < attempts; i++) {
    try {
      return await tryClaimOnce(options, tried);
    } catch (err) {
      if (err instanceof CappedCandidateError) {
        tried.push(err.missionId);
        continue;
      }
      throw err;
    }
  }
  return null;
}

async function tryClaimOnce(
  options: ClaimOptions,
  tried: string[],
): Promise<Mission | null> {
  return withTransaction(async (client) => {
    // `tried` is expanded into individual placeholders rather than ANY($n):
    // portable across pg + pg-mem and immune to array-parameter parsing.
    const triedClause =
      tried.length > 0
        ? `AND m.id NOT IN (${tried.map((_, i) => `$${i + 2}`).join(", ")})`
        : "";
    const candidate = await client.query<{ id: string; user_id: string }>(
      `SELECT m.id, m.user_id
       FROM missions m
       WHERE m.status IN ('queued','waiting')
         AND m.takeover_requested_at IS NULL
         AND m.next_wake_at <= now()
         AND (m.lease_owner IS NULL OR m.lease_expires_at < now())
         ${triedClause}
         AND (
           SELECT count(*) FROM missions r
           WHERE r.user_id = m.user_id
             AND r.status = 'running'
             AND r.lease_expires_at > now()
         ) < $1
       ORDER BY m.next_wake_at ASC, m.created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
      [options.maxConcurrentPerUser, ...tried],
    );
    const row = candidate.rows[0];
    if (!row) return null;

    // Serialize claims for this user; held until COMMIT.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      row.user_id,
    ]);

    // Fresh statement snapshot AFTER the lock — this count is authoritative.
    const running = await client.query<{ running: number | string }>(
      `SELECT count(*)::int AS running FROM missions
       WHERE user_id = $1
         AND status = 'running'
         AND lease_expires_at > now()
         AND id <> $2`,
      [row.user_id, row.id],
    );
    const runningCount = Number(running.rows[0]?.running ?? 0);
    if (runningCount >= options.maxConcurrentPerUser) {
      // Roll back this attempt; the outer loop tries the next candidate.
      throw new CappedCandidateError(row.id);
    }

    const claimed = await client.query<MissionRow>(
      `UPDATE missions SET
         lease_owner = $1,
         lease_expires_at = now() + ($2 || ' milliseconds')::interval,
         lease_heartbeat_at = now(),
         status = 'running',
         updated_at = now()
       WHERE id = $3
       RETURNING *`,
      [options.workerId, String(options.leaseTtlMs), row.id],
    );
    return rowToMission(claimed.rows[0]);
  });
}

export interface RecoveredLease {
  missionId: string;
  cycleId: string | null;
  /** A report was already stored before the crash — process it, do not re-run. */
  hadReport: boolean;
  failures: number;
  paused: boolean;
}

export interface RecoveryOptions {
  /** Bounded batch per pass. */
  limit?: number;
  /** Consecutive failures that pause the mission (default 3). */
  maxFailures?: number;
}

/**
 * Recover missions whose lease expired (a crashed worker) and missions stuck
 * in `running` with no lease owner (a corrupt row must not stick forever).
 *
 * Each row is recovered in its own SKIP LOCKED transaction and re-checks the
 * expiration after the lock, so two workers cannot both count the same
 * crash. The interrupted cycle is marked `uncertain` and its consumed
 * messages are made pending again; `run_state` is cleared because the lease
 * is the authority and a stale thread lock would make the next cycle wait out
 * the runner's grace window.
 */
export async function recoverExpiredLeases(
  options: RecoveryOptions = {},
): Promise<RecoveredLease[]> {
  const limit = options.limit ?? 20;
  const maxFailures = options.maxFailures ?? 3;
  const candidates = await query<{ id: string }>(
    `SELECT id FROM missions
     WHERE status = 'running'
       AND (lease_owner IS NULL OR lease_expires_at < now())
     ORDER BY lease_expires_at ASC NULLS FIRST, id ASC
     LIMIT $1`,
    [limit],
  );

  const recovered: RecoveredLease[] = [];
  for (const candidate of candidates.rows) {
    try {
      const result = await withTransaction(async (client) => {
        const locked = await client.query<MissionRow>(
          `SELECT * FROM missions
           WHERE id = $1
             AND status = 'running'
             AND (lease_owner IS NULL OR lease_expires_at < now())
           FOR UPDATE SKIP LOCKED`,
          [candidate.id],
        );
        const row = locked.rows[0];
        if (!row) return null;

        const cycle = await client.query<{
          id: string;
          status: string;
          has_report: boolean;
        }>(
          `SELECT id, status, report IS NOT NULL AS has_report FROM mission_cycles
           WHERE mission_id = $1
           ORDER BY seq DESC LIMIT 1
           FOR UPDATE`,
          [row.id],
        );
        const latestCycle = cycle.rows[0];
        const cycleId = latestCycle?.id ?? null;
        // A report that landed before the crash is authoritative: the cycle
        // is settled, not a failure, and its steers must not be replayed.
        // Read it regardless of the cycle's terminal status — the crash may
        // have landed between `finishMissionCycle` and the mission transition.
        const hadReport = Boolean(latestCycle?.has_report);
        const wasRunning = latestCycle?.status === "running";
        if (cycleId && !hadReport && latestCycle?.status !== "waiting_approval") {
          await releaseTriggerEvents(cycleId, client);
        }
        if (cycleId && wasRunning) {
          await client.query(
            `UPDATE mission_cycles SET
               status = 'interrupted', uncertain = $2, ended_at = now()
             WHERE id = $1`,
            [cycleId, !hadReport],
          );
          if (!hadReport) {
            // Redeliver this cycle's consumed user messages (at-least-once).
            await client.query(
              `UPDATE mission_messages SET consumed_at = NULL, cycle_id = NULL
               WHERE cycle_id = $1
                 AND role = 'user'
                 AND kind IN ('steer','message')`,
              [cycleId],
            );
          }
        }

        // The lease is the authority; clear the thread's run lock so the next
        // cycle does not wait out the runner's stale-lock grace window.
        const thread = await client.query<{ thread_id: string }>(
          `SELECT thread_id FROM missions WHERE id = $1`,
          [row.id],
        );
        if (thread.rows[0]?.thread_id) {
          await client.query(
            `UPDATE run_state SET is_running = false, current_run_id = NULL
             WHERE thread_id = $1`,
            [thread.rows[0].thread_id],
          );
        }

        if (row.takeover_requested_at) {
          // A takeover request survives a crashed or unresponsive worker.
          // Close any interrupted cycle's mailbox before handing over.
          if (cycleId && (wasRunning || latestCycle?.status === "interrupted")) {
            await client.query(
              `UPDATE mission_cycles SET status = 'interrupted', uncertain = TRUE,
                 report = NULL, report_discarded = TRUE, ended_at = COALESCE(ended_at, now())
               WHERE id = $1`, [cycleId],
            );
            await redeliverCycleMessagesTx(client, cycleId);
          }
          await transitionMissionTx(client, {
            id: row.id, expected: "running", to: "paused",
            patch: { pausedReason: "user", needsAttention: true },
          });
          return { missionId: row.id, cycleId, hadReport, failures: row.consecutive_failures, paused: true };
        }

        const failures = hadReport
          ? Number(row.consecutive_failures)
          : Number(row.consecutive_failures) + 1;
        const pause = !hadReport && failures >= maxFailures;
        if (hadReport) {
          await client.query(
            `UPDATE missions SET
               status = 'queued',
               paused_reason = NULL,
               wake_reason = 'wake',
               next_wake_at = now(),
               needs_attention = false,
               current_activity = 'Reconciling a cycle whose report arrived before the crash',
               current_activity_at = now(),
               lease_owner = NULL,
               lease_expires_at = NULL,
               lease_heartbeat_at = NULL,
               updated_at = now()
             WHERE id = $1`,
            [row.id],
          );
        } else {
          await client.query(
            pause
              ? `UPDATE missions SET
                   status = 'paused',
                   paused_reason = 'failures',
                   consecutive_failures = $2,
                   needs_attention = true,
                   current_activity = 'Paused after repeated interrupted cycles',
                   lease_owner = NULL,
                   lease_expires_at = NULL,
                   lease_heartbeat_at = NULL,
                   updated_at = now()
                 WHERE id = $1`
              : `UPDATE missions SET
                   status = 'queued',
                   paused_reason = NULL,
                   consecutive_failures = $2,
                   wake_reason = 'wake',
                   next_wake_at = GREATEST(
                     now(),
                     COALESCE(last_cycle_start, now()) + ($3 || ' minutes')::interval
                   ),
                   needs_attention = false,
                   current_activity = 'Recovering after an interrupted cycle',
                   current_activity_at = now(),
                   lease_owner = NULL,
                   lease_expires_at = NULL,
                   lease_heartbeat_at = NULL,
                   updated_at = now()
                 WHERE id = $1`,
            pause ? [row.id, failures] : [row.id, failures, String(row.min_wake_minutes)],
          );
        }

        await client.query(
          `INSERT INTO mission_events (mission_id, cycle_id, type, payload)
           VALUES ($1, $2, 'cycle_interrupted', $3::jsonb)`,
          [
            row.id,
            cycleId,
            JSON.stringify({
              cycleId,
              cycleStatus: latestCycle?.status ?? null,
              wasRunning,
              hadReport,
              failures,
              paused: pause,
              previousLeaseOwner: row.lease_owner,
            }),
          ],
        );

        return { missionId: row.id, cycleId, hadReport, failures, paused: pause };
      });
      if (result) recovered.push(result);
    } catch (err) {
      logError("[missions] lease recovery failed for mission", err, {
        missionId: candidate.id.slice(0, 64),
      });
    }
  }
  return recovered;
}

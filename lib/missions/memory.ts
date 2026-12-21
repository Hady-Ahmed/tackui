import { query, type PgQueryable } from "@/lib/db/pg";
import type { MissionMemoryKind, MissionReport } from "./schemas";
import type { MissionCycle } from "./types";

export interface MissionMemoryEntry {
  kind: MissionMemoryKind;
  text: string;
  cycleId: string;
  recordedAt: string;
}

export const MISSION_MEMORY_LIMIT = 6;

/** Keep durable facts and the outcome, without copying tool calls, state,
 * user messages or the whole transcript into the archive. */
export async function archiveMissionReport(
  client: PgQueryable,
  cycle: Pick<MissionCycle, "id" | "missionId" | "startedAt">,
  report: MissionReport,
): Promise<void> {
  const entries = (report.memories ?? []).slice();
  if (report.decision) entries.push({ kind: "decision", text: report.decision });
  // Check-in reports can repeat old work. Keep the cycle's own outcome.
  entries.push({ kind: "result", text: report.summary });
  if (report.result && report.result !== report.summary) {
    entries.push({ kind: "result", text: report.result });
  }

  for (const [position, entry] of entries.entries()) {
    const body = entry.text.trim().slice(0, 2000);
    if (!body) continue;
    await client.query(
      `INSERT INTO mission_memory (mission_id, cycle_id, position, kind, body, recorded_at)
       SELECT $1::text, $2::text, $3::int, $4::text, $5::text, $6::timestamptz
       WHERE NOT EXISTS (
         SELECT 1 FROM mission_memory WHERE mission_id = $1 AND kind = $4 AND body = $5
       )
       ON CONFLICT (mission_id, cycle_id, position) DO NOTHING`,
      [cycle.missionId, cycle.id, position, entry.kind, body, cycle.startedAt],
    );
  }
}

const STOP_WORDS = new Set(
  "a an and are as at be by for from had has have how i in is it of on or our so that the their them this to us was we were what when where which who will with would you your".split(" "),
);

function searchTerms(value: string): string[] {
  const words = value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((word) => word.length > 1 && !STOP_WORDS.has(word)))].slice(0, 24);
}

/** Rank matches across the entire mission. Date only breaks score ties.
 * Query terms are plain words and all inputs are bound parameters. */
export async function searchMissionMemory(
  missionId: string,
  search: string,
  kind?: MissionMemoryKind,
): Promise<MissionMemoryEntry[]> {
  const terms = searchTerms(search);
  if (!terms.length) return [];
  const result = await query<{ kind: MissionMemoryKind; body: string; cycle_id: string; recorded_at: Date }>(
    `SELECT memory.kind, memory.body, memory.cycle_id, memory.recorded_at
     FROM mission_memory memory
     CROSS JOIN to_tsquery('simple', $2) AS terms(query)
     WHERE memory.mission_id = $1
       AND ($3::text IS NULL OR memory.kind = $3)
       AND to_tsvector('simple', memory.body) @@ terms.query
     ORDER BY ts_rank(to_tsvector('simple', memory.body), terms.query) DESC,
              memory.recorded_at DESC, memory.cycle_id, memory.position
     LIMIT $4`,
    [missionId, terms.join(" | "), kind ?? null, MISSION_MEMORY_LIMIT],
  );
  return result.rows.map((row) => ({
    kind: row.kind, text: row.body, cycleId: row.cycle_id, recordedAt: row.recorded_at.toISOString(),
  }));
}

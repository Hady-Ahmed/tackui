import { randomUUID } from "node:crypto";
import { z } from "zod";
import { missionToolNameSchema } from "./setup";
import type { MissionRecoveryReview } from "./types";

export const MAX_RECOVERY_TOOLS = 16;
export const RECOVERY_FAILURE_LIMIT = 3;
export const recoveryToolsSchema = z.array(missionToolNameSchema).max(MAX_RECOVERY_TOOLS);
export const missionRecoveryReviewSchema = z.object({
  id: z.string().uuid(),
  cycleId: z.string().min(1).max(160),
  reason: z.enum(["tool_effects", "retry_limit", "stalled"]),
  tools: recoveryToolsSchema,
});

export function reviewAfterFailure(
  cycleId: string, tools: string[], failures: number, limit = RECOVERY_FAILURE_LIMIT,
): MissionRecoveryReview | null {
  if (tools.length) return { id: randomUUID(), cycleId, reason: "tool_effects", tools };
  if (failures >= limit) return { id: randomUUID(), cycleId, reason: "retry_limit", tools: [] };
  return null;
}

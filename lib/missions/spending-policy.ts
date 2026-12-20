import { z } from "zod";
import { missionToolName } from "./tool-policy";

export const MAX_MISSION_SPENDING = Number.MAX_SAFE_INTEGER;
const amount = z.number().int().min(0).max(MAX_MISSION_SPENDING);

export const missionSpendingSchema = z.object({
  limit: amount,
  modelRequest: amount,
  tools: z.array(z.object({ name: missionToolName, amount }).strict()).max(100),
}).strict().refine((policy) => new Set(policy.tools.map(({ name }) => name)).size === policy.tools.length, {
  path: ["tools"], error: "Enter one spending amount per tool.",
});

export type MissionSpendingPolicy = z.infer<typeof missionSpendingSchema>;

export const spendingOperationSchema = z.object({
  kind: z.enum(["model", "tool"]),
  name: z.string().min(1).max(160).refine((name) => !/[\u0000-\u001f]/.test(name)),
});

export const spendingReservationSchema = spendingOperationSchema.extend({
  operationId: z.string().uuid(),
  runId: z.string().min(1).max(160),
}).strict();
export type SpendingReservation = z.infer<typeof spendingReservationSchema>;

export const spendingRequestSchema = spendingOperationSchema.extend({ amount });

export type SpendingRequest = z.infer<typeof spendingRequestSchema>;

export function operationAmount(policy: MissionSpendingPolicy, operation: z.infer<typeof spendingOperationSchema>) {
  return operation.kind === "model"
    ? policy.modelRequest
    : policy.tools.find(({ name }) => name === operation.name)?.amount;
}

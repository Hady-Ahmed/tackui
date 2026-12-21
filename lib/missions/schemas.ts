/**
 * Zod schemas for every mission boundary: the model's `mission_report`
 * callback, mission creation/update bodies, blocker resolutions, and the
 * JSONB columns read back from Postgres (dossier/plan/report).
 *
 * The DDL and these schemas are kept in sync deliberately; the moment one
 * drifts, a report that validates against the schema can fail the column
 * check (or worse, the reverse — a column state the app cannot parse).
 */

import { z } from "zod";
import { missionSpendingSchema } from "./spending-policy";
import { missionToolPolicySchema } from "./tool-policy";
import { taskPlanError } from "./tasks";
import { MISSION_LIFETIME_BUDGET_CAP } from "./limits";
import {
  APPROVAL_MODES,
  BLOCKER_KINDS,
  BLOCKER_STATUSES,
  MISSION_COMMAND_STATUSES,
  MISSION_COMMAND_TYPES,
  MISSION_CYCLE_STATUSES,
  MISSION_MESSAGE_KINDS,
  MISSION_MESSAGE_ROLES,
  MISSION_STATUSES,
  PAUSED_REASONS,
  WAKE_REASONS,
} from "./types";

/* ---------------------------------------------------------------------- */
/* Caps                                                                   */
/* ---------------------------------------------------------------------- */

/** `report.state` and every event payload are capped at this many bytes. */
export const MAX_REPORT_STATE_BYTES = 8 * 1024;
/** Curated chat message cap (a long report summary must not flood the tab). */
export const MAX_MESSAGE_CHARS = 20_000;
/** Journal payload cap after JSON serialization. */
export const MAX_EVENT_PAYLOAD_BYTES = 8 * 1024;
/** Blocker resolution payload cap. */
export const MAX_RESOLUTION_BYTES = 8 * 1024;
/** Control-plane command payload cap (a steer carries only an id/text). */
export const MAX_COMMAND_PAYLOAD_BYTES = 8 * 1024;
/** Write-only credential body cap (fields are individually capped below). */
export const MAX_SECRET_BODY_BYTES = 64 * 1024;
/** Dossier state (merged across cycles) cap. */
export const MAX_DOSSIER_STATE_BYTES = 32 * 1024;
/** Recent steer/decision text retained for prompt rendering. */
export const MAX_RECENT_MESSAGE_CHARS = 600;
/** Decisions kept in the dossier (oldest dropped first). */
export const MAX_DOSSIER_DECISIONS = 50;

/** A "done" report needs a result or a summary at least this long. */
export const SUBSTANTIVE_SUMMARY_MIN = 20;

/* ---------------------------------------------------------------------- */
/* Enums                                                                  */
/* ---------------------------------------------------------------------- */

export const missionStatusSchema = z.enum(MISSION_STATUSES);
export const pausedReasonSchema = z.enum(PAUSED_REASONS);
export const wakeReasonSchema = z.enum(WAKE_REASONS);
export const blockerKindSchema = z.enum(BLOCKER_KINDS);
export const blockerStatusSchema = z.enum(BLOCKER_STATUSES);
export const missionCommandTypeSchema = z.enum(MISSION_COMMAND_TYPES);
export const missionCommandStatusSchema = z.enum(MISSION_COMMAND_STATUSES);
export const missionCycleStatusSchema = z.enum(MISSION_CYCLE_STATUSES);
export const missionMessageRoleSchema = z.enum(MISSION_MESSAGE_ROLES);
export const missionMessageKindSchema = z.enum(MISSION_MESSAGE_KINDS);
export const approvalModeSchema = z.enum(APPROVAL_MODES);

/* ---------------------------------------------------------------------- */
/* Quiet hours                                                            */
/* ---------------------------------------------------------------------- */

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

const scheduleFields = {
  time: z.string().regex(TIME_OF_DAY_RE, "Time must be HH:MM (24h)"),
  tz: z.string().trim().min(1).max(100).refine(isValidTimeZone, "Invalid timezone"),
};

export const missionScheduleSchema = z.discriminatedUnion("frequency", [
  z.object({ frequency: z.literal("daily"), ...scheduleFields }),
  z.object({
    frequency: z.literal("weekly"),
    weekday: z.number().int().min(0).max(6), // Sunday = 0
    ...scheduleFields,
  }),
]);

export type MissionSchedule = z.infer<typeof missionScheduleSchema>;

export const quietHoursSchema = z
  .object({
    start: z.string().regex(TIME_OF_DAY_RE, "Start must be HH:MM (24h)"),
    end: z.string().regex(TIME_OF_DAY_RE, "End must be HH:MM (24h)"),
    tz: z
      .string()
      .min(1)
      .max(100)
      .refine(isValidTimeZone, "Must be a valid IANA timezone"),
  })
  // A zero-length window would mean "always quiet"; reject it explicitly
  // instead of silently never scheduling (start === end disables the window
  // in ICU semantics, which would make the mission run at 3am).
  .refine((q) => q.start !== q.end, {
    error: "Quiet hours start and end must differ",
  });

/* ---------------------------------------------------------------------- */
/* Plan                                                                   */
/* ---------------------------------------------------------------------- */

const taskId = z.number().int().min(1).max(999999);

export const missionPlanStepSchema = z.object({
  step: z.string().min(1).max(500),
  status: z.enum(["todo", "doing", "done", "blocked", "cancelled"]),
  id: taskId.optional(),
  priority: z.enum(["high", "medium", "low"]).optional(),
  depends_on: z.array(taskId).max(10).refine(
    (ids) => new Set(ids).size === ids.length, "Duplicate dependency.",
  ).optional(),
  due_at: z.string().datetime({ offset: true }).max(40).optional(),
  note: z.string().trim().min(1).max(240).optional(),
}).superRefine((task, ctx) => {
  if (task.id === undefined && task.priority === undefined &&
      !task.depends_on && !task.due_at && !task.note && task.status !== "cancelled") return;
  if (!task.id || !task.priority || !task.step.trim()) {
    ctx.addIssue({ code: "custom", message: "Each task needs id, priority and a nonblank step." });
  }
  if (["blocked", "cancelled"].includes(task.status) && !task.note) {
    ctx.addIssue({ code: "custom", message: "Explain blocked or cancelled tasks in note." });
  }
});

export const missionPlanSchema = z.array(missionPlanStepSchema).max(50).superRefine((plan, ctx) => {
  const message = taskPlanError(plan);
  if (message) ctx.addIssue({ code: "custom", message });
});

/* ---------------------------------------------------------------------- */
/* Dossier                                                                */
/* ---------------------------------------------------------------------- */

export const missionDecisionSchema = z.object({
  at: z.string().min(1).max(40),
  text: z.string().min(1).max(2000),
});

export const missionArtifactRefSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
});

export const missionLastReportSchema = z.object({
  status: z.string().min(1).max(40),
  summary: z.string().min(1).max(2000),
  nextStep: z.string().max(1000).optional(),
});

export const missionDossierSchema = z.object({
  state: z.record(z.string(), z.unknown()).default({}),
  decisions: z.array(missionDecisionSchema).max(200).default([]),
  notes: z.string().max(8000).optional(),
  artifacts: z.array(missionArtifactRefSchema).max(100).default([]),
  draftIds: z.array(z.string().max(200)).max(100).default([]),
  lastReport: missionLastReportSchema.optional(),
  recentMessages: z.array(z.string().max(MAX_RECENT_MESSAGE_CHARS)).max(20).default([]),
});

export type MissionDossierInput = z.input<typeof missionDossierSchema>;

/* ---------------------------------------------------------------------- */
/* mission_report (the model-facing protocol)                             */
/* ---------------------------------------------------------------------- */

const reportStateSchema = z.record(z.string(), z.unknown());

const missionMemoryKindSchema = z.enum(["decision", "result", "lesson"]);
export type MissionMemoryKind = z.infer<typeof missionMemoryKindSchema>;

export const missionMemorySearchSchema = z.object({
  query: z.string().trim().min(1).max(400),
  kind: missionMemoryKindSchema.optional(),
}).strict();

const reportMemorySchema = z.object({
  kind: missionMemoryKindSchema,
  text: z.string().trim().min(1).max(600),
});

export const missionReportSchema = z
  .object({
    status: z.enum(["continue", "wait", "blocked", "done", "failed"]),
    summary: z.string().trim().min(1).max(2000),
    next_step: z.string().max(1000).optional(),
    wake_at: z.string().datetime({ offset: true }).nullable().optional(),
    title: z.string().max(120).optional(),
    plan: missionPlanSchema.optional(),
    blocker: z
      .object({
        kind: blockerKindSchema,
        task_id: taskId.optional(),
        title: z.string().max(200),
        detail: z.string().max(4000),
        request: z.record(z.string(), z.unknown()),
      })
      .nullable()
      .optional(),
    // Artifact IDs, linked only if owned by this mission.
    artifacts: z.array(z.string().min(1).max(100)).max(50).optional(),
    state: reportStateSchema.optional(),
    handoff: z.string().trim().min(1).max(1500).optional(),
    decision: z.string().trim().min(1).max(500).optional(),
    memories: z.array(reportMemorySchema).max(4).optional(),
    result: z.string().max(4000).optional(),
  })
  .superRefine((report, ctx) => {
    if (report.blocker?.task_id !== undefined &&
        (report.status !== "blocked" || !report.plan?.some((task) =>
          task.id === report.blocker?.task_id && task.status === "blocked"))) {
      ctx.addIssue({
        code: "custom", path: ["blocker", "task_id"],
        message: "Use task_id only for a blocked report and mark that task blocked with a note.",
      });
    }
    if (report.status === "blocked" && !report.blocker) {
      ctx.addIssue({
        code: "custom",
        path: ["blocker"],
        message: "A blocked report must include a blocker request.",
      });
    }
    if (report.status === "wait" && !report.wake_at && !report.next_step) {
      ctx.addIssue({
        code: "custom",
        path: ["wake_at"],
        message:
          "A wait report needs wake_at (ISO 8601) or a next_step describing the wait.",
      });
    }
    if (
      report.status === "done" &&
      !report.result &&
      report.summary.trim().length < SUBSTANTIVE_SUMMARY_MIN
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["summary"],
        message:
          "A done report needs a result or a summary describing what was accomplished.",
      });
    }
    if (report.state) {
      const size = serializedBytes(report.state);
      if (size > MAX_REPORT_STATE_BYTES) {
        ctx.addIssue({
          code: "custom",
          path: ["state"],
          message: `state is ${size} bytes; the limit is ${MAX_REPORT_STATE_BYTES}.`,
        });
      }
    }
    if (report.blocker && serializedBytes(report.blocker.request) > MAX_REPORT_STATE_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["blocker", "request"],
        message: `blocker.request is too large (limit ${MAX_REPORT_STATE_BYTES} bytes).`,
      });
    }
  });

export type MissionReport = z.infer<typeof missionReportSchema>;

/**
 * Incoming callback reports must refresh the mission's durable memory on
 * every cycle. The base schema keeps `plan`/`state` optional so stored
 * legacy reports still parse on read. New submissions must include both
 * (empty array/object when there is nothing to record) and assign ids
 * and priorities to any legacy steps carried into the new snapshot.
 */
export const missionReportSubmissionSchema = missionReportSchema
  .refine((report) => report.plan !== undefined, {
    error:
      "Every report must include plan (the complete current plan; use [] if none).",
    path: ["plan"],
  })
  .refine((report) => report.plan?.every((task) => task.id !== undefined) ?? true, {
    error: "Assign each task a stable positive integer id and high, medium or low priority.",
    path: ["plan"],
  })
  .refine((report) => report.state !== undefined, {
    error: "Every report must include state (use {} if none).",
    path: ["state"],
  });

/** UTF-8 byte length of a JSON-serializable value, or Infinity when it
 *  cannot be serialized (a BigInt/cycle would otherwise throw here, outside
 *  a zod issue — treat unrepresentable input as oversized). */
export function serializedBytes(value: unknown): number {
  try {
    const text = JSON.stringify(value);
    // TextEncoder (not Buffer) keeps this module safe to import from a
    // client component — the UI reuses the caps for input validation.
    return text === undefined ? 0 : new TextEncoder().encode(text).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/* ---------------------------------------------------------------------- */
/* Creation / update / control bodies                                     */
/* ---------------------------------------------------------------------- */

export const missionCreateSchema = z.object({
  agentId: z.string().min(1),
  goal: z.string().trim().min(1, "Goal is required").max(4000),
  successCriteria: z.string().trim().max(8000).optional().nullable(),
  constraints: z.string().trim().max(8000).optional().nullable(),
  title: z.string().trim().max(120).optional(),
  approvalMode: approvalModeSchema.default("ask_before_risky"),
  toolPolicy: missionToolPolicySchema.optional(),
  spendingPolicy: missionSpendingSchema.optional(),
  maxCycles: z.number().int().min(25).max(1000).default(100),
  cycleTimeoutMinutes: z.number().int().min(15).max(120).default(60),
  schedule: missionScheduleSchema.nullish(),
  startOnSchedule: z.boolean().optional(),
  quietHours: quietHoursSchema.optional().nullable(),
  minWakeMinutes: z.number().int().min(1).max(1440).default(5),
  emailNotifications: z.boolean().default(false),
}).refine((body) => !body.startOnSchedule || body.schedule, {
  error: "Choose a daily or weekly schedule to defer the first run.",
  path: ["schedule"],
});

export type MissionCreateBody = z.input<typeof missionCreateSchema>;

export const missionUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    emailNotifications: z.boolean().optional(),
    schedule: missionScheduleSchema.nullish(),
    constraints: z.string().trim().min(1).max(8000).nullish(),
    toolPolicy: missionToolPolicySchema.optional(),
  spendingPolicy: missionSpendingSchema.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    error: "No supported fields were provided",
  });

export const missionSteerSchema = z.object({
  message: z.string().trim().min(1, "Message is required").max(MAX_MESSAGE_CHARS),
  interrupt: z.boolean().default(false),
});

export const missionBudgetSchema = z.object({
  /** Absolute new cap — replayable, never a delta. */
  maxCycles: z.number().int().min(1).max(MISSION_LIFETIME_BUDGET_CAP),
});

export const missionApprovalSchema = z.object({
  accepted: z.boolean(),
  note: z.string().trim().max(2000).optional(),
});

export const missionReopenSchema = z.object({
  message: z.string().trim().min(1).max(MAX_MESSAGE_CHARS).optional(),
});

/** Resolution payload bound, enforced at the route and again in the store. */
export const blockerResolutionSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (resolution) => serializedBytes(resolution) <= MAX_RESOLUTION_BYTES,
    { error: `Resolution must be at most ${MAX_RESOLUTION_BYTES} bytes.` },
  );

export const blockerResolveSchema = z.object({
  resolution: blockerResolutionSchema.default({}),
});

/** Payload for a control-plane command. Bounded at the store boundary too:
 *  the worker must never receive a payload too large to apply safely. */
export const missionCommandPayloadSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (payload) => serializedBytes(payload) <= MAX_COMMAND_PAYLOAD_BYTES,
    {
      error: `Command payload must be at most ${MAX_COMMAND_PAYLOAD_BYTES} bytes.`,
    },
  );

export const blockerSecretSchema = z
  .object({
    /** Credential provider whose fields are being saved (e.g. "openai"). */
    provider: z.string().trim().min(1).max(100),
    /** Field key → value. The route writes these with the credential store;
     *  they are never echoed back. */
    values: z.record(z.string().min(1).max(100), z.string().min(1).max(20_000)),
  })
  .refine((body) => serializedBytes(body.values) <= MAX_SECRET_BODY_BYTES, {
    error: `Credential values must be at most ${MAX_SECRET_BODY_BYTES} bytes.`,
    path: ["values"],
  });

export type BlockerSecretBody = z.infer<typeof blockerSecretSchema>;

export function parseMissionReport(input: unknown): MissionReport {
  return missionReportSchema.parse(input);
}

"use client";

import { useState } from "react";
import { rankTasks } from "@/lib/missions/tasks";
import { describeSchedule, formatMissionScheduleTime } from "@/lib/missions/wake";
import type { MissionSchedule } from "@/lib/missions/schemas";
import { ScheduleFields } from "./schedule-fields";
import type { PublicMissionDetail } from "@/lib/missions/public";
import type { MissionPlanStep, MissionStatus } from "@/lib/missions/types";
import { DEFAULT_MISSION_TOOL_POLICY, type MissionToolPolicy } from "@/lib/missions/tool-policy";
import type { MissionSpendingPolicy } from "@/lib/missions/spending-policy";
import { MissionTriggersPanel } from "./mission-triggers-panel";
import { MissionSpendingPanel } from "./mission-spending";
import { MissionToolPolicyEditor } from "./mission-tool-policy";
import { formatRelativeTime } from "./mission-display";

const STEP_TONES: Record<MissionPlanStep["status"], string> = {
  done: "border-emerald-200/80 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30",
  doing: "border-blue-200 bg-blue-50 dark:border-blue-900/60 dark:bg-blue-950/30",
  blocked: "border-amber-200 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/30",
  cancelled: "border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950",
  todo: "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60",
};

const STEP_BADGES: Record<MissionPlanStep["status"], string> = {
  done: "bg-emerald-500 text-white",
  doing: "bg-blue-500 text-white",
  blocked: "bg-amber-500 text-white",
  cancelled: "bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300",
  todo: "border border-zinc-300 bg-white text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-500",
};

const STEP_STATUS_LABELS: Record<MissionPlanStep["status"], string> = {
  done: "Done",
  doing: "In progress",
  blocked: "Blocked",
  cancelled: "Cancelled",
  todo: "To do",
};

const STEP_STATUS_PILLS: Record<MissionPlanStep["status"], string> = {
  done: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-200",
  doing: "bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-200",
  blocked: "bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-200",
  cancelled: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400",
  todo: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400",
};

const STEP_GLYPHS: Record<MissionPlanStep["status"], string> = {
  done: "✓",
  doing: "●",
  blocked: "!",
  cancelled: "×",
  todo: "○",
};

function emptyPlanCopy(status: MissionStatus): string {
  switch (status) {
    case "completed":
      return "This mission finished without recording a plan.";
    case "failed":
      return "This mission failed before recording a plan.";
    case "cancelled":
      return "This mission was stopped before recording a plan.";
    default:
      return "The agent hasn't written a plan yet. It appears here after its first cycle.";
  }
}

const SECTION_LABEL =
  "text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500";

type ScheduleSave = (schedule: MissionSchedule | null) => Promise<boolean>;

function MissionSchedulePanel({ mission, save, busy }: {
  mission: PublicMissionDetail;
  save?: ScheduleSave;
  busy?: boolean;
}) {
  const schedule = mission.schedule;
  const [draft, setDraft] = useState<MissionSchedule | null | undefined>();
  const editable = save && ["waiting", "paused", "blocked"].includes(mission.status);
  return (
    <section className="rounded-2xl border border-zinc-200 bg-white p-4 text-sm dark:border-zinc-800 dark:bg-zinc-900">
      {editable && draft !== undefined ? (
        <form className="space-y-3" onSubmit={async (event) => {
          event.preventDefault();
          if (await save(draft)) setDraft(undefined);
        }}>
          <ScheduleFields value={draft} onChange={setDraft} quietHours={mission.quietHours} />
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {mission.status !== "waiting"
              ? "Saving keeps the current status. Work resumes when you are ready."
              : draft ? "Your check-in time changes. Pending work stays scheduled."
              : "Scheduled reports stop. The agent continues until the goal is met."}
          </p>
          <div className="flex items-center gap-3">
            <button disabled={busy} className="rounded-lg bg-blue-600 px-3 py-1.5 text-white disabled:opacity-50">
              Save schedule
            </button>
            <button type="button" disabled={busy} onClick={() => setDraft(undefined)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className={SECTION_LABEL}>Check-in schedule</h2>
            <p className="mt-1">{schedule ? describeSchedule(schedule) : "Until done"}</p>
            {mission.quietHours && (
              <p className="text-xs text-zinc-500">
                Quiet hours {mission.quietHours.start}–{mission.quietHours.end} ({mission.quietHours.tz})
              </p>
            )}
          </div>
          {editable && (
            <button type="button" disabled={busy} onClick={() => setDraft(schedule)}
              className="shrink-0 rounded-lg border border-zinc-300 px-3 py-1.5 text-xs dark:border-zinc-700">
              Edit schedule
            </button>
          )}
        </div>
      )}
      {draft === undefined && schedule && mission.status === "waiting" && (
        <div className="mt-3 border-t border-zinc-100 pt-3 dark:border-zinc-800">
          <dl className="grid gap-2 sm:grid-cols-2">
            {([
              ["Agent’s next work session", mission.workWakeAt],
              ["Your next check-in", mission.nextCheckInAt],
            ] as const).map(([label, date]) => (
              <div key={label}>
                <dt className={SECTION_LABEL}>{label}</dt>
                <dd className="mt-1">
                  {date ? (
                    <time dateTime={date}>
                      {formatMissionScheduleTime(new Date(date), schedule.tz, {
                        month: "short", day: "numeric",
                        hour: "numeric", minute: "2-digit", timeZoneName: "short",
                      })}
                    </time>
                  ) : "No extra session planned"}
                </dd>
              </div>
            ))}
          </dl>
          {mission.dossier.lastReport?.nextStep && (
            <p className="mt-3 whitespace-pre-wrap text-xs text-zinc-500 dark:text-zinc-400">
              {mission.dossier.lastReport.nextStep}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

export function MissionPlanTab({
  mission, onScheduleSave, onConstraintsSave, onToolPolicySave, onSpendingSave, showEventTriggers, toolNames = [], busy,
}: {
  mission: PublicMissionDetail;
  onScheduleSave?: ScheduleSave;
  onConstraintsSave?: (constraints: string | null) => Promise<boolean>;
  showEventTriggers?: boolean;
  onSpendingSave?: (policy: MissionSpendingPolicy) => Promise<boolean>;
  onToolPolicySave?: (policy: MissionToolPolicy) => Promise<boolean>;
  toolNames?: readonly string[];
  busy?: boolean;
}) {
  const [rules, setRules] = useState<string | null>(null);
  const [toolPolicyDraft, setToolPolicyDraft] = useState<MissionToolPolicy | null>(null);
  const canEditRules = onConstraintsSave && ["waiting", "paused"].includes(mission.status);
  const decisions = mission.dossier.decisions;
  const notes = mission.dossier.notes?.trim();
  const doneCount = mission.plan.filter((step) => step.status === "done").length;
  const total = mission.plan.filter((step) => step.status !== "cancelled").length;
  const progress = total ? Math.round((doneCount / total) * 100) : 0;
  const tasks = rankTasks(mission.plan);
  const readyCount = tasks.filter((row) => row.ready).length;
  const active = ["waiting", "queued", "running"].includes(mission.status);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <MissionSchedulePanel key={`schedule:${mission.id}`} mission={mission} save={onScheduleSave} busy={busy} />
        {showEventTriggers && <MissionTriggersPanel key={`triggers:${mission.id}`} missionId={mission.id} />}
        {onSpendingSave && <MissionSpendingPanel key={`spending:${mission.id}`} mission={mission} busy={busy}
          onSave={onSpendingSave} toolNames={toolNames} />}
        {onToolPolicySave && (
          <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between gap-2">
              <h2 className={SECTION_LABEL}>Tool permissions</h2>
              {!toolPolicyDraft && (
                <button
                  type="button"
                  disabled={busy || mission.status === "running"}
                  className="text-xs font-medium text-blue-700 disabled:opacity-50 dark:text-blue-300"
                  onClick={() => setToolPolicyDraft(mission.toolPolicy ?? DEFAULT_MISSION_TOOL_POLICY)}
                >
                  Edit tool permissions
                </button>
              )}
            </div>
            {toolPolicyDraft ? (
              <>
                <MissionToolPolicyEditor policy={toolPolicyDraft} onChange={setToolPolicyDraft} toolNames={toolNames} />
                <div className="flex justify-end gap-3 text-xs">
                  <button type="button" onClick={() => setToolPolicyDraft(null)}>Cancel</button>
                  <button
                    type="button"
                    disabled={busy || mission.status === "running"}
                    className="rounded-md bg-blue-700 px-3 py-1.5 font-medium text-white disabled:opacity-50"
                    onClick={async () => {
                      if (await onToolPolicySave(toolPolicyDraft)) setToolPolicyDraft(null);
                    }}
                  >
                    Save permissions
                  </button>
                </div>
              </>
            ) : (
              <p className="text-sm text-zinc-600 dark:text-zinc-300">
                {mission.toolPolicy
                  ? `Unlisted tools: ${mission.toolPolicy.default === "approval" ? "Require approval" :
                    mission.toolPolicy.default === "deny" ? "Deny" : "Allow automatically"}. ${mission.toolPolicy.rules.length} individual rules.`
                  : mission.approvalMode === "auto" ? "Auto approval mode" : "Ask before known risky actions"}
              </p>
            )}
            {mission.status === "running" && (
              <p className="text-xs text-zinc-500">Permissions can be edited between runs.</p>
            )}
          </section>
        )}
        <section className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className={SECTION_LABEL}>Goal</h2>
          <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-zinc-800 dark:text-zinc-100">
            {mission.goal}
          </p>
          {(mission.successCriteria || mission.constraints || canEditRules) && (
            <div className="mt-4 grid gap-3 border-t border-zinc-100 pt-4 dark:border-zinc-800 sm:grid-cols-2">
              {mission.successCriteria && (
                <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950/60">
                  <h3 className={SECTION_LABEL}>Success criteria</h3>
                  <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                    {mission.successCriteria}
                  </p>
                </div>
              )}
              {(mission.constraints || canEditRules) && (
                <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950/60">
                  <h3 className={SECTION_LABEL}>Constraints</h3>
                  {canEditRules && rules !== null ? (
                    <form onSubmit={async (event) => {
                      event.preventDefault();
                      if (await onConstraintsSave(rules.trim() || null)) setRules(null);
                    }}>
                      <label className="mt-2 block text-xs text-zinc-500">
                        Instructions for every future run
                        <textarea value={rules} rows={5} maxLength={8000}
                          onChange={(e) => setRules(e.target.value)}
                          className="mt-2 w-full rounded-lg border border-zinc-300 bg-white p-2 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100" />
                      </label>
                      <div className="mt-2 flex gap-3 text-xs">
                        <button disabled={busy} className="font-medium text-blue-600 dark:text-blue-400">
                          {rules.trim() ? "Save constraints" : "Remove constraints"}
                        </button>
                        <button type="button" disabled={busy} onClick={() => setRules(null)}>Cancel</button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                        {mission.constraints}
                      </p>
                      {canEditRules && (
                        <button type="button" disabled={busy} onClick={() => setRules(mission.constraints ?? "")}
                          className="mt-2 text-xs font-medium text-blue-600 dark:text-blue-400">
                          {mission.constraints ? "Edit constraints" : "Add constraints"}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className={SECTION_LABEL}>Plan</h2>
            {mission.plan.length > 0 && (
              <span className="text-xs font-medium tabular-nums text-zinc-500 dark:text-zinc-400">
                {mission.plan[0]?.id && <span>{readyCount} ready · </span>}
                {doneCount} of {total} done
              </span>
            )}
          </div>
          {mission.plan.length === 0 ? (
            <p className="mt-2 rounded-xl border border-dashed border-zinc-200 px-3 py-4 text-sm text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
              {emptyPlanCopy(mission.status)}
            </p>
          ) : (
            <>
              <div
                className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
                aria-label="Plan progress"
              >
                <div
                  className="h-full rounded-full bg-emerald-500 transition-[width] duration-500"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <ol className="mt-3 space-y-2">
                {tasks.map(({ task: step, ready, waitingOn, overdue, promotedFor }, index) => (
                  <li
                    key={step.id ?? index}
                    className={`flex items-start gap-3 rounded-xl border px-3 py-2.5 text-sm ${STEP_TONES[step.status]}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${STEP_BADGES[step.status]}`}
                    >
                      {STEP_GLYPHS[step.status]}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                      {step.id && (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
                          {active && ready && index === 0 && (
                            <span className="font-semibold text-blue-600 dark:text-blue-300">Up next</span>
                          )}
                          <span>#{step.id}</span>
                          <span className={step.priority === "high" ? "font-semibold text-amber-700 dark:text-amber-300" : ""}>
                            {step.priority?.[0].toUpperCase()}{step.priority?.slice(1)} priority
                          </span>
                          {step.due_at && (
                            <time dateTime={step.due_at} className={overdue ? "font-semibold text-rose-600 dark:text-rose-300" : ""}>
                              {overdue ? "Overdue" : "Due"} {new Date(step.due_at).toLocaleString(undefined, {
                                dateStyle: "medium", timeStyle: "short",
                              })}
                            </time>
                          )}
                        </div>
                      )}
                      <p className="whitespace-pre-wrap leading-relaxed text-zinc-800 dark:text-zinc-100">
                        {step.step}
                      </p>
                      {waitingOn.length > 0 && step.status !== "cancelled" && (
                        <p className="text-xs text-amber-700 dark:text-amber-300">
                          Waiting on {waitingOn.map((id) => `#${id}`).join(", ")}
                        </p>
                      )}
                      {promotedFor && <p className="text-xs text-blue-600 dark:text-blue-300">Unlocks #{promotedFor}</p>}
                      {step.note && <p className="text-xs text-zinc-600 dark:text-zinc-300">{step.note}</p>}
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${STEP_STATUS_PILLS[step.status]}`}
                    >
                      {STEP_STATUS_LABELS[step.status]}
                    </span>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>

        <div className={`grid gap-4 ${notes ? "sm:grid-cols-2" : ""}`}>
          <section className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-baseline justify-between gap-3">
              <h2 className={SECTION_LABEL}>Decisions</h2>
              {decisions.length > 0 && (
                <span className="text-xs tabular-nums text-zinc-400">
                  {decisions.length}
                </span>
              )}
            </div>
            {decisions.length === 0 ? (
              <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
                No agent decisions recorded yet.
              </p>
            ) : (
              <ul className="mt-3 space-y-3">
                {decisions.slice().reverse().map((decision, index) => (
                  <li
                    key={`${decision.at}-${index}`}
                    className="border-l-2 border-zinc-200 pl-3 dark:border-zinc-700"
                  >
                    <p className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-700 dark:text-zinc-200">
                      {decision.text}
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-400">
                      {formatRelativeTime(decision.at)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {notes && (
            <section className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
              <h2 className={SECTION_LABEL}>Notes</h2>
              <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-zinc-700 dark:text-zinc-200">
                {notes}
              </p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

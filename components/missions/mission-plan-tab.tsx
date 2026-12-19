"use client";

import type { PublicMissionDetail } from "@/lib/missions/public";
import type { MissionPlanStep, MissionStatus } from "@/lib/missions/types";
import { formatRelativeTime } from "./mission-display";

const STEP_TONES: Record<MissionPlanStep["status"], string> = {
  done: "border-emerald-200/80 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30",
  doing: "border-blue-200 bg-blue-50 dark:border-blue-900/60 dark:bg-blue-950/30",
  blocked: "border-amber-200 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/30",
  todo: "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60",
};

const STEP_BADGES: Record<MissionPlanStep["status"], string> = {
  done: "bg-emerald-500 text-white",
  doing: "bg-blue-500 text-white",
  blocked: "bg-amber-500 text-white",
  todo: "border border-zinc-300 bg-white text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-500",
};

const STEP_STATUS_LABELS: Record<MissionPlanStep["status"], string> = {
  done: "Done",
  doing: "In progress",
  blocked: "Blocked",
  todo: "To do",
};

const STEP_STATUS_PILLS: Record<MissionPlanStep["status"], string> = {
  done: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-200",
  doing: "bg-blue-100 text-blue-700 dark:bg-blue-900/60 dark:text-blue-200",
  blocked: "bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-200",
  todo: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400",
};

const STEP_GLYPHS: Record<MissionPlanStep["status"], string> = {
  done: "✓",
  doing: "●",
  blocked: "!",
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

export function MissionPlanTab({ mission }: { mission: PublicMissionDetail }) {
  const decisions = mission.dossier.decisions;
  const notes = mission.dossier.notes?.trim();
  const doneCount = mission.plan.filter((step) => step.status === "done").length;
  const progress =
    mission.plan.length > 0
      ? Math.round((doneCount / mission.plan.length) * 100)
      : 0;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <section className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className={SECTION_LABEL}>Goal</h2>
          <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-zinc-800 dark:text-zinc-100">
            {mission.goal}
          </p>
          {(mission.successCriteria || mission.constraints) && (
            <div className="mt-4 grid gap-3 border-t border-zinc-100 pt-4 dark:border-zinc-800 sm:grid-cols-2">
              {mission.successCriteria && (
                <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950/60">
                  <h3 className={SECTION_LABEL}>Success criteria</h3>
                  <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                    {mission.successCriteria}
                  </p>
                </div>
              )}
              {mission.constraints && (
                <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950/60">
                  <h3 className={SECTION_LABEL}>Constraints</h3>
                  <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
                    {mission.constraints}
                  </p>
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
                {doneCount} of {mission.plan.length} done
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
                {mission.plan.map((step, index) => (
                  <li
                    key={`${index}-${step.step}`}
                    className={`flex items-start gap-3 rounded-xl border px-3 py-2.5 text-sm ${STEP_TONES[step.status]}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${STEP_BADGES[step.status]}`}
                    >
                      {STEP_GLYPHS[step.status]}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap leading-relaxed text-zinc-800 dark:text-zinc-100">
                      {step.step}
                    </span>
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
                {decisions.map((decision, index) => (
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

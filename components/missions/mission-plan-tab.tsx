"use client";

import type { PublicMissionDetail } from "@/lib/missions/public";
import type { MissionPlanStep, MissionStatus } from "@/lib/missions/types";
import { formatRelativeTime } from "./mission-display";

const STEP_TONES: Record<MissionPlanStep["status"], string> = {
  done: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300",
  doing:
    "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-300",
  blocked:
    "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300",
  todo: "border-zinc-200 bg-white text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400",
};

const STEP_MARKS: Record<MissionPlanStep["status"], string> = {
  done: "✓",
  doing: "●",
  blocked: "!",
  todo: "○",
};

const STEP_STATUS_LABELS: Record<MissionPlanStep["status"], string> = {
  done: "Done",
  doing: "In progress",
  blocked: "Blocked",
  todo: "To do",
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

export function MissionPlanTab({ mission }: { mission: PublicMissionDetail }) {
  const decisions = mission.dossier.decisions;
  const notes = mission.dossier.notes?.trim();
  return (
    <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 py-4">
      <section>
        <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Goal
        </h2>
        <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-200">
          {mission.goal}
        </p>
      </section>

      {(mission.successCriteria || mission.constraints) && (
        <div className="grid gap-4 sm:grid-cols-2">
          {mission.successCriteria && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Success criteria
              </h2>
              <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-200">
                {mission.successCriteria}
              </p>
            </section>
          )}
          {mission.constraints && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Constraints
              </h2>
              <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-200">
                {mission.constraints}
              </p>
            </section>
          )}
        </div>
      )}

      <section>
        <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Plan
        </h2>
        {mission.plan.length === 0 ? (
          <p className="mt-1 text-sm text-zinc-400">
            {emptyPlanCopy(mission.status)}
          </p>
        ) : (
          <ol className="mt-2 space-y-1.5">
            {mission.plan.map((step, index) => (
              <li
                key={`${index}-${step.step}`}
                className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${STEP_TONES[step.status]}`}
              >
                <span
                  aria-hidden="true"
                  className="mt-0.5 w-3 shrink-0 text-center text-xs font-semibold"
                >
                  {STEP_MARKS[step.status]}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap">
                  {step.step}
                </span>
                <span className="shrink-0 text-[10px] uppercase tracking-wide opacity-70">
                  {STEP_STATUS_LABELS[step.status]}
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section>
        <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
          Decisions
        </h2>
        {decisions.length === 0 ? (
          <p className="mt-1 text-sm text-zinc-400">
            No agent decisions recorded yet.
          </p>
        ) : (
          <ul className="mt-2 space-y-2">
            {decisions.map((decision, index) => (
              <li
                key={`${decision.at}-${index}`}
                className="rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-800"
              >
                <p className="whitespace-pre-wrap text-zinc-700 dark:text-zinc-200">
                  {decision.text}
                </p>
                <p className="mt-1 text-[10px] text-zinc-400">
                  {formatRelativeTime(decision.at)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {notes && (
        <section>
          <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
            Notes
          </h2>
          <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-200">
            {notes}
          </p>
        </section>
      )}
    </div>
  );
}

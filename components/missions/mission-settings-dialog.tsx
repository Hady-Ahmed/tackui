"use client";

import { useEffect, useRef, useState } from "react";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";
import type { PublicMissionDetail } from "@/lib/missions/public";
import type { MissionSchedule } from "@/lib/missions/schemas";
import { describeSchedule, formatMissionScheduleTime } from "@/lib/missions/wake";
import { MissionTriggersPanel } from "./mission-triggers-panel";
import { ScheduleFields, scheduleModeDescription } from "./schedule-fields";

const SECTION_LABEL =
  "text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400";

type ScheduleSave = (schedule: MissionSchedule | null) => Promise<boolean>;

function scheduleEditHint(status: PublicMissionDetail["status"]): string {
  switch (status) {
    case "completed":
      return "This mission is complete. After reopening it, you can edit the schedule when it’s waiting, paused, or blocked.";
    case "failed":
      return "This mission has failed. After retrying it, you can edit the schedule when it’s waiting, paused, or blocked.";
    case "cancelled":
      return "The schedule is read-only for a stopped mission.";
    default:
      return "You can edit the schedule when the mission is waiting, paused, or blocked.";
  }
}

function MissionSchedulePanel({ mission, save, busy }: {
  mission: PublicMissionDetail;
  save: ScheduleSave;
  busy: boolean;
}) {
  const schedule = mission.schedule ?? null;
  const [draft, setDraft] = useState<MissionSchedule | null | undefined>();
  const editable = ["waiting", "paused", "blocked"].includes(mission.status);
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
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className={SECTION_LABEL}>Check-in schedule</h3>
              <p className="mt-1 font-medium">{schedule ? describeSchedule(schedule) : "Until done"}</p>
            </div>
            {editable && (
              <button type="button" disabled={busy} onClick={() => setDraft(schedule)}
                className="shrink-0 rounded-lg border border-zinc-300 px-3 py-1.5 text-xs dark:border-zinc-700">
                Edit schedule
              </button>
            )}
          </div>
          <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">{scheduleModeDescription(schedule)}</p>
          {mission.quietHours && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Quiet hours {mission.quietHours.start}–{mission.quietHours.end} ({mission.quietHours.tz})
            </p>
          )}
          {!editable && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">{scheduleEditHint(mission.status)}</p>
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
        </div>
      )}
    </section>
  );
}

export function MissionSettingsDialog({ mission, busy, error, onScheduleSave, onAlertsChange, onClose }: {
  mission: PublicMissionDetail;
  busy: boolean;
  error: string | null;
  onScheduleSave: ScheduleSave;
  onAlertsChange: (enabled: boolean) => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(panelRef, { initialFocus: () => closeRef.current });

  useEffect(() => {
    if (busy) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <ModalShell
      label="Mission settings"
      panelRef={panelRef}
      panelClassName="flex max-h-[min(90dvh,calc(100dvh-2rem))] w-full max-w-xl flex-col overflow-hidden"
      onDismiss={busy ? undefined : onClose}
    >
      <header className="mb-4 flex shrink-0 items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Mission settings</h2>
        <button
          ref={closeRef}
          type="button"
          disabled={busy}
          onClick={onClose}
          className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm font-medium disabled:opacity-50 dark:border-zinc-700"
        >
          Close
        </button>
      </header>
      {error && <p role="alert" className="mb-3 text-sm text-red-700 dark:text-red-300">{error}</p>}
      <div className="sidebar-scrollbar -mr-2 min-h-0 space-y-3 overflow-y-auto overscroll-contain pr-2">
        <MissionSchedulePanel mission={mission} save={onScheduleSave} busy={busy} />
        <section className="space-y-2 rounded-2xl border border-zinc-200 bg-white p-4 text-sm dark:border-zinc-800 dark:bg-zinc-900">
          <h3 className={SECTION_LABEL}>Notifications</h3>
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" checked={mission.ownerAlerts} disabled={busy || mission.status === "running"}
              onChange={(event) => onAlertsChange(event.target.checked)} />
            Allow early alerts
          </label>
          <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
            Let the agent flag important updates in Chat as they happen.
          </p>
          {mission.status === "running" && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">You can change this between work sessions.</p>
          )}
        </section>
        <details className="rounded-2xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <summary className="cursor-pointer rounded-2xl px-4 py-3 text-sm font-medium">
            Run when something happens
          </summary>
          <MissionTriggersPanel missionId={mission.id} />
        </details>
      </div>
    </ModalShell>
  );
}

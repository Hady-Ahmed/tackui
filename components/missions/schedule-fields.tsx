"use client";

import { useState } from "react";
import type { MissionSchedule } from "@/lib/missions/schemas";
import type { QuietHours } from "@/lib/missions/types";
import { formatMissionScheduleTime, nextCheckIn, WEEKDAYS } from "@/lib/missions/wake";

const FIELD =
  "mt-1 block w-full min-w-0 rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function scheduleModeDescription(schedule: MissionSchedule | null): string {
  return schedule
    ? "The agent checks in on this schedule in Chat. It can work between updates and stays active when caught up."
    : "The agent can work across several sessions and stops when it reports that the goal is met.";
}

function preview(schedule: MissionSchedule, now: Date, quiet?: QuietHours | null) {
  if (!schedule.time || !schedule.tz.trim()) return null;
  try {
    const at = nextCheckIn(schedule, now, quiet);
    return formatMissionScheduleTime(at, schedule.tz, {
      weekday: "short", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZoneName: "short",
    });
  } catch {
    return null;
  }
}

export function ScheduleFields({
  value, onChange, quietHours,
}: {
  value: MissionSchedule | null;
  onChange: (schedule: MissionSchedule | null) => void;
  quietHours?: QuietHours | null;
}) {
  const [now] = useState(() => new Date());
  const next = value && preview(value, now, quietHours);
  return (
    <fieldset className="min-w-0 space-y-2 text-xs text-zinc-600 dark:text-zinc-300">
      <legend className="font-medium">Check-in schedule</legend>
      <div className="flex rounded-lg bg-zinc-100 p-1 dark:bg-zinc-800">
        {(["goal", "daily", "weekly"] as const).map((frequency) => {
          const selected = (value?.frequency ?? "goal") === frequency;
          return (
            <button
              type="button"
              key={frequency}
              aria-pressed={selected}
              className={`flex-1 rounded-md px-1 py-1.5 font-medium ${selected
                ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-white"
                : "hover:text-blue-600 dark:hover:text-blue-300"}`}
              onClick={() => {
                if (selected) return;
                const fields = { time: value?.time || "09:00", tz: value?.tz || browserTimeZone() };
                onChange(frequency === "goal" ? null : frequency === "daily"
                  ? { ...fields, frequency } : { ...fields, frequency, weekday: 1 });
              }}
            >
              {frequency === "goal" ? "Until done" : frequency === "daily" ? "Daily" : "Weekly"}
            </button>
          );
        })}
      </div>
      <p className="leading-relaxed">{scheduleModeDescription(value)}</p>
      {value && (
        <>
          <div className="grid grid-cols-2 gap-2">
            {value.frequency === "weekly" && (
              <label>
                Day of week
                <select className={FIELD} value={value.weekday}
                  onChange={(e) => onChange({ ...value, weekday: Number(e.target.value) })}>
                  {WEEKDAYS.map((name, day) => <option key={name} value={day}>{name}</option>)}
                </select>
              </label>
            )}
            <label>
              Check-in time
              <input type="time" required className={FIELD} value={value.time}
                onChange={(e) => onChange({ ...value, time: e.target.value })} />
            </label>
            <label className={value.frequency === "weekly" ? "col-span-2" : ""}>
              Schedule timezone
              <input required maxLength={100} className={FIELD} value={value.tz}
                placeholder="Europe/London"
                onChange={(e) => onChange({ ...value, tz: e.target.value })} />
            </label>
          </div>
          <p aria-live="polite" className="leading-relaxed">
            {next ? `Next scheduled check-in · ${next}` : "Enter a time and a valid timezone such as Europe/London."}
          </p>
        </>
      )}
    </fieldset>
  );
}

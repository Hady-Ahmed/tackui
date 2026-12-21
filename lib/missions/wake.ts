/**
 * Wake-time arithmetic — minimum interval, quiet hours, and the failure
 * backoff. The app, worker, and browser share the same IANA data; the
 * nontrivial cases are a wake inside an overnight quiet
 * window and a quiet-window end that lands on a DST transition day.
 *
 * Rules (plan §6.5):
 * - The agent supplies `wake_at`; creation is a user action and bypasses
 *   this helper entirely (the first cycle starts immediately).
 * - Never sooner than `last_cycle_start + min_wake_minutes` — measured from
 *   the cycle START, so a long cycle has already satisfied the interval and
 *   a crash-loop is still clamped.
 * - If the clamped wake falls inside the mission's quiet hours, move it to
 *   the end of the quiet window in the mission's timezone.
 * - A missing wake (`wait` with no `wake_at`) falls back to now + 60 min at
 *   the report layer; this module exposes the constant so the worker and
 *   tests agree.
 */

import moment from "moment-timezone";
import type { MissionReport, MissionSchedule } from "./schemas";
import type { Mission, QuietHours } from "./types";

export const WAIT_FALLBACK_MINUTES = 60;
export const FAILURE_BACKOFF_MAX_MINUTES = 60;

export interface ComputeWakeInput {
  now: Date;
  /** Agent-supplied wake (report `wake_at`). Null/undefined = now. */
  wakeAt?: Date | null;
  /** The mission's last cycle start, or null before the first cycle. */
  lastCycleStart?: Date | null;
  minWakeMinutes: number;
  quietHours?: QuietHours | null;
}

export interface ComputedWake {
  at: Date;
  /** True when the minimum interval pushed the wake later. */
  clampedByMinInterval: boolean;
  /** True when quiet hours moved the wake to the window's end. */
  movedForQuietHours: boolean;
}

/** "HH:MM" → minutes since local midnight. Caller validates the format. */
export function timeOfDayMinutes(value: string): number {
  const [h, m] = value.split(":");
  return Number(h) * 60 + Number(m);
}

interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Pin known IANA offsets to the bundled data while preserving Intl support
 * for explicit offsets and timezones added by a newer runtime. */
function timeZoneAt(date: Date, timeZone: string): string {
  return moment.tz.zone(timeZone) ? moment.tz(date, timeZone).format("Z") : timeZone;
}

export function formatMissionScheduleTime(
  date: Date,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): string {
  return date.toLocaleString(undefined, { ...options, timeZone: timeZoneAt(date, timeZone) });
}

/** The wall-clock parts of `date` in `timeZone` (IANA). */
export function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZoneAt(date, timeZone),
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type);
    if (!part) throw new Error(`Missing ${type} in zoned time formatting`);
    return Number(part.value);
  };
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

/**
 * Convert a local wall-clock time in `timeZone` to a UTC instant. Two
 * offset-correction passes converge for every real wall time (a 1-hour DST
 * shift is corrected exactly); a nonexistent spring-forward wall time has no
 * exact instant and resolves to the post-transition side, which is the
 * useful answer for a quiet-window end.
 */
export function zonedWallTimeToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date {
  const desired = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = desired;
  for (let i = 0; i < 3; i++) {
    const observedParts = getZonedParts(new Date(guess), timeZone);
    const observed = Date.UTC(
      observedParts.year,
      observedParts.month - 1,
      observedParts.day,
      observedParts.hour,
      observedParts.minute,
      observedParts.second,
    );
    const diff = desired - observed;
    if (diff === 0) return new Date(guess);
    guess += diff;
  }

  // The requested wall time does not exist (spring-forward gap). The
  // correction loop oscillates around it, so scan minute-by-minute for the
  // FIRST instant whose local wall clock is at/after the requested time.
  // That is the post-transition side — the useful answer for a quiet-window
  // end. Only gaps take this path (at most a handful of minutes per year).
  const scanStart = Math.min(guess, desired) - 4 * 3_600_000;
  const scanEnd = Math.max(guess, desired) + 4 * 3_600_000;
  for (let t = scanStart; t <= scanEnd; t += 60_000) {
    const parts = getZonedParts(new Date(t), timeZone);
    const observed = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    if (observed >= desired) return new Date(t);
  }
  return new Date(guess);
}

/** Is `date` inside the half-open local quiet window [start, end)? */
export function isWithinQuietHours(date: Date, quiet: QuietHours): boolean {
  const parts = getZonedParts(date, quiet.tz);
  const minutes = parts.hour * 60 + parts.minute;
  const start = timeOfDayMinutes(quiet.start);
  const end = timeOfDayMinutes(quiet.end);
  if (start < end) return minutes >= start && minutes < end;
  // Overnight window, e.g. 22:00–08:00.
  return minutes >= start || minutes < end;
}

/**
 * The first instant strictly after `date` at which the quiet window ends,
 * in the mission's timezone. Only meaningful when `date` is inside the
 * window.
 */
export function endOfQuietWindow(date: Date, quiet: QuietHours): Date {
  const local = getZonedParts(date, quiet.tz);
  const end = timeOfDayMinutes(quiet.end);
  const endHour = Math.floor(end / 60);
  const endMinute = end % 60;

  let candidate = zonedWallTimeToUtc(
    quiet.tz,
    local.year,
    local.month,
    local.day,
    endHour,
    endMinute,
  );
  if (candidate.getTime() <= date.getTime()) {
    // Next local calendar day. UTC date arithmetic on the wall date is safe
    // (no timezone math here — the conversion below applies the zone).
    const nextDay = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
    candidate = zonedWallTimeToUtc(
      quiet.tz,
      nextDay.getUTCFullYear(),
      nextDay.getUTCMonth() + 1,
      nextDay.getUTCDate(),
      endHour,
      endMinute,
    );
  }
  return candidate;
}

/**
 * The effective wake for an agent-supplied report. Creation does not call
 * this helper (it is a user action, not a scheduled wake).
 */
export function computeWake(input: ComputeWakeInput): ComputedWake {
  const base = input.wakeAt ?? input.now;
  let at = base;
  let clampedByMinInterval = false;

  if (input.lastCycleStart) {
    const minimum = new Date(
      input.lastCycleStart.getTime() + input.minWakeMinutes * 60_000,
    );
    if (at.getTime() < minimum.getTime()) {
      at = minimum;
      clampedByMinInterval = true;
    }
  }

  let movedForQuietHours = false;
  if (input.quietHours && isWithinQuietHours(at, input.quietHours)) {
    at = endOfQuietWindow(at, input.quietHours);
    movedForQuietHours = true;
  }

  return { at, clampedByMinInterval, movedForQuietHours };
}

/**
 * Failure requeue backoff: `min(min_wake_minutes × 2^(failures-1), 60 min)`.
 * `failures` is the post-increment consecutive-failure count (≥ 1).
 */
export function failureBackoffMs(
  failures: number,
  minWakeMinutes: number,
): number {
  const exponent = Math.max(0, Math.min(failures - 1, 16));
  const minutes = Math.min(
    minWakeMinutes * 2 ** exponent,
    FAILURE_BACKOFF_MAX_MINUTES,
  );
  return minutes * 60_000;
}

/** Small helper for copy: "in 3 min" / "in 2 h 10 min". */
export function describeWait(from: Date, to: Date): string {
  const ms = Math.max(0, to.getTime() - from.getTime());
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `in ${hours} h` : `in ${hours} h ${rest} min`;
}

/**
 * A scheduled check-in occupies one local calendar slot. Anchor to wall time,
 * never to the duration of the last run. Missed slots coalesce into the run
 * already in progress. Move a quiet slot forward once, even across midnight.
 */
export function nextCheckIn(
  schedule: MissionSchedule,
  after: Date,
  quietHours?: QuietHours | null,
): Date {
  const local = getZonedParts(after, schedule.tz);
  const day = new Date(Date.UTC(local.year, local.month - 1, local.day));
  const interval = schedule.frequency === "weekly" ? 7 : 1;
  if (schedule.frequency === "weekly") {
    day.setUTCDate(day.getUTCDate() + (schedule.weekday - day.getUTCDay() + 7) % 7);
  }
  const [hour, minute] = schedule.time.split(":").map(Number);
  const slot = () => zonedWallTimeToUtc(
    schedule.tz, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(),
    hour, minute,
  );
  let at = slot();
  if (at <= after) {
    day.setUTCDate(day.getUTCDate() + interval);
    at = slot();
  }
  return quietHours && isWithinQuietHours(at, quietHours)
    ? endOfQuietWindow(at, quietHours)
    : at;
}

export const WEEKDAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
] as const;

export function describeSchedule(schedule: MissionSchedule): string {
  const day = schedule.frequency === "daily" ? "Daily" : `Every ${WEEKDAYS[schedule.weekday]}`;
  return `${day} at ${schedule.time} (${schedule.tz})`;
}

/** Only a run prompted for a check-in may consume it. Use the same immutable
 * cycle start on approval resume and crash reconciliation as on dispatch. */
export function checkInDue(
  mission: Pick<Mission, "schedule" | "nextCheckInAt">,
  startedAt: Date,
): boolean {
  return !!mission.schedule && !!mission.nextCheckInAt && mission.nextCheckInAt <= startedAt;
}

/** Plan a successful recurring cycle. The calendar is an independent deadline,
 * not a floor on autonomous work. One lease serves both when the times match. */
export function planRecurringWake(
  mission: Pick<Mission, "nextCheckInAt" | "workWakeAt" | "lastCycleStart" |
    "minWakeMinutes" | "quietHours"> & { schedule: MissionSchedule },
  report: Pick<MissionReport, "status" | "wake_at">,
  startedAt: Date,
  now: Date,
) {
  const checkIn = checkInDue(mission, startedAt);
  const nextCheckInAt = !checkIn && mission.nextCheckInAt
    ? mission.nextCheckInAt
    : nextCheckIn(mission.schedule, now, mission.quietHours);

  // A check-in or steer can arrive before an external job is ready. Preserve
  // its wake unless the agent explicitly schedules a different follow-up.
  let workWakeAt = mission.workWakeAt && mission.workWakeAt > startedAt
    ? mission.workWakeAt : null;
  if (report.status !== "done" || report.wake_at) {
    const fallback = report.status === "wait" ? WAIT_FALLBACK_MINUTES : 0;
    const requested = report.wake_at
      ? new Date(report.wake_at)
      : new Date(now.getTime() + fallback * 60_000);
    workWakeAt = computeWake({
      now,
      wakeAt: requested < now ? now : requested,
      lastCycleStart: mission.lastCycleStart ?? startedAt,
      minWakeMinutes: mission.minWakeMinutes,
      quietHours: mission.quietHours,
    }).at;
  }
  const first = workWakeAt && workWakeAt < nextCheckInAt ? workWakeAt : nextCheckInAt;
  // If work crossed the reporting time, keep that slot outstanding and
  // dispatch as soon as quiet hours permit.
  const nextWakeAt = first < now
    ? computeWake({ now, minWakeMinutes: 0, quietHours: mission.quietHours }).at
    : first;
  return { checkIn, nextCheckInAt, workWakeAt, nextWakeAt };
}

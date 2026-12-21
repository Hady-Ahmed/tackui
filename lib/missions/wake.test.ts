import { describe, it, expect } from "vitest";
import {
  FAILURE_BACKOFF_MAX_MINUTES,
  WAIT_FALLBACK_MINUTES,
  computeWake,
  nextCheckIn,
  checkInDue,
  planRecurringWake,
  describeSchedule,
  describeWait,
  endOfQuietWindow,
  failureBackoffMs,
  getZonedParts,
  isWithinQuietHours,
  zonedWallTimeToUtc,
} from "./wake";
import type { QuietHours } from "./types";

const londonQuiet: QuietHours = {
  start: "22:00",
  end: "08:00",
  tz: "Europe/London",
};
const nyQuiet: QuietHours = {
  start: "22:00",
  end: "08:00",
  tz: "America/New_York",
};

describe("computeWake", () => {
  it("uses the agent wake when outside quiet hours and past the interval", () => {
    const now = new Date("2026-12-13T10:00:00.000Z");
    const wakeAt = new Date("2026-12-13T11:00:00.000Z");
    const result = computeWake({
      now,
      wakeAt,
      lastCycleStart: new Date("2026-12-13T09:00:00.000Z"),
      minWakeMinutes: 5,
      quietHours: null,
    });
    expect(result.at.toISOString()).toBe(wakeAt.toISOString());
    expect(result.clampedByMinInterval).toBe(false);
    expect(result.movedForQuietHours).toBe(false);
  });

  it("clamps a wake sooner than last_cycle_start + min_wake_minutes", () => {
    const lastCycleStart = new Date("2026-12-13T10:00:00.000Z");
    const result = computeWake({
      now: new Date("2026-12-13T10:01:00.000Z"),
      wakeAt: new Date("2026-12-13T10:02:00.000Z"),
      lastCycleStart,
      minWakeMinutes: 5,
      quietHours: null,
    });
    expect(result.at.toISOString()).toBe("2026-12-13T10:05:00.000Z");
    expect(result.clampedByMinInterval).toBe(true);
  });

  it("treats a missing wake as now (then applies the interval)", () => {
    const lastCycleStart = new Date("2026-12-13T10:00:00.000Z");
    const result = computeWake({
      now: new Date("2026-12-13T10:00:30.000Z"),
      wakeAt: null,
      lastCycleStart,
      minWakeMinutes: 5,
      quietHours: null,
    });
    expect(result.at.toISOString()).toBe("2026-12-13T10:05:00.000Z");
  });

  it("turns a past wake into the next allowed time", () => {
    const result = computeWake({
      now: new Date("2026-12-13T10:00:00.000Z"),
      wakeAt: new Date("2026-12-01T00:00:00.000Z"),
      lastCycleStart: new Date("2026-12-13T09:59:00.000Z"),
      minWakeMinutes: 5,
      quietHours: null,
    });
    expect(result.at.toISOString()).toBe("2026-12-13T10:04:00.000Z");
  });

  it("moves a same-day wake inside quiet hours to the window end", () => {
    const quiet: QuietHours = { start: "09:00", end: "17:00", tz: "UTC" };
    const result = computeWake({
      now: new Date("2026-12-13T08:00:00.000Z"),
      wakeAt: new Date("2026-12-13T10:00:00.000Z"),
      minWakeMinutes: 5,
      quietHours: quiet,
    });
    expect(result.at.toISOString()).toBe("2026-12-13T17:00:00.000Z");
    expect(result.movedForQuietHours).toBe(true);
  });

  it("moves a late-night wake to the next morning (overnight window)", () => {
    const result = computeWake({
      now: new Date("2026-12-13T22:00:00.000Z"),
      wakeAt: new Date("2026-12-13T23:00:00.000Z"),
      minWakeMinutes: 5,
      quietHours: londonQuiet,
    });
    expect(result.at.toISOString()).toBe("2026-12-14T08:00:00.000Z");
  });

  it("keeps an early-morning wake's window end on the same day", () => {
    const result = computeWake({
      now: new Date("2026-12-14T03:00:00.000Z"),
      wakeAt: new Date("2026-12-14T03:30:00.000Z"),
      minWakeMinutes: 5,
      quietHours: londonQuiet,
    });
    expect(result.at.toISOString()).toBe("2026-12-14T08:00:00.000Z");
  });

  it("does not move a wake exactly at the quiet-window end (half-open)", () => {
    const result = computeWake({
      now: new Date("2026-12-14T07:00:00.000Z"),
      wakeAt: new Date("2026-12-14T08:00:00.000Z"),
      minWakeMinutes: 5,
      quietHours: londonQuiet,
    });
    expect(result.at.toISOString()).toBe("2026-12-14T08:00:00.000Z");
    expect(result.movedForQuietHours).toBe(false);
  });

  it("handles the London spring-forward quiet-window end (BST)", () => {
    // 00:30 GMT is inside 22:00–08:00; the window ends at 08:00 BST = 07:00Z.
    const result = computeWake({
      now: new Date("2026-03-29T00:30:00.000Z"),
      wakeAt: new Date("2026-03-29T00:30:00.000Z"),
      lastCycleStart: new Date("2026-03-29T00:00:00.000Z"),
      minWakeMinutes: 5,
      quietHours: londonQuiet,
    });
    expect(result.at.toISOString()).toBe("2026-03-29T07:00:00.000Z");
  });

  it("handles the London fall-back quiet-window end (GMT)", () => {
    // 00:30Z is 01:30 BST before the clocks go back; 08:00 GMT = 08:00Z.
    const result = computeWake({
      now: new Date("2026-10-25T00:30:00.000Z"),
      wakeAt: new Date("2026-10-25T00:30:00.000Z"),
      minWakeMinutes: 5,
      quietHours: londonQuiet,
    });
    expect(result.at.toISOString()).toBe("2026-10-25T08:00:00.000Z");
  });

  it("resolves quiet hours in the mission's timezone, not the server's", () => {
    // 02:00Z is 22:00 EDT — the start of New York's quiet window. The end is
    // 08:00 EDT = 12:00Z.
    const result = computeWake({
      now: new Date("2026-06-01T02:00:00.000Z"),
      wakeAt: new Date("2026-06-01T02:00:00.000Z"),
      minWakeMinutes: 5,
      quietHours: nyQuiet,
    });
    expect(result.at.toISOString()).toBe("2026-06-01T12:00:00.000Z");
  });
});

describe("quiet-window helpers", () => {
  it("classifies boundary instants with a half-open window", () => {
    const quiet: QuietHours = { start: "09:00", end: "17:00", tz: "UTC" };
    expect(isWithinQuietHours(new Date("2026-12-13T09:00:00Z"), quiet)).toBe(true);
    expect(isWithinQuietHours(new Date("2026-12-13T16:59:00Z"), quiet)).toBe(true);
    expect(isWithinQuietHours(new Date("2026-12-13T17:00:00Z"), quiet)).toBe(false);
    expect(isWithinQuietHours(new Date("2026-12-13T08:59:00Z"), quiet)).toBe(false);
  });

  it("classifies the overnight window's two ends", () => {
    expect(isWithinQuietHours(new Date("2026-12-13T22:00:00Z"), londonQuiet)).toBe(true);
    expect(isWithinQuietHours(new Date("2026-12-14T07:59:00Z"), londonQuiet)).toBe(true);
    expect(isWithinQuietHours(new Date("2026-12-14T08:00:00Z"), londonQuiet)).toBe(false);
    expect(isWithinQuietHours(new Date("2026-12-13T21:59:00Z"), londonQuiet)).toBe(false);
  });

  it("returns the next window end for an instant inside an overnight window", () => {
    const end = endOfQuietWindow(new Date("2026-12-14T03:00:00Z"), londonQuiet);
    expect(end.toISOString()).toBe("2026-12-14T08:00:00.000Z");
  });

  it("resolves a spring-forward gap to the post-transition side", () => {
    // 01:30 on 2026-03-29 does not exist in London (01:00 GMT jumps to
    // 02:00 BST). The first existing wall time after it is 02:00 BST = 01:00Z.
    expect(
      zonedWallTimeToUtc("Europe/London", 2026, 3, 29, 1, 30).toISOString(),
    ).toBe("2026-03-29T01:00:00.000Z");
    // Berlin jumps 02:00 → 03:00 on the same date; 02:30 resolves to 03:00 CEST.
    expect(
      zonedWallTimeToUtc("Europe/Berlin", 2026, 3, 29, 2, 30).toISOString(),
    ).toBe("2026-03-29T01:00:00.000Z");
  });

  it("does not wake inside an overnight window whose end is in the gap", () => {
    const quiet: QuietHours = { start: "22:00", end: "01:30", tz: "Europe/London" };
    const at = new Date("2026-03-29T00:10:00.000Z");
    const wake = endOfQuietWindow(at, quiet);
    expect(wake.toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(isWithinQuietHours(wake, quiet)).toBe(false);
  });

  it("round-trips a wall time through a timezone", () => {
    const date = zonedWallTimeToUtc("Europe/London", 2026, 6, 1, 9, 30);
    const parts = getZonedParts(date, "Europe/London");
    expect([parts.year, parts.month, parts.day, parts.hour, parts.minute]).toEqual([
      2026, 6, 1, 9, 30,
    ]);
  });
});

describe("failure backoff", () => {
  it("doubles per consecutive failure and caps at 60 minutes", () => {
    expect(failureBackoffMs(1, 5)).toBe(5 * 60_000);
    expect(failureBackoffMs(2, 5)).toBe(10 * 60_000);
    expect(failureBackoffMs(3, 5)).toBe(20 * 60_000);
    expect(failureBackoffMs(4, 5)).toBe(40 * 60_000);
    expect(failureBackoffMs(5, 5)).toBe(FAILURE_BACKOFF_MAX_MINUTES * 60_000);
    expect(failureBackoffMs(10, 5)).toBe(FAILURE_BACKOFF_MAX_MINUTES * 60_000);
  });
});

describe("copy helpers", () => {
  it("describes waits", () => {
    const from = new Date("2026-12-13T10:00:00Z");
    expect(describeWait(from, new Date("2026-12-13T10:00:10Z"))).toBe("now");
    expect(describeWait(from, new Date("2026-12-13T10:05:00Z"))).toBe("in 5 min");
    expect(describeWait(from, new Date("2026-12-13T12:10:00Z"))).toBe("in 2 h 10 min");
    expect(describeWait(from, new Date("2026-12-13T12:00:00Z"))).toBe("in 2 h");
  });

  it("exposes the wait fallback", () => {
    expect(WAIT_FALLBACK_MINUTES).toBe(60);
  });
});

describe("nextCheckIn", () => {
  const daily = { frequency: "daily", time: "09:00", tz: "America/New_York" } as const;
  it("uses permanent Alberta Time even if the runtime timezone data predates the change", () => {
    const schedule = { ...daily, tz: "America/Edmonton" };
    const next = nextCheckIn(schedule, new Date("2026-12-21T14:00:00Z"));
    expect(next.toISOString()).toBe("2026-12-21T15:00:00.000Z");
    expect(getZonedParts(next, schedule.tz)).toMatchObject({ hour: 9, minute: 0 });
  });

  it("keeps local wall time across DST and never reuses the current slot", () => {
    expect(describeSchedule(daily)).toBe("Daily at 09:00 (America/New_York)");
    expect(nextCheckIn(daily, new Date("2026-03-07T14:00Z")).toISOString())
      .toBe("2026-03-08T13:00:00.000Z");
    const repeated = { ...daily, time: "01:30" };
    const first = nextCheckIn(repeated, new Date("2026-11-01T04:00Z"));
    expect(first.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(nextCheckIn(repeated, first).toISOString()).toBe("2026-11-02T06:30:00.000Z");
  });

  it("uses the local weekday, rolls over the year and applies quiet hours", () => {
    const weekly = { frequency: "weekly", weekday: 5, time: "23:00", tz: "UTC" } as const;
    expect(describeSchedule(weekly)).toBe("Every Friday at 23:00 (UTC)");
    const at = nextCheckIn(weekly, new Date("2026-12-25T23:03Z"), londonQuiet);
    expect(at.toISOString()).toBe("2027-01-02T08:00:00.000Z");
    expect(nextCheckIn({ ...weekly, tz: "Asia/Tokyo", time: "08:00" },
      new Date("2026-12-31T22:15Z")).toISOString()).toBe("2026-12-31T23:00:00.000Z");
  });
});

describe("hybrid work and reporting schedule", () => {
  const at = (time: string) => new Date(`2026-12-21T${time}:00Z`);
  const mission = {
    schedule: { frequency: "daily", time: "09:00", tz: "UTC" } as const,
    nextCheckInAt: at("09:00"), lastCycleStart: at("07:00"),
    minWakeMinutes: 5, quietHours: null,
  };

  it("allows useful work before the check-in, with normal clamps and fallbacks", () => {
    const plan = (status: "continue" | "wait" | "done", time?: string) =>
      planRecurringWake(mission, { status, wake_at: time && at(time).toISOString() },
        at("07:00"), at("07:01"));
    expect(plan("continue").nextWakeAt).toEqual(at("07:05"));
    expect(plan("wait").nextWakeAt).toEqual(at("08:01"));
    expect(plan("done").nextWakeAt).toEqual(at("09:00"));
    expect(plan("done", "08:30").nextWakeAt).toEqual(at("08:30"));
    expect(plan("wait", "06:00").nextWakeAt).toEqual(at("07:05"));
    expect(plan("continue", "08:30").nextCheckInAt).toEqual(at("09:00"));
    const quiet = planRecurringWake({ ...mission, quietHours: londonQuiet },
      { status: "continue" }, at("07:00"), at("07:01"));
    expect(quiet.nextWakeAt).toEqual(at("08:00"));
  });

  it("retains future work across a check-in and coalesces simultaneous wakes", () => {
    expect(checkInDue(mission, at("08:59"))).toBe(false);
    expect(checkInDue(mission, at("09:00"))).toBe(true);
    const plan = (workWakeAt: Date) => planRecurringWake({ ...mission, workWakeAt },
      { status: "done" }, at("09:00"), at("09:02"));
    expect(plan(at("13:00")).nextWakeAt).toEqual(at("13:00"));
    expect(plan(at("09:00"))).toMatchObject({
      checkIn: true, workWakeAt: null, nextWakeAt: new Date("2026-12-22T09:00:00Z"),
    });
  });

  it("does not consume the report slot if work runs across it", () => {
    const wake = planRecurringWake(mission, { status: "done" }, at("08:45"), at("09:10"));
    expect(wake).toMatchObject({ checkIn: false, nextWakeAt: at("09:10"), nextCheckInAt: at("09:00") });
  });

  it("coalesces missed check-ins and honors the next work request", () => {
    const wake = planRecurringWake(mission, { status: "wait", wake_at: "2026-12-25T13:00:00Z" },
      new Date("2026-12-25T10:00Z"), new Date("2026-12-25T10:05Z"));
    expect(wake).toMatchObject({
      checkIn: true, nextWakeAt: new Date("2026-12-25T13:00Z"),
      nextCheckInAt: new Date("2026-12-26T09:00Z"),
    });
  });
});

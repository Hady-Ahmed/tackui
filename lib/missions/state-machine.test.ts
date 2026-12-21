import { describe, it, expect } from "vitest";
import {
  InvalidMissionTransitionError,
  MISSION_TRANSITIONS,
  assertMissionTransition,
  canTransition,
  isClaimable,
} from "./state-machine";
import { MISSION_STATUSES, type MissionStatus } from "./types";

describe("mission state machine", () => {
  it("declares a transition list for every status", () => {
    for (const status of MISSION_STATUSES) {
      expect(Array.isArray(MISSION_TRANSITIONS[status])).toBe(true);
    }
  });

  it("treats cancelled as terminal", () => {
    expect(MISSION_TRANSITIONS.cancelled).toEqual([]);
    for (const to of MISSION_STATUSES) {
      expect(canTransition("cancelled", to)).toBe(to === "cancelled");
    }
  });

  it("only reopens completed → queued and retries failed → queued", () => {
    expect(MISSION_TRANSITIONS.completed).toEqual(["queued"]);
    expect(MISSION_TRANSITIONS.failed).toEqual(["queued"]);
  });

  it("never jumps blocked → running (resolve queues first)", () => {
    expect(canTransition("blocked", "running")).toBe(false);
    expect(canTransition("blocked", "queued")).toBe(true);
  });

  it("allows the worker's cycle-outcome transitions", () => {
    const fromRunning: MissionStatus[] = [
      "queued",
      "waiting",
      "blocked",
      "paused",
      "completed",
      "failed",
      "cancelled",
    ];
    for (const to of fromRunning) {
      expect(canTransition("running", to)).toBe(true);
    }
  });

  it("allows claims only from queued/waiting", () => {
    for (const status of MISSION_STATUSES) {
      if (status === "running") continue; // same-status is a no-op write
      expect(canTransition(status, "running")).toBe(
        status === "queued" || status === "waiting",
      );
    }
  });

  it("allows idle pause/stop paths", () => {
    expect(canTransition("queued", "paused")).toBe(true);
    expect(canTransition("waiting", "paused")).toBe(true);
    expect(canTransition("blocked", "paused")).toBe(true);
    expect(canTransition("queued", "cancelled")).toBe(true);
    expect(canTransition("waiting", "cancelled")).toBe(true);
    expect(canTransition("blocked", "cancelled")).toBe(true);
    expect(canTransition("paused", "cancelled")).toBe(true);
  });

  it("rejects an invalid transition with a stable error code", () => {
    expect(() => assertMissionTransition("completed", "running")).toThrow(
      InvalidMissionTransitionError,
    );
    try {
      assertMissionTransition("paused", "completed");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidMissionTransitionError);
      expect((err as InvalidMissionTransitionError).code).toBe(
        "INVALID_MISSION_TRANSITION",
      );
    }
  });

  it("treats same-status writes as no-ops, not transitions", () => {
    expect(canTransition("queued", "queued")).toBe(true);
    expect(canTransition("cancelled", "cancelled")).toBe(true);
  });

  it("isClaimable mirrors the claim SQL", () => {
    for (const status of MISSION_STATUSES) {
      expect(isClaimable(status)).toBe(status === "queued" || status === "waiting");
    }
  });
});

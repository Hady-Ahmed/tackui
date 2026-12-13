import { describe, expect, it } from "vitest";
import type {
  PublicMissionEvent,
  PublicMissionMessage,
} from "@/lib/missions/public";
import { mergeEvents, mergeMessages } from "./mission-merge";

function message(overrides: Partial<PublicMissionMessage> = {}): PublicMissionMessage {
  return {
    id: "msg-1",
    seq: 1,
    cycleId: null,
    role: "assistant",
    kind: "message",
    content: "Working on it.",
    metadata: {},
    consumedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function event(overrides: Partial<PublicMissionEvent> = {}): PublicMissionEvent {
  return {
    id: 1,
    cycleId: null,
    type: "mission_created",
    payload: {},
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("mission poll merges", () => {
  it("dedupes messages by id and keeps seq order", () => {
    const merged = mergeMessages(
      [message({ id: "b", seq: 2 }), message({ id: "a", seq: 1 })],
      [message({ id: "b", seq: 2, content: "updated" }), message({ id: "c", seq: 3 })],
    );
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(merged.find((item) => item.id === "b")?.content).toBe("updated");
  });

  it("dedupes a replayed event and keeps id order", () => {
    const merged = mergeEvents(
      [event({ id: 2, type: "tool_call" }), event({ id: 1 })],
      [event({ id: 2, type: "tool_call" }), event({ id: 3, type: "run_finished" })],
    );
    expect(merged.map((item) => item.id)).toEqual([1, 2, 3]);
    expect(merged).toHaveLength(3);
  });

  it("returns the previous order when nothing new arrives", () => {
    const existing = [event({ id: 1 }), event({ id: 2 })];
    expect(mergeEvents(existing, []).map((item) => item.id)).toEqual([1, 2]);
  });
});

import { describe, expect, it } from "vitest";
import type { PublicMissionEvent } from "@/lib/missions/public";
import {
  cycleSeqMap,
  formatEventPayload,
  groupTimeline,
  missionEventLabel,
  missionEventSummary,
  missionEventToneClass,
  redactEventPayload,
  timelineToolRecords,
} from "./mission-event-display";

function event(
  overrides: Partial<PublicMissionEvent> = {},
): PublicMissionEvent {
  return {
    id: 1,
    cycleId: null,
    type: "mission_created",
    payload: {},
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("mission event display", () => {
  it("redacts credential-shaped keys recursively", () => {
    expect(
      redactEventPayload({
        name: "save",
        apiKey: "sk-live",
        nested: { access_token: "abc", keep: "visible" },
        list: [{ password: "hunter2" }],
      }),
    ).toEqual({
      name: "save",
      apiKey: "[redacted]",
      nested: { access_token: "[redacted]", keep: "visible" },
      list: [{ password: "[redacted]" }],
    });
  });

  it("redacts credentials embedded inside tool arg/result strings", () => {
    const redacted = redactEventPayload({
      args: '{"apiKey":"sk-live","note":"ok"}',
      content: "token=abc123\nvisible",
    }) as Record<string, string>;
    expect(redacted.args).toBe('{"apiKey":"[redacted]","note":"ok"}');
    expect(redacted.content).toBe("token=[redacted]\nvisible");
    expect(
      missionEventSummary(
        event({ type: "tool_call", payload: { args: '{"apiKey":"sk-live"}' } }),
      ),
    ).not.toContain("sk-live");
  });

  it("scrubs quoted keys, auth headers, and dict-style strings when JSON parsing fails", () => {
    const redacted = redactEventPayload({
      // Truncated JSON (the server caps payload size) — parse fails, so the
      // assignment scrub has to see the quoted key.
      truncated: '{"apiKey":"sk-live',
      header: "Authorization: Bearer sk-live-123",
      python: "{'apiKey': 'sk-live'}",
    }) as Record<string, string>;
    expect(redacted.truncated).not.toContain("sk-live");
    expect(redacted.header).toBe("Authorization: [redacted]");
    expect(redacted.python).not.toContain("sk-live");

    expect(
      missionEventSummary(
        event({
          type: "tool_result",
          payload: { content: "Authorization: Bearer sk-live-123" },
        }),
      ),
    ).not.toContain("sk-live");
  });

  it("caps long strings, deep objects, and large arrays", () => {
    const long = "x".repeat(2_100);
    const redacted = redactEventPayload({
      long,
      many: Array.from({ length: 55 }, (_, index) => index),
      deep: { a: { b: { c: { d: { e: { f: { g: "too deep" } } } } } } },
    }) as Record<string, unknown>;
    expect(String(redacted.long)).toHaveLength(2_001);
    expect(redacted.many).toHaveLength(51);
    expect(redacted.many).toContain("…5 more");
    expect(JSON.stringify(redacted.deep)).toContain("[truncated]");
  });

  it("serializes a masked payload and caps the rendered JSON", () => {
    const rendered = formatEventPayload(
      event({
        payload: {
          apiKey: "secret",
          notes: Array.from({ length: 40 }, () => "y".repeat(200)),
        },
      }),
    );
    expect(rendered).toContain('"apiKey": "[redacted]"');
    expect(rendered).toContain("…truncated");
  });

  it("labels known events and includes the tool name", () => {
    expect(missionEventLabel("report_processed")).toBe("Agent reported progress");
    expect(missionEventLabel("report_processed", { checkIn: false })).toBe("Agent reported progress");
    expect(missionEventLabel("report_processed", { checkIn: true })).toBe("Scheduled check-in");
    expect(missionEventSummary(event({
      type: "report_processed", payload: { summary: "Saved two drafts", status: "wait" },
    }))).toBe("Saved two drafts");
    expect(missionEventSummary(event({
      type: "report_processed", payload: { status: "continue", taskChanges: "#1 low → high" },
    }))).toBe("continue · #1 low → high");
    expect(missionEventLabel("tool_call", { name: "mission_report" })).toBe(
      "Tool call — mission_report",
    );
    expect(missionEventLabel("brand_new_thing")).toBe("Brand new thing");
  });

  it("labels explicit approval decisions and preserves the fallback for older entries", () => {
    expect(missionEventLabel("approval_resolved", { accepted: true })).toBe("Approved");
    expect(missionEventLabel("approval_resolved", { accepted: false })).toBe("Denied");
    expect(missionEventLabel("approval_resolved", { accepted: "false" })).toBe("Approval resolved");
    expect(missionEventSummary(event({
      type: "approval_resolved", payload: { accepted: false, action: "update_listing" },
    }))).toBe("update_listing");
  });

  it("summarizes the useful part of each event", () => {
    expect(
      missionEventSummary(event({ type: "run_error", payload: { message: "boom" } })),
    ).toBe("boom");
    expect(
      missionEventSummary(event({ type: "cycle_failed", payload: { error: "timeout" } })),
    ).toBe("timeout");
    expect(
      missionEventSummary(
        event({ type: "report_processed", payload: { status: "continue" } }),
      ),
    ).toBe("continue");
    expect(
      missionEventSummary(
        event({ type: "tool_result", payload: { content: "y".repeat(400) } }),
      ),
    ).toHaveLength(241);
    expect(missionEventSummary(event({ type: "run_finished" }))).toBeNull();
  });

  it("maps cycle ids to their start sequence", () => {
    const seqs = cycleSeqMap([
      event({ id: 2, cycleId: "c2", type: "cycle_started", payload: { seq: 2 } }),
      event({ id: 1, cycleId: "c1", type: "cycle_started", payload: { seq: 1 } }),
    ]);
    expect(seqs.get("c2")).toBe(2);
    expect(seqs.get("c1")).toBe(1);
  });

  it("groups newest first with cycle labels", () => {
    const events = [
      event({ id: 1, type: "mission_created" }),
      event({ id: 2, cycleId: "c1", type: "cycle_started", payload: { seq: 1 } }),
      event({ id: 3, cycleId: "c1", type: "tool_call", payload: { name: "x" } }),
      event({ id: 4, cycleId: "c2", type: "cycle_started", payload: { seq: 2 } }),
      event({ id: 5, cycleId: "c1", type: "approval_resolved", payload: { accepted: true } }),
      event({ id: 6, type: "mission_stopped" }),
    ];
    const groups = groupTimeline(events);
    expect(groups.map((group) => group.label)).toEqual([
      "Mission",
      "Work session 2",
      "Work session 1",
      "Mission",
    ]);
    expect(groups[0].entries.map(({ event: item }) => item.id)).toEqual([6]);
    expect(groups[2].entries.map(({ event: item }) => item.id)).toEqual([2, 3, 5]);
    expect(groups[3].entries.map(({ event: item }) => item.id)).toEqual([1]);
  });

  it("pairs a legacy approval and resumed call with the result in chronological order", () => {
    const request = event({ id: 1, cycleId: "c1", type: "approval_requested", payload: { title: "Approve update_listing" } });
    const call = event({ id: 2, cycleId: "c1", type: "tool_call", payload: { toolCallId: "update", name: "update_listing__0123456789abcdef0123" } });
    const other = event({ id: 3, cycleId: "c1", type: "tool_call", payload: { toolCallId: "lookup", name: "lookup" } });
    const decision = event({ id: 4, cycleId: "c1", type: "approval_resolved", payload: {
      accepted: true, toolLevel: true, action: "update_listing",
    } });
    const resumed = { ...call, id: 5 };
    const updateResult = event({ id: 6, cycleId: "c1", type: "tool_result", payload: { toolCallId: "update" } });
    const lookupResult = event({ id: 7, cycleId: "c1", type: "tool_result", payload: { toolCallId: "lookup" } });
    const nextCall = { ...call, id: 8 };
    const nextResult = { ...updateResult, id: 9 };

    const [group] = groupTimeline([lookupResult, request, call, other, decision, resumed, updateResult, nextCall, nextResult]);
    expect(group.entries).toEqual([
      { event: call, tool: { calls: [call, resumed], approvals: [request, decision], result: updateResult } },
      { event: other, tool: { calls: [other], approvals: [], result: lookupResult } },
      { event: nextCall, tool: { calls: [nextCall], approvals: [], result: nextResult } },
    ]);
    expect(timelineToolRecords(group.entries[0]!.tool!)).toEqual([request, call, decision, resumed, updateResult]);
  });

  it("uses explicit call IDs for batched approvals and leaves ambiguous older decisions on their own row", () => {
    const call = (id: number, toolCallId: string) => event({
      id, cycleId: "c1", type: "tool_call", payload: { toolCallId, name: "update_listing" },
    });
    const calls = [call(1, "a"), call(2, "b"), call(3, "c")];
    const decision = event({
      id: 4, cycleId: "c1", type: "approval_resolved",
      payload: { accepted: false, toolLevel: true, action: "update_listing" },
    });
    const ambiguous = groupTimeline([...calls, decision])[0].entries;
    expect(ambiguous.map((entry) => entry.event)).toEqual([...calls, decision]);
    const exact = { ...decision, payload: { ...decision.payload, toolCallIds: ["b", "c"] } };
    const matched = groupTimeline([...calls, exact])[0].entries;
    expect(matched.map((entry) => entry.tool?.approvals)).toEqual([[], [exact], [exact]]);
  });

  it("leaves unmatched events visible and pairs them when older history arrives", () => {
    const payload = { toolCallId: "reused" };
    const earlier = event({ id: 1, cycleId: "c1", type: "tool_call", payload });
    const matching = event({ id: 2, cycleId: "c2", type: "tool_call", payload });
    const result = event({ id: 3, cycleId: "c2", type: "tool_result", payload });
    const legacy = event({ id: 4, cycleId: "c2", type: "tool_result", payload: {} });

    expect(groupTimeline([result, earlier]).map((group) => group.entries)).toEqual([
      [{ event: result }],
      [{ event: earlier, tool: { calls: [earlier], approvals: [] } }],
    ]);
    expect(groupTimeline([result, earlier, matching, legacy]).map((group) => group.entries)).toEqual([
      [{ event: matching, tool: { calls: [matching], approvals: [], result } }, { event: legacy }],
      [{ event: earlier, tool: { calls: [earlier], approvals: [] } }],
    ]);
  });

  it("retains report callbacks, their tool records, and transport endings in cycle technical details", () => {
    const journal = [
      event({ id: 1, cycleId: "c1", type: "run_finished" }),
      event({ id: 2, cycleId: "c1", type: "report_received" }),
      event({ id: 3, cycleId: "c1", type: "report_processed", payload: { targetStatus: "completed" } }),
      event({ id: 4, cycleId: "c1", type: "tool_call", payload: { toolCallId: "report", name: "mission_report" } }),
      event({ id: 5, cycleId: "c1", type: "tool_result", payload: { toolCallId: "report" } }),
    ];
    const [group] = groupTimeline(journal);
    expect(group.entries.map((entry) => entry.event.id)).toEqual([3]);
    expect(group.technical.map((record) => record.id)).toEqual([1, 2, 4, 5]);
  });

  it("tones failures, pauses, completions, and tools distinctly", () => {
    expect(missionEventToneClass("cycle_failed")).toBe("bg-red-500");
    expect(missionEventToneClass("mission_paused")).toBe("bg-amber-500");
    expect(missionEventToneClass("mission_completed")).toBe("bg-emerald-500");
    expect(missionEventToneClass("tool_call")).toBe("bg-sky-500");
    expect(missionEventToneClass("mission_created")).toBe("bg-zinc-400");
  });
});

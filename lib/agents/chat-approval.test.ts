import { EventType, type CustomEvent, type MessagesSnapshotEvent, type RunAgentInput, type RunFinishedEvent } from "@ag-ui/core";
import { authoritativeActivityTypes } from "@ag-ui/client";
import { describe, expect, it } from "vitest";
import { CHAT_APPROVAL_ACTIVITY, approvalDecisionEvents, stripAgentApprovalEvents, withoutApprovalMessages } from "./chat-approval";

const nextRun: RunAgentInput = { threadId: "thread", runId: "resumed", messages: [], state: {}, tools: [], context: [], forwardedProps: {} };

const suspended: RunFinishedEvent = {
  type: EventType.RUN_FINISHED,
  threadId: "thread",
  runId: "suspended",
  outcome: {
    type: "interrupt",
    interrupts: [
      { id: "first", toolCallId: "send", reason: "Send the announcement?" },
      { id: "second", toolCallId: "archive", reason: "Archive the draft?" },
      { id: "cancelled", toolCallId: "remove", reason: "Remove the reminder?" },
    ],
  },
};

describe("approvalDecisionEvents", () => {
  it("matches explicit choices to pending interrupts in order and omits unrelated or cancelled answers", () => {
    const events = approvalDecisionEvents([suspended], {
      ...nextRun,
      resume: [
        { interruptId: "second", status: "resolved", payload: { approved: false, internal: "not for the transcript" } },
        { interruptId: "first", status: "resolved", payload: { approved: true } },
        { interruptId: "cancelled", status: "cancelled" },
        { interruptId: "unrelated", status: "resolved", payload: { approved: true } },
      ],
    });

    expect(events.filter((event) => event.type === EventType.ACTIVITY_SNAPSHOT).map(({ content }) => content)).toEqual([
      { approved: true, title: "Send the announcement?" },
      { approved: false, title: "Archive the draft?" },
    ]);
    expect(events.filter((event) => event.type === EventType.TOOL_CALL_RESULT)).toEqual([{
      type: EventType.TOOL_CALL_RESULT,
      toolCallId: "archive",
      messageId: "archive-result",
      role: "tool",
      content: "This action was denied.",
    }]);
  });

  it("supports the legacy interrupt/command format and requires a preceding prompt", () => {
    const prompt: CustomEvent = {
      type: EventType.CUSTOM, name: "on_interrupt", value: '{"reason":"Publish the draft?"}',
    };
    const finish: RunFinishedEvent = { ...suspended, outcome: undefined };
    const input = { ...nextRun, forwardedProps: { command: { resume: { approved: false } } } };
    expect(approvalDecisionEvents([prompt, finish], input)[0]?.content).toEqual({ approved: false, title: "Publish the draft?" });
    expect(approvalDecisionEvents([finish], input)).toEqual([]);
    expect(approvalDecisionEvents([suspended], nextRun)).toEqual([]);
  });
});

describe("server-owned approval activity", () => {
  const receipt = approvalDecisionEvents([suspended], {
    ...nextRun, resume: [{ interruptId: "first", status: "resolved", payload: { approved: true } }],
  }).find((event) => event.type === EventType.ACTIVITY_SNAPSHOT)!;
  const receiptMessage = { id: receipt.messageId, role: "activity" as const, activityType: receipt.activityType, content: receipt.content };
  const progress = { id: "my-progress", role: "activity" as const, activityType: "progress", content: { done: true } };

  it("filters receipt copies from input and drops agent-emitted receipt writes", () => {
    expect(withoutApprovalMessages([receiptMessage, progress])).toEqual([progress]);
    expect(stripAgentApprovalEvents(receipt, [])).toBeUndefined();
    const forgedDelta = { type: EventType.ACTIVITY_DELTA, messageId: receipt.messageId, activityType: "progress", patch: [] };
    expect(stripAgentApprovalEvents(forgedDelta, [])).toBeUndefined();
  });

  it("preserves receipt history when an agent replaces its activity snapshot", () => {
    const snapshot: MessagesSnapshotEvent = {
      type: EventType.MESSAGES_SNAPSHOT, messages: [receiptMessage, progress],
    };
    const sanitized = stripAgentApprovalEvents(snapshot, [receiptMessage, progress]) as MessagesSnapshotEvent;
    expect(sanitized.messages).toEqual([progress]);
    expect(authoritativeActivityTypes(sanitized)).toEqual(["progress"]);
    expect(authoritativeActivityTypes(sanitized)).not.toContain(CHAT_APPROVAL_ACTIVITY);
  });
});

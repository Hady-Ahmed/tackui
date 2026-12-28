import { EventType, type ActivitySnapshotEvent, type BaseEvent, type CustomEvent, type Message, type MessagesSnapshotEvent, type RunAgentInput, type RunFinishedEvent, type RunStartedEvent, type ToolCallResultEvent } from "@ag-ui/core";
import { ACTIVITY_HISTORY_METADATA, authoritativeActivityTypes } from "@ag-ui/client";
import { z } from "zod";

export const CHAT_APPROVAL_ACTIVITY = "tackui.approval-decision";
const approvalMessagePrefix = `${CHAT_APPROVAL_ACTIVITY}:`;

export const approvalDecisionSchema = z.object({
  approved: z.boolean(),
  title: z.string(),
});

const approvalChoice = approvalDecisionSchema.pick({ approved: true });
const legacyResume = z.object({ command: z.object({ resume: approvalChoice }) });
const legacyPrompt = z.object({ reason: z.string().optional(), message: z.string().optional() });

export function legacyApprovalPrompt(value: unknown) {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return legacyPrompt.safeParse(value).data;
}

export function approvalTitle(reason?: string): string {
  return reason?.trim() || "Approval required";
}

export function isApprovalDecisionEvent(event: BaseEvent): boolean {
  return event.type === EventType.ACTIVITY_SNAPSHOT &&
    (event as ActivitySnapshotEvent).activityType === CHAT_APPROVAL_ACTIVITY;
}

/** Match the submitted choice to an interrupt in the preceding run. The
 * receipt records the user's decision even if the resumed tool later fails. */
export function approvalDecisionEvents(
  precedingEvents: readonly BaseEvent[],
  input: RunAgentInput,
): (ActivitySnapshotEvent | ToolCallResultEvent)[] {
  const finished = precedingEvents.findLast((event) => event.type === EventType.RUN_FINISHED) as RunFinishedEvent | undefined;
  if (!finished) return [];

  const decisions: (z.infer<typeof approvalDecisionSchema> & { toolCallId?: string })[] = [];
  if (finished.outcome?.type === "interrupt") {
    const resolved = new Map(input.resume?.filter((entry) => entry.status === "resolved")
      .map((entry) => [entry.interruptId, entry.payload]));
    for (const interrupt of finished.outcome.interrupts) {
      const choice = approvalChoice.safeParse(resolved.get(interrupt.id)).data;
      if (choice) decisions.push({ ...choice, title: approvalTitle(interrupt.reason), toolCallId: interrupt.toolCallId });
    }
  } else if (!input.resume?.length) {
    const choice = legacyResume.safeParse(input.forwardedProps).data?.command.resume;
    const interrupt = precedingEvents.findLast((event) => (
      event.type === EventType.CUSTOM && (event as CustomEvent).name === "on_interrupt"
    )) as CustomEvent | undefined;
    if (choice && interrupt) {
      decisions.push({ ...choice, title: approvalTitle(legacyApprovalPrompt(interrupt.value)?.reason) });
    }
  }

  const events: (ActivitySnapshotEvent | ToolCallResultEvent)[] = [];
  for (const [index, { approved, title, toolCallId }] of decisions.entries()) {
    events.push({
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId: `${approvalMessagePrefix}${input.runId}:${index}`,
      activityType: CHAT_APPROVAL_ACTIVITY,
      content: { approved, title },
    });
    if (!approved && toolCallId) {
      events.push({
        type: EventType.TOOL_CALL_RESULT,
        toolCallId,
        messageId: `${toolCallId}-result`,
        role: "tool",
        content: "This action was denied.",
      });
    }
  }
  return events;
}

export function withoutApprovalMessages(messages: Message[]): Message[] {
  return messages.filter((message) => !message.id.startsWith(approvalMessagePrefix) &&
    !(message.role === "activity" && message.activityType === CHAT_APPROVAL_ACTIVITY));
}

/** Keep receipt ids and activity type server-owned. Agent history snapshots
 * retain their authority over their own activities and leave receipts alone. */
export function stripAgentApprovalEvents(event: BaseEvent, currentMessages: Message[]): BaseEvent | undefined {
  if ("messageId" in event && typeof event.messageId === "string" && event.messageId.startsWith(approvalMessagePrefix)) return;
  if ("activityType" in event && event.activityType === CHAT_APPROVAL_ACTIVITY) return;

  if (event.type === EventType.RUN_STARTED) {
    const started = event as RunStartedEvent;
    if (started.input?.messages) {
      return { ...started, input: { ...started.input, messages: withoutApprovalMessages(started.input.messages) } } satisfies RunStartedEvent;
    }
  }
  if (event.type === EventType.MESSAGES_SNAPSHOT) {
    const snapshot = event as MessagesSnapshotEvent;
    const messages = withoutApprovalMessages(snapshot.messages);
    const scope = authoritativeActivityTypes(snapshot);
    const ownsAll = scope === null || (scope === undefined && messages.some((message) => message.role === "activity"));
    const activityTypes = ownsAll
      ? [...currentMessages, ...messages].flatMap((message) => message.role === "activity" ? [message.activityType] : [])
      : scope ?? [];
    const metadata = snapshot.metadata?.[ACTIVITY_HISTORY_METADATA];
    return {
      ...snapshot,
      messages,
      metadata: {
        ...snapshot.metadata,
        [ACTIVITY_HISTORY_METADATA]: {
          ...(metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}),
          authoritativeActivityTypes: [...new Set(activityTypes.filter((type) => type !== CHAT_APPROVAL_ACTIVITY))],
        },
      },
    } satisfies MessagesSnapshotEvent;
  }
  return event;
}

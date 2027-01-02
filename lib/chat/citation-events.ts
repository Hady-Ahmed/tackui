import { EventType, type ActivityDeltaEvent, type ActivitySnapshotEvent, type BaseEvent, type Message, type MessagesSnapshotEvent } from "@ag-ui/core";
import { concatMap, type Observable } from "rxjs";
import { getKnowledgeBaseByStorageKey } from "@/lib/agents/kb-store";
import { CITATION_ACTIVITY, parseReplyCitations } from "./citations";

const activityIdPrefix = "tackui-citations:";

export function withoutCitationMessages(messages: Message[]): Message[] {
  return messages.filter((message) => message.role !== "activity" ||
    (message.activityType !== CITATION_ACTIVITY && !message.id.startsWith(activityIdPrefix)));
}

export function isCitationEvent(event: BaseEvent): event is ActivitySnapshotEvent {
  if (event.type !== EventType.ACTIVITY_SNAPSHOT) return false;
  const activity = event as ActivitySnapshotEvent;
  return activity.activityType === CITATION_ACTIVITY || activity.messageId.startsWith(activityIdPrefix);
}

export async function validateCitationEvent(event: ActivitySnapshotEvent, origin: "direct" | "builder", orgId?: string) {
  const content = parseReplyCitations(event.content);
  if (!content || event.activityType !== CITATION_ACTIVITY || event.messageId !== activityIdPrefix + content.replyId) {
    return null;
  }
  if (origin === "direct" && content.sources.some((source) => source.kind !== "web")) return null;
  if (origin === "builder") {
    const first = content.sources[0];
    if (!orgId || first.kind !== "knowledge" ||
        content.sources.some((source) => source.kind !== "knowledge" || source.corpus !== first.corpus) ||
        !await getKnowledgeBaseByStorageKey(first.corpus, orgId).catch(() => null)) return null;
  }
  return { ...event, content };
}

export function guardCitationEvents(events: Observable<BaseEvent>, origin?: "direct" | "builder", orgId?: string) {
  return events.pipe(concatMap(async (event) => {
    if (isCitationEvent(event)) {
      const validated = origin ? await validateCitationEvent(event, origin, orgId) : null;
      return validated ? [validated] : [];
    }
    if (event.type === EventType.ACTIVITY_DELTA && (event as ActivityDeltaEvent).messageId.startsWith(activityIdPrefix)) {
      return [];
    }
    if (event.type === EventType.MESSAGES_SNAPSHOT) {
      const snapshot = event as MessagesSnapshotEvent;
      return [{ ...snapshot, messages: withoutCitationMessages(snapshot.messages) }];
    }
    return [event];
  }), concatMap((events) => events));
}

import type {
  PublicMissionEvent,
  PublicMissionMessage,
} from "@/lib/missions/public";

/**
 * Id-keyed merges for the combined poll. Both cursors only move forward, but
 * a replayed or overlapping poll can still deliver a row already rendered;
 * the map makes that a no-op and keeps the rendered order stable.
 */
export function mergeMessages(
  previous: PublicMissionMessage[],
  incoming: PublicMissionMessage[],
): PublicMissionMessage[] {
  const byId = new Map(previous.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeEvents(
  previous: PublicMissionEvent[],
  incoming: PublicMissionEvent[],
): PublicMissionEvent[] {
  const byId = new Map(previous.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

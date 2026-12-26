import type { InputContent, Message } from "@ag-ui/core";
import { ATTACHMENT_PATH, type ChatAttachment } from "./policy";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function attachmentId(part: InputContent): string | null {
  if (part.type !== "image" && part.type !== "document") return null;
  if (part.source.type !== "url" || !part.source.value.startsWith(ATTACHMENT_PATH)) return null;
  const id = part.source.value.slice(ATTACHMENT_PATH.length);
  return UUID.test(id) ? id : null;
}

export function attachmentPart(file: ChatAttachment): InputContent {
  return {
    type: file.mime.startsWith("image/") ? "image" : "document",
    source: { type: "url", value: ATTACHMENT_PATH + file.id, mimeType: file.mime },
    metadata: { filename: file.name, size: file.size },
  };
}

export function attachmentReferences(messages: readonly Message[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const id = attachmentId(part);
      if (id) result.set(id, message.id);
    }
  }
  return result;
}

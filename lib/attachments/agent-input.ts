import { EventType, type BaseEvent, type InputContent, type Message, type MessagesSnapshotEvent, type RunAgentInput, type RunStartedEvent } from "@ag-ui/core";
import type { RequestUser } from "@/lib/auth/request-context";
import { getObject } from "@/lib/storage/client";
import { attachmentPolicy } from "./config";
import { ATTACHMENT_TEXT_BYTES, validateAttachmentFiles } from "./policy";
import { attachmentId } from "./parts";
import { AttachmentError, getAttachmentsForRun } from "./store";
import { readBoundedBytes } from "./bytes";

export function hasFileInput(input: RunAgentInput): boolean {
  return (input.messages ?? []).some((message) => message.role === "user" &&
    Array.isArray(message.content) && message.content.some((part) => part.type !== "text"));
}

/** Keep history byte-light. Only the newest user message sends actual file
 * content to the agent; previous attachments remain visible in chat. */
export async function materializeChatAttachments(input: RunAgentInput, user: RequestUser, agentId: string, modelAcceptsImages = false) {
  const refs = new Map<string, string>();
  const originals = new Map<string, Message>();
  for (const message of input.messages) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "text") continue;
      const id = attachmentId(part);
      if (!id || refs.has(id)) throw new AttachmentError("Use the chat file picker to attach supported files.");
      refs.set(id, message.id);
      originals.set(message.id, message);
    }
  }
  const files = await getAttachmentsForRun(user, input.threadId, agentId, [...refs.keys()]);
  for (const [id, messageId] of refs) {
    if (files.get(id)?.message_id !== messageId) throw new AttachmentError("An attachment expired or is unavailable. Attach it again.");
  }

  const newest = input.messages.findLast((message) => message.role === "user");
  const latestFiles = [...refs].filter(([, messageId]) => messageId === newest?.id).map(([id]) => files.get(id)!);
  const policy = attachmentPolicy(agentId, modelAcceptsImages);
  const invalid = validateAttachmentFiles(latestFiles, policy);
  if (invalid) throw new AttachmentError(invalid);

  const messages: Message[] = [];
  for (const message of input.messages) {
    if (message.role !== "user" || !Array.isArray(message.content) || !originals.has(message.id)) {
      messages.push(message);
      continue;
    }
    const content: InputContent[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        content.push(part);
        continue;
      }
      const file = files.get(attachmentId(part)!)!;
      if (message.id !== newest?.id) {
        content.push({ type: "text", text: `[Earlier attachment: ${file.name}]` });
      } else if (file.extracted_text !== null) {
        content.push({ type: "text", text: `[Attachment: ${file.name}]\n${file.extracted_text.slice(0, ATTACHMENT_TEXT_BYTES)}\n[End of attachment]` });
      } else {
        const object = await getObject(file.storage_key);
        const bytes = await readBoundedBytes(object.body, file.size);
        if (!bytes?.length || bytes.length !== file.size) throw new AttachmentError("An attachment is unavailable. Attach it again.");
        content.push({
          type: "image",
          source: { type: "data", mimeType: file.mime, value: bytes.toString("base64") },
          metadata: { filename: file.name },
        });
      }
    }
    // Text-only viewers can consume documents without native PDF support.
    const text = content.every((part) => part.type === "text");
    messages.push({ ...message, content: text ? content.map((part) => part.text).join("\n\n") : content });
  }

  function restoreClientReferences(event: BaseEvent): BaseEvent {
    if (event.type === EventType.RUN_STARTED) {
      const start = event as RunStartedEvent;
      if (start.input) {
        return { ...start, input: { ...start.input, messages: start.input.messages.map((m) => originals.get(m.id) ?? m) } } satisfies RunStartedEvent;
      }
    }
    if (event.type === EventType.MESSAGES_SNAPSHOT) {
      const snapshot = event as MessagesSnapshotEvent;
      return { ...snapshot, messages: snapshot.messages.map((m) => originals.get(m.id) ?? m) } satisfies MessagesSnapshotEvent;
    }
    return event;
  }

  return { input: { ...input, messages }, restoreClientReferences };
}

import type { Message } from "@ag-ui/core";
import { SAVED_QUERY_TOOL, savedResultReference } from "./query-result";

function expiryReference(content: string): RegExp | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(content);
  } catch {
    return;
  }
  const result = savedResultReference.safeParse(payload);
  if (!result.success || !result.data.expires_at) return;

  // Older replies may typeset the hyphens in the tool's ISO timestamp.
  const timestamp = result.data.expires_at.replace(/[+.]/g, "\\$&").replaceAll("-", "[-‐‑]");
  return new RegExp(`\`${timestamp}\`|${timestamp}`, "g");
}

export function showSavedQueryExpiryOnCard(messages: Message[]): Message[] {
  const savedCalls = new Set<string>();
  const expiries: RegExp[] = [];

  return messages.map((message) => {
    if (message.role === "user") {
      savedCalls.clear();
      expiries.length = 0;
    }
    if (message.role === "tool" && savedCalls.delete(message.toolCallId) && typeof message.content === "string") {
      const expiry = expiryReference(message.content);
      if (expiry) expiries.push(expiry);
    }
    if (message.role !== "assistant") return message;
    for (const call of message.toolCalls ?? []) {
      if (call.function.name === SAVED_QUERY_TOOL) savedCalls.add(call.id);
    }
    if (!message.content || !expiries.length) return message;

    const content = expiries.reduce((text, expiry) => text.replace(expiry, "see the result card"), message.content);
    return content === message.content ? message : { ...message, content };
  });
}

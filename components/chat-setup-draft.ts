"use client";

import { createContext } from "react";

export type ChatSetupDraft = { text: string; files: File[]; directModel?: string };
export const ChatSetupDraftContext = createContext<{
  key: string;
  userId: string | null;
  failed: object | null;
  onSubmit: () => void;
  registerComposer: (read: () => ChatSetupDraft) => () => void;
  getComposerDraft: () => ChatSetupDraft | undefined;
} | null>(null);

const DRAFT_LIFETIME = 24 * 60 * 60_000;
type StoredText = { userId: string | null; text: string; fileKey?: string; expires: number; directModel?: string };
type StoredFiles = { files: File[]; expires: number };

export function setupDraftKey(orgId: string, agentId: string, threadId: string): string {
  return `chat-setup:${JSON.stringify([orgId, agentId, threadId])}`;
}

function readText(key: string): StoredText | null {
  try {
    const saved = sessionStorage.getItem(key);
    if (!saved) return null;
    const draft = JSON.parse(saved) as StoredText;
    if (draft.expires > Date.now() && typeof draft.text === "string") return draft;
    sessionStorage.removeItem(key);
    return null;
  } catch {
    return null;
  }
}

export function hasSetupDraft(key: string): boolean {
  return readText(key) !== null;
}

/** File objects need structured clone. The random reference is kept only
 * in this tab's session storage alongside the conversation and user scope. */
function withFiles<T>(operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("tackui-chat-setup", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("files");
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("Draft storage is unavailable."));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("files", "readwrite");
      const store = tx.objectStore("files");
      const request = operation(store);
      const expired = store.openCursor();
      expired.onsuccess = () => {
        const cursor = expired.result;
        if (!cursor) return;
        if ((cursor.value as StoredFiles).expires <= Date.now()) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export async function saveSetupDraft(key: string, userId: string | null, draft: ChatSetupDraft): Promise<void> {
  const previous = readText(key);
  const expires = Date.now() + DRAFT_LIFETIME;
  const fileKey = draft.files.length ? crypto.randomUUID() : undefined;
  if (fileKey) await withFiles((store) => store.put({ files: draft.files, expires }, fileKey));
  sessionStorage.setItem(key, JSON.stringify({ userId, text: draft.text, fileKey, expires, directModel: draft.directModel }));
  const oldFileKey = previous?.fileKey;
  if (oldFileKey) void withFiles((store) => store.delete(oldFileKey)).catch(() => {});
}

export async function loadSetupDraft(key: string, userId: string | null): Promise<ChatSetupDraft | null> {
  const draft = readText(key);
  if (!draft || draft.userId !== userId) return null;
  const fileKey = draft.fileKey;
  const stored = fileKey && await withFiles<StoredFiles | undefined>((store) => store.get(fileKey));
  return {
    text: draft.text,
    files: stored ? stored.files : [],
    ...(typeof draft.directModel === "string" && { directModel: draft.directModel }),
  };
}

export function clearSetupDraft(key: string): void {
  const draft = readText(key);
  sessionStorage.removeItem(key);
  const fileKey = draft?.fileKey;
  if (fileKey) void withFiles((store) => store.delete(fileKey)).catch(() => {});
}

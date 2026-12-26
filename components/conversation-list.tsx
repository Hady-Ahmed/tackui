"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "./confirm-dialog";
import { SidebarActionMenu } from "./sidebar-action-menu";
import { useConversationHistory } from "./use-conversation-history";

export function ConversationList({
  agentId,
  activeThreadId,
  missionThreadIds,
  onSelectThread,
  onNewChat,
}: {
  agentId: string;
  activeThreadId: string;
  missionThreadIds: ReadonlySet<string>;
  onSelectThread: (threadId: string) => void;
  onNewChat: () => void;
}) {
  const { threads, hasMore, loading, loadingOlder, error: listError, refresh, loadOlder } = useConversationHistory(agentId);
  const visibleThreads = threads.filter((thread) => !missionThreadIds.has(thread.id));
  const listId = useId();
  const [focusThread, setFocusThread] = useState<{ id: string } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusThread) {
      document.getElementById(`${listId}-${focusThread.id}`)?.focus({ preventScroll: true });
    }
  }, [focusThread, listId]);

  useEffect(() => {
    if (editingId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingId]);

  const startRename = (threadId: string, currentName: string) => {
    setEditingId(threadId);
    setEditValue(currentName || "");
    setError(null);
  };

  const cancelRename = () => {
    setEditingId(null);
    setEditValue("");
    setError(null);
  };

  const [renaming, setRenaming] = useState(false);

  const submitRename = async (threadId: string) => {
    if (renaming) return;
    const title = editValue.trim();
    if (!title) {
      cancelRename();
      setFocusThread({ id: threadId });
      return;
    }
    setRenaming(true);
    try {
      const res = await fetch(`/api/threads/${threadId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(
          (typeof data === "object" && data && "error" in data
            ? String((data as { error: unknown }).error)
            : null) || "Rename failed",
        );
        return;
      }
      cancelRename();
      setFocusThread({ id: threadId });
      void refresh();
    } catch {
      // Network failure must not die silently — same copy as the other
      // mutating surfaces.
      setError("Couldn't reach the server — please try again.");
    } finally {
      setRenaming(false);
    }
  };

  const [pendingDelete, setPendingDelete] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  /** The row's Delete click (#518): opens the styled confirm with the
   *  conversation's display name captured at ask time, instead of the
   *  native `confirm()`. */
  const requestDelete = (threadId: string, name: string) => {
    setPendingDelete({ id: threadId, name });
  };

  /** The dialog's confirmed Delete — the SAME delete mechanics the
   *  native confirm used to gate (#518 changes the ask, not the
   *  delete). The dialog stays up and locks while the round-trip is in
   *  flight, and closes on any outcome — an error surfaces on the
   *  list's error banner behind the dismissed dialog. */
  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    const threadId = pendingDelete.id;
    setDeleting(true);
    try {
      const res = await fetch(`/api/threads/${threadId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(
          (typeof data === "object" && data && "error" in data
            ? String((data as { error: unknown }).error)
            : null) || "Delete failed",
        );
        setPendingDelete(null);
        return;
      }
      setPendingDelete(null);
      if (threadId === activeThreadId) onNewChat();
      void refresh();
    } catch {
      // Network failure must not die silently — same copy as the other
      // mutating surfaces.
      setError("Couldn't reach the server — please try again.");
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const cancelDelete = () => {
    if (!deleting) setPendingDelete(null);
  };

  const showOlder = async () => {
    const nextId = await loadOlder();
    if (nextId) setFocusThread({ id: nextId });
  };

  const secondaryButton = "rounded-md px-2.5 py-1.5 text-sm font-medium text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-blue-500 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100";
  const loadMessage = listError ?? error;

  return (
    <section aria-label="Conversations" className="border-t border-zinc-200 pt-2 dark:border-zinc-800">
      <h2 className="px-2 pb-1 text-xs font-semibold text-zinc-600 dark:text-zinc-400">Conversations</h2>
      {loadMessage && (
        <div className="mx-2 mb-1 text-xs text-red-700 dark:text-red-300">
          <p role="alert" className="py-1">{loadMessage}</p>
          {listError && !hasMore && (
            <button type="button" onClick={() => void refresh()} className={secondaryButton}>Retry</button>
          )}
        </div>
      )}
      {loading && <p role="status" className="px-3 py-2 text-sm text-zinc-600 dark:text-zinc-400">Loading conversations…</p>}
      {!loading && !listError && visibleThreads.length === 0 && (
        <p className="px-3 py-2 text-sm text-zinc-600 dark:text-zinc-400">No conversations yet</p>
      )}
      <ul className="space-y-0.5">
        {visibleThreads.map((thread) => {
          const name = thread.name || "New conversation";
          const selected = activeThreadId === thread.id;
          if (editingId === thread.id) {
            return (
              <li key={thread.id}>
                <form
                  className="flex items-center gap-1 p-1"
                  onSubmit={(event) => { event.preventDefault(); void submitRename(thread.id); }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !renaming) {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelRename();
                      setFocusThread({ id: thread.id });
                    }
                  }}
                >
                  <input
                    ref={editInputRef} value={editValue} onChange={(event) => setEditValue(event.target.value)}
                    aria-label="Conversation name" maxLength={200}
                    className="min-w-0 flex-1 rounded-md border border-blue-500 bg-white px-2 py-1.5 text-sm text-zinc-900 focus-visible:outline-2 focus-visible:outline-blue-500 dark:bg-zinc-900 dark:text-zinc-50"
                  />
                  <button type="submit" disabled={renaming} className="rounded-md px-1 py-2 text-xs font-medium text-blue-700 disabled:opacity-50 dark:text-blue-300">Save</button>
                  <button
                    type="button" disabled={renaming}
                    onClick={() => { cancelRename(); setFocusThread({ id: thread.id }); }}
                    className="rounded-md px-1 py-2 text-xs text-zinc-600 disabled:opacity-50 dark:text-zinc-400"
                  >
                    Cancel
                  </button>
                </form>
              </li>
            );
          }

          return (
            <li key={thread.id} className={`group flex items-center rounded-lg pr-0.5 ${
              selected ? "bg-zinc-100 dark:bg-zinc-800" : "hover:bg-zinc-100/70 dark:hover:bg-zinc-900"
            }`}>
              <button
                type="button" id={`${listId}-${thread.id}`} title={name} onClick={() => onSelectThread(thread.id)}
                aria-current={selected ? "true" : undefined}
                className={`min-h-9 min-w-0 flex-1 truncate rounded-md px-3 text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500 max-md:min-h-11 ${
                  selected ? "font-medium text-zinc-950 dark:text-zinc-50" : "text-zinc-700 dark:text-zinc-300"
                }`}
              >
                {name}
              </button>
              <SidebarActionMenu
                label={`Actions for ${name}`}
                actions={[
                  { label: "Rename", ariaLabel: `Rename conversation ${name}`, onSelect: () => startRename(thread.id, name) },
                  { label: "Delete", ariaLabel: `Delete conversation ${name}`, danger: true, onSelect: () => requestDelete(thread.id, name) },
                ]}
                className="flex min-h-8 w-7 shrink-0 items-center justify-center rounded-md text-zinc-600 hover:bg-zinc-200 focus-visible:outline-2 focus-visible:outline-blue-500 aria-expanded:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 dark:text-zinc-400 dark:hover:bg-zinc-700 max-md:min-h-11 max-md:w-9"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="13" cy="8" r="1.25" />
                </svg>
              </SidebarActionMenu>
            </li>
          );
        })}
      </ul>
      {hasMore && (
        <button
          type="button" onClick={() => void showOlder()} disabled={loadingOlder}
          className={`mt-1 min-h-9 w-full text-left disabled:opacity-60 ${secondaryButton}`}
        >
          {loadingOlder ? "Loading older conversations…" : "Load older conversations"}
        </button>
      )}
      {pendingDelete && (
        <ConfirmDialog
          label={`Delete conversation "${pendingDelete.name}"`}
          message={`Delete conversation "${pendingDelete.name}"? This cannot be undone.`}
          confirmLabel="Delete" confirmingLabel="Deleting…" busy={deleting}
          onConfirm={() => void confirmDelete()} onCancel={cancelDelete}
        />
      )}
    </section>
  );
}

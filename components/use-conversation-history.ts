"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAgent } from "@copilotkit/react-core/v2";

const PAGE_SIZE = 25;
const REFRESH_BATCH_SIZE = 100;

type Conversation = { id: string; name: string | null };
type ConversationPage = { threads: Conversation[]; nextCursor: string | null };

async function fetchPage(agentId: string, cursor: string | null, limit: number, signal: AbortSignal): Promise<ConversationPage> {
  const params = new URLSearchParams({ agentId, limit: String(limit) });
  if (cursor) params.set("cursor", cursor);
  const response = await fetch(`/api/threads?${params}`, { signal });
  if (!response.ok) throw new Error("Couldn't load conversations.");
  return response.json();
}

export function useConversationHistory(agentId: string) {
  const { agent } = useAgent({ agentId });
  const [threads, setThreads] = useState<Conversation[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const page = useRef<ConversationPage>({ threads: [], nextCursor: null });
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const count = Math.max(PAGE_SIZE, page.current.threads.length);
    const entries = new Map<string, Conversation>();
    let nextCursor: string | null = null;

    try {
      do {
        const limit = Math.min(REFRESH_BATCH_SIZE, count - entries.size);
        const result = await fetchPage(agentId, nextCursor, limit, controller.signal);
        if (controller.signal.aborted) return;
        result.threads.forEach((thread) => entries.set(thread.id, thread));
        nextCursor = result.nextCursor;
      } while (nextCursor && entries.size < count);

      const refreshed = [...entries.values()];
      page.current = { threads: refreshed, nextCursor };
      setThreads(refreshed);
      setHasMore(Boolean(nextCursor));
      setError(null);
    } catch {
      if (!controller.signal.aborted) setError("Couldn't load conversations. Please try again.");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
        setLoadingOlder(false);
      }
    }
  }, [agentId]);

  const loadOlder = async () => {
    const { threads: current, nextCursor } = page.current;
    if (!nextCursor || request.current) return null;
    const controller = new AbortController();
    request.current = controller;
    setLoadingOlder(true);
    setError(null);

    try {
      const result = await fetchPage(agentId, nextCursor, PAGE_SIZE, controller.signal);
      if (controller.signal.aborted) return null;
      const previousIds = new Set(current.map(({ id }) => id));
      const added = result.threads.filter(({ id }) => !previousIds.has(id));
      const combined = [...current, ...added];
      page.current = { threads: combined, nextCursor: result.nextCursor };
      setThreads(combined);
      setHasMore(Boolean(result.nextCursor));
      return added[0]?.id ?? null;
    } catch {
      if (!controller.signal.aborted) setError("Couldn't load older conversations. Please try again.");
      return null;
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoadingOlder(false);
      }
    }
  };

  useEffect(() => {
    let mounted = true;
    const onFocus = () => {
      if (mounted && !request.current) void refresh();
    };
    queueMicrotask(onFocus);
    window.addEventListener("focus", onFocus);
    return () => {
      mounted = false;
      window.removeEventListener("focus", onFocus);
      request.current?.abort();
      request.current = null;
    };
  }, [refresh]);

  useEffect(() => {
    const subscription = agent?.subscribe({
      onRunFinalized: () => { void refresh(); },
      onRunFailed: () => { void refresh(); },
    });
    return () => subscription?.unsubscribe();
  }, [agent, refresh]);

  return { threads, hasMore, loading, loadingOlder, error, refresh, loadOlder };
}

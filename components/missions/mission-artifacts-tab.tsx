"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import {
  isInlineImageMime,
  type PublicArtifact,
} from "@/lib/storage/public";
import type { PublicMissionDetail } from "@/lib/missions/public";

/** Artifacts arrive during a cycle; a slow independent poll keeps the tab
 *  live without widening the combined mission-detail poll. Terminal states
 *  fetch once and stop. */
const POLL_MS = 5000;
const LOAD_TIMEOUT_MS = 10_000;

const ACTIVE_STATUSES = new Set([
  "queued",
  "running",
  "waiting",
]);

function loadTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(LOAD_TIMEOUT_MS)
    : undefined;
}

export function formatArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function loadError(status: number): string {
  if (status === 401) return "Your session expired — reload the page.";
  if (status === 404) return "Mission not found.";
  if (status === 503) return "Mission features aren't configured on this deployment.";
  return "Couldn't load artifacts.";
}

/**
 * Artifacts tab: metadata grid with inline previews for raster images and
 * download links for everything else. Bytes are served by the
 * session-authenticated `/api/artifacts/:id` route, so the bucket key never
 * reaches the browser and no public URL exists.
 */
export function MissionArtifactsTab({
  mission,
}: {
  mission: Pick<PublicMissionDetail, "id" | "status">;
}) {
  const [artifacts, setArtifacts] = useState<PublicArtifact[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const stopped = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    stopped.current = false;

    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await fetch(`/api/missions/${mission.id}/artifacts`, {
          signal: loadTimeoutSignal(),
        });
        if (cancelled) return;
        if (!res.ok) {
          // 401/404/503 will not fix themselves by polling.
          if (res.status === 401 || res.status === 404 || res.status === 503) {
            stopped.current = true;
          }
          setError(loadError(res.status));
          return;
        }
        const body = (await res.json()) as PublicArtifact[];
        if (cancelled) return;
        setArtifacts(Array.isArray(body) ? body : []);
        setError(null);
      } catch {
        // A transient failure keeps the previous list; the poll retries.
        if (!cancelled) {
          setError((previous) => previous ?? "Couldn't load artifacts.");
        }
      } finally {
        inFlight = false;
      }
    };

    void load();
    if (!ACTIVE_STATUSES.has(mission.status)) return undefined;
    const timer = setInterval(() => {
      if (!stopped.current) void load();
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [mission.id, mission.status, reloadToken]);

  // A terminal mission can still receive a late upload (the server accepts
  // them for settled cycles). The poll stops at settlement, so refresh when
  // the user returns to the tab instead of leaving that artifact hidden.
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onFocus = () => {
      if (document.visibilityState === "visible") {
        setReloadToken((token) => token + 1);
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  if (artifacts === null && !error) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6">
        <p className="text-sm text-zinc-400">Loading artifacts…</p>
      </div>
    );
  }

  if (artifacts === null && error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <p role="alert" className="max-w-sm text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
        <button
          type="button"
          onClick={() => {
            stopped.current = false;
            setReloadToken((token) => token + 1);
          }}
          className="rounded-lg border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
        >
          Try again
        </button>
      </div>
    );
  }

  if (artifacts !== null && artifacts.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center">
        <p className="max-w-sm text-sm text-zinc-400">
          No artifacts yet. Images and files saved by the agent will be listed
          here.
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      {error && (
        <p role="alert" className="mb-3 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {(artifacts ?? []).map((artifact) => {
          const href = `/api/artifacts/${artifact.id}`;
          const preview = isInlineImageMime(artifact.mime);
          return (
            <li
              key={artifact.id}
              className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950"
            >
              {preview ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="relative block aspect-video overflow-hidden bg-zinc-100 dark:bg-zinc-900"
                >
                  {/* `unoptimized` bypasses Next's server-side optimizer,
                      which would fetch the authenticated route without the
                      session cookie. The browser loads it directly. */}
                  <Image
                    src={href}
                    alt={artifact.name}
                    fill
                    unoptimized
                    sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
                    className="object-contain"
                  />
                </a>
              ) : (
                <div className="flex aspect-video items-center justify-center bg-zinc-100 text-xs text-zinc-400 dark:bg-zinc-900">
                  {artifact.mime}
                </div>
              )}
              <div className="flex min-w-0 flex-col gap-1 p-3">
                <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-100">
                  {artifact.name}
                </p>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  {artifact.mime} · {formatArtifactSize(artifact.size)}
                  {artifact.cycleId
                    ? ` · cycle ${artifact.cycleId.slice(0, 8)}`
                    : ""}
                </p>
                <a
                  href={href}
                  download={artifact.name}
                  aria-label={`Download ${artifact.name}`}
                  className="mt-1 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Download
                </a>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

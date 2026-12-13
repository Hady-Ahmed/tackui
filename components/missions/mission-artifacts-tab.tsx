"use client";

import type { PublicMissionDetail } from "@/lib/missions/public";

/**
 * Artifacts tab (metadata only until storage lands). The dossier records the
 * saved id + name; previews and downloads arrive with the authenticated
 * artifact route, so this tab deliberately does not invent a URL.
 */
export function MissionArtifactsTab({
  mission,
}: {
  mission: PublicMissionDetail;
}) {
  const artifacts = mission.dossier.artifacts;
  if (artifacts.length === 0) {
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
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {artifacts.map((artifact) => (
          <li
            key={artifact.id}
            className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900"
          >
            <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-100">
              {artifact.name}
            </p>
            <p className="mt-1 truncate font-mono text-[10px] text-zinc-400">
              {artifact.id}
            </p>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-[11px] text-zinc-400">
        Saved artifacts are recorded here now. Inline previews and downloads
        arrive with artifact storage in a later release.
      </p>
    </div>
  );
}

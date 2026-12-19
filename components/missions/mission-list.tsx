"use client";

import { useState } from "react";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";
import { TERMINAL_MISSION_STATUSES } from "@/lib/missions/types";
import {
  missionAgent,
  missionInitial,
  missionNeedsYou,
  missionStatusDotClass,
  missionStatusLabel,
  missionSubtitle,
  sortMissions,
} from "./mission-display";

/** How many finished missions stay in the sidebar before the rest fold behind
 *  a "Show older" toggle. Active and attention-worthy rows are never capped. */
const VISIBLE_PAST_MISSIONS = 5;

function isPastMission(mission: PublicMission): boolean {
  return (
    TERMINAL_MISSION_STATUSES.includes(mission.status) &&
    !mission.needsAttention
  );
}

/**
 * The sidebar's Missions section. Expanded rows carry the status dot,
 * title, a live subtitle, the cycle budget and the agent's name; the
 * collapsed rail shows a small stack of mission tiles (status dot on the
 * corner, first letter as the avatar) because there is no room for a list.
 * `missionsEnabled` is false when the API answers 503 — the whole section is
 * hidden rather than showing a list that can never progress.
 */
export function MissionList({
  missions,
  agents,
  activeMissionId,
  onSelectMission,
  onNewMission,
  collapsed = false,
}: {
  missions: PublicMission[];
  agents: PublicAgent[];
  activeMissionId: string | null;
  onSelectMission: (id: string) => void;
  onNewMission: () => void;
  collapsed?: boolean;
}) {
  const [showAllPast, setShowAllPast] = useState(false);
  const sorted = sortMissions(missions);
  const needsYou = sorted.filter(missionNeedsYou).length;
  const past = sorted.filter(isPastMission);
  const hiddenPastCount = Math.max(0, past.length - VISIBLE_PAST_MISSIONS);
  const visibleIds =
    hiddenPastCount === 0 || showAllPast
      ? null
      : new Set(
          [
            ...sorted.filter((mission) => !isPastMission(mission)),
            ...past.slice(0, VISIBLE_PAST_MISSIONS),
            ...sorted.filter(
              (mission) => mission.id === activeMissionId,
            ),
          ].map((mission) => mission.id),
        );
  const visible = visibleIds
    ? sorted.filter((mission) => visibleIds.has(mission.id))
    : sorted;

  if (collapsed) {
    const collapsedMissions = sorted.slice(0, 4);
    if (
      activeMissionId &&
      !collapsedMissions.some((mission) => mission.id === activeMissionId)
    ) {
      const active = sorted.find((mission) => mission.id === activeMissionId);
      if (active) collapsedMissions.unshift(active);
    }
    return (
      <div className="mt-2 flex max-h-[45dvh] w-full shrink-0 flex-col items-center gap-1 overflow-y-auto border-t border-zinc-200 pt-2 dark:border-zinc-800">
        <p className="text-[9px] font-medium uppercase tracking-wide text-zinc-400">
          Missions
        </p>
        {collapsedMissions.map((mission) => {
          const active = activeMissionId === mission.id;
          const needsYou = missionNeedsYou(mission);
          return (
            <button
              key={mission.id}
              type="button"
              onClick={() => onSelectMission(mission.id)}
              title={`${mission.title} — ${missionStatusLabel(mission.status)}`}
              aria-label={`Open mission ${mission.title} (${missionStatusLabel(mission.status)})`}
              className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-medium transition-colors ${
                active
                  ? needsYou
                    ? "bg-amber-100 text-amber-800 ring-2 ring-amber-400 dark:bg-amber-950 dark:text-amber-200"
                    : "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300"
                  : needsYou
                    ? "bg-amber-50 text-amber-700 ring-2 ring-amber-400 dark:bg-amber-950 dark:text-amber-300"
                    : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              }`}
            >
              {missionInitial(mission.title)}
              <span
                role="img"
                aria-label={missionStatusLabel(mission.status)}
                className={`absolute -bottom-0.5 -right-0.5 inline-block h-2 w-2 rounded-full border border-white dark:border-zinc-950 ${missionStatusDotClass(mission.status)}`}
              />
            </button>
          );
        })}
        <button
          type="button"
          onClick={onNewMission}
          title="New mission"
          aria-label="New mission"
          className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
        >
          <TargetIcon />
        </button>
      </div>
    );
  }

  return (
    <div className="mt-5">
      <div className="flex items-center gap-1 px-2 py-1">
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-400">
          Missions
        </p>
        {needsYou > 0 && (
          <span
            className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:bg-amber-950 dark:text-amber-300"
            aria-label={`${needsYou} mission${needsYou === 1 ? " needs" : "s need"} attention`}
          >
            {needsYou}
          </span>
        )}
        <button
          type="button"
          onClick={onNewMission}
          title="New mission"
          aria-label="New mission"
          className="ml-auto rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-300"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="currentColor"
            className="h-4 w-4"
            aria-hidden="true"
          >
            <path d="M12 5.25a.75.75 0 0 1 .75.75v5.25H18a.75.75 0 0 1 0 1.5h-5.25V18a.75.75 0 0 1-1.5 0v-5.25H6a.75.75 0 0 1 0-1.5h5.25V6a.75.75 0 0 1 .75-.75Z" />
          </svg>
        </button>
      </div>

      {sorted.length === 0 ? (
        <div className="px-3 py-2 text-xs text-zinc-400">
          No missions yet.{" "}
          <button
            type="button"
            onClick={onNewMission}
            className="font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            Start one
          </button>{" "}
          — give an agent a goal and it will keep working in the background.
        </div>
      ) : (
        <>
        <ul className="space-y-0.5">
          {visible.map((mission) => {
            const active = activeMissionId === mission.id;
            const needsYou = missionNeedsYou(mission);
            const agent = missionAgent(agents, mission.agentId);
            return (
              <li key={mission.id}>
                <button
                  type="button"
                  onClick={() => onSelectMission(mission.id)}
                  title={mission.title}
                  className={`flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left transition-colors ${
                    active
                      ? needsYou
                        ? "bg-amber-50 text-amber-900 ring-1 ring-inset ring-amber-200 dark:bg-amber-950/50 dark:text-amber-100 dark:ring-amber-900"
                        : "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300"
                      : needsYou
                        ? "bg-amber-50/70 text-zinc-700 hover:bg-amber-100/70 dark:bg-amber-950/40 dark:text-zinc-200 dark:hover:bg-amber-950/60"
                        : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  }`}
                >
                  <span className="relative mt-0.5 shrink-0">
                    {agent?.templateIcon ? (
                      <span
                        className="flex h-6 w-6 items-center justify-center text-lg leading-none"
                        aria-hidden="true"
                      >
                        {agent.templateIcon}
                      </span>
                    ) : (
                      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-100 text-[11px] font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                        {(agent?.name ?? mission.title).charAt(0).toUpperCase()}
                      </span>
                    )}
                    <span
                      role="img"
                      aria-label={missionStatusLabel(mission.status)}
                      title={missionStatusLabel(mission.status)}
                      className={`absolute -bottom-0.5 -right-0.5 inline-block h-2 w-2 rounded-full border border-white dark:border-zinc-950 ${missionStatusDotClass(mission.status)}`}
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate text-sm font-medium">
                        {mission.title}
                      </span>
                      <span className="ml-auto shrink-0 text-[10px] tabular-nums text-zinc-400">
                        {mission.cyclesUsed}/{mission.maxCycles}
                      </span>
                    </span>
                    <span
                      className={`mt-0.5 block truncate text-xs ${
                        needsYou
                          ? "font-medium text-amber-700 dark:text-amber-300"
                          : "text-zinc-400"
                      }`}
                    >
                      {agent ? `${agent.name} · ` : ""}
                      {missionSubtitle(mission)}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {hiddenPastCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAllPast((previous) => !previous)}
            aria-expanded={showAllPast}
            className="mt-1 w-full rounded-lg px-3 py-1.5 text-left text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            {showAllPast
              ? "Show fewer"
              : `Show ${hiddenPastCount} older mission${hiddenPastCount === 1 ? "" : "s"}`}
          </button>
        )}
        </>
      )}
    </div>
  );
}

function TargetIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="currentColor"
      className="h-4 w-4"
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM3 8a5 5 0 1 1 10 0A5 5 0 0 1 3 8Z"
        clipRule="evenodd"
      />
      <path d="M8 5.25a2.75 2.75 0 1 0 0 5.5 2.75 2.75 0 0 0 0-5.5Z" />
    </svg>
  );
}

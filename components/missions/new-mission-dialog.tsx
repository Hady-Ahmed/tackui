"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { MissionSchedule } from "@/lib/missions/schemas";
import { ScheduleFields, browserTimeZone } from "./schedule-fields";
import type { PublicAgent } from "@/lib/agents/agents.config";
import type { PublicMission } from "@/lib/missions/public";
import { MissionSpendingFields, parseSpendingDraft, spendingDraft } from "./mission-spending";
import { MissionToolPolicyEditor } from "./mission-tool-policy";
import { DEFAULT_MISSION_TOOL_POLICY, type MissionToolPolicy } from "@/lib/missions/tool-policy";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";

const MAX_CYCLE_CHOICES = ["25", "50", "100", "200"] as const;
/** Internal anti-loop spacing between cycles; not a user decision. */
const DEFAULT_MIN_WAKE_MINUTES = 5;

const BUILDER_ONLY_HINT =
  "Missions run agents built with the agent builder. Build one first, then launch a mission.";

const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
const REQUEST_TIMEOUT_MS = 15_000;

function requestTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    : undefined;
}

/**
 * The first supported Etsy journey (plan §13.5). Draft creation and image
 * upload are safe; publishing is deliberately excluded. The fields prefill
 * but stay editable — the template is a starting point, not a contract.
 */
const ETSY_TEMPLATE = {
  goal: "Create 5 draft listings for a digital AI-art print shop. For each: generate one image, write a title, a description, 13 tags, a price, and choose a taxonomy. Save the images as artifacts. Do not publish. Report the 5 draft listing IDs and the artifact IDs.",
  successCriteria:
    "Five draft listings exist in Etsy, each with one uploaded image, a title, description, 13 tags, a price, and a taxonomy. Every image is saved as a mission artifact. Report the draft listing IDs and artifact IDs.",
  constraints:
    "Do not publish any listing, change an existing live listing, or touch inventory. Drafts only. If an Etsy call fails with 401, report continue (end this cycle so the next cycle can refresh the connection).",
} as const;

const ETSY_REVIEW_TEMPLATE = {
  goal: "Review my Etsy shop. Choose what to investigate and when to follow up between scheduled updates. Inspect active, draft and sold-out listings. Compare counts and notable listing changes against the last review. Investigate the most important change and recommend one specific improvement.",
  successCriteria:
    "Start with a dated baseline. Report changes with listing IDs and evidence, flag missing data, and save the latest counts and open questions for next time. If nothing material changed, say so briefly.",
  constraints:
    "Read only. Do not create, edit, publish or delete listings. Never infer sales or revenue from stock changes. Identify partial results and distinguish recommendations from completed actions.",
} as const;

function serverError(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const message = String((body as { error: unknown }).error);
    if (message) return message;
  }
  return fallback;
}

/**
 * New mission dialog. Builder agents only — a manual agent has no AgentOS
 * mission tools, so offering it would fail at the run gate instead of at
 * launch. All limits mirror `missionCreateSchema`; the server validates
 * again, this just keeps the obvious mistakes out of the round trip.
 */
export function NewMissionDialog({
  open,
  agents,
  onClose,
  onCreated,
}: {
  open: boolean;
  agents: PublicAgent[];
  onClose: () => void;
  onCreated: (mission: PublicMission) => void;
}) {
  if (!open) return null;
  return (
    <NewMissionDialogBody agents={agents} onClose={onClose} onCreated={onCreated} />
  );
}

function NewMissionDialogBody({
  agents,
  onClose,
  onCreated,
}: {
  agents: PublicAgent[];
  onClose: () => void;
  onCreated: (mission: PublicMission) => void;
}) {
  const builderAgents = agents.filter((agent) => agent.origin === "builder");
  const [agentId, setAgentId] = useState(builderAgents[0]?.id ?? "");
  const selectedAgent = builderAgents.find((agent) => agent.id === agentId);
  const hasEtsyTemplate =
    selectedAgent?.requirements?.tools.some(
      (tool) => tool.connection === "etsy",
    ) ?? false;
  const [goal, setGoal] = useState("");
  const [spending, setSpending] = useState<ReturnType<typeof spendingDraft> | null>(null);
  const [toolPolicy, setToolPolicy] = useState<MissionToolPolicy | null>(null);
  const [successCriteria, setSuccessCriteria] = useState("");
  const [constraints, setConstraints] = useState("");
  const [approvalMode, setApprovalMode] = useState<"auto" | "ask_before_risky">(
    "ask_before_risky",
  );
  const [cycleChoice, setCycleChoice] = useState<string>("100");
  const [customCycles, setCustomCycles] = useState("100");
  const [cycleTimeout, setCycleTimeout] = useState("60");
  const [schedule, setSchedule] = useState<MissionSchedule | null>(null);
  const [startNow, setStartNow] = useState(true);
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState("22:00");
  const [quietEnd, setQuietEnd] = useState("07:00");
  const [quietTz, setQuietTz] = useState("UTC");
  const [emailNotifications, setEmailNotifications] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  useDialogFocus(panelRef, {
    initialFocus: () => (builderAgents.length > 0 ? goalRef.current : null),
  });

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const busy = submitting;
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const maxCycles =
    cycleChoice === "custom" ? Number(customCycles) : Number(cycleChoice);

  function applyEtsyTemplate() {
    const template = schedule ? ETSY_REVIEW_TEMPLATE : ETSY_TEMPLATE;
    setGoal(template.goal);
    setSuccessCriteria(template.successCriteria);
    setConstraints(template.constraints);
    setApprovalMode("ask_before_risky");
    // Focus lands at the end so the member can tweak immediately.
    requestAnimationFrame(() => {
      const field = goalRef.current;
      if (!field) return;
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    });
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (!agentId) {
      setError("Choose an agent first.");
      return;
    }
    const trimmedGoal = goal.trim();
    if (!trimmedGoal) {
      setError("Give the mission a goal.");
      return;
    }
    if (
      !Number.isInteger(maxCycles) ||
      maxCycles < 25 ||
      maxCycles > 1000
    ) {
      setError("Cycle budget must be a whole number between 25 and 1000.");
      return;
    }
    const timeout = Number(cycleTimeout);
    if (!Number.isInteger(timeout) || timeout < 15 || timeout > 120) {
      setError(
        "Max time per cycle must be a whole number between 15 and 120 minutes.",
      );
      return;
    }
    if (quietEnabled) {
      if (!quietStart || !quietEnd || quietStart === quietEnd) {
        setError("Quiet hours need a start and end that differ.");
        return;
      }
      if (!quietTz.trim()) {
        setError("Quiet hours need a timezone.");
        return;
      }
    }

    const spendingPolicy = spending ? parseSpendingDraft(spending) : null;
    if (spending && !spendingPolicy) {
      setError("Enter a valid USD limit, model reservation and tool amounts. Use each tool name once.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/missions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: requestTimeoutSignal(),
        body: JSON.stringify({
          agentId,
          goal: trimmedGoal,
          successCriteria: successCriteria.trim() || null,
          constraints: constraints.trim() || null,
          approvalMode,
          ...(toolPolicy ? { toolPolicy } : {}),
          ...(spendingPolicy ? { spendingPolicy } : {}),
          maxCycles,
          cycleTimeoutMinutes: timeout,
          minWakeMinutes: DEFAULT_MIN_WAKE_MINUTES,
          ...(schedule ? { schedule, startOnSchedule: !startNow } : {}),
          quietHours: quietEnabled
            ? { start: quietStart, end: quietEnd, tz: quietTz.trim() }
            : null,
          emailNotifications,
        }),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setError(
          serverError(
            body,
            res.status === 429
              ? "Too many mission launches. Wait a minute and try again."
              : "Couldn't start the mission.",
          ),
        );
        return;
      }
      const mission =
        body && typeof body === "object" && "mission" in body
          ? ((body as { mission: PublicMission }).mission ?? null)
          : null;
      if (!mission) {
        setError("Couldn't start the mission — the server returned no mission.");
        return;
      }
      if (!mounted.current) return;
      onCreated(mission);
    } catch {
      setError(TRANSPORT_ERROR);
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  }

  return (
    <ModalShell
      label="New mission"
      panelRef={panelRef}
      panelClassName="w-full max-w-lg max-h-[90vh] overflow-y-auto"
      onDismiss={busy ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        New mission
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        Missions run in the background, even when you close this tab.
      </p>

      {builderAgents.length === 0 ? (
        <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <p>{BUILDER_ONLY_HINT}</p>
          <Link
            href="/agents?add=1"
            className="mt-2 inline-block font-medium underline underline-offset-2"
          >
            Build an agent →
          </Link>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="mt-4 space-y-4">
          <div>
            <label
              htmlFor="mission-agent"
              className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
            >
              Agent
            </label>
            <select
              id="mission-agent"
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            >
              {builderAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-2 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
            <ScheduleFields
              value={schedule}
              onChange={setSchedule}
              quietHours={quietEnabled && quietStart && quietEnd && quietStart !== quietEnd
                ? { start: quietStart, end: quietEnd, tz: quietTz } : null}
            />
            {schedule && (
              <>
                <label className="flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-200">
                  <input type="checkbox" checked={startNow}
                    onChange={(e) => setStartNow(e.target.checked)} />
                  Start working now
                </label>
                <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                  {startNow ? "Work starts immediately." : "Work starts at the first check-in."}
                  {" "}Work sessions and check-ins share a budget of {maxCycles || 0} cycles.
                  Adjust it in Advanced settings.
                </p>
              </>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="mission-goal"
                className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
              >
                Goal <span className="text-red-500">*</span>
              </label>
              {hasEtsyTemplate && (
                <button
                  type="button"
                  onClick={applyEtsyTemplate}
                  className="rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  {schedule ? "Use Etsy review template" : "Use Etsy drafts template"}
                </button>
              )}
            </div>
            <textarea
              id="mission-goal"
              ref={goalRef}
              required
              rows={3}
              maxLength={4000}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={schedule
                ? "Review shop performance, compare it to the previous period and recommend one change."
                : "Create five draft listings for my shop, with titles and images."}
              className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </div>

          <div>
            <label
              htmlFor="mission-success"
              className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
            >
              Success criteria
            </label>
            <textarea
              id="mission-success"
              rows={2}
              maxLength={8000}
              value={successCriteria}
              onChange={(e) => setSuccessCriteria(e.target.value)}
              placeholder={schedule ? "What outcomes should the agent work toward?" : "What does done look like? (optional)"}
              className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </div>

          <div>
            <label
              htmlFor="mission-constraints"
              className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
            >
              Constraints
            </label>
            <textarea
              id="mission-constraints"
              rows={2}
              maxLength={8000}
              value={constraints}
              onChange={(e) => setConstraints(e.target.value)}
              placeholder="Rules the agent must never break (optional)"
              className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </div>

          <fieldset>
            <legend className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
              Tool permissions
            </legend>
            <label className="my-2 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={toolPolicy !== null}
                onChange={(event) => setToolPolicy(event.target.checked ? DEFAULT_MISSION_TOOL_POLICY : null)}
              />
              Set custom tool permissions
            </label>
            {toolPolicy && (
              <MissionToolPolicyEditor
                policy={toolPolicy}
                onChange={setToolPolicy}
                toolNames={selectedAgent?.requirements?.tools.map((tool) => tool.name) ?? []}
              />
            )}
          </fieldset>

          <fieldset>
            <legend className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">Spending limit</legend>
            <label className="my-2 flex items-center gap-2 text-sm">
              <input type="checkbox" checked={spending !== null}
                onChange={(event) => setSpending(event.target.checked ? spendingDraft() : null)} />
              Set a spending limit
            </label>
            {spending && (
              <MissionSpendingFields draft={spending} onChange={setSpending}
                toolNames={selectedAgent?.requirements?.tools.map((tool) => tool.name)} />
            )}
          </fieldset>

          {!toolPolicy && <fieldset>
            <legend className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
              Approval mode
            </legend>
            <div className="mt-1 space-y-1.5">
              <label className="flex items-start gap-2 text-sm text-zinc-700 dark:text-zinc-200">
                <input
                  type="radio"
                  name="mission-approval"
                  value="ask_before_risky"
                  checked={approvalMode === "ask_before_risky"}
                  onChange={() => setApprovalMode("ask_before_risky")}
                  className="mt-0.5"
                />
                <span>
                  Ask before risky actions
                  <span className="block text-xs text-zinc-400">
                    Pauses for tools marked as risky. Other tools can run without asking.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm text-zinc-700 dark:text-zinc-200">
                <input
                  type="radio"
                  name="mission-approval"
                  value="auto"
                  checked={approvalMode === "auto"}
                  onChange={() => setApprovalMode("auto")}
                  className="mt-0.5"
                />
                <span>
                  Auto
                  <span className="block text-xs text-zinc-400">
                    The agent proceeds on its own within the constraints.
                  </span>
                </span>
              </label>
            </div>
          </fieldset>}

          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
              <label className="flex items-center gap-2 text-sm font-medium text-zinc-700 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={quietEnabled}
                  onChange={(e) => {
                    // The browser's zone is only a starting point — the field
                    // stays editable and the server validates it. Filling it
                    // here (rather than in an effect) avoids a hydration-time
                    // setState.
                    if (e.target.checked) setQuietTz(browserTimeZone());
                    setQuietEnabled(e.target.checked);
                  }}
                />
                Quiet hours
              </label>
              <label className="flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={emailNotifications}
                  onChange={(e) => setEmailNotifications(e.target.checked)}
                />
                Email updates
              </label>
            </div>
            {quietEnabled && (
              <div className="grid grid-cols-2 gap-2 border-t border-zinc-100 p-3 dark:border-zinc-800">
                <div>
                  <label
                    htmlFor="mission-quiet-start"
                    className="block text-xs text-zinc-500"
                  >
                    Start
                  </label>
                  <input
                    id="mission-quiet-start"
                    type="time"
                    value={quietStart}
                    onChange={(e) => setQuietStart(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
                <div>
                  <label
                    htmlFor="mission-quiet-end"
                    className="block text-xs text-zinc-500"
                  >
                    End
                  </label>
                  <input
                    id="mission-quiet-end"
                    type="time"
                    value={quietEnd}
                    onChange={(e) => setQuietEnd(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
                <div className="col-span-2">
                  <label
                    htmlFor="mission-quiet-tz"
                    className="block text-xs text-zinc-500"
                  >
                    Timezone
                  </label>
                  <input
                    id="mission-quiet-tz"
                    type="text"
                    value={quietTz}
                    onChange={(e) => setQuietTz(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
              </div>
            )}
          </div>

          <details className="rounded-xl border border-zinc-200 dark:border-zinc-800">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2.5 text-sm font-medium text-zinc-700 dark:text-zinc-200">
              <span>Advanced settings</span>
              <span className="text-xs font-normal text-zinc-400">
                Cycle limits
              </span>
            </summary>
            <div className="border-t border-zinc-100 px-3 py-3 dark:border-zinc-800">
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                The defaults work for most missions. A cycle is one agent run;
                the budget caps total runs and the timeout stops a stuck run.
              </p>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="mission-cycles"
                    className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
                  >
                    Cycle budget
                  </label>
                  <select
                    id="mission-cycles"
                    value={cycleChoice}
                    onChange={(e) => setCycleChoice(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  >
                    {MAX_CYCLE_CHOICES.map((choice) => (
                      <option key={choice} value={choice}>
                        {choice} cycles
                      </option>
                    ))}
                    <option value="custom">Custom…</option>
                  </select>
                  {cycleChoice === "custom" && (
                    <input
                      type="number"
                      min={25}
                      max={1000}
                      step={1}
                      value={customCycles}
                      onChange={(e) => setCustomCycles(e.target.value)}
                      aria-label="Custom cycle budget"
                      className="mt-2 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                    />
                  )}
                </div>
                <div>
                  <label
                    htmlFor="mission-timeout"
                    className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
                  >
                    Max time per cycle (min)
                  </label>
                  <input
                    id="mission-timeout"
                    type="number"
                    min={15}
                    max={120}
                    step={1}
                    value={cycleTimeout}
                    onChange={(e) => setCycleTimeout(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                  />
                </div>
              </div>
            </div>
          </details>

          {error && (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400">
              {error}
            </p>
          )}

          <div className="flex gap-2 pt-1">
            <button
              type="submit"
              disabled={busy || !goal.trim()}
              className="flex-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {submitting ? "Starting…" : schedule && !startNow ? "Schedule mission" : "Start mission"}
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </ModalShell>
  );
}

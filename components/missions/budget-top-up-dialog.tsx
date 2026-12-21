"use client";

import { useEffect, useRef, useState } from "react";
import type { PublicMission } from "@/lib/missions/public";
import {
  MISSION_LIFETIME_BUDGET_CAP,
  MISSION_MAX_BUDGET_STEP,
} from "@/lib/missions/limits";
import { ModalShell } from "@/components/modal-shell";
import { useDialogFocus } from "@/components/use-dialog-focus";

const PRESETS = [25, 50, 100] as const;
const TRANSPORT_ERROR = "Couldn't reach the server — please try again.";
const REQUEST_TIMEOUT_MS = 15_000;

function requestTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    : undefined;
}

function serverError(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "error" in body) {
    const message = String((body as { error: unknown }).error);
    if (message) return message;
  }
  return fallback;
}

/**
 * Absolute budget top-up. The API takes the new total (replay-safe) and
 * resumes a budget-paused mission atomically; the dialog works in "cycles to
 * add" because that is what the user is deciding.
 */
export function BudgetTopUpDialog({
  open,
  mission,
  onClose,
  onUpdated,
}: {
  open: boolean;
  mission: PublicMission;
  onClose: () => void;
  onUpdated: (mission: PublicMission) => void;
}) {
  if (!open) return null;
  return (
    <BudgetTopUpDialogBody
      mission={mission}
      onClose={onClose}
      onUpdated={onUpdated}
    />
  );
}

function BudgetTopUpDialogBody({
  mission,
  onClose,
  onUpdated,
}: {
  mission: PublicMission;
  onClose: () => void;
  onUpdated: (mission: PublicMission) => void;
}) {
  const [amount, setAmount] = useState(() =>
    String(
      Math.max(1, Math.min(25, MISSION_LIFETIME_BUDGET_CAP - mission.maxCycles)),
    ),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (submitting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, submitting]);

  const added = Number(amount);
  const remainingLifetime = Math.max(
    0,
    MISSION_LIFETIME_BUDGET_CAP - mission.maxCycles,
  );
  const valid =
    remainingLifetime > 0 &&
    Number.isInteger(added) &&
    added >= 1 &&
    added <= MISSION_MAX_BUDGET_STEP &&
    mission.maxCycles + added <= MISSION_LIFETIME_BUDGET_CAP;

  if (remainingLifetime === 0) {
    return (
      <ModalShell
        label={`Top up budget for ${mission.title}`}
        panelRef={panelRef}
        panelClassName="w-full max-w-md"
        onDismiss={onClose}
      >
        <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
          Lifetime budget reached
        </h2>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          This mission has used its {MISSION_LIFETIME_BUDGET_CAP.toLocaleString()}-cycle
          lifetime cap. Start a new mission to keep working.
        </p>
        <button
          type="button"
          onClick={onClose}
          className="mt-4 rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
        >
          Close
        </button>
      </ModalShell>
    );
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (!Number.isInteger(added) || added < 1) {
      setError("Enter a whole number of cycles to add.");
      return;
    }
    if (added > MISSION_MAX_BUDGET_STEP) {
      setError(`You can add at most ${MISSION_MAX_BUDGET_STEP} cycles at a time.`);
      return;
    }
    const nextCap = mission.maxCycles + added;
    if (nextCap > MISSION_LIFETIME_BUDGET_CAP) {
      setError(`The lifetime cap is ${MISSION_LIFETIME_BUDGET_CAP.toLocaleString()} cycles.`);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/missions/${mission.id}/budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxCycles: nextCap }),
        signal: requestTimeoutSignal(),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setError(
          serverError(
            body,
            res.status === 429
              ? "Too many changes — wait a moment and try again."
              : "Couldn't top up the budget.",
          ),
        );
        return;
      }
      const updated =
        body && typeof body === "object" && "mission" in body
          ? ((body as { mission?: PublicMission }).mission ?? null)
          : null;
      if (!mounted.current) return;
      if (updated) onUpdated(updated);
      onClose();
    } catch {
      setError(TRANSPORT_ERROR);
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  }

  return (
    <ModalShell
      label={`Top up budget for ${mission.title}`}
      panelRef={panelRef}
      panelClassName="w-full max-w-md"
      onDismiss={submitting ? undefined : onClose}
    >
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        Top up the cycle budget
      </h2>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {mission.cyclesUsed} of {mission.maxCycles} cycles used. A budget-paused
        mission resumes automatically when the new cap has headroom.
      </p>

      <form onSubmit={submit} noValidate className="mt-4 space-y-4">
        <div className="flex gap-2">
          {PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => setAmount(String(preset))}
              disabled={preset > remainingLifetime}
              aria-pressed={amount === String(preset)}
              className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                amount === String(preset)
                  ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-300"
                  : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-900"
              }`}
            >
              +{preset}
            </button>
          ))}
        </div>

        <div>
          <label
            htmlFor="mission-budget-add"
            className="block text-xs font-medium text-zinc-600 dark:text-zinc-300"
          >
            Cycles to add
          </label>
          <input
            id="mission-budget-add"
            type="number"
            min={1}
            max={MISSION_MAX_BUDGET_STEP}
            step={1}
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            className="mt-1 w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          />
          <p className="mt-1 text-[11px] text-zinc-400">
            Up to {MISSION_MAX_BUDGET_STEP} per top-up; the lifetime cap is{" "}
            {MISSION_LIFETIME_BUDGET_CAP.toLocaleString()} cycles.
          </p>
        </div>

        {valid && (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            New budget: {mission.cyclesUsed} / {mission.maxCycles + added}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {error}
          </p>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="submit"
            disabled={submitting}
            className="flex-1 rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
          >
            {submitting ? "Topping up…" : "Top up"}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-700 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300"
          >
            Cancel
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

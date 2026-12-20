"use client";

import { useId, useState } from "react";
import type { PublicMission } from "@/lib/missions/public";
import {
  MAX_MISSION_SPENDING, missionSpendingSchema, type MissionSpendingPolicy,
} from "@/lib/missions/spending-policy";

type SpendingDraft = {
  limit: string;
  modelRequest: string;
  tools: { name: string; amount: string }[];
};

const money = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 6,
});

export function formatMissionSpending(micros: number) {
  return money.format(micros / 1_000_000);
}

function amountToMicros(value: string) {
  const match = /^(\d{1,10})(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!match) return NaN;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
}

export function spendingDraft(policy?: MissionSpendingPolicy | null): SpendingDraft {
  const dollars = (micros: number) => String(micros / 1_000_000);
  return policy ? {
    limit: dollars(policy.limit),
    modelRequest: dollars(policy.modelRequest),
    tools: policy.tools.map(({ name, amount }) => ({ name, amount: dollars(amount) })),
  } : { limit: "", modelRequest: "", tools: [] };
}

export function parseSpendingDraft(draft: SpendingDraft): MissionSpendingPolicy | null {
  const parsed = missionSpendingSchema.safeParse({
    limit: amountToMicros(draft.limit),
    modelRequest: amountToMicros(draft.modelRequest),
    tools: draft.tools.map(({ name, amount }) => ({ name, amount: amountToMicros(amount) })),
  });
  return parsed.data ?? null;
}

const inputClass = "mt-1 w-full rounded-lg border border-zinc-300 px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const buttonClass = "rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs font-medium disabled:opacity-50 dark:border-zinc-700";

export function MissionSpendingFields({
  draft, onChange, toolNames = [],
}: {
  draft: SpendingDraft;
  onChange: (draft: SpendingDraft) => void;
  toolNames?: readonly string[];
}) {
  const suggestions = useId();
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block text-xs font-medium">
          Spending limit (USD)
          <input className={inputClass} inputMode="decimal" placeholder="10.00" value={draft.limit}
            onChange={(event) => onChange({ ...draft, limit: event.target.value })} />
        </label>
        <label className="block text-xs font-medium">
          Reserve per model request (USD)
          <input className={inputClass} inputMode="decimal" placeholder="0.05" value={draft.modelRequest}
            onChange={(event) => onChange({ ...draft, modelRequest: event.target.value })} />
        </label>
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Enter conservative maximums per request or call. Enter 0 for a free operation. Unpriced tools stay unavailable.
      </p>
      <datalist id={suggestions}>
        {[...new Set([...toolNames, "save_artifact"])].sort().map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      {draft.tools.map((tool, index) => (
        <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(5rem,8rem)_auto] items-end gap-2">
          <label className="text-xs">
            Tool name
            <input className={inputClass} list={suggestions} value={tool.name} maxLength={160}
              onChange={(event) => onChange({ ...draft, tools: draft.tools.map((item, i) =>
                i === index ? { ...item, name: event.target.value } : item) })} />
          </label>
          <label className="text-xs">
            USD per call
            <input className={inputClass} inputMode="decimal" value={tool.amount}
              onChange={(event) => onChange({ ...draft, tools: draft.tools.map((item, i) =>
                i === index ? { ...item, amount: event.target.value } : item) })} />
          </label>
          <button type="button" aria-label={`Remove tool amount ${index + 1}`} className={buttonClass}
            onClick={() => onChange({ ...draft, tools: draft.tools.filter((_, i) => i !== index) })}>Remove</button>
        </div>
      ))}
      <button type="button" className={buttonClass} disabled={draft.tools.length >= 100}
        onClick={() => onChange({ ...draft, tools: [...draft.tools, { name: "", amount: "" }] })}>
        Add tool amount
      </button>
    </div>
  );
}

export function MissionSpendingPanel({
  mission, busy, onSave, toolNames,
}: {
  mission: PublicMission;
  busy?: boolean;
  onSave: (policy: MissionSpendingPolicy) => Promise<boolean>;
  toolNames: readonly string[];
}) {
  const [draft, setDraft] = useState<SpendingDraft | null>(null);
  const policy = mission.spendingPolicy;
  const request = mission.spendingRequest;
  const used = mission.spendingUsed ?? 0;
  // A refused tool is reconsidered in a fresh cycle, which needs a model
  // request before it can retry the operation.
  const nextLimit = used + (request?.amount ?? 0) +
    (request?.kind === "tool" ? policy?.modelRequest ?? 0 : 0);
  const disabled = busy || mission.status === "running";
  const validated = draft ? parseSpendingDraft(draft) : null;
  return (
    <section className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Spending limit</h2>
        {!draft && <button type="button" className={buttonClass} disabled={disabled}
          onClick={() => setDraft(spendingDraft(policy))}>
          {policy ? "Edit spending limit" : "Set spending limit"}
        </button>}
      </div>
      {policy && (
        <p className="text-sm">
          {formatMissionSpending(used)} reserved of {formatMissionSpending(policy.limit)}
        </p>
      )}
      {policy && request && (
        <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
          <p>
            {request.kind === "model" ? "The next model request" : `The next call to ${request.name}`} needs a reservation of {formatMissionSpending(request.amount)}.
          </p>
          {request.kind === "tool" && (
            <p className="text-xs">The suggested limit also covers one model request to reconsider the tool.</p>
          )}
          {nextLimit <= MAX_MISSION_SPENDING && (
            <button type="button" className={buttonClass} disabled={disabled}
              onClick={() => void onSave({ ...policy, limit: nextLimit })}>
              Approve {formatMissionSpending(nextLimit)} limit
            </button>
          )}
        </div>
      )}
      {draft && (
        <>
          <MissionSpendingFields draft={draft} onChange={setDraft} toolNames={toolNames} />
          <div className="flex justify-end gap-2">
            <button type="button" className={buttonClass} onClick={() => setDraft(null)}>Cancel</button>
            <button type="button" className={buttonClass} disabled={disabled || !validated}
              onClick={async () => {
                if (validated && await onSave(validated)) setDraft(null);
              }}>
              Save spending limit
            </button>
          </div>
        </>
      )}
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Reserved amounts use your estimates. Provider charges are billed separately.
      </p>
    </section>
  );
}

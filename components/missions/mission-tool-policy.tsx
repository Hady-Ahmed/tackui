"use client";

import { useId, useState } from "react";
import {
  MISSION_TOOL_DECISIONS,
  missionToolName,
  type MissionToolDecision,
  type MissionToolPolicy,
} from "@/lib/missions/tool-policy";

const LABELS: Record<MissionToolDecision, string> = {
  allow: "Allow automatically",
  approval: "Require approval",
  deny: "Deny",
};

const control =
  "rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";

export function MissionToolPolicyEditor({
  policy, onChange, toolNames,
}: {
  policy: MissionToolPolicy;
  onChange: (policy: MissionToolPolicy) => void;
  toolNames: readonly string[];
}) {
  const listId = useId();
  const [name, setName] = useState("");
  const parsed = missionToolName.safeParse(name);
  const canAdd = parsed.success && parsed.data !== "mission_report" &&
    !policy.rules.some((rule) => rule.tool === parsed.data) && policy.rules.length < 100;
  const suggestions = [...new Set(toolNames)].filter((tool) =>
    tool !== "mission_report" && !policy.rules.some((rule) => rule.tool === tool),
  ).sort();

  function addRule() {
    if (!canAdd) return;
    onChange({ ...policy, rules: [...policy.rules, { tool: parsed.data, decision: policy.default }] });
    setName("");
  }

  return (
    <div className="space-y-3">
      <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
        Unlisted tools
        <select
          className={control}
          value={policy.default}
          onChange={(event) => onChange({ ...policy, default: event.target.value as MissionToolDecision })}
        >
          {MISSION_TOOL_DECISIONS.map((decision) => (
            <option key={decision} value={decision}>{LABELS[decision]}</option>
          ))}
        </select>
      </label>
      {policy.rules.length > 0 && (
        <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
          {policy.rules.map((rule) => (
            <li key={rule.tool} className="flex flex-wrap items-center gap-2 py-2">
              <span className="min-w-0 flex-1 wrap-anywhere font-mono text-xs">{rule.tool}</span>
              <select
                aria-label={`Permission for ${rule.tool}`}
                className={control}
                value={rule.decision}
                onChange={(event) => {
                  const decision = event.target.value as MissionToolDecision;
                  onChange({ ...policy, rules: policy.rules.map((row) =>
                    row.tool === rule.tool ? { ...row, decision } : row,
                  ) });
                }}
              >
                {MISSION_TOOL_DECISIONS.map((decision) => (
                  <option key={decision} value={decision}>{LABELS[decision]}</option>
                ))}
              </select>
              <button
                type="button"
                aria-label={`Remove rule for ${rule.tool}`}
                className="px-1.5 py-1 text-xs text-zinc-600 hover:underline dark:text-zinc-400"
                onClick={() => onChange({ ...policy, rules: policy.rules.filter((row) => row.tool !== rule.tool) })}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <label className="min-w-36 flex-1">
          <span className="sr-only">Tool name</span>
          <input
            className={`${control} w-full font-mono`}
            placeholder="Exact tool name"
            list={listId}
            value={name}
            maxLength={160}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              addRule();
            }}
          />
          <datalist id={listId}>
            {suggestions.map((tool) => <option key={tool} value={tool} />)}
          </datalist>
        </label>
        <button
          type="button"
          onClick={addRule}
          disabled={!canAdd}
          className={`${control} font-medium disabled:opacity-50`}
        >
          Add rule
        </button>
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Rules apply to exact tool names, including MCP tools. Deny unlisted tools to run with an allowlist.
      </p>
    </div>
  );
}

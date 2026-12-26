"use client";

import { CREDENTIALS_PAGE_LABEL } from "@/lib/credentials/label";
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  filterTools, groupModelsByProvider, groupToolsByToolkit, modelKeyState, toolKeyState,
  type BuilderToolOption, type CredentialsState, type PlatformModel,
} from "@/components/builder/builder-config";
import { BuilderToolRow, ToolkitRow } from "@/components/builder/tool-picker";
import { missionToolKey, type MissionModel, type MissionTool, type MissionToolPermission } from "@/lib/missions/setup";

const CONTROL = "rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950";

interface ConnectorTools {
  id: string;
  name: string;
  error?: string;
  tools: { name: string; description?: string }[];
}

async function load<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function useCatalog<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void load<T>(path, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setData(result);
      setError(false);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [path, revision]);
  return { data, error, retry: () => setRevision((value) => value + 1) };
}

const NO_CREDENTIALS: CredentialsState = { hasKey: {}, catalog: {} };

export interface MissionSetupDraft {
  model: MissionModel | null;
  tools: MissionTool[];
}
export const EMPTY_MISSION_SETUP: MissionSetupDraft = { model: null, tools: [] };
const OPTIONS = { allow: "Allow automatically", ask: "Ask first" } as const;

export function MissionSetupFields({
  value, onChange, children,
}: {
  value: MissionSetupDraft;
  onChange: (setup: MissionSetupDraft) => void;
  children?: ReactNode;
}) {
  const models = useCatalog<{ models: PlatformModel[] }>("/api/models");
  const catalog = useCatalog<{ tools: BuilderToolOption[] }>("/api/tools");
  const connectors = useCatalog<{ connectors: ConnectorTools[] }>("/api/missions/connectors");
  const credentialData = useCatalog<{
    credentials: { provider: string; hasKey: boolean }[];
    catalog: CredentialsState["catalog"] | null;
  }>("/api/credentials").data;
  const credentials = credentialData ? {
    hasKey: Object.fromEntries(credentialData.credentials.map(({ provider, hasKey }) => [provider, hasKey])),
    catalog: credentialData.catalog ?? {},
  } : NO_CREDENTIALS;
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const id = useId();
  const selectedCount = value.tools.length;
  const bulkPermissionLabel = selectedCount === 1
    ? "Change permissions for 1 selected tool"
    : `Change permissions for all ${selectedCount} selected tools`;
  const modelValue = value.model ? JSON.stringify([value.model.provider, value.model.id]) : "";
  const model = models.data?.models.find((option) => option.provider === value.model?.provider && option.id === value.model.id);
  const modelKey = model && credentialData ? modelKeyState(model, credentials) : null;
  const picked = new Map(value.tools.map((tool) => [missionToolKey(tool), tool]));
  const toolkitGroups = groupToolsByToolkit(filterTools(catalog.data?.tools ?? [], query)).map((group) => ({
    ...group,
    kind: "toolkit" as const,
    all: (catalog.data?.tools ?? []).filter((tool) => tool.toolkit === group.toolkit),
  }));
  const connectorGroups = (connectors.data?.connectors ?? []).map((connector) => {
    const all = connector.tools.map((tool) => ({
      ...tool, label: tool.name, toolkit: connector.id, requiresKey: null, credentials: [], platformFallback: false,
    }));
    return {
      kind: "connector" as const, toolkit: connector.id, label: connector.name,
      all, tools: connector.name.includes(query.trim().toLowerCase()) ? all : filterTools(all, query),
      error: connector.error,
    };
  });
  const configuredKeys = new Set([
    ...(catalog.data?.tools ?? []).map((tool) => missionToolKey({ kind: "toolkit", source: tool.toolkit, name: tool.name })),
    ...connectorGroups.flatMap((group) => group.all.map((tool) =>
      missionToolKey({ kind: "connector", source: group.toolkit, name: tool.name }))),
  ]);
  const missing = value.tools.filter((tool) =>
    (tool.kind === "toolkit" ? catalog.data : connectors.data) && !configuredKeys.has(missionToolKey(tool)));
  const changePermission = (permission: MissionToolPermission, scope: (tool: MissionTool) => boolean) => {
    onChange({ ...value, tools: value.tools.map((tool) => scope(tool) ? { ...tool, permission } : tool) });
  };

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label className="block text-sm font-medium" htmlFor={id}>Model</label>
        <select id={id} value={modelValue} className={`${CONTROL} w-full`}
          onChange={(event) => {
            const selected = models.data?.models.find((item) =>
              JSON.stringify([item.provider, item.id]) === event.target.value);
            onChange({ ...value, model: selected ? { provider: selected.provider, id: selected.id } : null });
          }}>
          <option value="">Choose a model</option>
          {value.model && !model && <option value={modelValue}>{value.model.id}</option>}
          {groupModelsByProvider(models.data?.models ?? []).map((group) => (
            <optgroup key={group.provider} label={group.provider}>
              {group.models.map((item) => {
                const key = JSON.stringify([item.provider, item.id]);
                return <option key={key} value={key}>{item.id}</option>;
              })}
            </optgroup>
          ))}
        </select>
        {models.error && <CatalogError message="Could not load models." retry={models.retry} />}
        {models.data?.models.length === 0 && <p className="text-xs text-zinc-500">A platform admin can enable models in the catalog.</p>}
        {modelKey?.status === "missing" && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            This model needs your {modelKey.providerLabel} key.{" "}
            <a className="underline" href="/app/credentials" target="_blank" rel="noreferrer">Open {CREDENTIALS_PAGE_LABEL}</a>
          </p>
        )}
        <p className="text-xs text-zinc-500 dark:text-zinc-400">Your model provider bills usage through your configured account.</p>
      </div>

      {children}

      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm font-medium">Tools <span className="font-normal text-zinc-500">(optional)</span></legend>
        {selectedCount > 0 && (
          <div className="space-y-1.5 rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 dark:border-zinc-800 dark:bg-zinc-950">
            <label className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
              {bulkPermissionLabel}
              <Permission label={bulkPermissionLabel} placeholder="Choose permission"
                describedBy={`${id}-bulk-permissions`}
                onChange={(permission) => changePermission(permission, () => true)} />
            </label>
            <p id={`${id}-bulk-permissions`} className="text-xs text-zinc-600 dark:text-zinc-400">
              Includes selected tools hidden by search.
            </p>
          </div>
        )}
        <input type="search" aria-label="Search tools" placeholder="Search tools…" className={`${CONTROL} w-full`}
          value={query} onChange={(event) => setQuery(event.target.value)} />
        <p className="text-xs text-zinc-500 dark:text-zinc-400">New selections start with Ask first.</p>
        {catalog.error && <CatalogError message="Could not load toolkits." retry={catalog.retry} />}
        {connectors.error && <CatalogError message="Could not load MCP servers." retry={connectors.retry} />}
        {[...toolkitGroups, ...connectorGroups].map((group) => {
          const groupKey = JSON.stringify([group.kind, group.toolkit]);
          const inGroup = (tool: MissionTool) => tool.kind === group.kind && tool.source === group.toolkit;
          const asTool = (tool: BuilderToolOption): MissionTool => ({
            kind: group.kind, source: group.toolkit, name: tool.name, permission: "ask",
          });
          const current = group.all.map(asTool);
          const checked = current.filter((tool) => picked.has(missionToolKey(tool))).length;
          if ("error" in group && group.error) {
            return <CatalogError key={groupKey} message={`${group.label}. ${group.error}`} retry={connectors.retry} />;
          }
          if (!group.tools.length) return null;
          return (
            <ToolkitRow key={groupKey} group={group} checked={checked} total={current.length}
              expanded={expanded[groupKey] ?? false} externalConnectionLink keyState={group.kind === "toolkit" ? toolKeyState(group.all[0], credentials) : null}
              onConnect={() => window.open("/app/credentials", "_blank", "noopener,noreferrer")}
              onExpand={() => setExpanded({ ...expanded, [groupKey]: !expanded[groupKey] })}
              onToggle={() => {
                const keys = new Set(current.map(missionToolKey));
                const next = checked === current.length
                  ? value.tools.filter((tool) => !keys.has(missionToolKey(tool)))
                  : [...value.tools, ...current.filter((tool) => !picked.has(missionToolKey(tool)))];
                onChange({ ...value, tools: next });
              }}
              actions={checked > 0 && <Permission label={`Selected ${group.label} tools`}
                onChange={(permission) => changePermission(permission, inGroup)} />}
              renderTool={(tool) => {
                const selection = asTool(tool);
                const key = missionToolKey(selection);
                const saved = picked.get(key);
                return (
                  <div key={key} className="space-y-1">
                    <BuilderToolRow tool={tool} checked={!!saved} onToggle={() => onChange({
                      ...value, tools: saved ? value.tools.filter((item) => missionToolKey(item) !== key) : [...value.tools, selection],
                    })} />
                    {saved && <div className="pl-6"><Permission label={`Permission for ${tool.label}`} value={saved.permission}
                      onChange={(permission) => changePermission(permission, (item) => missionToolKey(item) === key)} /></div>}
                  </div>
                );
              }}
            />
          );
        })}
        {missing.map((tool) => (
          <div className="flex flex-wrap items-center gap-2 text-sm" key={missionToolKey(tool)}>
            <span className="break-all">{tool.source} / {tool.name} · Unavailable · {OPTIONS[tool.permission]}</span>
            <button className="underline" type="button" onClick={() => onChange({
              ...value, tools: value.tools.filter((item) => missionToolKey(item) !== missionToolKey(tool)),
            })}>Remove</button>
          </div>
        ))}
      </fieldset>
    </div>
  );
}

function Permission({ label, value, placeholder = label, describedBy, onChange }: {
  label: string;
  value?: MissionToolPermission;
  placeholder?: string;
  describedBy?: string;
  onChange: (permission: MissionToolPermission) => void;
}) {
  return (
    <select aria-label={label} aria-describedby={describedBy} className={`${CONTROL} max-w-full`} value={value ?? ""}
      onChange={(event) => {
        const permission = event.target.value;
        if (permission === "allow" || permission === "ask") onChange(permission);
      }}>
      {value === undefined && <option value="">{placeholder}</option>}
      <option value="allow">{OPTIONS.allow}</option>
      <option value="ask">{OPTIONS.ask}</option>
    </select>
  );
}

function CatalogError({ message, retry }: { message: string; retry: () => void }) {
  return <p className="text-xs text-amber-700 dark:text-amber-300">{message}{" "}
    <button type="button" className="underline" onClick={retry}>Retry</button>
  </p>;
}

export function MissionSetupSummary({ mission }: { mission: {
  model: MissionModel;
  tools: MissionTool[];
} }) {
  return (
    <div className="space-y-2 text-sm">
      <p>{mission.model.provider} / {mission.model.id}</p>
      {mission.tools.length ? (
        <ul className="space-y-1">
          {mission.tools.map((tool) => (
            <li className="flex flex-wrap items-baseline justify-between gap-x-2 break-all" key={missionToolKey(tool)}>
              <span>{tool.source} / {tool.name}</span><span>{OPTIONS[tool.permission]}</span>
            </li>
          ))}
        </ul>
      ) : <p>No external tools selected.</p>}
    </div>
  );
}

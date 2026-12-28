"use client";

import { CREDENTIALS_PAGE_LABEL } from "@/lib/credentials/label";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  filterTools, groupModelsByProvider, groupToolsByToolkit, modelKeyState, toolKeyState,
  type BuilderToolOption, type CredentialsState, type PlatformModel,
} from "@/components/builder/builder-config";
import { BuilderToolRow, ToolkitRow } from "@/components/builder/tool-picker";
import { AppLogo } from "@/components/app-logo";
import { appAuthorizePath, matchesApp, type AppConnectionStatus, type ComposioAction, type ComposioApp } from "@/lib/integrations/composio/contract";
import { isMissionAppTool, missionToolKey, type MissionAppTool, type MissionModel, type MissionTool, type MissionToolPermission } from "@/lib/missions/setup";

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

function useCatalog<T>(path: string | null, refreshOnFocus = false) {
  const [result, setResult] = useState<{ path: string; data: T | null } | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!path || !refreshOnFocus) return;
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [path, refreshOnFocus]);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void load<T>(path, controller.signal).then((data) => {
      if (!controller.signal.aborted) setResult({ path, data });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ path, data: null });
    });
    return () => controller.abort();
  }, [path, revision]);
  const current = result?.path === path ? result : null;
  return { data: current?.data ?? null, error: current?.data === null, retry: () => setRevision((value) => value + 1) };
}

const NO_CREDENTIALS: CredentialsState = { hasKey: {}, catalog: {} };

export interface MissionSetupDraft {
  model: MissionModel | null;
  tools: MissionTool[];
}
export const EMPTY_MISSION_SETUP: MissionSetupDraft = { model: null, tools: [] };
const OPTIONS = { allow: "Allow automatically", ask: "Ask first" } as const;
type MissionAppOption = ComposioApp & { status?: AppConnectionStatus };

function withPermission(tool: MissionTool, permission: MissionToolPermission): MissionTool {
  if (tool.kind !== "app_bundle") return { ...tool, permission };
  const overrides = Object.fromEntries(Object.entries(tool.overrides).filter(([, value]) => value === "off"));
  return { ...tool, permission, overrides };
}

function appActionLabel(tool: Pick<MissionTool, "kind" | "source" | "name">) {
  const prefix = `${tool.source.toUpperCase()}_`;
  const name = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
  const words = name.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function MissionAppActions({ tools, onChange }: { tools: MissionTool[]; onChange: (tools: MissionTool[]) => void }) {
  const groups = new Map<string, MissionAppTool[]>();
  for (const tool of tools.filter(isMissionAppTool)) {
    groups.set(tool.source, [...(groups.get(tool.source) ?? []), tool]);
  }
  const [open, setOpen] = useState(groups.size > 0);
  const [source, setSource] = useState("");
  const [appQuery, setAppQuery] = useState("");
  const [actionQuery, setActionQuery] = useState("");
  const [limit, setLimit] = useState(6);
  const [adding, setAdding] = useState<string | null>(null);
  const [addError, setAddError] = useState("");
  const currentDraft = useRef({ tools, onChange });
  const addRequest = useRef<AbortController>(null);

  useEffect(() => {
    currentDraft.current = { tools, onChange };
  }, [tools, onChange]);
  useEffect(() => () => addRequest.current?.abort(), []);

  const catalog = useCatalog<{ enabled: boolean; apps: MissionAppOption[] }>(open ? "/api/apps?view=builder" : null, true);
  const appsBySlug = new Map((catalog.data?.apps ?? []).map((app) => [app.slug, app]));
  const apps = (catalog.data?.apps ?? []).filter((app) => !groups.has(app.slug) && matchesApp(app, appQuery))
    .sort((a, b) => Number(b.status === "connected") - Number(a.status === "connected"));
  const current = appsBySlug.get(source);
  const currentName = current?.name ?? source;
  const currentGroup = groups.get(source) ?? [];
  const bundle = currentGroup.find((tool) => tool.kind === "app_bundle");
  const actionsPath = (slug: string) => `/api/missions/apps/${encodeURIComponent(slug)}/actions`;
  const path = bundle ? `${actionsPath(source)}?version=${encodeURIComponent(bundle.version)}` : actionsPath(source);
  const actions = useCatalog<{ actions: ComposioAction[] }>(open && source ? path : null);

  const chosen = new Map(currentGroup.filter((tool) => tool.kind === "app").map((tool) => [tool.name, tool]));
  const available = actions.data?.actions ?? [];
  const availableNames = new Set(available.map((action) => action.slug));
  const matches = available.filter((action) =>
    `${action.name} ${action.description} ${action.slug}`.toLowerCase().includes(actionQuery.trim().toLowerCase()));
  const selectedCount = available.filter((action) => bundle ? bundle.overrides[action.slug] !== "off" : chosen.has(action.slug)).length;
  const allSelected = available.length > 0 && selectedCount === available.length;

  function browse(slug: string) {
    setSource(slug);
    setActionQuery("");
    setLimit(6);
    setAddError("");
  }

  function replaceBundle(slug: string, availableActions: ComposioAction[]) {
    const version = availableActions[0]?.version;
    if (!version || availableActions.some((action) => action.version !== version)) {
      setAddError(version ? "This app’s action catalog uses several versions. Select individual actions." : "This app has no available actions.");
      return;
    }
    const { tools: latest, onChange: update } = currentDraft.current;
    const names = new Set(availableActions.map((action) => action.slug));
    const overrides = Object.fromEntries(latest.flatMap((tool) =>
      tool.kind === "app" && tool.source === slug && tool.permission === "ask" && names.has(tool.name)
        ? [[tool.name, tool.permission] as const] : []));
    update([
      ...latest.filter((tool) => !isMissionAppTool(tool) || tool.source !== slug),
      { kind: "app_bundle", source: slug, name: "all_actions", version, permission: "allow", overrides },
    ]);
  }

  async function addApp(slug: string) {
    if (addRequest.current) return;
    const controller = new AbortController();
    addRequest.current = controller;
    setAdding(slug);
    setAddError("");
    try {
      const result = await load<{ actions: ComposioAction[] }>(actionsPath(slug), controller.signal);
      if (!controller.signal.aborted) replaceBundle(slug, result.actions);
    } catch {
      if (!controller.signal.aborted) setAddError("Could not add this app. Try again.");
    } finally {
      addRequest.current = null;
      if (!controller.signal.aborted) setAdding(null);
    }
  }

  function removeApp(slug: string) {
    onChange(tools.filter((tool) => !isMissionAppTool(tool) || tool.source !== slug));
  }

  function changeAppPermissions(permission: MissionToolPermission, slug?: string) {
    onChange(tools.map((tool) =>
      isMissionAppTool(tool) && (!slug || tool.source === slug) ? withPermission(tool, permission) : tool));
  }

  function setActionPermission(action: ComposioAction, permission: MissionToolPermission | "off") {
    if (bundle) {
      const overrides = { ...bundle.overrides };
      if (permission === bundle.permission) delete overrides[action.slug];
      else overrides[action.slug] = permission;
      if (permission === "off" && selectedCount === 1) removeApp(source);
      else onChange(tools.map((tool) => tool === bundle ? { ...bundle, overrides } : tool));
      return;
    }
    const existing = chosen.get(action.slug);
    if (existing) {
      onChange(permission === "off" ? tools.filter((tool) => tool !== existing) :
        tools.map((tool) => tool === existing ? { ...existing, permission } : tool));
    } else if (permission !== "off") {
      onChange([...tools, { kind: "app", source, name: action.slug, version: action.version, permission }]);
    }
  }

  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group rounded-lg border border-zinc-200 dark:border-zinc-800">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2.5 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-900 [&::-webkit-details-marker]:hidden">
        <span className="font-medium">Apps</span>
        <span className="ml-auto text-xs text-zinc-600 dark:text-zinc-400">{groups.size} {groups.size === 1 ? "app" : "apps"} added</span>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-4 group-open:rotate-180">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </summary>
      <div className="space-y-3 px-3 pb-3">
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-zinc-600 dark:text-zinc-400">
          <p>Adding an app selects all its actions with Allow automatically.</p>
          <a href="/app/apps" target="_blank" rel="noreferrer" className="font-medium underline underline-offset-2">Manage connections</a>
        </div>
        {addError && <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">{addError}</p>}
        {!source && (
          <>
            {groups.size > 0 && (
              <section aria-label="Added apps" className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">Added apps</h3>
                  <Permission label="Change permissions for all app actions" placeholder="All app permissions" onChange={changeAppPermissions} />
                </div>
                <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {[...groups].map(([slug, group]) => {
                    const app = appsBySlug.get(slug);
                    const name = app?.name ?? slug;
                    const wholeApp = group.find((tool) => tool.kind === "app_bundle");
                    const excluded = wholeApp ? Object.values(wholeApp.overrides).filter((permission) => permission === "off").length : 0;
                    const summary = wholeApp ? (excluded ? `${excluded} excluded` : "All actions") :
                      `${group.length} selected`;
                    return (
                      <li key={slug} className="space-y-2 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <AppLogo name={name} logoUrl={app?.logoUrl} compact />
                          <div className="min-w-0 flex-1">
                            <p className="wrap-break-word text-sm font-medium">{name}</p>
                            <p className="text-xs text-zinc-600 dark:text-zinc-400">{summary}</p>
                          </div>
                          {app?.status === "connected" && <span className="text-xs text-emerald-700 dark:text-emerald-400">Connected</span>}
                          {(app?.status === "available" || app?.status === "reconnect") && (
                            <a href={`${appAuthorizePath(slug)}?${new URLSearchParams({ return_to: `/app/apps?app=${encodeURIComponent(slug)}` })}`}
                              aria-label={`${app.status === "reconnect" ? "Reconnect" : "Connect"} ${name}`}
                              target="_blank" rel="noreferrer" className={CONTROL}>
                              {app.status === "reconnect" ? "Reconnect" : "Connect"}
                            </a>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button type="button" className={CONTROL} onClick={() => browse(slug)} aria-label={`Review ${name} actions`}>Actions</button>
                          <Permission label={`Change permissions for ${name} actions`} placeholder="App permissions"
                            onChange={(permission) => changeAppPermissions(permission, slug)} />
                          <button type="button" className="min-h-9 px-1 text-xs underline" aria-label={`Remove ${name} from Mission`}
                            onClick={() => removeApp(slug)}>Remove</button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {catalog.error && <CatalogError message="Could not load apps." retry={catalog.retry} />}
            {open && !catalog.data && !catalog.error && <p role="status" className="text-xs text-zinc-600 dark:text-zinc-400">Loading apps…</p>}
            {catalog.data?.enabled === false && <p className="text-xs text-zinc-600 dark:text-zinc-400">Ask your TackUI administrator to enable Apps.</p>}
            {catalog.data?.enabled && (
              <>
                <input type="search" aria-label="Search Mission apps" placeholder="Search apps to add…" value={appQuery}
                  onChange={(event) => { setAppQuery(event.target.value); setLimit(6); }} className={`${CONTROL} w-full`} />
                <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {apps.slice(0, limit).map((app) => (
                    <li key={app.slug} className="flex items-center gap-2 py-1">
                      <button type="button" onClick={() => browse(app.slug)} aria-label={`Browse ${app.name} actions`}
                        className="flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1 text-left hover:bg-zinc-100 dark:hover:bg-zinc-900">
                        <AppLogo name={app.name} logoUrl={app.logoUrl} compact />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{app.name}</span>
                          <span className="block truncate text-xs text-zinc-600 dark:text-zinc-400">
                            {app.status === "connected" ? "Connected" : app.description}
                          </span>
                        </span>
                      </button>
                      <button type="button" disabled={adding !== null} aria-label={`Add ${app.name}`}
                        className={`${CONTROL} shrink-0 disabled:opacity-50`} onClick={() => void addApp(app.slug)}>
                        {adding === app.slug ? "Adding…" : "Add"}
                      </button>
                    </li>
                  ))}
                </ul>
                {apps.length === 0 && <p className="text-xs text-zinc-600 dark:text-zinc-400">No matching apps to add.</p>}
                {apps.length > limit && <button type="button" className={CONTROL} onClick={() => setLimit((value) => value + 6)}>Show more apps</button>}
              </>
            )}
          </>
        )}
        {source && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
                <AppLogo key={current?.logoUrl} name={currentName} logoUrl={current?.logoUrl} compact />
                <span>{currentName} actions</span>
              </div>
              <button type="button" className={CONTROL} onClick={() => browse("")}>Browse apps</button>
            </div>
            {actions.error && <CatalogError message="Could not load app actions." retry={actions.retry} />}
            {!actions.error && !actions.data && <p role="status" className="text-xs text-zinc-600 dark:text-zinc-400">Loading actions…</p>}
            {actions.data && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  {available.length > 0 && !allSelected && (
                    <button type="button" className={CONTROL} onClick={() => {
                      if (bundle) {
                        const overrides = Object.fromEntries(Object.entries(bundle.overrides).filter(([, value]) => value !== "off"));
                        onChange(tools.map((tool) => tool === bundle ? { ...bundle, overrides } : tool));
                      } else replaceBundle(source, available);
                    }}>Select all {available.length} actions</button>
                  )}
                  {currentGroup.length > 0 && (
                    <>
                      <button type="button" className={CONTROL} onClick={() => removeApp(source)}>Clear selected actions</button>
                      <Permission label={`Change permissions for ${currentName} actions`} placeholder="App permissions"
                        onChange={(permission) => changeAppPermissions(permission, source)} />
                    </>
                  )}
                </div>
                <input type="search" aria-label="Search app actions" placeholder="Search actions…" value={actionQuery}
                  onChange={(event) => { setActionQuery(event.target.value); setLimit(6); }} className={`${CONTROL} w-full`} />
                <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {matches.slice(0, limit).map((action) => {
                    const permission = bundle ? bundle.overrides[action.slug] ?? bundle.permission : chosen.get(action.slug)?.permission ?? "off";
                    return (
                      <li key={action.slug} className="space-y-1 pb-1">
                        <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-zinc-100 has-checked:bg-blue-50 dark:hover:bg-zinc-900 dark:has-checked:bg-blue-950/40">
                          <span className="min-w-0 flex-1">
                            <span className="block wrap-break-word text-sm font-medium">{action.name}</span>
                            {action.description && <span className="block truncate text-xs text-zinc-600 dark:text-zinc-400">{action.description}</span>}
                          </span>
                          <input type="checkbox" checked={permission !== "off"} aria-label={action.name} className="size-4 shrink-0 accent-blue-600"
                            onChange={(event) => setActionPermission(action, event.target.checked ? bundle?.permission ?? "allow" : "off")} />
                        </label>
                        {permission !== "off" && <div className="px-2">
                          <Permission label={`Permission for ${action.name}`} value={permission}
                            onChange={(next) => setActionPermission(action, next)} />
                        </div>}
                      </li>
                    );
                  })}
                </ul>
                {matches.length === 0 && <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  {actionQuery.trim() ? "No matching actions." : "This version has no available actions."}
                </p>}
                {matches.length > limit && <button type="button" className={CONTROL} onClick={() => setLimit((value) => value + 6)}>Show more actions</button>}
                {[...chosen.values()].filter((tool) => !availableNames.has(tool.name)).map((tool) => (
                  <div key={tool.name} className="flex flex-wrap items-center gap-2 text-sm">
                    <span>{appActionLabel(tool)} · Unavailable</span>
                    <button type="button" className="underline" onClick={() => onChange(tools.filter((item) => item !== tool))}>Remove</button>
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </details>
  );
}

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
  const bulkPermissionLabel = value.tools.some(isMissionAppTool) ? "Change permissions for all tools and app actions" : selectedCount === 1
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
    !isMissionAppTool(tool) && (tool.kind === "toolkit" ? catalog.data : connectors.data) && !configuredKeys.has(missionToolKey(tool)));
  const changePermission = (permission: MissionToolPermission, scope: (tool: MissionTool) => boolean) => {
    onChange({ ...value, tools: value.tools.map((tool) => scope(tool) ? withPermission(tool, permission) : tool) });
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

      <MissionAppActions tools={value.tools} onChange={(tools) => onChange({ ...value, tools })} />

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
        <p className="text-xs text-zinc-500 dark:text-zinc-400">New toolkit and MCP selections start with Ask first.</p>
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
              <span>{tool.source} / {tool.kind === "app_bundle" ? "All actions" : tool.kind === "app" ? appActionLabel(tool) : tool.name}</span>
              <span>{OPTIONS[tool.permission]}{tool.kind === "app_bundle" && Object.keys(tool.overrides).length > 0 ? " by default" : ""}</span>
            </li>
          ))}
        </ul>
      ) : <p>No external tools selected.</p>}
    </div>
  );
}

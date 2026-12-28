"use client";

import { useEffect, useState } from "react";
import { ToolActionPermission } from "@/components/tool-action-permission";
import { BulkToolPermissionSelect } from "@/components/tool-permission-select";
import { selectionPermission, type ToolOverrides, type ToolPermission, type ToolSelectionPermission } from "@/lib/tools/permissions";
import type { ComposioAction } from "@/lib/integrations/composio/contract";

type CatalogItem = { id: string; name: string; description?: string | null };

export function BuilderCapabilityPermissions({ kind, source, name, permission, overrides, onChange, onBulkChange }: {
  kind: "app" | "mcp";
  source: string;
  name: string;
  permission: ToolPermission;
  overrides?: ToolOverrides;
  onChange: (item: string, permission: ToolSelectionPermission) => void;
  onBulkChange?: (permission: ToolPermission) => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(6);
  const isApp = kind === "app";
  const path = isApp ? `/api/apps/${encodeURIComponent(source)}/actions` : `/api/connectors/${encodeURIComponent(source)}/tools`;
  const noun = isApp ? "actions" : "tools";

  useEffect(() => {
    if (!open || items) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(path, { signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : undefined);
        setItems(isApp
          ? (data.actions as ComposioAction[]).map(({ slug, name, description }) => ({ id: slug, name, description }))
          : (data.tools as { name: string; description?: string | null }[]).map((tool) => ({ ...tool, id: tool.name })));
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error && error.message ? error.message : `Could not load ${noun}.`);
      }
    }
    void load();
    return () => controller.abort();
  }, [open, path, isApp, retry, items, noun]);

  const known = new Set(items?.map(({ id }) => id));
  const rows = [...(items ?? []), ...Object.keys(overrides ?? {}).filter((id) => !known.has(id))
    .map((id) => ({ id, name: id, description: "Unavailable" }))];
  const permissions = rows.map(({ id }) => selectionPermission(overrides, id, permission));
  const matches = rows.filter((item) => `${item.name} ${item.description ?? ""} ${item.id}`.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} className="w-full px-2 pb-1">
      <summary aria-label={`Review ${name} ${noun}`} className="w-fit cursor-pointer py-1 text-xs underline underline-offset-2">
        {isApp ? "Actions" : "Tools"}{Object.keys(overrides ?? {}).length > 0 && ` · ${Object.keys(overrides ?? {}).length} customized`}
      </summary>
      {open && <div className="space-y-2 py-2">
        {onBulkChange && (
          <BulkToolPermissionSelect label={`Change permissions for all included ${name} ${noun}`}
            itemLabel={`All included ${noun}`} permissions={items ? permissions : [permission, ...permissions]}
            fallback={permission} onChange={onBulkChange} />
        )}
        {error && <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">
          {error}{" "}<button type="button" className="underline" onClick={() => { setError(""); setRetry((value) => value + 1); }}>Retry</button>
        </p>}
        {!error && !items && <p role="status" className="text-xs text-zinc-600 dark:text-zinc-400">Loading {noun}…</p>}
        {(items || rows.length > 0) && <>
          <input type="search" aria-label={`Search ${name} ${noun}`} placeholder={`Search ${noun}…`} value={query}
            onChange={(event) => { setQuery(event.target.value); setLimit(6); }}
            className="w-full rounded-md border border-zinc-300 px-2 py-1.5 text-sm dark:border-zinc-700" />
          <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {matches.slice(0, limit).map((item) => <ToolActionPermission key={item.id}
              name={item.name} description={item.description}
              permission={selectionPermission(overrides, item.id, permission)} defaultPermission={permission}
              onChange={(value) => onChange(item.id, value)} />)}
          </ul>
          {matches.length === 0 && <p className="text-xs text-zinc-600 dark:text-zinc-400">No matching {noun}.</p>}
          {matches.length > limit && <button type="button" className="text-xs underline" onClick={() => setLimit((value) => value + 6)}>
            Show more {noun}
          </button>}
        </>}
      </div>}
    </details>
  );
}

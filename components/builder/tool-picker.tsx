import { useId } from "react";
import { BulkToolPermissionSelect, ToolPermissionSelect } from "@/components/tool-permission-select";
import type { ToolPermission } from "@/lib/tools/permissions";
import { ExpandableText } from "@/components/expandable-text";
import type { BuilderToolOption, ToolkitGroup, ToolKeyState, toolKeyState } from "./builder-config";

/**
 * One palette row — a whole toolkit: checkbox + toolkit label + "N tools"
 * count + key badge + expand chevron. All tools in a real toolkit share
 * one credential contract (single-key toolkits have one field; multi-
 * credential ones like X have several), so the key badge derives once per
 * toolkit — from any member — and the Connect flow lives at the toolkit
 * level. The degenerate "Other tools" group can mix contracts, so its
 * header carries no badge — each row inside derives and owns its own.
 *
 * The checkbox is the easy toggle: check = all tools selected, uncheck =
 * none, partial = indeterminate (edit-mode snapshots carry partial
 * selections; the native checkbox needs a ref to set `indeterminate`).
 * The chevron (and the toolkit name) is the drill-in: expand shows the
 * toolkit's individual tools as simple checked rows (BuilderToolRow —
 * badge-free in real toolkits, no cap state; the tool-level toggle is
 * just a normal toggle). Expanding never changes the selection (#628) —
 * exploring a toolkit must not add its tools to the agent.
 */
export function ToolkitRow({
  group,
  checked,
  expanded,
  keyState,
  onToggle,
  onExpand,
  onConnect,
  renderTool,
  bulk,
  total = group.tools.length,
  externalConnectionLink = false,
}: {
  group: ToolkitGroup;
  /** Number of the group's tools currently selected — drives the
   *  checkbox's three states (all / partial / none). */
  checked: number;
  expanded: boolean;
  /** Null for the degenerate "Other tools" group — mixed credential
   *  contracts, so the header carries no badge (each row does). */
  keyState: ToolKeyState | null;
  onToggle: () => void;
  onExpand: () => void;
  onConnect: () => void;
  bulk?: { permissions: ToolPermission[]; onChange: (permission: ToolPermission) => void };
  total?: number;
  externalConnectionLink?: boolean;
  renderTool: (tool: BuilderToolOption) => React.ReactNode;
}) {
  const all = checked === total;
  const partial = checked > 0 && !all;
  const degenerate = group.toolkit === "";
  const inputRef = (el: HTMLInputElement | null) => {
    if (el) el.indeterminate = partial;
  };
  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-700">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-sm">
        <input
          ref={inputRef}
          type="checkbox"
          checked={all}
          onChange={onToggle}
          // The degenerate group's label already says "tools" — appending
          // another would read "Select all Other tools tools".
          aria-label={
            degenerate
              ? `Select all ${group.label}`
              : `Select all ${group.label} tools`
          }
          className="h-4 w-4 shrink-0 rounded border-zinc-300 text-blue-600 dark:border-zinc-600"
        />
        <button
          type="button"
          onClick={onExpand}
          aria-expanded={expanded}
          // min-w keeps the name readable when the key badge is long: the
          // badge (shrink-0) wraps below rather than squeezing the name to
          // zero at phone widths (#619 — #483's truncate alone let this
          // happen).
          className="flex min-w-[7rem] flex-1 cursor-pointer items-center gap-2 text-left"
        >
          <span className="min-w-0 truncate font-medium text-zinc-900 dark:text-zinc-50">
            {group.label}
          </span>
          <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
            {total} tools
          </span>
        </button>
        <button
          type="button"
          onClick={onExpand}
          aria-expanded={expanded}
          aria-label={expanded ? `Collapse ${group.label}` : `Expand ${group.label}`}
          className="shrink-0 cursor-pointer rounded p-1 text-zinc-400 hover:bg-zinc-50 hover:text-zinc-600 dark:hover:bg-zinc-900 dark:hover:text-zinc-300"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            className={`transition-transform ${expanded ? "rotate-180" : ""}`}
            aria-hidden
          >
            <path
              d="M6 9l6 6 6-6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        {/* The degenerate group has no header badge — null keyState
            renders nothing; each row inside owns its own. Kept LAST and
            allowed to wrap: at phone widths it takes its own line
            (right-aligned) instead of crowding out the toolkit name. */}
        {keyState && <KeyBadge state={keyState} onConnect={onConnect} externalConnectionLink={externalConnectionLink} />}
      </div>
      {expanded && (
        <div className="space-y-2 border-t border-zinc-200 px-3 py-2 dark:border-zinc-700">
          {bulk && bulk.permissions.length > 0 && (
            <BulkToolPermissionSelect label={`Change permissions for all included ${group.label} tools`}
              itemLabel="All included tools" permissions={bulk.permissions} onChange={bulk.onChange} />
          )}
          {group.tools.map(renderTool)}
        </div>
      )}
    </div>
  );
}

/**
 * One expanded tool row inside a toolkit — checkbox + label on the
 * first line, the description clamped at two lines (ExpandableText —
 * "Show more / Show less" renders only when the text actually overflows)
 * indented beneath. Single-line by design: no cap state (the tools cap
 * is gone — many tools are a cost tradeoff, noted on the Tools header,
 * not a limit) and no key badge in real toolkits (the toolkit-level
 * badge carries the shared credential contract). Exception: the
 * degenerate "Other tools" group mixes credential contracts, so the
 * caller passes each row's own key state there and its Connect flow
 * opens the same KeyForm.
 */
export function BuilderToolRow({
  tool,
  checked,
  onToggle,
  permission,
  onPermission,
  keyState,
  onConnect,
}: {
  tool: BuilderToolOption;
  checked: boolean;
  onToggle: () => void;
  permission?: ToolPermission;
  onPermission?: (permission: ToolPermission) => void;
  /** Set only inside the degenerate "Other tools" group — real toolkits
   *  keep the shared toolkit-level badge and badge-free rows. */
  keyState?: ToolKeyState | null;
  onConnect?: () => void;
}) {
  const checkboxId = useId();
  return (
    <div
      className={`flex flex-wrap items-start gap-x-2 gap-y-1 rounded-lg border px-3 py-2 text-sm transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-900 ${
        checked
          ? "border-blue-200 dark:border-blue-900"
          : "border-zinc-200 dark:border-zinc-700"
      }`}
    >
      <div className="flex min-w-[9rem] flex-1 items-start gap-2">
        <input
          id={checkboxId}
          type="checkbox"
          checked={checked}
          aria-label={tool.label}
          onChange={onToggle}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-zinc-300 text-blue-600 dark:border-zinc-600"
        />
        <div className="min-w-[7rem] flex-1">
          <label htmlFor={checkboxId} className="block cursor-pointer truncate font-medium text-zinc-900 dark:text-zinc-50">
            {tool.label}
          </label>
          {tool.description ? (
            <ExpandableText
              text={tool.description}
              lines={2}
              className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400"
            />
          ) : null}
        </div>
      </div>
      {keyState ? (
        <KeyBadge state={keyState} onConnect={onConnect ?? (() => {})} />
      ) : null}
      {checked && onPermission && (
        <ToolPermissionSelect label={`Permission for ${tool.label}`} value={permission} onChange={onPermission} />
      )}
    </div>
  );
}

/**
 * The tool palette's key badge — per tool: no key (free), the runner's own
 * credentials connected, or missing credentials (the run gate 402s).
 */
function KeyBadge({
  state,
  onConnect,
  externalConnectionLink,
}: {
  state: ReturnType<typeof toolKeyState>;
  externalConnectionLink?: boolean;
  onConnect: () => void;
}) {
  if (state.status === "none") return null;
  if (state.status === "connection") {
    return (
      <span className="ml-auto flex shrink-0 items-center gap-1">
        <span className="rounded-full bg-sky-100 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:bg-sky-950 dark:text-sky-300">
          Requires {state.providerLabel} connection
        </span>
        <a
          href="/app/connections"
          target={externalConnectionLink ? "_blank" : undefined}
          rel={externalConnectionLink ? "noreferrer" : undefined}
          className="text-[10px] underline underline-offset-2 hover:text-sky-800 dark:hover:text-sky-300"
        >
          Connect
        </a>
      </span>
    );
  }
  if (state.status === "connected") {
    return (
      <span className="ml-auto shrink-0 rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700 dark:bg-green-950 dark:text-green-300">
        {state.providerLabel} key ✓
      </span>
    );
  }
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1">
      <span className="rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-950 dark:text-red-300">
        Needs your {state.providerLabel} key
      </span>
      {state.provider ? (
        <button
          type="button"
          onClick={onConnect}
          className="cursor-pointer text-[10px] underline underline-offset-2 hover:text-red-800 dark:hover:text-red-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500"
        >
          Connect
        </button>
      ) : null}
    </span>
  );
}

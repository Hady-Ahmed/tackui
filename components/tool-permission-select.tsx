import { TOOL_PERMISSION_LABELS, type ToolPermission, type ToolSelectionPermission } from "@/lib/tools/permissions";

export function BulkToolPermissionSelect({ label, itemLabel, permissions, fallback, describedBy, onChange }: {
  label: string;
  itemLabel: string;
  permissions: readonly ToolSelectionPermission[];
  fallback?: ToolPermission;
  describedBy?: string;
  onChange: (permission: ToolPermission) => void;
}) {
  const included = permissions.filter((permission) => permission !== "off");
  const first = included[0] ?? fallback;
  const current = included.every((permission) => permission === first) ? first : undefined;
  return (
    <label className="flex w-fit flex-wrap items-center gap-x-3 gap-y-1 text-sm font-medium">
      {itemLabel}
      <ToolPermissionSelect label={label} value={current} placeholder="Mixed permissions"
        describedBy={describedBy} onChange={onChange} />
    </label>
  );
}

export function ToolPermissionSelect({ label, value, placeholder = label, describedBy, onChange }: {
  label: string;
  value?: ToolPermission;
  placeholder?: string;
  describedBy?: string;
  onChange: (permission: ToolPermission) => void;
}) {
  return (
    <select
      aria-label={label}
      aria-describedby={describedBy}
      className="max-w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
      value={value ?? ""}
      onChange={(event) => {
        const permission = event.target.value;
        if (permission === "allow" || permission === "ask") onChange(permission);
      }}
    >
      {value === undefined && <option value="">{placeholder}</option>}
      <option value="allow">{TOOL_PERMISSION_LABELS.allow}</option>
      <option value="ask">{TOOL_PERMISSION_LABELS.ask}</option>
    </select>
  );
}

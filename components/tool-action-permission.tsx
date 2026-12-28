import { ToolPermissionSelect } from "@/components/tool-permission-select";
import type { ToolPermission, ToolSelectionPermission } from "@/lib/tools/permissions";

export function ToolActionPermission({ name, description, permission, defaultPermission = "allow", onChange }: {
  name: string;
  description?: string | null;
  permission: ToolSelectionPermission;
  defaultPermission?: ToolPermission;
  onChange: (permission: ToolSelectionPermission) => void;
}) {
  return (
    <li className="space-y-1 pb-1">
      <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-zinc-100 has-checked:bg-blue-50 dark:hover:bg-zinc-900 dark:has-checked:bg-blue-950/40">
        <span className="min-w-0 flex-1">
          <span className="block wrap-break-word text-sm font-medium">{name}</span>
          {description && <span className="block truncate text-xs text-zinc-600 dark:text-zinc-400">{description}</span>}
        </span>
        <input type="checkbox" checked={permission !== "off"} aria-label={name} className="size-4 shrink-0 accent-blue-600"
          onChange={(event) => onChange(event.target.checked ? defaultPermission : "off")} />
      </label>
      {permission !== "off" && <div className="px-2">
        <ToolPermissionSelect label={`Permission for ${name}`} value={permission} onChange={onChange} />
      </div>}
    </li>
  );
}

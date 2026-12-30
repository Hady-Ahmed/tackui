import type { ReactNode } from "react";

export function BuilderDisclosure({ title, selected, error, unavailable, onOpenChange, children }: {
  title: string;
  selected: number;
  error?: string;
  unavailable?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <details open={error ? true : undefined} onToggle={(event) => {
      if (event.target === event.currentTarget) onOpenChange?.(event.currentTarget.open);
    }} className="group rounded-lg border border-zinc-200 dark:border-zinc-800">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:text-zinc-200 dark:hover:bg-zinc-900 [&::-webkit-details-marker]:hidden">
        <span className="font-medium">{title}</span>
        <span className="ml-auto text-xs text-zinc-600 dark:text-zinc-400">
          {unavailable ? "Unavailable" : `${selected} selected`}
        </span>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-4 group-open:rotate-180">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </summary>
      <fieldset className="min-w-0 space-y-2 px-3 pb-3 pt-1">
        <legend className="sr-only">{title}</legend>
        {error && <p className="text-xs text-red-700 dark:text-red-400">{error}</p>}
        {children}
      </fieldset>
    </details>
  );
}

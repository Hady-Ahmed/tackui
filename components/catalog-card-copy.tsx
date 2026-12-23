import type { ReactNode } from "react";
import { ExpandableText } from "@/components/expandable-text";

/** The editable content that appears on both the catalog card and its preview. */
export function CatalogCardCopy({
  name, nameId, icon, byline, tagline, description, badge,
}: {
  name: string;
  nameId?: string;
  icon?: string;
  byline?: string;
  tagline: string;
  description: string;
  badge?: ReactNode;
}) {
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {icon ? (
            <span className="shrink-0 text-2xl leading-none" aria-hidden="true">{icon}</span>
          ) : (
            <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-full bg-blue-100 text-sm font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
              {name.charAt(0).toUpperCase()}
            </span>
          )}
          <div className="min-w-0 wrap-break-word">
            <h3 id={nameId} className="font-medium text-zinc-900 dark:text-zinc-50">{name}</h3>
            {byline && <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">{byline}</p>}
          </div>
        </div>
        {badge}
      </div>
      {tagline && (
        <ExpandableText text={tagline} lines={2} className="mt-3 wrap-break-word text-sm font-medium text-zinc-700 dark:text-zinc-300" />
      )}
      {description && (
        <ExpandableText text={description} lines={4} className="mt-2 whitespace-pre-line wrap-break-word text-sm text-zinc-500 dark:text-zinc-400" />
      )}
    </>
  );
}

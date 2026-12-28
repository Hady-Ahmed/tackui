"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";

type Action = { label: string; ariaLabel?: string } & (
  | { href: string }
  | { onSelect: () => void; danger?: boolean }
);

export function SidebarActionMenu({ label, actions, children, className, align = "end", disabled }: {
  label: string;
  actions: Action[];
  children: ReactNode;
  className: string;
  align?: "start" | "end";
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const anchor = trigger.current;
    const panel = menu.current;
    if (!open || !anchor || !panel) return;
    const rect = anchor.getBoundingClientRect();
    const gap = 4;
    const margin = 8;
    const left = align === "start" ? rect.left : rect.right - panel.offsetWidth;
    const top = rect.bottom + gap + panel.offsetHeight <= window.innerHeight - margin
      ? rect.bottom + gap
      : rect.top - gap - panel.offsetHeight;
    panel.style.left = `${Math.max(margin, Math.min(left, window.innerWidth - panel.offsetWidth - margin))}px`;
    panel.style.top = `${Math.max(margin, top)}px`;
    panel.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
  }, [align, open]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && (menu.current?.contains(target) || trigger.current?.contains(target))) return;
      if (event.type !== "pointerdown" && menu.current?.contains(document.activeElement)) {
        trigger.current?.focus({ preventScroll: true });
      }
      setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    window.addEventListener("resize", dismissOutside);
    document.addEventListener("scroll", dismissOutside, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      window.removeEventListener("resize", dismissOutside);
      document.removeEventListener("scroll", dismissOutside, true);
    };
  }, [open]);

  const close = () => {
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  };

  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      close();
      return;
    }
    const items = Array.from(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index + items.length - 1) % items.length,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      items[next]?.focus();
    }
  };

  const itemClass = "block w-full rounded-md px-3 py-2 text-left text-sm outline-none hover:bg-zinc-100 focus:bg-zinc-100 dark:hover:bg-zinc-800 dark:focus:bg-zinc-800";

  return (
    <>
      <button
        type="button" ref={trigger} aria-label={label} title={label} className={className} disabled={disabled}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {children}
      </button>
      {open && createPortal(
        <div
          ref={menu} id={id} role="menu" aria-label={label} onKeyDown={onMenuKey}
          className="fixed z-[60] min-w-36 max-w-[calc(100vw-1rem)] rounded-lg border border-zinc-200 bg-white p-1 text-zinc-800 shadow-lg dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
        >
          {actions.map((action) => "href" in action ? (
            <Link key={action.label} href={action.href} role="menuitem" tabIndex={-1} className={itemClass} onClick={close}>
              {action.label}
            </Link>
          ) : (
            <button
              key={action.label} type="button" role="menuitem" tabIndex={-1} aria-label={action.ariaLabel}
              className={`${itemClass} ${action.danger ? "text-red-700 dark:text-red-300" : ""}`}
              onClick={() => { close(); action.onSelect(); }}
            >
              {action.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}

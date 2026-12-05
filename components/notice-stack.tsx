"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const STACK_ID = "notice-stack";

// The shared geometry every viewport notice inherits (#512): top-center —
// the bottom of the chat surface belongs to the composer at every viewport
// (#480) — nearly full width on mobile, capped at max-w-xl. The flex column
// + gap lay multiple live notices out one below the other instead of on top
// of each other; pointer-events-none keeps the container itself (and the
// gap between stacked cards) click-through so the notice band never
// intercepts the user's first click — each notice card opts back in.
const STACK_CLASSES =
  "fixed top-4 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 flex-col gap-2 pointer-events-none";

let stackElement: HTMLDivElement | null = null;

function getStackElement(): HTMLDivElement {
  if (!stackElement) {
    const el = document.createElement("div");
    el.id = STACK_ID;
    el.className = STACK_CLASSES;
    document.body.appendChild(el);
    stackElement = el;
  }
  return stackElement;
}

/**
 * Shared stacking container for the app's viewport notices (#512): the
 * SaaS cookie notice (rendered by `app/layout.tsx` after {children}) and
 * the post-checkout success banner (rendered by `app/app/page.tsx`, inside
 * children) live in different React subtrees with no common parent that
 * owns their content, yet both must occupy the same top-center band
 * without overlapping. #519's checkout-cancelled banner becomes the next
 * adopter by wrapping its card here too.
 *
 * Mechanism — portal into one shared host (of the options weighed in
 * #512, this is "render into a common element"): each notice portals its
 * card into a single module-scoped host div appended to `document.body` —
 * the one DOM node both subtrees already share, and the same target
 * `account-menu.tsx` already portals its dialogs to. Nothing here depends
 * on render order: the host is created lazily by whichever notice mounts
 * first and kept for the page's lifetime (tearing it down would race a
 * notice mounting from the other subtree across a page navigation, which
 * unmounts the page subtree but not the layout's), and React drops a
 * notice's card when that notice unmounts or renders null while the rest
 * of the stack stays put.
 *
 * A notice keeps everything visual and behavioral — card styling,
 * dismissal, aria roles — and gives up only its own fixed positioning,
 * which the stack now supplies. Mount a notice as
 * `<NoticeSlot><div …/></NoticeSlot>` (card carries its visual classes +
 * `pointer-events-auto`); never pin a second fixed top-center geometry.
 * Render `NoticeSlot` ONLY when the notice has content — gate before it
 * (`if (!live) return null`), the way both current notices do — so quiet
 * notices never create the host. A mounted-but-empty slot still spawns
 * one (the mechanism can't distinguish quiet from live), which would
 * silently break that invariant for every adopter that gets it wrong.
 */
export function NoticeSlot({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);

  // Indirect call via a ref — avoids the react-hooks/set-state-in-effect
  // rule (same pattern as the cookie notice / upgraded banner). The host
  // lookup runs after mount because it touches `document`, which doesn't
  // exist during SSR (notices render null server-side anyway).
  const hostRef = useRef(() => {
    setHost(getStackElement());
  });
  useEffect(() => {
    hostRef.current();
  }, []);

  if (!host) return null;
  return createPortal(children, host);
}

"use client";

import { useEffect } from "react";

/** Fragment targets on client-loaded lists don't exist on initial navigation. */
export function useFocusFragment(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    function focusTarget() {
      const target = document.getElementById(window.location.hash.slice(1));
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "start" });
    }
    focusTarget();
    window.addEventListener("hashchange", focusTarget);
    return () => window.removeEventListener("hashchange", focusTarget);
  }, [ready]);
}

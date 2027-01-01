"use client";

import { useEffect, useRef, type ComponentPropsWithoutRef } from "react";

const visibleThreshold = 0.15;

export function LandingPreview(props: ComponentPropsWithoutRef<"figure">) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const figure = ref.current;
    if (!figure || typeof IntersectionObserver === "undefined") return;

    const anchor = figure.querySelector("[data-preview-motion-anchor]") ?? figure;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || entry.intersectionRatio < visibleThreshold) return;
      figure.dataset.previewMotion = "played";
      observer.disconnect();
    }, { threshold: visibleThreshold });

    observer.observe(anchor);
    return () => observer.disconnect();
  }, []);

  return <figure {...props} ref={ref} />;
}

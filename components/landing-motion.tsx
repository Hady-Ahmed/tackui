"use client";

import { useEffect, useRef, type ComponentPropsWithoutRef } from "react";

const visibleThreshold = 0.15;

export function LandingMotion(props: ComponentPropsWithoutRef<"main">) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const main = ref.current;
    if (!main || typeof IntersectionObserver === "undefined"
      || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    const targets = new Map<Element, HTMLElement>();
    for (const target of main.querySelectorAll<HTMLElement>("[data-landing-motion]")) {
      targets.set(target.querySelector("[data-conversation-prompt]") ?? target, target);
    }

    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting, intersectionRatio } of entries) {
        const subject = targets.get(target);
        if (!subject || !isIntersecting || intersectionRatio < visibleThreshold) continue;
        subject.dataset.landingVisible = "";
        observer.unobserve(target);
        targets.delete(target);
      }
    }, { threshold: visibleThreshold });

    // The chart can enter the viewport later than the answer on a phone.
    const showResult = ({ target }: AnimationEvent) => {
      if (target instanceof HTMLElement && target.hasAttribute("data-conversation-answer")) {
        target.closest<HTMLElement>("[data-landing-motion='conversation']")?.setAttribute("data-answer-shown", "");
      }
    };

    main.addEventListener("animationend", showResult);
    for (const target of targets.keys()) observer.observe(target);
    return () => {
      main.removeEventListener("animationend", showResult);
      observer.disconnect();
    };
  }, []);

  return <main {...props} ref={ref} />;
}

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
      if (target.hasAttribute("data-landing-visible")) continue;

      if (target.hasAttribute("data-landing-entrance")) {
        // A restored scroll position or a deep link may already show this content.
        if (target.getBoundingClientRect().top < document.documentElement.clientHeight) continue;
        target.dataset.landingPending = "";
      }
      targets.set(target.querySelector("[data-conversation-prompt]") ?? target, target);
    }

    const observer = new IntersectionObserver((entries) => {
      let pathDelay = 0;
      for (const { target, isIntersecting, intersectionRatio } of entries) {
        const subject = targets.get(target);
        if (!subject || !isIntersecting || intersectionRatio < visibleThreshold) continue;
        if (subject.dataset.landingMotion === "path") {
          subject.style.setProperty("--path-delay", `${pathDelay}ms`);
          pathDelay += 90;
        }
        subject.removeAttribute("data-landing-pending");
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

    const showFocusedEntrance = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement)) return;
      const entrance = target.closest<HTMLElement>("[data-landing-entrance]");
      if (!entrance) return;

      entrance.removeAttribute("data-landing-pending");
      entrance.removeAttribute("data-landing-visible");
      observer.unobserve(entrance);
      targets.delete(entrance);
    };

    main.addEventListener("animationend", showResult);
    main.addEventListener("focusin", showFocusedEntrance);
    for (const target of targets.keys()) observer.observe(target);
    return () => {
      main.removeEventListener("animationend", showResult);
      main.removeEventListener("focusin", showFocusedEntrance);
      observer.disconnect();
      for (const target of targets.values()) target.removeAttribute("data-landing-pending");
    };
  }, []);

  return <main {...props} ref={ref} />;
}

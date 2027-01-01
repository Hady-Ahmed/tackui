"use client";

import { useRef } from "react";
import { ImagePreview } from "@/components/image-preview";
import { DemoIcon } from "./demo-icon";
import mug from "./moss-glaze-mug.webp";

export type DemoDecision = "pending" | "approved" | "denied";

const activity = [
  { time: "9:00 AM", dateTime: "2027-01-06T09:00:00", title: "$684 in sales yesterday", text: "Nice work! You received 18 orders. Moss glaze mugs were your top seller, so I checked how many were left." },
  { time: "9:02 AM", dateTime: "2027-01-06T09:02:00", title: "Low stock · 6 mugs left", text: "You’ve averaged three mug sales a day this week. At that pace, you’ll run out in about two days.", ownerReply: "Request a batch of 18 from the studio. Let me review it before you send." },
  { time: "9:15 AM", dateTime: "2027-01-06T09:15:00", title: "Restock request ready", text: "I drafted a request for 18 mugs and asked for the earliest delivery date in the message.", review: true },
  { time: "9:24 AM", dateTime: "2027-01-06T09:24:00", title: "Product idea · Mug and coaster gift set", text: "Nine of the last 30 mug orders were marked as gifts. My market research also turned up shoppers looking for ready-to-gift coffee sets. Try a small run with a cork coaster and gift box to see what sells." },
];
const decisionCopy = {
  approved: { title: "Sample restock request sent", text: "The studio was asked for 18 mugs and an estimated delivery date. The Mission will follow up at its next check-in." },
  denied: { title: "Restock request skipped", text: "The Mission will check stock again tomorrow." },
};

const secondary = "min-h-11 rounded-lg border border-zinc-300 px-4 text-sm font-medium hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:border-zinc-700 dark:hover:bg-zinc-800";

export function DemoMission({ decision, onDecision }: { decision: DemoDecision; onDecision: (decision: DemoDecision) => void }) {
  const focusAfterDecision = useRef(false);

  function changeDecision(next: DemoDecision) {
    focusAfterDecision.current = true;
    onDecision(next);
  }

  function focusResult(node: HTMLElement | null) {
    if (!node || !focusAfterDecision.current) return;
    focusAfterDecision.current = false;
    node.focus({ preventScroll: true });
  }

  return (
    <section aria-labelledby="demo-mission-title" className="mx-auto w-full max-w-[64rem] px-4 py-9 sm:px-8 sm:py-12">
      <h1 id="demo-mission-title" className="text-3xl font-semibold tracking-tight sm:text-4xl">Manage my store</h1>
      <p className="mt-3 max-w-[65ch] text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">A Mission is an agent that checks in on a schedule, tracks progress toward your goal, and asks for your approval when needed.</p>
      <div className="mt-5 rounded-xl border border-blue-100 bg-blue-50 px-4 py-3 text-blue-950 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-100">
        <p className="text-xs font-semibold">Sample Mission · Daily at 9:00 AM since Jan 4</p>
        <blockquote className="mt-1 max-w-[72ch] text-sm leading-relaxed">“Keep an eye on sales and stock. Tell me what’s doing well, flag anything that needs replenishing, and look for products customers might buy. Ask me before contacting the studio.”</blockquote>
      </div>

      <div className="mt-6 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
        <div>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <h2 className="text-lg font-semibold tracking-tight">Mission timeline</h2>
            <time dateTime="2027-01-06" className="text-xs font-semibold text-zinc-600 dark:text-zinc-400">Wed, Jan 6</time>
          </div>
          <ol aria-label="Mission timeline" className="mt-3 divide-y divide-zinc-200 border-y border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {activity.map(({ time, dateTime, title, text, ownerReply, review }) => (
              <li key={dateTime} className="grid grid-cols-[3.85rem_minmax(0,1fr)] gap-2.5 py-3">
                <time dateTime={dateTime} className="mt-0.5 text-xs font-semibold tabular-nums text-zinc-600 dark:text-zinc-400">{time}</time>
                <div className="text-sm leading-relaxed">
                  <h3 className="font-semibold">{title}</h3>
                  <p className="mt-0.5 text-zinc-700 dark:text-zinc-300">{text}</p>
                  {ownerReply && <p className="mt-2 w-fit rounded-lg bg-blue-50 px-2.5 py-1.5 text-xs text-blue-950 dark:bg-blue-950 dark:text-blue-100"><strong>You</strong> · “{ownerReply}”</p>}
                  {review && <a href="#demo-restock-request" className="inline-flex min-h-9 items-center gap-1 rounded-sm text-sm font-medium text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-blue-300">Review request <DemoIcon name="arrow" /></a>}
                </div>
              </li>
            ))}
            <li className="grid grid-cols-[3.85rem_minmax(0,1fr)] gap-2.5 py-3">
              <time dateTime="2027-01-07T09:00:00" className="mt-0.5 text-xs font-semibold tabular-nums text-zinc-600 dark:text-zinc-400">Tomorrow</time>
              <div>
                <h3 className="text-sm font-semibold">Next scheduled check-in</h3>
                <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">Refresh sales and inventory, then follow up on today’s restock decision.</p>
              </div>
            </li>
          </ol>
        </div>

        <div id="demo-restock-request" className="min-w-0 scroll-mt-32 overflow-hidden rounded-2xl border border-zinc-200 bg-white md:scroll-mt-20 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center gap-2 px-4 pt-4 pb-3 text-sm font-semibold sm:px-5">
            <DemoIcon name="shop" className="size-4 text-emerald-700 dark:text-emerald-400" /> Restock request for review
          </div>
          <div className="flex items-center gap-3 px-4 pb-4 sm:px-5">
            <ImagePreview url={mug.src} name="Moss glaze mug product photo" />
            <div>
              <h2 className="text-lg font-semibold tracking-tight">Moss glaze mug</h2>
              <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">6 in stock · Request 18</p>
            </div>
          </div>
          <blockquote className="mx-4 mb-4 rounded-lg bg-zinc-100 px-3 py-3 text-sm leading-relaxed text-zinc-700 sm:mx-5 dark:bg-zinc-800 dark:text-zinc-300">
            Hi, could you make a batch of 18 moss glaze mugs for the shop and let us know the earliest date you can deliver them?
          </blockquote>

          <div className="border-t border-zinc-200 p-4 sm:px-5 dark:border-zinc-800">
            {decision === "pending" ? (
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h3 className="text-sm font-semibold">Waiting for approval</h3>
                  <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">Approve to send this sample request to the pottery studio.</p>
                </div>
                <div className="flex gap-2">
                  <button type="button" className={secondary} onClick={() => changeDecision("denied")}>Deny</button>
                  <button ref={focusResult} type="button" className="min-h-11 rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600" onClick={() => changeDecision("approved")}>Approve</button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div role="status" tabIndex={-1} ref={focusResult}>
                  <h3 className="text-sm font-semibold">{decisionCopy[decision].title}</h3>
                  <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{decisionCopy[decision].text}</p>
                </div>
                <button type="button" className={secondary} onClick={() => changeDecision("pending")}>Review again</button>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

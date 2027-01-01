"use client";

import { useState } from "react";
import { ImagePreview } from "@/components/image-preview";
import { sampleEmail, sampleResearch, type SampleToolStep } from "@/lib/demo/sample-shop";
import { DemoIcon } from "./demo-icon";
import mug from "./moss-glaze-mug.webp";

export function DemoToolChain({ steps, completed }: { steps: readonly SampleToolStep[]; completed: number }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900">
      <h2 className="mb-2 text-xs font-semibold text-zinc-600 dark:text-zinc-400">Sample tool activity</h2>
      <ol className="space-y-1">
        {steps.map(({ label, detail }, index) => (
          <li key={label} className="text-sm">
            {index < completed ? (
              <details>
                <summary className="cursor-pointer rounded-md py-1 font-medium focus-visible:outline-2 focus-visible:outline-blue-600">
                  {label}<span className="sr-only"> completed</span>
                  <DemoIcon name="check" className="ms-2 inline size-4 text-emerald-700 dark:text-emerald-400" />
                </summary>
                <p className="ms-4 pb-2 text-zinc-600 dark:text-zinc-400">{detail}</p>
              </details>
            ) : (
              <p className="py-1 text-zinc-600 dark:text-zinc-400">{label} · {index === completed ? "Running…" : "Queued"}</p>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function DemoChatPreview({ kind, sent, onSend }: { kind: "email" | "image"; sent: boolean; onSend: () => void }) {
  const [reviewing, setReviewing] = useState(false);

  if (kind === "image") {
    return (
      <figure className="max-w-sm overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <ImagePreview url={mug.src} name="Moss glaze mug · Generated sample image" wide square />
        <figcaption className="px-4 py-2.5 text-sm text-zinc-600 dark:text-zinc-400">Generated sample image · Listing photo</figcaption>
      </figure>
    );
  }

  return (
    <>
      <details className="rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <summary className="cursor-pointer rounded-xl px-4 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-blue-600">View 2 sample web sources</summary>
        <ul className="space-y-3 border-t border-zinc-200 px-4 py-3 text-sm leading-relaxed dark:border-zinc-800">
          {sampleResearch.sources.map(({ title, excerpt }) => (
            <li key={title}>
              <p className="font-semibold">{title}</p>
              <p className="text-zinc-600 dark:text-zinc-400">{excerpt}</p>
            </li>
          ))}
        </ul>
      </details>
      <section aria-label="Sample email" className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-start gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <DemoIcon name="mail" className="mt-0.5 size-5 shrink-0 text-blue-700 dark:text-blue-300" />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">{sampleEmail.subject}</h2>
            <p className="mt-0.5 text-xs break-all text-zinc-600 dark:text-zinc-400">To {sampleEmail.to}</p>
          </div>
        </div>
        <p className="px-4 py-4 text-sm leading-relaxed whitespace-pre-line text-zinc-800 dark:text-zinc-200">{sampleEmail.body}</p>
        <div className="flex flex-wrap items-center gap-3 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800">
          {sent ? (
            <p role="status" className="flex items-center gap-2 text-sm font-medium text-emerald-700 dark:text-emerald-400"><DemoIcon name="check" /> Sample email sent in this demo.</p>
          ) : reviewing ? (
            <>
              <p className="flex-1 text-sm text-zinc-600 dark:text-zinc-400">Approve this simulated send?</p>
              <button type="button" onClick={() => setReviewing(false)} className="min-h-11 rounded-lg px-3 text-sm font-medium hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:hover:bg-zinc-800">Cancel</button>
              <button type="button" onClick={onSend} className="min-h-11 rounded-lg bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">Approve sample send</button>
            </>
          ) : (
            <button type="button" onClick={() => setReviewing(true)} className="min-h-11 rounded-lg border border-zinc-300 px-3 text-sm font-medium hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:border-zinc-700 dark:hover:bg-zinc-800">Review send</button>
          )}
        </div>
      </section>
    </>
  );
}

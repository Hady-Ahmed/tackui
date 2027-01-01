"use client";

import Link from "next/link";
import { useState } from "react";
import { sampleReturnPolicy } from "@/lib/demo/sample-shop";
import { DemoIcon, type DemoIconName } from "./demo-icon";

const modelOptions = [
  { id: "gpt", label: "GPT-5 · OpenAI" },
  { id: "claude", label: "Claude Sonnet · Anthropic" },
  { id: "gemini", label: "Gemini Flash · Google" },
  { id: "openrouter", label: "Model of your choice · OpenRouter" },
];

const resourceGroups = [
  {
    title: "Apps",
    icon: "catalog",
    resources: [
      { id: "gmail", name: "Gmail", description: "Draft email the team can review." },
      { id: "etsy", name: "Etsy", description: "Prepare listings and update shop drafts." },
      { id: "drive", name: "Google Drive", description: "Find and read files from a connected account." },
    ],
  },
  {
    title: "Knowledge bases",
    icon: "document",
    resources: [
      { id: "policies", name: "Shop policies", description: `Includes ${sampleReturnPolicy.title.toLowerCase()}.` },
      { id: "brand", name: "Brand & product guide", description: "Product details, care instructions, and brand voice." },
    ],
  },
  {
    title: "Data sources",
    icon: "chart",
    resources: [
      { id: "sales", name: "Sample shop sales", description: "Read-only sales data by product and collection." },
    ],
  },
] as const satisfies readonly { title: string; icon: DemoIconName; resources: readonly { id: string; name: string; description: string }[] }[];

const field = "mt-2 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus-visible:outline-2 focus-visible:outline-blue-600 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100";

export function DemoBuilder({ signedIn }: { signedIn: boolean | null }) {
  const [name, setName] = useState("Shop analyst");
  const [instructions, setInstructions] = useState("Use shop sales to find promising products. Answer customer questions from shop policies. Help the team draft launch messages and update listings.");
  const [model, setModel] = useState("gpt");
  const [resources, setResources] = useState(["policies", "sales"]);
  const modelLabel = modelOptions.find((option) => option.id === model)?.label;

  function toggleResource(id: string) {
    setResources((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }

  return (
    <section aria-labelledby="demo-builder-title" className="mx-auto w-full max-w-[64rem] px-4 py-9 sm:px-8 sm:py-12">
      <h1 id="demo-builder-title" className="text-3xl font-semibold tracking-tight sm:text-4xl">Build an agent for your work</h1>
      <p className="mt-3 max-w-[66ch] text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
        Give an agent a job, choose a model from your preferred provider, and add the apps, documents, and data it needs. You can also connect an agent you already run through AG-UI.
      </p>

      <div className="mt-6 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        <div className="min-w-0 rounded-2xl border border-zinc-200 bg-white p-4 sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-lg font-semibold tracking-tight">Agent setup</h2>
          <div className="mt-4 space-y-4 text-sm">
            <label className="block font-medium">Agent name
              <input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} className={field} />
            </label>
            <label className="block font-medium">Model
              <select value={model} onChange={(event) => setModel(event.target.value)} className={`${field} min-h-11`}>
                {modelOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </label>
            <label className="block font-medium">Instructions
              <textarea rows={5} value={instructions} onChange={(event) => setInstructions(event.target.value)} maxLength={700} className={`${field} resize-y leading-relaxed`} />
            </label>
          </div>
        </div>

        <div className="min-w-0 divide-y divide-zinc-200 rounded-2xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
          {resourceGroups.map(({ title, icon, resources: items }) => (
            <div key={title} role="group" aria-label={title} className="p-4 sm:px-5">
              <h2 className="flex items-center gap-2 text-sm font-semibold">
                <DemoIcon name={icon} className="size-4 text-blue-700 dark:text-blue-300" />{title}
              </h2>
              {title === "Apps" && <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">These are a few examples. The full Builder has a much larger catalog of app integrations and supports custom tools.</p>}
              <div className="mt-2 space-y-0.5">
                {items.map(({ id, name: resourceName, description }) => (
                  <label key={id} className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800">
                    <input type="checkbox" checked={resources.includes(id)} onChange={() => toggleResource(id)} aria-labelledby={`resource-name-${id}`} aria-describedby={`resource-${id}`} className="mt-0.5 size-4 shrink-0 accent-blue-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600" />
                    <span className="min-w-0">
                      <span id={`resource-name-${id}`} className="block text-sm font-medium">{resourceName}</span>
                      <span id={`resource-${id}`} className="block text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">{description}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-blue-50 px-4 py-3 text-blue-950 dark:bg-blue-950 dark:text-blue-100">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold break-words">{name.trim() || "Untitled agent"}</h2>
          <p className="text-xs leading-relaxed">{modelLabel} · {resources.length} {resources.length === 1 ? "resource" : "resources"} selected · Sample configuration</p>
        </div>
        {signedIn !== null && (
          <Link href={signedIn ? "/agents?add=1" : "/signup"} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
            Build your own agent <DemoIcon name="arrow" />
          </Link>
        )}
      </div>
    </section>
  );
}

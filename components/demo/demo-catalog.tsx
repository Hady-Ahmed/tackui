"use client";

import Link from "next/link";
import { useState } from "react";
import { demoChatHref, demoPanelHref } from "@/lib/demo/demo-location";
import type { SampleQuestionId } from "@/lib/demo/sample-shop";
import { DemoIcon, type DemoIconName } from "./demo-icon";

const categories = ["All agents", "Business", "Research", "Creative"] as const;
type Category = (typeof categories)[number];
type SampleAgent = {
  name: string;
  author: string;
  category: Exclude<Category, "All agents">;
  description: string;
  tools: string;
  icon: DemoIconName;
  example: SampleQuestionId | "mission";
};

const agents: SampleAgent[] = [
  { name: "Shop Analyst", author: "Juniper Studio", category: "Business", description: "Find your best sellers and export the numbers behind the chart as a CSV.", tools: "SQL · Interactive charts", icon: "chart", example: "products" },
  { name: "Revenue Tracker", author: "Cedar Analytics", category: "Business", description: "Track weekly revenue by collection and zoom in on the periods that moved sales.", tools: "SQL · Time series charts", icon: "trend", example: "weekly" },
  { name: "Policy Desk", author: "Hearth Retail", category: "Business", description: "Answer customer questions using your policies and handbooks, with the relevant passage on hand.", tools: "Knowledge bases · Citations", icon: "document", example: "returns" },
  { name: "Launch Researcher", author: "Fieldwork Lab", category: "Research", description: "Follow a question through search and source review, then draft a launch brief for your team.", tools: "Web search · Gmail", icon: "search", example: "research" },
  { name: "Listing Studio", author: "Moss & Kiln", category: "Creative", description: "Turn a product brief into a shop-ready image you can preview and download.", tools: "Image generation", icon: "image", example: "image" },
  { name: "Store Manager", author: "Weekday Goods", category: "Business", description: "Get daily sales updates, catch low stock, and find product ideas. Review restock requests before they go out.", tools: "Missions · Inventory · Approvals", icon: "mission", example: "mission" },
];

export function DemoCatalog() {
  const [category, setCategory] = useState<Category>("All agents");
  const visibleAgents = category === "All agents" ? agents : agents.filter((agent) => agent.category === category);

  return (
    <section aria-labelledby="demo-catalog-title" className="mx-auto w-full max-w-[64rem] px-4 py-9 sm:px-8 sm:py-12">
      <h1 id="demo-catalog-title" className="text-3xl font-semibold tracking-tight sm:text-4xl">Agent Catalog</h1>
      <p className="mt-3 max-w-[60ch] text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
        Start with an agent someone else has built, then make it your own. These sample listings let you try what each agent can do.
      </p>

      <div role="group" aria-label="Agent categories" className="mt-6 flex flex-wrap gap-2">
        {categories.map((item) => (
          <button key={item} type="button" aria-pressed={category === item} onClick={() => setCategory(item)}
            className="min-h-10 rounded-lg border border-zinc-200 bg-white px-3 text-sm font-medium hover:border-zinc-400 focus-visible:outline-2 focus-visible:outline-blue-600 aria-pressed:border-blue-300 aria-pressed:bg-blue-50 aria-pressed:text-blue-900 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-500 dark:aria-pressed:border-blue-700 dark:aria-pressed:bg-blue-950 dark:aria-pressed:text-blue-200">
            {item}
          </button>
        ))}
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        {visibleAgents.map(({ name, author, description, tools, icon, example }) => (
          <article key={name} aria-label={name} className="flex min-w-0 flex-col rounded-2xl border border-zinc-200 bg-white p-4 sm:p-5 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200">
                <DemoIcon name={icon} className="size-5" />
              </span>
              <div>
                <h2 className="font-semibold">{name}</h2>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">By {author}</p>
              </div>
            </div>
            <p className="mt-3 flex-1 text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">{description}</p>
            <p className="mt-3 text-xs font-medium text-zinc-600 dark:text-zinc-400">{tools}</p>
            <Link href={example === "mission" ? demoPanelHref("mission") : demoChatHref(example)} prefetch={false} aria-label={`Try ${name}`}
              className="mt-2 inline-flex min-h-10 w-fit items-center gap-2 rounded-md text-sm font-semibold text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:text-blue-300">
              {example === "mission" ? "Try Mission" : "Try example"} <DemoIcon name="arrow" />
            </Link>
          </article>
        ))}
      </div>

      <Link href="/catalog" prefetch={false} className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-md text-sm font-medium text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:text-blue-300">
        Browse the live catalog <DemoIcon name="arrow" />
      </Link>
    </section>
  );
}

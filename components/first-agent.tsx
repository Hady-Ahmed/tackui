"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { FirstAgentOptions } from "@/lib/agents/agent-navigation";

const actions = [
  { option: "canBrowseCatalog", label: "Browse the agent catalog", href: "/app/catalog", detail: "Choose an agent that’s available to install in this workspace." },
  { option: "canBuild", label: "Create a starter agent", href: "/agents?add=1&preset=starter", detail: "Start with a preset, then choose a model for your first chat." },
  { option: "canConnect", label: "Connect an existing agent", href: "/agents?add=1&kind=custom", detail: "Enter the URL of an AG-UI agent your workspace can reach." },
] as const;

export function FirstAgent() {
  const [options, setOptions] = useState<FirstAgentOptions | "error" | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/agents/onboarding", { signal: controller.signal });
        if (!response.ok) throw new Error("Couldn’t load agent setup options");
        const available: FirstAgentOptions = await response.json();
        if (!controller.signal.aborted) setOptions(available);
      } catch {
        if (!controller.signal.aborted) setOptions("error");
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);

  const available = options && options !== "error" ? actions.filter(({ option }) => options[option]) : [];
  const [primary, ...secondary] = available;

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
      <h1 className="text-xl font-medium">No agents yet.</h1>
      {options === null && <p role="status" className="text-sm text-zinc-500 dark:text-zinc-400">Checking setup options…</p>}
      {options === "error" && (
        <>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">Couldn’t load agent setup options.</p>
          <button
            type="button"
            onClick={() => {
              setOptions(null);
              setAttempt((prev) => prev + 1);
            }}
            className="text-sm font-medium text-blue-700 hover:underline dark:text-blue-400"
          >
            Try again
          </button>
        </>
      )}
      {options && options !== "error" && !primary && (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">Ask a workspace admin to add an agent.</p>
      )}
      {primary && (
        <>
          <p className="max-w-sm text-sm text-zinc-600 dark:text-zinc-400">{primary.detail}</p>
          <Link
            href={primary.href}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
          >
            {primary.label}
          </Link>
          <div className="flex flex-wrap justify-center gap-x-4 gap-y-2">
            {secondary.map(({ href, label }) => (
              <Link key={href} href={href} className="text-sm text-blue-700 hover:underline dark:text-blue-400">
                {label}
              </Link>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

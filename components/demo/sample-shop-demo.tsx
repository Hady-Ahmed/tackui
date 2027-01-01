"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { QueryChartResult } from "@/components/tools/query-chart-result";
import { authClient } from "@/lib/auth/auth-client";
import { demoChatHref, demoPanelHref, type DemoLocation, type DemoPanel } from "@/lib/demo/demo-location";
import { sampleAnswers, sampleQuestions, type SampleQuestion, type SampleQuestionId } from "@/lib/demo/sample-shop";
import { DemoBuilder } from "./demo-builder";
import { DemoCatalog } from "./demo-catalog";
import { DemoChatPreview, DemoToolChain } from "./demo-chat-results";
import { DemoIcon, type DemoIconName } from "./demo-icon";
import { DemoMission, type DemoDecision } from "./demo-mission";

const panels = [
  { id: "chat", label: "Chat", icon: "chat" },
  { id: "mission", label: "Missions", icon: "mission" },
  { id: "builder", label: "Agent Builder", icon: "builder" },
  { id: "catalog", label: "Catalog", icon: "catalog" },
] as const satisfies readonly { id: DemoPanel; label: string; icon: DemoIconName }[];

const questionIcons: Record<SampleQuestionId, DemoIconName> = {
  products: "chart", weekly: "trend", returns: "document", research: "search", image: "image",
};

const navItem = "flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-xs font-medium whitespace-nowrap text-zinc-700 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 aria-[current=page]:bg-blue-50 aria-[current=page]:text-blue-800 md:w-full md:flex-row md:justify-start md:gap-3 md:px-3 md:text-sm dark:text-zinc-300 dark:hover:bg-zinc-800 dark:aria-[current=page]:bg-blue-950 dark:aria-[current=page]:text-blue-200";

function SampleShopMark({ className = "size-9" }: { className?: string }) {
  return (
    <span className={`grid shrink-0 place-items-center rounded-xl bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200 ${className}`}>
      <DemoIcon name="shop" className="size-5" />
    </span>
  );
}

export function SampleShopDemo({ location: { panel, example } }: { location: DemoLocation }) {
  const { data: session, isPending } = authClient.useSession();
  const signedIn = session ? true : isPending ? null : false;
  const [decision, setDecision] = useState<DemoDecision>("pending");
  const activeView = example?.id ?? panel;
  const previousView = useRef(activeView);

  useEffect(() => {
    if (previousView.current === activeView) return;
    previousView.current = activeView;
    window.scrollTo(0, 0);
  }, [activeView]);

  return (
    <div data-demo-shell className="min-h-dvh bg-zinc-50 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50">
      <header className="sticky top-0 z-30 border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3 sm:gap-4">
            <Link href="/" className="shrink-0 rounded-sm text-base font-semibold tracking-tight focus-visible:outline-2 focus-visible:outline-blue-600">TackUI</Link>
            <span aria-hidden="true" className="h-4 border-l border-zinc-200 dark:border-zinc-700" />
            <span className="text-sm text-zinc-600 sm:hidden dark:text-zinc-400">Demo</span>
            <span className="hidden text-sm text-zinc-600 sm:inline dark:text-zinc-400">Sample workspace</span>
          </div>
          {signedIn !== null && (
            <Link href={signedIn ? "/app" : "/signup"} className="inline-flex min-h-10 shrink-0 items-center gap-2 rounded-lg bg-zinc-900 px-3 text-sm font-medium text-white hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white">
              {signedIn ? "Back to workspace" : "Start my workspace"} <DemoIcon name="arrow" className="hidden size-4 sm:block" />
            </Link>
          )}
        </div>
      </header>

      <div className="mx-auto max-w-[1440px] md:grid md:min-h-[calc(100dvh-3.5rem)] md:grid-cols-[13.5rem_minmax(0,1fr)] lg:grid-cols-[15.5rem_minmax(0,1fr)]">
        <aside className="sticky top-14 z-20 border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950 md:flex md:h-[calc(100dvh-3.5rem)] md:flex-col md:self-start md:border-e md:border-b-0">
          <div className="hidden items-center gap-3 px-5 pt-6 pb-5 md:flex">
            <SampleShopMark />
            <span className="text-sm font-semibold">Sample shop</span>
          </div>
          <nav aria-label="Explore the sample workspace" className="grid grid-cols-4 gap-1 px-2 py-2 md:flex md:flex-col md:px-3 md:py-0">
            {panels.map(({ id, label, icon }) => (
              <Link key={id} href={demoPanelHref(id)} prefetch={false} className={navItem} aria-label={label} aria-current={panel === id ? "page" : undefined}>
                <DemoIcon name={icon} className="size-4 shrink-0" />
                {id === "builder" ? <><span className="md:hidden">Builder</span><span className="hidden md:inline">{label}</span></> : label}
              </Link>
            ))}
          </nav>
          <p className="mt-auto hidden px-6 py-5 text-xs text-zinc-600 dark:text-zinc-400 md:block">Sample data · No account required</p>
        </aside>

        <main className="min-w-0">
          {panel === "chat" && <SampleChat key={example?.id ?? "home"} example={example} />}
          {panel === "mission" && <DemoMission decision={decision} onDecision={setDecision} />}
          <div hidden={panel !== "builder"}><DemoBuilder signedIn={signedIn} /></div>
          {panel === "catalog" && <DemoCatalog />}
        </main>
      </div>
    </div>
  );
}

function SampleChat({ example }: { example?: SampleQuestion }) {
  const question = example ?? sampleQuestions[0];
  const answer = sampleAnswers[question.id];
  const [run, setRun] = useState<"ready" | "running" | "complete">("ready");
  const [completedSteps, setCompletedSteps] = useState(0);
  const [emailSent, setEmailSent] = useState(false);
  const animation = useRef<number | null>(null);
  const conversation = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    if (animation.current !== null) window.clearTimeout(animation.current);
  }, []);

  useEffect(() => {
    if (run === "running") conversation.current?.scrollIntoView?.({ block: "start" });
  }, [run]);

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (animation.current !== null) return;
    setRun("running");

    function advance(completed: number) {
      animation.current = window.setTimeout(() => {
        if (answer.steps && completed + 1 < answer.steps.length) {
          setCompletedSteps(completed + 1);
          advance(completed + 1);
          return;
        }
        animation.current = null;
        setRun("complete");
      }, answer.steps ? 650 : 440);
    }
    advance(0);
  }

  const ready = run === "ready";
  const announcement = run === "running" ? answer.steps?.[completedSteps]?.label ?? "Loading sample answer…" : run === "complete" ? answer.text : "";

  return (
    <section aria-labelledby="demo-chat-title" className={`mx-auto flex min-h-[calc(100dvh-7.3rem)] w-full max-w-[54rem] flex-col px-4 sm:px-7 md:min-h-[calc(100dvh-3.5rem)] ${ready ? "md:justify-center" : ""}`}>
      <p role="status" className="sr-only">{announcement}</p>
      {ready ? (
        <div className="pt-6 pb-4 sm:pt-12 sm:pb-7">
          <div className="mb-3 sm:mb-5"><SampleShopMark className="size-12" /></div>
          <h1 id="demo-chat-title" className="max-w-[19ch] text-[2.25rem] leading-[1.075] font-semibold tracking-tight sm:text-5xl">{example?.label ?? "Ask the sample shop"}</h1>
          <p className="mt-2 max-w-[55ch] text-sm leading-relaxed text-zinc-600 sm:mt-4 sm:text-base dark:text-zinc-400">
            {example?.description ?? "Pick a workflow to try with sample data."}
          </p>
        </div>
      ) : (
        <div className="flex-1 space-y-5 py-6 sm:py-9">
          <h1 id="demo-chat-title" className="text-xl font-semibold tracking-tight">{question.label}</h1>
          <div ref={conversation} className="scroll-mt-32 space-y-4 md:scroll-mt-20">
            <p className="ms-auto w-fit max-w-[90%] rounded-2xl bg-blue-50 px-4 py-2.5 text-sm leading-relaxed text-blue-950 dark:bg-blue-950 dark:text-blue-100">{question.text}</p>
            {run === "running" ? (
              answer.steps ? <DemoToolChain steps={answer.steps} completed={completedSteps} /> : (
                <p aria-hidden="true" className="text-sm text-zinc-600 dark:text-zinc-400">Loading sample answer…</p>
              )
            ) : <SampleReply question={question} sent={emailSent} onSend={() => setEmailSent(true)} />}
          </div>
        </div>
      )}

      {ready && !example && (
        <div role="group" aria-label="Sample workflows" className="mb-3 grid gap-1.5 sm:mb-5 sm:grid-cols-2 sm:gap-2">
          {sampleQuestions.map((choice) => (
            <Link key={choice.id} href={demoChatHref(choice.id)} prefetch={false} aria-labelledby={`recipe-name-${choice.id}`} aria-describedby={`recipe-${choice.id}`}
              className="flex items-start gap-3 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-start sm:p-3 hover:border-zinc-400 focus-visible:outline-2 focus-visible:outline-blue-600 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-500">
              <DemoIcon name={questionIcons[choice.id]} className="mt-0.5 size-5 shrink-0 text-blue-700 dark:text-blue-300" />
              <span className="min-w-0">
                <span id={`recipe-name-${choice.id}`} className="block text-sm font-semibold">{choice.label}</span>
                <span id={`recipe-${choice.id}`} className="mt-0.5 block text-xs leading-relaxed text-zinc-600 dark:text-zinc-400 sm:text-sm">{choice.description}</span>
              </span>
            </Link>
          ))}
        </div>
      )}

      <div className={`sticky bottom-0 z-10 space-y-3 bg-zinc-50 pt-3 pb-3 sm:pb-7 dark:bg-zinc-950 ${ready ? "sm:static" : ""}`}>
        {(!ready || example) && (
          <details className="rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
            <summary className="cursor-pointer rounded-lg px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-blue-600">Choose another example</summary>
            <div role="group" aria-label="Sample workflows" className="flex max-h-[30dvh] flex-wrap gap-2 overflow-y-auto px-3 pb-3">
              {sampleQuestions.filter((choice) => choice.id !== question.id).map((choice) => (
                <Link key={choice.id} href={demoChatHref(choice.id)} prefetch={false} title={choice.description}
                  className="inline-flex min-h-9 items-center rounded-lg border border-zinc-200 px-3 text-sm font-medium hover:border-zinc-400 focus-visible:outline-2 focus-visible:outline-blue-600 dark:border-zinc-700 dark:hover:border-zinc-500">
                  {choice.label}
                </Link>
              ))}
            </div>
          </details>
        )}
        {ready && (
          <form onSubmit={send} aria-label="Send the sample question" className="flex items-center gap-3 rounded-2xl border border-zinc-200 bg-white p-2 ps-4 dark:border-zinc-700 dark:bg-zinc-900 sm:ps-5">
            <div className="min-w-0 flex-1 py-1">
              <label htmlFor="demo-question" className="block text-xs font-medium text-zinc-600 dark:text-zinc-400">Sample question</label>
              <textarea id="demo-question" rows={2} readOnly value={question.text} className="field-sizing-content mt-1 w-full resize-none bg-transparent text-sm leading-relaxed text-zinc-900 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-zinc-100 sm:text-base" />
            </div>
            <button type="submit" className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 sm:px-4">
              Send <DemoIcon name="send" />
            </button>
          </form>
        )}
      </div>
    </section>
  );
}

function SampleReply({ question, sent, onSend }: { question: SampleQuestion; sent: boolean; onSend: () => void }) {
  const { text, result, document, steps, preview } = sampleAnswers[question.id];
  return (
    <article className="space-y-3" aria-label="Shop analyst reply">
      {steps && <DemoToolChain steps={steps} completed={steps.length} />}
      <p className="leading-relaxed text-zinc-800 dark:text-zinc-200">{text}</p>
      {result && <QueryChartResult result={result} />}
      {document && (
        <details className="rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <summary className="cursor-pointer rounded-xl px-4 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-blue-600">
            View source · {document.title}
          </summary>
          <div className="border-t border-zinc-200 px-4 py-3 text-sm leading-relaxed text-zinc-700 dark:border-zinc-800 dark:text-zinc-300">
            <p className="font-semibold">{document.section}</p>
            <p className="mt-1">{document.excerpt}</p>
          </div>
        </details>
      )}
      {preview && <DemoChatPreview kind={preview} sent={sent} onSend={onSend} />}
    </article>
  );
}

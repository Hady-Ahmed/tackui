"use client";

import { CopilotChatAssistantMessage } from "@copilotkit/react-core/v2";
import type { Message } from "@ag-ui/core";
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CITATION_ACTIVITY, CITATION_LINK_PREFIX, parseReplyCitations, type Citation } from "@/lib/chat/citations";
import { ModalShell } from "./modal-shell";
import { useDialogFocus } from "./use-dialog-focus";

const SourcesContext = createContext<{
  replies: Map<string, Citation[]>;
  open: (replyId: string, id: string) => void;
} | null>(null);
const ReplyContext = createContext("");

export function ChatCitationProvider({ messages, children }: { messages?: Message[]; children: ReactNode }) {
  const [selected, setSelected] = useState<{ replyId: string; id: string } | null>(null);
  const replies = useMemo(() => {
    const captions = new Map<string, Citation[]>();
    const assistantIds = new Set(messages?.filter(({ role }) => role === "assistant").map(({ id }) => id));
    for (const message of messages ?? []) {
      if (message.role !== "activity" || message.activityType !== CITATION_ACTIVITY) continue;
      const parsed = parseReplyCitations(message.content);
      if (parsed && assistantIds.has(parsed.replyId)) captions.set(parsed.replyId, parsed.sources);
    }
    return captions;
  }, [messages]);
  const sources = selected && replies.get(selected.replyId);
  return (
    <SourcesContext.Provider value={{ replies, open: (replyId, id) => setSelected({ replyId, id }) }}>
      {children}
      {selected && sources?.some(({ id }) => id === selected.id) &&
        <SourcesPanel sources={sources} selectedId={selected.id} close={() => setSelected(null)} />}
    </SourcesContext.Provider>
  );
}

export function CitationMarkdown(props: ComponentProps<typeof CopilotChatAssistantMessage.MarkdownRenderer>) {
  if (!props.content.includes(CITATION_LINK_PREFIX)) {
    return <CopilotChatAssistantMessage.MarkdownRenderer {...props} />;
  }
  return (
    <ReplyContext.Provider value={props.messageId ?? ""}>
      <CopilotChatAssistantMessage.MarkdownRenderer {...props} components={citationComponents} />
    </ReplyContext.Provider>
  );
}

const citationComponents = { a: SourceLink };

function SourceLink({ children, href, title, className }: ComponentProps<"a">) {
  const context = useContext(SourcesContext);
  const replyId = useContext(ReplyContext);
  if (!href?.startsWith(CITATION_LINK_PREFIX)) {
    return <a className={className} title={title} href={href} target="_blank" rel="noreferrer">{children}</a>;
  }
  const source = context?.replies.get(replyId)?.find(({ id }) => id === href.slice(CITATION_LINK_PREFIX.length));
  return source && context ? <CitationLabel source={source} open={() => context.open(replyId, source.id)} /> : null;
}

function CitationLabel({ source, open }: { source: Citation; open: () => void }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number; transform?: string } | null>(null);
  const label = source.kind === "web" ? new URL(source.url).hostname.replace(/^www\./, "") : source.title;

  function placePreview() {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    const above = rect.top >= 116;
    setPosition({
      top: above ? rect.top - 8 : rect.bottom + 8,
      left: Math.max(12, Math.min(rect.left, window.innerWidth - 300)),
      transform: above ? "translateY(-100%)" : undefined,
    });
  }

  return (
    <span className="mx-1 inline-block max-w-[12rem] align-baseline">
      <button
        ref={trigger}
        type="button"
        aria-label={`Source: ${source.title}`}
        aria-haspopup="dialog"
        aria-describedby={position && (hovered || focused) ? id : undefined}
        className="inline-block min-h-6 max-w-full cursor-pointer truncate rounded bg-blue-50 px-1.5 py-0.5 align-bottom text-xs font-medium text-blue-800 underline decoration-blue-300 underline-offset-2 hover:bg-blue-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:bg-blue-950 dark:text-blue-200 dark:hover:bg-blue-900"
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") {
            placePreview();
            setHovered(true);
          }
        }}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => {
          if (trigger.current?.matches(":focus-visible")) {
            placePreview();
            setFocused(true);
          }
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setHovered(false);
            setFocused(false);
          }
        }}
        onClick={() => {
          setHovered(false);
          setFocused(false);
          open();
        }}
      >
        {label}
      </button>
      {position && (hovered || focused) && createPortal(
        <span id={id} role="tooltip" style={position} className="pointer-events-none fixed z-40 block w-72 max-w-[calc(100vw-1.5rem)] rounded-lg border border-zinc-200 bg-white p-3 text-left text-xs text-zinc-700 shadow-lg dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200">
          <span className="block truncate font-semibold">{source.title}</span>
          <span className="mt-1 line-clamp-3">{source.excerpt}</span>
        </span>,
        document.body,
      )}
    </span>
  );
}

function SourcesPanel({ sources, selectedId, close }: { sources: Citation[]; selectedId: string; close: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [close]);

  const selected = sources.find(({ id }) => id === selectedId);
  const ordered = selected ? [selected, ...sources.filter(({ id }) => id !== selectedId)] : sources;
  return createPortal(
    <ModalShell label="Sources" panelRef={panel} panelClassName="w-full max-w-lg max-h-[85dvh] overflow-y-auto" onDismiss={close}>
      <div className="mb-4 flex items-center justify-between gap-4">
        <h2 className="text-lg font-semibold">Sources</h2>
        <button type="button" onClick={close} className="min-h-11 cursor-pointer rounded-md px-2 text-sm font-medium hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:hover:bg-zinc-800">
          Close
        </button>
      </div>
      <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
        {ordered.map((source) => (
          <li key={source.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
            <h3 className="wrap-anywhere font-medium">{source.title}</h3>
            {source.kind === "knowledge" &&
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                {["Workspace knowledge", source.page && `Page ${source.page}`, source.section].filter(Boolean).join(" · ")}
              </p>}
            <p className="wrap-anywhere text-sm text-zinc-700 dark:text-zinc-300">{source.excerpt}</p>
            {source.kind === "web" &&
              <a href={source.url} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center rounded text-sm font-medium text-blue-700 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-blue-300">
                Open original
              </a>}
          </li>
        ))}
      </ul>
    </ModalShell>,
    document.body,
  );
}

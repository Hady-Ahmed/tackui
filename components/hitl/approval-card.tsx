"use client";

import { useInterrupt } from "@copilotkit/react-core/v2";
import type { z } from "zod";
import { CHAT_APPROVAL_ACTIVITY, approvalDecisionSchema, approvalTitle, legacyApprovalPrompt } from "@/lib/agents/chat-approval";

interface HitlHandlersProps {
  agentId: string;
}

export function HitlHandlers({ agentId }: HitlHandlersProps) {
  useInterrupt({
    agentId,
    render: ({ event, interrupt, resolve }) => {
      const legacy = legacyApprovalPrompt(event.value);
      return (
        <ApprovalCard
          title={approvalTitle(interrupt?.reason ?? legacy?.reason)}
          description={
            interrupt?.message ?? legacy?.message ??
            "The agent is requesting your approval to proceed."
          }
          onApprove={() => resolve({ approved: true })}
          onDeny={() => resolve({ approved: false })}
        />
      );
    },
  });

  return null;
}

function ApprovalDecisionRow({ content }: { content: z.infer<typeof approvalDecisionSchema> }) {
  return (
    <div className="my-2 flex items-start gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900">
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={`mt-0.5 size-4 shrink-0 ${content.approved ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400"}`}
      >
        {content.approved ? (
          <path d="m3.5 8 3 3 6-6" />
        ) : (
          <>
            <circle cx="8" cy="8" r="5.75" />
            <path d="m4 4 8 8" />
          </>
        )}
      </svg>
      <span className={`shrink-0 font-medium ${content.approved ? "text-green-800 dark:text-green-300" : "text-red-800 dark:text-red-300"}`}>
        {content.approved ? "Approved" : "Denied"}
      </span>
      <span className="min-w-0 wrap-anywhere text-zinc-600 dark:text-zinc-300">{content.title}</span>
    </div>
  );
}

export const approvalActivityRenderers = [{
  activityType: CHAT_APPROVAL_ACTIVITY,
  content: approvalDecisionSchema,
  render: ApprovalDecisionRow,
}];

function ApprovalCard({
  title,
  description,
  onApprove,
  onDeny,
}: {
  title: string;
  description: string;
  onApprove: () => void;
  onDeny: () => void;
}) {
  return (
    <div className="my-2 rounded-xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950">
      <h3 className="text-sm font-semibold text-amber-900 dark:text-amber-200">
        {title}
      </h3>
      <p className="mt-1 text-sm text-amber-700 dark:text-amber-300">
        {description}
      </p>
      <div className="mt-3 flex gap-2">
        <button
          onClick={onApprove}
          className="rounded-lg bg-green-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-green-700"
        >
          Approve
        </button>
        <button
          onClick={onDeny}
          className="rounded-lg bg-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-300 dark:bg-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-600"
        >
          Deny
        </button>
      </div>
    </div>
  );
}

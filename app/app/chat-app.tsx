"use client";

import { CopilotKitProvider } from "@copilotkit/react-core/v2";
import { ChatShell } from "@/components/chat-shell";
import { UpgradedBanner } from "@/components/upgraded-banner";
import { CheckoutCancelledBanner } from "@/components/checkout-cancelled-banner";
import { approvalActivityRenderers } from "@/components/hitl/approval-card";

export function ChatApp({ directChatEnabled, initialDirectThreadId, initialAgentRequested }: {
  directChatEnabled: boolean;
  initialDirectThreadId?: string;
  initialAgentRequested: boolean;
}) {
  return (
    <>
      {/* Viewport notices stack top-center above the composer (#480)
          through the shared NoticeSlot host (#512); each renders null
          without its checkout-return param — ?upgraded= (success,
          #482) and ?upgrade_cancelled= (cancel, #519). */}
      <UpgradedBanner />
      <CheckoutCancelledBanner />
      <CopilotKitProvider runtimeUrl="/api/copilotkit" renderActivityMessages={approvalActivityRenderers}>
        <ChatShell directChatEnabled={directChatEnabled} initialDirectThreadId={initialDirectThreadId}
          initialAgentRequested={initialAgentRequested} />
      </CopilotKitProvider>
    </>
  );
}

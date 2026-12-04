"use client";

import { CopilotKitProvider } from "@copilotkit/react-core/v2";
import { ChatShell } from "@/components/chat-shell";
import { UpgradedBanner } from "@/components/upgraded-banner";

export default function Home() {
  return (
    <>
      {/* Post-checkout success banner (#482): fixed-position, renders
          null without the ?upgraded= checkout-return param. */}
      <UpgradedBanner />
      <CopilotKitProvider runtimeUrl="/api/copilotkit">
        <ChatShell />
      </CopilotKitProvider>
    </>
  );
}

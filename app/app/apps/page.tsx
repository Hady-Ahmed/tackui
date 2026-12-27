import { AppsCatalog } from "@/components/apps-catalog";
import { setupChatReturn } from "@/lib/agents/chat-setup";

export default async function AppsPage({ searchParams }: {
  searchParams: Promise<{ app?: string; return_to?: string; connection?: string; from?: string }>;
}) {
  const { app, return_to, connection, from } = await searchParams;
  const chatHref = setupChatReturn(new URLSearchParams({ return_to: typeof return_to === "string" ? return_to : "" }).toString());
  return (
    <AppsCatalog
      app={typeof app === "string" ? app : undefined}
      returnTo={chatHref ?? "/app/apps"}
      fromAccount={from === "account"}
      connection={connection === "connected" || connection === "error" ? connection : undefined}
    />
  );
}

import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import { DIRECT_CHAT_ENABLED } from "@/lib/config/agentos";
import { ChatApp } from "./chat-app";

export const dynamic = "force-dynamic";

export default async function Home({ searchParams }: {
  searchParams: Promise<{ agent?: string | string[]; thread?: string | string[] }>;
}) {
  const { agent, thread } = await searchParams;
  const directThreadId = DIRECT_CHAT_ENABLED && agent === DIRECT_CHAT_ID && typeof thread === "string"
    ? thread || undefined
    : undefined;
  const initialAgentRequested = typeof agent === "string" && !!agent && agent !== DIRECT_CHAT_ID;
  return <ChatApp directChatEnabled={DIRECT_CHAT_ENABLED} initialDirectThreadId={directThreadId}
    initialAgentRequested={initialAgentRequested} />;
}

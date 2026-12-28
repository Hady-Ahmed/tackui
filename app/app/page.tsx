import { DIRECT_CHAT_ENABLED } from "@/lib/config/agentos";
import { ChatApp } from "./chat-app";

export const dynamic = "force-dynamic";

export default function Home() {
  return <ChatApp directChatEnabled={DIRECT_CHAT_ENABLED} />;
}

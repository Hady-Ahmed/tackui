import { McpServersPage } from "@/components/mcp-servers-page";
import { SAAS_MODE } from "@/lib/config/saas";
import { setupChatReturn } from "@/lib/agents/chat-setup";

export default async function McpServersRoute({ searchParams }: {
  searchParams: Promise<{
    add?: string | string[];
    return_to?: string | string[];
    approved?: string | string[];
  }>;
}) {
  const { add, return_to, approved } = await searchParams;
  const returnTo = typeof return_to === "string" ? setupChatReturn(new URLSearchParams({ return_to }).toString()) : undefined;
  return <McpServersPage openCreate={add === "1" || typeof approved === "string"} approvedId={typeof approved === "string" ? approved : undefined} isSaas={SAAS_MODE} returnTo={returnTo} />;
}

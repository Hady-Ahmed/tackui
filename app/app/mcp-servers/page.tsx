import { McpServersPage } from "@/components/mcp-servers-page";
import { SAAS_MODE } from "@/lib/config/saas";
import { setupChatReturn } from "@/lib/agents/chat-setup";

export default async function McpServersRoute({ searchParams }: PageProps<"/app/mcp-servers">) {
  const { add, return_to } = await searchParams;
  const returnTo = typeof return_to === "string" ? setupChatReturn(new URLSearchParams({ return_to }).toString()) : undefined;
  return <McpServersPage openCreate={add === "1"} isSaas={SAAS_MODE} returnTo={returnTo} />;
}

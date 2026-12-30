import { setupChatReturn } from "@/lib/agents/chat-setup";
import { DataSourcesPage } from "@/components/data-sources-page";

export default async function DataSourcesRoute({ searchParams }: {
  searchParams: Promise<{ add?: string; return_to?: string }>;
}) {
  const { add, return_to } = await searchParams;
  const returnTo = typeof return_to === "string"
    ? setupChatReturn(new URLSearchParams({ return_to }).toString())
    : undefined;
  return <DataSourcesPage openCreate={add === "1"} returnTo={returnTo} />;
}

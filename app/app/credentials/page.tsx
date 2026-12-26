import { CredentialsPage } from "@/components/credentials-page";

/**
 * The "API keys & tokens" page — the runner's BYOK credentials. Reached from
 * Account settings; the builder's inline Connect forms stay as contextual
 * shortcuts (they PUT through the same endpoint and link back here).
 */
export default async function CredentialsRoute({ searchParams }: {
  searchParams: Promise<{ from?: string | string[] }>;
}) {
  const { from } = await searchParams;
  return <CredentialsPage fromAccount={from === "account"} />;
}

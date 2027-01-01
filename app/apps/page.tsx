import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AppsCatalog } from "@/components/apps-catalog";
import { MarketingLayout } from "@/components/marketing-layout";
import { getCurrentUser } from "@/lib/auth/context";
import { SAAS_MODE } from "@/lib/config/saas";
import { appsEnabled, listApps } from "@/lib/integrations/composio/client";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "App integrations | TackUI",
  description: "Search the apps you can connect to your TackUI agents, including Gmail, Google Drive, Slack, Notion, and GitHub.",
};

export default async function PublicAppsPage() {
  if (!SAAS_MODE || await getCurrentUser()) redirect("/app/apps");

  const enabled = appsEnabled();
  const apps = enabled ? await listApps().catch(() => null) : [];

  return (
    <MarketingLayout path="/apps" signedIn={false}>
      <AppsCatalog publicCatalog={apps && { enabled, apps }} />
    </MarketingLayout>
  );
}

"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { AdminNav, type AdminTab } from "@/components/admin-nav";
import { CatalogAdmin } from "@/components/catalog-admin";
import { PlatformAdmin } from "@/components/platform-admin";
import { ApprovedMcpAdmin } from "@/components/approved-mcp-admin";
import { UsersAdmin } from "@/components/users-admin";
import { BackToChat } from "@/components/back-to-chat";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";

/**
 * Platform admin — one page with five tabs:
 *
 * - Catalog (`/admin`) — global catalog templates
 * - Models (`/admin?tab=models`) — the agent builder's model providers
 * - Tools (`/admin?tab=tools`) — the toolkits the builder may attach
 * - MCP servers (`/admin?tab=mcp-servers`) — approved servers for catalog agents
 * - Users (`/admin?tab=users`) — platform roles and account access
 *
 * Every surface is cross-org and gated to platform admins
 * (role === "admin") — org owners/admins are NOT platform admins. Solo
 * mode's synthetic admin passes via the authDisabled branch. The old
 * standalone `/admin/platform` page is gone; every admin link points at
 * a tab on this page.
 */

/** The tab is URL state so the active surface is shareable/bookmarkable. */
function tabFromSearch(searchParams: {
  get(name: string): string | null;
}): AdminTab {
  const tab = searchParams.get("tab");
  return tab === "models" || tab === "tools" || tab === "mcp-servers" || tab === "users" ? tab : "catalog";
}

function LoadingScreen() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-50 dark:bg-black">
      <p className="text-sm text-zinc-400">Loading...</p>
    </div>
  );
}

function AdminPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session, isPending } = authClient.useSession();
  const { config } = useAuthConfig();

  // The redirect gate below keys on VALUE primitives, not the
  // session/config objects (#473): whether it re-runs must not depend
  // on the referential stability of authClient.useSession() or
  // useAuthConfig() — neither library documents that stability. The
  // booleans map 1:1 to the truthiness checks the objects previously
  // fed the guard (isAdmin folds the role check in the same style —
  // optional chaining is safe under both session shapes, and it is
  // unreachable while sessionless because the login return above fires
  // first).
  const sessionReady = Boolean(session);
  const configReady = Boolean(config);
  const authDisabled = config?.authDisabled ?? false;
  const isAdmin = session?.user?.role === "admin";

  useEffect(() => {
    if (isPending || !configReady) return;
    // Solo mode (AUTH_DISABLED=true) — everyone is the platform admin.
    if (authDisabled) return;
    if (!sessionReady) {
      router.push("/login");
      return;
    }
    if (!isAdmin) {
      router.push("/app");
    }
  }, [isPending, sessionReady, configReady, authDisabled, isAdmin, router]);

  if (
    isPending ||
    !config ||
    (!session && !config.authDisabled) ||
    (!config.authDisabled && session?.user?.role !== "admin")
  ) {
    return <LoadingScreen />;
  }

  const tab = tabFromSearch(searchParams);

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-10">
        <header className="mb-6 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">
              Admin settings
            </h1>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
              Global agent-catalog templates and users, plus the agent
              builder&apos;s models, tools, and approved MCP servers. Workspace agent backends live on
              the{" "}
              <Link
                href="/agents"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                Agents
              </Link>{" "}
              page instead.
            </p>
          </div>
          <BackToChat />
        </header>

        <AdminNav active={tab} />

        {tab === "catalog" && <CatalogAdmin />}
        {tab === "mcp-servers" && <ApprovedMcpAdmin />}

        {tab === "users" && (authDisabled ? (
          <section>
            <h2 className="text-lg font-semibold">Users</h2>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">User management is available when sign-in is enabled.</p>
          </section>
        ) : <UsersAdmin />)}

        {(tab === "models" || tab === "tools") && (
          // Models and Tools mount the SAME PlatformAdmin instance at this
          // position, so switching between those two tabs keeps every draft
          // (and the unsaved-changes guard) alive — the tab only chooses
          // which section is visible. One Save still writes both catalogs
          // together, exactly as the single-page version did.
          <div className="max-w-3xl">
            <p className="mb-6 text-sm text-zinc-500 dark:text-zinc-400">
              {tab === "models"
                ? "Choose which models the agent builder offers. Browse supported providers or enter a model ID. A provider is enabled once you save at least one model."
                : "Choose which toolkits are available in the agent builder across workspaces. People using them supply any required keys or connect their accounts."}
              {tab === "models" && " Models and Tools save together, without a restart."}
            </p>
            <PlatformAdmin section={tab} />
          </div>
        )}
      </div>
    </div>
  );
}

export default function AdminPage() {
  // `useSearchParams` opts this subtree out of prerendering; the page is
  // session-gated client-side already, so the fallback is the same
  // loading screen the gate renders.
  return (
    <Suspense fallback={<LoadingScreen />}>
      <AdminPageContent />
    </Suspense>
  );
}

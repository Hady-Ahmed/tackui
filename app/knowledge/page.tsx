"use client";

import { useCallback, useEffect } from "react";
import { useRouter } from "next/navigation";
import { BackToChat } from "@/components/back-to-chat";
import { KnowledgeManager } from "@/components/knowledge/knowledge-manager";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";

/**
 * /knowledge — the knowledge-base management page (the KB-first-class
 * batch's wrap-up surface). KBs are org resources in their own right:
 * created, renamed, deleted, and curated here, solo — the agent form's
 * Knowledge section is a picker plus a live view that links out to this
 * page. Any org member reads; the owner and org admins mutate (the
 * routes enforce the same matrix — this page only renders it).
 *
 * Solo mode (AUTH_DISABLED=true) skips the redirect: the synthetic
 * admin is the viewer (same posture as /agents).
 */
export default function KnowledgePage() {
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();
  const { config } = useAuthConfig();
  const { canManage, loading: canManageLoading } = useCanManageAgents();

  // The signed-in user id — drives the owner half of the per-KB
  // curation gates (same rule the backend routes enforce).
  const currentUserId = session?.user.id ?? config?.user?.id ?? null;

  // Stable across the manager's re-renders — its loaders key their
  // identities on this callback, and an identity that churned per
  // render would re-arm the doc-list poll mid-processing.
  const redirectToLogin = useCallback(() => {
    router.push("/login");
  }, [router]);

  // The redirect gate below keys on VALUE primitives, not the
  // session/config objects (#473): whether it re-runs must not depend
  // on the referential stability of authClient.useSession() or
  // useAuthConfig() — neither library documents that stability. The
  // booleans map 1:1 to the truthiness checks the objects previously
  // fed the guard.
  const sessionReady = Boolean(session);
  const configReady = Boolean(config);
  const authDisabled = config?.authDisabled ?? false;

  useEffect(() => {
    if (isPending || !configReady) return;
    if (authDisabled) return;
    if (!sessionReady) {
      router.push("/login");
    }
  }, [isPending, sessionReady, configReady, authDisabled, router]);

  if (isPending || !config || canManageLoading || (!session && !config.authDisabled)) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-50 dark:bg-black">
        <p className="text-sm text-zinc-400">Loading...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-10">
        <header className="mb-8 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">
              Knowledge bases
            </h1>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
              Reusable document corpora your builder agents can search.
              Create one here, add documents, then pick it in the agent
              builder&apos;s Knowledge section.
            </p>
          </div>
          <BackToChat />
        </header>
        <KnowledgeManager
          currentUserId={currentUserId}
          canManage={canManage === true}
          onUnauthorized={redirectToLogin}
        />
      </div>
    </div>
  );
}

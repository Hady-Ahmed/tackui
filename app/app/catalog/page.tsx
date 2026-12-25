"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { PublicAgent } from "@/lib/agents/agents.config";
import {
  attributionLine,
  type CatalogSurfaceEntry,
} from "@/lib/catalog/catalog.config";
import type { BuilderListingKnowledgePreview } from "@/lib/catalog/template-store";
import { planSatisfies, type PlanId } from "@/lib/billing/plans";
import { useCanManageAgents } from "@/lib/auth/use-can-manage-agents";
import { authClient } from "@/lib/auth/auth-client";
import { useAuthConfig } from "@/lib/auth/use-auth-config";
import { canChangeInstalledKnowledge, installedKnowledgeHref } from "@/lib/agents/agent-navigation";
import { useBilling } from "@/lib/billing/use-billing";
import { UpgradeDialog } from "@/components/upgrade-dialog";
import { BackToChat } from "@/components/back-to-chat";
import { CatalogCardCopy } from "@/components/catalog-card-copy";
import { useFocusFragment } from "@/components/use-focus-fragment";
import { requiredCredentialFields } from "@/lib/agents/credential-requirements";
import { ReportListingDialog } from "@/components/report-listing-dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { McpSetupDialog } from "@/components/mcp-setup-dialog";
import type { McpSelections, McpSetup } from "@/lib/connectors/mcp-contract";
import { buildTakedownConfirmMessage } from "@/lib/catalog/takedown-confirm";
import { extractErrorMessage, prettySlug } from "@/components/builder/builder-config";

/**
 * In-app agent catalog — one-click install of curated templates into the
 * active workspace. Available in both SaaS and self-host modes (the
 * catalog is product infrastructure; only plan gates/quotas are
 * SaaS-enforced server-side).
 *
 * Installing changes the org's agent list, so the install button shows
 * for org owners/admins (canManage) — same gate as manual agent
 * creation. Everyone else can browse.
 *
 * The list is the catalog SURFACE (#414): active platform templates
 * (managed-plugin model) followed by active builder listings (owned-copy
 * model). The two render differently because they ARE different deals —
 * a platform card installs a managed plugin the curator keeps updating;
 * a builder card installs a snapshot the workspace owns, running with
 * the workspace's own keys. Builder cards carry the author·org
 * attribution and a lazily-fetched, live-evaluated knowledge preview
 * (the three install states, same resolution the install runs); the
 * fetch is per-card (like the KB page's counts) because the preview is
 * a service read, not a stored column.
 *
 * Moderation affordances (#415) live on the BUILDER cards only (platform
 * templates are operator-curated and out of moderation scope):
 * - "Report" — any viewer; opens the report dialog (reason presets +
 *   optional capped note → POST /api/catalog/[id]/report; a 401
 *   mid-report redirects to /login — the same hook the publish dialog's
 *   mount passes on /agents).
 * - "Takedown" — rendered from the server-derived `canTakedown` bit
 *   (canUnpublish verbatim: the author, the platform admin, or an
 *   admin/owner of the listing's author org — an unrelated org's admin
 *   gets neither the bit nor the control). Calls the SAME
 *   DELETE /api/agents/builder/[id]/publish endpoint the publish
 *   dialog's unpublish does (one takedown endpoint, three authorities);
 *   the confirm copy states the truth per the #414 contract — the
 *   listing leaves the catalog and new installs stop, installed
 *   workspaces keep their copy (nothing is deleted) though their agents
 *   pause until republish, and republishing turns it back on.
 */

/** The builder-arm shape of a surface entry (the moderation callbacks'). */
type BuilderSurfaceEntry = Extract<CatalogSurfaceEntry, { origin: "builder" }>;

type SavedCredential = { provider: string; fields: string[] };

export default function CatalogPage() {
  const router = useRouter();
  const { data: session } = authClient.useSession();
  const { config } = useAuthConfig();
  const currentUserId = session?.user.id ?? config?.user?.id ?? null;
  const { canManage, loading: canManageLoading } = useCanManageAgents();
  const { billing } = useBilling();
  const [entries, setEntries] = useState<CatalogSurfaceEntry[]>([]);
  const [agents, setAgents] = useState<PublicAgent[]>([]);
  const [savedCredentials, setSavedCredentials] = useState<SavedCredential[] | null>();
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [mcpInstall, setMcpInstall] = useState<{ entry: CatalogSurfaceEntry; setup: McpSetup } | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  // The listing the report dialog is open for (builder cards only, #415).
  const [reportTarget, setReportTarget] = useState<{ id: string; name: string } | null>(null);
  // The styled takedown confirm's pending target (#518) — the card and
  // its AGENT id (the route's address) captured at ask time; null = no
  // ask open.
  const [pendingTakedown, setPendingTakedown] = useState<{
    entry: BuilderSurfaceEntry;
    sourceAgentId: string;
  } | null>(null);

  // The org's effective plan for client-side gate previews. billing is
  // null on self-host / SaaS-without-Stripe — everything is allowed
  // there (matching the server's short-circuit).
  const orgPlan = (billing?.plan ?? "self-host") as PlanId;
  const isSaas = billing !== null;

  // At the plan's live-agent cap (tombstones don't count), the install
  // button becomes an upgrade CTA — clicking "Add" would just 402.
  const maxAgents = isSaas ? (billing?.limits?.maxAgents ?? null) : null;
  const liveAgentCount = agents.filter((a) => !a.templateRemovedAt).length;
  const atCap = maxAgents !== null && liveAgentCount >= maxAgents;
  const hasInstalledBuilder = agents.some(
    (agent) => agent.sourceTemplateId && !agent.templateRemovedAt && agent.requirements,
  );
  useFocusFragment(!canManageLoading && !loading);

  useEffect(() => {
    if (!hasInstalledBuilder) return;
    let active = true;
    async function loadCredentials() {
      try {
        const res = await fetch("/api/credentials");
        const data = res.ok ? await res.json() : null;
        if (active) setSavedCredentials(Array.isArray(data?.credentials) ? data.credentials : null);
      } catch {
        // Chat remains available if key status can't be checked.
        if (active) setSavedCredentials(null);
      }
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) void loadCredentials();
    }
    void loadCredentials();
    window.addEventListener("pageshow", onPageShow);
    return () => {
      active = false;
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [hasInstalledBuilder]);

  const load = useCallback(async () => {
    try {
      const [tplRes, agentRes] = await Promise.all([
        fetch("/api/catalog"),
        fetch("/api/agents"),
      ]);
      if (tplRes.ok) setEntries(await tplRes.json());
      else {
        const data = await tplRes.json().catch(() => null);
        setError(data?.error || "Couldn’t load the catalog. Refresh to try again.");
      }
      if (agentRes.ok) setAgents(await agentRes.json());
    } catch {
      // A rejected list read (offline, reset connection) must not strand
      // the page on "Loading catalog..." or escape unhandled.
      setError("Couldn't reach the server — please try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  // Ref indirection (same pattern as the agents page) so the initial
  // fetch from the effect doesn't setState synchronously.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    loadRef.current();
  }, []);

  const install = async (entry: CatalogSurfaceEntry, mcpServers?: McpSelections) => {
    setBusyId(entry.id);
    setError(null);
    setMcpError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/catalog/${entry.id}/install`, {
        method: "POST",
        ...(mcpServers && {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mcpServers }),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Plan-blocked → open the upgrade dialog (the 402 copy explains
        // the gate; the dialog is the upgrade path).
        if (data.code === "MCP_SETUP_REQUIRED" && data.mcpSetup) {
          setMcpInstall({ entry, setup: data.mcpSetup });
        } else if (data.code === "PLAN_AGENT_LOCKED" || data.code === "PLAN_AGENT_LIMIT") {
          setMcpInstall(null);
          setError(typeof data.error === "string" ? data.error : null);
          setUpgradeOpen(true);
        } else {
          (mcpServers ? setMcpError : setError)(
            (typeof data.error === "string" && data.error) ||
              `Install failed (${res.status})`,
          );
        }
        return;
      }
      setMcpInstall(null);
      // Key off `installed` — the builder branch's already-installed
      // answer is a no-op (installed: false) and owned copies are never
      // re-synced, so "up to date" would be a false promise there.
      setMessage(
        data.installed
          ? `${entry.name} was added to your workspace.`
          : entry.origin === "builder"
            ? `Your workspace already has its own copy of ${entry.name}.`
            : `${entry.name} is up to date.`,
      );
      const installedAgent: PublicAgent | undefined = data.agent;
      if (installedAgent?.sourceTemplateId === entry.id) {
        setAgents((previous) => [
          ...previous.filter((agent) => agent.sourceTemplateId !== entry.id),
          installedAgent,
        ]);
      }
      await load();
    } catch {
      (mcpServers ? setMcpError : setError)("Network error — please try again.");
    } finally {
      setBusyId(null);
    }
  };

  // The card's takedown control (#518: the row click only OPENS the
  // styled confirm — the same DELETE the publish dialog's unpublish
  // calls (one endpoint, three authorities) fires on the dialog's
  // confirmed "Take down"). Confirm copy is the #414 contract of
  // record, authority-neutral, single-sourced with the admin queue's
  // ask: the listing leaves the catalog and new installs stop;
  // installed workspaces keep their copy (nothing is deleted) though
  // their agents pause until republish; republishing turns it back on.
  const requestTakedown = (entry: BuilderSurfaceEntry, sourceAgentId: string) => {
    setPendingTakedown({ entry, sourceAgentId });
  };

  const confirmTakedown = async () => {
    if (!pendingTakedown || busyId !== null) return;
    const { entry, sourceAgentId } = pendingTakedown;
    setBusyId(entry.id);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/agents/builder/${sourceAgentId}/publish`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setError("Your session has expired — reload the page to sign in again.");
        return;
      }
      if (!res.ok) {
        setError(
          (typeof data.error === "string" && data.error) ||
            `Takedown failed (${res.status})`,
        );
        return;
      }
      setMessage(
        `"${entry.name}" is no longer published. The author can republish it any time.`,
      );
      await load();
    } catch {
      setError("Network error — please try again.");
    } finally {
      setBusyId(null);
      setPendingTakedown(null);
    }
  };

  const cancelTakedown = () => {
    if (busyId === null) setPendingTakedown(null);
  };

  if (canManageLoading || loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-50 dark:bg-black">
        <p className="text-sm text-zinc-400">Loading catalog...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-black">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-10">
        <header className="mb-8 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-zinc-900 dark:text-zinc-50">
              Agent catalog
            </h1>
            <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
              Add agents to your workspace. Cards show what each agent needs to run.
            </p>
          </div>
          <BackToChat />
        </header>

        {message && (
          <div role="status" className="mb-6 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700 dark:border-green-900 dark:bg-green-950 dark:text-green-300">
            {message}
          </div>
        )}
        {error && (
          <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </div>
        )}

        {entries.length === 0 ? (
          !error && <p className="text-sm text-zinc-400">
            The catalog is empty — no agents have been published yet.
          </p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            {entries.map((entry) => (
              <CatalogCard
                key={entry.id}
                entry={entry}
                installed={agents.find((a) => a.sourceTemplateId === entry.id && !a.templateRemovedAt)}
                savedCredentials={savedCredentials}
                currentUserId={currentUserId}
                orgPlan={orgPlan}
                isSaas={isSaas}
                atCap={atCap}
                canManage={canManage === true}
                busy={busyId === entry.id}
                onInstall={() => install(entry)}
                onUpgrade={() => setUpgradeOpen(true)}
                onReport={() => setReportTarget({ id: entry.id, name: entry.name })}
                onTakedown={() => {
                  if (entry.origin === "builder" && entry.sourceAgentId) {
                    requestTakedown(entry, entry.sourceAgentId);
                  }
                }}
              />
            ))}
          </div>
        )}
      </div>

      {isSaas && <UpgradeDialog open={upgradeOpen} onClose={() => setUpgradeOpen(false)} />}
      {mcpInstall && (
        <McpSetupDialog key={`${mcpInstall.entry.id}:${mcpInstall.setup.requirements.map(({ id }) => id).join(",")}`} name={mcpInstall.entry.name} setup={mcpInstall.setup}
          canManage={canManage === true} busy={busyId === mcpInstall.entry.id} error={mcpError} submitLabel="Check and install"
          onSubmit={(selections) => void install(mcpInstall.entry, selections)} onClose={() => setMcpInstall(null)} />
      )}
      {reportTarget && (
        <ReportListingDialog
          listingId={reportTarget.id}
          listingName={reportTarget.name}
          onClose={() => setReportTarget(null)}
          // An expired session mid-report redirects to /login — without
          // this the dialog stays open with zero feedback (the dialog
          // fires the hook INSTEAD of surfacing an error).
          onUnauthorized={() => router.push("/login")}
        />
      )}

      {/* The takedown confirm (#518) — the shared styled dialog instead
          of the native `confirm()`: the single-sourced #414 copy of
          record, verbatim, so the card and the admin queue's asks stay
          word-for-word aligned. Real Cancel/Take down buttons, Escape
          and backdrop dismiss = cancel, and the buttons lock while the
          DELETE round-trip is in flight. */}
      {pendingTakedown && (
        <ConfirmDialog
          label={`Take down "${pendingTakedown.entry.name}"`}
          message={buildTakedownConfirmMessage(pendingTakedown.entry.name)}
          confirmLabel="Take down"
          confirmingLabel="Taking down…"
          busy={busyId === pendingTakedown.entry.id}
          onConfirm={() => void confirmTakedown()}
          onCancel={cancelTakedown}
        />
      )}
    </div>
  );
}

function CatalogCard({
  entry,
  installed,
  savedCredentials,
  currentUserId,
  orgPlan,
  isSaas,
  atCap,
  canManage,
  busy,
  onInstall,
  onUpgrade,
  onReport,
  onTakedown,
}: {
  entry: CatalogSurfaceEntry;
  installed: PublicAgent | undefined;
  savedCredentials: SavedCredential[] | null | undefined;
  currentUserId: string | null;
  orgPlan: PlanId;
  isSaas: boolean;
  atCap: boolean;
  canManage: boolean;
  busy: boolean;
  onInstall: () => void;
  onUpgrade: () => void;
  /** Opens the report dialog for this listing (builder cards only). */
  onReport: () => void;
  /** Fires the card's takedown control — rendered only when the
   *  server-derived `canTakedown` bit came back true (#415). */
  onTakedown: () => void;
}) {
  const isBuilder = entry.origin === "builder";
  // Plan gating is a platform-model concept (builder listings are BYOK
  // and free in v1) — the gate only evaluates on platform cards.
  const locked =
    !isBuilder &&
    isSaas &&
    !!entry.requiredPlan &&
    !planSatisfies(orgPlan, entry.requiredPlan);
  // Usage limits never appear on cards — the card describes the agent;
  // the limit surfaces in the run 402 (countdown + free-tier-only
  // plan-upgrade clause) and on the pricing page, never in the browsing
  // UI. Plan-gated cards state their gate instead (installability
  // info, not a usage limit).
  const mcpRequired = isBuilder && entry.requiresMcp === true;
  const ctaLabel = mcpRequired ? "Set up and install" : isBuilder ? "Install your own copy" : "Add to workspace";

  return (
    <article
      id={entry.slug}
      tabIndex={-1}
      aria-labelledby={`${entry.id}-name`}
      className="flex scroll-mt-6 flex-col rounded-xl border border-zinc-200 bg-white p-5 target:border-blue-500 dark:border-zinc-800 dark:bg-zinc-950 dark:target:border-blue-500"
    >
      <CatalogCardCopy
        name={entry.name}
        nameId={`${entry.id}-name`}
        icon={entry.icon}
        byline={isBuilder ? attributionLine(entry.authorName, entry.authorOrgName) : entry.category}
        tagline={entry.tagline}
        description={entry.description}
        badge={!isBuilder && entry.requiredPlan && (
          <span className="shrink-0 rounded-full bg-blue-600 px-2 py-0.5 text-[11px] font-medium text-white">
            {locked ? "🔒 " : ""}
            {entry.requiredPlan === "pro" ? "Pro" : "Team"}
          </span>
        )}
      />

      {/* Builder cards: the three-state knowledge preview + the
          owned-copy framing — what installing actually creates. */}
      {isBuilder && !installed && (
        <BuilderKnowledgePreview listingId={entry.id} />
      )}
      {mcpRequired && !installed && (
        <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">Requires workspace MCP servers</p>
      )}

      <div className="mt-auto pt-4">
        {!isBuilder && locked ? (
          <button
            onClick={onUpgrade}
            disabled={!isSaas}
            className="w-full rounded-lg border border-blue-300 px-4 py-2 text-sm font-medium text-blue-700 transition-colors hover:bg-blue-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-950"
          >
            Upgrade to {entry.requiredPlan === "team" ? "Team" : "Pro"} to
            unlock
          </button>
        ) : installed ? (
          <InstalledActions agent={installed} savedCredentials={savedCredentials} canChangeKnowledge={canChangeInstalledKnowledge(installed, currentUserId)} />
        ) : canManage ? (
          atCap ? (
            // At the plan's agent cap the install would just 402 — the
            // honest button is the upgrade path (same as a plan-locked
            // card; the install route still enforces the cap).
            <button
              onClick={onUpgrade}
              className="w-full rounded-lg border border-blue-300 px-4 py-2 text-sm font-medium text-blue-700 transition-colors hover:bg-blue-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-950"
            >
              Upgrade to add more agents
            </button>
          ) : (
            <button
              onClick={onInstall}
              disabled={busy}
              className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50 active:scale-[0.99]"
            >
              {busy ? (mcpRequired ? "Checking setup…" : isBuilder ? "Installing..." : "Adding...") : ctaLabel}
            </button>
          )
        ) : (
          <p className="text-center text-xs text-zinc-400">
            Ask your workspace admin to add this agent.
          </p>
        )}
        {/* Moderation affordances (#415) — builder cards only; platform
            templates are operator-curated and out of scope. "Report" for
            every viewer; "Takedown" only from the server-derived bit. */}
        {isBuilder && (
          <div className="mt-2 flex items-center justify-end gap-4">
            {entry.canTakedown && entry.sourceAgentId && (
              <button
                type="button"
                onClick={onTakedown}
                disabled={busy}
                title="Take down this listing — reversible; the author can republish any time"
                className="text-[11px] font-medium text-zinc-400 transition-colors hover:text-red-600 disabled:opacity-50 dark:text-zinc-500 dark:hover:text-red-400"
              >
                {busy ? "Taking down…" : "Takedown"}
              </button>
            )}
            <button
              type="button"
              onClick={onReport}
              className="text-[11px] font-medium text-zinc-400 transition-colors hover:text-zinc-600 dark:text-zinc-500 dark:hover:text-zinc-300"
            >
              Report
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

function InstalledActions({
  agent,
  savedCredentials,
  canChangeKnowledge,
}: {
  agent: PublicAgent;
  savedCredentials: SavedCredential[] | null | undefined;
  canChangeKnowledge: boolean;
}) {
  const required = agent.requirements ? requiredCredentialFields(agent.requirements) : null;
  const checking = Boolean(required?.size && savedCredentials === undefined);
  const missing = savedCredentials && required
    ? [...required].find(([provider, fields]) => {
        const saved = savedCredentials.find((item) => item.provider === provider)?.fields ?? [];
        return [...fields].some((field) => !saved.includes(field));
      })
    : undefined;
  const provider = missing?.[0];
  const singleApiKey = missing?.[1].size === 1 && missing[1].has("api_key");

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="font-medium text-green-700 dark:text-green-400">Installed</span>
        {agent.knowledgeLocked && <span className="text-zinc-600 dark:text-zinc-400">Knowledge locked</span>}
        {provider && (
          <span className="text-zinc-600 dark:text-zinc-400">
            {prettySlug(provider)} {singleApiKey ? "API key required" : "credentials required"}
          </span>
        )}
      </div>
      {checking ? (
        <p className="rounded-lg border border-zinc-200 px-4 py-2 text-center text-sm text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          Checking API keys…
        </p>
      ) : (
        <a
          href={provider ? `/app/credentials#key-${encodeURIComponent(provider)}` : `/app?agent=${encodeURIComponent(agent.id)}`}
          className="block rounded-lg bg-blue-600 px-4 py-2 text-center text-sm font-medium text-white transition-colors hover:bg-blue-700"
        >
          {provider ? "Add API key" : "Open in chat"}
        </a>
      )}
      {canChangeKnowledge && (
        <a href={installedKnowledgeHref(agent.id)} className="inline-block py-1 text-xs font-medium text-blue-700 hover:underline dark:text-blue-400">
          Change knowledge base
        </a>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* The builder card's knowledge preview (#414)                              */
/* ------------------------------------------------------------------------ */

/** The per-card preview's fetch state — tri-state plus the 400 "source
 *  gone" flavor (a listing whose source agent vanished renders NO
 *  knowledge line: there's nothing left to preview, and inventing one
 *  would lie). Fail-closed: a malformed/failed read is an error with a
 *  retry, never a silent "no knowledge". */
type KbPreviewFetch =
  | { kind: "loading" }
  | { kind: "gone" }
  | { kind: "error"; error: string }
  | { kind: "ready"; knowledge: BuilderListingKnowledgePreview };

const KB_PREVIEW_MALFORMED =
  "Couldn't read the knowledge-base info — try again shortly.";

function BuilderKnowledgePreview({ listingId }: { listingId: string }) {
  const [fetchState, setFetchState] = useState<KbPreviewFetch>({ kind: "loading" });

  const load = useCallback(async () => {
    setFetchState({ kind: "loading" });
    try {
      const res = await fetch(`/api/catalog/${listingId}`);
      const data = await res.json().catch(() => ({}));
      // The detail route answers 400 "no longer available" when the
      // listing's source is gone — the card shows no knowledge line.
      if (res.status === 400) {
        setFetchState({ kind: "gone" });
        return;
      }
      if (!res.ok) {
        setFetchState({
          kind: "error",
          error: extractErrorMessage(
            data,
            `Couldn't load the knowledge-base info (${res.status})`,
          ),
        });
        return;
      }
      const knowledge = (data as { knowledge?: BuilderListingKnowledgePreview }).knowledge;
      if (
        knowledge &&
        (knowledge.state === "copied" ||
          knowledge.state === "empty" ||
          knowledge.state === "none")
      ) {
        setFetchState({ kind: "ready", knowledge });
        return;
      }
      setFetchState({ kind: "error", error: KB_PREVIEW_MALFORMED });
    } catch {
      setFetchState({
        kind: "error",
        error: "Couldn't reach the server — please try again.",
      });
    }
  }, [listingId]);

  // Ref indirection satisfies react-hooks/set-state-in-effect (the
  // loader sets state after its fetch resolves — the same pattern as the
  // page's initial load).
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  useEffect(() => {
    void loadRef.current();
  }, []);

  if (fetchState.kind === "loading") {
    // Nothing while the live read lands — a "checking…" flicker on every
    // card buys nothing.
    return null;
  }
  if (fetchState.kind === "gone") return null;
  if (fetchState.kind === "error") {
    return (
      <div className="mt-3">
        <p className="text-[11px] text-red-600 dark:text-red-400">
          {fetchState.error}
        </p>
        <button
          type="button"
          onClick={() => void loadRef.current()}
          className="mt-0.5 text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          Retry
        </button>
      </div>
    );
  }

  const { knowledge } = fetchState;
  const locked = knowledge.knowledgeLocked;
  if (knowledge.state === "none") {
    return locked ? (
      <p className="mt-3 text-xs text-zinc-600 dark:text-zinc-400">
        Installs without a knowledge base. Knowledge settings are locked.
      </p>
    ) : null;
  }

  const providerLabel = knowledge.requiresEmbeddingKey
    ? prettySlug(knowledge.provider ?? "")
    : null;
  return (
    <div className="mt-3 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-800">
      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
        {knowledge.state === "copied" ? (
          <>
            Includes a copy of the knowledge base{" "}
            <span className="font-medium text-zinc-700 dark:text-zinc-300">
              &ldquo;{knowledge.name}&rdquo;
            </span>
            {typeof knowledge.docCount === "number"
              ? ` (${knowledge.docCount} document${knowledge.docCount === 1 ? "" : "s"})`
              : ""}
            .
          </>
        ) : (
          <>
            Includes an empty knowledge base{" "}
            <span className="font-medium text-zinc-700 dark:text-zinc-300">
              &ldquo;{knowledge.name}&rdquo;
            </span>{" "}
            for your own documents.
          </>
        )}
      </p>
      {locked && (
        <p className="mt-1 text-[11px] text-zinc-600 dark:text-zinc-400">
          Read-only documents and knowledge settings.
        </p>
      )}
      {providerLabel && (
        <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
          Runs with your own {providerLabel} key.
        </p>
      )}
    </div>
  );
}

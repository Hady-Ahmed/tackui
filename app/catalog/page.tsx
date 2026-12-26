import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SAAS_MODE } from "@/lib/config/saas";
import { listCatalogSurface } from "@/lib/catalog/template-store";
import {
  attributionLine,
  type CatalogSurfaceEntry,
} from "@/lib/catalog/catalog.config";
import { getCurrentUser } from "@/lib/auth/context";
import { authRedirectHref } from "@/lib/auth/auth-redirect";
import { MarketingLayout } from "@/components/marketing-layout";
import { ExpandableText } from "@/components/expandable-text";

/**
 * Public agent catalog — the marketing-facing list of curated agents
 * (SaaS mode only; self-host redirects to /app, same as /pricing).
 *
 * This is the shareable surface: a link like tackui.app/catalog#slug
 * goes straight to that agent's card. Gated templates stay visible
 * with their tier badge. Qualitative copy: the free tier's daily run
 * number is never stated anywhere. The header subtitle and the
 * metadata description (kept byte-identical) defer to the per-card
 * requirement hints (#504) — a builder-origin listing needs the
 * installer's own model key, so "no config" would promise what the
 * cards below contradict.
 *
 * Builder-origin listings (#414) render with their author·org attribution
 * and the owned-copy framing. They carry NO knowledge preview here: the
 * preview is live (the detail route's source reads) and this page is a
 * server-rendered marketing surface — paying N×service reads per render
 * to preview install-time state pre-auth buys nothing; the in-app
 * /app/catalog card is the decision surface, and the install resolves the
 * truth at install time anyway.
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Agent Catalog — TackUI",
  description:
    "Ready-to-use agents, one click to add to your workspace. Cards show what they need to run.",
};

export default async function CatalogPage() {
  if (!SAAS_MODE) redirect("/app");

  const [user, templates] = await Promise.all([
    getCurrentUser(),
    listCatalogSurface(),
  ]);

  return (
    <MarketingLayout>
      <div className="py-16">
        <h1 className="text-center text-3xl font-semibold tracking-tight sm:text-4xl">
          The agent catalog
        </h1>
        <p className="mx-auto mt-2 max-w-xl text-center text-zinc-600 dark:text-zinc-400">
          Ready-to-use agents, one click to add to your workspace. Cards
          show what they need to run.
        </p>

        {templates.length === 0 ? (
          <p className="mt-12 text-center text-sm text-zinc-400">
            The catalog is launching soon — sign up to get started in the
            meantime.
          </p>
        ) : (
          <div className="mx-auto mt-12 grid max-w-3xl gap-5 sm:grid-cols-2">
            {templates.map((template) => (
              <PublicCatalogCard
                key={template.id}
                entry={template}
                signedIn={Boolean(user)}
              />
            ))}
          </div>
        )}

        <p className="mt-12 text-center text-sm text-zinc-500">
          Every agent runs on the AG-UI protocol — your workspace, your
          conversations.
        </p>
      </div>
    </MarketingLayout>
  );
}

/**
 * One public catalog card — the platform (managed-plugin) rendering with
 * the builder-origin variant alongside it. Builder cards (#414) show the
 * author·org attribution line where platform cards show a category, and
 * state the owned-copy deal plainly: installing an author's agent creates
 * YOUR copy — your credentials, your threads — while the recipe stays
 * the author's: the opposite of the managed-plugin model, and the
 * difference a browsing visitor must see.
 * No knowledge preview here (see the page docstring); attribution names
 * are server-derived (PublicBuilderCatalogListing), null-safe on cards.
 */
function PublicCatalogCard({
  entry,
  signedIn,
}: {
  entry: CatalogSurfaceEntry;
  signedIn: boolean;
}) {
  const isBuilder = entry.origin === "builder";
  const listingHref = `/app/catalog#${entry.slug}`;
  return (
    <div
      id={entry.slug}
      className="flex flex-col rounded-xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {entry.icon ? (
            <span className="text-2xl leading-none" aria-hidden="true">
              {entry.icon}
            </span>
          ) : (
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-blue-100 text-sm font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
              {entry.name.charAt(0).toUpperCase()}
            </span>
          )}
          <div className="min-w-0">
            <h2 className="font-medium text-zinc-900 dark:text-zinc-50">
              {entry.name}
            </h2>
            {entry.origin === "builder" ? (
              <p className="mt-0.5 text-xs text-zinc-400">
                {attributionLine(entry.authorName, entry.authorOrgName)}
              </p>
            ) : (
              entry.category && (
                <p className="mt-0.5 text-xs text-zinc-400">{entry.category}</p>
              )
            )}
          </div>
        </div>
        {entry.origin === "platform" && entry.requiredPlan && (
          <span className="shrink-0 rounded-full bg-blue-600 px-2 py-0.5 text-[11px] font-medium text-white">
            {entry.requiredPlan === "pro" ? "Pro" : "Team"}
          </span>
        )}
      </div>

      {/* Same clamp as the in-app catalog: tagline 2 / description 4
          lines, toggle on overflow only (the server renders the clamped
          <p>; hydration adds the toggle). mt-2 gives the bold tagline
          breathing room above the muted description. */}
      {entry.tagline && (
        <ExpandableText
          text={entry.tagline}
          lines={2}
          className="mt-3 text-sm font-medium text-zinc-700 dark:text-zinc-300"
        />
      )}
      {entry.description && (
        <ExpandableText
          text={entry.description}
          lines={4}
          className="mt-2 whitespace-pre-line text-sm text-zinc-500 dark:text-zinc-400"
        />
      )}

      <div className="mt-auto pt-4">
        {entry.origin === "platform" && entry.requiredPlan && (
          // Plain statement — no "free" promise on a gated card; the
          // plan gate is enforced in-app after signup (the 🔒 state +
          // upgrade dialog). This is installability info, not a usage
          // limit — usage limits never appear on cards; they surface on
          // the pricing page and in the run 402, not in the browsing UI.
          <p className="mb-3 text-xs text-zinc-400">
            {`Available on the ${
              entry.requiredPlan === "pro" ? "Pro" : "Team"
            } plan`}
          </p>
        )}
        {isBuilder && (
          // The owned-copy deal, stated where the install decision is
          // made — the card must distinguish this from the platform
          // model's managed-plugin framing.
          <p className="mb-3 text-xs text-zinc-400">
            Your copy uses your own API keys or tokens. The recipe stays the author&apos;s.
          </p>
        )}
        <Link
          href={signedIn ? listingHref : authRedirectHref("/signup", listingHref)}
          className={`block rounded-lg px-4 py-2 text-center text-sm font-medium transition-all active:scale-[0.98] ${
            signedIn
              ? "bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200"
              : "bg-blue-600 text-white hover:bg-blue-700"
          }`}
        >
          {/* Uniform signed-out CTA — per-card variations ("Try it free"
              vs "Get started") read as tier signals that don't exist. */}
          {signedIn ? "Open in TackUI" : "Get started"}
        </Link>
      </div>
    </div>
  );
}

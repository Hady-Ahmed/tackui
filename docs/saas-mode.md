# SaaS Mode & Billing

The hosted SaaS instance is the *same codebase* as the OSS self-host product,
gated by a single env var. There is no separate repo — all SaaS-only code
paths are inert when `SAAS_MODE` is unset.

If checkout cannot open, the upgrade dialog stays available for retry. The
checkout endpoint keeps its existing protection against duplicate attempts.

## Flags

`lib/config/saas.ts` — module-load consts:

- `SAAS_MODE` — set to `"true"` to enable the hosted mode.
- `BILLING_ENABLED` — `SAAS_MODE && STRIPE_SECRET_KEY`.
- `SSRF_GUARD_FORCE_ON` — `SAAS_MODE`, hard-locks the SSRF guard on (see
  [security.md](./security.md#ssrf-guard)).
- `SSRF_REJECTION_MESSAGE` — mode-aware SSRF rejection copy (see
  [security.md](./security.md#ssrf-guard)).

These are evaluated once at boot — env changes require a dev-server restart.

The full environment-variable reference lives in
[README.md](../README.md#environment-variables) and
[`.env.example`](../.env.example).

### Route layout

Root `app/page.tsx` is a SaaS-aware router — `SAAS_MODE` renders
`<Landing/>` (marketing), else redirects to `/app`. Chat lives at `/app` in
both modes. Auth pages (`/login`, `/signup`, …) stay at their paths.
`proxy.ts` makes `/`, `/catalog`, `/apps`, `/demo`, `/terms`, `/privacy`, `/pricing`,
and the generated branding images (`/apple-icon`, `/opengraph-image`, and
`/twitter-image`) public under SaaS mode. Self-host mode gates these routes.
`/api/billing/webhook`
is bypassed by the cookie gate + per-IP rate limit (Stripe calls
server-to-server, signature-verified).

From the hosted homepage, **Start chatting** opens `/app` for signed-in
visitors and signup for new visitors when Direct Chat is available. When
free chat is configured, the homepage explains that visitors can use their
own provider API key or start with the included free OpenRouter option. The
model access note and example providers appear above the Shop analyst demo.
The homepage lists supported database engines and knowledge base upload formats
and links to sample workflows for databases, knowledge bases, and apps.
The homepage, Pricing, Apps, Agent Catalog, Terms, and Privacy share a public
header, footer, and light and dark themes. Navigation links to Pricing when
billing is enabled. Terms and Privacy are in the footer. Homepage section
links scroll smoothly unless the visitor prefers reduced motion.
When the Apps catalog is configured, the app workflow shows example
integrations and a **Browse apps** link to the public, searchable catalog.
Selecting an app’s **Connect** action returns visitors to that app after
signup or sign-in. **Try the Mission demo** opens the sample Mission directly.

The signed-in account menu links to **Try the demo** and **TackUI home**
in hosted mode. The menu reads the deployment mode from `/api/auth/config`.

## Deploy to Railway after application CI

The opt-in [Deploy to Railway workflow](../.github/workflows/deploy-railway.yml)
waits for successful `CI` and `Python CI` push runs on the same `main` commit.
Railway's built-in [Wait for CI](https://docs.railway.com/deployments/github-autodeploys#wait-for-ci)
also counts Dependabot updates recorded against that commit. This workflow
uses the two named application workflows. Python CI runs for every push to
`main` so a later green commit can deploy AgentOS changes from an earlier
skipped rollout. Python CI stays path-filtered on PRs.

The gate deploys the commit GitHub tested while it is still the tip of `main`.
It compares each service with its own live revision, including sleeping
deployments that can wake up to serve traffic. Changes under
`agent-builder/` affect AgentOS. Changes outside that directory affect TackUI
and the Mission worker. If a service has no recorded live revision, the gate
deploys it. When AgentOS has changes, it must come online before TackUI and the
Mission worker can start their deployments. TackUI and the worker deploy in
parallel. The workflow waits for both rollouts to finish and reports any
failures. GitHub queues rollout jobs, and a rerun picks up work from the
current Railway deployments.

### Enable the workflow

1. In Railway, disable native GitHub autodeploys for `agent-builder`,
   `tackui`, and `mission-worker` while keeping each service linked to its
   GitHub source on `main`. Apply this as a settings-only change if you need
   to avoid an immediate redeploy. Leave unrelated staged changes for their
   own rollout.
2. In GitHub, create an environment named `railway-production`. Add a
   `RAILWAY_PROJECT_TOKEN` secret scoped to the production environment in
   Railway. Add the environment variables `RAILWAY_PROJECT_ID`,
   `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_AGENTOS_SERVICE_ID`,
   `RAILWAY_WEB_SERVICE_ID`, and `RAILWAY_WORKER_SERVICE_ID`. The workflow
   checks the token's environment and the service names before deploying.
3. Set the GitHub **repository** variable `RAILWAY_AUTODEPLOY_ENABLED` to
   `true` when ready. The next successful pair of CI runs on `main` triggers
   the workflow. To roll out the current `main` after enabling it, rerun its
   `CI` workflow once both application workflows have run on that commit.
   Clear the variable to pause future automated deployments.

This workflow requests code deployments through Railway's API. Apply staged
Railway changes and manage rollbacks separately in Railway.

## Billing (Stripe flat subscriptions, SaaS-only)

- `lib/billing/plans.ts` — plan definitions (Free/Pro/Team) +
  `getPlanLimits(plan)` (returns the unlimited sentinel for self-host) +
  `planIdFromPriceId` (maps a Stripe Price ID → plan; the dollar amounts
  live in Stripe, only the price IDs are env-configured) +
  `priceIdForPlan` + `defaultPlan` (free under SaaS mode, self-host
  otherwise — keyed on `SAAS_MODE`, not `BILLING_ENABLED`: a SaaS deploy
  without Stripe still puts every org on the Free plan). `SAAS_PLANS`
  exported for the pricing page.
- `lib/billing/stripe.ts` — Stripe SDK singleton (null when
  `!BILLING_ENABLED`). `getStripe()` + `getWebhookSecret()` (empty-string
  `STRIPE_WEBHOOK_SECRET` is treated as `null` — a blank secret would
  silently reject all webhook signatures → Stripe infinite-retry storm).
- `lib/billing/prices.ts` — display amounts for the current Checkout prices.
  Price lookups are cached for one minute per plan and configured ID. The
  pricing page and upgrade dialog show the amount and billing period from
  Stripe, including the per-seat unit for Team. If a price cannot be fetched
  or displayed, the UI says “See price at checkout.” Existing subscribers
  can see their own rate in Manage billing.
- `lib/billing/subscription-store.ts` — async CRUD on the `subscriptions`
  table (zod-validated, `pg.Pool`-backed, mirrors `agent-store.ts`):
  `getSubscription`, `getOrgPlan` (stored plan or default),
  `upsertSubscription` (the webhook is the sole writer), `deleteSubscription`
  (downgrade to free), `getOrgIdByCustomerId` (resolve org from a Stripe
  customer id), `userHasTeamPlan` (checks if a user belongs to any Team-plan
  org), `getMembershipLimit` (seat cap for better-auth's `membershipLimit`).
- `lib/billing/checkout.ts` — `createCheckoutSession` uses Checkout for a new
  subscription and carries `orgId` in its metadata. Repeating the same plan
  and seat count resumes an open Checkout, including after a card decline
  or a return from Stripe. Choosing a different plan or seat count expires
  the previous link before creating another. If payment completes first,
  wait for the plan to update or use Manage subscription. An active or trialing
  Pro subscription moves to the Team price and seat count in Stripe's
  `subscription_update_confirm` flow. Stripe shows the invoice preview and
  applies the confirmed change to the existing subscription. Team requires
  at least two seats. `createPortalSession` opens the standard billing portal.

Routes:

- `app/api/billing/checkout/route.ts` — POST (auth + `canManageAgents`)
  → Checkout URL or the existing subscription's confirmation URL.
- `app/api/billing/portal/route.ts` — POST (auth + `canManageAgents`)
  → Customer Portal URL.
  Both actions use the session's active workspace and return 409 when an
  `X-Workspace-Id` header names a different workspace.
- `app/api/billing/webhook/route.ts` — POST (no auth — signature-verified).
  Handles `checkout.session.completed` (upsert from metadata),
  `customer.subscription.updated`/`created` (retrieve the current Subscription
  from Stripe, including period-end on the subscription item),
  `customer.subscription.deleted` (delete the
  workspace's matching customer and subscription row → free). A delayed
  cancellation leaves any replacement subscription in place. Concurrent
  deliveries for the same subscription are serialized within a web process.
  A delayed update reads the current price, seats, and status from Stripe.
  Returns 500 on transient Stripe or database errors so Stripe retries.
  The handler cross-checks `sub.metadata.orgId`
  against `getOrgIdByCustomerId` and drops mismatches (defense against
  Stripe-account compromise re-attributing subscriptions).
- `app/api/billing/subscription/route.ts` — GET (auth) → current plan +
  limits for the workspace switcher and plan-gated controls.
- `app/api/billing/prices/route.ts` — GET (auth) → display prices for offers
  in the upgrade dialog.
- `components/upgrade-dialog.tsx` — plan upgrade modal (Pro/Team options,
  Team seats input min 2) → POST `/api/billing/checkout` → Stripe.
  Shows which workspace is being upgraded + a tip suggesting creating a
  separate team workspace first if upgrading a personal one. Checkout
  success redirects back to `/app?upgraded=<plan>&workspace=<id>`. The
  banner (`components/upgraded-banner.tsx`) shows the requested plan is
  activating until `/api/org` confirms the workspace's effective plan. It
  checks for up to 30 seconds, updates the workspace switcher as the plan
  changes, and offers **Check again** if activation takes longer. Dismissing
  clears the checkout parameters. Cancelling the checkout
  instead returns to `/app?upgrade_cancelled=1`, where a sibling banner
  (`components/checkout-cancelled-banner.tsx`) reassures the user they
  haven't been charged and can upgrade anytime — same strip-on-dismiss
  behaviour, rendered through the same notice stack.
- Migration `0004_subscriptions.sql` — `subscriptions` table (`org_id` PK,
  `plan`/`status`/`seats`/`current_period_end`, indexes on Stripe IDs).
- Migration `0038_checkout_attempts.sql` — one Checkout attempt per workspace.
  The app commits the attempt and its request before calling Stripe and uses
  the attempt ID as both the Stripe client reference and part of the API
  idempotency key. Renamed accounts and retries from another app process reuse
  the stored request. Stripe's current status determines whether a link can
  be reused or replaced.
- Client hooks: `lib/billing/use-billing.ts` (`useBilling()` — one fetch per
  page load, cached in module state), `use-orgs.ts` (`useOrgs()` — one
  fetch per page load, cached in module state, `refresh()` for
  post-mutation reloads — + `resetOrgsCache()`), `use-invitations.ts`
  (pending-invite badge via the better-auth client +
  `resetInvitationsCache()`).

### Deploy and recover Checkout tracking

Before deploying Checkout tracking, expire any still-open first-purchase
sessions created by the older version. Those links were issued without a
tracked attempt. Roll out migration `0038` with the web app before reopening
billing traffic. Review any already duplicated subscriptions in Stripe.

If a workspace gets a support message about an unverified prior Checkout,
use the `checkout_attempts` row to find the session in Stripe by the workspace
metadata and the attempt ID under Client reference ID. The app stops
replaying an unknown creation outcome before Stripe can discard its
idempotency key. Record the verified session ID against that attempt if one
exists. Clear an unresolved attempt only after confirming that no session or
subscription from it can still be paid or activated.

### Configure Pro-to-Team upgrades

In Stripe, create a dedicated Customer Portal configuration. Enable payment
method updates and subscription price and quantity updates. Include the
configured Team price in the allowed products and choose the proration policy
for your deployment. Set `STRIPE_PORTAL_UPGRADE_CONFIGURATION_ID` to that
configuration's ID. Keep the default portal configuration for billing
management. Existing subscriptions that need payment attention can be
managed there before upgrading. See [Stripe's confirmation flow](https://docs.stripe.com/customer-management/portal-deep-links#subscription-update-confirm).

### Replace a Price while keeping existing subscriptions

Create the replacement recurring Price on the same Stripe product. Before
switching `STRIPE_PRICE_PRO` or `STRIPE_PRICE_TEAM`, put the outgoing ID in
`STRIPE_LEGACY_PRICE_PRO_IDS` or `STRIPE_LEGACY_PRICE_TEAM_IDS` on the web
service. Each legacy variable accepts a comma-separated list. Retain the
older IDs for as long as existing subscriptions use them, and list each ID
under its own plan. The current checkout Price IDs take precedence if an ID
also appears in a legacy list. A legacy ID listed under both plans has no
paid-plan mapping.

The webhook uses the legacy IDs to preserve a subscriber's plan when Stripe
sends a subscription update. An eligible Pro subscription on an older Price
can still upgrade to the current Team Price. New purchases use the current
Price IDs and existing subscriptions keep their Stripe rate unless explicitly
changed. When replacing the Team Price, add the new Price to the relevant
Portal configurations and retain any Price still needed for existing seat
management. The public pricing page and upgrade dialog pick up the new
amounts from the configured Price IDs. See [Stripe's price management guide](https://docs.stripe.com/products-prices/manage-prices#create-a-price).

## Plan enforcement (SaaS-only)

`lib/plans/enforcement.ts` — every function short-circuits to
"unlimited/allowed" when `!SAAS_MODE`:

- `getEnforcementLimits(orgId)` — returns `{ plan, limits }`. Self-host
  returns the unlimited sentinel without a DB call.
- **Payment status gates limits:** `getOrgPlan`
  (lib/billing/subscription-store.ts) reads the subscription's Stripe
  status — only `active`/`trialing` keep their plan; a lapsed status
  (`past_due`, `unpaid`, `canceled`, `incomplete_expired` …) reads as
  **free**. The plan column alone is not authorization: a dunning org must
  not ride paid enforcement (agent caps, concurrent runs, quotas) until the
  subscription is fixed. The workspace switcher and member settings use the same
  effective limits. The subscription API preserves the Stripe plan and status
  for billing management.
- `checkAgentCountLimit(orgId)` — POST `/api/agents` rejects (402) when
  the org is at its plan's agent cap (free ≤ 3). Pro/team unlimited.
  Builder-agent creates (`POST /api/agents/builder`) count against the
  same cap. When billing is disabled, the error tells users to free an
  agent slot and the builder leaves them on the form.
- `checkMemberCountLimit(orgId, currentCount)` — invite path rejects
  (402) when at the seat cap. The Better Auth membership gate allows
  purchased Team seats for active or trialing subscriptions. The cap is
  one for other SaaS workspaces, even if billing is disabled. Existing
  members keep their access after a downgrade.
- **`platformDailyQuota`** — per-user rolling-24h cap on
  *platform-key* agent runs: runs where tackui does not deliver the
  runner's own key (a platform-tier model or a tool's platform fallback
  serves the dependency). BYOK runs are exempt — they cost the platform
  ~nothing. Enforced by the builder run gate
  (`checkBuilderRunGate`, 402 `PLATFORM_QUOTA_EXCEEDED` with a reset
  countdown) via `lib/ratelimit`'s sliding-window counter. Values:
  free = 50, pro = 2000, team = 2000, self-host = `null` (unlimited —
  the operator pays the platform key bill themselves; the check
  short-circuits entirely). This is the only SaaS-only check in the
  builder run gate: requirement 402s (missing keys/connectors) apply in
  both modes. See
  [agent-builder.md](./agent-builder.md#platform-key-quota--libratelimitplatform-quotats).
- `checkCanCreateOrg(orgId)` — always returns null (allowed). Workspace
  creation is free and unrestricted (Vercel/GitHub model): a Free
  workspace has 3 agents max, 1 member, no invites — harmless. The Team
  invitation hook and `membershipLimit` check whether the workspace can
  invite and admit another member.

The rate-limit middleware (`lib/ratelimit/middleware.ts`) accepts an
optional `opts.max` override so the copilotkit route can feed plan-derived
`runsPerMinute` + `concurrentRuns` caps (free=10/min+1, pro=20/min+3,
team=20/min+5). The copilotkit route fetches `getEnforcementLimits` under
SaaS mode and passes the overrides; under self-host the static `LIMITS`
presets apply unchanged.

Catalog agents additionally carry per-template gates — `required_plan` +
daily quotas, enforced at install AND run time. See
[catalog.md](./catalog.md#monetization-gates-saas-only--short-circuit-on-saas_mode).

### Server-side org gates (better-auth `organization` plugin, wired in
`lib/auth/auth.ts`)

`allowUserToCreateOrganization` (always true — workspace creation is free;
the personal org auto-created on signup goes through the session hook, NOT
this gate, so signup always works) + `membershipLimit` (per-org seat cap:
free/pro = 1, team = `subscription.seats`) + `sendInvitationEmail`
(env-gated — sends an invitation email via Resend when configured,
no-op otherwise; the invitee discovers the invite via the
pending-invitations badge in the account menu). These enforce at the API
layer so direct calls can't bypass the plan.

`EMAIL_ENABLED` — that gate — is a derived constant, not a settable env
var: `lib/email/client.ts` computes it at module load as
`!!process.env.RESEND_API_KEY` (evaluated once at boot like the flags
above). Its effective values: `true` only when `RESEND_API_KEY` is set
(the Resend client is constructed; invite, verification, and
password-reset emails send), `false` otherwise (every send is a silent
no-op). Setting `EMAIL_ENABLED` directly does nothing — email turns on by
setting `RESEND_API_KEY` + `EMAIL_FROM`. Behavior details:
[auth-and-orgs.md](./auth-and-orgs.md#email-verification--password-reset).

## Marketing + legal pages (SaaS-only)

- `components/marketing-layout.tsx` — shared, session-aware header and
  footer for the catalog, pricing, and legal pages.
- `components/landing.tsx` and `components/landing.module.css` — hosted
  homepage with its own light and dark palettes, session-aware links, a
  sample agent conversation showing a sales question and its query result,
  a sample Mission timeline, and links to the builder demo, agent catalog,
  or AG-UI connection guide. Direct Chat and its free option are shown when
  configured. The homepage lists examples of supported model providers,
  including Azure. The model picker shows the models enabled on the
  deployment.
  The Shop analyst types the question, shows a brief thinking state, and
  reveals its answer and chart. The chart waits until it scrolls into view.
  As visitors scroll, workflow rows and agent paths enter together with
  their content, the Mission timeline arrives as a panel, and the closing
  band's tint wipes in. Headings and actions stay in place. With reduced
  motion enabled, the page renders directly in its final state.
  Provider marks are bundled locally from [Lobe Icons 1.107.0](https://github.com/lobehub/lobe-icons)
  with the MIT notice in `components/provider-logos/LICENSE.txt`.
  The sample Mission link is available wherever the public demo is enabled.
- `app/pricing/page.tsx` — Free/Pro/Team tier cards. The dollar amounts
  live in Stripe; the page shows feature gates only. Session-aware buttons
  ("Go to app" for signed-in users). Redirects to `/app` when
  `!BILLING_ENABLED`.
- `app/apps/page.tsx` — public [Apps catalog](apps.md), with live search over
  the same managed OAuth apps used in the workspace. Signed-in visitors and
  self-hosted deployments use `/app/apps`.
- `app/demo/page.tsx` — [Sample shop demo](sample-shop-demo.md), accessible
  from **Try the demo** with no sign-in. Redirects to `/app` when `!SAAS_MODE`.
- `app/terms/page.tsx` + `app/privacy/page.tsx` — ToS + Privacy (SaaS
  data practices: Stripe, Resend, Better Auth, Sentry). Wrapped in
  `MarketingLayout`. Redirect to `/app` when `!SAAS_MODE`.
- The public SaaS pages (`/`, `/catalog`, `/apps`, `/demo`, `/terms`, `/privacy`, `/pricing`)
  use `export const dynamic = "force-dynamic"` — they read `SAAS_MODE`/
  `BILLING_ENABLED` at request time (not baked at build time).
- `components/cookie-notice.tsx` — minimal EU cookie notice, rendered in
  the root layout only under SaaS mode, dismissible (localStorage).
  Renders through the shared notice stack (`components/notice-stack.tsx`,
  #512), so it never overlaps another live viewport notice — e.g. the
  post-checkout `?upgraded=` banner on a first-session checkout return.
  On the homepage the notice sits at the bottom of the viewport so the
  top navigation remains visible.
  The shared notice band starts below the chat header on phones, with
  the sidebar and its backdrop above it. The composer keeps the bottom
  of the viewport.

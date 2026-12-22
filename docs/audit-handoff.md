# Application audit handoff

This pass started from merge `2fcc5ab` and uses the local branch
`codex/tackui-audit`. Individual commits cover Compose, workspace access,
invitations, knowledge storage, billing, and mobile navigation.

## System boundaries

- Next.js owns authentication, workspace membership, the agent registry,
  catalog, connection grants, entitlement checks, and conversation history.
  It sends streams through CopilotKit and persists AG-UI events in the app
  Postgres database.
- AgentOS has its own Postgres database. It owns component versions, provider
  execution, MCP sessions, and pgvector corpora. Web requests deliver the
  current runner's credentials for the duration of each run.
- The Mission worker shares app Postgres with the web process. It leases due
  work, revalidates the launcher and agent, runs a bounded AgentOS cycle, and
  reconciles its reports. Artifacts use private object storage.
- Stripe owns the actual subscription. The locally stored row drives TackUI's
  plan checks and updates through the verified webhook. The sandbox upgrade
  retained the same subscription and changed its price and seat quantity.

## Verified in this pass

| Surface | Verification |
| --- | --- |
| Accounts and workspaces | Fresh signup, a fresh-session sign-in, and retained agents and conversations. The browser suite checks verification and reset through the local mail catcher, invitations and workspace switching across two accounts, private conversations, and access removal on an already signed-in member. |
| Builder and chat | Built an agent from an empty catalog setup and checked the missing-key guidance. Connected and chatted with a loopback AG-UI agent. After a failed backend request, the same conversation accepted a new turn and replayed the recovered history after reload. A real OpenAI `gpt-4o-mini` run retrieved a phrase from a document embedded through OpenAI and called the built-in calculator. A second run called a read-only local Streamable HTTP MCP server. |
| Knowledge and catalog | Created and populated a knowledge base at phone width. Published the builder agent and installed it in a separate account. The install got a usable agent and an empty corpus with document sharing off. |
| Connection lifecycle | Used a loopback Etsy OAuth fixture from the phone-size browser. TackUI exchanged the authorization code, refreshed a near-expiry token, preserved the connection on reload, and disconnected it. |
| Conversation and settings | Reopened and renamed a stored chat, verified the theme survives reload, and checked the phone composer without document scrolling. Saved, replaced, and removed the disposable model credential. |
| Missions | The full-stack Chromium journey exercised a scheduled Mission, duplicate webhook delivery, guarded Etsy approval, recovery after an uncertain write, takeover, and hand-back. It used the production worker bundle and local model and Etsy fixtures. |
| Stripe | Started with one active sandbox Pro subscription, chose three Team seats in TackUI, and confirmed on Stripe's hosted page. Stripe reported one subscription total with the same ID, `active` status, the Team price, and quantity three. Relayed a signed sandbox snapshot to the localhost webhook and checked that TackUI showed Team with three seats. The temporary subscription was canceled and its dedicated portal configuration deactivated after verification. |
| SaaS limits | With Stripe disabled, a Free workspace could build up to its three-agent cap. The fourth attempt stayed on the form with a way to make room. The same workspace could not send an invitation while its single seat was occupied. |
| Delivery | Built the web app, worker, and local Docker image. Eight browser smoke tests passed against the packaged image. Validated both resolved Compose configurations and confirmed the app and worker share the source-built image. The Docker context test confirmed the AgentOS directory was excluded. |

In a follow-up, a Cloudflare Quick Tunnel routed actual Stripe sandbox webhooks
to the standalone build backed by disposable local Postgres. Stripe API changes
created an active Pro subscription, updated the same subscription to Team with
three seats, and canceled it. The app's entitlement row matched each change,
and Stripe listed exactly one active subscription after the update. The test
endpoint and customer were removed and the test subscription canceled. A
phone-sized Chromium session also signed in through the tunnel, opened the chat
composer without document scrolling, and stayed signed in on reload.
The project owner repeated the composer check on a physical phone and confirmed
that the typing box and send control stayed above the keyboard, Return inserted
a newline, and dismissing the keyboard returned the composer to its usual position.

The Checkout follow-up exercised two TackUI processes against one local
Postgres and Stripe sandbox. Concurrent and sequential requests reused one
Checkout, including after simulating a lost local session-ID write. Changing
the selection expired the old link. In a separate sandbox Billing API test,
Stripe declined the same invoice twice. TackUI received the signed incomplete
subscription event and blocked a second purchase. A valid payment activated
the same Team subscription with three seats and TackUI received the signed
update. A later browser test used Stripe's hosted sandbox Checkout. Stripe
displayed a card decline, then accepted a different test card in the same
session. Stripe showed one active Pro subscription, and the signed webhook
updated the disposable TackUI workspace to active Pro with one seat.

The local restore drill copied two PostgreSQL 16 databases and private
artifact bytes into empty targets. The restored stack retained an authenticated
session and accepted a fresh sign-in. It reopened a conversation, used the
restored encrypted model credential for a new turn, and retained a knowledge
attachment and its vectors. An owner's artifact download matched its original
checksum and anonymous access was denied. The worker completed a new Mission
and saved a new artifact to the restored bucket. See the
[backup and restore procedure](./backup-and-restore.md).

The release follow-up booted a disposable Compose stack with Missions off and
on. The default app port was published on loopback, the unconfigured worker
stayed idle, and the configured worker reached its claim loop with zero
restarts. The image smoke test now starts both processes from the packaged
image. Network-facing self-hosters can opt in with `APP_BIND_HOST` after
enabling auth.

Two packaged web processes shared a test workspace with one Team seat left.
One invitee joined, the other invitation stayed pending, and it succeeded
after adding a seat. The test used a one-connection main pool per process to
exercise the separate admission-lock pool. The billing response now keeps the
Stripe plan and status for recovery while exposing effective limits. A past-due
Team workspace showed the subscription recovery message in the packaged app.

Against the real local app and AgentOS, an invalid combined catalog save
left both catalogs unchanged. A dropped response after a valid combined save
left both updates visible on reload. The app confirmed an agent create after a
10-second response timeout, and an installed catalog agent retained the
expected config and sync stamp after a dropped publish response. A repeat
sync returned a no-op. Hosted Stripe Checkout still opened without card inputs
in both Chromium and Firefox, so the browser payment sequence remains open.
The packaged app also rendered the first chunk of a delayed AG-UI reply on a
phone-sized viewport before the stream finished. A long reply scrolled in
the conversation pane and the composer stayed inside the viewport.

The final branch passed lint, TypeScript, 3,369 Vitest tests, 401 AgentOS tests,
26 desktop browser tests, the full-stack Mission journey, and eight packaged
browser smoke tests. The Alpine app and worker passed the image boot check.
The database and browser suites used disposable services and test accounts.

## Local OIDC smoke test

The browser smoke passed in a separate worktree based on `main` at `fa58341`
with the OIDC-only button fix. TackUI ran in self-hosted mode with auth enabled
on `127.0.0.1:3317`, Keycloak 26.8.4 on `127.0.0.1:8817`, and Postgres 16
on `127.0.0.1:5547`. The database started without users or workspaces. Google
and GitHub were unconfigured throughout the check.

- **First sign-in.** Chromium opened `/app`, followed the redirect to sign-in,
  and used **Continue with SSO**. After the Keycloak callback, TackUI created
  a personal workspace with the test user as its sole owner and made it active.
- **Sign-out.** TackUI removed the local session and Keycloak displayed
  **You are logged out**. Visiting `/app` again required sign-in.
- **Fresh sign-in.** A new Chromium browser context prompted for the test
  user's Keycloak credentials. The new TackUI session had the same user ID
  and active workspace ID. Postgres held one user, one OIDC account, one
  workspace, one owner membership, and one active session.

The disposable services and database were removed after the run.

For a rerun, create a disposable Keycloak realm and a test user with a
verified email, a name, and a permanent test password. Use an OpenID Connect
client with client authentication and Standard flow enabled. Register
`http://127.0.0.1:3317/api/auth/callback/oidc` as its exact valid redirect URI.
Keep the scheme, host, and port identical in the browser, `BETTER_AUTH_URL`,
and the registered callback. Set `OIDC_ISSUER` to the realm URL
(`http://127.0.0.1:8817/realms/tackui-oidc-smoke` in this run), reachable by
TackUI and the browser. Supply the client ID and secret, a disposable
`DATABASE_URL`, `BETTER_AUTH_SECRET`, and `DB_ENCRYPTION_KEY`. Set
`AUTH_DISABLED=false` and `SAAS_MODE=false`. Start or restart TackUI with
`npm run dev -- --hostname 127.0.0.1 --port 3317` after setting the environment.
Use a fresh browser context for the second sign-in so Keycloak has to
authenticate again. [Keycloak Docker setup](https://www.keycloak.org/getting-started/getting-started-docker)

## Before production rollout

1. **Confirm network isolation for tenant-selected endpoints.** The web
   process validates URLs and checks redirect destinations. AgentOS resolves
   registered MCP URLs for execution. Require private-network egress controls
   for tenant traffic in both services and verify those controls in the
   deployment. See the [OWASP SSRF prevention guide](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).
2. **Verify deployed billing.** At rollout,
   verify the deployed webhook and portal return origin, and set
   `STRIPE_PORTAL_UPGRADE_CONFIGURATION_ID` to the deployment's dedicated
   configuration. Expire any open links issued before Checkout tracking,
   reconcile any existing duplicate subscriptions, and check that a genuine
   live billing event updates the production workspace.
3. **Deploy the app, worker, and AgentOS together.** The new combined catalog
   save needs the updated AgentOS to be atomic. Use the same app and worker
   image. Run the app boot migrations and confirm the worker has reached its
   claim loop before launching a test Mission.
4. **Verify recovery with the deployment's own backup services.** The local
   PostgreSQL and object store restore drill passed. Record and verify the
   backup and recovery process for the hosted database and bucket, including
   Stripe reconciliation before reopening purchases from a restored backup.
5. **Run the deployments' external integrations.** Google, GitHub, OIDC,
   live Resend, live Etsy, and the production artifact bucket were outside
   this pass. Check long conversations and streamed replies on real devices.
6. **Use a single web replica until shared coordination is verified.** Rate limits,
   thread replay caches, live stream bridges, and some multi-store and
   webhook locks live in the web process. Review shared coordination for
   multiple replicas before scaling. The tested write-recovery paths confirm
   known remote commits; an outage that prevents read-back still relies on
   compensating writes.

The stock browser harness can reproduce the app and Mission journeys
without provider credentials. Concurrent runs need distinct service ports
and Playwright output directories. See [the E2E guide](./e2e.md) and
[Stripe configuration](./saas-mode.md#configure-pro-to-team-upgrades).

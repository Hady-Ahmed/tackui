# TackUI

<p align="center">
  <a href="https://tackui.com">
    <img src="docs/images/demo.gif" alt="TackUI — adding an agent and streaming a chat with tool calls" width="820">
  </a>
</p>

A unified frontend for custom agents speaking the [AG-UI protocol](https://docs.ag-ui.com). Built on [CopilotKit](https://copilotkit.ai) with a pluggable agent registry — add any AG-UI-compatible backend with zero UI code changes.

**[🌐 Try the hosted version → tackui.com](https://tackui.com)** · [Quick start](#quick-start) · [Supported backends](#supported-backends) · [Report an issue](https://github.com/Hady-Ahmed/tackui/issues)

[![License: Elastic-2.0](https://img.shields.io/badge/license-Elastic--2.0-blue.svg)](LICENSE)
[![CI](https://github.com/Hady-Ahmed/tackui/actions/workflows/ci.yml/badge.svg)](https://github.com/Hady-Ahmed/tackui/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Hady-Ahmed/tackui?include_prereleases)](https://github.com/Hady-Ahmed/tackui/releases)
[![Docker Image](https://img.shields.io/badge/docker-ghcr.io-2496ED?logo=docker&logoColor=white)](https://ghcr.io/hady-ahmed/tackui)

## Features

- **Streaming chat** — token streaming, multi-turn conversations, cancel/resume
- **Multi-agent switching** — per-agent conversation threads with sidebar picker
- **Human-in-the-loop interrupts** — approve/deny cards for agent actions
- **Tool-call visualization** — inline activity rows: rendered markdown, result tables, key-value arguments, copy button, error detection, escaped-result decoding
- **Conversation persistence** — Postgres-backed threads with inline rename and delete
- **Dynamic agent registry** — add, edit, and remove agents via the admin UI with no restart
- **Missions** — background work with a Mission-owned model, schedule, selected tools, approvals, artifacts, and optional email updates
- **Test connection** — server-side reachability probe with sidebar status indicators
- **Collapsible sidebar** — icon-only mode with smooth transition, persists across reloads
- **Authentication** — email/password, Google, GitHub, and OIDC SSO (Keycloak, Authentik, Okta, Entra, etc.)
- **Organizations** — every user gets a personal workspace on signup; agents are scoped to the workspace (shared among members)
- **Roles & user management** — admin/member roles, first user is admin, ban/unban, set roles
- **Per-user scoping** — each user only sees their own conversations within their active workspace
- **Email verification + password reset** — optional, via Resend. When enabled, accounts require email verification before sign-in.
- **Solo mode** — `AUTH_DISABLED=true` skips login entirely for single-user deployments
- **Rate limiting** — two-layer (per-IP flood protection + per-user route limits) with concurrent SSE stream caps
- **Error tracking** — optional Sentry integration (no-op when DSN is not set)
- **Light/dark mode** — toggle in the sidebar footer; defaults to system preference, then remembers your choice

## Quick Start

> A hosted instance is available at [tackui.com](https://tackui.com).

### Option A: Prebuilt web app and worker

Clone the repository so Compose has the AgentOS build context. Generate the
shared secret once for a fresh checkout and save it in the Compose `.env`
file. Reuse that file on subsequent starts.

```bash
git clone https://github.com/Hady-Ahmed/tackui.git
cd tackui
(umask 077 && printf 'AGENTOS_JWT_SECRET=%s\n' "$(openssl rand -hex 32)" > .env)
docker compose up -d
```

Compose pulls the web app and worker from GHCR and builds AgentOS from
`agent-builder/`. To update later, check out the matching release source and
run `docker compose pull --ignore-buildable && docker compose up -d --build`.

Client monitoring variables are baked into the web image. See
[Build-time vs runtime](#build-time-vs-runtime-environment-variables) to
enable them.

### Option B: Build from source (development / patches)

Follow the clone and secret setup in Option A, then run:

```bash
docker compose -f docker-compose.dev.yml up --build
```

This uses the same service configuration, with the web app and worker
running the same locally built image. AgentOS uses a separate build context
and its local environment files and virtual environment stay out of the
web image build.

Either way, open [http://localhost:3000](http://localhost:3000). Postgres,
migrations, and the app start automatically. The app listens on loopback
with auth disabled by default.
See [Self-hosting](#self-hosting-with-docker) to enable it.

### Option C: Manual setup

```bash
git clone https://github.com/Hady-Ahmed/tackui.git
cd tackui
npm install
```

You'll need a Postgres database. The fastest way to get one running locally:

```bash
docker run --name pg -e POSTGRES_PASSWORD=postgres -p 5432:5432 -d postgres:16
```

Create a `.env.local` file:

```bash
# Required
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
BETTER_AUTH_SECRET=<generate with: openssl rand -hex 32>
BETTER_AUTH_URL=http://localhost:3000
DB_ENCRYPTION_KEY=<generate a separate value with: openssl rand -hex 32>

# Optional: skip login entirely (solo mode)
# AUTH_DISABLED=true
```

Migrations run automatically on boot (via `instrumentation.ts`) — no manual
step needed. This applies to both Docker and `npm run dev`.

To run migrations standalone without starting the dev server:

```bash
npm run migrate
```

The first user to sign up becomes the admin.

> **Env changes require a restart.** Next.js reads `.env.local` at boot and does not hot-reload env vars. After editing `.env.local`, stop the dev server (`Ctrl+C`) and run `npm run dev` again.

> **No agents configured?** Click the **+** icon next to "Agents" in the chat sidebar (or visit `/agents`) to add your first agent backend. The + icon is visible to every signed-in user — agents built through the agent builder are member-accessible; only the connect-your-own-backend form is admin-only.

## Self-hosting with Docker

The bundled `docker-compose.yml` runs the app + Postgres + the agent
builder (with its own separate Postgres) with one command. Migrations run
automatically on boot (via `instrumentation.ts`) — no manual step needed.
The builder is part of the default stack and reachable only from inside
the compose network — the app is the sole host-facing interface.

### Solo mode (default)

```bash
docker compose up
```

Auth is disabled (`AUTH_DISABLED=true`). Everyone is the admin. Good for
local dev, trying the app, or single-user self-hosted deployments.

### With auth enabled

Add these values to the Compose `.env` file created during Quick Start.
Generate each secret independently with `openssl rand -hex 32` and keep
the values when you restart or update. Set `BETTER_AUTH_URL` to the origin
users will actually visit.

```dotenv
AUTH_DISABLED=false
BETTER_AUTH_SECRET=<generated secret>
BETTER_AUTH_URL=http://localhost:3000
DB_ENCRYPTION_KEY=<generated encryption key>
```

Run `docker compose up -d`. The first user to sign up becomes the admin.
Set the provider variables under [Authentication](#authentication) to
enable social login.

### Network access

Both Compose files bind to `127.0.0.1` by default. When upgrading a stack
that intentionally accepts connections from other devices, set
`APP_BIND_HOST=0.0.0.0` or a specific host interface address in its Compose
`.env` file. Enable auth before opening the port and set `BETTER_AUTH_URL`
to the browser-facing origin. A reverse proxy on the same Docker network can
reach `http://app:3000` independently of the host port binding.

### Data persistence

Compose persists app Postgres data in `pg_data`, AgentOS Postgres data in
`pg_data_builder`, and Mission artifacts in `minio_data`. Keep all three
volumes and the corresponding secrets when backing up a full deployment.
See the [backup and restore procedure](docs/backup-and-restore.md) to rehearse
recovery into a separate stack.

### Updating

Prebuilt image (default):

```bash
docker compose pull --ignore-buildable && docker compose up -d --build
```

From source:

```bash
git pull
docker compose -f docker-compose.dev.yml up --build
```

The app re-runs migrations on boot — new schema changes apply automatically.

### Custom port

```bash
APP_PORT=8080 docker compose up
# → http://localhost:8080
```

### Build-time vs runtime environment variables

Next.js inlines any variable prefixed with `NEXT_PUBLIC_` into the client JavaScript bundle **at build time**. These cannot be supplied at runtime — once `next build` (or `docker build`) runs, the value is frozen in the generated `.next/static/chunks/*.js` files.

This matters when deploying via Docker. The prebuilt image (`docker-compose.yml`) ships with client-side Sentry and Umami analytics **disabled** — there is no way to inject `NEXT_PUBLIC_*` variables into it at runtime. To bake your own, build from source with `docker-compose.dev.yml`, which passes `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE`, `NEXT_PUBLIC_UMAMI_URL`, and `NEXT_PUBLIC_UMAMI_WEBSITE_ID` as **build args**. Supply them in your shell before building:

```bash
NEXT_PUBLIC_SENTRY_DSN=https://...@o123.ingest.sentry.io/456 \
NEXT_PUBLIC_UMAMI_URL=https://analytics.yourdomain.com \
NEXT_PUBLIC_UMAMI_WEBSITE_ID=your-website-id \
docker compose -f docker-compose.dev.yml up --build
```

Without them, client-side Sentry and Umami silently stay a no-op (`instrumentation-client.ts` guards on `SENTRY_DSN` presence; `app/layout.tsx` guards on both `UMAMI_URL` and `UMAMI_WEBSITE_ID` presence). Server-side Sentry (`SENTRY_DSN`, no prefix) is a runtime variable and can be changed with a container restart — no rebuild needed.

All other environment variables (`DATABASE_URL`, `BETTER_AUTH_SECRET`, OAuth credentials, etc.) are runtime-only and can be rotated without rebuilding the image.

## Authentication

Auth is powered by [Better Auth](https://better-auth.com) with a Postgres adapter (same database as agents and conversations).

### Login methods

All login methods are optional and self-configuring — the login UI only shows providers that have env vars set.

| Method | Env vars | Setup |
| --- | --- | --- |
| Email/password | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` | Always enabled |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | [Google Cloud Console](https://console.cloud.google.com/apis/credentials) |
| GitHub | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | [GitHub Developer Settings](https://github.com/settings/developers) |
| OIDC SSO | `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ISSUER` | Your IdP (Keycloak, Authentik, Okta, Entra, etc.) |

OAuth callback URLs follow the pattern `{BETTER_AUTH_URL}/api/auth/callback/{providerId}`:
- Google → `http://localhost:3000/api/auth/callback/google`
- GitHub → `http://localhost:3000/api/auth/callback/github`
- OIDC → `http://localhost:3000/api/auth/callback/oidc`

### Roles

- **Platform admin** manages the global catalog and user accounts in
  `/admin`. The first user to sign up becomes a platform admin.
- **Workspace owner or admin** manages agents and MCP connectors for their
  active workspace, including connecting existing AG-UI backends.
- **Workspace member** can use the workspace's agents, manage their own
  conversations, and build and edit agents they authored.

Use the **Users** tab in `/admin` to change platform roles or ban a user.
Confirm the change after checking the account name and its effect. To
bootstrap a platform admin before the UI is accessible,
run `npm run create-admin <email> <password> [name]`.

### Account linking

If a user signs up with email/password and later logs in via a social provider (or vice versa) using the same email, the accounts are automatically linked. The user can then log in with either method.

### Solo / no-auth mode

Set `AUTH_DISABLED=true` to skip login entirely. Everyone is treated as the single admin. Useful for local dev or single-user self-hosted deployments where auth is unnecessary.

### Email verification + password reset (optional)

Email verification and password reset are **optional** and env-gated via [Resend](https://resend.com). When `RESEND_API_KEY` is set:

- New email/password signups receive a verification link via email. Users must verify before they can sign in.
- "Forgot password?" link appears on the login page — users can request a password reset email.
- Social/OIDC login delegates verification to the provider (Google/GitHub/OIDC verify emails themselves).
- `requireLocalEmailVerified: true` — prevents account-linking takeover (a social account can't auto-link to an unverified email/password account).

When `RESEND_API_KEY` is **not** set (self-hosters without SMTP):
- Accounts work immediately without verification.
- Password reset is unavailable (the "Forgot password?" link is hidden).
- `requireLocalEmailVerified: false` — trustedProviders mitigates the risk.

**Setup:**
1. Sign up at [resend.com](https://resend.com) (free tier: 3,000 emails/month)
2. Verify your sending domain in Resend's dashboard
3. Set the env vars:
   ```bash
   RESEND_API_KEY=re_xxxxx
   EMAIL_FROM=noreply@yourdomain.com
   ```
4. Restart the server

## Architecture

```
Browser → proxy.ts (cookie gate) → Next.js App → /api/copilotkit (CopilotRuntime)
                                                    ↓ auth + ALS wrapping
                              ↓ AG-UI event stream (SSE)
                    ┌─────────┼──────────┐
                    ▼         ▼          ▼
              LangGraph   Agno     any AG-UI server
```

The CopilotKit runtime is a thin server-side proxy that holds the `agents` map. Each agent speaks AG-UI to its backend. The frontend never talks to backends directly — it talks to the runtime, making agents pluggable. The runtime resolves the user from the session cookie and wraps each request in `AsyncLocalStorage` so the runner can scope conversations per user.

Agent configurations and conversation history are stored in Postgres, shared with Better Auth for users and sessions. Agents are managed at runtime via the `/agents` admin page or the `/api/agents` REST API — no restart needed.

## Missions

A mission is a long-lived background thread on a builder agent. The web app
launches it; a separate worker process claims it, runs one bounded cycle,
applies the agent's structured report, and schedules the next wake. Missions
can ask for input or credentials, pause for a risky tool approval, save
private artifacts, and email the owner on the transitions that need them.

Missions are off until `MISSION_CALLBACK_SECRET` is set (32+ bytes; the worker
refuses to boot with a weak secret). The worker also needs
`MISSION_CALLBACK_BASE_URL` — the app's origin as reachable from the
agent-builder container — the same `DB_ENCRYPTION_KEY` as the app, and the
same `SAAS_MODE` value as the app. The worker re-runs the plan and
platform-key quota checks for each Mission cycle. In Docker Compose the
`worker` service stays idle until a callback secret is configured. Add the
secret to Compose's `.env` and run `docker compose up -d` to enable it. For local
development run `npm run worker` beside `npm run dev`. Artifacts need the
`STORAGE_*` bucket (Compose starts MinIO/Silo for you). Etsy missions
additionally need the per-user Etsy Seller App connection on
`/app/connections`.

The full contract — statuses, claim/lease recovery, wake arithmetic, dossier,
approvals, artifact limits, and notification rules — lives in
[`docs/missions.md`](docs/missions.md).

## Adding Agents

Via the admin UI (`/agents` page → "Add agent" form) or `POST /api/agents`:

```json
{
  "name": "Research Agent",
  "description": "LangGraph-powered web research assistant",
  "endpoint": "http://localhost:8001/agent"
}
```

`id` is **server-generated** (12-char random hex) — never send it in the POST body. The response includes the generated `id`, which you use in PATCH/DELETE URLs.

Optional fields: `authMode` (defaults to `"none"`), `jwtSecret` (required
when `authMode` is `"jwt"`, ≥32 chars), `jwtScopes` (optional `string[]` —
only when the backend has `authorization=True` enabled).

### Supported Backends

All agents speak the AG-UI protocol — the runtime connects via `HttpAgent` (from `@ag-ui/client`) to any AG-UI-speaking endpoint: Agno, CrewAI, Pydantic AI, Mastra, LangGraph (via ag-ui-langgraph), or a custom backend. The endpoint is a full URL (e.g. `http://localhost:8000/agent`).

### Finding or building an agent backend

The AG-UI protocol has [19 official integration packages](https://github.com/ag-ui-protocol/ag-ui/tree/main/integrations) — LangGraph, CrewAI, Agno, Pydantic AI, Mastra, LlamaIndex, AWS Strands, Google ADK, and more. Each wraps a framework into an AG-UI-compatible endpoint.

To build your own, follow the [AG-UI server quickstart](https://docs.ag-ui.com/quickstart/server) — a minimal backend is a ~50-line FastAPI server that emits 5 SSE events.

### Connecting to a backend on the same host (Docker)

Inside a Docker container, `localhost` refers to the **container**, not your host machine. If your agent backend runs on the same host as TackUI (common for self-hosters), you need two things:

1. **Use `host.docker.internal` in the endpoint** — set the agent endpoint to `http://host.docker.internal:8002/...` (not `http://localhost:8002/...`). This special hostname resolves to your host from inside the container. Uncomment the `extra_hosts` block in `docker-compose.yml` (or `docker-compose.dev.yml`) to enable it on Linux. Set `ALLOW_PRIVATE_ENDPOINTS=true` since it resolves to a private IP (the SSRF guard blocks private IPs by default).

2. **Bind your backend to `0.0.0.0`** — a backend listening on `127.0.0.1` only accepts host-local traffic, not traffic arriving from the Docker bridge. For uvicorn/Agno: `agent_os.serve(..., host="0.0.0.0")`. For FastAPI directly: `uvicorn main:app --host 0.0.0.0`. Verify with `ss -tlnp | grep <port>` — you should see `0.0.0.0:<port>`, not `127.0.0.1:<port>`.

## Environment Variables

See [`.env.example`](.env.example) for the full list with comments.

| Variable | Required? | Description |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Postgres connection string (e.g. `postgres://user:pass@localhost:5432/dbname`) |
| `AGENTOS_BASE_URL` | No | Base URL of the agent builder service (e.g. `http://agent-builder:7778`). Setting this alone activates the builder; when unset the builder is disabled (builder routes return 503 and the UI shows a disabled state). No trailing slash. |
| `AGENTOS_JWT_SECRET` | No | JWT secret shared with the agent builder (HS256). Required whenever `AGENTOS_BASE_URL` is set — the builder UI works without it, but every run fails auth at the dispatcher until the secret is configured (a boot warning is logged). In the compose stacks this same variable is fed to the builder container as its `JWT_SECRET`. |
| `DIRECT_CHAT_OPENROUTER_API_KEY` | No | Deployment key for **Free via OpenRouter** in Direct chats, Agent Builder, and Missions. Set it on the web app and Mission worker to enable the option on both. With the key unset, users can use models with their own provider keys. |
| `COMPOSIO_API_KEY` | No | Enables Apps for builder agents and Missions. Configure keys from the same Composio project in the web app, Mission worker, and AgentOS and set the project’s callback identity verifier. Docker Compose passes the optional key to all three services. See [Apps](docs/apps.md#enable-apps). |
| `BETTER_AUTH_SECRET` | Yes (unless `AUTH_DISABLED=true`) | Secret for signing session cookies. Generate with `openssl rand -hex 32`. The app refuses to boot without it when auth is enabled. |
| `BETTER_AUTH_URL` | Yes (unless `AUTH_DISABLED=true`) | Public base URL of the app (e.g. `http://localhost:3000`) |
| `AUTH_DISABLED` | No | Set to `true` to skip login (solo mode). **Never use this in any deployment exposed to the internet or shared users.** |
| `ALLOW_PRIVATE_ENDPOINTS` | No | Set to `true` to allow creating/editing agents with endpoints that resolve to private/internal IPs (e.g. when agent backends run on the same host). Defaults to `false` (blocks private IPs to prevent SSRF). |
| `DB_ENCRYPTION_KEY` | Yes (unless `AUTH_DISABLED=true`) | 32-byte hex key (generate with `openssl rand -hex 32`) used to encrypt secrets at rest (AES-256-GCM): agent JWT secrets, BYOK credential fields, connector tokens, and catalog template JWT secrets. Required in any mode with auth — the app refuses to boot without it (storing tenant secrets in plaintext is never acceptable); only solo mode may omit it (plaintext + a boot warning). Rotating the key requires re-saving each secret: an old ciphertext becomes unreadable, which surfaces as "incomplete"/re-enter prompts for BYOK credentials and connector tokens, and as failed runs for agents whose JWT secret can't be decrypted (the backend rejects the unsigned request) until the secret is re-saved. |
| `TRUSTED_PROXY_HOPS` | No | Number of trusted reverse-proxy hops in front of the server, used to resolve the real client IP from `X-Forwarded-For` (default `1`). Set to `2` for Cloudflare → Nginx → app, etc. This is the resolution path whenever Cloudflare trust is off (see the next row). The resolver reads the Nth-from-right entry, which the outermost trusted proxy appended; a client can prepend fake IPs, but they land left of that entry and are ignored. When the header carries FEWER entries than the hop count, resolution fails closed to a shared `unknown` bucket instead of trusting the (client-suppliable) leftmost entry — set the hop count correctly or all such requests mutually throttle. |
| `TRUST_CF_CONNECTING_IP` | No | Set to `true` on deploys fronted by Cloudflare where the next hop overwrites `X-Forwarded-For` with the Cloudflare edge IP (e.g. Cloudflare → Traefik/Coolify): rate limits then key on `CF-Connecting-IP` instead. Defaults to following `SAAS_MODE` (trusted in SaaS mode, untrusted otherwise). Leave unset on deploys without Cloudflare — there the header is client-suppliable, and trusting it would let an attacker rotate it per request to get a fresh bucket in every IP-keyed limiter. |
| `CONCURRENT_RUN_TIMEOUT_MS` | No | Watchdog timeout (ms) for concurrent-run rate-limit slots. Default `600000` (10 min). Floor `60000`. Safety net only — the actual SSE stream / agent run is NOT cancelled; only the counter is decremented to prevent slot leaks when a client opens a run and drops TCP without triggering `ReadableStream.cancel()`. Override if your agents do legitimately long research runs. |
| `MISSION_CALLBACK_SECRET` | No | HS256 secret for mission report/artifact callbacks. 32+ bytes; unset disables missions (the API answers 503 and the worker refuses to boot). Generate with `openssl rand -base64 48`. Must match the app and worker. |
| `MISSION_CALLBACK_BASE_URL` | Worker only | The app's origin as reachable from the agent builder (e.g. `http://app:3000`). The worker refuses to boot without it; the dispatcher uses it to post mission reports. |
| `MISSION_ACTIVE_LIMIT` | No | Max active missions per user (default `5`). Enforced when a mission is created. |
| `MISSION_WORKER_CONCURRENCY` / `MISSION_MAX_CONCURRENT_PER_USER` | No | Worker claim breadth (default `4`) and per-user concurrent-cycle cap (default `1`). |
| `MISSION_LEASE_TTL_MS` / `MISSION_HEARTBEAT_MS` | No | Worker lease TTL (default `120000`) and heartbeat (default `30000`); the TTL must exceed the heartbeat. |
| `SENTRY_DSN` | No | Sentry DSN for server-side error tracking. No-op if unset. |
| `MISSION_WORKER_SENTRY_DSN` | No | Sentry DSN for the Mission worker. Defaults to `SENTRY_DSN`. |
| `NEXT_PUBLIC_SENTRY_DSN` | No | Sentry DSN for client-side error tracking (public, exposed to browser). No-op if unset. |
| `SENTRY_TRACES_SAMPLE_RATE` | No | Transaction trace sampling rate, 0.0–1.0 (default: 0.1). Set to 0 to disable. |
| `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE` | No | Client-side trace sampling rate, 0.0–1.0 (default: 0.1). Set to 0 to disable (public, exposed to browser). |
| `NEXT_PUBLIC_UMAMI_URL` | No | Base URL of a self-hosted Umami analytics instance (e.g. `https://analytics.yourdomain.com`). No-op if unset. |
| `NEXT_PUBLIC_UMAMI_WEBSITE_ID` | No | Umami website ID for page-view tracking. No-op if unset. |
| `COPILOTKIT_TELEMETRY_DISABLED` | No | Set to `true` to disable the CopilotKit runtime's anonymous usage telemetry (it is on by default; the standard `DO_NOT_TRACK=1` is honored too). Shipped enabled in `.env.example` so copied configs start telemetry-off. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | No | Google OAuth provider |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | No | GitHub OAuth provider |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` / `OIDC_ISSUER` | No | External OIDC SSO (Keycloak, Authentik, Okta, Entra, etc.) |
| `RESEND_API_KEY` | No | Resend API key. When set, enables email verification + password reset. |
| `EMAIL_FROM` | No | Sender address for emails (e.g. `noreply@yourdomain.com`). Must be a verified domain in Resend. Defaults to `noreply@localhost`. |
| `PG_POOL_MAX` | No | Max connections in the Postgres pool (default: `10`) |
| `PG_CONNECT_TIMEOUT` | No | Postgres connection timeout in ms (default: `5000`) |
| `POSTGRES_PASSWORD` | No (docker-compose only) | Postgres password (default: `postgres`) |
| `POSTGRES_DB` | No (docker-compose only) | Postgres database name (default: `tackui`) |
| `APP_PORT` | No (docker-compose only) | Host port to expose the app on (default: `3000`) |
| `APP_BIND_HOST` | No (docker-compose only) | Host interface to publish the app port on (default: `127.0.0.1`) |
| `AGENTOS_DB_PASSWORD` | No (docker-compose only) | Postgres password for the builder's own `db-builder` database (default: `agentos`) |
| `AGENTOS_SENTRY_DSN` | No (docker-compose only) | Sentry DSN for the builder service itself (separate from the app's `SENTRY_DSN`) |
| `STORAGE_ENDPOINT` / `STORAGE_REGION` / `STORAGE_BUCKET` | No | Private S3-compatible bucket for mission artifacts and chat attachments. Compose defaults to the bundled MinIO/Silo service. Unset hides chat attachments and disables artifact uploads and downloads. |
| `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY` | No | Bucket credentials. Leave unset on AWS to use the instance role. |
| `STORAGE_FORCE_PATH_STYLE` | No | `true` for MinIO/Silo, `false` for S3/R2 (default: `true` in compose, unset otherwise). |
| `CHAT_ATTACHMENTS_ALLOWED_TYPES` | No | Allowed chat formats (default `jpeg,png,webp,txt,pdf`). An empty value disables attachments. |
| `CHAT_ATTACHMENTS_MAX_FILES` / `CHAT_ATTACHMENTS_MAX_FILE_MB` / `CHAT_ATTACHMENTS_MAX_TOTAL_MB` | No | Attachment limits per message. Defaults to 3 files, 5 MiB per file, and 10 MiB total. |
| `CHAT_ATTACHMENTS_IMAGE_AGENT_IDS` | No | Comma-separated IDs for agents that support images. Self-hosted deployments can use `*`. See [Chat attachments](docs/chat-attachments.md). |
| `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` | No (docker-compose only) | Local bucket server credentials (defaults: `tackui` / `tackui-secret`). Not used against S3/R2. |
| `MINIO_API_PORT` / `MINIO_CONSOLE_PORT` | No (docker-compose only) | Loopback-only ports for the local bucket/console (defaults: `9000` / `9001`). |

## Security

### `AUTH_DISABLED=true` is for single-user setups only

When `AUTH_DISABLED=true`, **everyone who can reach the app is the admin** — no login, no session, full access to all agents, conversations, and settings. This is convenient for local dev or a personal deployment on a trusted network, but it must **never** be exposed to the internet or shared with untrusted users. If you need multi-user access, enable auth (`AUTH_DISABLED=false` with `BETTER_AUTH_SECRET` set).

### Use a TLS-terminating reverse proxy in production

The app does not terminate TLS itself. In production, put it behind a reverse proxy that handles TLS (Caddy, Nginx, Traefik, Cloudflare Tunnel, etc.). Session cookies sent over plain HTTP can be sniffed. The app sends `Strict-Transport-Security` (HSTS) in production mode to instruct browsers to always use HTTPS.

### SSRF protection on agent creation

The "Test connection" button and agent creation/editing send the agent endpoint URL to the server. To prevent [Server-Side Request Forgery](https://owasp.org/www-community/attacks/Server_Side_Request_Forgery) (an attacker using the server to scan internal services or steal cloud metadata credentials), **agent creation and editing block URLs that resolve to private/internal IP addresses** by default (`127.0.0.1`, `10.x`, `192.168.x`, `172.16-31.x`, `169.254.x`, IPv6 equivalents).

The "Test connection" reachability probe applies the same `assertSafeUrl` SSRF guard as agent create/edit. Any logged-in user can probe (the sidebar's status dots need it for members too), but only public URLs are allowed — internal IPs / cloud-metadata endpoints are blocked. Self-hosters who need to probe `localhost`/private-IP backends set `ALLOW_PRIVATE_ENDPOINTS=true` (the same flag that gates agent create/edit). Raw error messages from the probe are masked (they can leak internal hostnames via DNS errors); the full error is logged server-side.

Once an agent is stored, the CopilotKit runtime fetches it during runs without re-checking — this is intentional, so existing agents keep working even if you later change the env var.

If your agent backends run on the same host as the frontend (common for self-hosters), set `ALLOW_PRIVATE_ENDPOINTS=true` to allow internal URLs when creating or editing agents. This is safe when only trusted users can reach the admin page.

### Secret handling

- **`BETTER_AUTH_SECRET`** — the app refuses to boot in auth mode without it. A missing secret would silently sign session cookies with a publicly-known value, allowing account forgery.
- **`jwtSecret`** — never returned in API responses. The admin edit form shows whether a key is set (via `hasJwtSecret: boolean`) but never displays the value. To replace it, type a new value; to keep the existing one, leave the field blank. When `DB_ENCRYPTION_KEY` is set, the secret is **encrypted at rest** (AES-256-GCM) — a leaked database dump alone does not expose it; it is decrypted in memory only where it is consumed (minting run tokens, the admin edit form's status). Existing plaintext rows are re-encrypted automatically at boot. If a stored secret can't be decrypted (e.g. the key was rotated), the agent surfaces an explicit **undecryptable** state — the edit form nudges you to re-save it, and runs of self-managed JWT agents fail with an actionable message instead of a confusing backend 401.
- **Social/OIDC client secrets** — only read from environment variables, never stored in the database or exposed via API responses.

### Security headers

The app sets the following headers on all responses:

- `Content-Security-Policy` — restricts script/style/connect/frame sources (defense against XSS and clickjacking)
- `X-Frame-Options: DENY` — prevents the app from being embedded in an iframe (legacy clickjacking defense)
- `X-Content-Type-Options: nosniff` — prevents MIME-type sniffing
- `Referrer-Policy: strict-origin-when-cross-origin` — limits referrer information sent to cross-origin destinations
- `Permissions-Policy` — denies access to geolocation, microphone, camera, payment, USB
- `Strict-Transport-Security` (production only) — forces HTTPS for 1 year

### Rate limiting

The app has two-layer rate limiting to protect against abuse and server overload:

**Per-IP flood protection** (in `proxy.ts`, pre-auth): 300 requests/min per IP on all `/api/*` routes (except `/api/auth/*` which has its own limiter, and `/api/health` whose plain liveness probe is unlimited — the `?deep=true` readiness probe rate-limits itself at 30/min per IP since it touches the database). Uses `CF-Connecting-IP` (Cloudflare) or `X-Forwarded-For` (with `TRUSTED_PROXY_HOPS`) for IP extraction behind a reverse proxy; an X-Forwarded-For shorter than the hop count fails closed to a shared `unknown` bucket rather than trusting a client-suppliable leftmost entry.

**Per-user route limits** (in route handlers, post-auth):

| Route | Limit | Concurrent |
| --- | --- | --- |
| `/api/copilotkit/*` (POST runs only — connect/stop/info exempt) | 20/min per user | 3 concurrent run streams per user |
| `/api/agents/reachability-probe` POST | 30/min per user | — |
| `/api/agents` POST + PATCH/DELETE | 10/min per user | — |
| `/api/agents` GET | 60/min per user | — |
| `/api/agents/builder` POST + PATCH/DELETE | 10/min per user (shares the agent-mutation bucket) | — |
| `/api/catalog` GET + `/api/catalog/[id]` GET | 60/min per user | — |
| `/api/catalog` POST + `/api/catalog/[id]` PATCH/DELETE + `/api/catalog/[id]/install` POST | 10/min per user (shares the agent-mutation bucket) | — |
| `/api/threads/[id]` PATCH/DELETE | 30/min per user | — |
| `/api/models` GET + `/api/tools` GET | 60/min per user | — |
| `/api/credentials` PUT/DELETE | 20/min per user | — |
| `/api/connectors` PUT/DELETE | 20/min per user | — |
| `/api/admin/platform/catalog` PUT + `/api/admin/platform/test-model` POST | 30/min per user (admin-only routes) | — |
| `/api/billing/checkout` + `/api/billing/portal` POST | 10/min per user | — |
| `/api/billing/subscription` + `/api/org` GET | 60/min per user | — |

This table mirrors the presets in `lib/ratelimit/limits.ts` — the single source of truth (see `docs/security.md` for the full wiring, including the read routes that share the `agentRead` bucket).

**Better Auth rate limiting**: sign-in is limited to 10/min per IP, sign-up to 5/min per IP.

429 responses include standard `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` headers. In solo mode (`AUTH_DISABLED=true`), per-user limits are not enforced — per-IP flood protection still applies.

**Multi-instance note:** The in-memory rate-limit store is per-process. For multi-instance deployments, replace it with a Redis-backed store (the interface stays the same).

### Error tracking

The app integrates [Sentry](https://sentry.io) via `@sentry/nextjs` for automatic error capture on both server and client. It's **completely optional** — if `SENTRY_DSN` (server) and `NEXT_PUBLIC_SENTRY_DSN` (client) are not set, Sentry is a no-op and no data is sent anywhere. Self-hosters can opt out by simply not setting these env vars.

- `SENTRY_DSN` — server-side DSN (kept secret)
- `MISSION_WORKER_SENTRY_DSN` — optional Mission worker project DSN. The worker uses `SENTRY_DSN` by default.
- `NEXT_PUBLIC_SENTRY_DSN` — client-side DSN (exposed to the browser; use Sentry's public DSN)
- `SENTRY_TRACES_SAMPLE_RATE` / `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE` — transaction trace sampling (default: 0.1 = 10%). Set to 0 to disable performance traces.

Error boundaries (`app/error.tsx` + `app/global-error.tsx`) call `Sentry.captureException` before rendering the fallback UI, so render crashes are captured even if the user doesn't report them.

### Analytics

The app supports optional [Umami](https://umami.is) analytics — a cookieless, privacy-friendly, self-hostable analytics tool. It's **completely optional** — if `NEXT_PUBLIC_UMAMI_URL` and `NEXT_PUBLIC_UMAMI_WEBSITE_ID` are not set, no tracking script loads and no data is collected. Both are build-time variables (`NEXT_PUBLIC_*` prefix) — they're inlined into the client bundle at build time and require a rebuild to change.

- `NEXT_PUBLIC_UMAMI_URL` — base URL of your Umami instance (e.g. `https://analytics.yourdomain.com`)
- `NEXT_PUBLIC_UMAMI_WEBSITE_ID` — website ID from your Umami dashboard

Self-host your own Umami instance (Docker image: `ghcr.io/umami-software/umami:postgresql-latest`) or skip these vars entirely. See [Umami docs](https://umami.is/docs) for setup.

### Known limitations (not yet implemented)

These are documented for transparency and will be addressed in future releases:

- **No CSRF token on mutation routes** — the app relies on `sameSite=lax` session cookies (Better Auth default) and Better Auth's built-in CSRF protection on `/api/auth/*`. Mutation routes (`/api/agents`, `/api/threads`) are not behind an explicit CSRF token. This is acceptable for `sameSite=lax` but is not defense-in-depth.
- **Single-instance cache** — the in-memory thread cache and rate-limit store are per-process. Multi-instance deployments (horizontal scaling) will see stale threads until a cache invalidation mechanism (PG `LISTEN/NOTIFY`) is added, and rate limits will be per-instance until a Redis-backed store is plugged in. Single-instance self-hosted deployments are unaffected.

## Tech Stack

- [Next.js 16](https://nextjs.org) (App Router, TypeScript, Tailwind CSS v4)
- [CopilotKit v2](https://copilotkit.ai) (AG-UI client + runtime)
- [AG-UI Protocol](https://docs.ag-ui.com) (event-based agent communication)
- [Better Auth](https://better-auth.com) (email/password, OAuth, OIDC SSO, admin roles, organizations)
- [Postgres](https://www.postgresql.org) (conversation persistence + agent registry + auth via `pg`)
- [Zod](https://zod.dev) (runtime validation)

## Development

| Command | Description |
| --- | --- |
| `npm run dev` | Start dev server (`http://localhost:3000`) |
| `npm run build` | Production build |
| `npm run build:worker` | Bundle the mission worker for the production image |
| `npm run start` | Start production server |
| `npm run worker` | Start the mission worker beside `npm run dev` |
| `npm run lint` | ESLint |
| `npm run test` | Run tests (vitest) |
| `npm run test:watch` | Run tests in watch mode |
| `npm run create-admin` | Create/promote an admin user (`npm run create-admin <email> <password> [name]`) |
| `npx tsc --noEmit` | Type checking |

## Contributing

See [AGENTS.md](AGENTS.md) for development conventions and agent-facing rules, and [`docs/`](docs/) for the architecture deep-dives (runtime, agent registry, agent builder, catalog, auth, security, SaaS mode). PRs welcome.

## License

Elastic License 2.0 (ELv2) — see [LICENSE](LICENSE).

In short: you are free to use, modify, and redistribute the software, including
for commercial and internal business purposes. The restriction: you may not
offer the software itself to third parties as a hosted or managed service.

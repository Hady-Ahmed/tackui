import { HttpAgent } from "@ag-ui/client";
import { createHash } from "node:crypto";
import { canonicalApprovalPolicy, hasBuilderPolicy } from "@/lib/tools/permissions";
import type { AbstractAgent, RunAgentInput } from "@ag-ui/client";
import { defer, map, switchMap } from "rxjs";
import { hasFileInput, materializeChatAttachments } from "@/lib/attachments/agent-input";
import { deliverGeneratedImages } from "@/lib/attachments/generated-images";
import { modelSupportsImageInput } from "@/lib/attachments/model-vision";
import jwt from "jsonwebtoken";
import type { AgentEntry } from "./agents.config";
import { listAgents, resolveAgentSecret } from "./agent-store";
import { AGENTOS_USER_SCOPE } from "./builder";
import {
  AGENTOS_BASE_URL,
  AGENTOS_ENABLED,
  AGENTOS_JWT_SECRET,
  DIRECT_CHAT_ENABLED,
  builderEndpoint,
} from "@/lib/config/agentos";
import { getTemplatesByIds } from "@/lib/catalog/template-store";
import { getRequestUser } from "@/lib/auth/context";
import type { RequestUser } from "@/lib/auth/request-context";
import { getRunContextItems, getReservedDepKeys } from "@/lib/auth/request-context";
import { fetchGuardedRedirects, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { guardCitationEvents, withoutCitationMessages } from "@/lib/chat/citation-events";
import { DIRECT_CHAT_ID } from "./direct-chat";
import { logError } from "@/lib/log/error";
import {
  AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE,
  AGENT_ENDPOINT_UNREACHABLE_MESSAGE,
} from "./run-failure-copy";

export type AgentsMap = Record<string, AbstractAgent>;

/**
 * Context keys the CLIENT may never set — they are resolved server-side
 * (run gate → stash) or not at all. `mcp_connectors` carries org MCP
 * connector ids + tokens (attach URLs resolve server-side from the
 * platform's registry, never the wire); `<provider>_api_key` carries BYOK
 * secrets. `mission_context` and `mission_callback_token` carry the
 * mission-scoped run identity + callback token the worker injects — both
 * are bearer-grade and must never be client-forgeable (a forged token
 * could post a report to another mission). All of these reach the backend
 * as dependencies the dispatcher trusts, so a client-supplied value would
 * bypass the run gate's org scoping (SSRF / credential injection). Mirrors
 * the dep-key convention the AgentOS dispatchers consume (see
 * docs/agent-builder.md).
 *
 * Two layers: the mechanical `_api_key` family regex (covers the model
 * key convention even outside a gated run) plus — inside a builder-run
 * scope — the run gate's exact delivered dep-key set (`getReservedDepKeys`),
 * which covers multi-field contract fields like `x_consumer_key` that the
 * regex cannot know about. Comparison is case-insensitive: dep keys flow
 * through AgentOS dispatchers, where Python attribute access and TOML
 * key lookup don't guarantee casing either way.
 */
const RESERVED_DEP_KEY =
  /^(mcp_connectors|composio_accounts|data_source_grant|mission_context|mission_callback_token|[a-z0-9_-]+_api_key)$/i;

/**
 * Resolve the calling user's org into the runtime's agent registry
 * (`AgentsMap`, keyed by agent id). Called per-request by the CopilotKit
 * runtime's `agents` factory, so this resolver feeds BOTH the `/info`
 * listing and every run/connect/stop dispatch.
 *
 * An empty workspace still has direct chat when AgentOS is configured.
 * Unknown agent IDs are handled by the runtime. An unauthenticated
 * caller has no workspace to scope the registry to.
 */
export async function getAgents(request?: Request): Promise<AgentsMap> {
  const user = await getRequestUser(request ?? new Request("http://localhost"));
  if (!user) throw new Error("No agents available — not authenticated.");
  const agents = await getAgentsForUser(user);
  if (DIRECT_CHAT_ENABLED) {
    const token = jwt.sign(
      { sub: user.id, scopes: ["app:direct-chat"] },
      AGENTOS_JWT_SECRET,
      { algorithm: "HS256", expiresIn: "5m" },
    );
    const agent = new HttpAgent({
      url: `${AGENTOS_BASE_URL}/direct-chat`,
      headers: { Authorization: `Bearer ${token}` },
    });
    agent.use((input, next) => {
      const resolved = {
        ...input,
        ...(input.messages && { messages: withoutCitationMessages(input.messages) }),
        context: getRunContextItems().map(({ description, value }) => ({ description, value })),
        tools: [], state: {}, forwardedProps: {},
      };
      const events = hasFileInput(resolved)
        ? defer(() => materializeChatAttachments(resolved, user, DIRECT_CHAT_ID, true)).pipe(
            switchMap(({ input, restoreClientReferences }) => next.run(input).pipe(map(restoreClientReferences))),
          )
        : next.run(resolved);
      return deliverGeneratedImages(guardCitationEvents(events, "direct"), user, { agentId: DIRECT_CHAT_ID, threadId: input.threadId });
    });
    agents[DIRECT_CHAT_ID] = agent;
  }
  return agents;
}

/**
 * Build the registry for a caller whose identity is already resolved.
 *
 * A server-side caller supplies the user explicitly. This does not read
 * the request ALS. Keep this function free of `getRequestUser` /
 * `getRunnerUser` — identity arrives only through the `user` parameter.
 */
export async function getAgentsForUser(
  user: RequestUser,
): Promise<AgentsMap> {
  const entries = await listAgents(user.orgId);

  // Live-resolve catalog agents (managed-plugin model): the template is
  // the source of truth for endpoint/auth — a template edit propagates
  // to every installed org on the next request, with no user action.
  // Tombstones (template deleted) and inactive templates still resolve
  // (tombstones fall back to the row's last-synced config) so history
  // replay keeps working — new RUNS on them are 410'd/402'd at the
  // route (checkCatalogRunGates), before anything reaches a backend.
  const templateIds = [
    ...new Set(
      entries
        .map((e) => e.sourceTemplateId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const templates = await getTemplatesByIds(templateIds);
  const templateById = new Map(templates.map((t) => [t.id, t]));

  const map: AgentsMap = {};
  for (const entry of entries) {
    const template = entry.sourceTemplateId
      ? templateById.get(entry.sourceTemplateId)
      : undefined;
    const resolved: AgentEntry = template
      ? {
          ...entry,
          endpoint: template.endpoint,
          authMode: template.authMode,
          jwtSecret: template.jwtSecret,
          jwtScopes: template.jwtScopes,
        }
      : entry;

    // Builder agents run on the shared AgentOS platform:
    // the endpoint is recomputed from the platform config (so a
    // AGENTOS_BASE_URL change takes effect without rewriting rows), and
    // auth is the AGENTOS user token — HS256, sub = the running user,
    // scopes ["app:user"] (the dispatcher's run-only scope). The stored
    // row carries no jwtSecret for builder agents: the secret lives in
    // AGENTOS_JWT_SECRET so a platform secret rotation is transparent.
    // When the platform is disabled, stale builder agents (a self-hoster
    // who removed the env) resolve to nothing rather than half-running.
    if (resolved.origin === "builder") {
      if (!AGENTOS_ENABLED) continue;
      // A corrupt row (origin "builder" with no remoteAgentId — a failed
      // write) must not half-run: skip it like a disabled platform rather
      // than mint an endpoint of /agui/undefined. The warn makes the
      // disappearance observable — otherwise the agent silently vanishes
      // from the run list with no trace of why.
      if (!resolved.remoteAgentId) {
        console.warn(
          `[registry] skipping builder agent ${entry.id}: corrupt row (origin "builder" with no remoteAgentId)`,
        );
        continue;
      }
      const endpoint = builderEndpoint(resolved.remoteAgentId);
      const approvals = resolved.requirements?.approvals;
      // A protected run must fail closed if AgentOS is still on an older release.
      if (!endpoint) continue;
      const approvalPolicy = hasBuilderPolicy(approvals)
        ? createHash("sha256").update(canonicalApprovalPolicy(approvals)).digest("hex")
        : undefined;
      map[entry.id] = createAgent(
        {
          ...resolved,
          endpoint: resolved.dataSourceIds?.length
            ? `${endpoint}/with-data-sources`
            : approvalPolicy ? `${endpoint}/with-approvals` : endpoint,
          authMode: "jwt",
          jwtSecret: AGENTOS_JWT_SECRET,
          jwtScopes: [AGENTOS_USER_SCOPE],
        },
        user,
        approvalPolicy,
      );
      continue;
    }

    // NOTE: no SSRF re-check here, deliberately. An earlier version of
    // this loop re-ran assertSafeUrl per listing and SKIPPED agents whose
    // endpoint had become unresolvable (a dead Cloudflare tunnel, a
    // transient DNS failure) — which removed the agent from the runtime's
    // list and crashed CopilotKit's useAgent ("Agent not found after
    // runtime sync") on the whole chat page. The guarantee is already
    // enforced where it matters: every run request (and every redirect
    // hop) goes through fetchGuardedRedirects, which re-runs the guard at
    // request time. A dead endpoint fails THAT run with an honest error;
    // it never breaks listing.

    map[entry.id] = createAgent(resolved, user);
  }
  return map;
}

function createAgent(entry: AgentEntry, user: RequestUser, approvalPolicy?: string): AbstractAgent {
  const headers: Record<string, string> = {};
  // The stored secret is decrypted ON DEMAND, here — the one consumer on
  // the run path (self-managed agents; catalog installs carry the live
  // template's already-resolved secret on `jwtSecret`, which
  // resolveAgentSecret honors before touching the row copy, and builder
  // agents carry the platform secret the same way). An UNDECRYPTABLE
  // stored secret is NOT treated as secret-less: the agent stays listed
  // (a throw/skip here would crash the client's "Agent not found after
  // runtime sync"), but every run fails fast with an actionable message
  // via the guard middleware below instead of silently going headerless
  // and letting the backend 401.
  let secretUndecryptable = false;
  if (entry.authMode === "jwt") {
    const auth = resolveAgentSecret(entry);
    if (auth.status === "set" && auth.secret !== undefined) {
      // Mint a short-lived token per registry build with `sub` = the
      // authenticated user's id, signed with the agent's shared secret.
      // The backend verifies the signature (proving tackui minted it)
      // and uses `sub` to identify the caller. Authorization (what the
      // user can do) stays the backend's job — tackui only vouches for
      // *who* the user is. When `jwtScopes` is configured, the `scopes`
      // claim is included so backends with `authorization=True` (e.g.
      // Agno's AuthMiddleware) can check RBAC permissions. Omitted
      // entirely when no scopes are set (works fine when the backend's
      // authorization is off).
      const now = Math.floor(Date.now() / 1000);
      const payload: {
        sub: string;
        iat: number;
        exp: number;
        scopes?: string[];
        agent_id?: string;
        tool_approval_policy?: string;
      } = { sub: user.id, iat: now, exp: now + 3600 };
      if (entry.jwtScopes?.length) payload.scopes = entry.jwtScopes;
      // Builder runs bind the token to its target component: the dispatcher
      // (agent-builder/dispatcher.py) refuses a claim-bearing token
      // addressed at a different component, so a legitimately-minted run
      // token only works for the agent it was minted for. Manual/template
      // agents mint WITHOUT the claim — it means nothing to their
      // third-party backends.
      if (entry.origin === "builder" && entry.remoteAgentId) {
        payload.agent_id = entry.remoteAgentId;
        if (approvalPolicy) payload.tool_approval_policy = approvalPolicy;
      }
      const token = jwt.sign(payload, auth.secret, {
        algorithm: "HS256",
      });
      headers.Authorization = `Bearer ${token}`;
    } else if (auth.status === "undecryptable") {
      secretUndecryptable = true;
    }
    // status "none" (authMode jwt but no secret stored) keeps today's
    // headerless behavior — a configuration gap, not a broken secret.
  }

  // Run-time fetch policy by origin — the SSRF guard defends against
  // TENANT-SUPPLIED URLs, not operator config:
  //
  // - Builder agents target the shared platform (endpoint recomputed from
  //   AGENTOS_BASE_URL at resolution time). That is operator infrastructure
  //   — the same trust tier as the DB connection string — and under SaaS
  //   mode it is usually on a PRIVATE network (Railway private service),
  //   which the guard blocks by design (SSRF_GUARD_FORCE_ON ignores
  //   ALLOW_PRIVATE_ENDPOINTS). Routing these fetches through the guard
  //   made every builder run die with UnsafeUrlError. Plain fetch here —
  //   with Node's default redirect bound (20) rather than the guarded
  //   path's 5: a bound is a loop-safety net, not a security control, and
  //   the platform endpoint is not tenant-influenced.
  //
  // - Manual/template agents point at user-supplied endpoints. Those get
  //   the redirect-guarded wrapper: every hop (initial URL + each
  //   redirect) re-runs the SSRF guard, so a compromised backend cannot
  //   302 the run into the host's private network. redirect:"manual"
  //   removes Node's silent auto-follow; 3xx chains are re-validated per
  //   hop (max 5).
  const agent = new HttpAgent({
    url: entry.endpoint,
    headers,
    ...(entry.origin === "builder"
      ? {}
      : {
          fetch: (url, init) =>
            fetchGuardedRedirects(url, init).catch((err: unknown) => {
              if (err instanceof UnsafeUrlError) {
                // WHY author-side copy: every UnsafeUrlError cause —
                // invalid URL, missing hostname, private-address block,
                // unresolvable hostname — is an endpoint-configuration
                // problem no retry can fix (transient DNS blips are
                // accepted into this bucket, #490). The constant crosses
                // the wire as the run's RUN_ERROR message, where the
                // chat classifier exact-matches it; the guard's raw
                // reason never leaves the server. logError renders only
                // `.message` (no cause chain), so the original reason is
                // logged here before the rethrow — the runner's own
                // "[runner] run failed" line will show the mapped copy.
                logError("[registry] agent fetch failed the SSRF guard", err, {
                  agentId: entry.id,
                });
                throw new Error(AGENT_ENDPOINT_UNREACHABLE_MESSAGE, {
                  cause: err,
                });
              }
              // Non-UnsafeUrlError failures (aborts, connection
              // refused/timeout TypeErrors, HTTP 5xx from the backend)
              // stay untouched — they classify as transient.
              throw err;
            }),
        }),
  });

  // Fail fast for an undecryptable stored credential — at RUN time, not
  // listing time (see the mint block above). Registered BEFORE the
  // context middleware so the honest error fires before any per-run
  // processing; the throw surfaces as the run's RUN_ERROR message, which
  // the chat classifier exact-matches via the shared constant (before
  // #490 the generic branch swallowed it and showed "try again shortly").
  if (secretUndecryptable) {
    agent.use(() => {
      throw new Error(AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE);
    });
  }

  // Forward the authenticated user's id via `forwardedProps.user_id`
  // (Agno's documented convention for anonymous-caller attribution).
  // Sent in BOTH auth modes — additive, not either/or. When a valid
  // JWT is present, Agno pins to `sub` and ignores this; when no JWT
  // (authMode "none"), Agno uses it. Other AG-UI backends pick
  // whichever they prefer. The value is the server-resolved auth
  // principal (Better Auth user UUID, or "local" in solo mode),
  // never trusting client-supplied identity.
  agent.use((input: RunAgentInput, next) => {
    // Builder runs: inject the per-run dependencies the copilotkit route
    // resolved and stashed in the request ALS (runner BYOK keys + org
    // MCP connectors, as AG-UI context items). Read INSIDE the middleware
    // — at agent-creation time the stash may not exist yet. Non-builder
    // runs see an empty stash.
    const runContextItems = getRunContextItems();
    const reservedKeys = new Set(
      getReservedDepKeys().map((key) => key.toLowerCase()),
    );
    // Security: credential-shaped context keys are server-authoritative.
    // A client could otherwise ride raw run requests with a forged
    // `mcp_connectors` item (SSRF — the backend connects to an
    // attacker-chosen URL) or a forged `<provider>_api_key` item (key
    // injection), bypassing the run gate's org scoping entirely. Strip
    // any client-sent item matching a reserved dep key — the mechanical
    // `_api_key` family plus, inside a gated run, the gate's exact
    // delivered set (multi-field contract fields like x_consumer_key) —
    // and append the server-resolved stash last (stash wins collisions).
    // Arbitrary non-reserved client context still flows for backends
    // that consume it. Applies to EVERY agent, builder or not.
    const clientContext = (input.context ?? []).filter(
      (item) =>
        !RESERVED_DEP_KEY.test(item.description) &&
        !reservedKeys.has(item.description.toLowerCase()),
    );

    const resolved = {
      ...input,
      ...(input.messages && { messages: withoutCitationMessages(input.messages) }),
      context: [
        ...clientContext,
        // Strip internal redaction metadata before the AG-UI wire.
        ...runContextItems.map(({ description, value }) => ({
          description,
          value,
        })),
      ],
      forwardedProps: {
        ...input.forwardedProps,
        user_id: user.id,
      },
    };
    const events = hasFileInput(resolved)
      ? defer(() => materializeChatAttachments(resolved, user, entry.id, modelSupportsImageInput(entry.requirements?.model))).pipe(
          switchMap(({ input, restoreClientReferences }) => next.run(input).pipe(map(restoreClientReferences))),
        )
      : next.run(resolved);
    const validated = guardCitationEvents(events, entry.origin === "builder" ? "builder" : undefined, user.orgId);
    return deliverGeneratedImages(validated, user, { agentId: entry.id, threadId: input.threadId });
  });
  return agent;
}

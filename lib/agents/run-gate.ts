/**
 * Builder-agent run gate — the pre-run 402s and per-run dependency
 * resolution for agents created through the builder.
 *
 * Called by the copilotkit route for EVERY run request BEFORE anything
 * reaches a backend. Split into two phases so refusal can never cost the
 * user anything they didn't get:
 *
 * 1. **`checkBuilderRunGate` (gate phase)** — refuse the run (one
 *    aggregated 402) when a requirement cannot be satisfied: the agent's
 *    model has no runner key for its provider; a tool's credential
 *    contract cannot be resolved from the runner's saved fields; a
 *    required org MCP connector is not configured. The principle is
 *    "never a silent mid-run failure" — anything checkable is checked
 *    before the run, and every dep of a tool's contract must resolve
 *    (a partial contract would pass the gate and fail mid-run). This
 *    phase consumes nothing: a refused run burns no quota and holds no
 *    concurrent slot, so it runs BEFORE slot acquisition.
 *
 * 2. **`consumeBuilderRunQuota` (quota phase)** — called AFTER the
 *    concurrent slot is acquired (a 429 at the cap must not burn a daily
 *    platform-key run). When the run is platform-key, count it against
 *    the plan's `platformDailyQuota` (lib/ratelimit, 24h sliding window).
 *    This plan-based quota is dormant. The free router has its own quota
 *    on both SaaS and self-host deployments.
 *
 * Non-builder agents (manual/template rows) return the empty resolution —
 * catalog agents have their own gates (checkCatalogRunGates).
 */

import jwt from "jsonwebtoken";
import { DATA_SOURCE_DEP } from "@/lib/data-sources/contract";
import { loadDataSource } from "@/lib/data-sources/store";
import { AGENTOS_JWT_SECRET } from "@/lib/config/agentos";
import { NextResponse } from "next/server";
import { DIRECT_CHAT_OPENROUTER_API_KEY } from "@/lib/config/agentos";
import { FREE_ROUTER_DEP_KEY, isFreeRouterModel } from "./free-router";
import { getCredentialSecrets } from "@/lib/credentials/credential-store";
import {
  fieldForDepKey,
  prettifyProviderLabel,
  providerForDepKey,
} from "@/lib/credentials/catalog";
import { approvedMcpConnectorId, approvedMcpCredentialProvider, listApprovedMcpServers } from "@/lib/connectors/approved-mcp";
import { getConnectorsByIds } from "@/lib/connectors/connector-store";
import { resolveConnectionDeps } from "@/lib/integrations/connections";
import { appsEnabled } from "@/lib/integrations/composio/client";
import { appAuthorizePath, appSlugForTool, COMPOSIO_ACCOUNTS_DEP } from "@/lib/integrations/composio/contract";
import { getActiveAppConnections } from "@/lib/integrations/composio/store";
import { consumePlatformKeyQuota } from "@/lib/ratelimit/platform-quota";
import { getEnforcementLimits, formatCountdown } from "@/lib/plans/enforcement";
import { SAAS_MODE } from "@/lib/config/saas";
import { getAgent } from "./agent-store";
import { toolCredentialContract } from "./credential-requirements";
import type { AgentEntry, AgentRequirements } from "./agents.config";
import type { RunContextItem, RequestUser } from "@/lib/auth/request-context";

/** One named secret the runner must add before the agent can run. Keys are
 *  credential-store field names (e.g. "api_key", "consumer_key"), NOT wire
 *  dep keys — the mission blocker UI saves them through the same store. */
export interface RunGateBlockerField {
  key: string;
  label: string;
}

/** How the user fixes a structured blocker. `add_to_agent` links to the
 *  credentials page, `add_connector` to the org connectors page; the rest
 *  are reserved for later surfaces (toolkit enablement, OAuth integrations). */
export type RunGateBlockerResolution =
  | "add_to_agent"
  | "enable_toolkit"
  | "add_connector"
  | "build_integration";

/** The mission worker maps this kind onto a mission blocker:
 *  secret → needs_secret, connection → needs_connection,
 *  tool → needs_tool, config → pause agent_config, input → needs_input. */
export type RunGateBlockerKind =
  | "secret"
  | "connection"
  | "tool"
  | "input"
  | "config";

/**
 * Structured form of one 402 blocker. The human-readable `message` is the
 * exact line aggregated into the 402's `error` string, so the worker can
 * open a mission blocker without re-parsing prose. Additive to the wire:
 * the 402 keeps `code: "AGENT_REQUIREMENTS_MISSING"` and its `error` text.
 */
export interface RunGateBlocker {
  kind: RunGateBlockerKind;
  /** Stable machine code — e.g. MODEL_KEY_MISSING. Never user-facing. */
  code: string;
  message: string;
  /** Credential provider the missing fields belong to (secret blockers). */
  provider?: string;
  /** Display label for a provider whose identifier is opaque. */
  providerLabel?: string;
  /** Credential-store fields the user must fill (secret blockers). */
  fields?: RunGateBlockerField[];
  resolution?: RunGateBlockerResolution;
  /** Connection blockers only — which OAuth stage is missing. Produced by
   *  the connection resolver and projected through this gate. */
  stage?: "app_credentials" | "oauth" | "scopes";
  /** Non-secret context for the UI/worker (e.g. connector ids/names). */
  meta?: Record<string, unknown>;
}

export interface BuilderRunResolution {
  /** null when the run is allowed; otherwise the 402 to return. */
  response: NextResponse | null;
  /** AG-UI context items to inject (empty for non-builder agents). */
  contextItems: RunContextItem[];
  /** true when the run will use the platform key and its daily quota
      must be consumed AFTER the concurrent slot is acquired. */
  platformKeyRun: boolean;
  /** Uses the shared OpenRouter key for the fixed free router. */
  freeRouterRun?: boolean;
  /** Every dep key the gate owns — the model key, every credential-
      contract field, mcp_connectors, the knowledge embedder's key. The
      registry middleware strips any client-sent context item matching
      one of these so the client can never forge a server-resolved
      dependency (multi-field contracts like x_consumer_key are NOT
      covered by the mechanical `_api_key` family regex — they must
      come from here, exactly as delivered). */
  reservedDepKeys: string[];
  /** Structured blockers, always present (`[]` when the run is allowed).
      The mission worker reads this unconditionally — an undefined field
      would be a crash, not an empty list. */
  blockers: RunGateBlocker[];
}

const STALE_REQUIREMENTS_MESSAGE =
  "This agent's saved requirements are out of date — open it in the agent builder and save it again to run it.";

export function emptyBuilderRunResolution(): BuilderRunResolution {
  return {
    response: null,
    contextItems: [],
    platformKeyRun: false,
    reservedDepKeys: [],
    blockers: [],
  };
}

/**
 * Gate phase — 402-check the requirements and resolve the per-run
 * dependencies. Only builder agents (origin === "builder" with a
 * requirements snapshot) are gated; anything else gets the empty
 * resolution. Consumes nothing: quota happens in `consumeBuilderRunQuota`
 * after the concurrent slot is acquired.
 */
export async function checkBuilderRunGate(
  user: RequestUser,
  agentId: string,
  checkOnly = false,
): Promise<BuilderRunResolution> {
  const agent: AgentEntry | null = await getAgent(agentId, user.orgId);
  if (!agent || agent.origin !== "builder") {
    return emptyBuilderRunResolution();
  }
  if (!agent.requirements) {
    // Builder rows ALWAYS carry a requirements snapshot — the builder
    // writes it at create and every config update. `undefined` here means
    // the stored blob FAILED the schema (parseRequirements logs and drops
    // it), i.e. a stale snapshot written before the current required
    // fields. Returning the empty resolution would skip every check AND
    // deliver no key — and the platform's env-key fallback would then run
    // the agent on the PLATFORM's credential, the exact leak this gate
    // exists to prevent. Fail closed with the re-save instruction.
    const staleBlockers: RunGateBlocker[] = [
      {
        kind: "config",
        code: "AGENT_REQUIREMENTS_STALE",
        message: STALE_REQUIREMENTS_MESSAGE,
      },
    ];
    return {
      response: NextResponse.json(
        {
          error: STALE_REQUIREMENTS_MESSAGE,
          code: "AGENT_REQUIREMENTS_MISSING",
          blockers: staleBlockers,
        },
        { status: 402 },
      ),
      contextItems: [],
      platformKeyRun: false,
      reservedDepKeys: [],
      blockers: staleBlockers,
    };
  }
  return resolveBuilderRequirements(user, agent.requirements, Boolean(agent.sourceTemplateId), checkOnly, agent);
}

export async function resolveBuilderRequirements(
  user: RequestUser,
  requirements: AgentRequirements,
  installedFromCatalog = false,
  checkOnly = false,
  agent?: Pick<AgentEntry, "dataSourceIds" | "remoteAgentId">,
): Promise<BuilderRunResolution> {

  // The runner's saved credentials: provider → named field map (migration
  // 0014; single-key providers have exactly one field, "api_key").
  const runnerFields = await getCredentialSecrets(user.id);
  const contextItems: RunContextItem[] = [];
  // Both shapes of every blocker: the human sentence aggregated into the
  // 402's `error` (unchanged copy), and the structured entry the worker
  // maps onto a mission blocker. The helper keeps the two in lockstep.
  const blockerMessages: string[] = [];
  const blockers: RunGateBlocker[] = [];
  const addBlocker = (blocker: RunGateBlocker): void => {
    blockerMessages.push(blocker.message);
    blockers.push(blocker);
  };
  // Catalog model and tool tier flags remain dormant. The free router
  // has a separate credential and quota.
  const platformKeyRun = false;

  // Model credentials use the catalog's declared dependency key.
  // The requirements snapshot carries the platform's declared dep_key
  // (written at build time from the live catalog) — critical for door
  // slugs: openai-responses shares openai_api_key with the chat door, and
  // slug math would demand a key nothing can provide. The credential
  // itself is looked up under the VENDOR (providerForDepKey of the dep
  // key), not the door slug. A keyed model whose snapshot lacks a dep key
  // is a stale snapshot (the schema rejects it at read time) — fail
  // closed with a re-save instruction; never guess a dep key.
  const freeRouterRun = isFreeRouterModel(requirements.model);
  const modelKeyName = freeRouterRun ? FREE_ROUTER_DEP_KEY : requirements.model.depKey;
  const modelKey =
    modelKeyName ? runnerFields[providerForDepKey(modelKeyName)]?.api_key : undefined;
  // The exact dep-key set this gate owns. Derived from what the gate
  // actually delivers (model key + every tool contract field) — not from
  // a maintained list, which would rot the first time a contract grows a
  // non-_api_key field. mcp_connectors is the only non-contract key. A
  // stale snapshot (no declared dep key on a keyed model) reserves nothing
  // model-side — the blocker below stops the run before delivery anyway.
  const reservedDepKeys = new Set<string>([
    "mcp_connectors",
    ...(modelKeyName ? [modelKeyName] : []),
  ]);
  if (freeRouterRun) {
    if (DIRECT_CHAT_OPENROUTER_API_KEY) {
      contextItems.push({ description: FREE_ROUTER_DEP_KEY, value: DIRECT_CHAT_OPENROUTER_API_KEY });
    } else {
      addBlocker({
        kind: "config",
        code: "FREE_ROUTER_UNAVAILABLE",
        message: "Free via OpenRouter is unavailable on this deployment. Choose another model.",
      });
    }
  } else if (requirements.model.requiresKey === false) {
    // Keyless provider (e.g. ollama) — no credential demanded, and the
    // provider is excluded from the credentials catalog, so demanding a
    // key would be a requirement the runner can never satisfy. Nothing
    // delivered for the model.
  } else if (!modelKeyName) {
    // Stale snapshot: written before the declared dep key existed. The
    // schema rejects it at read time; this branch guards in-memory
    // callers. Guessing `<slug>_api_key` here would silently demand a
    // key nobody can save for door-slug providers — refuse instead.
    addBlocker({
      kind: "config",
      code: "AGENT_REQUIREMENTS_STALE",
      message: STALE_REQUIREMENTS_MESSAGE,
    });
  } else if (modelKey) {
    contextItems.push({ description: modelKeyName, value: modelKey });
  } else {
    // The banner names the VENDOR the key is saved under ("OpenAI"), not
    // the door slug — the member's fix is the same key either way.
    const provider = providerForDepKey(modelKeyName);
    const providerLabel = prettifyProviderLabel(provider);
    addBlocker({
      kind: "secret",
      code: "MODEL_KEY_MISSING",
      message: `This agent runs on ${requirements.model.id} — add your own ${providerLabel} key to run it.`,
      provider,
      fields: [{ key: fieldForDepKey(provider, modelKeyName), label: "API key" }],
      resolution: "add_to_agent",
    });
  }

  // --- Knowledge: the embedding provider's key. BYOK-only (no platform ---
  // fallback — knowledge never had one, consistent with tier dormancy) and
  // no quota change: the embedding spend rides the runner's own key, so a
  // knowledge-attached run is NOT a platform-key run. The dep key follows
  // the `<provider>_api_key` convention the dispatcher resolves the
  // embedder with (agent-builder/dispatcher.py resolves
  // `resolve_from_deps(deps, f"{embedder_cfg.provider}_api_key")` from the
  // run's EXISTING dependency context — no dedicated dep item), so the
  // gate demands exactly what the dispatcher reads.
  //
  // Delivery and blocker DEDUPE against the model check: when the model
  // demands the SAME dep key (an OpenAI model + OpenAI knowledge), the
  // model block above already delivered the key or produced the blocker —
  // pushing a second identical context item / blocker line would double
  // both (and the dispatcher's deps dict keys on the context description,
  // so a duplicate delivery would just overwrite itself). When the dep
  // keys DIFFER (an OpenRouter model + OpenAI knowledge), delivery is
  // per-need: BOTH keys ride the run, and the knowledge key gets its own
  // blocker line with its own remedy.
  if (requirements.knowledge?.provider) {
    const provider = requirements.knowledge.provider;
    const knowledgeDepKey = `${provider}_api_key`;
    reservedDepKeys.add(knowledgeDepKey);
    // The key is saved under the VENDOR (providerForDepKey of the dep key)
    // with the single "api_key" field — the same lookup shape the model
    // check uses. An empty provider can't reach here from the store (the
    // schema requires min(1)); an in-memory caller passing one gets no
    // demand, which degrades the same way the dispatcher does (strip +
    // warn, run without retrieval).
    const knowledgeProvider = providerForDepKey(knowledgeDepKey);
    const knowledgeKey =
      runnerFields[knowledgeProvider]?.[
        fieldForDepKey(knowledgeProvider, knowledgeDepKey)
      ];
    const modelCoversIt =
      modelKeyName === knowledgeDepKey && requirements.model.requiresKey !== false;
    // The requiresKey guard: a model row that names the same dep key but
    // is marked keyless (requiresKey false — a malformed platform row; the
    // live catalog pairs keyless with depKey null) delivered nothing, so
    // it does NOT cover the knowledge demand — the saved key must still
    // ride the run instead of being suppressed into a no-retrieval run.
    if (knowledgeKey && !modelCoversIt) {
      contextItems.push({ description: knowledgeDepKey, value: knowledgeKey });
    } else if (!knowledgeKey && !modelCoversIt) {
      addBlocker({
        kind: "secret",
        code: "KNOWLEDGE_KEY_MISSING",
        message: `This agent uses knowledge — add your own ${prettifyProviderLabel(knowledgeProvider)} key to run it.`,
        provider: knowledgeProvider,
        fields: [
          {
            key: fieldForDepKey(knowledgeProvider, knowledgeDepKey),
            label: "API key",
          },
        ],
        resolution: "add_to_agent",
      });
    }
  }

  // --- Tools: every dep of the credential contract must resolve, or the ---
  // toolkit is skipped for the run (fail-closed). Multi-credential toolkits
  // deliver one context item per field. Everything comes from the
  // requirements snapshot — no live catalog, no hardcode. A snapshot that
  // predates the credentials/provider fields parses with the provider
  // re-derived from the dep key and the single dep as the contract.
  //
  // Connection-backed tools are excluded from the generic credential loop:
  // their provider row supplies app credentials, access token, and account id
  // (the OAuth flow owns them; the /credentials page never shows them). One
  // toolkit can contribute many functions — resolve its connection once.
  const connectionResolutions = new Map<
    string,
    Awaited<ReturnType<typeof resolveConnectionDeps>>
  >();
  const connectionBlockersSeen = new Set<string>();
  const apps = new Map<string, string>();
  for (const tool of requirements.tools) {
    const app = appSlugForTool(tool.name);
    if (app) {
      apps.set(app, tool.label ?? app);
      continue;
    }
    if (tool.connection) {
      let resolution = connectionResolutions.get(tool.connection);
      if (!resolution) {
        resolution = checkOnly
          ? await resolveConnectionDeps(user.id, tool.connection, true)
          : await resolveConnectionDeps(user.id, tool.connection);
        connectionResolutions.set(tool.connection, resolution);
      }
      if (resolution.ok) {
        for (const key of resolution.deps.reservedDepKeys) {
          reservedDepKeys.add(key);
        }
        for (const item of resolution.deps.contextItems) {
          contextItems.push(item);
        }
      } else if (!connectionBlockersSeen.has(tool.connection)) {
        connectionBlockersSeen.add(tool.connection);
        addBlocker(resolution.blocker);
      }
      continue;
    }
    // A present credential contract is authoritative even when the legacy
    // single-dep field is null (upstream row inconsistency) — skipping it
    // would let a tool the gate can never satisfy run unrequested and
    // fail mid-run. Fail closed: demand the contract's deps.
    const toolCredentials = toolCredentialContract(tool);
    if (!toolCredentials) continue;
    const { provider, fields: contract } = toolCredentials;
    for (const cred of contract) reservedDepKeys.add(cred.depKey);
    const fields = runnerFields[provider] ?? {};
    const missing = contract.filter(
      (c) => !fields[fieldForDepKey(provider, c.depKey)],
    );
    if (missing.length === 0) {
      for (const cred of contract) {
        contextItems.push({
          description: cred.depKey,
          value: fields[fieldForDepKey(provider, cred.depKey)],
        });
      }
    } else {
      const toolLabel = tool.label ?? tool.name;
      const providerLabel = prettifyProviderLabel(provider);
      const noun = contract.length > 1 ? "credentials" : "key";
      addBlocker({
        kind: "secret",
        code: "TOOL_CREDENTIALS_MISSING",
        message: `This agent uses ${toolLabel} — add your own ${providerLabel} ${noun} to run it.`,
        provider,
        fields: missing.map((cred) => ({
          key: fieldForDepKey(provider, cred.depKey),
          label: cred.label,
        })),
        resolution: "add_to_agent",
        meta: { tool: tool.name },
      });
    }
  }

  if (apps.size) {
    reservedDepKeys.add(COMPOSIO_ACCOUNTS_DEP);
    if (!appsEnabled()) {
      addBlocker({
        kind: "config",
        code: "APPS_UNAVAILABLE",
        message: "This agent needs Apps. Ask your TackUI administrator to enable them.",
      });
    } else {
      try {
        const active = await getActiveAppConnections(user.id, new Set(apps.keys()));
        for (const [app, name] of apps) {
          if (!active.has(app)) {
            addBlocker({
              kind: "connection",
              code: "APP_CONNECTION_REQUIRED",
              stage: "oauth",
              provider: app,
              providerLabel: name,
              message: `Connect your ${name} account to run this agent.`,
              meta: { authUrl: appAuthorizePath(app) },
            });
          }
        }
        if (!checkOnly && active.size === apps.size) {
          contextItems.push({ description: COMPOSIO_ACCOUNTS_DEP, value: JSON.stringify(Object.fromEntries(active)) });
        }
      } catch {
        addBlocker({
          kind: "config",
          code: "APPS_UNAVAILABLE",
          message: "Couldn’t verify your app connections. Try again shortly.",
        });
      }
    }
  }

  // Catalog IDs resolve only through the approved directory. Workspace and
  // legacy bindings keep the existing org-scoped, stable-ID lookup.
  const workspaceRefs = requirements.connectors.filter(({ approvedMcp }) => !approvedMcp);
  const approvedRefs = requirements.connectors.filter(({ approvedMcp }) => approvedMcp);
  const mcpPayload: Record<string, { token: string }> = {};
  if (approvedRefs.length) {
    const approved = installedFromCatalog ? await listApprovedMcpServers() : [];
    const byId = new Map(approved.map((server) => [server.id, server]));
    for (const ref of approvedRefs) {
      const server = byId.get(ref.approvedMcp!.serverId);
      if (!server || approvedMcpConnectorId(server.id) !== ref.id) {
        addBlocker({
          kind: "config",
          code: "APPROVED_MCP_UNAVAILABLE",
          message: `${ref.name} is no longer available. Ask the platform admin to restore access or contact the listing author.`,
        });
        continue;
      }

      const provider = approvedMcpCredentialProvider(server.id);
      const token = server.authMode === "bearer" ? runnerFields[provider]?.token : "";
      if (token === undefined || (server.authMode === "bearer" && !token)) {
        addBlocker({
          kind: "secret",
          code: "APPROVED_MCP_TOKEN_MISSING",
          message: `Add your ${server.name} token to use this connection.`,
          provider, providerLabel: server.name,
          fields: [{ key: "token", label: "Bearer token" }],
          resolution: "add_to_agent",
        });
        continue;
      }
      mcpPayload[ref.id] = { token };
    }
  }
  if (workspaceRefs.length) {
    const connectors = await getConnectorsByIds(user.orgId, workspaceRefs.map(({ id }) => id));
    const missing = workspaceRefs.filter(({ id }) => !connectors.has(id));
    if (missing.length > 0) {
      const names = missing.map((c) => c.name);
      addBlocker({
        kind: "tool",
        code: "MCP_CONNECTOR_MISSING",
        message: `This agent needs these workspace MCP servers: ${names.join(", ")}. ${installedFromCatalog
          ? "Choose a workspace server that provides the required tools."
          : "Ask a workspace admin to add the missing servers, then select them in the agent builder."}`,
        resolution: "add_connector",
        meta: { connectors: missing.map(({ id, name }) => ({ id, name })) },
      });
    }
    const unreadable = [...connectors.values()].filter((connector) => connector.tokenUndecryptable);
    if (unreadable.length > 0) {
      const names = unreadable.map((c) => c.name);
      addBlocker({
        kind: "tool",
        code: "MCP_CONNECTOR_UNREADABLE",
        message: `A workspace admin needs to re-enter the saved MCP server token for ${names.join(", ")} before this agent can run.`,
        resolution: "add_connector",
        meta: { connectors: unreadable.map(({ id, name }) => ({ id, name })) },
      });
    }
    for (const connector of connectors.values()) {
      if (!connector.tokenUndecryptable) mcpPayload[connector.id] = { token: connector.token };
    }
  }
  if (Object.keys(mcpPayload).length) {
    contextItems.push({ description: "mcp_connectors", value: JSON.stringify(mcpPayload) });
  }

  if (agent?.dataSourceIds?.length) {
    reservedDepKeys.add(DATA_SOURCE_DEP);
    try {
      const sources = await Promise.all(agent.dataSourceIds.map((id) => loadDataSource(user.orgId, id)));
      if (!sources.every((source) => source !== null) || !AGENTOS_JWT_SECRET || !agent.remoteAgentId) {
        throw new Error("Data source unavailable.");
      }
      if (!checkOnly) {
        const guides = Object.fromEntries(sources.flatMap(({ id, guide }) => guide ? [[id, guide]] : []));
        const grant = jwt.sign({
          agent_id: agent.remoteAgentId,
          org_id: user.orgId,
          sources: sources.map(({ id, name, settings, secret }) => ({ id, name, settings, secret })),
          ...(Object.keys(guides).length ? { guides } : {}),
        }, AGENTOS_JWT_SECRET, {
          algorithm: "HS256", audience: "tackui-data-sources", subject: user.id, expiresIn: "2m",
        });
        contextItems.push({ description: DATA_SOURCE_DEP, value: grant });
      }
    } catch {
      addBlocker({
        kind: "config",
        code: "DATA_SOURCE_UNAVAILABLE",
        message: "An attached data source is unavailable. Open the agent builder to replace or remove it, or ask a workspace admin to reconnect it.",
      });
    }
  }

  // Aggregated 402 — every resolvable blocker in one response. This phase
  // runs before the concurrent slot is acquired, so a refused run holds
  // nothing and consumes nothing.
  if (blockers.length > 0) {
    return {
      response: NextResponse.json(
        {
          error: blockerMessages.join(" "),
          code: "AGENT_REQUIREMENTS_MISSING",
          blockers,
        },
        { status: 402 },
      ),
      contextItems: [],
      platformKeyRun: false,
      reservedDepKeys: [...reservedDepKeys],
      blockers,
    };
  }

  // Final by-description dedupe — the single-delivery invariant, made
  // structural. The model-vs-knowledge check above dedupes only that one
  // pair, and it establishes keep-the-FIRST-item as the convention (the
  // model's delivery is pushed first; the knowledge branch pushes nothing
  // when the model covers the key). A tool contract can still name a dep
  // key another branch delivered (an OpenAI-keyed tool + OpenAI knowledge
  // on an OpenRouter model → two `openai_api_key` items), and two tool
  // contracts can share a key. agno's `extract_context` keys the deps
  // dict by description (last-wins), so duplicates never changed what the
  // run saw — but the gate itself delivers one item per dep key, whatever
  // demanded it. Every branch resolves the same saved credential field
  // for a given dep key, so the first occurrence is the right survivor.
  const deliveredDepKeys = new Set<string>();
  const dedupedContextItems = contextItems.filter((item) => {
    if (deliveredDepKeys.has(item.description)) return false;
    deliveredDepKeys.add(item.description);
    return true;
  });

  return {
    response: null,
    contextItems: dedupedContextItems,
    platformKeyRun,
    ...(freeRouterRun && { freeRouterRun }),
    reservedDepKeys: [...reservedDepKeys],
    blockers: [],
  };
}

/**
 * Quota phase — consume the platform-key daily quota when the run will
 * use the platform key. MUST be called AFTER the concurrent slot is
 * acquired: a 429 at the cap happens before this, so a run refused at
 * the cap never burns a daily platform-key run. A run that passes this
 * and fails mid-stream still legitimately consumed (the platform key was
 * spent). SaaS-only; self-host short-circuits (the operator pays the
 * platform key bill, and the self-host sentinel quota is null anyway).
 */
export async function consumeBuilderRunQuota(
  user: RequestUser,
  platformKeyRun: boolean,
): Promise<NextResponse | null> {
  if (!SAAS_MODE || !platformKeyRun) return null;
  const { plan, limits } = await getEnforcementLimits(user.orgId);
  if (limits.platformDailyQuota === null) return null;
  const quota = consumePlatformKeyQuota(user.id, limits.platformDailyQuota);
  if (quota.allowed) return null;
  const resetsAt = quota.resetAt;
  const upgradeClause = plan === "free" ? " Upgrade to Pro for more usage." : "";
  return NextResponse.json(
    {
      error: `You've reached your daily limit for platform-key runs — you can run again in ${formatCountdown(resetsAt - Date.now())}.${upgradeClause}`,
      code: "PLATFORM_QUOTA_EXCEEDED",
      resetsAt,
    },
    { status: 402 },
  );
}

/**
 * Deterministic blocker resolver (plan §7.4 `needs_tool`).
 *
 * A tool gap must not become a guess. The resolver checks, in order: the
 * agent snapshot's attached tools, the platform catalog (including disabled
 * entries), the org's MCP connectors, and a small code-owned alias table.
 * The outcome names the one actor who can actually fix the gap — the agent's
 * author, the org admin, or the platform admin — and never escalates an
 * unknown capability to "ask an admin".
 *
 * The pure `resolveToolGap` is the testable core; `evaluateToolBlocker` loads
 * the data and also handles the gate's connector-id blocker shape (missing or
 * unreadable MCP connectors).
 */

import { getAgent } from "@/lib/agents/agent-store";
import type { AgentEntry } from "@/lib/agents/agents.config";
import {
  fetchPlatformCatalog,
  type PlatformCatalog,
} from "@/lib/agents/builder";
import {
  getConnectorsByIds,
  listConnectors,
  type PublicConnector,
} from "@/lib/connectors/connector-store";
import { SAAS_MODE } from "@/lib/config/saas";
import type {
  ToolBlockerCandidate,
  ToolBlockerOutcome,
  ToolBlockerRequest,
  ToolBlockerResolutionKind,
} from "./blockers";
import type { Mission } from "./types";

/** Normalize a label for matching: lower-case alphanumerics only. */
function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Normalize a service name for matching: lower-case alphanumerics, with every
 * trailing product qualifier stripped ("Etsy API v3", "Etsy API" and "etsy"
 * must be the same key, likewise "Shopify app"). Deliberately does NOT split
 * on spaces: the bug this replaces matched any single shared token, so an
 * attached Google Calendar toolkit satisfied a Google Sheets gap.
 */
function matchKey(value: string | null | undefined): string {
  let normalized = normalize(value ?? "");
  // Stacked suffixes are common ("google sheets api v4"); strip until stable.
  for (;;) {
    const next = normalized.replace(
      /(api|app|service|mcp|tool|integration|connector|plugin|v\d+)$/,
      "",
    );
    if (next === normalized) break;
    normalized = next;
  }
  return normalized;
}

/**
 * Product tokens that identify a capability rather than the vendor. A bare
 * vendor token ("google") must not match the wrong product (Calendar vs
 * Sheets), but a product token ("sheets") may match a callable name
 * ("google_sheets_append") or a connector's display name ("Sheet Sync").
 */
const VENDOR_TOKENS = new Set([
  "google",
  "microsoft",
  "meta",
  "amazon",
  "aws",
  "apple",
  "adobe",
  "salesforce",
]);

const TOKEN_STOPWORDS = new Set([
  "api",
  "app",
  "mcp",
  "service",
  "tool",
  "tools",
  "integration",
  "connector",
  "plugin",
  // Generic qualifiers that name no product by themselves: without these,
  // "Stripe Integration" would match any "*_integration_*" toolkit and
  // "Shopify Admin API" any "*_admin_*" toolkit.
  "admin",
  "manager",
  "sync",
  "data",
  "account",
  "workspace",
]);

function tokenStem(token: string): string {
  return token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token;
}

/** The vendor words in a service name (used to keep products apart). */
function serviceVendors(value: string | null | undefined): string[] {
  const vendors = new Set<string>();
  for (const part of (value ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (VENDOR_TOKENS.has(part)) vendors.add(part);
  }
  return [...vendors];
}

/** The product words in a service name (vendors and qualifiers removed). */
function serviceTokens(value: string | null | undefined): string[] {
  const tokens = new Set<string>();
  for (const part of (value ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
    const stem = tokenStem(part);
    if (
      part.length < 4 ||
      TOKEN_STOPWORDS.has(part) ||
      TOKEN_STOPWORDS.has(stem) ||
      VENDOR_TOKENS.has(part)
    ) {
      continue;
    }
    tokens.add(stem);
  }
  return [...tokens];
}

function matchesProductToken(
  candidate: string | null | undefined,
  tokens: string[],
  vendorTokens: string[],
): boolean {
  if (!candidate || tokens.length === 0) return false;
  // A product word alone is not enough across vendors: an "excel_add_sheet"
  // function must not satisfy a Google Sheets gap. When the service names a
  // known vendor, the candidate (name or URL) must name it too.
  if (vendorTokens.length > 0) {
    const normalized = normalize(candidate);
    if (!vendorTokens.some((vendor) => normalized.includes(vendor))) {
      return false;
    }
  }
  for (const part of candidate.toLowerCase().split(/[^a-z0-9]+/)) {
    if (part.length >= 4 && tokens.includes(tokenStem(part))) return true;
  }
  return false;
}

/**
 * True when `candidate` names the same service. The key must appear whole
 * inside the candidate (after normalization), so "googlecalendarlist" does
 * not match "googlesheets"; very short keys are compared as whole words, so
 * "git" does not match the "git" inside "digitalocean". A candidate field is
 * checked on its own, never concatenated with its neighbours.
 */
function matchesKey(
  candidate: string | null | undefined,
  key: string,
): boolean {
  if (key.length < 3) return false;
  if (key.length < 4) {
    return (candidate ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((part) => part === key);
  }
  const normalized = normalize(candidate ?? "");
  return normalized.length > 0 && normalized.includes(key);
}

/** Either the whole service key or one of its product words matches. */
function matchesService(
  candidate: string | null | undefined,
  key: string,
  tokens: string[],
  vendorTokens: string[],
): boolean {
  return (
    matchesKey(candidate, key) ||
    matchesProductToken(candidate, tokens, vendorTokens)
  );
}

interface ToolAlias {
  label: string;
  kind: "toolkit" | "connector";
}

/**
 * Code-owned service aliases. Only consulted when the live catalog and the
 * connector store have no match: they turn "unknown capability" into a
 * specific, honest next step instead of a generic admin request.
 */
const TOOL_ALIASES: Record<string, ToolAlias> = {
  etsy: { label: "Etsy", kind: "toolkit" },
  shopify: { label: "Shopify", kind: "toolkit" },
  youtube: { label: "YouTube", kind: "connector" },
  googlesheets: { label: "Google Sheets", kind: "connector" },
  sheets: { label: "Google Sheets", kind: "connector" },
  airtable: { label: "Airtable", kind: "connector" },
  notion: { label: "Notion", kind: "connector" },
  github: { label: "GitHub", kind: "connector" },
  googlecalendar: { label: "Google Calendar", kind: "connector" },
  gmail: { label: "Gmail", kind: "connector" },
};

export interface ResolveToolGapInput {
  service: string | null;
  capability: string | null;
  /** The mission's agent, or null when it no longer exists. */
  agent: Pick<AgentEntry, "requirements"> | null;
  connectors: Array<Pick<PublicConnector, "id" | "name" | "url">>;
  /** null = the platform catalog could not be read. */
  catalog: PlatformCatalog | null;
  saasMode: boolean;
}

function authorActor(): ToolBlockerOutcome["actor"] {
  return { kind: "author", name: null };
}

function orgAdminActor(): ToolBlockerOutcome["actor"] {
  return { kind: "org_admin", name: null };
}

function platformAdminActor(saasMode: boolean): ToolBlockerOutcome["actor"] {
  return {
    kind: "platform_admin",
    // SaaS copy stays role-based ("Platform admin"); a self-host operator is
    // the person reading the card.
    name: saasMode ? null : "the operator",
  };
}

function developerActor(): ToolBlockerOutcome["actor"] {
  return { kind: "developer", name: null };
}

function outcome(
  resolution: ToolBlockerResolutionKind,
  actor: ToolBlockerOutcome["actor"],
  reason: string,
  options: {
    attached?: boolean;
    candidates?: ToolBlockerCandidate[];
    catalogAvailable?: boolean;
  } = {},
): ToolBlockerOutcome {
  return {
    attached: options.attached === true,
    resolution,
    actor,
    reason,
    candidates: options.candidates ?? [],
    catalogAvailable: options.catalogAvailable !== false,
  };
}

type RequirementTool = NonNullable<AgentEntry["requirements"]>["tools"][number];

/**
 * The toolkit a stored tool belongs to. `requirements.tools` is one entry per
 * FUNCTION, so the default "take the whole toolkit" attach yields several
 * entries sharing one `provider`; that must count as the toolkit being
 * attached. Older snapshots may lack a provider, in which case the function
 * name's first segment is the best available toolkit hint.
 */
function toolkitKey(
  tool: Pick<RequirementTool, "name" | "label" | "provider">,
): string {
  const provider = matchKey(tool.provider);
  if (provider) return provider;
  const prefix = normalize(tool.name.split("_")[0] ?? "");
  return prefix.length >= 3
    ? prefix
    : matchKey(tool.name) || matchKey(tool.label);
}

interface AttachedToolMatch {
  tools: RequirementTool[];
}

function findAttachedTool(
  agent: Pick<AgentEntry, "requirements"> | null,
  key: string,
  tokens: string[],
  vendorTokens: string[],
): AttachedToolMatch | null {
  if (!key) return null;
  const matches = (agent?.requirements?.tools ?? []).filter(
    (tool) =>
      matchesService(tool.name, key, tokens, vendorTokens) ||
      matchesService(tool.label, key, tokens, vendorTokens) ||
      matchesService(tool.provider, key, tokens, vendorTokens),
  );
  if (matches.length === 0) return null;
  // Several functions of one toolkit are one attachment. Matches spanning
  // distinct toolkits ("google" with Calendar and Sheets attached) stay
  // ambiguous and fall through to the catalog instead of claiming a match.
  const toolkits = new Set(matches.map((tool) => toolkitKey(tool)));
  if (toolkits.size !== 1) return null;
  // A provider-less legacy snapshot groups by function prefix, which for
  // Google Calendar and Google Sheets is just "google". A bare vendor gap
  // must not read that as one toolkit; product-level names still do.
  const providerless = matches.every((tool) => !matchKey(tool.provider));
  if (
    providerless &&
    vendorTokens.length > 0 &&
    matches.length > 1 &&
    toolkits.has(key)
  ) {
    return null;
  }
  return { tools: matches };
}

/**
 * Function names written verbatim in a capability string, e.g.
 * ``"create_image (square PNG product image)"`` → ``["create_image"]``.
 * The model names the exact tool it wanted; matching that beats a fuzzy
 * product-word overlap, because "image" also matches an unrelated toolkit's
 * ``upload_listing_image`` and makes an attached Etsy toolkit look like the
 * image generator (or makes two toolkits look like competing candidates).
 */
function capabilityFunctionNames(
  capability: string | null | undefined,
): string[] {
  const names = new Set<string>();
  for (const match of (capability ?? "")
    .toLowerCase()
    .matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) {
    names.add(match[0]);
  }
  return [...names];
}

function findAttachedFunction(
  agent: Pick<AgentEntry, "requirements"> | null,
  names: string[],
): AttachedToolMatch | null {
  if (names.length === 0) return null;
  const matches = (agent?.requirements?.tools ?? []).filter((tool) =>
    names.includes(tool.name.toLowerCase()),
  );
  if (matches.length === 0) return null;
  const toolkits = new Set(matches.map((tool) => toolkitKey(tool)));
  if (toolkits.size !== 1) return null;
  return { tools: matches };
}

function attachedToolLabel(match: AttachedToolMatch): string {
  const first = match.tools[0]!;
  return match.tools.length === 1
    ? first.label || first.name
    : `${match.tools.length} functions from the ${
        first.provider || first.label || first.name
      } toolkit`;
}

export function resolveToolGap(input: ResolveToolGapInput): ToolBlockerOutcome {
  const serviceKey = matchKey(input.service);
  const tokens = serviceTokens(input.service);
  const vendors = serviceVendors(input.service);
  if (!serviceKey) {
    return outcome(
      "build_integration",
      developerActor(),
      "This blocker doesn't name the tool or service it needs.",
      { catalogAvailable: input.catalog !== null },
    );
  }

  // A capability that names a function verbatim ("create_image (...)") is
  // matched by that exact function name, never by fuzzy product words: the
  // same "image" word also appears in unrelated toolkits.
  const namedFunctions = capabilityFunctionNames(input.capability);
  const attached =
    namedFunctions.length > 0
      ? findAttachedFunction(input.agent, namedFunctions)
      : findAttachedTool(input.agent, serviceKey, tokens, vendors);
  if (attached) {
    return outcome(
      "add_to_agent",
      authorActor(),
      `${attachedToolLabel(attached)} ${
        attached.tools.length === 1 ? "is" : "are"
      } already attached to the agent — retry the mission and it can use it.`,
      { attached: true, catalogAvailable: input.catalog !== null },
    );
  }

  const catalogTools = input.catalog?.tools ?? [];
  const exactFunctionHits =
    namedFunctions.length > 0
      ? catalogTools.filter((tool) =>
          (tool.functions ?? []).some((fn) =>
            namedFunctions.includes(fn.toLowerCase()),
          ),
        )
      : [];
  const catalogHits =
    namedFunctions.length > 0
      ? exactFunctionHits
      : catalogTools.filter(
          (tool) =>
            matchesService(tool.slug, serviceKey, tokens, vendors) ||
            matchesService(tool.label, serviceKey, tokens, vendors) ||
            (tool.functions ?? []).some((fn) =>
              matchesService(fn, serviceKey, tokens, vendors),
            ),
        );
  const healthyHit = catalogHits.find(
    (tool) => tool.enabled && tool.available && tool.deliverable,
  );
  const disabledHit = catalogHits.find(
    (tool) => !tool.enabled && tool.available,
  );
  const unusableHit = catalogHits.find(
    (tool) => tool.enabled && (!tool.available || !tool.deliverable),
  );

  const connectorHits = input.connectors.filter(
    (connector) =>
      matchesService(connector.name, serviceKey, tokens, vendors) ||
      matchesService(connector.url, serviceKey, tokens, vendors),
  );
  const attachedConnectorIds = new Set(
    (input.agent?.requirements?.connectors ?? []).map((connector) => connector.id),
  );
  // Identity is the stored connector id only: two connectors can share a
  // display name, and a replaced connector keeps its name but gets a new id.
  const unattachedConnector = connectorHits.find(
    (connector) => !attachedConnectorIds.has(connector.id),
  );
  const attachedConnector = connectorHits.find((connector) =>
    attachedConnectorIds.has(connector.id),
  );

  const candidates: ToolBlockerCandidate[] = [
    ...catalogHits.map((tool) => ({
      label: `${tool.label} (toolkit)`,
      action: (tool.enabled && tool.available && tool.deliverable
        ? "add_to_agent"
        : tool.available && !tool.enabled
          ? "enable_toolkit"
          : "build_integration") as ToolBlockerResolutionKind,
    })),
    ...connectorHits.map((connector) => ({
      label: `${connector.name} (connector)`,
      action: "add_connector" as ToolBlockerResolutionKind,
    })),
  ];

  if (healthyHit) {
    const healthyHits = catalogHits.filter(
      (tool) => tool.enabled && tool.available && tool.deliverable,
    );
    return outcome(
      "add_to_agent",
      authorActor(),
      healthyHits.length > 1
        ? `Several toolkits can provide this (${healthyHits.map((tool) => tool.label).join(", ")}) — attach one to the agent.`
        : `The ${healthyHit.label} toolkit is available on this platform but is not attached to the agent.`,
      { candidates, catalogAvailable: true },
    );
  }
  if (disabledHit) {
    return outcome(
      "enable_toolkit",
      platformAdminActor(input.saasMode),
      `The ${disabledHit.label} toolkit is installed but disabled on this platform.`,
      { candidates, catalogAvailable: true },
    );
  }
  if (unusableHit) {
    return outcome(
      "build_integration",
      developerActor(),
      `The ${unusableHit.label} toolkit is installed but can't run on this platform (unavailable or its credentials can't be delivered).`,
      { candidates, catalogAvailable: true },
    );
  }
  if (unattachedConnector) {
    return outcome(
      "add_connector",
      authorActor(),
      `The ${unattachedConnector.name} connector exists in this org — attach it to the agent.`,
      { candidates, catalogAvailable: true },
    );
  }
  if (attachedConnector) {
    return outcome(
      "add_connector",
      authorActor(),
      `The ${attachedConnector.name} connector is already attached to the agent — retry the mission.`,
      { attached: true, candidates, catalogAvailable: true },
    );
  }

  // The catalog read is the only evidence that a toolkit exists. When it is
  // unavailable, say so instead of claiming the capability does not exist.
  if (!input.catalog) {
    return outcome(
      "build_integration",
      developerActor(),
      "Couldn't check the platform tool catalog — try again shortly.",
      { catalogAvailable: false },
    );
  }

  const aliasEntry = Object.entries(TOOL_ALIASES)
    // Longest alias first: "googlesheets" must win over "sheets".
    .sort(([a], [b]) => b.length - a.length)
    .find(([key]) => serviceKey.includes(key));
  if (aliasEntry) {
    const alias = aliasEntry[1];
    if (alias.kind === "connector") {
      return outcome(
        "add_connector",
        orgAdminActor(),
        `No ${alias.label} connector is configured in this org yet.`,
        { candidates },
      );
    }
    return outcome(
      "build_integration",
      developerActor(),
      `The ${alias.label} toolkit isn't available on this platform yet.`,
      { candidates },
    );
  }

  return outcome(
    "build_integration",
    developerActor(),
    `No toolkit or connector can do "${input.capability ?? input.service ?? "this"}" yet.`,
  );
}

/**
 * Load the resolver's inputs and evaluate one stored tool blocker. Handles
 * both shapes:
 *
 * - `{connectors: [{id, name}]}` — the run gate's missing/unreadable MCP
 *   connector blocker. Fixed when every referenced connector exists and its
 *   token is readable.
 * - `{service, capability}` — an agent-reported tool gap.
 */
export async function evaluateToolBlocker(
  mission: Mission,
  request: ToolBlockerRequest,
): Promise<ToolBlockerOutcome> {
  if (request.connectors.length > 0) {
    // The gate checks the agent's CURRENT requirements snapshot, so the
    // blocker's frozen ids are evidence only, not the thing to re-check: a
    // deleted-and-recreated connector gets a new id, and the documented fix
    // (re-add, re-save the agent) would otherwise 409 forever.
    const agent = await getAgent(mission.agentId, mission.orgId);
    if (!agent) {
      return outcome(
        "add_to_agent",
        authorActor(),
        "The mission's agent no longer exists.",
      );
    }
    const required = agent.requirements?.connectors ?? [];
    const candidates =
      required.length > 0
        ? required.map((connector) => ({
            label: `${connector.name} (connector)`,
            action: "add_connector" as ToolBlockerResolutionKind,
          }))
        : request.connectors.map((connector) => ({
            label: `${connector.name} (connector)`,
            action: "add_connector" as ToolBlockerResolutionKind,
          }));
    if (required.length === 0) {
      return outcome(
        "add_connector",
        orgAdminActor(),
        "The agent no longer requires any connectors — retry the mission.",
        { attached: true, candidates },
      );
    }
    const configured = await getConnectorsByIds(
      mission.orgId,
      required.map((connector) => connector.id),
    );
    const missing = required.filter((connector) => {
      const stored = configured.get(connector.id);
      return !stored || stored.tokenUndecryptable;
    });
    if (missing.length > 0) {
      return outcome(
        "add_connector",
        orgAdminActor(),
        `${missing.map((connector) => connector.name).join(", ")} ${
          missing.length === 1 ? "still needs" : "still need"
        } to be added (with a readable token) by an org admin, then the agent re-saved.`,
        { candidates },
      );
    }
    return outcome(
      "add_connector",
      orgAdminActor(),
      "The agent's connectors are configured — retry the mission.",
      { attached: true, candidates },
    );
  }

  const agent = await getAgent(mission.agentId, mission.orgId);
  if (!agent) {
    return outcome(
      "add_to_agent",
      authorActor(),
      "The mission's agent no longer exists.",
      { catalogAvailable: true },
    );
  }

  // Fast path: the agent snapshot proves the tool is attached, no network
  // call needed. Several functions of one toolkit count as one attachment;
  // matches spanning distinct toolkits (a bare "google") stay ambiguous and
  // fall through to the full resolver.
  const serviceKey = matchKey(request.service);
  const tokens = serviceTokens(request.service);
  const vendors = serviceVendors(request.service);
  if (findAttachedTool(agent, serviceKey, tokens, vendors)) {
    return resolveToolGap({
      service: request.service,
      capability: request.capability,
      agent,
      connectors: [],
      catalog: null,
      saasMode: SAAS_MODE,
    });
  }

  const [connectors, catalog] = await Promise.all([
    listConnectors(mission.orgId),
    fetchPlatformCatalog().catch(() => null),
  ]);

  return resolveToolGap({
    service: request.service,
    capability: request.capability,
    agent,
    connectors: connectors.map((connector) => ({
      id: connector.id,
      name: connector.name,
      url: connector.url,
    })),
    catalog,
    saasMode: SAAS_MODE,
  });
}

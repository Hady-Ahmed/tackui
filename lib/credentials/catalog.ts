/**
 * The BYOK credential catalog — derived from the AgentOS platform, never
 * hardcoded. LLM providers come from the distinct key-requiring providers in
 * GET /platform/models; tool providers from the tools catalog's credential
 * contracts. Adding a tool or model provider to the platform automatically
 * adds it here — zero tackui code, not even env.
 *
 * Each provider carries its FIELD LIST — the named constructor arguments the
 * AgentOS per-run delivery fills. Single-key providers (LLM providers,
 * single-key toolkits like tavily) have one field, "api_key"; multi-
 * credential toolkits (the X toolkit) list several. The wire dep key for a
 * field is `<provider>_<field>` — one convention from the catalog through
 * the key UI, run-gate 402s, per-run delivery, and the toolkit constructor.
 *
 * The single source of truth is the AgentOS. When it is unreachable, the
 * catalog fetch fails gracefully (`catalog: null` + a caller-safe message)
 * and the saved-credentials store keeps working — only NEW keys are
 * blocked, because PUT validates against the live catalog.
 */

import {
  fetchAgentosModels,
  fetchBuilderTools,
  fetchKnowledgeConfig,
  type AgentosModel,
  type AgentosTool,
  type KnowledgeConfig,
} from "@/lib/agents/builder";

export type CredentialKind = "llm" | "tool";

/** One named secret field of a provider's connect form. */
export interface CredentialField {
  /** The constructor arg name (e.g. "api_key", "consumer_key"). */
  key: string;
  /** Display copy for the form field (e.g. "API key"). */
  label: string;
}

/** One derived provider: what it's for, its dep key, and its display label. */
export interface CredentialCatalogEntry {
  provider: string;
  kind: CredentialKind;
  /** The AG-UI context dep key the runner delivers (e.g. "tavily_api_key").
   *  For multi-credential providers this is the FIRST credential's dep key —
   *  `fields` is the full contract. */
  keyName: string;
  /** Display copy derived from the provider slug. */
  label: string;
  /** The named fields this provider's connect form renders. */
  fields: CredentialField[];
}

export type CredentialsCatalog = Record<string, CredentialCatalogEntry>;

/**
 * The dep key → provider slug convention: `<provider>_<field>` (e.g.
 * `tavily_api_key`, `x_consumer_key`). The AgentOS derives the dep key from
 * the toolkit slug + constructor arg, so the slug derivation is mechanical —
 * never a provider list. NOTE: for multi-field providers this cannot recover
 * the provider from the dep key alone (a field boundary is ambiguous) — the
 * catalog's `toolkit` slug is the source there; this helper stays for
 * single-key shapes and back-compat snapshots.
 */
export function providerForDepKey(keyName: string): string {
  return keyName.endsWith("_api_key") ? keyName.slice(0, -"_api_key".length) : keyName;
}

/**
 * Display-label helpers live in ./label.ts — pure string functions, so
 * client components can share the exact same acronym-correcting prettifier
 * instead of keeping drifting copies. Re-exported here so existing server
 * imports keep working.
 */
export { prettifyProviderLabel, prettifyFieldLabel } from "./label";
import { prettifyProviderLabel, prettifyFieldLabel } from "./label";
import { logWarn } from "@/lib/log/error";

/**
 * The field name a provider's dep key carries: the dep key is
 * `<provider>_<field>`, so with the provider known the field is the rest.
 * "tavily_api_key" + "tavily" → "api_key"; "x_consumer_key" + "x" →
 * "consumer_key".
 */
export function fieldForDepKey(provider: string, depKey: string): string {
  const prefix = `${provider}_`;
  return depKey.startsWith(prefix) ? depKey.slice(prefix.length) : depKey;
}

/**
 * Derive the credentials catalog from the two platform catalogs. A provider
 * that appears in both keeps its first (LLM) entry.
 *
 * The knowledge capability extends the derivation: when the platform's
 * knowledge capability is enabled but its embedding provider has no entry,
 * one is added — otherwise a deployment whose models catalog carries no
 * OpenAI provider can't save the key the knowledge contract demands (the
 * uploads would 400 forever: dead knowledge). The label/keyName derive
 * from the embedding config's provider (`<provider>_api_key` convention —
 * never a hardcoded list); `kind` is "tool" because the key powers the
 * agent's knowledge-search TOOL calls (the run gate matches the dep key,
 * which the row satisfies whatever its kind).
 */
export function deriveCredentialsCatalog(
  models: AgentosModel[],
  tools: AgentosTool[],
  knowledge?: KnowledgeConfig,
): CredentialsCatalog {
  const catalog: CredentialsCatalog = {};
  for (const m of models) {
    if (m.requires_key === false) continue; // keyless provider (e.g. ollama)
    // The credential provider is the VENDOR, not the catalog slug: one
    // vendor's API doors (openai-chat + openai-responses) share the
    // vendor's single key, declared in the platform's dep_key — so both
    // doors collapse into one "OpenAI" entry instead of a second form the
    // runner could never fill. dep_key is declared on every keyed model;
    // keyless models returned above.
    if (!m.dep_key) {
      // A keyed model without a declared dep key is a broken platform row
      // (the catalog guarantees one). Fail closed — never slug-guess the
      // vendor — but make the degradation observable: the credentials page
      // would otherwise silently offer no entry for that model's vendor.
      console.warn(
        `[credentials] platform model '${m.provider}:${m.id}' is keyed but declares no dep_key — ` +
          `no credential entry offered for it`,
      );
      continue;
    }
    const provider = providerForDepKey(m.dep_key);
    if (!provider || catalog[provider]) continue;
    catalog[provider] = {
      provider,
      kind: "llm",
      keyName: m.dep_key, // declared, not derived
      label: prettifyProviderLabel(provider),
      fields: [{ key: "api_key", label: "API key" }],
    };
  }
  for (const t of tools) {
    // Connection-backed toolkits have no per-run credential form — their
    // app credentials, token, and account id are managed by the OAuth flow at
    // /connections. Showing a duplicate provider key form here would imply the
    // generic store can satisfy the run gate, which it cannot.
    if (t.connection) continue;
    if (!t.requires_key || t.credentials.length === 0) continue;
    // The toolkit slug is the provider — dep keys derive from it, so a
    // multi-credential toolkit's fields all land under one provider. The
    // mechanical derivation stays as the fallback for slug-less shapes.
    const provider = t.toolkit || providerForDepKey(t.requires_key);
    const fields: CredentialField[] = [];
    for (const cred of t.credentials) {
      const key = fieldForDepKey(provider, cred.dep_key);
      if (fields.some((f) => f.key === key)) continue;
      fields.push({ key, label: prettifyFieldLabel(cred.label) });
    }
    if (fields.length === 0) continue;
    const existing = catalog[provider];
    if (existing) {
      // Same provider serving models and tools (e.g. openai): keep the LLM
      // entry, union any tool fields it doesn't already declare.
      for (const f of fields) {
        if (!existing.fields.some((g) => g.key === f.key)) existing.fields.push(f);
      }
      continue;
    }
    catalog[provider] = {
      provider,
      kind: "tool",
      keyName: t.requires_key,
      label: prettifyProviderLabel(provider),
      fields,
    };
  }
  if (knowledge?.enabled && knowledge.provider && !catalog[knowledge.provider]) {
    const provider = knowledge.provider;
    const keyName = `${provider}_api_key`;
    catalog[provider] = {
      provider,
      kind: "tool",
      keyName,
      label: prettifyProviderLabel(provider),
      // The field key follows the dep-key convention — the dep key minus
      // the provider prefix, the same derivation the tool rows apply.
      fields: [{ key: fieldForDepKey(provider, keyName), label: "API key" }],
    };
  }
  return catalog;
}

/** The banner copy when the platform is unreachable — saved keys are never
 * affected; only adding new ones is blocked. */
export const CATALOG_UNREACHABLE_MESSAGE =
  "Can't reach the agent builder — your saved keys are unaffected. New keys can't be added until it's back.";

export interface CredentialsCatalogFetch {
  /** null when the platform was unreachable — the caller degrades, not fails. */
  catalog: CredentialsCatalog | null;
  catalogError?: string;
  /** true when the knowledge-signal fetch REJECTED while models/tools
   *  succeeded: the catalog is live but INCOMPLETE (the knowledge extension
   *  row is missing until the signal recovers). A provider the incomplete
   *  catalog can't find is "unknown right now", not permanently unknown —
   *  PUT surfaces that as a retryable 503 instead of the 400. Absent on the
   *  healthy path, on a legitimately-disabled signal (the config answered),
   *  and on the unreachable path (catalog null already says "try again"). */
  knowledgeDegraded?: boolean;
}

/** The transient save-blocked copy while the knowledge signal is degraded —
 *  the catalog is live but incomplete, so a missing provider must not read
 *  as permanently unknown. */
export const KNOWLEDGE_DEGRADED_SAVE_MESSAGE =
  "The knowledge capability signal is temporarily unavailable — the agent builder can't confirm this provider's key contract right now. Try again shortly.";

/**
 * Live-fetch the platform catalogs and derive the credentials catalog.
 * A models OR tools failure degrades to `{catalog: null, catalogError}` —
 * this never throws, so routes can render saved data without the
 * platform. The knowledge signal is an EXTENSION fetched independently:
 * its failure (transport or malformed payload) degrades ONLY the
 * knowledge extension row — the models/tools catalog stays live, so the
 * API-keys page keeps every provider and the row simply returns when the
 * signal recovers. That degraded window is marked (`knowledgeDegraded`):
 * the incomplete catalog must not present a would-return row as a
 * permanent `Unknown provider` (see the PUT route).
 */
export async function fetchCredentialsCatalog(): Promise<CredentialsCatalogFetch> {
  // Models and tools are all-or-nothing: the derivation needs both, and a
  // partial catalog would silently under-offer providers. The knowledge
  // signal rides the same round-trip concurrently but degrades alone.
  const [modelsResult, toolsResult, knowledgeResult] = await Promise.allSettled([
    fetchAgentosModels(),
    fetchBuilderTools(),
    fetchKnowledgeConfig(),
  ]);
  if (modelsResult.status === "rejected" || toolsResult.status === "rejected") {
    return { catalog: null, catalogError: CATALOG_UNREACHABLE_MESSAGE };
  }
  let knowledge: KnowledgeConfig | undefined;
  let knowledgeDegraded = false;
  if (knowledgeResult.status === "rejected") {
    // The degradation is observable — without this the page would silently
    // miss the embedding provider's row with zero explanation.
    knowledgeDegraded = true;
    logWarn(
      "[credentials] the knowledge capability signal failed — the catalog renders without the knowledge extension row",
      knowledgeResult.reason,
    );
  } else {
    knowledge = knowledgeResult.value;
  }
  return {
    catalog: deriveCredentialsCatalog(modelsResult.value, toolsResult.value, knowledge),
    ...(knowledgeDegraded ? { knowledgeDegraded: true } : {}),
  };
}

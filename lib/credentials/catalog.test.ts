import { describe, expect, it, vi, afterEach } from "vitest";
import type { AgentosModel, AgentosTool } from "@/lib/agents/builder";
import {
  deriveCredentialsCatalog,
  fetchCredentialsCatalog,
  fieldForDepKey,
  prettifyProviderLabel,
  prettifyFieldLabel,
  providerForDepKey,
} from "./catalog";

// fetchCredentialsCatalog live-fetches the platform catalogs; the pure
// derivation tests above stay mock-free, so the builder module is mocked
// at the boundary and only the fetch tests vary it.
const mockFetchModels = vi.fn();
const mockFetchTools = vi.fn();
const mockFetchKnowledgeConfig = vi.fn();
vi.mock("@/lib/agents/builder", () => ({
  fetchAgentosModels: (...a: unknown[]) => mockFetchModels(...a),
  fetchBuilderTools: (...a: unknown[]) => mockFetchTools(...a),
  fetchKnowledgeConfig: (...a: unknown[]) => mockFetchKnowledgeConfig(...a),
}));

const MODELS: AgentosModel[] = [
  { provider: "openai", id: "gpt-4o-mini", platform_tier: true, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
  { provider: "openrouter", id: "z-ai/glm-5.3-flash", platform_tier: false, requires_key: true, dep_key: "openrouter_api_key", name: "OpenRouter" },
  { provider: "ollama", id: "llama3", platform_tier: false, requires_key: false, dep_key: null, name: "Ollama" },
];

const TOOLS: AgentosTool[] = [
  {
    name: "web_search",
    label: "Web search (DuckDuckGo)",
    requires_key: null,
    fallback_env: null,
    platform_fallback: false,
    toolkit: "duckduckgo",
    credentials: [],
  },
  {
    name: "web_search_using_tavily",
    label: "Web search (Tavily)",
    requires_key: "tavily_api_key",
    fallback_env: "TAVILY_API_KEY",
    platform_fallback: true,
    toolkit: "tavily",
    credentials: [{ dep_key: "tavily_api_key", label: "Tavily api key" }],
  },
  {
    // Multi-credential toolkit — the X toolkit's four-field contract.
    name: "search_x",
    label: "Search X posts",
    requires_key: "x_consumer_key",
    fallback_env: null,
    platform_fallback: false,
    toolkit: "x",
    credentials: [
      { dep_key: "x_consumer_key", label: "X consumer key" },
      { dep_key: "x_consumer_secret", label: "X consumer secret" },
      { dep_key: "x_access_token", label: "X access token" },
      { dep_key: "x_access_token_secret", label: "X access token secret" },
    ],
  },
];

/** The models catalog with NO OpenAI provider — the knowledge extension
 *  row is the only way OpenAI can appear, so its presence/absence is
 *  observable in fetch tests (with MODELS the extension is a passthrough). */
const NO_OPENAI_MODELS: AgentosModel[] = [
  { provider: "openrouter", id: "z-ai/glm-5.3-flash", platform_tier: false, requires_key: true, dep_key: "openrouter_api_key", name: "OpenRouter" },
  { provider: "ollama", id: "llama3", platform_tier: false, requires_key: false, dep_key: null, name: "Ollama" },
];

describe("deriveCredentialsCatalog", () => {
  it("derives an empty catalog from empty platform catalogs — empty-by-default (turn 7)", () => {
    // An unconfigured platform exposes nothing; the credentials catalog
    // mirrors that with an empty (non-null) object — reachable-but-empty,
    // distinct from the unreachable `null` degrade.
    expect(deriveCredentialsCatalog([], [])).toEqual({});
  });

  it("derives LLM providers from the model catalog's distinct providers", () => {
    const catalog = deriveCredentialsCatalog(MODELS, []);
    expect(Object.keys(catalog).sort()).toEqual(["openai", "openrouter"]);
    expect(catalog.openai).toMatchObject({ kind: "llm", keyName: "openai_api_key" });
    expect(catalog.openrouter.label).toBe("Openrouter");
    // The single field of a single-key provider.
    expect(catalog.openai.fields).toEqual([{ key: "api_key", label: "API key" }]);
  });

  it("skips keyless model providers (requires_key false — e.g. ollama)", () => {
    const catalog = deriveCredentialsCatalog(MODELS, []);
    expect(catalog.ollama).toBeUndefined();
  });

  it("collapses API doors of one vendor into a single credential (declared dep_key wins over slug)", () => {
    // One vendor's API doors (openai chat + openai-responses) share the
    // vendor's key — the platform declares "openai_api_key" for both, so
    // the credentials page shows ONE "OpenAI" entry, not a second form the
    // runner can never fill.
    const doors: AgentosModel[] = [
      { provider: "openai", id: "gpt-5.6-luna", platform_tier: false, requires_key: true, dep_key: "openai_api_key", name: "OpenAIChat" },
      { provider: "openai-responses", id: "gpt-5.6-luna", platform_tier: false, requires_key: true, dep_key: "openai_api_key", name: "OpenAIResponses" },
    ];
    const catalog = deriveCredentialsCatalog(doors, []);
    expect(Object.keys(catalog)).toEqual(["openai"]);
    expect(catalog.openai).toMatchObject({
      kind: "llm",
      keyName: "openai_api_key",
      label: "OpenAI",
    });
  });

  it("offers distinct credentials for Azure OpenAI and Claude on Microsoft Foundry", () => {
    const catalog = deriveCredentialsCatalog([
      { provider: "azure-openai-chat", id: "gpt-4o", platform_tier: false, requires_key: true, dep_key: "azure_openai_api_key", name: "AzureOpenAI" },
      { provider: "azure-openai-responses", id: "gpt-4o", platform_tier: false, requires_key: true, dep_key: "azure_openai_api_key", name: "AzureOpenAIResponses" },
      { provider: "azure-claude", id: "claude-sonnet", platform_tier: false, requires_key: true, dep_key: "azure_foundry_claude_api_key", name: "AzureFoundryClaude" },
    ], []);
    expect(Object.keys(catalog)).toEqual(["azure_openai", "azure_foundry_claude"]);
    expect(catalog.azure_openai).toMatchObject({
      label: "Azure OpenAI", keyName: "azure_openai_api_key", fields: [{ key: "api_key", label: "API key" }],
    });
    expect(catalog.azure_foundry_claude).toMatchObject({
      label: "Claude on Microsoft Foundry", keyName: "azure_foundry_claude_api_key", fields: [{ key: "api_key", label: "API key" }],
    });
  });

  it("skips a keyed model that lacks a declared dep_key (fail-closed, never slug-guessed) and warns", () => {
    // dep_key is declared on every keyed model in practice; the type allows
    // null on a keyed model (TS can't express the dependency), so the guard
    // exists: such a model must NOT be slug-guessed into the catalog —
    // slug math is exactly what breaks for door providers. The skip is
    // loud: the page would otherwise offer no entry for that vendor with
    // zero explanation.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken: AgentosModel[] = [
      { provider: "openai", id: "gpt-4o-mini", platform_tier: false, requires_key: true, dep_key: null, name: "OpenAIChat" },
    ];
    const catalog = deriveCredentialsCatalog(broken, []);
    expect(catalog).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/openai:gpt-4o-mini.*no dep_key/);
    warn.mockRestore();
  });

  it("derives tool providers from the toolkit slug with the full field contract", () => {
    const catalog = deriveCredentialsCatalog([], TOOLS);
    expect(Object.keys(catalog).sort()).toEqual(["tavily", "x"]);
    expect(catalog.tavily).toMatchObject({
      kind: "tool",
      keyName: "tavily_api_key",
      label: "Tavily",
    });
    expect(catalog.tavily.fields).toEqual([{ key: "api_key", label: "Tavily API key" }]);
    // Multi-credential: one provider, four fields (dep key minus prefix).
    expect(catalog.x.fields.map((f) => f.key)).toEqual([
      "consumer_key",
      "consumer_secret",
      "access_token",
      "access_token_secret",
    ]);
  });

  it("excludes connection-backed toolkits — the OAuth flow owns their secrets", () => {
    const etsy: AgentosTool[] = [
      {
        name: "create_draft_listing",
        label: "Create draft listing",
        requires_key: "etsy_keystring",
        fallback_env: null,
        platform_fallback: false,
        toolkit: "etsy",
        connection: "etsy",
        credentials: [
          { dep_key: "etsy_keystring", label: "Etsy keystring" },
          { dep_key: "etsy_shared_secret", label: "Etsy shared secret" },
        ],
      },
    ];
    expect(deriveCredentialsCatalog([], etsy)).toEqual({});
  });

  it("falls back to the mechanical dep-key derivation when the toolkit slug is absent", () => {
    const legacy: AgentosTool[] = [
      {
        name: "tavily_search",
        label: "Web search (Tavily)",
        requires_key: "tavily_api_key",
        fallback_env: null,
        platform_fallback: false,
        toolkit: "",
        credentials: [{ dep_key: "tavily_api_key", label: "Tavily api key" }],
      },
    ];
    const catalog = deriveCredentialsCatalog([], legacy);
    expect(catalog.tavily.keyName).toBe("tavily_api_key");
  });

  it("a provider in both catalogs keeps its first (LLM) entry and unions tool fields", () => {
    // openai also exposes a keyed tool (image generation) with an extra
    // constructor arg — the saved provider's field set grows to cover both.
    const catalog = deriveCredentialsCatalog(MODELS, [
      {
        name: "openai_image",
        label: "OpenAI image",
        requires_key: "openai_api_key",
        fallback_env: null,
        platform_fallback: false,
        toolkit: "openai",
        credentials: [{ dep_key: "openai_api_key", label: "OpenAI api key" }],
      },
    ]);
    expect(catalog.openai.kind).toBe("llm");
    expect(catalog.openai.fields).toEqual([{ key: "api_key", label: "API key" }]);
  });
});

describe("dep-key → provider slug convention", () => {
  it("strips the vendor from a conforming dep key", () => {
    expect(providerForDepKey("tavily_api_key")).toBe("tavily");
  });

  it("passes through non-conforming keys unchanged", () => {
    expect(providerForDepKey("weird_key")).toBe("weird_key");
  });
});

describe("fieldForDepKey", () => {
  it("splits <provider>_<field> with the provider known", () => {
    expect(fieldForDepKey("tavily", "tavily_api_key")).toBe("api_key");
    expect(fieldForDepKey("x", "x_consumer_key")).toBe("consumer_key");
    expect(fieldForDepKey("x", "x_access_token_secret")).toBe("access_token_secret");
  });

  it("passes through keys without the provider prefix unchanged (fail-visible)", () => {
    expect(fieldForDepKey("tavily", "other_key")).toBe("other_key");
  });
});

describe("prettifyProviderLabel", () => {
  it("title-cases on word boundaries with acronym correction", () => {
    expect(prettifyProviderLabel("openai")).toBe("OpenAI");
    expect(prettifyProviderLabel("tavily")).toBe("Tavily");
    expect(prettifyProviderLabel("z-ai")).toBe("Z AI");
    expect(prettifyProviderLabel("azure_openai")).toBe("Azure OpenAI");
    // Unknown words still plain title-case.
    expect(prettifyProviderLabel("groq")).toBe("Groq");
  });
});

describe("prettifyFieldLabel", () => {
  it("corrects known acronyms in platform-supplied field labels, word-preserving", () => {
    // What the AgentOS toolkit contracts actually send.
    expect(prettifyFieldLabel("Api key")).toBe("API key");
    expect(prettifyFieldLabel("Tavily api key")).toBe("Tavily API key");
    // Unknown words pass through untouched (case included).
    expect(prettifyFieldLabel("consumer key")).toBe("consumer key");
    expect(prettifyFieldLabel("X consumer secret")).toBe("X consumer secret");
  });
});

describe("knowledge embedding provider extension", () => {
  // The gap case: a deployment whose models carry NO OpenAI provider (a
  // pure-OpenRouter/Ollama shop) but whose knowledge capability IS enabled
  // — without the entry the author could never save the key the uploads
  // demand (dead knowledge).
  const noOpenAiModels = NO_OPENAI_MODELS;
  const knowledgeEnabled = { enabled: true, provider: "openai", model: "text-embedding-3-small" };

  it("adds the embedding provider when knowledge is enabled and no model provides it", () => {
    const catalog = deriveCredentialsCatalog(noOpenAiModels, [], knowledgeEnabled);
    expect(catalog.openai).toEqual({
      provider: "openai",
      kind: "tool",
      keyName: "openai_api_key",
      label: "OpenAI",
      fields: [{ key: "api_key", label: "API key" }],
    });
    // The rest of the catalog is untouched.
    expect(catalog.openrouter).toBeDefined();
  });

  it("does nothing when the models catalog already includes the provider (passthrough)", () => {
    const catalog = deriveCredentialsCatalog(MODELS, [], knowledgeEnabled);
    expect(catalog.openai).toMatchObject({ kind: "llm", keyName: "openai_api_key" });
    expect(catalog.openai.fields).toEqual([{ key: "api_key", label: "API key" }]);
  });

  it("adds nothing when knowledge is disabled, unsupported, or unknown", () => {
    expect(deriveCredentialsCatalog(noOpenAiModels, [], { enabled: false, provider: "", model: "" }).openai).toBeUndefined();
    expect(deriveCredentialsCatalog(noOpenAiModels, [], { enabled: false, provider: "", model: "", unsupported: true }).openai).toBeUndefined();
    expect(deriveCredentialsCatalog(noOpenAiModels, []).openai).toBeUndefined();
  });
});

describe("fetchCredentialsCatalog", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("degrades to catalogError when the platform is unreachable (saved keys unaffected)", async () => {
    mockFetchModels.mockRejectedValue(new Error("down"));
    const result = await fetchCredentialsCatalog();
    expect(result.catalog).toBeNull();
    expect(result.catalogError).toBeTruthy();
    // Unreachable posture: no degrade marker (catalog null already says
    // "try again") — pinned on this plain path too, not only in the
    // knowledge-also-down variant below.
    expect(result.knowledgeDegraded).toBeUndefined();
  });

  it("includes the knowledge embedding provider when the capability is enabled", async () => {
    mockFetchModels.mockResolvedValue(MODELS);
    mockFetchTools.mockResolvedValue(TOOLS);
    mockFetchKnowledgeConfig.mockResolvedValue({ enabled: true, provider: "openai", model: "text-embedding-3-small" });
    const { catalog, catalogError, knowledgeDegraded } = await fetchCredentialsCatalog();
    expect(catalogError).toBeUndefined();
    // Healthy window: no degrade marker — PUT's unknown-provider 400 stays.
    expect(knowledgeDegraded).toBeUndefined();
    expect(catalog?.openai).toMatchObject({ kind: "llm", keyName: "openai_api_key" });
  });

  it("keeps the catalog working when the knowledge config 404-degrades (unsupported ≠ unreachable)", async () => {
    mockFetchModels.mockResolvedValue(MODELS);
    mockFetchTools.mockResolvedValue(TOOLS);
    mockFetchKnowledgeConfig.mockResolvedValue({ enabled: false, provider: "", model: "", unsupported: true });
    const { catalog, knowledgeDegraded } = await fetchCredentialsCatalog();
    expect(catalog?.openai).toMatchObject({ kind: "llm" });
    // The config ANSWERED (unsupported), so the marker stays absent —
    // PUT keeps the permanent unknown-provider 400 on this path.
    expect(knowledgeDegraded).toBeUndefined();
  });

  it("answers enabled:false with no degrade marker (legitimately disabled ≠ degraded)", async () => {
    // The config ANSWERED — the catalog is complete for what the platform
    // offers; the embedding row is legitimately absent, so nothing may
    // hint at a transient failure (PUT keeps the permanent 400).
    mockFetchModels.mockResolvedValue(NO_OPENAI_MODELS);
    mockFetchTools.mockResolvedValue(TOOLS);
    mockFetchKnowledgeConfig.mockResolvedValue({ enabled: false, provider: "", model: "" });
    const { catalog, knowledgeDegraded } = await fetchCredentialsCatalog();
    expect(catalog).not.toBeNull();
    expect(catalog?.openai).toBeUndefined();
    expect(knowledgeDegraded).toBeUndefined();
  });

  it("includes the knowledge extension row end-to-end when the signal is fine and no model carries it", async () => {
    mockFetchModels.mockResolvedValue(NO_OPENAI_MODELS);
    mockFetchTools.mockResolvedValue(TOOLS);
    mockFetchKnowledgeConfig.mockResolvedValue({ enabled: true, provider: "openai", model: "text-embedding-3-small" });
    const { catalog, catalogError } = await fetchCredentialsCatalog();
    expect(catalogError).toBeUndefined();
    expect(catalog?.openai).toMatchObject({ kind: "tool", keyName: "openai_api_key" });
  });

  it("degrades ONLY the knowledge row when the knowledge signal rejects — models/tools survive", async () => {
    mockFetchModels.mockResolvedValue(NO_OPENAI_MODELS);
    mockFetchTools.mockResolvedValue(TOOLS);
    mockFetchKnowledgeConfig.mockRejectedValue(new Error("knowledge signal down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { catalog, catalogError, knowledgeDegraded } = await fetchCredentialsCatalog();
    // Reachable-but-degraded, not unreachable: no error-banner copy.
    expect(catalog).not.toBeNull();
    expect(catalogError).toBeUndefined();
    // The degrade is MARKED — PUT reads it as "can't confirm right now"
    // (retryable 503) instead of the permanent unknown-provider 400.
    expect(knowledgeDegraded).toBe(true);
    // The knowledge extension row is absent...
    expect(catalog?.openai).toBeUndefined();
    // ...and every other provider survives — the API-keys page loses
    // nothing but the knowledge row (it returns when the signal does).
    expect(catalog?.openrouter).toBeDefined();
    expect(catalog?.tavily).toBeDefined();
    expect(catalog?.x).toBeDefined();
    // The degradation is loud, not silent.
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("carries no degrade marker on the unreachable path (catalog null already says try again)", async () => {
    // The marker's meaning is "live catalog, missing row" — when
    // models/tools fail too, the response is the plain unreachable
    // posture and the marker would conflate the two.
    mockFetchModels.mockRejectedValue(new Error("down"));
    mockFetchTools.mockRejectedValue(new Error("down"));
    mockFetchKnowledgeConfig.mockRejectedValue(new Error("knowledge down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await fetchCredentialsCatalog();
    expect(result.catalog).toBeNull();
    expect(result.catalogError).toBeTruthy();
    expect(result.knowledgeDegraded).toBeUndefined();
    warn.mockRestore();
  });

  it("still nulls when the tools signal fails — models/tools stay all-or-nothing", async () => {
    mockFetchModels.mockResolvedValue(MODELS);
    mockFetchTools.mockRejectedValue(new Error("down"));
    const result = await fetchCredentialsCatalog();
    expect(result.catalog).toBeNull();
    expect(result.catalogError).toBeTruthy();
  });
});

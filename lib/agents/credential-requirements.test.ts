import { describe, expect, it } from "vitest";
import type { AgentRequirements } from "./agents.config";
import { requiredCredentialFields } from "./credential-requirements";

const model: AgentRequirements["model"] = {
  provider: "openai-responses",
  id: "gpt-4.1-mini",
  name: "OpenAIResponses",
  platformTier: false,
  depKey: "openai_api_key",
};

describe("requiredCredentialFields", () => {
  it("uses the vendor key for model and knowledge once and keeps every tool field", () => {
    const fields = requiredCredentialFields({
      model,
      knowledge: { provider: "openai", model: "text-embedding-3-small" },
      connectors: [],
      tools: [
        {
          name: "search",
          platformFallback: false,
          requiresKey: "tavily_api_key",
        },
        {
          name: "post",
          provider: "x",
          platformFallback: false,
          credentials: [
            { depKey: "x_consumer_key", label: "Consumer key" },
            { depKey: "x_access_token", label: "Access token" },
          ],
        },
      ],
    });
    expect(fields).toEqual(new Map([
      ["openai", new Set(["api_key"])],
      ["tavily", new Set(["api_key"])],
      ["x", new Set(["consumer_key", "access_token"])],
    ]));
  });

  it("keeps a separate embedding key with a keyless model and skips OAuth tools", () => {
    const fields = requiredCredentialFields({
      model: { ...model, requiresKey: false, depKey: null },
      knowledge: { provider: "openai", model: "text-embedding-3-small" },
      tools: [{ name: "listing", connection: "etsy", requiresKey: "etsy_api_key", platformFallback: false }],
      connectors: [],
    });
    expect(fields).toEqual(new Map([["openai", new Set(["api_key"])]]));
  });
});

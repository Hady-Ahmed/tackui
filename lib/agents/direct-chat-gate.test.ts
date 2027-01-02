import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCredentialDecrypted } from "@/lib/credentials/credential-store";
import { fetchAgentosModels } from "./builder";
import { _resetForTests } from "@/lib/ratelimit/store";
import { checkDirectChatRun } from "./direct-chat-gate";
import { consumeFreeRouterQuota } from "@/lib/ratelimit/free-router-quota";
import { FREE_ROUTER_LIMIT_REACHED } from "./free-router";
import {
  DIRECT_CHAT_FREE_MODEL, DIRECT_CHAT_FREE_UNAVAILABLE, DIRECT_CHAT_KEY_REQUIRED, DIRECT_CHAT_MODEL_CONTEXT, DIRECT_CHAT_WEB_SEARCH_CONTEXT,
} from "./direct-chat";

const config = vi.hoisted(() => ({ key: "" }));
vi.mock("@/lib/config/agentos", () => ({
  DIRECT_CHAT_ENABLED: true,
  get DIRECT_CHAT_OPENROUTER_API_KEY() { return config.key; },
}));
vi.mock("@/lib/credentials/credential-store", () => ({ getCredentialDecrypted: vi.fn() }));
vi.mock("./builder", () => ({ fetchAgentosModels: vi.fn() }));

const user = { id: "runner", orgId: "workspace", role: "member", email: null, name: "Runner" };
const model = {
  id: "model-1", provider: "openai-responses", dep_key: "openai_api_key",
  requires_key: true, name: "OpenAIResponses", platform_tier: true,
};
const selection = { id: model.id, provider: model.provider };
function runRequest(context: Array<{ description: string; value: string }>, messages?: unknown[]) {
  return new Request("http://localhost/api/copilotkit/agent/direct-chat/run", {
    method: "POST",
    body: JSON.stringify({ context, messages }),
  });
}

function requestModel(id = model.id) {
  return { description: DIRECT_CHAT_MODEL_CONTEXT, value: JSON.stringify({ ...selection, id }) };
}

beforeEach(() => {
  vi.resetAllMocks();
  config.key = "";
  _resetForTests();
  vi.mocked(fetchAgentosModels).mockResolvedValue([model]);
  vi.mocked(getCredentialDecrypted).mockResolvedValue({ api_key: "saved-key" });
});

describe("checkDirectChatRun", () => {
  it("delivers the runner's saved key for the catalog model and never uses the platform tier", async () => {
    const result = await checkDirectChatRun(user, runRequest([
      requestModel(), { description: "openai_api_key", value: "browser-key" },
    ]));
    expect(getCredentialDecrypted).toHaveBeenCalledWith(user.id, "openai");
    expect(result.response).toBeNull();
    expect(result.platformKeyRun).toBe(false);
    expect(result.contextItems).toEqual([
      { description: DIRECT_CHAT_WEB_SEARCH_CONTEXT, value: "true", secret: false },
      { ...requestModel(), secret: false },
      { description: "openai_api_key", value: "saved-key" },
    ]);
  });

  it("uses only the deployment key for the fixed router, even for an account with a saved key", async () => {
    config.key = "operator-key";
    const context = { description: DIRECT_CHAT_MODEL_CONTEXT, value: JSON.stringify(DIRECT_CHAT_FREE_MODEL) };
    const result = await checkDirectChatRun(user, runRequest([
      context, { description: "direct_chat_openrouter_api_key", value: "browser-key" },
    ]));
    expect(result).toMatchObject({
      response: null,
      freeRouterRun: true,
      platformKeyRun: false,
      contextItems: [
        { description: DIRECT_CHAT_WEB_SEARCH_CONTEXT, value: "true", secret: false },
        { ...context, secret: false },
        { description: "direct_chat_openrouter_api_key", value: "operator-key" },
      ],
    });
    expect(fetchAgentosModels).not.toHaveBeenCalled();
    expect(getCredentialDecrypted).not.toHaveBeenCalled();
  });

  it("rejects forged models and disables the shared router without an operator key", async () => {
    const select = (id: string) => runRequest([{
      description: DIRECT_CHAT_MODEL_CONTEXT, value: JSON.stringify({ ...DIRECT_CHAT_FREE_MODEL, id }),
    }]);
    config.key = "operator-key";
    expect((await checkDirectChatRun(user, select("a-paid-model"))).response?.status).toBe(404);
    config.key = "";
    const result = await checkDirectChatRun(user, select(DIRECT_CHAT_FREE_MODEL.id));
    expect(result.response?.status).toBe(503);
    expect(await result.response?.json()).toMatchObject({ code: DIRECT_CHAT_FREE_UNAVAILABLE });
    expect(result.contextItems).toEqual([]);
  });

  it("requires a saved key even when the request supplies credentials", async () => {
    vi.mocked(getCredentialDecrypted).mockResolvedValue(null);
    const result = await checkDirectChatRun(user, runRequest([
      requestModel(), { description: "openai_api_key", value: "browser-key" },
    ]));
    expect(result).toMatchObject({ response: { status: 402 }, contextItems: [] });
    expect(await result.response?.json()).toMatchObject({ code: DIRECT_CHAT_KEY_REQUIRED });
  });

  it("refuses a latest image for a text model and accepts it for a vision model", async () => {
    const messages = [{ role: "user", content: [{ type: "image" }] }];
    expect((await checkDirectChatRun(user, runRequest([requestModel()], messages))).response?.status).toBe(422);
    expect(getCredentialDecrypted).not.toHaveBeenCalled();

    vi.mocked(fetchAgentosModels).mockResolvedValue([{ ...model, id: "gpt-4o-mini" }]);
    const supported = await checkDirectChatRun(user, runRequest([requestModel("gpt-4o-mini")], messages));
    expect(supported.response).toBeNull();
  });

  it("rejects an unlisted model before looking up credentials", async () => {
    const result = await checkDirectChatRun(user, runRequest([requestModel("unlisted")]));
    expect(result.response?.status).toBe(404);
    expect(getCredentialDecrypted).not.toHaveBeenCalled();
  });

  it("refuses a missing or ambiguous model selection", async () => {
    for (const context of [[], [requestModel(), requestModel()]]) {
      const result = await checkDirectChatRun(user, runRequest(context));
      expect(result.response?.status).toBe(400);
    }
    expect(fetchAgentosModels).not.toHaveBeenCalled();
  });

  it("excludes keyless catalog models from the BYOK path", async () => {
    vi.mocked(fetchAgentosModels).mockResolvedValue([{ ...model, requires_key: false }]);
    const result = await checkDirectChatRun(user, runRequest([requestModel()]));
    expect(result.response?.status).toBe(404);
    expect(getCredentialDecrypted).not.toHaveBeenCalled();
  });
});

describe("consumeFreeRouterQuota", () => {
  it("limits the same account across workspaces and leaves other accounts available", async () => {
    for (let i = 0; i < 10; i++) expect(consumeFreeRouterQuota(user.id)).toBeNull();
    const limited = consumeFreeRouterQuota(user.id);
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await limited?.json()).toMatchObject({ code: FREE_ROUTER_LIMIT_REACHED });
    expect(consumeFreeRouterQuota("another-user")).toBeNull();
  });
});

it("honors a single explicit off setting and rejects conflicting or malformed settings", async () => {
  const setting = { description: DIRECT_CHAT_WEB_SEARCH_CONTEXT, value: "false" };
  const result = await checkDirectChatRun(user, runRequest([requestModel(), setting]));
  expect(result.contextItems).toContainEqual({ ...setting, secret: false });
  for (const entries of [[setting, setting], [{ ...setting, value: "0" }]]) {
    const invalid = await checkDirectChatRun(user, runRequest([requestModel(), ...entries]));
    expect(invalid.response?.status).toBe(400);
  }
});

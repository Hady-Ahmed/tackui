import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCredentialDecrypted } from "@/lib/credentials/credential-store";
import { fetchAgentosModels } from "./builder";
import { checkDirectChatRun } from "./direct-chat-gate";
import { DIRECT_CHAT_KEY_REQUIRED, DIRECT_CHAT_MODEL_CONTEXT } from "./direct-chat";

vi.mock("@/lib/config/agentos", () => ({ DIRECT_CHAT_ENABLED: true }));
vi.mock("@/lib/credentials/credential-store", () => ({ getCredentialDecrypted: vi.fn() }));
vi.mock("./builder", () => ({ fetchAgentosModels: vi.fn() }));

const user = { id: "runner", orgId: "workspace", role: "member", email: null, name: "Runner" };
const model = {
  id: "model-1", provider: "openai-responses", dep_key: "openai_api_key",
  requires_key: true, name: "OpenAIResponses", platform_tier: true,
};
const selection = { id: model.id, provider: model.provider };
function runRequest(context: Array<{ description: string; value: string }>) {
  return new Request("http://localhost/api/copilotkit/agent/direct-chat/run", {
    method: "POST",
    body: JSON.stringify({ context }),
  });
}

function requestModel(id = model.id) {
  return { description: DIRECT_CHAT_MODEL_CONTEXT, value: JSON.stringify({ ...selection, id }) };
}

beforeEach(() => {
  vi.resetAllMocks();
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
      { ...requestModel(), secret: false },
      { description: "openai_api_key", value: "saved-key" },
    ]);
  });

  it("requires a saved key even when the request supplies credentials", async () => {
    vi.mocked(getCredentialDecrypted).mockResolvedValue(null);
    const result = await checkDirectChatRun(user, runRequest([
      requestModel(), { description: "openai_api_key", value: "browser-key" },
    ]));
    expect(result).toMatchObject({ response: { status: 402 }, contextItems: [] });
    expect(await result.response?.json()).toMatchObject({ code: DIRECT_CHAT_KEY_REQUIRED });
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

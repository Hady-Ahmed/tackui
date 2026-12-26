import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentUser } from "@/lib/auth/context";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { getAgent } from "@/lib/agents/agent-store";
import { checkBuilderRunGate, emptyBuilderRunResolution } from "@/lib/agents/run-gate";
import type { AgentEntry } from "@/lib/agents/agents.config";
import { GET } from "./route";

vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/agents/agent-store", () => ({ getAgent: vi.fn() }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn() }));
vi.mock("@/lib/agents/run-gate", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/agents/run-gate")>(), checkBuilderRunGate: vi.fn(),
}));

const user = { id: "user", orgId: "west", name: "Runner", email: null, role: "user" };
const agent: AgentEntry = { id: "agent", name: "Example", description: "", orgId: user.orgId, origin: "builder", endpoint: "", authMode: "none" };

function load() {
  return GET(new Request("http://localhost/api/agents/agent/setup"), { params: Promise.resolve({ id: agent.id }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getCurrentUser).mockResolvedValue(user);
  vi.mocked(getAgent).mockResolvedValue(agent);
});

describe("agent setup status", () => {
  it("returns the run blockers without any dependency values", async () => {
    const blockers = [
      { kind: "secret" as const, code: "MODEL_KEY_MISSING", message: "Add a key", provider: "openai" },
      { kind: "connection" as const, code: "CONNECTION_OAUTH_MISSING", message: "Connect Etsy", provider: "etsy" },
    ];
    vi.mocked(checkBuilderRunGate).mockResolvedValue({
      ...emptyBuilderRunResolution(), blockers, contextItems: [{ description: "key", value: "secret" }],
    });
    const response = await load();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ blockers });
    expect(checkBuilderRunGate).toHaveBeenCalledWith(user, agent.id, true);
    expect(getAgent).toHaveBeenCalledWith(agent.id, user.orgId);
  });

  it("requires sign-in and hides agents outside the current workspace", async () => {
    vi.mocked(getCurrentUser).mockResolvedValueOnce(null);
    expect((await load()).status).toBe(401);
    vi.mocked(getAgent).mockResolvedValue(null);
    expect((await load()).status).toBe(404);
    expect(checkUserLimit).toHaveBeenCalledWith(user.id, "agentRead");
    expect(checkBuilderRunGate).not.toHaveBeenCalled();
  });
});

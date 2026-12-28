import { describe, it, expect } from "vitest";
import {
  emptyBuilderRunResolution,
  type BuilderRunResolution,
  type RunGateBlocker,
} from "@/lib/agents/run-gate";
import { mapRunGateBlocker, planGateOutcome } from "./gate";

function resolution(blockers: RunGateBlocker[]): BuilderRunResolution {
  return { ...emptyBuilderRunResolution(), blockers };
}

describe("mapRunGateBlocker", () => {
  it("maps a secret blocker to a needs_secret card", () => {
    const draft = mapRunGateBlocker({
      kind: "secret",
      code: "MODEL_KEY_MISSING",
      message: "This agent runs on gpt-4 — add your own OpenAI key.",
      provider: "openai",
      fields: [{ key: "api_key", label: "API key" }],
      resolution: "add_to_agent",
    });
    expect(draft.kind).toBe("secret");
    expect(draft.title).toBe("Add credentials for Openai");
    expect(draft.payload).toMatchObject({
      provider: "openai",
      fields: [{ key: "api_key", label: "API key" }],
      resolution: "add_to_agent",
      code: "MODEL_KEY_MISSING",
    });
  });

  it("maps connections with their stage and meta", () => {
    const draft = mapRunGateBlocker({
      kind: "connection",
      code: "CONNECTION_NEEDS_REAUTH",
      message: "Reconnect Etsy.",
      provider: "etsy",
      stage: "oauth",
      meta: { scopes: ["listings_r"], hasAppCredentials: true },
    });
    expect(draft.kind).toBe("connection");
    expect(draft.title).toBe("Connect Etsy");
    expect(draft.payload).toMatchObject({
      provider: "etsy",
      stage: "oauth",
      scopes: ["listings_r"],
      hasAppCredentials: true,
      resolution: "add_connector",
    });
  });

  it("keeps an Apps OAuth blocker distinct from a legacy provider with the same name", () => {
    const draft = mapRunGateBlocker({
      kind: "connection",
      code: "APP_CONNECTION_REQUIRED",
      message: "Connect your Etsy account.",
      provider: "etsy",
      providerLabel: "Etsy",
      meta: { authUrl: "/api/apps/etsy/authorize" },
    });
    expect(draft.title).toBe("Connect Etsy");
    expect(draft.payload).toMatchObject({
      provider: "composio:etsy",
      authUrl: "/api/apps/etsy/authorize",
      code: "APP_CONNECTION_REQUIRED",
    });
  });

  it("maps connector/tool blockers and input blockers", () => {
    const tool = mapRunGateBlocker({
      kind: "tool",
      code: "MCP_CONNECTOR_MISSING",
      message: "An org admin needs to add the Slack connector.",
      resolution: "add_connector",
      meta: { connectors: [{ id: "c1", name: "Slack" }] },
    });
    expect(tool.kind).toBe("tool");
    expect(tool.payload).toMatchObject({
      resolution: "add_connector",
      connectors: [{ id: "c1", name: "Slack" }],
    });

    const input = mapRunGateBlocker({
      kind: "input",
      code: "SOMETHING_ELSE",
      message: "Tell the agent which shop to use.",
    });
    expect(input.kind).toBe("input");
    expect(input.payload.code).toBe("SOMETHING_ELSE");
  });
});

describe("planGateOutcome", () => {
  it("runs when the gate has no blockers", () => {
    expect(planGateOutcome(emptyBuilderRunResolution()).action).toBe("run");
  });

  it("pauses mission_config for a config blocker, even alongside others", () => {
    const outcome = planGateOutcome(
      resolution([
        {
          kind: "secret",
          code: "MODEL_KEY_MISSING",
          message: "Add a key.",
        },
        {
          kind: "config",
          code: "AGENT_REQUIREMENTS_STALE",
          message: "Re-save the agent.",
        },
      ]),
    );
    expect(outcome).toEqual({
      action: "pause",
      reason: "mission_config",
      detail: "Add a key. Re-save the agent.",
    });
  });

  it("opens one card listing every user-fixable blocker", () => {
    const outcome = planGateOutcome(
      resolution([
        {
          kind: "secret",
          code: "MODEL_KEY_MISSING",
          message: "Add an OpenAI key.",
          provider: "openai",
        },
        {
          kind: "tool",
          code: "MCP_CONNECTOR_MISSING",
          message: "Add the Slack connector.",
        },
      ]),
    );
    expect(outcome.action).toBe("blocker");
    if (outcome.action !== "blocker") return;
    expect(outcome.blocker.kind).toBe("secret");
    expect(outcome.blocker.payload.blockers).toEqual([
      expect.objectContaining({ code: "MODEL_KEY_MISSING" }),
      expect.objectContaining({ code: "MCP_CONNECTOR_MISSING" }),
    ]);
  });
});

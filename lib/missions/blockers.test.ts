import { describe, expect, it } from "vitest";
import { normalizeMissionBlocker, readToolBlockerRequest } from "./blockers";

describe("mission blocker normalization", () => {
  it("reads a gate secret blocker's top-level fields", () => {
    const view = normalizeMissionBlocker({
      kind: "secret",
      payload: {
        kind: "secret",
        code: "MODEL_KEY_MISSING",
        message: "This agent runs on GPT-4o — add your own OpenAI key.",
        provider: "openai",
        fields: [{ key: "api_key", label: "API key" }],
        resolution: "add_to_agent",
      },
    });
    expect(view.provider).toBe("openai");
    expect(view.code).toBe("MODEL_KEY_MISSING");
    expect(view.fields).toEqual([{ key: "api_key", label: "API key" }]);
    expect(view.message).toContain("add your own");
  });

  it("reads an agent-reported input blocker from payload.request", () => {
    const view = normalizeMissionBlocker({
      kind: "input",
      payload: {
        request: {
          questions: [
            { key: "shop_name", label: "Shop name", type: "text" },
            {
              key: "style",
              label: "Visual style",
              type: "select",
              options: ["minimal", "bold"],
            },
            { label: "missing key is ignored" },
          ],
          note: "I need these before generating listings.",
        },
        reportStatus: "blocked",
      },
    });
    expect(view.questions).toEqual([
      {
        key: "shop_name",
        label: "Shop name",
        type: "text",
        options: [],
        placeholder: null,
      },
      {
        key: "style",
        label: "Visual style",
        type: "select",
        options: ["minimal", "bold"],
        placeholder: null,
      },
    ]);
  });

  it("normalizes legacy input question aliases from a model payload", () => {
    const view = normalizeMissionBlocker({
      kind: "input",
      payload: {
        request: {
          questions: [
            {
              id: "art_direction",
              question: "Which art direction should I use for the wall-art print?",
              type: "single_choice",
              options: ["Warm sunset", "Cool ocean"],
              required: true,
            },
            {
              id: "palette",
              question: "Pick a palette",
              type: "choice",
              options: [{ label: "Pastel", value: "pastel" }, "Neon"],
            },
          ],
        },
      },
    });
    expect(view.hasDeclaredQuestions).toBe(true);
    expect(view.questions).toEqual([
      {
        key: "art_direction",
        label: "Which art direction should I use for the wall-art print?",
        type: "select",
        options: ["Warm sunset", "Cool ocean"],
        placeholder: null,
      },
      {
        key: "palette",
        label: "Pick a palette",
        type: "select",
        options: ["Pastel", "Neon"],
        placeholder: null,
      },
    ]);
  });

  it("flags declared questions whose entries cannot be read", () => {
    const view = normalizeMissionBlocker({
      kind: "input",
      payload: {
        request: { questions: [{ question: "No key here" }] },
      },
    });
    expect(view.hasDeclaredQuestions).toBe(true);
    expect(view.questions).toEqual([]);
  });

  it("reads the resolver's stored tool outcome", () => {
    const view = normalizeMissionBlocker({
      kind: "tool",
      payload: {
        request: { service: "etsy", capability: "create a draft" },
        toolGap: {
          attached: false,
          resolution: "enable_toolkit",
          actor: { kind: "platform_admin", name: null },
          reason: "The Etsy toolkit is installed but disabled.",
          candidates: [{ label: "Etsy (toolkit)", action: "enable_toolkit" }],
          catalogAvailable: true,
        },
      },
    });
    expect(view.toolGap).toEqual({
      attached: false,
      resolution: "enable_toolkit",
      actor: { kind: "platform_admin", name: null },
      reason: "The Etsy toolkit is installed but disabled.",
      candidates: [{ label: "Etsy (toolkit)", action: "enable_toolkit" }],
      catalogAvailable: true,
    });
  });

  it("synthesizes a coarse tool outcome from a gate resolution", () => {
    const payload = {
      kind: "tool",
      message: "This agent uses the shop connector.",
      resolution: "add_connector",
      connectors: [{ id: "c1", name: "shop" }],
    };
    const view = normalizeMissionBlocker({ kind: "tool", payload });
    expect(view.toolGap?.resolution).toBe("add_connector");
    expect(view.connectors).toEqual([{ id: "c1", name: "shop" }]);
    expect(readToolBlockerRequest(payload)).toEqual({
      service: null,
      capability: null,
      connectors: [{ id: "c1", name: "shop" }],
    });
  });

  it("degrades an unknown payload to empty typed fields", () => {
    const view = normalizeMissionBlocker({
      kind: "connection",
      payload: { something: 1 },
    });
    expect(view.provider).toBeNull();
    expect(view.fields).toEqual([]);
    expect(view.questions).toEqual([]);
    expect(view.toolGap).toBeNull();
  });
});

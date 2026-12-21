import { describe, it, expect } from "vitest";
import {
  MAX_RENDERED_DOSSIER_CHARS,
  addArtifactRefs,
  addRecentMessage,
  appendDecision,
  applyReportToDossier,
  dossierToJson,
  emptyDossier,
  mergeDossierState,
  parseDossier,
  redactSecretValues,
  renderDossier,
} from "./dossier";
import { MAX_DOSSIER_STATE_BYTES, serializedBytes } from "./schemas";
import type { Mission, MissionDossier } from "./types";

function missionWith(dossier: MissionDossier): Pick<
  Mission,
  | "title"
  | "goal"
  | "successCriteria"
  | "constraints"
  | "plan"
  | "dossier"
  | "status"
  | "approvalMode"
> {
  return {
    title: "Mission: five drafts",
    goal: "Create five draft listings.",
    successCriteria: "Five drafts exist and are unpublished.",
    constraints: "Never publish.",
    plan: [
      { step: "Generate images", status: "done" },
      { step: "Create drafts", status: "doing" },
    ],
    dossier,
    status: "running",
    approvalMode: "ask_before_risky",
  };
}

describe("parseDossier", () => {
  it("returns defaults for null/undefined/garbage", () => {
    expect(parseDossier(null)).toEqual(emptyDossier());
    expect(parseDossier(undefined)).toEqual(emptyDossier());
    expect(parseDossier({ nope: true })).toEqual(emptyDossier());
  });

  it("fills defaults for a partial stored dossier", () => {
    const parsed = parseDossier({ notes: "remember the shop name" });
    expect(parsed.notes).toBe("remember the shop name");
    expect(parsed.state).toEqual({});
    expect(parsed.decisions).toEqual([]);
  });

  it("drops only the bad field, never the whole dossier", () => {
    const parsed = parseDossier({
      state: { progress: 2 },
      decisions: [
        { at: "2026-12-13", text: "Use digital downloads" },
        { at: 42, text: null },
      ],
      notes: "n".repeat(9_000),
      artifacts: [{ id: "a1", name: "art.png" }, { nope: true }],
      recentMessages: ["hello", 7, ""],
      lastReport: { status: "done" },
    });
    expect(parsed.state).toEqual({ progress: 2 });
    expect(parsed.decisions).toEqual([
      { at: "2026-12-13", text: "Use digital downloads" },
    ]);
    expect(parsed.notes).toHaveLength(8_000);
    expect(parsed.artifacts).toEqual([{ id: "a1", name: "art.png" }]);
    expect(parsed.recentMessages).toEqual(["hello"]);
    expect(parsed.lastReport).toBeUndefined();
  });
});

describe("mergeDossierState", () => {
  it("shallow-merges into the namespaced state", () => {
    const dossier: MissionDossier = {
      ...emptyDossier(),
      state: { step: 1, keep: "yes" },
    };
    const merged = mergeDossierState(dossier, { step: 2, added: true });
    expect(merged.state).toEqual({ step: 2, keep: "yes", added: true });
  });

  it("never touches the user-authored goal/success/constraints or plan", () => {
    const dossier = applyReportToDossier(emptyDossier(), {
      status: "continue",
      summary: "Progress.",
      state: { goal: "hijacked", constraints: "none", plan: ["evil"] },
    });
    const rendered = renderDossier({ mission: missionWith(dossier) });
    expect(rendered).toContain("Create five draft listings.");
    expect(rendered).toContain("Never publish.");
    // The state blob may still carry a `goal` key, but it is rendered under
    // AGENT STATE, never as the mission goal.
    const goalSection = rendered.split("SUCCESS CRITERIA")[0];
    expect(goalSection).not.toContain("hijacked");
    expect(rendered.indexOf("hijacked")).toBeGreaterThan(
      rendered.indexOf("AGENT STATE"),
    );
  });

  it("redacts secret-shaped keys at merge time", () => {
    const merged = mergeDossierState(emptyDossier(), {
      api_key: "sk-live-123",
      nested: { access_token: "abc", note: "safe" },
      password: "hunter2",
    });
    expect(merged.state.api_key).toBe("[redacted]");
    expect((merged.state.nested as Record<string, unknown>).access_token).toBe(
      "[redacted]",
    );
    expect((merged.state.nested as Record<string, unknown>).note).toBe("safe");
    expect(merged.state.password).toBe("[redacted]");
  });

  it("caps the merged state and keeps the newest state", () => {
    const oldState: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) oldState[`old_${i}`] = "x".repeat(1000);
    const next = mergeDossierState(
      { ...emptyDossier(), state: oldState },
      { fresh: "y".repeat(4000) },
    );
    expect(serializedBytes(next.state)).toBeLessThanOrEqual(MAX_DOSSIER_STATE_BYTES);
    expect(next.state.fresh).toBe("y".repeat(4000));
  });

  it("bounds deep/wide state", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 10; i++) deep = { nested: deep };
    const merged = mergeDossierState(emptyDossier(), { deep });
    expect(JSON.stringify(merged.state)).toContain("[truncated]");
  });
});

describe("dossier memory helpers", () => {
  it("keeps the last 50 decisions", () => {
    let dossier = emptyDossier();
    for (let i = 0; i < 60; i++) {
      dossier = appendDecision(dossier, `decision ${i}`, new Date(0));
    }
    expect(dossier.decisions).toHaveLength(50);
    expect(dossier.decisions[0].text).toBe("decision 10");
    expect(dossier.decisions[49].text).toBe("decision 59");
  });

  it("dedupes artifact refs by id and keeps the newest name", () => {
    let dossier = addArtifactRefs(emptyDossier(), [{ id: "a1", name: "first.png" }]);
    dossier = addArtifactRefs(dossier, [{ id: "a1", name: "renamed.png" }]);
    expect(dossier.artifacts).toEqual([{ id: "a1", name: "renamed.png" }]);
  });

  it("keeps the last 10 recent messages, bounded", () => {
    let dossier = emptyDossier();
    for (let i = 0; i < 15; i++) dossier = addRecentMessage(dossier, `message ${i} `);
    dossier = addRecentMessage(dossier, "z".repeat(5000));
    expect(dossier.recentMessages).toHaveLength(10);
    expect(dossier.recentMessages[9].length).toBe(600);
    expect(dossier.recentMessages[0]).toBe("message 6");
  });

  it("sets the last report from a report", () => {
    const dossier = applyReportToDossier(emptyDossier(), {
      status: "done",
      summary: "Five drafts created.",
      next_step: "Nothing further.",
    });
    expect(dossier.lastReport).toEqual({
      status: "done",
      summary: "Five drafts created.",
      nextStep: "Nothing further.",
    });
    expect(dossier.recentMessages).toEqual(["Five drafts created."]);
  });
});

describe("renderDossier", () => {
  it("renders the documented order", () => {
    let dossier = applyReportToDossier(emptyDossier(), {
      status: "blocked",
      summary: "Need a key.",
      state: { progress: 2 },
    });
    dossier = appendDecision(dossier, "Use digital downloads");
    dossier = addArtifactRefs(dossier, [{ id: "a1", name: "art.png" }]);
    const text = renderDossier(
      {
        mission: missionWith(dossier),
        openBlocker: { kind: "secret", title: "OpenAI key", detail: "Needed." },
      },
    );
    const order = [
      "GOAL",
      "SUCCESS CRITERIA",
      "CONSTRAINTS",
      "PLAN",
      "DECISIONS",
      "ARTIFACTS",
      "OPEN BLOCKER",
      "LAST REPORT",
      "RECENT MESSAGES",
      "AGENT STATE",
    ];
    let last = -1;
    for (const heading of order) {
      const index = text.indexOf(heading);
      expect(index).toBeGreaterThan(last);
      last = index;
    }
  });

  it("keeps durable memory when the user brief is enormous", () => {
    let dossier = applyReportToDossier(emptyDossier(), {
      status: "continue",
      summary: "Still working.",
      state: { progress: 3 },
    });
    dossier = appendDecision(dossier, "Use digital downloads");
    const mission = missionWith(dossier);
    mission.goal = "g".repeat(4_000);
    mission.successCriteria = "s".repeat(8_000);
    mission.constraints = "c".repeat(8_000);
    const text = renderDossier({ mission });
    expect(text.length).toBeLessThanOrEqual(MAX_RENDERED_DOSSIER_CHARS);
    expect(text).toContain(mission.constraints);
    expect(text).toContain("DECISIONS");
    expect(text).toContain("Use digital downloads");
    expect(text).toContain("AGENT STATE");
    expect(text).toContain("progress: 3");
    expect(text).toContain("[continue] Still working.");
  });

  it("redacts private keys and session-shaped state keys", () => {
    const merged = mergeDossierState(emptyDossier(), {
      private_key: "-----BEGIN PRIVATE KEY-----",
      accessKey: "AKIA...",
      session: "abc",
      cookie: "sid=1",
    });
    expect(merged.state.private_key).toBe("[redacted]");
    expect(merged.state.accessKey).toBe("[redacted]");
    expect(merged.state.session).toBe("[redacted]");
    expect(merged.state.cookie).toBe("[redacted]");
  });

  it("truncates to the configured character budget", () => {
    const text = renderDossier({ mission: missionWith(emptyDossier()) }, { maxChars: 80 });
    expect(text.length).toBeLessThan(200);
    expect(text).toContain("[dossier truncated]");
  });

  it("scrubs exact secret values", () => {
    const text = renderDossier({ mission: missionWith(emptyDossier()) }, {
      redactValues: ["sk-live-SECRET-123"],
    });
    expect(text).not.toContain("sk-live-SECRET-123");
    // A short value is not scrubbed (it would wipe the whole prompt).
    expect(redactSecretValues("abc abc", ["abc"])).toBe("abc abc");
  });

  it("scrubs a secret that the agent wrote into state", () => {
    const dossier = mergeDossierState(emptyDossier(), {
      note: "the key is sk-live-SECRET-123",
    });
    const text = renderDossier({ mission: missionWith(dossier) }, {
      redactValues: ["sk-live-SECRET-123"],
    });
    expect(text).not.toContain("sk-live-SECRET-123");
    expect(text).toContain("[redacted]");
  });
});

describe("dossier JSON", () => {
  it("round-trips through the schema", () => {
    const dossier = applyReportToDossier(emptyDossier(), {
      status: "continue",
      summary: "Progress.",
      state: { a: 1 },
    });
    const parsed = parseDossier(JSON.parse(dossierToJson(dossier)));
    expect(parsed.state).toEqual({ a: 1 });
    expect(parsed.lastReport?.summary).toBe("Progress.");
  });
});

it("replaces the handoff, retains it on omission and prioritizes recent decisions", () => {
  let memory = emptyDossier();
  for (let i = 0; i < 10; i++) {
    memory = applyReportToDossier(memory, {
      status: "done", summary: String(i).repeat(500),
      handoff: `Baseline ${i}`, decision: `Choice ${i} ${"x".repeat(350)}`,
    });
  }
  memory = applyReportToDossier(memory, {
    status: "continue", summary: "Checking", decision: memory.decisions.at(-1)?.text,
  });
  expect(memory.decisions).toHaveLength(10);
  const text = renderDossier({ mission: missionWith(parseDossier(JSON.parse(dossierToJson(memory)))) });
  expect(text).toContain("Baseline 9");
  expect(text).toContain("Choice 9");
  expect(text).toContain("9".repeat(500));
  expect(text).not.toContain("Choice 0");
});

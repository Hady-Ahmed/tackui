import { describe, expect, it } from "vitest";
import { demoChatHref, demoPanelHref, getDemoLocation } from "./demo-location";
import { sampleQuestions } from "./sample-shop";

function readLocation(href: string) {
  const url = new URL(href, "https://tackui.example");
  return getDemoLocation(Object.fromEntries(url.searchParams));
}

describe("demo links", () => {
  it("opens every example with its own sample question", () => {
    for (const question of sampleQuestions) {
      expect(readLocation(demoChatHref(question.id))).toEqual({ panel: "chat", example: question });
    }
  });

  it("opens each sample workspace panel", () => {
    for (const panel of ["chat", "mission", "builder", "catalog"] as const) {
      expect(readLocation(demoPanelHref(panel)).panel).toBe(panel);
    }
  });

  it("falls back to the chat entrance for unknown or repeated examples", () => {
    expect(getDemoLocation({ view: "other", example: "other" })).toEqual({ panel: "chat", example: undefined });
    expect(getDemoLocation({ example: ["products", "image"] })).toEqual({ panel: "chat", example: undefined });
  });
});

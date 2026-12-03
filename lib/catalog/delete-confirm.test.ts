import { describe, expect, it } from "vitest";
import { buildAgentDeleteConfirmMessage } from "./delete-confirm";

/**
 * The delete-confirm copy branches on what the caller KNOWS (#432): a
 * live catalog listing turns the plain confirm into an honest
 * blast-radius warning (the #416 auto-unpublish pauses every
 * installer's runs); an unknown state never claims one. Pure function —
 * the surfaces' wiring is pinned in the component tests.
 */
describe("buildAgentDeleteConfirmMessage", () => {
  it("the plain confirm names the agent and the irreversibility", () => {
    expect(buildAgentDeleteConfirmMessage("Research Agent")).toBe(
      `Delete agent "Research Agent"? This cannot be undone.`,
    );
  });

  it("a live listing appends the unpublish + installer-pause warning", () => {
    expect(
      buildAgentDeleteConfirmMessage("Research Agent", {
        liveCatalogListing: true,
      }),
    ).toBe(
      `Delete agent "Research Agent"? This cannot be undone. Its catalog listing will also be unpublished; workspaces that installed it keep their copy but their agents pause.`,
    );
  });

  it("liveCatalogListing: false — an un-listing delete gets the plain confirm", () => {
    expect(
      buildAgentDeleteConfirmMessage("Research Agent", {
        liveCatalogListing: false,
      }),
    ).toBe(`Delete agent "Research Agent"? This cannot be undone.`);
  });

  it("opts omitted entirely — the plain confirm (the unknown-state default)", () => {
    expect(buildAgentDeleteConfirmMessage("X")).toBe(
      `Delete agent "X"? This cannot be undone.`,
    );
  });
});

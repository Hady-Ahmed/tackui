import { describe, expect, it } from "vitest";
import { buildTakedownConfirmMessage } from "./takedown-confirm";

/**
 * The takedown confirm copy is the #414 contract of record
 * (docs/catalog.md: "The confirm copy (card and queue) states exactly
 * that") — the card control and the admin queue's "Takedown listing"
 * must stay word-for-word aligned, which is why it is single-sourced
 * here rather than inlined twice. The pins are the phrases both
 * consumers' suites (and the moderation docs) read the ask by: nothing
 * is deleted, the pause is the installers' price, and republishing
 * restores.
 */
describe("buildTakedownConfirmMessage", () => {
  it("names the listing and states the reversible takedown mechanics", () => {
    expect(buildTakedownConfirmMessage("Weather Bot")).toBe(
      'Take down "Weather Bot"? The listing leaves the catalog and new installs stop. Workspaces that installed it keep their copy — nothing is deleted — though their agents pause until the author republishes. Republishing turns it back on.',
    );
  });

  it("renders the queue's unknown-listing fallback name as-is", () => {
    expect(buildTakedownConfirmMessage("this listing")).toContain(
      'Take down "this listing"?',
    );
  });
});

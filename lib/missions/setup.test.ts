import { expect, it } from "vitest";
import { missionToolKey, missionToolsSchema } from "./setup";

const tool = { kind: "connector", source: "orders", name: "write", permission: "ask" } as const;

it("requires an explicit permission and scopes identical function names by source", () => {
  const other = { ...tool, source: "other" };
  expect(missionToolKey(tool)).not.toBe(missionToolKey(other));
  expect(missionToolsSchema.parse([tool, other])).toEqual([tool, other]);
  expect(missionToolsSchema.safeParse([tool, { ...tool, permission: "allow" }]).success).toBe(false);
  expect(missionToolsSchema.safeParse([{ ...tool, permission: undefined }]).success).toBe(false);
  expect(missionToolsSchema.safeParse([{ ...tool, permission: "deny" }]).success).toBe(false);
});

it("requires concrete app action versions and one selection per app action", () => {
  const action = { kind: "app", source: "notion", name: "NOTION_FETCH_BLOCK_CONTENTS", version: "20261211_00", permission: "ask" };
  expect(missionToolsSchema.safeParse([action, tool]).success).toBe(true);
  expect(missionToolsSchema.safeParse([action, { ...action, version: "20261212_00" }]).success).toBe(false);
  expect(missionToolsSchema.safeParse([{ ...action, version: "latest" }]).success).toBe(false);
  expect(missionToolsSchema.safeParse([{ ...action, source: "notion/elsewhere" }]).success).toBe(false);
  expect(missionToolsSchema.safeParse([{ ...action, accountId: "ca_another_user" }]).success).toBe(false);
  const bundle = {
    kind: "app_bundle", source: "notion", name: "all_actions", version: "20261211_00", permission: "allow",
    overrides: { NOTION_FETCH_BLOCK_CONTENTS: "off" },
  };
  expect(missionToolsSchema.safeParse([bundle, tool]).success).toBe(true);
  expect(missionToolsSchema.safeParse([bundle, action]).success).toBe(false);
  expect(missionToolsSchema.safeParse([{ ...bundle, overrides: { "bad-action": "allow" } }]).success).toBe(false);
});

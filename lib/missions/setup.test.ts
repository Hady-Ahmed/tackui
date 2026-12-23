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

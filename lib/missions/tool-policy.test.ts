import { describe, expect, it } from "vitest";
import { missionToolDecision, missionToolPolicySchema } from "./tool-policy";

describe("mission tool permissions", () => {
  it("uses exact names, the unlisted default, and permits mission reporting", () => {
    const policy = missionToolPolicySchema.parse({
      default: "deny", rules: [
        { tool: "get_orders", decision: "allow" },
        { tool: "publish_listing", decision: "approval" },
      ],
    });
    expect(missionToolDecision(policy, "get_orders")).toBe("allow");
    expect(missionToolDecision(policy, "publish_listing")).toBe("approval");
    expect(missionToolDecision(policy, "Publish_listing")).toBe("deny");
    expect(missionToolDecision(policy, "mission_report")).toBe("allow");
  });

  it("rejects conflicting rules, wildcards and overrides of the report tool", () => {
    for (const tools of [["same", "same"], ["mcp_*"], ["mission_report"]]) {
      expect(missionToolPolicySchema.safeParse({
        default: "deny", rules: tools.map((tool) => ({ tool, decision: "allow" })),
      }).success).toBe(false);
    }
  });
});

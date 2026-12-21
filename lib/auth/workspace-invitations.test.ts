import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireInvitationSeat } from "./workspace-invitations";

const { getMembershipLimit, query } = vi.hoisted(() => ({
  getMembershipLimit: vi.fn(),
  query: vi.fn(),
}));

vi.mock("@/lib/billing/subscription-store", () => ({ getMembershipLimit }));
vi.mock("@/lib/db/pg", () => ({ query }));

describe("workspace invitation seat check", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("blocks a new invitation for a workspace with one occupied Free seat", async () => {
    getMembershipLimit.mockResolvedValue(1);
    query.mockResolvedValue({ rows: [{ count: 1 }] });

    await expect(requireInvitationSeat("free-workspace")).rejects.toMatchObject({
      body: { code: "PLAN_SEAT_LIMIT" },
    });
    expect(getMembershipLimit).toHaveBeenCalledWith("free-workspace");
    expect(query).toHaveBeenCalledWith(expect.stringContaining('"organizationId" = $1'), ["free-workspace"]);
  });

  it("allows a Team invitation if there is an open seat", async () => {
    getMembershipLimit.mockResolvedValue(3);
    query.mockResolvedValue({ rows: [{ count: 2 }] });

    await expect(requireInvitationSeat("team-workspace")).resolves.toBeUndefined();
  });

  it("blocks invitations when a Team workspace is full", async () => {
    getMembershipLimit.mockResolvedValue(3);
    query.mockResolvedValue({ rows: [{ count: 3 }] });

    await expect(requireInvitationSeat("team-workspace")).rejects.toMatchObject({
      body: { code: "PLAN_SEAT_LIMIT" },
    });
  });

  it("allows invitations in self-host mode without a seat count", async () => {
    getMembershipLimit.mockResolvedValue(Infinity);

    await expect(requireInvitationSeat("self-host-workspace")).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });
});

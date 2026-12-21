import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { getSyntheticAdmin } from "@/lib/auth/context";
import { runMigrations } from "@/lib/db/migrate";
import {
  getSubscription,
  getOrgPlan,
  getOrgSubscription,
  getMembershipLimit,
  upsertSubscription,
  deleteSubscription,
  getOrgIdByCustomerId,
  upsertSubscriptionSchema,
  type UpsertSubscriptionInput,
} from "./subscription-store";

const mode = vi.hoisted(() => ({ saas: false }));
vi.mock("@/lib/config/saas", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/saas")>()),
  get SAAS_MODE() { return mode.saas; },
  BILLING_ENABLED: false,
}));

let testOrg: string;

beforeEach(async () => {
  await runMigrations();
  testOrg = (await getSyntheticAdmin()).orgId;
  // Clean up any subscription row left by a previous test (shared org id).
  const existing = await getSubscription(testOrg);
  if (existing) {
    await deleteSubscription(testOrg, existing.stripeCustomerId, existing.stripeSubscriptionId);
  }
});

const baseInput = (overrides: Partial<UpsertSubscriptionInput> = {}): UpsertSubscriptionInput => ({
  orgId: testOrg,
  stripeCustomerId: "cus_test_123",
  stripeSubscriptionId: "sub_test_123",
  plan: "pro",
  status: "active",
  seats: 1,
  currentPeriodEnd: new Date("2026-12-31T00:00:00Z"),
  ...overrides,
});

describe("subscription-store", () => {
  describe("getMembershipLimit", () => {
    afterEach(() => {
      mode.saas = false;
    });

    it("allows unlimited members in self-host mode", async () => {
      expect(await getMembershipLimit(testOrg)).toBe(Infinity);
    });

    it("applies the Free seat cap even before Stripe is configured", async () => {
      mode.saas = true;
      expect(await getMembershipLimit(testOrg)).toBe(1);
    });

    it("uses Team seats only while the subscription is active or trialing", async () => {
      mode.saas = true;
      for (const status of ["active", "trialing", "past_due", "unpaid", "canceled"]) {
        await upsertSubscription(baseInput({ plan: "team", status, seats: 5 }));
        expect(await getMembershipLimit(testOrg)).toBe(
          status === "active" || status === "trialing" ? 5 : 1,
        );
      }
    });
  });

  describe("getSubscription", () => {
    it("returns null when no row exists", async () => {
      expect(await getSubscription(testOrg)).toBeNull();
    });

    it("returns the row after upsert", async () => {
      await upsertSubscription(baseInput());
      const row = await getSubscription(testOrg);
      expect(row).not.toBeNull();
      expect(row!.plan).toBe("pro");
      expect(row!.stripeCustomerId).toBe("cus_test_123");
      expect(row!.seats).toBe(1);
    });

    it("scopes by org id (other orgs invisible)", async () => {
      await upsertSubscription(baseInput());
      expect(await getSubscription("other-org-id")).toBeNull();
    });
  });

  describe("getOrgPlan", () => {
    it("returns the stored plan when a row exists", async () => {
      await upsertSubscription(baseInput({ plan: "team" }));
      expect(await getOrgPlan(testOrg)).toBe("team");
    });

    it("returns the default plan when no row exists", async () => {
      // !BILLING_ENABLED in test env → default is "self-host"
      expect(await getOrgPlan(testOrg)).toBe("self-host");
    });

    it("keeps the plan for active and trialing subscriptions", async () => {
      await upsertSubscription(baseInput({ plan: "pro", status: "trialing" }));
      expect(await getOrgPlan(testOrg)).toBe("pro");
      await upsertSubscription(baseInput({ plan: "pro", status: "active" }));
      expect(await getOrgPlan(testOrg)).toBe("pro");
    });

    it("reads lapsed payment statuses as free (the plan column alone is not authorization)", async () => {
      // THE enforcement gap pin: past_due/unpaid/canceled rows must not
      // keep riding paid enforcement until subscription.deleted fires.
      for (const status of ["past_due", "unpaid", "canceled", "incomplete_expired"]) {
        await upsertSubscription(baseInput({ plan: "team", status }));
        expect(await getOrgPlan(testOrg)).toBe("free");
      }
    });
  });

  describe("getOrgSubscription", () => {
    it("returns stored subscription with public shape", async () => {
      await upsertSubscription(baseInput({ plan: "pro", seats: 1 }));
      const { plan, public: sub } = await getOrgSubscription(testOrg);
      expect(plan).toBe("pro");
      expect(sub.plan).toBe("pro");
      expect(sub.seats).toBe(1);
      expect(sub.status).toBe("active");
      expect(sub.currentPeriodEnd).toBeGreaterThan(0);
    });

    it("returns default plan for missing rows", async () => {
      const { plan, public: sub } = await getOrgSubscription(testOrg);
      // test env: !BILLING_ENABLED → default "self-host"
      expect(plan).toBe("self-host");
      expect(sub.status).toBe("active");
      expect(sub.seats).toBe(1);
    });

    it("uses Free limits after a payment lapse while keeping the subscription visible", async () => {
      await upsertSubscription(baseInput({ plan: "team", status: "past_due", seats: 5 }));
      const { plan, public: sub } = await getOrgSubscription(testOrg);
      expect(plan).toBe("free");
      expect(sub).toMatchObject({ plan: "team", status: "past_due", seats: 5 });
    });
  });

  describe("upsertSubscription", () => {
    it("inserts a new row", async () => {
      const row = await upsertSubscription(baseInput());
      expect(row.orgId).toBe(testOrg);
      expect(row.plan).toBe("pro");
    });

    it("updates an existing row on conflict (same org id)", async () => {
      await upsertSubscription(baseInput({ plan: "pro", seats: 1 }));
      const updated = await upsertSubscription(
        baseInput({ plan: "team", seats: 5, stripeSubscriptionId: "sub_new" }),
      );
      expect(updated.plan).toBe("team");
      expect(updated.seats).toBe(5);
      expect(updated.stripeSubscriptionId).toBe("sub_new");
      // Only one row for this org
      expect(await getSubscription(testOrg)).toMatchObject({ plan: "team" });
    });

    it("rejects invalid plan via zod", async () => {
      await expect(
        upsertSubscription(baseInput({ plan: "enterprise" as never })),
      ).rejects.toThrow();
    });

    it("rejects non-positive seats via zod", async () => {
      await expect(
        upsertSubscription(baseInput({ seats: 0 })),
      ).rejects.toThrow();
    });

    it("accepts the upsert schema shape directly", () => {
      const parsed = upsertSubscriptionSchema.safeParse(baseInput());
      expect(parsed.success).toBe(true);
    });
  });

  describe("deleteSubscription", () => {
    it("deletes a row and returns true", async () => {
      const sub = await upsertSubscription(baseInput());
      expect(await deleteSubscription(testOrg, sub.stripeCustomerId, sub.stripeSubscriptionId)).toBe(true);
      expect(await getSubscription(testOrg)).toBeNull();
    });

    it("returns false when no row exists", async () => {
      expect(await deleteSubscription("no-such-org", "cus_missing", "sub_missing")).toBe(false);
    });

    it("preserves a replacement subscription when a cancellation arrives late", async () => {
      const previous = await upsertSubscription(baseInput());
      const replacement = await upsertSubscription(baseInput({ stripeSubscriptionId: "sub_replacement" }));

      expect(await deleteSubscription(testOrg, previous.stripeCustomerId, previous.stripeSubscriptionId)).toBe(false);
      expect(await getSubscription(testOrg)).toEqual(replacement);
    });

    it("requires the event to match the workspace and customer as well", async () => {
      const sub = await upsertSubscription(baseInput());

      expect(await deleteSubscription("another-workspace", sub.stripeCustomerId, sub.stripeSubscriptionId)).toBe(false);
      expect(await deleteSubscription(testOrg, "cus_other", sub.stripeSubscriptionId)).toBe(false);
      expect(await getSubscription(testOrg)).toEqual(sub);
    });
  });

  describe("getOrgIdByCustomerId", () => {
    it("resolves org id from a stripe customer id", async () => {
      await upsertSubscription(
        baseInput({ stripeCustomerId: "cus_lookup_1" }),
      );
      expect(await getOrgIdByCustomerId("cus_lookup_1")).toBe(testOrg);
    });

    it("returns null for unknown customer id", async () => {
      expect(await getOrgIdByCustomerId("cus_unknown")).toBeNull();
    });
  });
});

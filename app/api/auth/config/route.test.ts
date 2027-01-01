import { describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const deployment = vi.hoisted(() => ({ saasMode: false }));

vi.mock("@/lib/config/saas", () => ({
  get SAAS_MODE() { return deployment.saasMode; },
}));

vi.mock("@/lib/auth/auth", () => ({
  getEnabledProviders: () => ({ emailAndPassword: true, authDisabled: false }),
}));

describe("GET /api/auth/config", () => {
  it.each([true, false])("reports SaaS mode %s alongside the auth config", async (saasMode) => {
    deployment.saasMode = saasMode;
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ emailAndPassword: true, authDisabled: false, saasMode });
  });
});

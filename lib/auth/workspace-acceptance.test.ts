import { beforeEach, describe, expect, it, vi } from "vitest";
import { serializeInvitationAcceptance } from "./workspace-acceptance";
import type { PgQueryable } from "@/lib/db/pg";

const { lookup, transaction, lockQuery } = vi.hoisted(() => ({
  lookup: vi.fn(),
  transaction: vi.fn(),
  lockQuery: vi.fn(),
}));

vi.mock("@/lib/db/pg", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/db/pg")>(),
  query: lookup,
  withTransaction: transaction,
}));

function request(invitationId: string) {
  return new Request("http://localhost/api/auth/organization/accept-invitation", {
    method: "POST",
    body: JSON.stringify({ invitationId }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  lookup.mockResolvedValue({ rows: [{ organizationId: "shared-org" }] });
  transaction.mockImplementation((run: (client: PgQueryable) => Promise<Response>) => run({ query: lockQuery }));
});

describe("serializeInvitationAcceptance", () => {
  it("holds the workspace transaction lock throughout the Better Auth acceptance", async () => {
    const accept = vi.fn(async (incoming: Request) => {
      expect(lockQuery).toHaveBeenCalledWith(expect.stringContaining("pg_advisory_xact_lock"), ["organization-invitation:shared-org"]);
      expect(await incoming.json()).toEqual({ invitationId: "first" });
      return Response.json({ accepted: true });
    });
    const res = await serializeInvitationAcceptance(request("first"), "recipient@example.test", accept);
    expect(res.status).toBe(200);
    expect(lookup).toHaveBeenCalledWith(expect.stringContaining("lower(email) = lower($2)"), ["first", "recipient@example.test"]);
  });

  it("queues a second invitation until the first acceptance returns", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const secondLookup = Promise.withResolvers<void>();
    lookup.mockImplementation(async (sql: string, [id]: string[]) => {
      if (id === "second") secondLookup.resolve();
      return { rows: [{ organizationId: "shared-org" }] };
    });
    const first = serializeInvitationAcceptance(request("first"), "first@example.test", async () => {
      started.resolve();
      await release.promise;
      return new Response(null, { status: 200 });
    });
    await started.promise;
    const second = serializeInvitationAcceptance(request("second"), "second@example.test", async () =>
      new Response(null, { status: 403 }));
    await secondLookup.promise;
    expect(transaction).toHaveBeenCalledOnce();
    release.resolve();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(403);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps Better Auth's response for invitations outside the recipient's pending invitations", async () => {
    lookup.mockResolvedValue({ rows: [] });
    const response = new Response(null, { status: 403 });
    const accept = vi.fn(async () => response);
    expect(await serializeInvitationAcceptance(request("other"), "recipient@example.test", accept)).toBe(response);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("fails closed if the shared lock cannot be acquired", async () => {
    lockQuery.mockRejectedValueOnce(new Error("lock timeout"));
    const accept = vi.fn(async () => new Response());
    await expect(serializeInvitationAcceptance(request("first"), "recipient@example.test", accept)).rejects.toThrow("lock timeout");
    expect(accept).not.toHaveBeenCalled();
  });
});

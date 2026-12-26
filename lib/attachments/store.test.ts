import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryConfig, QueryResultRow } from "pg";
import { query, withTransaction } from "@/lib/db/pg";
import { deleteObject, putObject } from "@/lib/storage/client";
import { ATTACHMENT_DRAFT_MS } from "./policy";
import { cleanUpChatAttachments, stageAttachments } from "./store";

vi.mock("@/lib/config/saas", () => ({ SAAS_MODE: false }));
vi.mock("@/lib/db/pg", () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock("@/lib/log/error", () => ({ logWarn: vi.fn() }));
vi.mock("@/lib/storage/client", () => ({
  isStorageConfigured: () => true, deleteObject: vi.fn(), putObject: vi.fn(),
}));

beforeEach(() => { vi.resetAllMocks(); });

describe("attachment cleanup", () => {
  it("commits a 24-hour cleanup record before writing to the bucket", async () => {
    const user = { id: "owner", orgId: "org", name: "Owner", role: "member", email: null };
    const target = { threadId: "thread", agentId: "agent", messageId: "message" };
    const file = { name: "notes.txt", mime: "text/plain" as const, bytes: new Uint8Array([65]), text: "A" };
    vi.mocked(withTransaction).mockImplementation((fn) => fn({
      query: <T extends QueryResultRow>(sql: string | QueryConfig<unknown[]>, params?: unknown[]) =>
        typeof sql === "string" ? query<T>(sql, params) : query<T>(sql.text, sql.values),
    }));
    const time = Date.now();
    vi.mocked(putObject).mockImplementationOnce(async (key) => {
      const insert = vi.mocked(query).mock.calls.find(([sql]) => sql.startsWith("INSERT"));
      expect(insert?.[1]).toEqual(expect.arrayContaining([key, "message", "thread", "owner", "org"]));
      const expires = insert?.[1]?.[11] as Date;
      expect(expires.getTime() - time).toBeCloseTo(ATTACHMENT_DRAFT_MS, -3);
    });
    const [staged] = await stageAttachments(user, target, [file], new AbortController().signal);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("SET ready = TRUE"), [[staged.id]]);
  });

  it("keeps a cleanup record when object deletion fails", async () => {
    vi.mocked(query).mockResolvedValueOnce({ rows: [{ id: "one", storage_key: "private/one" }, { id: "two", storage_key: "private/two" }], rowCount: 2, command: "UPDATE", oid: 0, fields: [] });
    vi.mocked(deleteObject).mockRejectedValueOnce(new Error("Storage temporarily unavailable"));
    await cleanUpChatAttachments();
    expect(deleteObject).toHaveBeenNthCalledWith(1, "private/one");
    expect(deleteObject).toHaveBeenNthCalledWith(2, "private/two");
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith("DELETE FROM chat_attachments WHERE id = $1", ["two"]);
  });
});

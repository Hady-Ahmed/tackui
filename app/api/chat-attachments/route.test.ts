import { beforeEach, describe, expect, it, vi } from "vitest";

const { getUser, getAgent, query, stage } = vi.hoisted(() => ({
  getUser: vi.fn(), getAgent: vi.fn(), query: vi.fn(), stage: vi.fn(),
}));
vi.mock("@/lib/auth/context", () => ({ getRequestUser: getUser }));
vi.mock("@/lib/agents/agent-store", () => ({ getAgent }));
vi.mock("@/lib/db/pg", () => ({ query }));
vi.mock("@/lib/missions/thread-guard", () => ({ isMissionThread: async () => false }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: () => null }));
vi.mock("@/lib/attachments/config", () => ({
  attachmentPolicy: () => ({ formats: ["txt"], maxFiles: 2, maxFileBytes: 100, maxTotalBytes: 128, maxTextBytes: 64 }),
}));
vi.mock("@/lib/attachments/store", () => ({
  stageAttachments: stage,
  AttachmentError: class extends Error { status = 400; },
}));

import { GET, POST } from "./route";

const url = "http://localhost/api/chat-attachments?agentId=agent-1&threadId=afa17ef7-d013-47b9-bfa0-ea2ec9dab02a&messageId=afa17ef7-d013-47b9-bfa0-ea2ec9dab02b";
function upload(name: string, text: string) {
  const form = new FormData();
  form.append("files", new File([text], name, { type: "text/plain" }));
  return new Request(url, { method: "POST", body: form });
}

beforeEach(() => {
  vi.resetAllMocks();
  getUser.mockResolvedValue({ id: "u1", orgId: "o1" });
  getAgent.mockResolvedValue({ id: "agent-1" });
  query.mockResolvedValue({ rows: [], rowCount: 0 });
  stage.mockResolvedValue([{ id: "file-1", mime: "text/plain" }]);
});

describe("GET chat attachment policy", () => {
  it("returns the effective limits for a visible agent", async () => {
    const response = await GET(new Request(url));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ formats: ["txt"], maxFiles: 2 });
  });
  it("hides policy for agents outside the workspace", async () => {
    getAgent.mockResolvedValue(null);
    expect((await GET(new Request(url))).status).toBe(404);
  });
});

describe("POST chat attachments", () => {
  it("verifies a file and stages it for the authenticated chat", async () => {
    expect((await POST(upload("notes.txt", "Hello"))).status).toBe(201);
    expect(stage.mock.calls[0][0]).toMatchObject({ id: "u1", orgId: "o1" });
    expect(stage.mock.calls[0][2][0]).toMatchObject({ mime: "text/plain", text: "Hello" });
  });
  it("blocks uploads to another user's conversation", async () => {
    query.mockResolvedValueOnce({ rows: [{ user_id: "someone-else", org_id: "o1", agent_id: "agent-1" }] });
    expect((await POST(upload("notes.txt", "Hello"))).status).toBe(404);
    expect(stage).not.toHaveBeenCalled();
  });
  it("rejects a file over its decoded format limit", async () => {
    expect((await POST(upload("notes.txt", "a".repeat(65)))).status).toBe(400);
    expect(stage).not.toHaveBeenCalled();
  });
  it("rejects unapproved formats and unbounded request bodies", async () => {
    expect((await POST(upload("notes.svg", "Hello"))).status).toBe(400);
    const oversized = new Request(url, {
      method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=preview" },
      body: new Uint8Array(70_000),
    });
    expect((await POST(oversized)).status).toBe(413);
    expect(stage).not.toHaveBeenCalled();
  });
});

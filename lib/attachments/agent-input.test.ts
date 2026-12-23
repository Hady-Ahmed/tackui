import { EventType, type MessagesSnapshotEvent, type RunAgentInput } from "@ag-ui/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getObject } from "@/lib/storage/client";
import { hasFileInput, materializeChatAttachments } from "./agent-input";
import { attachmentPart } from "./parts";
import { getAttachmentsForRun } from "./store";

vi.mock("./config", () => ({
  attachmentPolicy: () => ({ formats: ["txt", "png"], maxFiles: 3, maxFileBytes: 1000, maxTotalBytes: 1000, maxTextBytes: 1000 }),
}));
vi.mock("./store", async (importOriginal) => ({
  ...await importOriginal<typeof import("./store")>(), getAttachmentsForRun: vi.fn(),
}));
vi.mock("@/lib/storage/client", () => ({ getObject: vi.fn() }));

const user = { id: "owner", orgId: "org", name: "Owner", role: "member", email: null };
const agentId = "demo";
const document = { id: "afa17ef7-d013-47b9-bfa0-ea2ec9dab02a", name: "notes.txt", mime: "text/plain", size: 9 } as const;
const image = { id: "2f076f26-c76a-4d91-97e3-a9c3d25b2dee", name: "chart.png", mime: "image/png", size: 5 } as const;
const input = (messages: RunAgentInput["messages"]): RunAgentInput => ({
  threadId: "thread", runId: "run", state: {}, tools: [], context: [], forwardedProps: {}, messages,
});

beforeEach(() => { vi.resetAllMocks(); });

describe("materializeChatAttachments", () => {
  it("loads only the latest files and restores references before replay or persistence", async () => {
    const request = input([
      { id: "earlier", role: "user", content: [attachmentPart(document)] },
      { id: "latest", role: "user", content: [attachmentPart(image)] },
    ]);
    vi.mocked(getAttachmentsForRun).mockResolvedValue(new Map([
      [document.id, { ...document, message_id: "earlier", storage_key: "private-doc", extracted_text: "old contents", expires_at: null }],
      [image.id, { ...image, message_id: "latest", storage_key: "private-image", extracted_text: null, expires_at: null }],
    ]));
    vi.mocked(getObject).mockResolvedValue({ body: new Response(new Uint8Array([1, 2, 3, 4, 5])).body! });

    expect(hasFileInput(request)).toBe(true);
    const { input: forwarded, restoreClientReferences } = await materializeChatAttachments(request, user, agentId);
    expect(getAttachmentsForRun).toHaveBeenCalledWith(user, "thread", agentId, [document.id, image.id]);
    expect(forwarded.messages[0]).toMatchObject({ content: "[Earlier attachment: notes.txt]" });
    expect(forwarded.messages[1]).toMatchObject({ content: [{ type: "image", source: { type: "data", value: "AQIDBAU=" } }] });
    expect(getObject).toHaveBeenCalledExactlyOnceWith("private-image");
    const event = { type: EventType.MESSAGES_SNAPSHOT, messages: forwarded.messages } satisfies MessagesSnapshotEvent;
    expect(restoreClientReferences(event)).toEqual({ ...event, messages: request.messages });
  });

  it("rejects remote URLs before touching storage and refuses references pasted into another message", async () => {
    await expect(materializeChatAttachments(input([{ id: "other", role: "user", content: [{
      type: "image", source: { type: "url", value: "https://example.com/chart.png", mimeType: "image/png" },
    }] }]), user, agentId)).rejects.toThrow("file picker");
    expect(getAttachmentsForRun).not.toHaveBeenCalled();
    vi.mocked(getAttachmentsForRun).mockResolvedValue(new Map([
      [image.id, { ...image, message_id: "original", storage_key: "private-image", extracted_text: null, expires_at: null }],
    ]));
    await expect(materializeChatAttachments(input([{ id: "other", role: "user", content: [attachmentPart(image)] }]), user, agentId))
      .rejects.toThrow("unavailable");
    expect(getObject).not.toHaveBeenCalled();
  });
});

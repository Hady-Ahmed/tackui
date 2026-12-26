import { describe, expect, it } from "vitest";
import { validateAttachmentFiles, type AttachmentPolicy } from "./policy";
import { readBoundedBytes } from "./bytes";
import { attachmentId, attachmentPart, attachmentReferences } from "./parts";

const policy: AttachmentPolicy = {
  formats: ["pdf", "png", "txt"],
  maxFiles: 2,
  maxFileBytes: 400,
  maxTotalBytes: 500,
  maxTextBytes: 200,
};

describe("chat attachment bounds", () => {
  it("enforces supported formats, count, text, file, and message limits", () => {
    const a = { name: "A.PDF", size: 300 };
    const b = { name: "B.png", size: 200 };
    expect(validateAttachmentFiles([a, b], policy)).toBeNull();
    expect(validateAttachmentFiles([a, b, b], policy)).toMatch(/up to 2/);
    expect(validateAttachmentFiles([a, { ...b, size: 201 }], policy)).toMatch(/message limit/);
    expect(validateAttachmentFiles([{ ...a, size: 401 }], policy)).toMatch(/file limit/);
    expect(validateAttachmentFiles([{ name: "C.txt", size: 201 }], policy)).toMatch(/file limit/);
    expect(validateAttachmentFiles([{ name: "C.svg", size: 10 }], policy)).toMatch(/unsupported/);
  });

  it("counts streamed bytes and aborts a blocked read", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    });
    expect(await readBoundedBytes(stream, 3)).toBeNull();
    const controller = new AbortController();
    const waiting = readBoundedBytes(new ReadableStream(), 100, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  });

  it("recognizes only same-origin attachment references with the exact path", () => {
    const id = "afa17ef7-d013-47b9-bfa0-ea2ec9dab02a";
    const part = attachmentPart({ id, name: "notes.pdf", mime: "application/pdf", size: 42 });
    expect(attachmentId(part)).toBe(id);
    expect(attachmentReferences([{ role: "user", id: "msg", content: [part] }])).toEqual(new Map([[id, "msg"]]));
    expect(attachmentId({
      type: "document", source: { type: "url", value: `https://example.com/api/chat-attachments/${id}` },
    })).toBeNull();
  });
});

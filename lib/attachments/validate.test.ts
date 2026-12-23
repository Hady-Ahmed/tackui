import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { validateAttachment } from "./validate";

const signal = new AbortController().signal;

describe("file content verification", () => {
  it("rejects text masquerading as an image or PDF", async () => {
    for (const name of ["fake.pdf", "fake.png"]) {
      await expect(validateAttachment(new File(["not an image"], name), 4096, signal))
        .rejects.toThrow("file contents");
    }
  });

  it("decodes a raster image and preserves TXT as text", async () => {
    const png = await sharp({ create: { width: 6, height: 4, channels: 3, background: "#2266ff" } }).png().toBuffer();
    const cleaned = await validateAttachment(new File([new Uint8Array(png)], "test.png"), 4096, signal);
    expect(cleaned.mime).toBe("image/png");
    expect((await sharp(cleaned.bytes).metadata()).width).toBe(6);
    const document = await validateAttachment(new File(["Hello from TXT"], "notes.txt"), 4096, signal);
    expect(document.text).toBe("Hello from TXT");
  });
});

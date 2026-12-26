import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { sniffArtifactMime } from "@/lib/storage/artifacts";
import { attachmentFormats, ATTACHMENT_TEXT_BYTES, formatForName } from "./policy";

const run = promisify(execFile);
const MAX_PDF_PAGES = 20;
const MAX_IMAGE_PIXELS = 16_000_000;

async function pdfText(bytes: Buffer, signal: AbortSignal): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "tackui-attachment-"));
  try {
    const file = join(directory, "document.pdf");
    await writeFile(file, bytes, { signal });
    const runPdf = (executable: "pdfinfo" | "pdftotext", args: string[]) => run(
      "/usr/bin/prlimit",
      ["--as=268435456", "--cpu=3", "--", `/usr/bin/${executable}`, ...args],
      { cwd: directory, env: { LANG: "C", LC_ALL: "C", NODE_ENV: "production" }, timeout: 5000, maxBuffer: ATTACHMENT_TEXT_BYTES, killSignal: "SIGKILL", signal },
    );
    const info = await runPdf("pdfinfo", [file]);
    const pages = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1]);
    if (!Number.isSafeInteger(pages) || pages < 1 || pages > MAX_PDF_PAGES || /^Encrypted:\s+yes/m.test(info.stdout)) {
      throw new Error("PDF must be unencrypted and have at most 20 pages.");
    }
    const { stdout } = await runPdf("pdftotext", ["-enc", "UTF-8", "-nopgbrk", file, "-"]);
    const text = stdout.trim();
    if (!text) throw new Error("PDF needs selectable text.");
    return text;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function validateAttachment(file: File, maxBytes: number, signal: AbortSignal) {
  const format = formatForName(file.name);
  if (!format) throw new Error("Unsupported attachment.");
  const mime = attachmentFormats[format].mime;
  const bytes = Buffer.from(await file.arrayBuffer());
  if (sniffArtifactMime(bytes) !== mime) throw new Error("The file contents do not match its extension.");
  signal.throwIfAborted();

  if (format === "pdf") {
    try {
      return { bytes, mime, text: await pdfText(bytes, signal) };
    } catch {
      signal.throwIfAborted();
      throw new Error("Use an unencrypted PDF with selectable text, up to 20 pages and 64 KB of extracted text.");
    }
  }
  if (format === "txt") return { bytes, mime, text: bytes.toString("utf-8") };

  const image = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" })
    .rotate().toFormat(format).timeout({ seconds: 4 }).toBuffer();
  if (image.byteLength > maxBytes) throw new Error("The processed image exceeds the file limit.");
  return { bytes: image, mime, text: null };
}

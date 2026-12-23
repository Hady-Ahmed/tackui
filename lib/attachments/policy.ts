export const attachmentFormats = {
  jpeg: { mime: "image/jpeg", extensions: ["jpg", "jpeg"], label: "JPEG" },
  png: { mime: "image/png", extensions: ["png"], label: "PNG" },
  webp: { mime: "image/webp", extensions: ["webp"], label: "WebP" },
  txt: { mime: "text/plain", extensions: ["txt"], label: "TXT" },
  pdf: { mime: "application/pdf", extensions: ["pdf"], label: "PDF" },
} as const;

export type AttachmentFormat = keyof typeof attachmentFormats;
export type AttachmentMime = (typeof attachmentFormats)[AttachmentFormat]["mime"];

export interface AttachmentPolicy {
  formats: AttachmentFormat[];
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxTextBytes: number;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mime: AttachmentMime;
  size: number;
}

export const ATTACHMENT_PATH = "/api/chat-attachments/";
export const ATTACHMENT_DRAFT_MS = 24 * 60 * 60_000;
export const ATTACHMENT_TEXT_BYTES = 64 * 1024;
const MIB = 1024 * 1024;

export function formatForName(name: string): AttachmentFormat | undefined {
  const ext = name.split(".").pop()?.toLowerCase();
  return (Object.keys(attachmentFormats) as AttachmentFormat[]).find((format) =>
    ext !== undefined && (attachmentFormats[format].extensions as readonly string[]).includes(ext),
  );
}

export function fileLimit(bytes: number): string {
  return bytes >= MIB ? `${bytes / MIB} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

export function validateAttachmentFiles(
  files: readonly Pick<File, "name" | "size">[],
  policy: AttachmentPolicy,
): string | null {
  if (files.length > policy.maxFiles) return `Attach up to ${policy.maxFiles} files per message.`;
  let total = 0;
  for (const file of files) {
    const format = formatForName(file.name);
    if (!format || !policy.formats.includes(format)) {
      return `${file.name} is unsupported. Choose ${policy.formats.map((key) => attachmentFormats[key].label).join(", ")}.`;
    }
    if (file.size <= 0) return `${file.name} is empty.`;
    const limit = format === "txt" ? Math.min(policy.maxFileBytes, policy.maxTextBytes) : policy.maxFileBytes;
    if (file.size > limit) return `${file.name} exceeds the ${fileLimit(limit)} file limit.`;
    total += file.size;
  }
  if (total > policy.maxTotalBytes) return `Attachments exceed the ${fileLimit(policy.maxTotalBytes)} message limit.`;
  return null;
}

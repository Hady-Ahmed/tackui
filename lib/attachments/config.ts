import { existsSync } from "node:fs";
import { attachmentFormats, ATTACHMENT_TEXT_BYTES, type AttachmentFormat, type AttachmentPolicy } from "./policy";
import { isStorageConfigured } from "@/lib/storage/client";
import { SAAS_MODE } from "@/lib/config/saas";

const MIB = 1024 * 1024;
const builtInFormats = Object.keys(attachmentFormats) as AttachmentFormat[];

function limit(value: string | undefined, fallback: number, maximum: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, maximum) : fallback;
}

export function attachmentPolicy(agentId: string, modelAcceptsImages = false): AttachmentPolicy {
  const fileMb = limit(process.env.CHAT_ATTACHMENTS_MAX_FILE_MB, 5, SAAS_MODE ? 10 : 25);
  const totalMb = limit(process.env.CHAT_ATTACHMENTS_MAX_TOTAL_MB, 10, SAAS_MODE ? 20 : 50);
  const configured = process.env.CHAT_ATTACHMENTS_ALLOWED_TYPES?.split(",").map((type) => type.trim().toLowerCase());
  const imageAgents = process.env.CHAT_ATTACHMENTS_IMAGE_AGENT_IDS?.split(",").map((id) => id.trim()) ?? [];
  const images = modelAcceptsImages || imageAgents.includes(agentId) || (!SAAS_MODE && imageAgents.includes("*"));
  const pdf = ["/usr/bin/prlimit", "/usr/bin/pdfinfo", "/usr/bin/pdftotext"].every((path) => existsSync(path));
  const formats = isStorageConfigured() ? builtInFormats.filter((format) => {
    if (configured && !configured.includes(format) && !configured.includes(attachmentFormats[format].mime)) return false;
    if (format === "pdf") return pdf;
    return format === "txt" || images;
  }) : [];
  return {
    formats,
    maxFiles: limit(process.env.CHAT_ATTACHMENTS_MAX_FILES, 3, SAAS_MODE ? 5 : 10),
    maxFileBytes: Math.min(fileMb, totalMb) * MIB,
    maxTotalBytes: totalMb * MIB,
    maxTextBytes: ATTACHMENT_TEXT_BYTES,
  };
}

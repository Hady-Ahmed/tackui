import { z } from "zod";
import { getAgent } from "@/lib/agents/agent-store";
import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import { DIRECT_CHAT_ENABLED } from "@/lib/config/agentos";
import { getRequestUser } from "@/lib/auth/context";
import { query } from "@/lib/db/pg";
import { isMissionThread } from "@/lib/missions/thread-guard";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { attachmentPolicy } from "@/lib/attachments/config";
import { modelSupportsImageInput } from "@/lib/attachments/model-vision";
import { validateAttachmentFiles } from "@/lib/attachments/policy";
import { readBoundedBytes } from "@/lib/attachments/bytes";
import { validateAttachment } from "@/lib/attachments/validate";
import { AttachmentError, stageAttachments } from "@/lib/attachments/store";
import { logError } from "@/lib/log/error";

const uploadTarget = z.object({
  agentId: z.string().min(1).max(200),
  threadId: z.uuid(),
  messageId: z.uuid(),
});
const multipartOverhead = 64 * 1024;
let uploadsInFlight = 0;

function json(payload: object, status = 200) {
  return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

async function loadPolicy(user: { orgId: string }, agentId: string) {
  if (agentId === DIRECT_CHAT_ID) return DIRECT_CHAT_ENABLED ? attachmentPolicy(agentId, true) : null;
  const agent = await getAgent(agentId, user.orgId);
  return agent ? attachmentPolicy(agentId, modelSupportsImageInput(agent.requirements?.model)) : null;
}

export async function GET(request: Request) {
  const user = await getRequestUser(request);
  if (!user) return json({ error: "Unauthorized" }, 401);
  const limited = checkUserLimit(user.id, "agentRead");
  if (limited) return limited;
  const agentId = new URL(request.url).searchParams.get("agentId");
  const policy = agentId && agentId.length <= 200 ? await loadPolicy(user, agentId) : null;
  return policy ? json(policy) : json({ error: "Agent not found." }, 404);
}

export async function POST(request: Request) {
  const user = await getRequestUser(request);
  if (!user) return json({ error: "Unauthorized" }, 401);
  const limited = checkUserLimit(user.id, "chatAttachmentUpload") ?? checkUserLimit(user.orgId, "chatAttachmentWorkspace");
  if (limited) return limited;
  const target = uploadTarget.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!target.success) return json({ error: "Invalid attachment target." }, 400);
  const { agentId, threadId } = target.data;
  const policy = await loadPolicy(user, agentId);
  if (!policy) return json({ error: "Agent not found." }, 404);
  if (!policy.formats.length) return json({ error: "Attachments are unavailable for this agent." }, 503);

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.startsWith("multipart/form-data;")) return json({ error: "Expected a file upload." }, 415);
  if (Number(request.headers.get("content-length")) > policy.maxTotalBytes + multipartOverhead) {
    return json({ error: "Attachments exceed the message limit." }, 413);
  }
  const existing = await query<{ user_id: string; org_id: string; agent_id: string }>(
    "SELECT user_id, org_id, agent_id FROM thread_metadata WHERE thread_id = $1", [threadId],
  );
  const thread = existing.rows[0];
  if ((thread && (thread.user_id !== user.id || thread.agent_id !== agentId ||
      (agentId !== DIRECT_CHAT_ID && thread.org_id !== user.orgId))) ||
      (await query("SELECT 1 FROM deleted_threads WHERE thread_id = $1", [threadId])).rowCount ||
      await isMissionThread(threadId)) {
    return json({ error: "Conversation not found." }, 404);
  }

  if (uploadsInFlight >= 4) return json({ error: "Uploads are busy. Try again shortly." }, 429);
  uploadsInFlight++;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]);
  try {
    const bytes = await readBoundedBytes(request.body, policy.maxTotalBytes + multipartOverhead, signal);
    if (!bytes) return json({ error: "Attachments exceed the message limit." }, 413);
    let form: FormData;
    try {
      form = await new Response(new Uint8Array(bytes), { headers: { "Content-Type": contentType } }).formData();
    } catch {
      return json({ error: "The upload could not be read." }, 400);
    }
    const files = form.getAll("files");
    if (!files.length || !files.every((file) => typeof file !== "string")) return json({ error: "Choose at least one file." }, 400);
    const validation = validateAttachmentFiles(files, policy);
    if (validation) return json({ error: validation }, 400);

    const prepared = [];
    for (const file of files) {
      try {
        const safe = await validateAttachment(file, policy.maxFileBytes, signal);
        const name = file.name.replace(/[\u0000-\u001f\u007f/\\]/g, "_").slice(0, 160);
        prepared.push({ ...safe, name });
      } catch {
        if (signal.aborted) throw signal.reason;
        return json({ error: file.name.toLowerCase().endsWith(".pdf")
          ? "Use an unencrypted PDF with selectable text, up to 20 pages and 64 KB of extracted text."
          : "An attachment could not be read as its file type." }, 400);
      }
    }
    if (prepared.reduce((total, file) => total + file.bytes.byteLength, 0) > policy.maxTotalBytes) {
      return json({ error: "Processed attachments exceed the message limit." }, 413);
    }
    const attachments = await stageAttachments(user, target.data, prepared, signal);
    return json({ attachments }, 201);
  } catch (error) {
    if (request.signal.aborted) return json({ error: "Upload cancelled." }, 499);
    if (signal.aborted) return json({ error: "The upload timed out. Try again." }, 408);
    if (error instanceof AttachmentError) return json({ error: error.message }, error.status);
    logError("[attachments] upload failed", error);
    return json({ error: "The files could not be uploaded. Try again." }, 503);
  } finally {
    uploadsInFlight--;
  }
}

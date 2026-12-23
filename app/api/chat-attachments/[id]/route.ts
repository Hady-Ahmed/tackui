import { z } from "zod";
import { getRequestUser } from "@/lib/auth/context";
import { getObject } from "@/lib/storage/client";
import { getAttachmentForRead } from "@/lib/attachments/store";
import { checkUserLimit } from "@/lib/ratelimit/middleware";
import { logWarn } from "@/lib/log/error";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getRequestUser(request);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const limited = checkUserLimit(user.id, "chatAttachmentRead");
  if (limited) return limited;
  const id = z.uuid().safeParse((await params).id);
  const file = id.success && await getAttachmentForRead(user, id.data);
  if (!file) return Response.json({ error: "Attachment not found." }, { status: 404 });
  try {
    const object = await getObject(file.storage_key);
    const inline = file.mime.startsWith("image/") && new URL(request.url).searchParams.get("download") !== "1";
    const name = encodeURIComponent(file.name.toWellFormed()).replace(/['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16));
    return new Response(object.body, { headers: {
      "Content-Type": file.mime,
      "Content-Length": String(file.size),
      "Cache-Control": "private, no-store",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
      "Content-Security-Policy": "sandbox",
      "X-Content-Type-Options": "nosniff",
    } });
  } catch (error) {
    logWarn("[attachments] read failed", error, { id: file.id });
    return Response.json({ error: "The attachment is unavailable." }, { status: 503 });
  }
}

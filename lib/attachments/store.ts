import { randomUUID } from "node:crypto";
import type { RequestUser } from "@/lib/auth/request-context";
import { query, withTransaction, type PgQueryable } from "@/lib/db/pg";
import { logWarn } from "@/lib/log/error";
import { deleteObject, isStorageConfigured, putObject } from "@/lib/storage/client";
import { SAAS_MODE } from "@/lib/config/saas";
import { DIRECT_CHAT_ID } from "@/lib/agents/direct-chat";
import { ATTACHMENT_DRAFT_MS, type ChatAttachment } from "./policy";

export class AttachmentError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface AttachmentRow {
  id: string;
  name: string;
  mime: ChatAttachment["mime"];
  size: number;
  storage_key: string;
  extracted_text: string | null;
  message_id: string;
  expires_at: Date | null;
}

type PreparedFile = {
  name: string;
  mime: ChatAttachment["mime"];
  bytes: Uint8Array;
  text: string | null;
};

const fields = "id, name, mime, size, storage_key, extracted_text, message_id, expires_at";

export async function stageAttachments(
  user: RequestUser,
  target: { threadId: string; agentId: string; messageId: string },
  files: PreparedFile[],
  signal: AbortSignal,
): Promise<ChatAttachment[]> {
  const expires = new Date(Date.now() + ATTACHMENT_DRAFT_MS);
  const uploads = files.map((file) => {
    const id = randomUUID();
    return { ...file, id, storageKey: `chat-attachments/${id}`, size: file.bytes.byteLength };
  });
  // Keep a durable deletion record before any object write can succeed.
  await withTransaction(async (db) => {
    await db.query('SELECT id FROM organization WHERE id = $1 FOR UPDATE', [user.orgId]);
    if (SAAS_MODE) {
      const used = await db.query<{ bytes: string }>(
        "SELECT COALESCE(SUM(size), 0) AS bytes FROM chat_attachments WHERE org_id = $1", [user.orgId],
      );
      if (Number(used.rows[0].bytes) + uploads.reduce((total, file) => total + file.size, 0) > 1024 ** 3) {
        throw new AttachmentError("This workspace has reached its 1 GB attachment storage limit.", 413);
      }
    }
    for (const file of uploads) {
      await db.query(
        `INSERT INTO chat_attachments
           (id, thread_id, agent_id, user_id, org_id, message_id, name, mime, size, storage_key, extracted_text, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [file.id, target.threadId, target.agentId, user.id, user.orgId, target.messageId, file.name,
          file.mime, file.size, file.storageKey, file.text, expires],
      );
    }
  });

  const ids = uploads.map((file) => file.id);
  try {
    for (const file of uploads) {
      signal.throwIfAborted();
      await putObject(file.storageKey, file.bytes, file.mime, signal);
    }
    signal.throwIfAborted();
    await query("UPDATE chat_attachments SET ready = TRUE WHERE id = ANY($1::uuid[])", [ids]);
  } catch (error) {
    // A failed storage response can race the last object write. Keep a
    // short grace period before cleanup, and retain the original deadline
    // if this retry also fails.
    await query("UPDATE chat_attachments SET expires_at = $2 WHERE id = ANY($1::uuid[])", [
      ids, new Date(Date.now() + 5 * 60_000),
    ]).catch((error) => logWarn("[attachments] could not expedite failed upload cleanup", error));
    throw error;
  }
  return uploads.map(({ id, name, mime, size }) => ({ id, name, mime, size }));
}

export async function getAttachmentForRead(user: RequestUser, id: string): Promise<AttachmentRow | undefined> {
  const result = await query<AttachmentRow>(
    `SELECT ${fields} FROM chat_attachments a
     WHERE a.id = $1 AND a.user_id = $2 AND (a.org_id = $3 OR a.agent_id = $4) AND a.ready
       AND (a.expires_at > now() OR (a.expires_at IS NULL AND EXISTS (
         SELECT 1 FROM thread_metadata t
         WHERE t.thread_id = a.thread_id AND t.user_id = a.user_id
           AND (t.org_id = a.org_id OR (a.agent_id = $4 AND t.agent_id = $4))
       )))
       AND NOT EXISTS (SELECT 1 FROM deleted_threads d WHERE d.thread_id = a.thread_id)`,
    [id, user.id, user.orgId, DIRECT_CHAT_ID],
  );
  return result.rows[0];
}

export async function getAttachmentsForRun(user: RequestUser, threadId: string, agentId: string, ids: string[]) {
  const result = await query<AttachmentRow>(
    `SELECT ${fields} FROM chat_attachments
     WHERE id = ANY($1::uuid[]) AND thread_id = $2 AND agent_id = $3 AND user_id = $4 AND (org_id = $5 OR agent_id = $6)
       AND ready AND (expires_at IS NULL OR expires_at > now())`,
    [ids, threadId, agentId, user.id, user.orgId, DIRECT_CHAT_ID],
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

/** Commit the references alongside the saved run. The longer lifetime is
 * earned by the persisted message, rather than by a successful put alone. */
export async function retainChatAttachments(
  db: PgQueryable, user: RequestUser, threadId: string, references: ReadonlyMap<string, string>,
): Promise<void> {
  for (const [id, messageId] of references) {
    await db.query(
      `UPDATE chat_attachments SET expires_at = NULL WHERE id = $1 AND message_id::text = $2
       AND thread_id = $3 AND user_id = $4 AND (org_id = $5 OR agent_id = $6) AND ready
       AND (expires_at IS NULL OR expires_at > now())`,
      [id, messageId, threadId, user.id, user.orgId, DIRECT_CHAT_ID],
    );
  }
}

export async function expireThreadAttachments(db: PgQueryable, threadId: string): Promise<void> {
  await db.query(
    `UPDATE chat_attachments SET expires_at = now()
     WHERE thread_id = $1 AND ready AND (expires_at IS NULL OR expires_at > now())`,
    [threadId],
  );
}

export async function cleanUpChatAttachments(): Promise<void> {
  if (!isStorageConfigured()) return;
  const due = await query<{ id: string; storage_key: string }>(`
    WITH due AS (
      SELECT a.id FROM chat_attachments a
      WHERE (a.cleanup_retry_at IS NULL OR a.cleanup_retry_at <= now())
        AND (a.expires_at <= now() OR (
          a.expires_at IS NULL AND a.created_at < now() - interval '24 hours' AND NOT EXISTS (
            SELECT 1 FROM thread_metadata t JOIN organization o ON o.id = t.org_id JOIN "user" u ON u.id = t.user_id
            WHERE t.thread_id = a.thread_id AND t.user_id = a.user_id
              AND (t.org_id = a.org_id OR (a.agent_id = $1 AND t.agent_id = $1))
          )
        ))
      ORDER BY a.created_at LIMIT 50 FOR UPDATE SKIP LOCKED
    )
    UPDATE chat_attachments a SET cleanup_retry_at = now() + interval '5 minutes'
    FROM due WHERE a.id = due.id RETURNING a.id, a.storage_key
  `, [DIRECT_CHAT_ID]);
  for (const file of due.rows) {
    try {
      await deleteObject(file.storage_key);
      await query("DELETE FROM chat_attachments WHERE id = $1", [file.id]);
    } catch (error) {
      logWarn("[attachments] object cleanup will retry", error, { id: file.id });
    }
  }
}

/**
 * Mission artifacts (plan §12): private bytes + metadata rows.
 *
 * The agent's `save_artifact` tool posts a URL or base64 payload; this module
 * fetches/decodes it under hard caps, sniffs the bytes (the declared MIME is
 * never trusted), uploads to the private bucket, then opens a short
 * transaction that locks the mission row, re-checks per-mission caps, inserts
 * the metadata row, and journals `artifact_saved`. If the cap loses the race
 * the just-uploaded object is deleted again.
 *
 * Bytes are uploaded before the transaction so the mission row lock is held
 * for microseconds, not for a 25 MB upload. Two concurrent uploads cannot
 * both slip past the cap: the second transaction sees the first row.
 */

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { fetchGuardedRedirects, assertSafeUrl, UnsafeUrlError } from "@/lib/net/safe-fetch";
import { query, withTransaction } from "@/lib/db/pg";
import { logWarn } from "@/lib/log/error";
import { sanitizeState } from "@/lib/missions/dossier";
import { appendMissionEventTx } from "@/lib/missions/store";
import { serializedBytes } from "@/lib/missions/schemas";
import type { Mission, MissionArtifactRef } from "@/lib/missions/types";
import { deleteObject, putObject, StorageNotConfiguredError } from "./client";
import type { PublicArtifact } from "./public";

export { StorageNotConfiguredError };
export type { PublicArtifact };

/** Decoded bytes per artifact. */
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;
/** Raw callback body cap (base64 inflates ~4/3). */
export const MAX_ARTIFACT_REQUEST_BYTES = 35 * 1024 * 1024;
/** Per-mission retention caps enforced under the mission row lock. */
export const MAX_MISSION_ARTIFACTS = 50;
export const MAX_MISSION_ARTIFACT_BYTES = 500 * 1024 * 1024;
/** Agent-supplied metadata cap. */
export const MAX_ARTIFACT_METADATA_BYTES = 4 * 1024;

/**
 * The MIME allowlist. No `image/svg+xml` and no `text/html`: an inline
 * response from the app origin is a stored-XSS primitive.
 */
export const ARTIFACT_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/csv",
  "text/plain",
  "application/zip",
] as const;

export type ArtifactMime = (typeof ARTIFACT_MIME_TYPES)[number];

const MAX_BASE64_LENGTH = Math.ceil(MAX_ARTIFACT_BYTES / 3) * 4;

export const saveArtifactSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    mime: z.enum(ARTIFACT_MIME_TYPES),
    /** Exactly one of url/base64 is required. */
    url: z.url().max(2048).optional(),
    base64: z.string().max(MAX_BASE64_LENGTH).optional(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((value, ctx) => {
    const sources = (value.url ? 1 : 0) + (value.base64 ? 1 : 0);
    if (sources !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: "Provide exactly one of url or base64.",
      });
    }
    if (serializedBytes(value.metadata) > MAX_ARTIFACT_METADATA_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["metadata"],
        message: `metadata is too large (limit ${MAX_ARTIFACT_METADATA_BYTES} bytes).`,
      });
    }
  });

export type SaveArtifactInput = z.input<typeof saveArtifactSchema>;

export type ArtifactErrorCode =
  | "ARTIFACT_INVALID"
  | "ARTIFACT_TOO_LARGE"
  | "ARTIFACT_LIMIT"
  | "ARTIFACT_FETCH_FAILED"
  | "ARTIFACT_STORAGE_UNAVAILABLE";

export class ArtifactError extends Error {
  readonly status: number;
  readonly code: ArtifactErrorCode;

  constructor(status: number, code: ArtifactErrorCode, message: string) {
    super(message);
    this.name = "ArtifactError";
    this.status = status;
    this.code = code;
  }
}

export interface Artifact {
  id: string;
  orgId: string;
  userId: string;
  missionId: string | null;
  cycleId: string | null;
  name: string;
  mime: string;
  size: number;
  storageKey: string;
  sha256: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

interface ArtifactRow {
  id: string;
  org_id: string;
  user_id: string;
  mission_id: string | null;
  cycle_id: string | null;
  name: string;
  mime: string;
  size: string | number;
  storage_key: string;
  sha256: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
}

const ARTIFACT_COLUMNS = `id, org_id, user_id, mission_id, cycle_id, name, mime,
  size, storage_key, sha256, metadata, created_at`;

function rowToArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    missionId: row.mission_id,
    cycleId: row.cycle_id,
    name: row.name,
    mime: row.mime,
    size: Number(row.size),
    storageKey: row.storage_key,
    sha256: row.sha256,
    metadata: row.metadata,
    createdAt: row.created_at,
  };
}

export function toPublicArtifact(artifact: Artifact): PublicArtifact {
  return {
    id: artifact.id,
    name: artifact.name,
    mime: artifact.mime,
    size: artifact.size,
    cycleId: artifact.cycleId,
    // Metadata is agent-authored: redact secret-shaped keys at the read
    // boundary too, so older rows stored before save-time sanitization can
    // never reach a client verbatim.
    metadata: sanitizeState(artifact.metadata) as Record<string, unknown>,
    createdAt: artifact.createdAt.toISOString(),
  };
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.length <= bytes.length && prefix.every((b, i) => bytes[i] === b);
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  return [...text].every((char, i) => bytes[offset + i] === char.charCodeAt(0));
}

function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // Printable text plus the common whitespace controls; other C0 controls
    // and DEL mean binary, not text.
    return !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text);
  } catch {
    return false;
  }
}

/**
 * Identify the bytes by magic bytes / text validity. Returns null when the
 * content is not one of the allowlisted types. `text/csv` has no magic
 * number, so valid UTF-8 text sniffs as `text/plain` and the caller accepts a
 * `text/csv` declaration against it.
 */
export function sniffArtifactMime(bytes: Uint8Array): ArtifactMime | null {
  if (hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (hasPrefix(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) {
    return "image/gif";
  }
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    return "image/webp";
  }
  if (asciiAt(bytes, 0, "%PDF-")) return "application/pdf";
  if (
    hasPrefix(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    hasPrefix(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    hasPrefix(bytes, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return "application/zip";
  }
  return looksLikeText(bytes) ? "text/plain" : null;
}

function assertMimeMatches(declared: ArtifactMime, bytes: Uint8Array): void {
  const sniffed = sniffArtifactMime(bytes);
  if (!sniffed) {
    throw new ArtifactError(
      400,
      "ARTIFACT_INVALID",
      "The artifact bytes are not a supported image, PDF, text, CSV, or zip file.",
    );
  }
  const textPair =
    sniffed === "text/plain" &&
    (declared === "text/plain" || declared === "text/csv");
  if (sniffed !== declared && !textPair) {
    throw new ArtifactError(
      400,
      "ARTIFACT_INVALID",
      `The artifact bytes are ${sniffed}, not the declared ${declared}.`,
    );
  }
}

function decodeBase64(value: string): Uint8Array {
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)
  ) {
    throw new ArtifactError(400, "ARTIFACT_INVALID", "base64 is not valid.");
  }
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new ArtifactError(
      413,
      "ARTIFACT_TOO_LARGE",
      `Artifacts are limited to ${MAX_ARTIFACT_BYTES} bytes.`,
    );
  }
  return new Uint8Array(bytes);
}

function timeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(60_000)
    : undefined;
}

/** Count a response body as it arrives, never buffering past the cap. */
async function readResponseBytes(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_ARTIFACT_BYTES) {
    throw new ArtifactError(
      413,
      "ARTIFACT_TOO_LARGE",
      `Artifacts are limited to ${MAX_ARTIFACT_BYTES} bytes.`,
    );
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ARTIFACT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ArtifactError(
          413,
          "ARTIFACT_TOO_LARGE",
          `Artifacts are limited to ${MAX_ARTIFACT_BYTES} bytes.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchUrlBytes(url: string): Promise<Uint8Array> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ArtifactError(400, "ARTIFACT_INVALID", "url is not a valid URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new ArtifactError(
      400,
      "ARTIFACT_INVALID",
      "Artifact URLs must use https.",
    );
  }
  try {
    await assertSafeUrl(url);
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      throw new ArtifactError(
        400,
        "ARTIFACT_INVALID",
        "The artifact URL is not reachable from this deployment.",
      );
    }
    throw err;
  }

  let response: Response;
  try {
    response = await fetchGuardedRedirects(url, {
      method: "GET",
      signal: timeoutSignal(),
    });
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      throw new ArtifactError(
        400,
        "ARTIFACT_INVALID",
        "The artifact URL redirects somewhere this deployment may not reach.",
      );
    }
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new ArtifactError(
        504,
        "ARTIFACT_FETCH_FAILED",
        "Fetching the artifact URL timed out.",
      );
    }
    throw new ArtifactError(
      502,
      "ARTIFACT_FETCH_FAILED",
      "Could not fetch the artifact URL.",
    );
  }
  if (!response.ok) {
    throw new ArtifactError(
      502,
      "ARTIFACT_FETCH_FAILED",
      `The artifact URL returned HTTP ${response.status}.`,
    );
  }
  // The initial URL is https-only, but a redirect hop may point at plain
  // http. Reject it before reading bytes: `fetchGuardedRedirects` guards
  // SSRF on every hop, not the transport. An empty `url` only occurs on
  // synthesized responses in tests; a real fetch always populates it.
  if (response.url && new URL(response.url).protocol !== "https:") {
    throw new ArtifactError(
      400,
      "ARTIFACT_INVALID",
      "The artifact URL redirected to a non-https address.",
    );
  }
  return readResponseBytes(response);
}

export interface SaveArtifactResult {
  artifactId: string;
}

/**
 * Save one mission artifact. `input` is already zod-validated by the route;
 * the pure fetch/decode/sniff steps run before the row lock is taken.
 */
export async function saveMissionArtifact(
  mission: Mission,
  cycleId: string,
  input: SaveArtifactInput,
): Promise<SaveArtifactResult> {
  const bytes = input.url
    ? await fetchUrlBytes(input.url)
    : decodeBase64(input.base64 ?? "");
  if (bytes.byteLength === 0) {
    throw new ArtifactError(400, "ARTIFACT_INVALID", "The artifact is empty.");
  }
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new ArtifactError(
      413,
      "ARTIFACT_TOO_LARGE",
      `Artifacts are limited to ${MAX_ARTIFACT_BYTES} bytes.`,
    );
  }
  assertMimeMatches(input.mime, bytes);

  const id = randomUUID();
  const storageKey = `missions/${mission.id}/${randomUUID()}`;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const metadata = sanitizeState(input.metadata ?? {}) as Record<string, unknown>;

  try {
    await putObject(storageKey, bytes, input.mime);
  } catch (err) {
    if (err instanceof StorageNotConfiguredError) {
      throw new ArtifactError(
        503,
        "ARTIFACT_STORAGE_UNAVAILABLE",
        "Artifact storage is not configured on this deployment.",
      );
    }
    throw err;
  }

  try {
    const saved = await withTransaction(async (client) => {
      const locked = await client.query<{ id: string }>(
        `SELECT id FROM missions WHERE id = $1 FOR UPDATE`,
        [mission.id],
      );
      if (!locked.rows[0]) return { status: "missing" as const };

      const totals = await client.query<{ count: string; bytes: string }>(
        `SELECT count(*)::int AS count, COALESCE(sum(size), 0)::bigint AS bytes
         FROM artifacts WHERE mission_id = $1`,
        [mission.id],
      );
      const count = Number(totals.rows[0]?.count ?? 0);
      const used = Number(totals.rows[0]?.bytes ?? 0);
      if (
        count >= MAX_MISSION_ARTIFACTS ||
        used + bytes.byteLength > MAX_MISSION_ARTIFACT_BYTES
      ) {
        return { status: "limit" as const };
      }

      const inserted = await client.query<ArtifactRow>(
        `INSERT INTO artifacts (
           id, org_id, user_id, mission_id, cycle_id, name, mime, size,
           storage_key, sha256, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
         RETURNING ${ARTIFACT_COLUMNS}`,
        [
          id,
          mission.orgId,
          mission.userId,
          mission.id,
          cycleId,
          input.name,
          input.mime,
          bytes.byteLength,
          storageKey,
          sha256,
          JSON.stringify(metadata),
        ],
      );
      await appendMissionEventTx(client, mission.id, cycleId, "artifact_saved", {
        artifactId: id,
        name: input.name,
        mime: input.mime,
        size: bytes.byteLength,
      });
      return { status: "saved" as const, artifact: rowToArtifact(inserted.rows[0]) };
    });

    if (saved.status === "limit") {
      throw new ArtifactError(
        409,
        "ARTIFACT_LIMIT",
        `This mission has reached its artifact limit (${MAX_MISSION_ARTIFACTS} files / ${
          MAX_MISSION_ARTIFACT_BYTES / (1024 * 1024)
        } MB).`,
      );
    }
    if (saved.status === "missing") {
      throw new ArtifactError(404, "ARTIFACT_INVALID", "Mission not found.");
    }
    return { artifactId: saved.artifact.id };
  } catch (err) {
    // The bytes were uploaded but no row will reference them.
    await deleteObject(storageKey).catch((cleanupErr: unknown) => {
      logWarn("[storage] failed to remove an orphaned artifact object", cleanupErr, {
        missionId: mission.id,
        artifactId: id,
      });
    });
    throw err;
  }
}

/** Metadata list for the mission's Artifacts tab, newest first. */
export async function listMissionArtifacts(
  missionId: string,
): Promise<Artifact[]> {
  const result = await query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS} FROM artifacts
     WHERE mission_id = $1 ORDER BY created_at DESC, id DESC`,
    [missionId],
  );
  return result.rows.map(rowToArtifact);
}

export async function getArtifact(id: string): Promise<Artifact | null> {
  const result = await query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id = $1`,
    [id],
  );
  const row = result.rows[0];
  return row ? rowToArtifact(row) : null;
}

/**
 * Resolve the ids a report linked to mission-owned artifact refs. Unknown or
 * foreign ids are ignored — an agent cannot attach another mission's file to
 * its dossier by guessing an id.
 */
export async function resolveReportArtifactRefs(
  missionId: string,
  ids: readonly string[],
): Promise<MissionArtifactRef[]> {
  const unique = [...new Set(ids)].filter(Boolean).slice(0, 50);
  if (unique.length === 0) return [];
  const result = await query<{ id: string; name: string }>(
    `SELECT id, name FROM artifacts
     WHERE mission_id = $1 AND id = ANY($2::text[])
     ORDER BY created_at ASC, id ASC`,
    [missionId, unique],
  );
  return result.rows.map((row) => ({ id: row.id, name: row.name }));
}

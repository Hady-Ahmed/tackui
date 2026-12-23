/**
 * Private object-storage client (plan §12.1).
 *
 * One S3-compatible client configured by env: MinIO in compose/dev, S3 or R2
 * in production with the same code. The bucket is private — the app proxies
 * downloads, so keys never reach the browser and no public URL is minted.
 *
 * Env is read at CALL time, not module load: the app boots without storage
 * (missions/artifacts are optional infrastructure), tests can stub a client,
 * and the artifact routes answer 503 instead of crashing at import.
 */

import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type GetObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { Readable } from "node:stream";

export type StorageErrorCode = "STORAGE_NOT_CONFIGURED";

export class StorageNotConfiguredError extends Error {
  readonly code: StorageErrorCode = "STORAGE_NOT_CONFIGURED";

  constructor(message = "Object storage is not configured.") {
    super(message);
    this.name = "StorageNotConfiguredError";
  }
}

interface StorageConfig {
  endpoint: string | null;
  region: string;
  bucket: string;
  accessKeyId: string | null;
  secretAccessKey: string | null;
  forcePathStyle: boolean;
}

function envFlag(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

/**
 * Read the storage configuration at call time. A blank env var is missing,
 * not an empty credential (MinIO would otherwise sign with "").
 */
function storageConfig(): StorageConfig {
  const bucket = process.env.STORAGE_BUCKET?.trim();
  if (!bucket) throw new StorageNotConfiguredError();
  const accessKeyId = process.env.STORAGE_ACCESS_KEY_ID?.trim() || null;
  const secretAccessKey =
    process.env.STORAGE_SECRET_ACCESS_KEY?.trim() || null;
  return {
    endpoint: process.env.STORAGE_ENDPOINT?.trim() || null,
    region: process.env.STORAGE_REGION?.trim() || "us-east-1",
    bucket,
    accessKeyId,
    secretAccessKey,
    // MinIO needs path-style addressing; S3/R2 set this false.
    forcePathStyle: envFlag(process.env.STORAGE_FORCE_PATH_STYLE),
  };
}

/** Whether downloads/uploads can work at all. Routes degrade to 503. */
export function isStorageConfigured(): boolean {
  try {
    storageConfig();
    return true;
  } catch {
    return false;
  }
}

interface CachedClient {
  signature: string;
  client: S3Client;
}

let cached: CachedClient | null = null;

function clientFor(config: StorageConfig): S3Client {
  // Cache one client per configuration; a test or a restart that changes env
  // gets a fresh client instead of signing with stale credentials.
  const signature = JSON.stringify(config);
  if (cached?.signature === signature) return cached.client;
  const client = new S3Client({
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    ...(config.accessKeyId && config.secretAccessKey
      ? {
          credentials: {
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey,
          },
        }
      : {}),
  });
  cached = { signature, client };
  return client;
}

/** Store one private object. The caller owns key generation and size caps. */
export async function putObject(
  key: string,
  body: Uint8Array,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  const config = storageConfig();
  await clientFor(config).send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
    { abortSignal: signal },
  );
}

export interface StoredObject {
  body: ReadableStream<Uint8Array>;
}

/**
 * Read a private object's bytes as a web stream. The route sets the response
 * headers from the artifact row, so the object's own metadata is ignored.
 */
export async function getObject(key: string): Promise<StoredObject> {
  const config = storageConfig();
  const output: GetObjectCommandOutput = await clientFor(config).send(
    new GetObjectCommand({ Bucket: config.bucket, Key: key }),
  );
  if (!output.Body) {
    throw new Error("Stored object has no body.");
  }
  const body = output.Body;
  if (body instanceof Readable) {
    return {
      body: Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>,
    };
  }
  return { body: body as ReadableStream<Uint8Array> };
}

/** Best-effort delete; the caller logs failures and still removes the row. */
export async function deleteObject(key: string): Promise<void> {
  const config = storageConfig();
  await clientFor(config).send(
    new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
  );
}

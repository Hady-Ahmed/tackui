/**
 * Client-safe artifact wire shape. Kept out of `lib/storage/artifacts.ts`
 * so a component can import the type without pulling the database/S3/crypto
 * modules into the browser bundle.
 */

export interface PublicArtifact {
  id: string;
  name: string;
  mime: string;
  size: number;
  cycleId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

/** MIME types the browser may render inline (raster images only). */
const INLINE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export function isInlineImageMime(mime: string): boolean {
  return INLINE_IMAGE_MIMES.has(mime);
}

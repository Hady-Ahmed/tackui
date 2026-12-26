/** Count bytes from the stream before buffering or parsing its contents. */
export async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null, limit: number, signal?: AbortSignal,
): Promise<Buffer | null> {
  signal?.throwIfAborted();
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  let buffer = Buffer.alloc(0);
  let size = 0;
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) return buffer.subarray(0, size);
      const end = size + next.value.byteLength;
      if (end > limit) {
        cancel();
        return null;
      }
      if (end > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(end, 4096, buffer.length * 2)));
        buffer.copy(grown, 0, 0, size);
        buffer = grown;
      }
      buffer.set(next.value, size);
      size = end;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

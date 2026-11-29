type ByteBody = {
  getReader(): {
    read(): Promise<{ done: true } | { done: false; value: Uint8Array }>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
};

export async function readBoundedBytes(body: ByteBody, limit: number, limitMessage: string): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, length);
      if (chunk.value.byteLength === 0) continue;
      length += chunk.value.byteLength;
      if (length > limit) throw new Error(limitMessage);
      chunks.push(chunk.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

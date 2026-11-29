/** Bounded response reading: the body is capped while it streams, not after. */
type StreamChunk = { readonly done: boolean; readonly value?: Uint8Array };

const isStreamChunk = (value: unknown): value is StreamChunk =>
  typeof value === "object" &&
  value !== null &&
  "done" in value &&
  typeof value.done === "boolean" &&
  (!("value" in value) || value.value === undefined || value.value instanceof Uint8Array);

export const readBounded = async (response: Response, maxBytes: number): Promise<Uint8Array> => {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    throw new Error("CAL response exceeds the byte bound");
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new Error("CAL response exceeds the byte bound");
    }
    return buffer;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a response stream is sequential
    const chunk: unknown = await reader.read();
    if (!isStreamChunk(chunk)) {
      throw new Error("CAL response stream is malformed");
    }
    if (chunk.done) {
      break;
    }
    if (chunk.value === undefined) {
      throw new Error("CAL response stream chunk carries no bytes");
    }
    total += chunk.value.length;
    if (total > maxBytes) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- cancellation is part of the sequential read
      await reader.cancel();
      throw new Error("CAL response exceeds the byte bound");
    }
    chunks.push(chunk.value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

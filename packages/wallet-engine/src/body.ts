const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/**
 * A response body as text, refusing anything over `maxBytes` — by its declared length up front or
 * by the bytes actually read. Throws on oversize; transport errors propagate.
 */
export const readLimitedBody = async (res: Response, maxBytes: number): Promise<string> => {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    throw new Error("response exceeds the size limit");
  }
  if (res.body !== null && typeof res.body.getReader === "function") {
    const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- stream chunks are inherently sequential
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.length;
      if (length > maxBytes) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- cancel before refusing the oversized body
        await reader.cancel().catch(() => undefined);
        throw new Error("response exceeds the size limit");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(bytes);
  }
  const text = await res.text();
  if (byteLength(text) > maxBytes) {
    throw new Error("response exceeds the size limit");
  }
  return text;
};

import { EngineStoreError } from "../errors.ts";

export const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.length === b.length && a.every((byte, i) => byte === b[i]);

/** NUL is the composite-key/AAD separator — a name or key containing it collides. */
export function checkName(kind: "collection" | "key", value: string): void {
  if (value.includes("\u0000")) {
    throw new EngineStoreError("invalid-input", `${kind} must not contain NUL`);
  }
}

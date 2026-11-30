import { hasHiddenCharacters } from "./display.ts";
/**
 * The family-neutral memo validator shared by TRON (`raw_data.data`) and Solana (SPL Memo): a memo
 * is 1–256 UTF-8 bytes, no line breaks and no hidden characters — the prompt shows it verbatim, so
 * anything that could hide a second line or an invisible payload is refused.
 */
import { ChainError } from "./errors.ts";

/** Memos are 1–256 UTF-8 bytes on both TRON and Solana. */
export const MEMO_MAX_BYTES = 256;

const utf8Encode = new TextEncoder();

/** A memo's wire bytes, or `invalid-request` when it breaks the memo rules. */
export const memoBytes = (memo: string): Uint8Array => {
  const bytes = utf8Encode.encode(memo);
  if (bytes.length === 0 || bytes.length > MEMO_MAX_BYTES) {
    throw new ChainError("invalid-request", `a memo is 1 to ${MEMO_MAX_BYTES} UTF-8 bytes`);
  }
  if (memo.includes("\n") || memo.includes("\r") || hasHiddenCharacters(memo)) {
    throw new ChainError(
      "invalid-request",
      "a memo must not contain newlines or hidden characters",
    );
  }
  return bytes;
};

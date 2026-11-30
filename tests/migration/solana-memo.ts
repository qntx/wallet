import type { SendParams } from "@qntx/wallet-engine";

/**
 * Solana sends accept Solana Pay's memo and references. The memo — one line of 1–256 UTF-8 bytes
 * under the same rules as TRON's — rides as an SPL Memo v2 instruction immediately before the
 * transfer; 1–8 distinct reference addresses join the transfer as read-only accounts. Both stay
 * refused on other families (memo is TRON and Solana only, references Solana only), and the kernel
 * prompt shows the memo verbatim in English and Chinese.
 */
export const solanaSend = (
  base: Omit<SendParams, "memo" | "references">,
  memo: string,
  references: ReadonlyArray<string>,
): SendParams => ({ ...base, memo, references });

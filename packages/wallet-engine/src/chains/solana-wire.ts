import { getTransactionEncoder } from "@solana/kit";

import { parseCompiledMessage } from "@qntx/wallet-chains/solana";

/**
 * Wire transaction bytes: kit's encoder lays the envelope out for the message version — legacy/v0
 * put a sig-count shortvec and the slots first, a SIMD-0385 v1 wire is the message followed by the
 * slots. Slots are keyed by the message's static accounts in order; object keys that look like
 * array indices iterate in numeric order, but a base58 address is never a canonical integer key, so
 * entry order is insertion order here.
 */
export const finalizeSolanaWire = (
  messageBytes: Uint8Array,
  signatures: ReadonlyArray<Uint8Array>,
): Uint8Array => {
  const { staticAccounts } = parseCompiledMessage(messageBytes);
  const slots: Record<string, Uint8Array> = {};
  for (const [i, sig] of signatures.entries()) {
    if (sig.length !== 64) {
      throw new Error(`solana signature must be 64 bytes, got ${sig.length}`);
    }
    const account = staticAccounts[i];
    if (account === undefined) {
      throw new Error("solana wire has more signatures than the message has accounts");
    }
    slots[account] = sig;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- kit brands the wire parts (TransactionMessageBytes/SignatureBytes); the encoder reads plain bytes
  const tx = { messageBytes, signatures: slots } as unknown as Parameters<
    ReturnType<typeof getTransactionEncoder>["encode"]
  >[0];
  return new Uint8Array(getTransactionEncoder().encode(tx));
};

/** The unsigned wire: the message behind zeroed signature slots — what a scan may disclose. */
export const unsignedSolanaWire = (messageBytes: Uint8Array): Uint8Array => {
  const { numRequiredSignatures } = parseCompiledMessage(messageBytes);
  return finalizeSolanaWire(
    messageBytes,
    Array.from({ length: numRequiredSignatures }, () => new Uint8Array(64)),
  );
};

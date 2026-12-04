import { getAddressDecoder, isAddress } from "@solana/addresses";

import { ChainError } from "../index.ts";

/** Well-known Solana program ids (base58, 32 bytes) — frozen constants. */
export const PROGRAM_IDS: Readonly<{
  system: string;
  computeBudget: string;
  associatedToken: string;
  token: string;
  token2022: string;
  memo1: string;
  memo2: string;
  stake: string;
  ed25519: string;
  secp256k1: string;
  secp256r1: string;
}> = Object.freeze({
  system: "11111111111111111111111111111111",
  computeBudget: "ComputeBudget111111111111111111111111111111",
  associatedToken: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  // SPL Memo programs — v1 is the deprecated original, v2 the current one Solana Pay pins.
  memo1: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
  memo2: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  stake: "Stake11111111111111111111111111111111111111",
  // anza-xyz/solana-sdk sdk-ids/src/lib.rs — the signature-verification precompiles
  ed25519: "Ed25519SigVerify111111111111111111111111111",
  secp256k1: "KeccakSecp256k11111111111111111111111111111",
  secp256r1: "Secp256r1SigVerify1111111111111111111111111",
});

/**
 * CAIP-2 ids the wallet knows. The wire message itself carries no network marker — `network` is the
 * only declaration and cannot be proven from the bytes.
 */
export const SOLANA_NETWORKS: ReadonlyArray<string> = Object.freeze([
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
] as const);

/** True when `value` is base58 that decodes to exactly 32 bytes. */
export const isSolanaAddress = (value: string): boolean => isAddress(value);

const decoder = getAddressDecoder();

/** Base58-encoded address for a 32-byte ed25519 public key. */
export function solanaAddressFromPublicKey(pubkey: Uint8Array): string {
  if (pubkey.length !== 32) {
    throw new ChainError("invalid-address", "expected a 32-byte ed25519 public key");
  }
  return decoder.decode(pubkey);
}

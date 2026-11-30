import { getU16Decoder, getU32Decoder, getU64Decoder } from "@solana/codecs";

import type { NamedAccounts } from "./message.ts";

/** Jupiter's swap program — recognised by program id like Lido's upgradeable proxies. */
export const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

const ROUTE_V2 = Uint8Array.from([0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14]);
const SHARED_ROUTE_V2 = Uint8Array.from([0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9]);

const u16 = getU16Decoder();
const u32 = getU32Decoder();
const u64 = getU64Decoder();

const startsWith = (data: Uint8Array, prefix: Uint8Array): boolean =>
  data.length >= prefix.length && prefix.every((b, i) => data[i] === b);

export type JupiterSwap = {
  readonly authority: string;
  readonly sourceMint: string;
  readonly destinationMint: string;
  readonly destinationTokenProgram: string;
  /**
   * The token account the user receives into — `user_destination_token_account` when the optional
   * destination account field carries the program id (None).
   */
  readonly destinationAccount: string;
  readonly inAmount: bigint;
  readonly quotedOut: bigint;
  readonly slippageBps: number;
  readonly platformFeeBps: number;
  /**
   * The fee token account — the first remaining account when `platformFeeBps` > 0, a token account
   * of one of the pair's mints (the program picks the side by its mint); "" when it resolves
   * through a lookup table. `undefined` iff `platformFeeBps` is 0.
   */
  readonly platformFeeAccount: string | undefined;
  /** The token program of the input mint — the fee account's owner for a sell-side fee. */
  readonly sourceTokenProgram: string;
};

const MAX_BPS = 10_000;

/**
 * A slippage above 100% has no "minimum received" — such a route is not recognised. A positive
 * `positiveSlippageBps` skims surplus into the fee account; its effect is not decoded, so such a
 * route is not recognised either.
 */
const withinTerms = (swap: JupiterSwap, positiveSlippageBps: number): JupiterSwap | undefined =>
  swap.slippageBps > MAX_BPS || positiveSlippageBps > 0 ? undefined : swap;

/**
 * `route_v2` / `shared_accounts_route_v2`: the fixed scalar prefix must be exact and the trailing
 * `route_plan` vector must declare enough remaining bytes (each step is ≥ 5 bytes on the wire). The
 * route steps themselves stay opaque — the intent only shows the inputs and the floor.
 */
export const decodeJupiterIx = (
  ix: { readonly accountIndices: ReadonlyArray<number>; readonly data: Uint8Array },
  named: NamedAccounts,
): JupiterSwap | undefined => {
  const { data } = ix;
  const account = (i: number): string | undefined => {
    const index = ix.accountIndices[i];
    return index === undefined ? undefined : named.at(index);
  };
  const accountAt = (i: number): string => account(i) ?? "";
  const planWellFormed = (offset: number): boolean => {
    if (data.length < offset + 4) {
      return false;
    }
    const count = u32.decode(data, offset);
    return data.length >= offset + 4 + count * 5;
  };
  const scalars = (
    o: number,
  ): {
    readonly inAmount: bigint;
    readonly quotedOut: bigint;
    readonly slippageBps: number;
    readonly platformFeeBps: number;
    readonly positiveSlippageBps: number;
  } => ({
    inAmount: u64.decode(data, o),
    quotedOut: u64.decode(data, o + 8),
    slippageBps: u16.decode(data, o + 16),
    platformFeeBps: u16.decode(data, o + 18),
    positiveSlippageBps: u16.decode(data, o + 20),
  });
  /* With a platform fee the first remaining account is the fee token account — index 10 of
     `route_v2`, 12 of `shared_accounts_route_v2`; without a fee that index is a route-step
     account and must not be read as one. */
  const feeAccount = (i: number, bps: number): string | undefined =>
    bps === 0 ? undefined : accountAt(i);
  if (startsWith(data, ROUTE_V2)) {
    /* scalars: u64 + u64 + u16 + u16 + u16 = 22 bytes after the 8-byte discriminator. */
    if (ix.accountIndices.length < 10 || !planWellFormed(30)) {
      return undefined;
    }
    const optionalDest = accountAt(7);
    const terms = scalars(8);
    if (terms.platformFeeBps > 0 && ix.accountIndices.length < 11) {
      return undefined;
    }
    return withinTerms(
      {
        authority: accountAt(0),
        sourceMint: accountAt(3),
        destinationMint: accountAt(4),
        sourceTokenProgram: accountAt(5),
        destinationTokenProgram: accountAt(6),
        destinationAccount: optionalDest === JUPITER_PROGRAM ? accountAt(2) : optionalDest,
        inAmount: terms.inAmount,
        quotedOut: terms.quotedOut,
        slippageBps: terms.slippageBps,
        platformFeeBps: terms.platformFeeBps,
        platformFeeAccount: feeAccount(10, terms.platformFeeBps),
      },
      terms.positiveSlippageBps,
    );
  }
  if (startsWith(data, SHARED_ROUTE_V2)) {
    /* u8 id precedes the same scalars — prefix is 8 + 1 + 22 = 31 bytes. */
    if (ix.accountIndices.length < 12 || !planWellFormed(31)) {
      return undefined;
    }
    const terms = scalars(9);
    if (terms.platformFeeBps > 0 && ix.accountIndices.length < 13) {
      return undefined;
    }
    return withinTerms(
      {
        authority: accountAt(1),
        sourceMint: accountAt(6),
        destinationMint: accountAt(7),
        sourceTokenProgram: accountAt(8),
        destinationTokenProgram: accountAt(9),
        destinationAccount: accountAt(5),
        inAmount: terms.inAmount,
        quotedOut: terms.quotedOut,
        slippageBps: terms.slippageBps,
        platformFeeBps: terms.platformFeeBps,
        platformFeeAccount: feeAccount(12, terms.platformFeeBps),
      },
      terms.positiveSlippageBps,
    );
  }
  return undefined;
};

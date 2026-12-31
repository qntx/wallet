import { base64 } from "@scure/base";
import {
  getAddressLookupTableDecoder,
  ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS,
} from "@solana-program/address-lookup-table";
import { AccountRole, address } from "@solana/kit";
import type { Instruction } from "@solana/kit";

import { ChainError } from "@qntx/wallet-chains";
import type { DisplayIntent } from "@qntx/wallet-chains";
import {
  PROGRAM_IDS,
  SOLANA_NATIVE_ASSET,
  JUPITER_PROGRAM,
  WSOL_MINT,
  associatedTokenAddress,
  isSolanaAddress,
} from "@qntx/wallet-chains/solana";

import { MAX_MESSAGE_BYTES } from "../chains/solana.ts";
import type { SimulationOutcome } from "../requests/simulation.ts";
import type { JupiterInstruction, JupiterSwapQuote } from "./index.ts";

/** Bound gateway terms before the engine prices the compiled transaction. */
export type JupiterBuild = Omit<JupiterSwapQuote, "networkFees">;

/** Programs a Jupiter `/build` set may touch — anything else is untrusted input. */
const ALLOWED_PROGRAMS = new Set([
  PROGRAM_IDS.system,
  PROGRAM_IDS.associatedToken,
  PROGRAM_IDS.token,
  PROGRAM_IDS.token2022,
  JUPITER_PROGRAM,
]);

export const toAsset = (mint: string): string => (mint === WSOL_MINT ? SOLANA_NATIVE_ASSET : mint);
export const fromAsset = (asset: string): string =>
  asset === SOLANA_NATIVE_ASSET ? WSOL_MINT : asset;

/** Wire instruction → kit instruction (`signer`/`writable` flags become the account role). */
export const jupiterIx = (ix: JupiterInstruction): Instruction => ({
  programAddress: address(ix.programId),
  accounts: ix.accounts.map((a) => ({
    address: address(a.address),
    role: a.signer
      ? a.writable
        ? AccountRole.WRITABLE_SIGNER
        : AccountRole.READONLY_SIGNER
      : a.writable
        ? AccountRole.WRITABLE
        : AccountRole.READONLY,
  })),
  data: ix.data,
});

/**
 * Verifies a decoded intent against a Jupiter quote: `summary` is `swap`, one outflow of the input
 * asset worth `inAmount` to the Jupiter program, exactly one `minimumReceived` of the output asset
 * worth `otherAmountThreshold` paid to the account.
 */
export const assertJupiterIntent = (
  quote: JupiterBuild,
  intent: DisplayIntent,
  account: string,
  jupiterFee: JupiterFeeConfig | undefined,
): void => {
  if (intent.summary !== "swap") {
    throw new ChainError("invalid-request", "the built transaction is not a Jupiter swap");
  }
  const [outflow] = intent.outflows;
  if (outflow === undefined) {
    throw new ChainError("invalid-request", "the quoted swap has no sell leg");
  }
  if (
    outflow.to !== JUPITER_PROGRAM ||
    outflow.amount.asset !== quote.sell ||
    BigInt(outflow.amount.amount) !== quote.sellAmount
  ) {
    throw new ChainError("invalid-request", "the quoted sell leg does not match the call");
  }
  const minimums = intent.minimumReceived ?? [];
  const [minimum] = minimums;
  if (minimums.length !== 1 || minimum === undefined) {
    throw new ChainError("invalid-request", "the quoted swap does not state one minimum received");
  }
  if (
    minimum.to !== account ||
    minimum.amount.asset !== quote.buy ||
    BigInt(minimum.amount.amount) !== quote.minBuyAmount
  ) {
    throw new ChainError("invalid-request", "the quoted minimum does not match the call");
  }
  assertJupiterFee(quote, intent.platformFees ?? [], jupiterFee);
};

/** The host's configured Jupiter platform fee — see `EngineOptions.jupiterFee`. */
export type JupiterFeeConfig = { readonly bps: number; readonly owner: string };

/**
 * Binds a quote's platform fee to the decoded fee rows and the host configuration: at most one
 * fee-bearing swap; no quote fee means no decoded fee; a quote fee is decoded exactly, is the
 * configured `bps`, and is paid into the owner's associated token account of the sell or buy mint
 * under the token program its `token` asset implies. Every violation throws — the decoded rows and
 * the quote are untrusted input.
 */
export const assertJupiterFee = (
  quote: JupiterBuild,
  decoded: ReadonlyArray<{ readonly bps: number; readonly account: string }>,
  config: JupiterFeeConfig | undefined,
): void => {
  if (decoded.length > 1) {
    throw new ChainError("invalid-request", "the swap charges more than one platform fee");
  }
  const { platform } = quote.fees;
  const [fee] = decoded;
  if (platform === undefined) {
    if (fee !== undefined) {
      throw new ChainError("invalid-request", "the swap charges a platform fee none was quoted");
    }
    return;
  }
  if (fee === undefined) {
    throw new ChainError("invalid-request", "the swap drops the quoted platform fee");
  }
  if (fee.bps !== platform.bps || fee.account !== platform.account) {
    throw new ChainError("invalid-request", "the swap's platform fee does not match the quote");
  }
  if (config === undefined) {
    throw new ChainError("invalid-request", "a platform fee is quoted but none is configured");
  }
  if (platform.bps !== config.bps) {
    throw new ChainError("invalid-request", "the quoted platform fee is not the configured bps");
  }
  /* The account must be the owner's ATA of the sell or buy mint — under whichever token program
     the mint lives; the mint it derives with fixes the fee token's asset id. */
  const mints = [fromAsset(quote.sell), fromAsset(quote.buy)];
  const programs = [PROGRAM_IDS.token, PROGRAM_IDS.token2022];
  const match = mints.find((mint) =>
    programs.some(
      (program) => associatedTokenAddress(config.owner, mint, program) === platform.account,
    ),
  );
  if (match === undefined) {
    throw new ChainError(
      "invalid-request",
      "the platform fee account is not the owner's token account of a swapped mint",
    );
  }
  if (platform.token !== toAsset(match)) {
    throw new ChainError("invalid-request", "the platform fee token does not match its mint");
  }
};

/**
 * The simulation must keep the quote's terms: the sell asset loses at most `sellAmount` (plus the
 * fee when it is SOL — lamports pays gas in the same asset), the buy asset gains at least
 * `minBuyAmount`, and no other asset decreases.
 */
export const assertJupiterSimulation = (
  quote: JupiterSwapQuote,
  simulation: SimulationOutcome | undefined,
  maxFee: bigint,
): void => {
  if (simulation?.status !== "success") {
    throw new ChainError(
      "invalid-request",
      `the swap simulation ${simulation?.status === "reverted" ? "reverted" : "is unavailable"}`,
    );
  }
  const total = (asset: string): bigint =>
    simulation.changes
      .filter((c: { readonly asset: string; readonly amount: string }) => c.asset === asset)
      .reduce((sum: bigint, c: { readonly amount: string }) => sum + BigInt(c.amount), 0n);
  const sellIsSol = quote.sell === SOLANA_NATIVE_ASSET;
  const lamportsFloor = sellIsSol ? -quote.sellAmount - maxFee : -maxFee;
  if (total(SOLANA_NATIVE_ASSET) < lamportsFloor) {
    throw new ChainError("invalid-request", "the simulation loses more than the sell amount");
  }
  if (!sellIsSol && total(quote.sell) < -quote.sellAmount) {
    throw new ChainError("invalid-request", "the simulation loses more than the sell amount");
  }
  if (total(quote.buy) < quote.minBuyAmount) {
    throw new ChainError("invalid-request", "the simulation gains less than the minimum received");
  }
  for (const change of simulation.changes) {
    if (
      change.asset !== quote.sell &&
      change.asset !== quote.buy &&
      change.asset !== SOLANA_NATIVE_ASSET &&
      BigInt(change.amount) < 0n
    ) {
      throw new ChainError("invalid-request", "the simulation loses an unrelated asset");
    }
  }
};

/** Raw table account data → the declared address list; wrong owner/layout is a decode error. */
export const readLookupTable = (owner: string, encoded: string): ReadonlyArray<string> => {
  if (owner !== ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS) {
    throw new ChainError(
      "invalid-request",
      "a swap lookup table is not owned by the address lookup program",
    );
  }
  // A table has a 56-byte metadata prefix and at most 256 public keys (u8 indexes).
  const maxBytes = 56 + 256 * 32;
  if (encoded.length > Math.ceil(maxBytes / 3) * 4) {
    throw new ChainError("invalid-request", "oversized swap lookup table");
  }
  try {
    const data = base64.decode(encoded);
    const table = getAddressLookupTableDecoder().decode(data);
    if (table.discriminator !== 1 || data.length !== 56 + 32 * table.addresses.length) {
      throw new Error("invalid table layout");
    }
    return table.addresses;
  } catch {
    throw new ChainError("invalid-request", "a swap lookup table failed to decode");
  }
};

/** The checks on a quote's instruction set that need no chain reads. */
export const jupiterInstructions = (quote: JupiterBuild): ReadonlyArray<Instruction> => {
  // Bound reads before fan-out: even an empty lookup costs 34 bytes of a 1232-byte packet.
  if (
    quote.lookupTables.length > Math.floor(MAX_MESSAGE_BYTES / 34) ||
    new Set(quote.lookupTables).size !== quote.lookupTables.length ||
    !quote.lookupTables.every(isSolanaAddress)
  ) {
    throw new ChainError("invalid-request", "invalid swap lookup addresses");
  }
  const all = [...quote.setup, quote.swap, ...(quote.cleanup === undefined ? [] : [quote.cleanup])];
  let bytes = 0;
  for (const ix of all) {
    bytes += 3 + ix.accounts.length + ix.data.length;
    if (bytes > MAX_MESSAGE_BYTES || !ix.accounts.every((a) => isSolanaAddress(a.address))) {
      throw new ChainError("invalid-request", "invalid swap instruction accounts or size");
    }
    if (ix.accounts.some((a) => a.signer && a.address !== quote.taker)) {
      throw new ChainError("invalid-request", "the swap requires another signer");
    }
    if (!ALLOWED_PROGRAMS.has(ix.programId)) {
      throw new ChainError(
        "invalid-request",
        `the quote touches a foreign program ${ix.programId}`,
      );
    }
  }
  if (quote.swap.programId !== JUPITER_PROGRAM) {
    throw new ChainError("invalid-request", "the swap instruction is not Jupiter's");
  }
  return all.map(jupiterIx);
};

export const decodeIxData = (data: string): Uint8Array => {
  try {
    return base64.decode(data);
  } catch {
    throw new ChainError("invalid-request", "an instruction's data is not base64");
  }
};

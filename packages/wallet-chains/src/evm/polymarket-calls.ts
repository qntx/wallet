/**
 * Recognition of Polymarket collateral and position calls on Polygon (chain 137): the pUSD
 * collateral ramps, the CTF collateral adapters and the V2 Router — the pinned contracts of
 * vectors/chains/polymarket-calls.json, verified on chain at block 98198965 (Sourcify exact
 * matches, ctf-exchange-v2 and polymarket-v2-external sources).
 *
 * - `CollateralOnramp.wrap(asset, to, amount)` pulls `amount` of USDC.e/USDC from the caller and
 *   mints exactly `amount` pUSD to `to`; `CollateralOfframp.unwrap` is the exact inverse. Both are
 *   1:1, so the decode is `full`.
 * - The collateral adapters' `redeemPositions` pays the caller's whole YES+NO balance as pUSD at the
 *   market's on-chain resolution — the bytes cannot bound the payout, so redeem is `partial`;
 *   `mergePositions` burns `amount` of each outcome for exactly `amount` pUSD (`full`). The first
 *   two arguments and the partition are ignored by the contracts, but the decoder still pins them
 *   (pUSD collateral, zero parent collection, partition [1, 2]) — anything else is a near miss.
 * - The V2 Router's `redeem(bytes31, outcomeIndex, amount)` redeems an explicit share amount at the
 *   module's resolution (`partial`); `merge(bytes31, amount)` is 1:1 (`full`). The first byte of
 *   the 31-byte condition id is the module id: 1 binary, 2 neg-risk; anything else (incl. 3
 *   combinatorial) is a near miss.
 *
 * Any other selector on the five pinned contracts, a non-zero value, an asset other than
 * USDC/USDC.e on a ramp, or any off-shape argument is `"claimed"` — blind `polymarket-function`,
 * never generic-opaque.
 */
import * as AbiFunction from "ox/AbiFunction";

import { ChainError } from "../index.ts";
import type {
  AssetAmount,
  AssetFlow,
  IntentSummary,
  PolymarketCall,
  Verifiability,
} from "../index.ts";
import { checksumEvmAddress } from "./address.ts";
import { lookupEvmToken } from "./tokens.ts";
import type { EvmTokenTable } from "./tokens.ts";
import { assertHex } from "./transaction.ts";

export const POLYMARKET_CHAIN = 137;

/** The pUSD collateral token (UUPS proxy). */
export const POLYMARKET_PUSD = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB";

/** Bridged USDC (USDC.e) and native USDC — the two assets the collateral token accepts. */
export const POLYMARKET_USDCE = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
export const POLYMARKET_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";

export const POLYMARKET_ONRAMP = "0x93070a847efEf7F70739046A929D47a521F5B8ee";
export const POLYMARKET_OFFRAMP = "0x2957922Eb93258b93368531d39fAcCA3B4dC5854";

/** The CTF collateral adapters: standard markets and neg-risk markets. */
export const POLYMARKET_CTF_ADAPTER = "0xAdA100Db00Ca00073811820692005400218FcE1f";
export const POLYMARKET_NEGRISK_ADAPTER = "0xadA2005600Dec949baf300f4C6120000bDB6eAab";

/** The V2 Router (UUPS proxy). */
export const POLYMARKET_ROUTER = "0x12121212006e4CD160D18e3f00711DA5c3372600";

const PINNED: ReadonlySet<string> = new Set(
  [
    POLYMARKET_ONRAMP,
    POLYMARKET_OFFRAMP,
    POLYMARKET_CTF_ADAPTER,
    POLYMARKET_NEGRISK_ADAPTER,
    POLYMARKET_ROUTER,
  ].map((address) => address.toLowerCase()),
);

/** `to` is one of the five pinned Polymarket collateral/position contracts on Polygon. */
export const isPolymarketContract = (chainId: number, to: string): boolean =>
  chainId === POLYMARKET_CHAIN && PINNED.has(to.toLowerCase());

const WRAP = AbiFunction.from("function wrap(address _asset, address _to, uint256 _amount)");
const UNWRAP = AbiFunction.from("function unwrap(address _asset, address _to, uint256 _amount)");
const REDEEM_POSITIONS = AbiFunction.from(
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
);
const MERGE_POSITIONS = AbiFunction.from(
  "function mergePositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)",
);
const ROUTER_REDEEM = AbiFunction.from(
  "function redeem(bytes31 conditionId, uint256 outcomeIndex, uint256 amount)",
);
const ROUTER_MERGE = AbiFunction.from("function merge(bytes31 conditionId, uint256 amount)");

const ZERO_BYTES32 = `0x${"0".repeat(64)}`;
const DECIMALS = 6; // pUSD, USDC.e, USDC and the outcome shares alike

/** Canonical-encoding decode like `tryCall` in decode.ts — undefined on any mismatch. */
const tryCall = (fn: AbiFunction.AbiFunction, data: string): ReadonlyArray<unknown> | undefined => {
  const selector = AbiFunction.getSelector(fn);
  if (!data.toLowerCase().startsWith(selector)) {
    return undefined;
  }
  try {
    assertHex(data, "data");
    const args: unknown = AbiFunction.decodeData(fn, data);
    if (!Array.isArray(args)) {
      return undefined;
    }
    const reencoded = AbiFunction.encodeData(fn, args);
    return reencoded.toLowerCase() === data.toLowerCase() ? args : undefined;
  } catch {
    return undefined;
  }
};

const argAddress = (args: ReadonlyArray<unknown>, index: number): string => {
  const value = args[index];
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new ChainError("invalid-request", "decoded argument is not an address");
  }
  return checksumEvmAddress(value);
};

const argUint = (args: ReadonlyArray<unknown>, index: number): bigint => {
  const value = args[index];
  if (typeof value !== "bigint") {
    throw new ChainError("invalid-request", "decoded argument is not a uint256");
  }
  return value;
};

const argBytes = (args: ReadonlyArray<unknown>, index: number): string => {
  const value = args[index];
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new ChainError("invalid-request", "decoded argument is not bytes");
  }
  return value.toLowerCase();
};

/* The exact binary partition the adapters are ever called with — [YES, NO]. */
const isBinaryPartition = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 2 && value[0] === 1n && value[1] === 2n;

/** What a recognised Polymarket call contributes to the intent. */
export type PolymarketCallDecode = {
  readonly summary: IntentSummary;
  readonly outflows: ReadonlyArray<AssetFlow>;
  readonly polymarket: PolymarketCall;
  readonly verifiability: Verifiability;
};

type DecodeResult = { readonly decoded: PolymarketCallDecode } | "claimed" | undefined;

export type PolymarketCallContext = {
  /** The signing account, EIP-55. */
  readonly signer: string;
  /** The account whose own code the call runs on — the batch's deposit wallet, else the signer. */
  readonly self: string;
};

const recipientOf = (
  to: string,
  { signer, self }: PolymarketCallContext,
): "self" | "signer" | "other" =>
  to.toLowerCase() === self.toLowerCase()
    ? "self"
    : to.toLowerCase() === signer.toLowerCase()
      ? "signer"
      : "other";

/**
 * The ramp asset guard and its display symbol: the asset must be one of the two pinned collaterals;
 * the symbol is the token table's — both are listed.
 */
const rampSymbol = (asset: string, chainId: number, table: EvmTokenTable): string | undefined => {
  const lower = asset.toLowerCase();
  if (lower !== POLYMARKET_USDCE.toLowerCase() && lower !== POLYMARKET_USDC.toLowerCase()) {
    return undefined;
  }
  return lookupEvmToken(table, chainId, asset)?.symbol;
};

const assetAmount = (asset: string, amount: bigint, symbol: string): AssetAmount => ({
  asset,
  amount: amount.toString(10),
  decimals: DECIMALS,
  symbol,
});

const pusdAmount = (amount: bigint): AssetAmount => ({
  asset: POLYMARKET_PUSD,
  amount: amount.toString(10),
  decimals: DECIMALS,
  symbol: "pUSD",
});

/* wrap/unwrap are the exact 1:1 inverse of each other: the ramp pulls `amount` of the input
   asset from the caller and the output — pUSD for wrap, the asset for unwrap — mints exactly
   `amount` to `_to`. */
const ramp = (
  args: ReadonlyArray<unknown>,
  kind: "wrap" | "unwrap",
  context: PolymarketCallContext,
  chainId: number,
  table: EvmTokenTable,
): PolymarketCallDecode | "claimed" => {
  const asset = argAddress(args, 0);
  const to = argAddress(args, 1);
  const amount = argUint(args, 2);
  const symbol = rampSymbol(asset, chainId, table);
  if (symbol === undefined || amount === 0n) {
    return "claimed";
  }
  return {
    summary: "swap",
    outflows: [
      {
        to: POLYMARKET_PUSD,
        amount: kind === "wrap" ? assetAmount(asset, amount, symbol) : pusdAmount(amount),
        verified: true,
      },
    ],
    polymarket: {
      kind,
      receive: kind === "wrap" ? pusdAmount(amount) : assetAmount(asset, amount, symbol),
      to,
      recipient: recipientOf(to, context),
    },
    verifiability: "full",
  };
};

/* The adapter arguments the contracts ignore are still pinned: pUSD collateral, zero parent
   collection and the binary partition — the shapes the engine and the SDK ever build. */
const adapterArgs = (
  args: ReadonlyArray<unknown>,
  merge: boolean,
): { readonly conditionId: string; readonly amount?: bigint } | "claimed" => {
  const collateral = argAddress(args, 0);
  const parent = argBytes(args, 1);
  const conditionId = argBytes(args, 2);
  if (
    collateral.toLowerCase() !== POLYMARKET_PUSD.toLowerCase() ||
    parent !== ZERO_BYTES32 ||
    !isBinaryPartition(args[3])
  ) {
    return "claimed";
  }
  if (!merge) {
    return { conditionId };
  }
  const amount = argUint(args, 4);
  return amount === 0n ? "claimed" : { conditionId, amount };
};

const adapter = (
  args: ReadonlyArray<unknown>,
  kind: "redeem" | "merge",
  negRisk: boolean,
): PolymarketCallDecode | "claimed" => {
  const parsed = adapterArgs(args, kind === "merge");
  if (parsed === "claimed") {
    return "claimed";
  }
  const base = { system: "ctf" as const, negRisk, conditionId: parsed.conditionId };
  return {
    summary: "swap",
    outflows: [],
    polymarket:
      kind === "redeem"
        ? { kind, ...base, outcomes: [0, 1] }
        : { kind, ...base, amount: (parsed.amount ?? 0n).toString(10) },
    verifiability: kind === "redeem" ? "partial" : "full",
  };
};

/* The first byte of the 31-byte condition id is the module id: 1 binary, 2 neg-risk — module 3
   (combinatorial) and anything else is a near miss. */
const routerModule = (conditionId: string): { readonly negRisk: boolean } | "claimed" => {
  const module = Number.parseInt(conditionId.slice(2, 4), 16);
  return module === 1 ? { negRisk: false } : module === 2 ? { negRisk: true } : "claimed";
};

const router = (
  args: ReadonlyArray<unknown>,
  kind: "redeem" | "merge",
): PolymarketCallDecode | "claimed" => {
  const conditionId = argBytes(args, 0);
  const module = routerModule(conditionId);
  if (module === "claimed") {
    return "claimed";
  }
  const base = { system: "v2" as const, negRisk: module.negRisk, conditionId };
  if (kind === "redeem") {
    const outcomeIndex = argUint(args, 1);
    const amount = argUint(args, 2);
    if (outcomeIndex > 1n || amount === 0n) {
      return "claimed";
    }
    return {
      summary: "swap",
      outflows: [],
      polymarket: {
        kind,
        ...base,
        outcomes: [outcomeIndex === 0n ? 0 : 1],
        shares: amount.toString(10),
      },
      verifiability: "partial",
    };
  }
  const amount = argUint(args, 1);
  if (amount === 0n) {
    return "claimed";
  }
  return {
    summary: "swap",
    outflows: [],
    polymarket: { kind, ...base, amount: amount.toString(10) },
    verifiability: "full",
  };
};

/** First matching selector wins; no match is `"claimed"` — the callee is always pinned here. */
const runCases = (
  call: { readonly data: string },
  cases: ReadonlyArray<{
    readonly fn: AbiFunction.AbiFunction;
    readonly run: (args: ReadonlyArray<unknown>) => PolymarketCallDecode | "claimed";
  }>,
): DecodeResult => {
  for (const c of cases) {
    const args = tryCall(c.fn, call.data);
    if (args === undefined) {
      continue;
    }
    const decoded = c.run(args);
    return decoded === "claimed" ? "claimed" : { decoded };
  }
  return "claimed";
};

/**
 * Decodes a call to one of the five pinned Polymarket collateral/position contracts: `{ decoded }`
 * for the calls the rules above describe, `"claimed"` for every other call into a pinned contract
 * (the family's near-miss reason applies), `undefined` when the callee is not Polymarket's or the
 * chain is not Polygon.
 */
export const decodePolymarketCalls = (
  chainId: number,
  call: { readonly to: string | undefined; readonly value: bigint; readonly data: string },
  context: PolymarketCallContext,
  table: EvmTokenTable,
): DecodeResult => {
  if (!isPolymarketContract(chainId, call.to ?? "")) {
    return undefined;
  }
  if (call.value > 0n) {
    return "claimed";
  }
  const to = (call.to ?? "").toLowerCase();
  if (to === POLYMARKET_ONRAMP.toLowerCase()) {
    return runCases(call, [
      { fn: WRAP, run: (args) => ramp(args, "wrap", context, chainId, table) },
    ]);
  }
  if (to === POLYMARKET_OFFRAMP.toLowerCase()) {
    return runCases(call, [
      { fn: UNWRAP, run: (args) => ramp(args, "unwrap", context, chainId, table) },
    ]);
  }
  if (
    to === POLYMARKET_CTF_ADAPTER.toLowerCase() ||
    to === POLYMARKET_NEGRISK_ADAPTER.toLowerCase()
  ) {
    const negRisk = to === POLYMARKET_NEGRISK_ADAPTER.toLowerCase();
    return runCases(call, [
      { fn: REDEEM_POSITIONS, run: (args) => adapter(args, "redeem", negRisk) },
      { fn: MERGE_POSITIONS, run: (args) => adapter(args, "merge", negRisk) },
    ]);
  }
  return runCases(call, [
    { fn: ROUTER_REDEEM, run: (args) => router(args, "redeem") },
    { fn: ROUTER_MERGE, run: (args) => router(args, "merge") },
  ]);
};

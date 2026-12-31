import { parseAbi } from "viem";

import { ChainError } from "@qntx/wallet-chains";
import type { ChainErrorCode, DisplayIntent, SignRequest } from "@qntx/wallet-chains";
import { EVM_NATIVE_ASSET, MAX_UINT256, networkChainId } from "@qntx/wallet-chains/evm";

import type { SimulationOutcome } from "../requests/simulation.ts";

export { ALLOWANCE_HOLDER, MAX_UINT256 } from "@qntx/wallet-chains/evm";

export type SwapErrorReason =
  | "unverified-spender"
  | "approval-read-failed"
  | "price-unavailable"
  | "invalid-quote";

/**
 * Typed swap/bridge quote error; extends `ChainError` so callers catching `ChainError` keep
 * working.
 */
export class SwapError extends ChainError {
  readonly reason: SwapErrorReason;

  constructor(code: ChainErrorCode, reason: SwapErrorReason, message: string) {
    super(code, message);
    this.name = "SwapError";
    this.reason = reason;
  }
}

export const assertEvmInput = (amount: bigint): void => {
  if (typeof amount !== "bigint" || amount <= 0n || amount > MAX_UINT256) {
    throw new SwapError("invalid-request", "invalid-quote", "the input must be a positive uint256");
  }
};

/** The AllowanceHolder runtime-code keccak, identical on every chain it deploys to. */
export const ALLOWANCE_HOLDER_CODE_HASH =
  "0x99f5e8edaceacfdd183eb5f1da8a7757b322495b80cf7928db289a1b1a09f799";

/** The 0x deployer: `ownerOf(2)` is the current taker Settler, `prev(2)` the previous one. */
export const ZEROX_REGISTRY = "0x00000000000004533Fe15556B1E086BB1A72cEae";

/** The deployer registry: taker Settler is feature id 2 (meta-tx is 3, intent 4, bridge 5). */
export const SETTLER_REGISTRY_ABI = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function prev(uint128) view returns (address)",
]);
export const SETTLER_FEATURE = 2n;

/** A quote older than this may not be signed. */
export const QUOTE_MAX_AGE_MS = 60_000;

/**
 * The terms a gateway swap quote commits to — `sell`/`buy` use the engine's own asset ids
 * (`native`, `erc20:<addr>`) rather than the 0x sentinel.
 */
export type SwapQuote = ZeroExSwapQuote | JupiterSwapQuote;

/** The ERC-20 steps before the quoted call, in execution order. */
export const EvmApprovalKind = {
  Native: "native",
  Sufficient: "sufficient",
  Exact: "exact",
  ResetThenExact: "reset-then-exact",
} as const;
/** Discriminant of a verified EVM approval decision. */
export type EvmApprovalKind = (typeof EvmApprovalKind)[keyof typeof EvmApprovalKind];

/** Separate: confirm one approval and re-quote. Combined: the account is already delegated. */
export const ApprovalExecution = { Separate: "separate", Combined: "combined" } as const;
/** How the required approvals reach review. */
export type ApprovalExecution = (typeof ApprovalExecution)[keyof typeof ApprovalExecution];

/** Display only. `required` is the full input, never the shortfall. Reset means approve zero first. */
export type EvmApproval = { readonly network: string } & (
  | { readonly kind: typeof EvmApprovalKind.Native }
  | ({ readonly token: string; readonly spender: string; readonly required: bigint } & (
      | { readonly kind: typeof EvmApprovalKind.Sufficient }
      | {
          readonly kind: typeof EvmApprovalKind.Exact | typeof EvmApprovalKind.ResetThenExact;
          readonly execution: ApprovalExecution;
        }
    ))
);

export type QuoteNetworkFee = {
  readonly network: string;
  readonly units: bigint;
};

export type ZeroExSwapQuote = {
  readonly provider: "0x";
  /** Verified against AllowanceHolder; recomputed before preparing the swap. */
  readonly approval: EvmApproval;
  /** Source-network fee estimate per leg (approval steps + swap), display-only. */
  readonly networkFees: ReadonlyArray<QuoteNetworkFee>;
  readonly network: string;
  readonly taker: string;
  readonly sell: string;
  readonly buy: string;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly allowanceTarget: string | undefined;
  readonly transaction: {
    readonly to: string;
    readonly data: string;
    readonly value: bigint;
    readonly gas: bigint | undefined;
  };
  readonly fees: {
    /**
     * The integrator fee decoded from the quote's own calldata: `token` is the engine asset id,
     * `bps`/`recipient` the terms the bytes fix. `amount` is 0x's display-only estimate — the bytes
     * fix a share of the Settler's balance, not an amount. `undefined` when the swap charges no
     * integrator fee.
     */
    readonly integrator:
      | {
          readonly token: string;
          readonly amount: bigint;
          readonly bps: number;
          readonly recipient: string;
        }
      | undefined;
    /** 0x's own fee — display-only; `token` is the engine asset id. */
    readonly zeroEx: { readonly token: string; readonly amount: bigint } | undefined;
  };
  readonly blockNumber: bigint;
  readonly fetchedAt: number;
};

/** One instruction of a Jupiter `/build` set — wire accounts, raw base64-decoded data. */
export type JupiterInstruction = {
  readonly programId: string;
  readonly accounts: ReadonlyArray<{
    readonly address: string;
    readonly signer: boolean;
    readonly writable: boolean;
  }>;
  readonly data: Uint8Array;
};

/**
 * A Jupiter build the engine verifies on-chain before signing — mints use the engine's asset ids
 * (`lamports` for native SOL), amounts are base-unit bigints.
 */
export type JupiterSwapQuote = {
  readonly provider: "jupiter";
  readonly network: string;
  /**
   * One normal-tier validator fee estimate in lamports on this network, including the payer's
   * signature and priority fee. Excludes rent, swap amounts and platform fees. Preparation rebuilds
   * and prices the transaction again; this estimate never authorizes spending.
   */
  readonly networkFees: readonly [QuoteNetworkFee];
  readonly taker: string;
  readonly sell: string;
  readonly buy: string;
  readonly sellAmount: bigint;
  readonly buyAmount: bigint;
  readonly minBuyAmount: bigint;
  readonly setup: ReadonlyArray<JupiterInstruction>;
  readonly swap: JupiterInstruction;
  readonly cleanup: JupiterInstruction | undefined;
  /** Address lookup table addresses — contents are read from chain, never the gateway. */
  readonly lookupTables: ReadonlyArray<string>;
  readonly fees: {
    /**
     * The host's Jupiter platform fee decoded from the swap instruction: `token` is the engine
     * asset id of the fee mint (`lamports` for wSOL), `amount` display-only at the quoted price,
     * `account` the token account it is paid into. `undefined` when the swap carries no fee.
     */
    readonly platform:
      | {
          readonly token: string;
          readonly amount: bigint;
          readonly bps: number;
          readonly account: string;
        }
      | undefined;
  };
  readonly fetchedAt: number;
};

/** A synthetic request for independent calldata decoding, without acquiring a nonce. */
export const quoteCallRequest = (
  network: string,
  account: Extract<SignRequest, { kind: "evm.transaction" }>["account"],
  tx: Pick<ZeroExSwapQuote["transaction"], "to" | "value" | "data">,
): SignRequest => ({
  kind: "evm.transaction",
  network,
  account,
  tx: {
    type: "eip1559",
    chainId: networkChainId(network),
    to: tx.to,
    value: `0x${tx.value.toString(16)}`,
    nonce: 0,
    gas: "0x0",
    data: tx.data,
    accessList: [],
    maxFeePerGas: "0x0",
    maxPriorityFeePerGas: "0x0",
  },
});

const sameAsset = (a: string, b: string): boolean => a === b || a.toLowerCase() === b.toLowerCase();

/**
 * Verifies a decoded `exec` intent against the quote it claims to settle: `summary` is `swap`, the
 * sell outflow matches `sell`/`sellAmount`, exactly one `minimumReceived` pays `account` the
 * `buy`/`minBuyAmount` within `(0, buyAmount]`. Returns the Settler to check against the registry.
 */
export const assertSwapIntent = (
  quote: Omit<ZeroExSwapQuote, "approval" | "networkFees">,
  intent: DisplayIntent,
  account: string,
): string => {
  if (intent.summary !== "swap") {
    throw new ChainError("invalid-request", "the quoted transaction is not a 0x swap");
  }
  const [outflow] = intent.outflows;
  if (outflow === undefined) {
    throw new ChainError("invalid-request", "the quoted swap has no sell leg");
  }
  if (!sameAsset(outflow.amount.asset, quote.sell)) {
    throw new ChainError("invalid-request", "the quoted sell token does not match the call");
  }
  if (BigInt(outflow.amount.amount) !== quote.sellAmount) {
    throw new ChainError("invalid-request", "the quoted sell amount does not match the call");
  }
  const minimums = intent.minimumReceived ?? [];
  const [minimum] = minimums;
  if (minimums.length !== 1 || minimum === undefined) {
    throw new ChainError("invalid-request", "the quoted swap does not state one minimum received");
  }
  if (minimum.to.toLowerCase() !== account.toLowerCase()) {
    throw new ChainError("invalid-request", "the quoted swap does not pay the account");
  }
  if (!sameAsset(minimum.amount.asset, quote.buy)) {
    throw new ChainError("invalid-request", "the quoted buy token does not match the call");
  }
  if (BigInt(minimum.amount.amount) !== quote.minBuyAmount) {
    throw new ChainError("invalid-request", "the quoted minimum does not match the call");
  }
  if (quote.minBuyAmount <= 0n || quote.minBuyAmount > quote.buyAmount) {
    throw new ChainError("invalid-request", "the quoted minimum is not within the quote's range");
  }
  return outflow.to;
};

/** Shared balance-floor and unrelated-asset-loss check for EVM swap and bridge simulations. */
export const assertOutflowSimulation = (
  simulation: SimulationOutcome | undefined,
  label: "swap" | "bridge",
  inputAsset: string,
  inputAmount: bigint,
  gasCost: bigint,
  outputAsset?: string,
  minOutput?: bigint,
): void => {
  if (simulation?.status !== "success") {
    throw new ChainError(
      "invalid-request",
      `the ${label} simulation ${simulation?.status === "reverted" ? "reverted" : "is unavailable"}`,
    );
  }
  const total = (asset: string): bigint =>
    simulation.changes
      .filter((c) => sameAsset(c.asset, asset))
      .reduce((sum, c) => sum + BigInt(c.amount), 0n);
  const inputIsNative = inputAsset === EVM_NATIVE_ASSET;
  const nativeFloor = inputIsNative ? -inputAmount - gasCost : -gasCost;
  if (
    total(EVM_NATIVE_ASSET) < nativeFloor ||
    (!inputIsNative && total(inputAsset) < -inputAmount)
  ) {
    throw new ChainError(
      "invalid-request",
      `the simulation loses more than the ${label === "swap" ? "sell" : "input"} amount`,
    );
  }
  if (outputAsset !== undefined && minOutput !== undefined && total(outputAsset) < minOutput) {
    throw new ChainError("invalid-request", "the simulation gains less than the minimum received");
  }
  for (const change of simulation.changes) {
    if (
      !sameAsset(change.asset, inputAsset) &&
      (outputAsset === undefined || !sameAsset(change.asset, outputAsset)) &&
      change.asset !== EVM_NATIVE_ASSET &&
      BigInt(change.amount) < 0n
    ) {
      throw new ChainError("invalid-request", "the simulation loses an unrelated asset");
    }
  }
};

/**
 * Asserts the swap simulation keeps the quote's terms: the sell asset loses at most `sellAmount`
 * (plus the fee for a native sell, which pays gas in the same asset — the simulation's native diff
 * already includes it), the buy asset gains at least `minBuyAmount`, and no other asset decreases.
 */
export const assertSwapSimulation = (
  quote: SwapQuote,
  simulation: SimulationOutcome | undefined,
  gasCost: bigint,
): void => {
  assertOutflowSimulation(
    simulation,
    "swap",
    quote.sell,
    quote.sellAmount,
    gasCost,
    quote.buy,
    quote.minBuyAmount,
  );
};

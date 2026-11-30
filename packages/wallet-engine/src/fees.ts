/**
 * Custom fee types and their validation. A custom fee is signed exactly as given — the validators
 * are the only boundary between the user's input and the signed bytes, so they run before any
 * network read and refuse with `invalid-request`.
 */
import { ChainError } from "@qntx/wallet-chains";

export type FeeTier = "slow" | "normal" | "fast";

export type EvmCustomFee =
  | { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint }
  | { readonly gasPrice: bigint };

export type BitcoinCustomFee = { readonly satPerVbyte: number };

export type EvmFee = FeeTier | EvmCustomFee;
export type BitcoinFee = FeeTier | BitcoinCustomFee;

export const UINT256_MAX = 2n ** 256n - 1n;

/**
 * Bitcoin Core `DEFAULT_MAX_RAW_TX_FEE_RATE` (0.10 BTC/kvB): `sendrawtransaction` — what Esplora's
 * `POST /tx` calls — refuses a transaction paying more.
 */
export const BITCOIN_MAX_SAT_PER_VBYTE = 10_000;

export const isEvm1559CustomFee = (
  fee: EvmCustomFee | BitcoinCustomFee,
): fee is { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint } =>
  "maxFeePerGas" in fee || "maxPriorityFeePerGas" in fee;

/**
 * Validates a custom EVM fee against the shape the network prices with (`eip1559` or `legacy`) and
 * the value bounds: `1 ≤ maxFeePerGas ≤ 2²⁵⁶−1`, `0 ≤ maxPriorityFeePerGas ≤ maxFeePerGas` (nodes
 * refuse a priority above the max), `1 ≤ gasPrice ≤ 2²⁵⁶−1`. Returns the fee narrowed to
 * {@link EvmCustomFee}.
 */
export const validateEvmCustomFee = (
  fee: EvmCustomFee | BitcoinCustomFee,
  pricing: "eip1559" | "legacy",
): EvmCustomFee => {
  if (pricing === "eip1559") {
    if (!isEvm1559CustomFee(fee)) {
      throw new ChainError(
        "invalid-request",
        "this network prices fees as maxFeePerGas and maxPriorityFeePerGas, not gasPrice",
      );
    }
    const { maxFeePerGas, maxPriorityFeePerGas } = fee;
    if (
      typeof maxFeePerGas !== "bigint" ||
      typeof maxPriorityFeePerGas !== "bigint" ||
      maxFeePerGas < 1n ||
      maxFeePerGas > UINT256_MAX
    ) {
      throw new ChainError("invalid-request", "maxFeePerGas must be 1..2^256-1 wei");
    }
    if (maxPriorityFeePerGas < 0n || maxPriorityFeePerGas > maxFeePerGas) {
      throw new ChainError(
        "invalid-request",
        "maxPriorityFeePerGas must be between 0 and maxFeePerGas",
      );
    }
    return { maxFeePerGas, maxPriorityFeePerGas };
  }
  if (isEvm1559CustomFee(fee) || !("gasPrice" in fee)) {
    throw new ChainError(
      "invalid-request",
      "this network prices fees as gasPrice, not maxFeePerGas and maxPriorityFeePerGas",
    );
  }
  const gasPrice: unknown = fee.gasPrice;
  if (typeof gasPrice !== "bigint" || gasPrice < 1n || gasPrice > UINT256_MAX) {
    throw new ChainError("invalid-request", "gasPrice must be 1..2^256-1 wei");
  }
  return { gasPrice };
};

/** The per-gas fee ceiling a custom EVM fee caps the transaction at. */
export const evmCustomFeeCap = (fee: EvmCustomFee): bigint =>
  "gasPrice" in fee ? fee.gasPrice : fee.maxFeePerGas;

/**
 * Validates a custom Bitcoin fee rate: a safe integer 1..10000 sat/vB. Fractions are refused — the
 * send path's coin selection prices with a bigint `feePerByte` and has never supported fractional
 * rates.
 */
export const validateBitcoinCustomFee = (
  fee: EvmCustomFee | BitcoinCustomFee,
): BitcoinCustomFee => {
  const satPerVbyte: unknown = "satPerVbyte" in fee ? fee.satPerVbyte : undefined;
  if (
    typeof satPerVbyte !== "number" ||
    !Number.isSafeInteger(satPerVbyte) ||
    satPerVbyte < 1 ||
    satPerVbyte > BITCOIN_MAX_SAT_PER_VBYTE
  ) {
    throw new ChainError(
      "invalid-request",
      `satPerVbyte must be an integer 1..${BITCOIN_MAX_SAT_PER_VBYTE}`,
    );
  }
  return { satPerVbyte };
};

/** True when `fee` is a custom fee object rather than a tier name. */
export const isCustomFeeInput = (fee: unknown): fee is EvmCustomFee | BitcoinCustomFee =>
  typeof fee === "object" && fee !== null;

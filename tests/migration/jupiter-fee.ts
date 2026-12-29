import type { DisplayIntent } from "@qntx/wallet-chains";
import type { EngineOptions, JupiterSwapQuote } from "@qntx/wallet-engine";

/** The `"platform-fee"` warning kind is gone: read the charged fee off the intent. */
export function platformFeeRows(
  intent: DisplayIntent,
): ReadonlyArray<{ bps: number; account: string }> {
  return intent.platformFees ?? [];
}

/**
 * Opting the host's engine into the Jupiter platform fee: the fee is paid into `owner`'s associated
 * token account of the sell or buy mint (whichever exists on chain), at `bps` of the sell amount or
 * of the route output. When neither exists the swap is quoted without a platform fee.
 */
export const jupiterFee: EngineOptions["jupiterFee"] = {
  bps: 50,
  owner: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
};

/**
 * `fees.platform` can be undefined. Discard stored quotes across upgrades and fetch again:
 * `networkFees` is required even when there is no platform fee.
 */
export function feeOf(quote: JupiterSwapQuote): { amount: bigint; token: string } | undefined {
  const { platform } = quote.fees;
  return platform === undefined ? undefined : { amount: platform.amount, token: platform.token };
}

/** Estimated validator fee only, not rent or the platform fee. Preparation reprices. */
export function networkFeeLamports(quote: JupiterSwapQuote): bigint {
  return quote.networkFees[0].units;
}

import type { DisplayIntent } from "@qntx/wallet-chains";
import type { EngineOptions, ZeroExSwapQuote } from "@qntx/wallet-engine";

/** `DisplayIntent.settlerFees` lists every fee payout a 0x swap's calldata encodes. */
export function settlerFeeRows(
  intent: DisplayIntent,
): ReadonlyArray<{ asset: string; ppm: number; recipient: string }> {
  return intent.settlerFees ?? [];
}

/**
 * Opting the host's engine into the 0x integrator fee: every 0x quote charges `bps` (1–1000) of the
 * sell or buy token to `recipient`; the engine binds the fee into the transaction end to end and
 * refuses a quote or a prepared transaction whose calldata deviates.
 */
export const zeroxFee: EngineOptions["zeroxFee"] = {
  bps: 25,
  recipient: "0xc2D921DA88D3D5E718CF97aA9aFB5B35D821918C",
};

/**
 * `ZeroExSwapQuote.fees.integrator` reports the charged fee — the engine asset id of the fee token,
 * the display-only quoted amount (the calldata fixes a share, not an amount), the bps and the
 * recipient.
 */
export function integratorFeeOf(
  quote: ZeroExSwapQuote,
): { amount: bigint; token: string } | undefined {
  const { integrator } = quote.fees;
  return integrator === undefined
    ? undefined
    : { amount: integrator.amount, token: integrator.token };
}

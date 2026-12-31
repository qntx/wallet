import { ChainError } from "@qntx/wallet-chains";
import type { SettlerFee } from "@qntx/wallet-chains";
import { EVM_NATIVE_ASSET } from "@qntx/wallet-chains/evm";

import type { ZeroExSwapQuote } from "./index.ts";

/**
 * 0x's own fee recipient: every 0x fee payout in 387 sampled swaps across eight chains went to it
 * (173 payouts, 2026-12-01). Payouts to it are 0x's fee — display-only; every other decoded payout
 * is an integrator fee. If 0x moves the fee to another address a host swap carrying one is refused
 * (fail closed) until the constant is updated.
 */
export const ZEROX_FEE_COLLECTOR = "0xaD01C20d5886137e056775af56915de824c8fCe5";

/** The host's configured 0x integrator fee — see `EngineOptions.zeroxFee`. */
export type ZeroExFeeConfig = { readonly bps: number; readonly recipient: string };

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const sameAsset = (a: string, b: string): boolean =>
  a === b || (a !== EVM_NATIVE_ASSET && b !== EVM_NATIVE_ASSET && sameAddress(a, b));

/**
 * Binds a quote's integrator fee to the decoded Settler payouts and the host configuration: at most
 * one integrator fee (payouts to the pinned 0x collector are 0x's own fee, display-only); no quoted
 * fee means no decoded one and vice versa; the decoded recipient, ppm (exactly `bps × 100` — 0x
 * encodes an integer bps as a multiple of 100 ppm, so there is no rounding tolerance) and token
 * match the quote record; a quoted fee requires the host configuration and equals it; the fee token
 * is the sell or the buy token. Every violation throws — the quote and the decoded rows are
 * untrusted input.
 */
export const assertZeroExFee = (
  quote: Omit<ZeroExSwapQuote, "approval" | "networkFees">,
  decoded: ReadonlyArray<SettlerFee>,
  config: ZeroExFeeConfig | undefined,
): void => {
  const integrators = decoded.filter((f) => !sameAddress(f.recipient, ZEROX_FEE_COLLECTOR));
  if (integrators.length > 1) {
    throw new ChainError("invalid-request", "the swap charges more than one integrator fee");
  }
  const [fee] = integrators;
  const { integrator } = quote.fees;
  if (integrator === undefined) {
    if (fee !== undefined) {
      throw new ChainError("invalid-request", "the swap charges an integrator fee none was quoted");
    }
    if (config !== undefined) {
      throw new ChainError("invalid-request", "the quote drops the configured integrator fee");
    }
    return;
  }
  if (fee === undefined) {
    throw new ChainError("invalid-request", "the swap drops the quoted integrator fee");
  }
  if (
    !sameAddress(fee.recipient, integrator.recipient) ||
    fee.ppm !== integrator.bps * 100 ||
    !sameAsset(fee.asset, integrator.token)
  ) {
    throw new ChainError("invalid-request", "the swap's integrator fee does not match the quote");
  }
  if (config === undefined) {
    throw new ChainError("invalid-request", "an integrator fee is quoted but none is configured");
  }
  if (integrator.bps !== config.bps || !sameAddress(integrator.recipient, config.recipient)) {
    throw new ChainError("invalid-request", "the quoted integrator fee is not the configured one");
  }
  if (!sameAsset(integrator.token, quote.sell) && !sameAsset(integrator.token, quote.buy)) {
    throw new ChainError("invalid-request", "the integrator fee token is neither swapped token");
  }
};

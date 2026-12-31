/** Lazily loaded reviewed-price and builder-fee checks (exact bigint decimal comparisons). */
import { parseDecimal } from "../spi.ts";
import { HyperliquidError } from "./errors.ts";
import type { OrderSide } from "./numbers.ts";
import { isHex40, isPositiveDecimal } from "./wire.ts";

const compare = (a: string, b: string): number => {
  const left = parseDecimal(a);
  const right = parseDecimal(b);
  const scale = Math.max(left.scale, right.scale);
  const l = left.units * 10n ** BigInt(scale - left.scale);
  const r = right.units * 10n ** BigInt(scale - right.scale);
  return l < r ? -1 : l > r ? 1 : 0;
};

export function assertReviewedMarketPrice(
  computed: string,
  reviewed: string,
  side: OrderSide,
): void {
  if (!isPositiveDecimal(reviewed)) {
    throw new HyperliquidError("invalid-input", "invalid reviewed price");
  }
  const cmp = compare(computed, reviewed);
  if ((side === "buy" && cmp > 0) || (side === "sell" && cmp < 0)) {
    throw new HyperliquidError("invalid-input", "market price worse than reviewed");
  }
}

export function assertBuilderFee(builder: {
  readonly address: string;
  readonly feeRateTenthsBps: number;
}): void {
  if (
    !isHex40(builder.address) ||
    !Number.isInteger(builder.feeRateTenthsBps) ||
    builder.feeRateTenthsBps < 1 ||
    builder.feeRateTenthsBps > 100
  ) {
    throw new HyperliquidError("invalid-input", "invalid builder fee");
  }
}

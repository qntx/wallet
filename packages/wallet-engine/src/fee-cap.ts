/** Evaluates a host fee-cap callback; `undefined` means it returned no usable cap. */
export function feeCap(fn: (amountSats: number) => number, amountSats: number): number | undefined {
  const maxFee = fn(amountSats);
  return Number.isSafeInteger(maxFee) && maxFee >= 0 ? maxFee : undefined;
}

/** A directly supplied fee cap must be a non-negative safe integer. */
export function validFeeCap(maxFee: unknown): maxFee is number {
  return typeof maxFee === "number" && Number.isSafeInteger(maxFee) && maxFee >= 0;
}

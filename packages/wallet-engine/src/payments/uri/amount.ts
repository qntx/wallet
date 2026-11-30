/**
 * Exact-decimal helpers for payment URIs: no float anywhere. An amount either parses to an exact
 * integer of base units or the input is malformed.
 */

/**
 * EIP-681's number grammar: `+` sign allowed, `-` is not; int and/or frac digits with at least one
 * digit overall; optional decimal exponent of at most 3 digits. The value is digits × 10^(exp −
 * fracLen) and must be a non-negative integer ≤ 2^256−1 — when the exponent is smaller than the
 * fraction length the dropped trailing digits must be zeros. `undefined` = malformed.
 */
export function eip681Number(text: string): bigint | undefined {
  const match = /^\+?(\d*)(?:\.(\d+))?(?:[eE](\d{1,3}))?$/.exec(text);
  if (match === null) {
    return undefined;
  }
  const int = match[1] ?? "";
  const frac = match[2] ?? "";
  if (int.length + frac.length === 0) {
    return undefined;
  }
  const exp = match[3] === undefined ? 0 : Number(match[3]);
  const digits = int + frac;
  const scale = exp - frac.length;
  let value: bigint;
  if (scale >= 0) {
    value = BigInt(digits) * 10n ** BigInt(scale);
  } else {
    const cut = digits.length + scale;
    if (/[^0]/.test(digits.slice(Math.max(0, cut)))) {
      return undefined;
    }
    value = cut <= 0 ? 0n : BigInt(digits.slice(0, cut));
  }
  const max = 2n ** 256n - 1n;
  return value <= max ? value : undefined;
}

/**
 * A plain decimal (`^\d+(\.\d+)?$`, no sign or exponent) scaled by `decimals` into base units.
 * `undefined` = not a plain decimal or more fraction digits than the asset has.
 */
export function decimalToBase(text: string, decimals: number): bigint | undefined {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (match === null) {
    return undefined;
  }
  const frac = match[2] ?? "";
  if (frac.length > decimals) {
    return undefined;
  }
  const whole = match[1] ?? "0";
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** A base-unit integer → exact decimal string at `decimals` places, trailing zeros trimmed. */
export function baseToDecimal(value: bigint, decimals: number): string {
  const digits = value.toString();
  if (decimals === 0) {
    return digits;
  }
  const padded = digits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals);
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return `${whole}${frac.length > 0 ? `.${frac}` : ""}`;
}

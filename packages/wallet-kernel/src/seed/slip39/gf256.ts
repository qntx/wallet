/**
 * GF(2^8) arithmetic modulo x^8 + x^4 + x^3 + x + 1 (0x11b). Constant-time: multiply is
 * shift-and-masked-reduce with no log/exp tables indexed by secret bytes.
 */
export function mul(a: number, b: number): number {
  let result = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i++) {
    // oxlint-disable-next-line eslint/no-bitwise -- field arithmetic
    result ^= x & -(y & 1);
    // oxlint-disable-next-line eslint/no-bitwise -- reduce modulo 0x11b without a branch
    x = (x << 1) ^ (0x1b & -((x >> 7) & 1));
    // oxlint-disable-next-line eslint/no-bitwise
    y >>= 1;
  }
  // oxlint-disable-next-line eslint/no-bitwise
  return result & 0xff;
}

/** Multiplicative inverse as a^254, by the same constant-time multiply. */
export function inverse(a: number): number {
  let result = 1;
  let base = a;
  for (let i = 0; i < 8; i++) {
    // oxlint-disable-next-line eslint/no-bitwise -- 254 = 0b11111110
    if ((254 >> i) & 1) {
      result = mul(result, base);
    }
    base = mul(base, base);
  }
  return result;
}

/**
 * Evaluates the interpolating polynomial of `shares` at x-coordinate `at` (Lagrange over GF(256)).
 * Share x-coordinates must be unique and every share the same length — both hold for a validated
 * share set. `at` equal to a share's x returns that share's value through the same arithmetic.
 */
export function interpolate(
  shares: ReadonlyArray<{ x: number; y: Uint8Array }>,
  at: number,
): Uint8Array {
  const result = new Uint8Array(shares[0]?.y.length ?? 0);
  for (const [i, share] of shares.entries()) {
    let num = 1;
    let den = 1;
    for (const [j, other] of shares.entries()) {
      if (i === j) {
        continue;
      }
      // oxlint-disable-next-line eslint/no-bitwise -- subtraction in GF(256) is xor
      num = mul(num, at ^ other.x);
      // oxlint-disable-next-line eslint/no-bitwise
      den = mul(den, share.x ^ other.x);
    }
    const basis = mul(num, inverse(den));
    for (let byte = 0; byte < result.length; byte++) {
      // oxlint-disable-next-line eslint/no-bitwise
      result[byte] = (result[byte] ?? 0) ^ mul(share.y[byte] ?? 0, basis);
    }
  }
  return result;
}

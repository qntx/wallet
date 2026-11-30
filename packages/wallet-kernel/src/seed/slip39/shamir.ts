import { equalBytes } from "@noble/ciphers/utils.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

import type { Random } from "../../platform.ts";
import { interpolate } from "./gf256.ts";

export const DIGEST_INDEX = 254;
export const SECRET_INDEX = 255;
const DIGEST_LENGTH_BYTES = 4;

export type RawShare = { x: number; y: Uint8Array };

function createDigest(randomPart: Uint8Array, secret: Uint8Array): Uint8Array {
  return hmac(sha256, randomPart, secret).slice(0, DIGEST_LENGTH_BYTES);
}

function wipeRaw(shares: RawShare[]): void {
  for (const share of shares) {
    share.y.fill(0);
  }
}

/**
 * SLIP-39 SplitSecret. Draw order mirrors the reference implementation exactly: threshold−2 random
 * shares of n bytes each, then the (n−4)-byte digest random part. threshold 1 → plain copies, no
 * draws. Every buffer returned is owned by the caller; intermediates are wiped.
 */
export function splitSecret(
  threshold: number,
  count: number,
  secret: Uint8Array,
  random: Random,
): RawShare[] {
  if (threshold === 1) {
    return Array.from({ length: count }, (_, i) => ({ x: i, y: new Uint8Array(secret) }));
  }
  const randomShares: RawShare[] = [];
  for (let i = 0; i < threshold - 2; i++) {
    randomShares.push({ x: i, y: random(secret.length) });
  }
  const randomPart = random(secret.length - DIGEST_LENGTH_BYTES);
  const digest = createDigest(randomPart, secret);
  const digestShare = new Uint8Array(secret.length);
  digestShare.set(digest, 0);
  digestShare.set(randomPart, DIGEST_LENGTH_BYTES);
  const baseShares: RawShare[] = [
    ...randomShares,
    { x: DIGEST_INDEX, y: digestShare },
    { x: SECRET_INDEX, y: new Uint8Array(secret) },
  ];
  const out: RawShare[] = [...randomShares];
  try {
    for (let i = threshold - 2; i < count; i++) {
      out.push({ x: i, y: interpolate(baseShares, i) });
    }
    return out;
  } finally {
    wipeRaw(baseShares.slice(randomShares.length));
    randomPart.fill(0);
    digest.fill(0);
  }
}

/**
 * SLIP-39 RecoverSecret with the 4-byte HMAC-SHA256 digest check. Returns the recovered secret, or
 * undefined when the digest fails. threshold 1 → a copy of the single share value.
 */
export function recoverSecret(threshold: number, shares: RawShare[]): Uint8Array | undefined {
  const [first] = shares;
  if (first === undefined) {
    return undefined;
  }
  if (threshold === 1) {
    return new Uint8Array(first.y);
  }
  const secret = interpolate(shares, SECRET_INDEX);
  const digestShare = interpolate(shares, DIGEST_INDEX);
  try {
    const digest = digestShare.slice(0, DIGEST_LENGTH_BYTES);
    const randomPart = digestShare.slice(DIGEST_LENGTH_BYTES);
    const expected = createDigest(randomPart, secret);
    const ok = equalBytes(digest, expected);
    digest.fill(0);
    randomPart.fill(0);
    expected.fill(0);
    if (!ok) {
      secret.fill(0);
      return undefined;
    }
    return new Uint8Array(secret);
  } finally {
    secret.fill(0);
    digestShare.fill(0);
  }
}

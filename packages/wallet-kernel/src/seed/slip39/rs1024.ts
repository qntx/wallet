import { utf8ToBytes } from "@noble/hashes/utils.js";

/** RS1024 checksum over 10-bit values, per SLIP-39. */
const GEN = [
  0xe0e040, 0x1c1c080, 0x3838100, 0x7070200, 0xe0e0009, 0x1c0c2412, 0x38086c24, 0x3090fc48,
  0x21b1f890, 0x3f3f120,
];

export const CHECKSUM_LENGTH_WORDS = 3;

const CUSTOMIZATION_ORIG = utf8ToBytes("shamir");
const CUSTOMIZATION_EXTENDABLE = utf8ToBytes("shamir_extendable");

export function customizationString(extendable: boolean): Uint8Array {
  return extendable ? CUSTOMIZATION_EXTENDABLE : CUSTOMIZATION_ORIG;
}

/** Masked generator XOR: no data-dependent branch. */
function polymod(values: Iterable<number>): number {
  let chk = 1;
  for (const v of values) {
    // oxlint-disable-next-line eslint/no-bitwise
    const b = chk >> 20;
    // oxlint-disable-next-line eslint/no-bitwise
    chk = ((chk & 0xfffff) << 10) ^ v;
    for (let i = 0; i < 10; i++) {
      // oxlint-disable-next-line eslint/no-bitwise
      chk ^= (GEN[i] ?? 0) & -((b >> i) & 1);
    }
  }
  return chk;
}

export function createChecksum(data: ReadonlyArray<number>, extendable: boolean): number[] {
  const cs = customizationString(extendable);
  const values = [...cs, ...data, 0, 0, 0];
  // oxlint-disable-next-line eslint/no-bitwise
  const mod = polymod(values) ^ 1;
  return [2, 1, 0].map(
    // oxlint-disable-next-line eslint/no-bitwise
    (i) => (mod >> (10 * i)) & 1023,
  );
}

export function verifyChecksum(data: ReadonlyArray<number>, extendable: boolean): boolean {
  const cs = customizationString(extendable);
  return polymod([...cs, ...data]) === 1;
}

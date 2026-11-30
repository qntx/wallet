import { KernelError } from "../../errors.ts";
import { normalizeMnemonic } from "../mnemonic.ts";
import { createChecksum, verifyChecksum } from "./rs1024.ts";
import { WORD_BYTES, WORD_INDEX } from "./wordlist.ts";

/**
 * Share ↔ mnemonic. 20 words ↔ 16-byte value, 33 words ↔ 32-byte value — the only two lengths
 * SLIP-39 makes mandatory. decode never throws on user input: every failure is a typed rejection.
 */
export type ShareFields = {
  identifier: number;
  extendable: boolean;
  iterationExponent: number;
  groupIndex: number;
  groupThreshold: number;
  groupCount: number;
  memberIndex: number;
  memberThreshold: number;
  value: Uint8Array;
};

export type ShareRejection =
  | { status: "rejected"; reason: "length" }
  | { status: "rejected"; reason: "unknown-word"; position: number }
  | { status: "rejected"; reason: "checksum" }
  | { status: "rejected"; reason: "invalid-share" };

export type DecodeResult = ({ status: "ok" } & ShareFields) | ShareRejection;

const LENGTHS_BY_WORDS = new Map([
  [20, 16],
  [33, 32],
]);

// oxlint-disable eslint/no-bitwise -- SLIP-39 packs 10-bit word indices MSB first

/** MSB-first bits of the 10-bit indices, laid out as one bitstream. */
function bitsAt(indices: ArrayLike<number>, bit: number): number {
  const word = Math.floor(bit / 10);
  const within = bit % 10;
  return ((indices[word] ?? 0) >> (9 - within)) & 1;
}

function indicesToInt(indices: ArrayLike<number>, count: number): number {
  let value = 0;
  for (let i = 0; i < count; i++) {
    value = value * 1024 + (indices[i] ?? 0);
  }
  return value;
}

/** Decodes a share mnemonic string. Never throws — every malformed input is a typed rejection. */
export function decode(text: string): DecodeResult {
  const words = normalizeMnemonic(text).split(" ");
  const length = LENGTHS_BY_WORDS.get(words.length);
  if (length === undefined) {
    return { status: "rejected", reason: "length" };
  }
  const indices: number[] = [];
  for (const [position, word] of words.entries()) {
    const index = WORD_INDEX.get(word);
    if (index === undefined) {
      return { status: "rejected", reason: "unknown-word", position };
    }
    indices.push(index);
  }
  try {
    return decodeIndices(indices, length);
  } finally {
    indices.fill(0);
  }
}

/** Indices → fields or a typed rejection. Layout: id+exp 2 ‖ share params 2 ‖ value ‖ checksum 3. */
function decodeIndices(indices: number[], length: number): DecodeResult {
  // Layout: id+exp 2 words ‖ share params 2 words ‖ value words ‖ checksum 3 words.
  const idExp = indicesToInt(indices, 2);
  const identifier = (idExp >> 5) & 0x7fff;
  const extendable = ((idExp >> 4) & 1) === 1;
  const iterationExponent = idExp & 0xf;
  if (!verifyChecksum(indices, extendable)) {
    return { status: "rejected", reason: "checksum" };
  }
  const params = indicesToInt(indices.slice(2, 4), 2);
  const groupIndex = (params >> 16) & 0xf;
  const groupThreshold = ((params >> 12) & 0xf) + 1;
  const groupCount = ((params >> 8) & 0xf) + 1;
  const memberIndex = (params >> 4) & 0xf;
  const memberThreshold = (params & 0xf) + 1;
  if (groupThreshold > groupCount) {
    return { status: "rejected", reason: "invalid-share" };
  }
  const valueIndices = indices.slice(4, -3);
  try {
    const padding = valueIndices.length * 10 - length * 8;
    for (let bit = 0; bit < padding; bit++) {
      if (bitsAt(valueIndices, bit) !== 0) {
        return { status: "rejected", reason: "invalid-share" };
      }
    }
    const value = new Uint8Array(length);
    for (let bit = 0; bit < length * 8; bit++) {
      if (bitsAt(valueIndices, padding + bit) === 1) {
        value[bit >> 3] = (value[bit >> 3] ?? 0) | (1 << (7 - (bit & 7)));
      }
    }
    return {
      status: "ok",
      identifier,
      extendable,
      iterationExponent,
      groupIndex,
      groupThreshold,
      groupCount,
      memberIndex,
      memberThreshold,
      value,
    };
  } finally {
    valueIndices.fill(0);
  }
}

/**
 * Share fields → normalized mnemonic as UTF-8 bytes, built from the word indices directly so no JS
 * string ever holds the share. The caller wipes the result.
 */
export function encode(fields: ShareFields): Uint8Array {
  const { length } = fields.value;
  const wordCount = length === 16 ? 20 : length === 32 ? 33 : undefined;
  if (wordCount === undefined) {
    throw new KernelError("invalid-input", "slip39 share value must be 16 or 32 bytes");
  }
  const idExp =
    (fields.identifier << 5) | ((fields.extendable ? 1 : 0) << 4) | fields.iterationExponent;
  const params =
    (fields.groupIndex << 16) |
    ((fields.groupThreshold - 1) << 12) |
    ((fields.groupCount - 1) << 8) |
    (fields.memberIndex << 4) |
    (fields.memberThreshold - 1);
  const valueWordCount = wordCount - 7;
  const padding = valueWordCount * 10 - length * 8;
  const indices: number[] = [
    Math.floor(idExp / 1024),
    idExp % 1024,
    Math.floor(params / 1024),
    params % 1024,
  ];
  for (let word = 0; word < valueWordCount; word++) {
    let index = 0;
    for (let bit = word * 10; bit < word * 10 + 10; bit++) {
      let bitValue = 0;
      if (bit >= padding) {
        const source = bit - padding;
        bitValue = ((fields.value[source >> 3] ?? 0) >> (7 - (source & 7))) & 1;
      }
      index = (index << 1) | bitValue;
    }
    indices.push(index);
  }
  const checksum = createChecksum(indices, fields.extendable);
  const all = [...indices, ...checksum];
  indices.fill(0);
  const words = all.map((index) => WORD_BYTES[index] ?? new Uint8Array());
  const out = new Uint8Array(words.reduce((total, w) => total + w.length, words.length - 1));
  let offset = 0;
  for (const [i, word] of words.entries()) {
    if (i > 0) {
      out[offset++] = 0x20;
    }
    out.set(word, offset);
    offset += word.length;
  }
  return out;
}

// oxlint-enable eslint/no-bitwise

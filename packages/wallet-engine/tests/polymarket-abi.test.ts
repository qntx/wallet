/** The hand-rolled result decoders of abi.ts — strict width/offset/length checks. */
import { describe, expect, it } from "vite-plus/test";

import { decodeBool, decodeUint, decodeUintArray, decodeWord } from "../src/apps/polymarket/abi.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";

const uintWord = (value: bigint): string => value.toString(16).padStart(64, "0");
const WORD_5: `0x${string}` = `0x${uintWord(5n)}`;
/** Offset 0x20, length, elements — the canonical uint256[] encoding. */
const arrayHex = (values: ReadonlyArray<bigint>): `0x${string}` =>
  `0x${uintWord(32n)}${uintWord(BigInt(values.length))}${values.map(uintWord).join("")}`;

const malformed = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PolymarketError);
    return (error as PolymarketError).category;
  }
  throw new Error("expected a malformed refusal");
};

describe("polymarket abi decoders", () => {
  it("decodeWord answers exactly one word and refuses any other width", () => {
    expect(decodeWord(WORD_5, "a read")).toBe(WORD_5);
    expect(malformed(() => decodeWord("0x", "a read"))).toBe("malformed");
    expect(malformed(() => decodeWord(`0x${uintWord(5n)}00`, "a read"))).toBe("malformed");
    expect(malformed(() => decodeWord("0x1234", "a read"))).toBe("malformed");
  });

  it("decodeUint reads the word as a bigint", () => {
    expect(decodeUint(WORD_5, "a read")).toBe(5n);
    expect(decodeUint(`0x${uintWord(2n ** 255n)}`, "a read")).toBe(2n ** 255n);
  });

  it("decodeBool accepts only 0 and 1", () => {
    expect(decodeBool(`0x${uintWord(0n)}`, "a read")).toBe(false);
    expect(decodeBool(`0x${uintWord(1n)}`, "a read")).toBe(true);
    expect(malformed(() => decodeBool(`0x${uintWord(2n)}`, "a read"))).toBe("malformed");
    expect(malformed(() => decodeBool(`0x${uintWord(2n ** 255n)}`, "a read"))).toBe("malformed");
  });

  it("decodeUintArray reads the canonical encoding, empty included", () => {
    expect(decodeUintArray(arrayHex([]), "a read")).toStrictEqual([]);
    expect(decodeUintArray(arrayHex([1n, 2n]), "a read")).toStrictEqual([1n, 2n]);
    expect(decodeUintArray(arrayHex([0n, 1000000n, 2n ** 200n]), "a read")).toStrictEqual([
      0n,
      1000000n,
      2n ** 200n,
    ]);
  });

  it("decodeUintArray refuses a wrong offset, ragged width and a lying length", () => {
    const good = arrayHex([7n, 8n]).slice(2);
    /* Offset pointing past the length word. */
    expect(malformed(() => decodeUintArray(`0x${uintWord(64n)}${good.slice(64)}`, "a read"))).toBe(
      "malformed",
    );
    /* Truncated: fewer elements than the length word claims. */
    expect(
      malformed(() => decodeUintArray(arrayHex([7n, 8n]).slice(0, -64) as `0x${string}`, "a read")),
    ).toBe("malformed");
    /* Padded: more bytes than the length word claims. */
    expect(
      malformed(() =>
        decodeUintArray(`${arrayHex([7n, 8n])}${uintWord(0n)}` as `0x${string}`, "a read"),
      ),
    ).toBe("malformed");
    /* Ragged: a byte count that is not whole words. */
    expect(malformed(() => decodeUintArray(`${arrayHex([7n])}ff` as `0x${string}`, "a read"))).toBe(
      "malformed",
    );
    /* Missing the length word entirely. */
    expect(malformed(() => decodeUintArray(`0x${uintWord(32n)}`, "a read"))).toBe("malformed");
  });
});

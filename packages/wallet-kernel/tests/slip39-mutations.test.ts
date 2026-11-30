// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- guard probes are conditional by design
import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { randomIdentifier, splitEms } from "../src/seed/slip39/generate.ts";
import { RecoveryState } from "../src/seed/slip39/recovery.ts";
import { createChecksum } from "../src/seed/slip39/rs1024.ts";
import { recoverSecret, splitSecret } from "../src/seed/slip39/shamir.ts";
import { decode } from "../src/seed/slip39/share.ts";
import type { ShareFields } from "../src/seed/slip39/share.ts";
import { WORDS } from "../src/seed/slip39/wordlist.ts";
import { seededRandom } from "./harness.ts";
import { kernelError, loadVectors } from "./helpers.ts";

type InteropCase = {
  description: string;
  groupThreshold: number;
  groups: Array<[number, number]>;
  masterSecret: string;
  passphrase: string;
  extendable: boolean;
  iterationExponent: number;
  identifier: number;
  ems: string;
  tape: string;
  mnemonics: string[][];
};
const interop = (loadVectors("slip39-interop.json") as { cases: InteropCase[] }).cases;
// Case index 1: single group 2-of-3, 128-bit. Case index 3: GT=2 of [(1,1),(2,3),(3,5)].
const single = interop[1]!;
const multi = interop[3]!;

function fieldsOf(mnemonic: string): ShareFields {
  const decoded = decode(mnemonic);
  if (decoded.status !== "ok") {
    throw new Error("fixture mnemonic does not decode");
  }
  return decoded;
}

/** Re-encodes fields into a mnemonic string via a detour: decode(encode) round-trip helper. */
function mutate(fields: ShareFields, patch: Partial<ShareFields>): ShareFields {
  return { ...fields, value: new Uint8Array(fields.value), ...patch };
}

describe("share.ts guards", () => {
  const valid = single.mnemonics[0]![0]!;

  it("length: word count other than 20/33", () => {
    expect(decode(valid.split(" ").slice(0, 19).join(" "))).toStrictEqual({
      status: "rejected",
      reason: "length",
    });
    expect(decode(`${valid} ${valid.split(" ")[0]}`)).toStrictEqual({
      status: "rejected",
      reason: "length",
    });
    expect(decode("")).toStrictEqual({ status: "rejected", reason: "length" });
  });

  it("unknown-word: a word outside the list, with its 0-based position", () => {
    const words = valid.split(" ");
    words[7] = "zebra-crossing";
    expect(decode(words.join(" "))).toStrictEqual({
      status: "rejected",
      reason: "unknown-word",
      position: 7,
    });
  });

  it("checksum: one substituted in-list word", () => {
    const words = valid.split(" ");
    words[5] = words[5] === "academic" ? "acid" : "academic";
    const outcome = decode(words.join(" "));
    expect(outcome.status).toBe("rejected");
    expect(outcome.status === "rejected" && outcome.reason).toBe("checksum");
  });

  it("invalid-share: non-zero padding bits", () => {
    // The padding bits live in the top of the first value word (word index 4); flipping its top
    // bit keeps the word in the list but sets padding bit 0. Rebuild via encode with a tweaked value
    // is not possible — the padding must be violated in the raw indices, so substitute word 4 with
    // the word 512 positions away (top bit flip) and fix the checksum by brute force is overkill:
    // instead decode accepts only a small padding window, so craft the share from scratch.
    const fields = fieldsOf(valid);
    const crafted = craftPaddingViolation(fields);
    expect(decode(crafted)).toStrictEqual({ status: "rejected", reason: "invalid-share" });
  });

  it("invalid-share: group threshold greater than group count", () => {
    const fields = fieldsOf(valid);
    const crafted = craftWithParams(mutate(fields, { groupThreshold: 3, groupCount: 2 }));
    expect(decode(crafted)).toStrictEqual({ status: "rejected", reason: "invalid-share" });
  });
});

function rawIndices(fields: ShareFields): number[] {
  const idExp =
    (fields.identifier << 5) | ((fields.extendable ? 1 : 0) << 4) | fields.iterationExponent;
  const params =
    (fields.groupIndex << 16) |
    ((fields.groupThreshold - 1) << 12) |
    ((fields.groupCount - 1) << 8) |
    (fields.memberIndex << 4) |
    (fields.memberThreshold - 1);
  const valueWordCount = fields.value.length === 16 ? 13 : 26;
  const padding = valueWordCount * 10 - fields.value.length * 8;
  const indices = [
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
  return indices;
}

function mnemonicFromIndices(indices: number[], extendable: boolean): string {
  const checksum = createChecksum(indices, extendable);
  return [...indices, ...checksum].map((index) => WORDS[index]).join(" ");
}

/** A validly-checksummed mnemonic whose first padding bit is set. */
function craftPaddingViolation(fields: ShareFields): string {
  const indices = rawIndices(fields);
  indices[4] = (indices[4] ?? 0) | 0x200; // top bit of the first value word = padding bit 0
  return mnemonicFromIndices(indices, fields.extendable);
}

/** A validly-checksummed mnemonic with patched share parameters. */
function craftWithParams(fields: ShareFields): string {
  const indices = rawIndices(fields);
  return mnemonicFromIndices(indices, fields.extendable);
}

function splitConfig(overrides: Record<string, unknown>): Parameters<typeof splitEms>[0] {
  return {
    ems: hexToBytes(single.ems),
    identifier: 7,
    extendable: true,
    iterationExponent: 1,
    groupThreshold: 1,
    groups: [{ threshold: 2, count: 3 }],
    ...overrides,
  };
}

describe("splitEms config validation", () => {
  const { random } = seededRandom(11);

  it("group threshold below 1", () => {
    expect(kernelError(() => splitEms(splitConfig({ groupThreshold: 0 }), random))).toBe(
      "invalid-input",
    );
  });

  it("no groups / more than 16 groups", () => {
    expect(kernelError(() => splitEms(splitConfig({ groups: [] }), random))).toBe("invalid-input");
    expect(
      kernelError(() =>
        splitEms(
          splitConfig({ groups: Array.from({ length: 17 }, () => ({ threshold: 1, count: 1 })) }),
          random,
        ),
      ),
    ).toBe("invalid-input");
  });

  it("group threshold exceeds group count", () => {
    expect(kernelError(() => splitEms(splitConfig({ groupThreshold: 2 }), random))).toBe(
      "invalid-input",
    );
  });

  it("member threshold below 1 / above count / count out of range", () => {
    expect(
      kernelError(() => splitEms(splitConfig({ groups: [{ threshold: 0, count: 1 }] }), random)),
    ).toBe("invalid-input");
    expect(
      kernelError(() => splitEms(splitConfig({ groups: [{ threshold: 4, count: 3 }] }), random)),
    ).toBe("invalid-input");
    // count 17 with threshold 2 violates only the count guard (T < N, T ≠ 1).
    expect(
      kernelError(() => splitEms(splitConfig({ groups: [{ threshold: 2, count: 17 }] }), random)),
    ).toBe("invalid-input");
    expect(
      kernelError(() => splitEms(splitConfig({ groups: [{ threshold: 2, count: 0 }] }), random)),
    ).toBe("invalid-input");
  });

  it("member threshold 1 with multiple members", () => {
    expect(
      kernelError(() => splitEms(splitConfig({ groups: [{ threshold: 1, count: 2 }] }), random)),
    ).toBe("invalid-input");
  });

  it("ems length other than 16/32", () => {
    expect(kernelError(() => splitEms(splitConfig({ ems: new Uint8Array(20) }), random))).toBe(
      "invalid-input",
    );
  });

  it("iteration exponent outside 0..15", () => {
    expect(kernelError(() => splitEms(splitConfig({ iterationExponent: 16 }), random))).toBe(
      "invalid-input",
    );
    expect(kernelError(() => splitEms(splitConfig({ iterationExponent: -1 }), random))).toBe(
      "invalid-input",
    );
  });

  it("identifier outside 15 bits", () => {
    expect(kernelError(() => splitEms(splitConfig({ identifier: 0x8000 }), random))).toBe(
      "invalid-input",
    );
  });

  it("randomIdentifier is 15 bits and consumes exactly 2 bytes", () => {
    const draws: number[] = [];
    const tape = seededRandom(3).random;
    const spy = (n: number) => {
      draws.push(n);
      return tape(n);
    };
    const id = randomIdentifier(spy);
    expect(draws).toStrictEqual([2]);
    expect(id).toBeLessThanOrEqual(0x7fff);
    expect(id).toBeGreaterThanOrEqual(0);
  });
});

describe("shamir guards", () => {
  it("recoverSecret returns undefined when the digest does not match", () => {
    const { random } = seededRandom(5);
    const secret = hexToBytes(single.ems);
    const shares = splitSecret(2, 3, secret, random);
    // Combine share 0 of this split with an interpolated share of another split: same indices,
    // wrong polynomial — the digest must fail.
    const other = splitSecret(
      2,
      3,
      secret.map((byte) => byte ^ 0xff),
      random,
    );
    const mixed = [shares[0]!, other[1]!];
    expect(recoverSecret(2, mixed)).toBeUndefined();
    // The unmixed set recovers.
    const recovered = recoverSecret(2, [shares[0]!, shares[1]!]);
    expect(recovered).toStrictEqual(secret);
    for (const share of [...shares, ...other]) {
      share.y.fill(0);
    }
    recovered?.fill(0);
  });

  it("threshold-1 splits copy the secret and draw nothing", () => {
    let draws = 0;
    const random = (n: number) => {
      draws += 1;
      return new Uint8Array(n);
    };
    const secret = hexToBytes(single.ems);
    const shares = splitSecret(1, 1, secret, random);
    expect(draws).toBe(0);
    expect(shares).toHaveLength(1);
    expect(shares[0]?.y).toStrictEqual(secret);
    expect(shares[0]?.y).not.toBe(secret);
    shares[0]?.y.fill(0);
  });
});

describe("recovery guards", () => {
  function completeFirstGroup(
    state: RecoveryState,
    mnemonics: string[][],
    threshold: number,
  ): void {
    for (const mnemonic of mnemonics[0]!.slice(0, threshold)) {
      const outcome = state.add(fieldsOf(mnemonic));
      if (outcome.status !== "accepted") {
        throw new Error(`fixture share rejected: ${outcome.reason}`);
      }
    }
  }

  it("mismatch: different identifier", () => {
    const state = new RecoveryState();
    state.add(fieldsOf(single.mnemonics[0]![0]!));
    // Craft a same-checksum share with a different identifier.
    const other = craftWithParams(
      mutate(fieldsOf(single.mnemonics[0]![1]!), {
        identifier: fieldsOf(single.mnemonics[0]![0]!).identifier + 1,
      }),
    );
    const decoded = decode(other);
    expect(decoded.status).toBe("ok");
    if (decoded.status === "ok") {
      expect(state.add(decoded)).toMatchObject({ status: "rejected", reason: "mismatch" });
    }
    state.wipe();
  });

  it("mismatch: member threshold differs inside the group", () => {
    const state = new RecoveryState();
    state.add(fieldsOf(single.mnemonics[0]![0]!));
    const crafted = craftWithParams(
      mutate(fieldsOf(single.mnemonics[0]![1]!), { memberThreshold: 3 }),
    );
    const decoded = decode(crafted);
    expect(decoded.status).toBe("ok");
    if (decoded.status === "ok") {
      expect(state.add(decoded)).toMatchObject({ status: "rejected", reason: "mismatch" });
    }
    state.wipe();
  });

  it("duplicate: same member, identical value", () => {
    const state = new RecoveryState();
    const first = fieldsOf(single.mnemonics[0]![0]!);
    expect(state.add(first).status).toBe("accepted");
    expect(state.add(fieldsOf(single.mnemonics[0]![0]!))).toMatchObject({
      status: "rejected",
      reason: "duplicate",
    });
    state.wipe();
  });

  it("conflict: same member, different value", () => {
    const state = new RecoveryState();
    expect(state.add(fieldsOf(single.mnemonics[0]![0]!)).status).toBe("accepted");
    // Same group+member index but bytes of another share.
    const conflicting = craftWithParams(
      mutate(fieldsOf(single.mnemonics[0]![1]!), { memberIndex: 0 }),
    );
    const decoded = decode(conflicting);
    expect(decoded.status).toBe("ok");
    if (decoded.status === "ok") {
      expect(state.add(decoded)).toMatchObject({ status: "rejected", reason: "conflict" });
    }
    state.wipe();
  });

  it("surplus: the share's group is already at threshold", () => {
    const state = new RecoveryState();
    completeFirstGroup(state, single.mnemonics, 2);
    // group complete; every member of the same group is surplus — use member index 2 (not yet added).
    expect(state.add(fieldsOf(single.mnemonics[0]![2]!))).toMatchObject({
      status: "rejected",
      reason: "surplus",
    });
    state.wipe();
  });

  it("surplus: GT groups complete and the share opens a new group", () => {
    const state = new RecoveryState();
    // multi GT=2 of [(1,1),(2,3),(3,5)]: complete group 0 (1-of-1) and group 1 (2-of-3).
    for (const mnemonic of multi.mnemonics[0]!) {
      state.add(fieldsOf(mnemonic));
    }
    for (const mnemonic of multi.mnemonics[1]!.slice(0, 2)) {
      state.add(fieldsOf(mnemonic));
    }
    expect(state.ems()).toBeDefined();
    // A share of group 2 — a group not yet started — is surplus.
    expect(state.add(fieldsOf(multi.mnemonics[2]![0]!))).toMatchObject({
      status: "rejected",
      reason: "surplus",
    });
    state.wipe();
  });

  it("digest: the completing share fails the group digest — not added, state unchanged", () => {
    const state = new RecoveryState();
    // Member 0 of the valid split, then member 1 crafted from a DIFFERENT split's member 1 bytes:
    // same indices, foreign polynomial, the digest must fail.
    const randomA = seededRandom(21).random;
    const randomB = seededRandom(22).random;
    const ems = hexToBytes(single.ems);
    const sharesA = splitSecret(2, 3, ems, randomA);
    const sharesB = splitSecret(
      2,
      3,
      ems.map((byte) => byte ^ 0xa5),
      randomB,
    );
    const base = fieldsOf(single.mnemonics[0]![0]!);
    // Build mnemonics carrying the raw share values under matching metadata.
    const fieldsA0 = mutate(base, {});
    fieldsA0.value = new Uint8Array(sharesA[0]!.y);
    const fieldsB1 = mutate(base, { memberIndex: 1 });
    fieldsB1.value = new Uint8Array(sharesB[1]!.y);
    const m0 = mnemonicFromIndices(rawIndices(fieldsA0), base.extendable);
    const m1 = mnemonicFromIndices(rawIndices(fieldsB1), base.extendable);
    const d0 = decode(m0);
    const d1 = decode(m1);
    if (d0.status !== "ok" || d1.status !== "ok") {
      throw new Error("crafted shares do not decode");
    }
    expect(state.add(d0).status).toBe("accepted");
    const before = state.progress();
    expect(state.add(d1)).toMatchObject({ status: "rejected", reason: "digest" });
    // State unchanged: still one member collected, not complete.
    expect(state.progress()).toStrictEqual(before);
    // And the honest member 1 of split A is still acceptable afterwards.
    const fieldsA1 = mutate(base, { memberIndex: 1 });
    fieldsA1.value = new Uint8Array(sharesA[1]!.y);
    const m1honest = mnemonicFromIndices(rawIndices(fieldsA1), base.extendable);
    const dHonest = decode(m1honest);
    if (dHonest.status !== "ok") {
      throw new Error("honest share does not decode");
    }
    const outcome = state.add(dHonest);
    expect(outcome.status).toBe("accepted");
    for (const share of [...sharesA, ...sharesB]) {
      share.y.fill(0);
    }
    state.wipe();
  });

  it("digest: group digests pass but the set digest fails — completing share rolled back", () => {
    // Two independent splits of different EMSs forced to identical metadata; mixing one complete
    // group of each passes both member-level digests but fails the group-level one.
    const emsA = hexToBytes(single.ems);
    const emsB = emsA.map((byte) => byte ^ 0x3c);
    const mk = (ems: Uint8Array, seed: number) =>
      splitEms(
        {
          ems,
          identifier: 99,
          extendable: true,
          iterationExponent: 0,
          groupThreshold: 2,
          groups: [
            { threshold: 2, count: 2 },
            { threshold: 2, count: 2 },
          ],
        },
        seededRandom(seed).random,
      );
    const splitA = mk(emsA, 31);
    const splitB = mk(emsB, 32);
    const state = new RecoveryState();
    expect(state.add(splitA[0]![0]!).status).toBe("accepted");
    expect(state.add(splitA[0]![1]!).status).toBe("accepted"); // group 0 complete (A)
    expect(state.add(splitB[1]![0]!).status).toBe("accepted"); // group 1 first member (B)
    const before = state.progress();
    const completing = state.add(splitB[1]![1]!); // completes group 1 (B) and the mixed set
    expect(completing).toMatchObject({ status: "rejected", reason: "digest" });
    expect(state.progress()).toStrictEqual(before);
    expect(state.ems()).toBeUndefined();
    // Only the completing share rolled back: group 1 still holds B's member 0 (duplicate on
    // re-entry), and a fresh recovery over split A alone completes with the right EMS.
    expect(state.add(splitB[1]![0]!)).toMatchObject({ status: "rejected", reason: "duplicate" });
    const fresh = new RecoveryState();
    for (const group of splitA) {
      for (const fields of group.slice(0, 2)) {
        const outcome = fresh.add({ ...fields, value: new Uint8Array(fields.value) });
        if (outcome.status !== "accepted") {
          throw new Error("honest split A share rejected");
        }
      }
    }
    expect(fresh.ems()?.ems).toStrictEqual(emsA);
    fresh.wipe();
    for (const split of [splitA, splitB]) {
      for (const group of split) {
        for (const fields of group) {
          fields.value.fill(0);
        }
      }
    }
    state.wipe();
  });

  it("digest: set failure on a share that creates its group removes the group", () => {
    const emsA = hexToBytes(single.ems);
    const emsB = emsA.map((byte) => byte ^ 0x3c);
    const mk = (ems: Uint8Array, seed: number) =>
      splitEms(
        {
          ems,
          identifier: 100,
          extendable: true,
          iterationExponent: 0,
          groupThreshold: 2,
          groups: [
            { threshold: 1, count: 1 },
            { threshold: 2, count: 2 },
          ],
        },
        seededRandom(seed).random,
      );
    const splitA = mk(emsA, 41);
    const splitB = mk(emsB, 42);
    const state = new RecoveryState();
    expect(state.add(splitA[1]![0]!).status).toBe("accepted");
    expect(state.add(splitA[1]![1]!).status).toBe("accepted");
    const before = state.progress();
    expect(state.add(splitB[0]![0]!)).toMatchObject({ status: "rejected", reason: "digest" });
    expect(state.progress()).toStrictEqual(before);
    expect(state.ems()).toBeUndefined();
    const completing = state.add(splitA[0]![0]!);
    expect(completing).toMatchObject({
      status: "accepted",
      progress: { complete: true },
    });
    expect(state.ems()?.ems).toStrictEqual(emsA);
    state.wipe();
    for (const split of [splitA, splitB]) {
      for (const group of split) {
        for (const fields of group) {
          fields.value.fill(0);
        }
      }
    }
  });

  it("a threshold-one set accepts its first share already complete", () => {
    const ems = hexToBytes(single.ems);
    const split = splitEms(
      {
        ems,
        identifier: 101,
        extendable: true,
        iterationExponent: 0,
        groupThreshold: 1,
        groups: [{ threshold: 1, count: 1 }],
      },
      seededRandom(43).random,
    );
    const state = new RecoveryState();
    expect(state.add(split[0]![0]!)).toMatchObject({
      status: "accepted",
      progress: { complete: true },
    });
    expect(state.ems()?.ems).toStrictEqual(ems);
    state.wipe();
    split[0]![0]!.value.fill(0);
  });

  it("surplus: once the set is complete every further share is rejected", () => {
    const state = new RecoveryState();
    // multi GT=2 of [(1,1),(2,3),(3,5)]: complete groups 0 and 1, then try shares of groups
    // 0/1/2 alike — everything is surplus.
    for (const mnemonic of multi.mnemonics[0]!) {
      state.add(fieldsOf(mnemonic));
    }
    for (const mnemonic of multi.mnemonics[1]!.slice(0, 2)) {
      state.add(fieldsOf(mnemonic));
    }
    expect(state.ems()).toBeDefined();
    expect(state.add(fieldsOf(multi.mnemonics[2]![0]!))).toMatchObject({
      status: "rejected",
      reason: "surplus",
    });
    expect(state.add(fieldsOf(multi.mnemonics[1]![2]!))).toMatchObject({
      status: "rejected",
      reason: "surplus",
    });
    expect(state.add(fieldsOf(multi.mnemonics[0]![0]!))).toMatchObject({
      status: "rejected",
      reason: "surplus",
    });
    state.wipe();
  });

  it("progress keeps collected counts after the completion wipe, ems stays stable", () => {
    const state = new RecoveryState();
    // Complete the set with a partial third group present: group 2 member 0 enters first.
    state.add(fieldsOf(multi.mnemonics[2]![0]!));
    for (const mnemonic of multi.mnemonics[0]!) {
      state.add(fieldsOf(mnemonic));
    }
    for (const mnemonic of multi.mnemonics[1]!.slice(0, 2)) {
      state.add(fieldsOf(mnemonic));
    }
    const first = state.ems();
    expect(first).toBeDefined();
    const progress = state.progress();
    // Group 2's member was wiped by the completion, yet its collected count survives.
    expect(progress?.groups).toStrictEqual([
      { index: 0, threshold: 1, collected: 1 },
      { index: 1, threshold: 2, collected: 2 },
      { index: 2, threshold: 3, collected: 1 },
    ]);
    expect(progress?.complete).toBe(true);
    // ems() is stable across repeated calls.
    expect(state.ems()?.ems).toStrictEqual(first?.ems);
    state.wipe();
  });

  it("progress shape: sorted by group index, collected counts, words", () => {
    const state = new RecoveryState();
    state.add(fieldsOf(multi.mnemonics[1]![0]!));
    state.add(fieldsOf(multi.mnemonics[0]![0]!));
    const progress = state.progress();
    expect(progress?.words).toBe(20);
    expect(progress?.groupThreshold).toBe(2);
    expect(progress?.groupCount).toBe(3);
    expect(progress?.groups).toStrictEqual([
      { index: 0, threshold: 1, collected: 1 },
      { index: 1, threshold: 2, collected: 1 },
    ]);
    expect(progress?.complete).toBe(false);
    state.wipe();
  });
});

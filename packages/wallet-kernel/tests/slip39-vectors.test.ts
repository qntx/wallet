// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- vector replay is inherently data-driven, sequential and conditional
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { HDKey } from "@scure/bip32";
import { describe, expect, it } from "vite-plus/test";

import { decrypt, encrypt } from "../src/seed/slip39/cipher.ts";
import { randomIdentifier, splitEms } from "../src/seed/slip39/generate.ts";
import { RecoveryState } from "../src/seed/slip39/recovery.ts";
import { decode, encode } from "../src/seed/slip39/share.ts";
import { WORDS } from "../src/seed/slip39/wordlist.ts";
import { loadVectors, subtlePbkdf2 } from "./helpers.ts";

// Official python-shamir-mnemonic vectors: [description, mnemonics, master_secret hex, xprv].
type OfficialVector = [string, string[], string, string];
const official = loadVectors("slip39.json") as OfficialVector[];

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

const pass = (text: string): Uint8Array => utf8ToBytes(text);

/** Feeds the recorded tape byte range in order; tracks total consumption. */
function tapeRandom(tape: Uint8Array): { random: (n: number) => Uint8Array; used: () => number } {
  let offset = 0;
  return {
    random: (n) => {
      const out = tape.slice(offset, offset + n);
      offset += n;
      return out;
    },
    used: () => offset,
  };
}

describe("slip39 wordlist", () => {
  it("is the official SLIP-39 wordlist — sha256 of the SLIP repo slip-0039/wordlist.txt", () => {
    // satoshilabs/slips slip-0039/wordlist.txt (== python-shamir-mnemonic 0.3.0's wordlist.txt):
    // the 1024 words newline-joined with a trailing newline hash to this value.
    const digest = sha256(utf8ToBytes(`${WORDS.join("\n")}\n`));
    expect(bytesToHex(digest)).toBe(
      "bcc4555340332d169718aed8bf31dd9d5248cb7da6e5d355140ef4f1e601eec3",
    );
    expect(WORDS).toHaveLength(1024);
    expect(new Set(WORDS).size).toBe(1024);
  });
});

describe("slip39 official vectors — valid", () => {
  const valid = official.filter((vector) => vector[2] !== "");

  it.each(valid.map((v) => [v[0], v] as const))("%s", async (_name, vector) => {
    const [description, mnemonics, msHex, xprv] = vector;
    void description;
    const state = new RecoveryState();
    let complete = false;
    for (const mnemonic of mnemonics) {
      const decoded = decode(mnemonic);
      expect(decoded.status).toBe("ok");
      if (decoded.status !== "ok") {
        return;
      }
      const outcome = state.add(decoded);
      expect(outcome.status).toBe("accepted");
      complete = outcome.status === "accepted" && outcome.progress.complete;
    }
    expect(complete).toBe(true);
    const recovered = state.ems();
    expect(recovered).toBeDefined();
    if (recovered === undefined) {
      return;
    }
    const ms = await decrypt(
      recovered.ems,
      pass("TREZOR"),
      recovered.iterationExponent,
      recovered.identifier,
      recovered.extendable,
      subtlePbkdf2,
    );
    expect(bytesToHex(ms)).toBe(msHex);
    expect(HDKey.fromMasterSeed(ms).privateExtendedKey).toBe(xprv);
    state.wipe();
  });
});

// Expected incremental outcome per invalid vector: `#<i> decode:<reason>` the text never decodes,
// `#<i> rejected:<reason>` the share is refused by recovery, `#<i> accepted` it joins the set,
// suffix `:COMPLETE` when that share finishes the set. Mismatching-member-threshold vectors complete
// on their first share: a 1-of-1 share is a self-sufficient backup — no checksum or digest can say
// otherwise — and the conflicting second share is then rejected. Every other invalid vector either
// sees a rejection or never completes, and none produces an EMS.
const INVALID_EXPECTED: Record<string, { events: string; ems: boolean }> = {
  "2. Mnemonic with invalid checksum (128 bits)": { events: "#0 decode:checksum", ems: false },
  "3. Mnemonic with invalid padding (128 bits)": { events: "#0 decode:invalid-share", ems: false },
  "5. Basic sharing 2-of-3 (128 bits)": { events: "#0 accepted", ems: false },
  "6. Mnemonics with different identifiers (128 bits)": {
    events: "#0 accepted #1 rejected:mismatch",
    ems: false,
  },
  "7. Mnemonics with different iteration exponents (128 bits)": {
    events: "#0 accepted #1 rejected:mismatch",
    ems: false,
  },
  "8. Mnemonics with mismatching group thresholds (128 bits)": {
    events: "#0 accepted #1 accepted #2 rejected:mismatch",
    ems: false,
  },
  "9. Mnemonics with mismatching group counts (128 bits)": {
    events: "#0 accepted #1 rejected:mismatch",
    ems: false,
  },
  "10. Mnemonics with greater group threshold than group counts (128 bits)": {
    events: "#0 decode:invalid-share #1 decode:invalid-share #2 decode:invalid-share",
    ems: false,
  },
  "11. Mnemonics with duplicate member indices (128 bits)": {
    events: "#0 accepted #1 rejected:conflict",
    ems: false,
  },
  "12. Mnemonics with mismatching member thresholds (128 bits)": {
    events: "#0 accepted:COMPLETE #1 rejected:mismatch",
    ems: true,
  },
  "13. Mnemonics giving an invalid digest (128 bits)": {
    events: "#0 accepted #1 rejected:digest",
    ems: false,
  },
  "14. Insufficient number of groups (128 bits, case 1)": { events: "#0 accepted", ems: false },
  "15. Insufficient number of groups (128 bits, case 2)": {
    events: "#0 accepted #1 accepted",
    ems: false,
  },
  "16. Threshold number of groups, but insufficient number of members in one group (128 bits)": {
    events: "#0 accepted #1 accepted",
    ems: false,
  },
  "21. Mnemonic with invalid checksum (256 bits)": { events: "#0 decode:checksum", ems: false },
  "22. Mnemonic with invalid padding (256 bits)": { events: "#0 decode:invalid-share", ems: false },
  "24. Basic sharing 2-of-3 (256 bits)": { events: "#0 accepted", ems: false },
  "25. Mnemonics with different identifiers (256 bits)": {
    events: "#0 accepted #1 rejected:mismatch",
    ems: false,
  },
  "26. Mnemonics with different iteration exponents (256 bits)": {
    events: "#0 accepted #1 rejected:mismatch",
    ems: false,
  },
  "27. Mnemonics with mismatching group thresholds (256 bits)": {
    events: "#0 accepted #1 accepted #2 rejected:mismatch",
    ems: false,
  },
  "28. Mnemonics with mismatching group counts (256 bits)": {
    events: "#0 accepted #1 rejected:mismatch",
    ems: false,
  },
  "29. Mnemonics with greater group threshold than group counts (256 bits)": {
    events: "#0 decode:invalid-share #1 decode:invalid-share #2 decode:invalid-share",
    ems: false,
  },
  "30. Mnemonics with duplicate member indices (256 bits)": {
    events: "#0 accepted #1 rejected:conflict",
    ems: false,
  },
  "31. Mnemonics with mismatching member thresholds (256 bits)": {
    events: "#0 accepted:COMPLETE #1 rejected:mismatch",
    ems: true,
  },
  "32. Mnemonics giving an invalid digest (256 bits)": {
    events: "#0 accepted #1 rejected:digest",
    ems: false,
  },
  "33. Insufficient number of groups (256 bits, case 1)": { events: "#0 accepted", ems: false },
  "34. Insufficient number of groups (256 bits, case 2)": {
    events: "#0 accepted #1 accepted",
    ems: false,
  },
  "35. Threshold number of groups, but insufficient number of members in one group (256 bits)": {
    events: "#0 accepted #1 accepted",
    ems: false,
  },
  "39. Mnemonic with insufficient length": { events: "#0 decode:length", ems: false },
  "40. Mnemonic with invalid master secret length": { events: "#0 decode:length", ems: false },
};

describe("slip39 official vectors — invalid", () => {
  const invalid = official.filter((vector) => vector[2] === "");

  it("every invalid vector has a pinned expectation", () => {
    expect(invalid.map(([description]) => description).toSorted()).toStrictEqual(
      Object.keys(INVALID_EXPECTED).toSorted(),
    );
  });

  it.each(invalid.map((v) => [v[0], v] as const))("%s", (_name, vector) => {
    const [description, mnemonics] = vector;
    const expected = INVALID_EXPECTED[description];
    expect(expected).toBeDefined();
    const state = new RecoveryState();
    const events: string[] = [];
    for (const [i, mnemonic] of mnemonics.entries()) {
      const decoded = decode(mnemonic);
      if (decoded.status !== "ok") {
        events.push(
          `#${i} decode:${decoded.reason}${decoded.reason === "unknown-word" ? `@${decoded.position}` : ""}`,
        );
        continue;
      }
      const outcome = state.add(decoded);
      events.push(
        `#${i} ${outcome.status}${outcome.status === "rejected" ? `:${outcome.reason}` : ""}${outcome.status === "accepted" && outcome.progress.complete ? ":COMPLETE" : ""}`,
      );
    }
    expect(events.join(" ")).toBe(expected?.events);
    expect(state.ems() !== undefined).toBe(expected?.ems);
    state.wipe();
  });
});

describe("slip39 interop vectors", () => {
  it.each(interop.map((c) => [c.description, c] as const))("%s", async (_name, kase) => {
    const tape = hexToBytes(kase.tape);
    const { random, used } = tapeRandom(tape);
    const identifier = randomIdentifier(random);
    expect(identifier).toBe(kase.identifier);
    const shares = splitEms(
      {
        ems: hexToBytes(kase.ems),
        identifier,
        extendable: kase.extendable,
        iterationExponent: kase.iterationExponent,
        groupThreshold: kase.groupThreshold,
        groups: kase.groups.map(([threshold, count]) => ({ threshold, count })),
      },
      random,
    );
    // The whole tape is consumed — the draw order matches the reference implementation exactly.
    expect(used()).toBe(tape.length);
    expect(shares).toHaveLength(kase.mnemonics.length);
    for (const [groupIndex, group] of shares.entries()) {
      expect(group).toHaveLength(kase.mnemonics[groupIndex]?.length ?? -1);
      for (const [memberIndex, fields] of group.entries()) {
        const expected = kase.mnemonics[groupIndex]?.[memberIndex] ?? "";
        expect(encode(fields)).toStrictEqual(utf8ToBytes(expected));
      }
    }
    // Decrypt(EMS) round-trips the master secret; encrypt(MS) reproduces the EMS.
    const passphrase = pass(kase.passphrase);
    const ms = await decrypt(
      hexToBytes(kase.ems),
      passphrase,
      kase.iterationExponent,
      kase.identifier,
      kase.extendable,
      subtlePbkdf2,
    );
    expect(bytesToHex(ms)).toBe(kase.masterSecret);
    const reencrypted = await encrypt(
      ms,
      passphrase,
      kase.iterationExponent,
      kase.identifier,
      kase.extendable,
      subtlePbkdf2,
    );
    expect(bytesToHex(reencrypted)).toBe(kase.ems);
    // A minimal qualifying subset recovers the EMS.
    const state = new RecoveryState();
    let done = false;
    const needed = new Map<number, number>();
    for (const [gi, [threshold]] of kase.groups.entries()) {
      needed.set(gi, threshold);
    }
    outer: for (const [gi, group] of kase.mnemonics.entries()) {
      for (const mnemonic of group.slice(0, needed.get(gi))) {
        const decoded = decode(mnemonic);
        if (decoded.status !== "ok") {
          throw new Error("interop mnemonic does not decode");
        }
        const outcome = state.add(decoded);
        if (outcome.status !== "accepted") {
          throw new Error(`interop share rejected: ${outcome.reason}`);
        }
        if (outcome.progress.complete) {
          done = true;
          break outer;
        }
      }
    }
    expect(done).toBe(true);
    const recovered = state.ems();
    expect(recovered).toBeDefined();
    expect(bytesToHex(recovered?.ems ?? new Uint8Array())).toBe(kase.ems);
    expect(recovered?.identifier).toBe(kase.identifier);
    expect(recovered?.extendable).toBe(kase.extendable);
    expect(recovered?.iterationExponent).toBe(kase.iterationExponent);
    for (const group of shares) {
      for (const fields of group) {
        fields.value.fill(0);
      }
    }
    ms.fill(0);
    reencrypted.fill(0);
    state.wipe();
  });
});

describe("slip39 decode/encode round-trip", () => {
  it("encode(decode(x)) is the normalization of x for every valid official share", () => {
    for (const [, mnemonics, ms] of official) {
      if (ms === "") {
        continue;
      }
      for (const mnemonic of mnemonics) {
        const decoded = decode(mnemonic);
        expect(decoded.status).toBe("ok");
        if (decoded.status === "ok") {
          expect(encode(decoded)).toStrictEqual(utf8ToBytes(mnemonic));
        }
      }
    }
  });
});

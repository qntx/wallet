// oxlint-disable typescript/no-unsafe-type-assertion -- vector JSON casts carry the tuple types
/**
 * Bare-Hermes smoke for the SLIP-39 codec: decode + incremental recovery + Feistel decrypt over a
 * few official vectors (noble pbkdf2 in-bundle), plus one interop split reproduced byte-for-byte
 * from its recorded tape. Marker HERMES_SLIP39_OK is the pass contract.
 */
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

import interopDoc from "../../../../vectors/slip39-interop.json" with { type: "json" };
import official from "../../../../vectors/slip39.json" with { type: "json" };
import { decrypt } from "../../src/seed/slip39/cipher.ts";
import { randomIdentifier, splitEms } from "../../src/seed/slip39/generate.ts";
import { RecoveryState } from "../../src/seed/slip39/recovery.ts";
import { decode, encode } from "../../src/seed/slip39/share.ts";

declare function print(msg: string): void;

// noble's pbkdf2 is sync; the kernel's Pbkdf2 type is async.
const kernelPbkdf2 = async (
  hash: "sha256" | "sha512",
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  length: number,
): Promise<Uint8Array> => {
  await Promise.resolve();
  return pbkdf2(hash === "sha256" ? sha256 : sha512, password, salt, {
    c: iterations,
    dkLen: length,
  });
};

const check = (ok: boolean, label: string): void => {
  if (!ok) {
    throw new Error(`check failed: ${label}`);
  }
};

const req = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) {
    throw new Error(`missing: ${label}`);
  }
  return value;
};

type OfficialVector = [string, string[], string, string];

async function main(): Promise<void> {
  // Three valid official vectors: 1-of-1 128-bit, a 2-of-3, and a multi-group 256-bit.
  const valids = (official as OfficialVector[]).filter((vector) => vector[2] !== "");
  const picks = [req(valids[0], "v0"), req(valids[3], "v3"), req(valids[8], "v8")];
  for (const [description, mnemonics, msHex] of picks) {
    const state = new RecoveryState();
    for (const mnemonic of mnemonics) {
      const decoded = decode(mnemonic);
      check(decoded.status === "ok", `${description}: decodes`);
      if (decoded.status !== "ok") {
        continue;
      }
      const outcome = state.add(decoded);
      check(outcome.status === "accepted", `${description}: accepted`);
    }
    const recovered = state.ems();
    check(recovered !== undefined, `${description}: complete`);
    if (recovered === undefined) {
      continue;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one vector at a time, deterministic order
    const ms = await decrypt(
      recovered.ems,
      utf8ToBytes("TREZOR"),
      recovered.iterationExponent,
      recovered.identifier,
      recovered.extendable,
      kernelPbkdf2,
    );
    check(bytesToHex(ms) === msHex, `${description}: master secret`);
    ms.fill(0);
    state.wipe();
  }

  // Interop case 1 (single group 2-of-3, 128-bit): tape-driven split reproduces the mnemonics.
  const kase = req(interopDoc.cases[1], "case 1");
  const tape = hexToBytes(kase.tape);
  let offset = 0;
  const tapeRandom = (n: number): Uint8Array => {
    const out = tape.slice(offset, offset + n);
    offset += n;
    return out;
  };
  const identifier = randomIdentifier(tapeRandom);
  check(identifier === kase.identifier, "interop: identifier");
  const shares = splitEms(
    {
      ems: hexToBytes(kase.ems),
      identifier,
      extendable: kase.extendable,
      iterationExponent: kase.iterationExponent,
      groupThreshold: kase.groupThreshold,
      groups: (kase.groups as Array<[number, number]>).map(([threshold, count]) => ({
        threshold,
        count,
      })),
    },
    tapeRandom,
  );
  check(offset === tape.length, "interop: whole tape consumed");
  let identical = shares.length === kase.mnemonics.length;
  for (const [gi, group] of shares.entries()) {
    for (const [mi, fields] of group.entries()) {
      const expected = utf8ToBytes(kase.mnemonics[gi]?.[mi] ?? "");
      const actual = encode(fields);
      if (actual.length !== expected.length || !actual.every((byte, i) => byte === expected[i])) {
        identical = false;
      }
      actual.fill(0);
      fields.value.fill(0);
    }
  }
  check(identical, "interop: byte-identical mnemonics");

  print("HERMES_SLIP39_OK");
}

// oxlint-disable-next-line unicorn/prefer-top-level-await -- top-level await cannot appear in the iife classic-script bundle Hermes runs
void main();

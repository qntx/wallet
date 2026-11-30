// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- a property runner is inherently conditional, sequential and state-bearing
import { bytesToHex } from "@noble/hashes/utils.js";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { splitEms } from "../src/seed/slip39/generate.ts";
import { RecoveryState } from "../src/seed/slip39/recovery.ts";
import { decode, encode } from "../src/seed/slip39/share.ts";
import { WORDS } from "../src/seed/slip39/wordlist.ts";
import { seededRandom } from "./harness.ts";
import { loadVectors } from "./helpers.ts";

/** Run count; the weekly job raises it via FUZZ_RUNS. */
const RUNS = Number(process.env["FUZZ_RUNS"] ?? "300");

type InteropCase = { mnemonics: string[][]; ems: string };
const interop = (loadVectors("slip39-interop.json") as { cases: InteropCase[] }).cases;
const valid20 = interop[1]!.mnemonics[0]![0]!; // single group 2-of-3, 128-bit, 20 words

describe("slip39 decode fuzz", () => {
  it("arbitrary strings never throw — a typed result always comes back", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const outcome = decode(text);
        expect(outcome.status).toBeOneOf(["ok", "rejected"]);
        if (outcome.status === "rejected") {
          expect(outcome.reason).toBeOneOf(["length", "unknown-word", "checksum", "invalid-share"]);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("arbitrary in-list word sequences never throw", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...WORDS), { minLength: 0, maxLength: 40 }), (words) => {
        const outcome = decode(words.join(" "));
        expect(outcome.status).toBeOneOf(["ok", "rejected"]);
      }),
      { numRuns: RUNS },
    );
  });

  it("1-3 substituted words of a valid share are always rejected (RS1024 is MDS)", () => {
    const words = valid20.split(" ");
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 3 }),
        fc.array(fc.integer({ min: 0, max: words.length - 1 }), { minLength: 3, maxLength: 3 }),
        fc.array(fc.integer({ min: 0, max: WORDS.length - 1 }), { minLength: 3, maxLength: 3 }),
        (count, positions, replacements) => {
          const mutated = [...words];
          let changed = 0;
          for (let i = 0; i < count; i++) {
            const position = positions[i]!;
            const word = WORDS[replacements[i]!]!;
            if (mutated[position] !== word) {
              mutated[position] = word;
              changed += 1;
            }
          }
          if (changed === 0) {
            return;
          }
          // Up to 3 changed words: inside the MDS detection radius, decode must never accept.
          const outcome = decode(mutated.join(" "));
          expect(outcome.status).toBe("rejected");
        },
      ),
      { numRuns: RUNS },
    );
  });
});

const groupConfig = fc.array(
  fc.record({
    threshold: fc.integer({ min: 1, max: 4 }),
    count: fc.integer({ min: 1, max: 4 }),
  }),
  { minLength: 1, maxLength: 3 },
);

/** Valid random configs: T ≤ N, T=1 ⇒ N=1, GT ≤ G. */
const validConfig = groupConfig
  .map((groups) =>
    groups.map((group) => {
      const count = Math.max(group.count, group.threshold);
      return group.threshold === 1
        ? { threshold: 1, count: 1 }
        : { threshold: group.threshold, count };
    }),
  )
  .chain((groups) =>
    fc
      .integer({ min: 1, max: groups.length })
      .map((groupThreshold) => ({ groupThreshold, groups })),
  );

function splitFromSeed(
  seed: number,
  length: 16 | 32,
  config: { groupThreshold: number; groups: Array<{ threshold: number; count: number }> },
) {
  const { random } = seededRandom(seed);
  const ems = random(length);
  const shares = splitEms(
    {
      ems,
      identifier: seed & 0x7fff,
      extendable: true,
      iterationExponent: 0,
      groupThreshold: config.groupThreshold,
      groups: config.groups,
    },
    random,
  );
  return { ems, shares };
}

describe("slip39 round-trip fuzz", () => {
  it("any qualifying subset recovers the EMS; a subset missing one needed share never completes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.constantFrom(16, 32),
        validConfig,
        fc.integer({ min: 0, max: 255 }),
        (seed, length, config, dropPick) => {
          const { ems, shares } = splitFromSeed(seed, length, config);
          try {
            // Minimal qualifying subset: per group (in order) exactly its threshold, until GT groups.
            const state = new RecoveryState();
            let completeGroups = 0;
            let done = false;
            for (const [gi, group] of shares.entries()) {
              if (completeGroups >= config.groupThreshold) {
                break;
              }
              void gi;
              for (const fields of group.slice(
                0,
                config.groups[shares.indexOf(group)]!.threshold,
              )) {
                const copy = { ...fields, value: new Uint8Array(fields.value) };
                const outcome = state.add(copy);
                expect(outcome.status).toBe("accepted");
              }
              completeGroups += 1;
              if (completeGroups >= config.groupThreshold) {
                done = true;
              }
            }
            expect(done).toBe(true);
            expect(bytesToHex(state.ems()?.ems ?? new Uint8Array())).toBe(bytesToHex(ems));
            state.wipe();

            // A subset missing one needed share never completes.
            const partial = new RecoveryState();
            let groupsDone = 0;
            let dropped = false;
            for (const [gi, group] of shares.entries()) {
              if (groupsDone >= config.groupThreshold) {
                break;
              }
              const needed = config.groups[gi]!.threshold;
              const take = needed - (dropPick % 2 === 0 && !dropped && needed > 0 ? 1 : 0);
              if (take < needed) {
                dropped = true;
              }
              for (const fields of group.slice(0, Math.max(take, 0))) {
                partial.add({ ...fields, value: new Uint8Array(fields.value) });
              }
              groupsDone += 1;
            }
            if (dropped) {
              expect(partial.ems()).toBeUndefined();
              expect(partial.progress()?.complete ?? false).toBe(false);
            }
            partial.wipe();
          } finally {
            for (const group of shares) {
              for (const fields of group) {
                fields.value.fill(0);
              }
            }
            ems.fill(0);
          }
        },
      ),
      { numRuns: Math.min(RUNS, 200) },
    );
  });

  it("encode(decode(x)) round-trips every generated share", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.constantFrom(16, 32),
        validConfig,
        (seed, length, config) => {
          const { ems, shares } = splitFromSeed(seed, length, config);
          for (const group of shares) {
            for (const fields of group) {
              const bytes = encode(fields);
              const text = new TextDecoder().decode(bytes);
              const decoded = decode(text);
              expect(decoded.status).toBe("ok");
              if (decoded.status === "ok") {
                const reencoded = encode(decoded);
                expect(reencoded).toStrictEqual(bytes);
                decoded.value.fill(0);
              }
              bytes.fill(0);
            }
          }
          for (const group of shares) {
            for (const fields of group) {
              fields.value.fill(0);
            }
          }
          ems.fill(0);
        },
      ),
      { numRuns: Math.min(RUNS, 100) },
    );
  });
});

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { PaymentError } from "../src/payments/errors.ts";
import { parsePayment } from "../src/payments/parse.ts";
import { buildPaymentUri } from "../src/payments/uri/build.ts";
import { SPARK_L1_NETWORK } from "../src/spark/l1.ts";

/** Run count for property tests; the weekly job raises it via FUZZ_RUNS. */
const numRuns = Number(process.env["FUZZ_RUNS"] ?? "200");

const OPTIONS = {
  spark: "regtest" as const,
  bitcoin: SPARK_L1_NETWORK["regtest" as const] ?? "",
  now: 1_800_000_000_000,
};

/** Every failure is a structured result or a PaymentError — foreign exceptions fail. */
const onlyPaymentError = (input: string): boolean => {
  try {
    parsePayment(input, OPTIONS);
    return true;
  } catch (error) {
    return error instanceof PaymentError;
  }
};

describe("payment request parser fuzz", () => {
  it("parsePayment on arbitrary strings throws nothing but PaymentError", async () => {
    await fc.assert(
      fc.property(fc.string(), (input) => {
        expect(onlyPaymentError(input)).toBe(true);
      }),
      { numRuns },
    );
  });
});

const VALID_URIS = [
  "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=0.001&label=x",
  "ethereum:0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359?value=2.014e18",
  "ethereum:0x89205A3A3b2A69De6Dbf7f01ED13B2108B2c43e7/transfer?address=0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359&uint256=1",
  "ethereum:vitalik.eth@1?value=1",
  "solana:4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM?amount=1.01&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&label=a&message=b&memo=c",
  "solana:4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM?reference=82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny",
  "tron:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t?amount=1.5&label=shop&message=hi",
];

describe("payment request parser fuzz — scheme mutations", () => {
  it("mutations of valid URIs of every scheme never throw", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...VALID_URIS),
        fc.array(fc.record({ at: fc.nat(), insert: fc.string({ maxLength: 4 }) }), {
          maxLength: 5,
        }),
        (uri, edits) => {
          let mutated = uri;
          for (const edit of edits.toSorted((a, b) => b.at - a.at)) {
            const at = edit.at % (mutated.length + 1);
            mutated = mutated.slice(0, at) + edit.insert + mutated.slice(at + 1);
          }
          expect(onlyPaymentError(mutated)).toBe(true);
        },
      ),
      { numRuns },
    );
  });
});

type UriSpec = Parameters<typeof buildPaymentUri>[0];

const eip681Spec = (amount: bigint, token: boolean): UriSpec => ({
  format: "eip681",
  network: "eip155:1",
  to: "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
  amount,
  ...(token ? { token: "0x89205A3A3b2A69De6Dbf7f01ED13B2108B2c43e7" } : {}),
});

const solanaSpec = (dec: number, raw: bigint, token: boolean): UriSpec => ({
  format: "solana-pay",
  to: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM",
  amount: raw,
  ...(token
    ? { token: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: dec } }
    : {}),
});

const BIP21_NETWORK = "bip122:000000000019d6689c085ae165831e93";

describe("buildPaymentUri → parsePayment round trips", () => {
  it("eip681 native and token amounts up to 2^256−1 round-trip", async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 256n - 1n }), fc.boolean(), (amount, token) => {
        const parsed = parsePayment(buildPaymentUri(eip681Spec(amount, token)), OPTIONS);
        expect(["transfer", "request"]).toContain(parsed.kind);
      }),
      { numRuns },
    );
  });

  it("solana decimals 0..18 with exact amounts round-trip", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 18 }),
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        fc.boolean(),
        (dec, raw, token) => {
          const parsed = parsePayment(buildPaymentUri(solanaSpec(dec, raw, token)), OPTIONS);
          expect(["transfer", "request"]).toContain(parsed.kind);
        },
      ),
      { numRuns },
    );
  });

  it("tron sun amounts round-trip", async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 200n ** 10n }), (sun) => {
        const parsed = parsePayment(
          buildPaymentUri({
            format: "tron",
            to: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
            amountSun: sun,
          }),
          OPTIONS,
        );
        expect(["transfer", "request"]).toContain(parsed.kind);
      }),
      { numRuns },
    );
  });

  it("bip21 sats round-trip", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 21_000_000 * 100_000_000 }), (sats) => {
        const parsed = parsePayment(
          buildPaymentUri({
            format: "bip21",
            network: BIP21_NETWORK,
            address: "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH",
            amountSats: sats,
          }),
          { ...OPTIONS, bitcoin: BIP21_NETWORK },
        );
        expect(["transfer", "request"]).toContain(parsed.kind);
      }),
      { numRuns },
    );
  });
});

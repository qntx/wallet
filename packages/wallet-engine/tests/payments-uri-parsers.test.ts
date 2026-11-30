import { describe, expect, it } from "vite-plus/test";

import { PaymentError } from "../src/payments/errors.ts";
import type { PaymentParse, TransferRequest } from "../src/payments/parse.ts";
import { parsePayment } from "../src/payments/parse.ts";
import { buildPaymentUri } from "../src/payments/uri/build.ts";

const OPTIONS = { bitcoin: "bip122:000000000019d6689c085ae165831e93", now: 1700000000 };
const parse = (input: string) => parsePayment(input, OPTIONS);

const VITALIK = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
const TOKEN = "0x89205A3A3b2A69De6Dbf7f01ED13B2108B2c43e7";
const SOL = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const REF = "82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny";
const TRON = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

const MALFORMED = { kind: "invalid", reason: "malformed" } as const;

const mustTransfer = (out: PaymentParse): TransferRequest => {
  if (out.kind !== "transfer") {
    throw new Error(`expected transfer, got ${out.kind}`);
  }
  return out.transfer;
};

describe("eip681 parser", () => {
  it("accepts the scheme case-insensitively", () => {
    expect(parse(`ETHEREUM:${VITALIK}`).kind).toBe("transfer");
  });

  it.each([
    `ethereum:0x1234`, // short hex
    `ethereum:0X${"ab".repeat(20).toUpperCase()}x`, // 41 chars
    `ethereum:foobar`, // no dot, not hex
    `ethereum:${VITALIK}@0`, // chain ids are 1-based
    `ethereum:${VITALIK}@01`,
    `ethereum:${VITALIK}@9007199254740992`, // beyond MAX_SAFE_INTEGER
    `ethereum:${VITALIK}/`, // empty function
    `ethereum:${VITALIK}/transfer`, // transfer without address
    `ethereum:vitalik.eth/transfer?address=${VITALIK}&uint256=1`, // name as token target
    `ethereum:${VITALIK}?value=1&value=2`, // duplicate key
    `ethereum:${VITALIK}?foo=1`, // unknown key
    `ethereum:${VITALIK}?value`, // no =
    `ethereum:${VITALIK}?value=%`, // decode error
    `ethereum:${VITALIK}?gas=abc`, // gas keys validated then ignored
  ])("malformed: %s", (input) => {
    expect(parse(input)).toStrictEqual(MALFORMED);
  });

  it("marks function calls and value-on-transfer unsupported", () => {
    expect(parse(`ethereum:${VITALIK}/approve?address=${TOKEN}&uint256=1`)).toStrictEqual({
      kind: "unsupported",
      format: "ethereum-call",
    });
    expect(parse(`ethereum:${TOKEN}/transfer?address=${VITALIK}&uint256=1&value=1`)).toStrictEqual({
      kind: "unsupported",
      format: "ethereum-call",
    });
  });

  it.each([
    ["1", 1n],
    ["2.014e18", 2014000000000000000n],
    ["+1e3", 1000n],
    ["0.5e1", 5n],
    ["1.500e2", 150n],
  ])("validates the number %s exactly", (text, want) => {
    expect(mustTransfer(parse(`ethereum:${VITALIK}?value=${text}`)).amount).toStrictEqual({
      kind: "base",
      value: want,
    });
  });

  it.each([
    "-1",
    "1e", // bare exponent
    "e3",
    "1e1234", // exponent over 3 digits
    "0.1e1x",
    "9".repeat(78), // over 2^256-1
    "1.5", // non-integer result
  ])("refuses the number %s", (text) => {
    expect(parse(`ethereum:${VITALIK}?value=${text}`)).toStrictEqual(MALFORMED);
  });

  it("accepts the maximum uint256", () => {
    const max = (2n ** 256n - 1n).toString(10);
    expect(parse(`ethereum:${VITALIK}?value=${max}`).kind).toBe("transfer");
  });

  it("ignores gas keys after validating them", () => {
    const transfer = mustTransfer(
      parse(`ethereum:${VITALIK}?value=1&gas=21000&gasLimit=21000&gasPrice=5`),
    );
    expect(Object.keys(transfer)).not.toContain("gas");
    expect(Object.keys(transfer)).not.toContain("gasLimit");
    expect(Object.keys(transfer)).not.toContain("gasPrice");
  });

  it("treats a trailing bare ? as no params and + literally", () => {
    expect(parse(`ethereum:${VITALIK}?`).kind).toBe("transfer");
    // + is not a space in decodeURIComponent semantics — a plus in a value is a sign-free digit string
    expect(parse(`ethereum:${VITALIK}?value=+1`).kind).toBe("transfer");
  });

  it("binds the chain id", () => {
    expect(mustTransfer(parse(`ethereum:${VITALIK}@42?value=1`)).network).toBe("eip155:42");
    expect(mustTransfer(parse(`ethereum:${VITALIK}?value=1`)).network).toBeUndefined();
  });
});

describe("solana-pay parser", () => {
  it("accepts the scheme case-insensitively", () => {
    expect(parse(`SOLANA:${SOL}`).kind).toBe("transfer");
  });

  it("keeps amount strings exactly and caps native precision", () => {
    expect(mustTransfer(parse(`solana:${SOL}?amount=1.010`)).amount).toStrictEqual({
      kind: "decimal",
      value: "1.010",
    });
    expect(parse(`solana:${SOL}?amount=1.0000000001`)).toStrictEqual(MALFORMED);
    // spl-token amounts are not precision-capped by the spec rule
    expect(
      parse(
        `solana:${SOL}?amount=0.000000000000001&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`,
      ).kind,
    ).toBe("transfer");
  });

  it.each([
    `solana:${SOL}?amount=1&amount=2`, // duplicate amount
    `solana:${SOL}?reference=${REF}&reference=${REF}`, // duplicate reference
    `solana:${SOL}?${Array.from({ length: 9 }, () => `reference=${REF}`).join("&")}`, // over 8
    `solana:${SOL}?label=%`, // decode error
  ])("malformed: %s", (input) => {
    expect(parse(input)).toStrictEqual(MALFORMED);
  });

  it("ignores unknown keys", () => {
    expect(parse(`solana:${SOL}?unknownkey=1`).kind).toBe("transfer");
  });

  it("accepts 8 distinct references in URI order", () => {
    const refs = [
      "82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny",
      "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM",
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
      "So11111111111111111111111111111111111111112",
      "11111111111111111111111111111111",
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    ];
    expect(
      mustTransfer(parse(`solana:${SOL}?${refs.map((r) => `reference=${r}`).join("&")}`))
        .references,
    ).toStrictEqual(refs);
  });

  it("treats empty label/message/memo as absent", () => {
    const transfer = mustTransfer(parse(`solana:${SOL}?label=&message=&memo=`));
    expect(transfer.label).toBeUndefined();
    expect(transfer.message).toBeUndefined();
    expect(transfer.memo).toBeUndefined();
  });

  it("detects transaction requests by path shape", () => {
    expect(parse(`solana:https%3A%2F%2Fexample.com`)).toStrictEqual({
      kind: "unsupported",
      format: "solana-transaction-request",
    });
    expect(parse(`solana:https://example.com`)).toStrictEqual({
      kind: "unsupported",
      format: "solana-transaction-request",
    });
  });
});

describe("tron parser", () => {
  it("parses the de-facto form", () => {
    const transfer = mustTransfer(parse(`tron:${TRON}?amount=1.5&label=a&message=b`));
    expect(transfer.asset).toStrictEqual({ kind: "unspecified" });
    expect(transfer.amount).toStrictEqual({ kind: "decimal", value: "1.5" });
    expect(parse(`TRON:${TRON}`).kind).toBe("transfer");
  });

  it.each([
    `tron://${TRON}`,
    `tron:notanaddress`,
    `tron:${TRON}?amount=abc`,
    `tron:${TRON}?amount=1&amount=2`,
    `tron:${TRON}?memo=x`,
    `tron:${TRON}?unknown=1`,
  ])("malformed: %s", (input) => {
    expect(parse(input)).toStrictEqual(MALFORMED);
  });
});

describe("the 2048-character cap", () => {
  it.each([
    `ethereum:${VITALIK}?value=${"1".repeat(2048)}`,
    `solana:${SOL}?label=${"1".repeat(2048)}`,
    `tron:${TRON}?label=${"1".repeat(2048)}`,
  ])("malformed over the cap: %.40s…", (input) => {
    expect(parse(input)).toStrictEqual(MALFORMED);
  });
});

describe("buildPaymentUri", () => {
  it.each([
    {
      format: "bip21",
      network: OPTIONS.bitcoin,
      address: "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH",
      amountSats: 2100,
      label: "l",
      message: "m",
    },
    { format: "eip681", network: "eip155:1", to: VITALIK, amount: 10n ** 18n },
    { format: "eip681", network: "eip155:1", to: VITALIK, token: TOKEN, amount: 5n },
    {
      format: "solana-pay",
      to: SOL,
      amount: 1500000n,
      token: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
      references: [REF],
      memo: "memo",
    },
    { format: "tron", to: TRON, amountSun: 1500000n, label: "l", message: "m" },
  ] satisfies Array<Parameters<typeof buildPaymentUri>[0]>)(
    "round-trips $format through parsePayment",
    (spec) => {
      expect(parse(buildPaymentUri(spec)).kind).toBe("transfer");
    },
  );

  it.each([
    { format: "eip681", network: "eip155:1", to: "0x1234", amount: 1n },
    { format: "eip681", network: "eip155:1", to: VITALIK, amount: -1n },
    {
      format: "solana-pay",
      to: SOL,
      token: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 256 },
    },
    { format: "solana-pay", to: SOL, references: Array.from({ length: 9 }, () => REF) },
    { format: "solana-pay", to: SOL, references: [REF, REF] },
    { format: "tron", to: "nope" },
  ] satisfies Array<Parameters<typeof buildPaymentUri>[0]>)(
    "refuses invalid input: $format",
    (spec) => {
      expect(() => buildPaymentUri(spec)).toThrow(PaymentError);
    },
  );

  it("percent-encodes text", () => {
    const uri = buildPaymentUri({
      format: "tron",
      to: TRON,
      label: "a b&c=d%",
    });
    expect(uri).toContain("a%20b%26c%3Dd%25");
    expect(mustTransfer(parse(uri)).label).toBe("a b&c=d%");
  });
});

describe("bitcoin canonical form", () => {
  const BECH32_UPPER = "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4";
  const BECH32_LOWER = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

  it("lowercases a bech32 address in a BIP-21 URI (QR alphanumeric form)", () => {
    const transfer = mustTransfer(parse(`BITCOIN:${BECH32_UPPER}?amount=1`));
    expect(transfer.to).toBe(BECH32_LOWER);
  });

  it("lowercases a bare bech32 address", () => {
    const transfer = mustTransfer(parse(BECH32_UPPER));
    expect(transfer.to).toBe(BECH32_LOWER);
  });

  it("keeps a base58 address byte-exact", () => {
    const transfer = mustTransfer(parse("bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH"));
    expect(transfer.to).toBe("1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH");
  });

  it("treats a trailing bare ? as no query", () => {
    const transfer = mustTransfer(parse("bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?"));
    expect(transfer.to).toBe("1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH");
  });

  it("rejects an empty pair after a bare ?", () => {
    expect(parse("bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?&amount=1").kind).toBe("invalid");
  });
});

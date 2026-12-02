/**
 * Regenerates vectors/payments/uris.json: payment-request URIs verbatim from the EIP-681, Solana
 * Pay and BIP-21 specifications, the eth-url-parser and bip21 test suites and Edge's `tron:`
 * encoder, each with the verdict THIS engine's `parsePayment` pins — including where a strict rule
 * (EIP-55 checksums, base58check, the de-facto tron key set) rejects an example the source suite
 * accepts; the case's `note` says why. Inputs are the sources' literals; only the verdicts are
 * ours. `expect` is the exact parse result; bigints serialize as `{"$bigint": "…"}`.
 *
 * Run from the repo root: bun packages/wallet-engine/scripts/payment-uris-vectors.ts
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import type { SparkNetwork } from "@qntx/spark";

import { parsePayment } from "../src/payments/parse.ts";

const BTC_MAINNET = "bip122:000000000019d6689c085ae165831e93";
const NOW = 1700000000;

type Case = {
  readonly source: string;
  readonly input: string;
  readonly note?: string;
  readonly options?: { readonly spark?: SparkNetwork };
};

type IndependentCase = {
  readonly source: string;
  readonly quote: string;
  readonly input: string;
  readonly expect: unknown;
  readonly divergence?: { readonly expect: unknown; readonly note: string };
};

const ERC681 = "ethereum/ERCs@27a9838e ERCS/erc-681.md";
const ETHURL = "brunobar79/eth-url-parser@d98f12b8 tests/index.js";
const SOLSPEC = "solana-foundation/pay@a5c1c831 typescript/packages/solana-pay/docs/src/SPEC.md";
const SOLPARSE =
  "solana-foundation/pay@a5c1c831 typescript/packages/solana-pay/core/test/parseURL.test.ts";
const SOLENC =
  "solana-foundation/pay@a5c1c831 typescript/packages/solana-pay/core/test/encodeURL.test.ts";
const BIP21SPEC = "bitcoin/bips bip-0021.mediawiki";
const BIP21LIB = "bitcoinjs/bip21@96ea0444 test/fixtures.json";
const EDGE = "EdgeApp/edge-currency-accountbased@310a7626 src/tron/TronTools.ts encodeUri";

const TRON_ADDR = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const EIP55_NOTE =
  "the spec's target mixes cases without matching its EIP-55 checksum" +
  " (0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359 would) — malformed";

const cases: Case[] = [
  // ── EIP-681 spec examples, verbatim.
  {
    source: ERC681,
    input: "ethereum:0xfb6916095ca1df60bb79Ce92ce3ea74c37c5d359?value=2.014e18",
    note: EIP55_NOTE,
  },
  {
    source: ERC681,
    input:
      "ethereum:0x89205a3a3b2a69de6dbf7f01ed13b2108b2c43e7/transfer?address=0x8e23ee67d1332ad560396262c48ffbb01f93d052&uint256=1",
    note: "all-lowercase hex carries no checksum to enforce — a valid token transfer",
  },
  // ── eth-url-parser parse cases, verbatim.
  {
    source: ETHURL,
    input: "ethereum:0x1234DEADBEEF5678ABCD1234DEADBEEF5678ABCD",
    note: "all-uppercase hex carries no checksum to enforce — accepted, output checksummed",
  },
  {
    source: ETHURL,
    input: "ethereum:pay-0x1234DEADBEEF5678ABCD1234DEADBEEF5678ABCD",
  },
  {
    source: ETHURL,
    input: "ethereum:foo-0x1234DEADBEEF5678ABCD1234DEADBEEF5678ABCD",
    note: "a non-pay prefix marks a function-call URI — unsupported ethereum-call",
  },
  {
    source: ETHURL,
    input: "ethereum:foo-doge-to-the-moon.eth",
    note: "the payload is not `<prefix>-0x…`, so the whole target is one ENS name — a name transfer; the suite parses prefix foo + name doge-to-the-moon.eth instead",
  },
  {
    source: ETHURL,
    input: "ethereum:0x1234DEADBEEF5678ABCD1234DEADBEEF5678ABCD@42",
  },
  {
    source: ETHURL,
    input: "ethereum:0x1234DEADBEEF5678ABCD1234DEADBEEF5678ABCD/transfer?address=0x12345&uint256=1",
    note: "the transfer recipient 0x12345 is not a 40-digit address nor a name — malformed; the suite accepts it",
  },
  {
    source: ETHURL,
    input:
      "ethereum:0x1234DEADBEEF5678ABCD1234DEADBEEF5678ABCD?value=2.014e18&gas=10&gasLimit=21000&gasPrice=50",
    note: "gas keys are validated then ignored — the result carries only the value",
  },
  // ── Solana Pay spec examples, verbatim.
  {
    source: SOLSPEC,
    input:
      "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=1&label=Michael&message=Thanks%20for%20all%20the%20fish&memo=OrderId12345",
  },
  {
    source: SOLSPEC,
    input:
      "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=0.01&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  },
  {
    source: SOLSPEC,
    input: "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN&label=Michael",
    note: "the spec example has no `?`; the path is not an address — malformed",
  },
  {
    source: SOLSPEC,
    input: "solana:https://example.com/solana-pay",
    note: "a transaction request — refused; we only pay transfer requests",
  },
  {
    source: SOLSPEC,
    input: "solana:https%3A%2F%2Fexample.com%2Fsolana-pay%3Forder%3D12345",
    note: "the percent-encoded transaction-request form — same refusal",
  },
  // ── parseURL.test.ts valid cases, verbatim (the suite's recipient is valid base58).
  {
    source: SOLPARSE,
    input:
      "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=0.000000001&reference=82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny&label=Michael&message=Thanks%20for%20all%20the%20fish&memo=OrderId5678",
  },
  {
    source: SOLPARSE,
    input:
      "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=1.01&spl-token=82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny&label=Michael&message=Thanks%20for%20all%20the%20fish&memo=OrderId5678",
  },
  {
    source: SOLPARSE,
    input:
      "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?reference=82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny&label=Michael&message=Thanks%20for%20all%20the%20fish&memo=OrderId5678",
  },
  // ── parseURL.test.ts error cases, verbatim.
  {
    source: SOLPARSE,
    input: "X".repeat(2049),
    note: "the suite's length-invalid input carries no scheme we recognise",
  },
  { source: SOLPARSE, input: "eth:0xffff", note: "not a scheme we parse" },
  { source: SOLPARSE, input: "solana:0xffff", note: "an invalid recipient — malformed" },
  {
    source: SOLPARSE,
    input: "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=1milliondollars",
    note: "not a decimal — malformed",
  },
  {
    source: SOLPARSE,
    input: "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=-0.1",
    note: "a sign is not part of the amount grammar — malformed",
  },
  {
    source: SOLPARSE,
    input: "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=-100",
    note: "same sign refusal",
  },
  {
    source: SOLPARSE,
    input: "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=1&spl-token=0xffff",
    note: "an invalid mint — malformed",
  },
  {
    source: SOLPARSE,
    input: "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=1&reference=0xffff",
    note: "an invalid reference — malformed",
  },
  // ── encodeURL.test.ts outputs with the tests' literal values substituted.
  {
    source: SOLENC,
    input:
      "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa?amount=0.000000001&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&reference=9aE476sH92Vz7DMPyq5WLPkrKWivxeuTKEFKd2sZZcde&reference=2jDmYQMRCBnXUQeFRvQABcU6hLcvjVTdG7AoHravxWJX&label=label&message=message&memo=memo",
  },
  { source: SOLENC, input: "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa" },
  { source: SOLENC, input: "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa?amount=1" },
  {
    source: SOLENC,
    input:
      "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa?amount=1.01&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  },
  {
    source: SOLENC,
    input:
      "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa?amount=100000.123456&reference=9aE476sH92Vz7DMPyq5WLPkrKWivxeuTKEFKd2sZZcde",
  },
  {
    source: SOLENC,
    input: "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa?amount=1.99&label=label",
  },
  {
    source: SOLENC,
    input: "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa?amount=1&message=message",
  },
  {
    source: SOLENC,
    input: "solana:FnHyam9w4NZoWR6mKN1CuGBritdsEWZQa4Z4oawLZGxa?amount=100&memo=memo",
  },
  {
    source: SOLENC,
    input: "solana:https://example.com?label=label&message=message",
    note: "the transaction-request encoding — refused like the spec's",
  },
  {
    source: SOLENC,
    input: "solana:https%3A%2F%2Fexample.com%3Fquery%3Dparam?label=label&message=message",
    note: "same refusal",
  },
  // ── BIP-21 spec examples, verbatim — the spec's addresses are intentionally invalid.
  {
    source: BIP21SPEC,
    input: "bitcoin:175tWpb8K1S7NmH4Zx6rewF9WQrcZv245W",
    note: "the spec's example address fails base58check — malformed",
  },
  {
    source: BIP21SPEC,
    input: "bitcoin:175tWpb8K1S7NmH4Zx6rewF9WQrcZv245W?label=Luke-Jr",
    note: "same address verdict",
  },
  {
    source: BIP21SPEC,
    input: "bitcoin:175tWpb8K1S7NmH4Zx6rewF9WQrcZv245W?amount=20.3&label=Luke-Jr",
    note: "same address verdict",
  },
  {
    source: BIP21SPEC,
    input:
      "bitcoin:175tWpb8K1S7NmH4Zx6rewF9WQrcZv245W?amount=50&label=Luke-Jr&message=Donation%20for%20project%20xyz",
    note: "same address verdict",
  },
  {
    source: BIP21SPEC,
    input:
      "bitcoin:175tWpb8K1S7NmH4Zx6rewF9WQrcZv245W?req-somethingyoudontunderstand=50&req-somethingelseyoudontget=999",
    note: "same address verdict — the unknown req- keys would be a hard refusal per BIP-21 either way",
  },
  {
    source: BIP21SPEC,
    input:
      "bitcoin:175tWpb8K1S7NmH4Zx6rewF9WQrcZv245W?somethingyoudontunderstand=50&somethingelseyoudontget=999",
    note: "same address verdict",
  },
  // ── bip21 fixtures, verbatim — every valid and invalid entry that has a uri.
  { source: BIP21LIB, input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH" },
  {
    source: BIP21LIB,
    input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?",
    note: "non-compliant per the fixture, accepted — a trailing bare ? is no params, as in EIP-681 and tron",
  },
  {
    source: BIP21LIB,
    input: "bitcoin://1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH",
    note: "the fixture accepts the non-compliant bitcoin:// form; we follow the BIP-21 grammar — malformed",
  },
  { source: BIP21LIB, input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?label=Luke-Jr" },
  { source: BIP21LIB, input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=0" },
  {
    source: BIP21LIB,
    input: "bitcoin://1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=0",
    note: "bitcoin:// non-compliant — malformed",
  },
  {
    source: BIP21LIB,
    input: "bitCOIN:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=1",
    note: "the scheme is case-insensitive per BIP-21",
  },
  { source: BIP21LIB, input: "BITcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=1.00" },
  {
    source: BIP21LIB,
    input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=20.3&label=Luke-Jr",
  },
  {
    source: BIP21LIB,
    input:
      "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=50&label=Luke-Jr&message=Donation%20for%20project%20xyz",
  },
  {
    source: BIP21LIB,
    input: "BitCoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=1&custom=foobar",
    note: "unknown non-req keys are ignored per BIP-21",
  },
  {
    source: BIP21LIB,
    input:
      "BITCOIN:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=0.200000&r=https%3A%2F%2Fbitpay.com%2Fi%2Fxxxxxxxxxxxxxxxxxxxxxx",
    note: "the BIP-70 r key is an unknown non-req key — ignored",
  },
  {
    source: BIP21LIB,
    input:
      "bitcoin://1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=0.200000&r=https%3A%2F%2Fbitpay.com%2Fi%2Fxxxxxxxxxxxxxxxxxxxxxx",
    note: "bitcoin:// non-compliant — malformed",
  },
  {
    source: BIP21LIB,
    input: "other:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH",
    note: "not a scheme we parse — the fixture's valid entry is for the library's own scheme handling",
  },
  {
    source: BIP21LIB,
    input: "satoshi:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26XXXX",
    note: "the fixture's invalid entry — not a scheme we parse either way",
  },
  {
    source: BIP21LIB,
    input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=-1",
    note: "negative amounts are malformed",
  },
  { source: BIP21LIB, input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=-1.00" },
  { source: BIP21LIB, input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=two" },
  { source: BIP21LIB, input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=NaN" },
  { source: BIP21LIB, input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=Infinity" },
  // ── Edge `tron:` encoder outputs and refusals.
  { source: EDGE, input: `tron:${TRON_ADDR}` },
  { source: EDGE, input: `tron:${TRON_ADDR}?amount=1.5` },
  {
    source: EDGE,
    input: `tron:${TRON_ADDR}?amount=1.5&label=shop&message=thanks%20for%20the%20fish`,
  },
  {
    source: EDGE,
    input: `tron://${TRON_ADDR}`,
    note: "tron:// is not the de-facto form — malformed",
  },
  {
    source: EDGE,
    input: `tron:${TRON_ADDR}?memo=hi`,
    note: "Edge's encoder only writes amount/label/message — other keys are malformed",
  },
  {
    source: EDGE,
    input: `tron:${TRON_ADDR}?amount=1&amount=2`,
    note: "duplicate keys are malformed",
  },
  // ── engine cases: behaviour no source covers.
  {
    source: "engine — input cap",
    input: `ethereum:0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359?value=1${"0".repeat(3000)}`,
    note: "inputs longer than 2048 characters are malformed before parsing",
  },
  {
    source: "engine — ENS target",
    input: "ethereum:vitalik.eth",
  },
  {
    source: "engine — BIP-21 with a lightning leg, no Spark",
    input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=0.0001&lightning=lnbc1invalid",
    note: "without Spark the lightning leg is ignored — the on-chain transfer parses",
  },
  {
    source: "engine — BIP-21 with a lightning leg, with Spark",
    input: "bitcoin:1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH?amount=0.0001&lightning=lnbc1invalid",
    options: { spark: "mainnet" },
    note: "with Spark the lightning invoice is validated — this one is malformed bolt11",
  },
];

const EIP681_URL = "https://eips.ethereum.org/EIPS/eip-681";
const SOLANA_SPEC_URL =
  "https://github.com/solana-foundation/pay/blob/a5c1c831cfa6c67e312313f4fee8f3975fe5f355/typescript/packages/solana-pay/docs/src/SPEC.md";
const independentOptions = { bitcoin: BTC_MAINNET, now: NOW } as const;

/* Independent cases authored in the post-audit design: the expectation is what the quoted source
   itself describes, written here by hand rather than captured from parsePayment. */
const independentCases: ReadonlyArray<IndependentCase> = [
  {
    source: EIP681_URL,
    quote:
      "requesting 2.014 ETH to address `0xfb6916095ca1df60bb79Ce92ce3ea74c37c5d359` would look as follows",
    input: "ethereum:0xfb6916095ca1df60bb79Ce92ce3ea74c37c5d359?value=2.014e18",
    expect: {
      kind: "transfer",
      transfer: {
        format: "eip681",
        family: "evm",
        to: "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
        asset: { kind: "native" },
        amount: { kind: "base", value: { $bigint: "2014000000000000000" } },
      },
    },
    divergence: {
      expect: { kind: "invalid", reason: "malformed" },
      note: "the target mixes cases without its EIP-55 checksum (EIP-55 lists 0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359); a mistyped mixed-case address is refused, not guessed",
    },
  },
  {
    source: EIP681_URL,
    quote:
      "requesting a Unicorn to address `0x8e23ee67d1332ad560396262c48ffbb01f93d052` looks as follows",
    input:
      "ethereum:0x89205a3a3b2a69de6dbf7f01ed13b2108b2c43e7/transfer?address=0x8e23ee67d1332ad560396262c48ffbb01f93d052&uint256=1",
    expect: {
      kind: "transfer",
      transfer: {
        format: "eip681",
        family: "evm",
        to: "0x8e23Ee67d1332aD560396262C48ffbB01F93D052",
        asset: {
          kind: "token",
          address: "0x89205A3A3b2A69De6Dbf7f01ED13B2108B2c43e7",
        },
        amount: { kind: "base", value: { $bigint: "1" } },
      },
    },
  },
  {
    source: SOLANA_SPEC_URL,
    quote: "URL describing a transfer request for 1 SOL.",
    input:
      "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=1&label=Michael&message=Thanks%20for%20all%20the%20fish&memo=OrderId12345",
    expect: {
      kind: "transfer",
      transfer: {
        format: "solana-pay",
        family: "solana",
        to: "mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN",
        asset: { kind: "native" },
        amount: { kind: "decimal", value: "1" },
        label: "Michael",
        message: "Thanks for all the fish",
        memo: "OrderId12345",
      },
    },
  },
  {
    source: SOLANA_SPEC_URL,
    quote: "URL describing a transfer request for 0.01 USDC.",
    input:
      "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN?amount=0.01&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    expect: {
      kind: "transfer",
      transfer: {
        format: "solana-pay",
        family: "solana",
        to: "mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN",
        asset: {
          kind: "token",
          address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        },
        amount: { kind: "decimal", value: "0.01" },
      },
    },
  },
  {
    source: SOLANA_SPEC_URL,
    quote: "URL describing a transfer request for SOL. The user must be prompted for the amount.",
    input: "solana:mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN&label=Michael",
    expect: {
      kind: "transfer",
      transfer: {
        format: "solana-pay",
        family: "solana",
        to: "mvines9iiHiQTysrwkJjGf2gb9Ex9jXJX8ns3qwf2kN",
        asset: { kind: "native" },
        label: "Michael",
      },
    },
    divergence: {
      expect: { kind: "invalid", reason: "malformed" },
      note: "the example has no `?`, so under the URL grammar the recipient path is `mvines…&label=Michael`, not an address",
    },
  },
  {
    source: SOLANA_SPEC_URL,
    quote: "URL describing a transaction request.",
    input: "solana:https://example.com/solana-pay",
    expect: { kind: "unsupported", format: "solana-transaction-request" },
  },
  {
    source: SOLANA_SPEC_URL,
    quote: "URL describing a transaction request with query parameters.",
    input: "solana:https%3A%2F%2Fexample.com%2Fsolana-pay%3Forder%3D12345",
    expect: { kind: "unsupported", format: "solana-transaction-request" },
  },
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const serialize = (value: unknown): unknown => {
  if (typeof value === "bigint") {
    return { $bigint: value.toString(10) };
  }
  if (Array.isArray(value)) {
    return value.map(serialize);
  }
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialize(v)]));
  }
  return value;
};

const generated = cases.map((c) => {
  type Options = { spark?: SparkNetwork; bitcoin: string; now: number };
  const parseOptions: Options = { bitcoin: BTC_MAINNET, now: NOW };
  const spark = c.options?.spark;
  if (spark !== undefined) {
    parseOptions.spark = spark;
  }
  const entry: {
    origin: "generated";
    source: string;
    input: string;
    options: Options;
    note?: string;
    expect: unknown;
  } = {
    origin: "generated",
    source: c.source,
    input: c.input,
    options: parseOptions,
    expect: serialize(parsePayment(c.input, parseOptions)),
  };
  if (c.note !== undefined) {
    entry.note = c.note;
  }
  return entry;
});

const independent = independentCases.map((c) => ({
  origin: "independent" as const,
  source: c.source,
  quote: c.quote,
  input: c.input,
  options: independentOptions,
  divergence: c.divergence,
  expect: c.expect,
}));

const out = [...generated, ...independent];

const file = resolve(import.meta.dirname, "../../../vectors/payments/uris.json");
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
console.log(`wrote ${String(out.length)} cases`);

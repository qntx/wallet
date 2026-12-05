import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { encodeSparkAddress } from "@qntx/spark";
import type { SparkNetwork } from "@qntx/spark";
import { encodeLnurl, lightningAddressUrl } from "@qntx/spark/lnurl";
import type { LnurlPayRequest, LnurlWithdrawRequest } from "@qntx/spark/lnurl";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import { PaymentError } from "../src/payments/errors.ts";
import { parsePayment } from "../src/payments/parse.ts";
import type { PaymentOption, PaymentParse } from "../src/payments/parse.ts";
import { preparePay, withdrawLnurl } from "../src/payments/pay.ts";
import type { PayContext, PayParams } from "../src/payments/pay.ts";
import { resolvePayment } from "../src/payments/resolve.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { SparkControllerError } from "../src/spark/errors.ts";
import { sparkTransferId } from "../src/spark/keys.ts";
import { SPARK_L1_NETWORK } from "../src/spark/l1.ts";
import { encodeTestBolt11 } from "./support/bolt11.ts";
import { mulberry32 } from "./support/mulberry32.ts";

type TestContext = PayContext & { readonly spark: SparkController };

/** Prepare, then execute with the given factor — what the request pipeline does around approval. */
const pay = async (
  ctx: TestContext,
  params: PayParams & { readonly verify: unknown },
): Promise<unknown> => {
  const { verify, ...rest } = params;
  const action = await preparePay(ctx, rest);
  return action.execute(ctx.spark, verify as never, () => undefined);
};

const NOW = 1_800_000_000_000;
const SECRET = new Uint8Array(32).fill(7);
const PUBKEY = secp256k1.getPublicKey(new Uint8Array(32).fill(9), true);
const PAYMENT_HASH = new Uint8Array(32).fill(3);

const REGTEST = {
  spark: "regtest" as SparkNetwork,
  bitcoin: SPARK_L1_NETWORK["regtest" as SparkNetwork] ?? "",
  now: NOW,
};
const MAINNET = {
  spark: "mainnet" as SparkNetwork,
  bitcoin: SPARK_L1_NETWORK["mainnet" as SparkNetwork] ?? "",
  now: NOW,
};

const REGTEST_SPARK_ADDRESS = encodeSparkAddress({
  network: "regtest",
  identityPublicKey: PUBKEY,
});
const MAINNET_SPARK_ADDRESS = encodeSparkAddress({
  network: "mainnet",
  identityPublicKey: PUBKEY,
});

type Bolt11Options = Omit<Parameters<typeof encodeTestBolt11>[0], "paymentHash" | "secretKey">;
const bolt11 = (opts: Bolt11Options): string =>
  encodeTestBolt11({ ...opts, paymentHash: PAYMENT_HASH, secretKey: SECRET });

const REGTEST_BOLT11 = bolt11({ network: "regtest", amountMsat: 21_000n, timestamp: NOW / 1000 });
const MAINNET_BOLT11 = bolt11({ network: "mainnet", amountMsat: 21_000n, timestamp: NOW / 1000 });

const MAINNET_P2PKH = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
const REGTEST_P2TR = "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz";
const MAINNET_P2TR = "bc1pmfr3p9j00pfxjh0zmgp99y8zftmd3s5pmedqhyptwy6lm87hf5sspknck9";

function options(parse: PaymentParse): ReadonlyArray<PaymentOption> {
  return requestOf(parse).options;
}

/** Narrows a parse to `request` — throws (fails the test) otherwise. */
function requestOf(parse: PaymentParse) {
  if (parse.kind !== "request") {
    throw new Error(`expected request, got ${JSON.stringify(parse)}`);
  }
  return parse.request;
}

describe("parsePayment", () => {
  it("parses a bare spark address", () => {
    const result = parsePayment(REGTEST_SPARK_ADDRESS, REGTEST);
    const opts = options(result);
    expect(opts).toStrictEqual([{ kind: "spark", address: REGTEST_SPARK_ADDRESS }]);
  });

  it("rejects a spark address on the wrong network", () => {
    expect(parsePayment(MAINNET_SPARK_ADDRESS, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "network",
    });
    expect(parsePayment(REGTEST_SPARK_ADDRESS, MAINNET)).toStrictEqual({
      kind: "invalid",
      reason: "network",
    });
  });

  it("parses a bare bolt11 with amount", () => {
    const result = parsePayment(REGTEST_BOLT11, REGTEST);
    const opts = options(result);
    expect(opts).toHaveLength(1);
    expect(opts[0]).toMatchObject({
      kind: "lightning",
      invoice: REGTEST_BOLT11,
      amountSats: 21,
      paymentHash: bytesToHex(PAYMENT_HASH),
    });
  });

  it("accepts the lightning: prefix", () => {
    const result = parsePayment(`lightning:${REGTEST_BOLT11}`, REGTEST);
    expect(result.kind).toBe("request");
  });

  it("rejects a bolt11 for the wrong network", () => {
    expect(parsePayment(MAINNET_BOLT11, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "network",
    });
  });

  it("rejects an expired bolt11", () => {
    const expired = bolt11({ network: "regtest", timestamp: NOW / 1000 - 90_000 });
    expect(parsePayment(expired, REGTEST)).toStrictEqual({ kind: "invalid", reason: "expired" });
  });

  it("rejects a bolt11 expiring within 60 seconds", () => {
    const soon = bolt11({
      network: "regtest",
      timestamp: NOW / 1000 - 3550,
      expirySeconds: 3600,
    });
    expect(parsePayment(soon, REGTEST)).toStrictEqual({ kind: "invalid", reason: "expired" });
  });

  it("parses a bare bitcoin address", () => {
    const result = parsePayment(REGTEST_P2TR, REGTEST);
    expect(options(result)).toStrictEqual([
      {
        kind: "bitcoin",
        address: REGTEST_P2TR,
        network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
      },
    ]);
  });

  it("rejects a bitcoin address on the wrong network", () => {
    expect(parsePayment(MAINNET_P2TR, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "network",
    });
    expect(parsePayment(REGTEST_P2TR, MAINNET)).toStrictEqual({
      kind: "invalid",
      reason: "network",
    });
    expect(parsePayment(MAINNET_P2PKH, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "network",
    });
  });

  it("parses BIP-21 with address and amount", () => {
    const uri = `bitcoin:${REGTEST_P2TR}?amount=0.001&label=Luke-Jr&message=Donation%20xyz`;
    const request = requestOf(parsePayment(uri, REGTEST));
    expect(request.amountSats).toBe(100_000);
    expect(request.label).toBe("Luke-Jr");
    expect(request.message).toBe("Donation xyz");
    expect(request.options.at(-1)).toStrictEqual({
      kind: "bitcoin",
      address: REGTEST_P2TR,
      network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
    });
  });

  it("accepts a case-insensitive BITCOIN: scheme", () => {
    const result = parsePayment(`BITCOIN:${REGTEST_P2TR}?amount=1`, REGTEST);
    expect(result.kind).toBe("request");
  });

  it("orders BIP-21 options spark → lightning → bitcoin", () => {
    const uri = `bitcoin:${REGTEST_P2TR}?spark=${REGTEST_SPARK_ADDRESS}&lightning=${REGTEST_BOLT11}`;
    const request = requestOf(parsePayment(uri, REGTEST));
    expect(request.options.map((o) => o.kind)).toStrictEqual(["spark", "lightning", "bitcoin"]);
  });

  it("rejects BIP-21 duplicate params and unknown req- params", () => {
    expect(parsePayment(`bitcoin:${REGTEST_P2TR}?amount=1&amount=2`, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "malformed",
    });
    expect(parsePayment(`bitcoin:${REGTEST_P2TR}?req-unknown=1`, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "malformed",
    });
  });

  it("rejects a BIP-21 amount with >8 decimals", () => {
    expect(parsePayment(`bitcoin:${REGTEST_P2TR}?amount=1.123456789`, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "malformed",
    });
  });

  it("rejects a BIP-21 amount that mismatches the bolt11 amount", () => {
    const uri = `bitcoin:${REGTEST_P2TR}?amount=0.5&lightning=${REGTEST_BOLT11}`;
    expect(parsePayment(uri, REGTEST)).toStrictEqual({
      kind: "invalid",
      reason: "amount-mismatch",
    });
  });

  it("accepts a matching BIP-21 amount and bolt11", () => {
    const uri = `bitcoin:${REGTEST_P2TR}?amount=0.00000021&lightning=${REGTEST_BOLT11}`;
    const request = requestOf(parsePayment(uri, REGTEST));
    expect(request.amountSats).toBe(21);
  });

  it("reports bolt12-only BIP-21 as unsupported", () => {
    const result = parsePayment(`bitcoin:?lno=lno1qcp4256ypg`, REGTEST);
    expect(result).toStrictEqual({ kind: "unsupported", format: "bolt12" });
  });

  it("reports silent-payment-only BIP-21 as unsupported", () => {
    const result = parsePayment(`bitcoin:?sp=sp1qqgste7k9hx0q8`, REGTEST);
    expect(result).toStrictEqual({ kind: "unsupported", format: "silent-payment" });
  });

  it("parses a spark invoice address into a spark-invoice option", () => {
    const invoice = encodeSparkAddress({
      network: "regtest",
      identityPublicKey: PUBKEY,
      invoice: {
        version: 1,
        id: "01936f00-0000-7000-8000-000000000001",
        payment: { type: "sats", amount: 500 },
        memo: "for coffee",
      },
    });
    const result = parsePayment(invoice, REGTEST);
    const opts = options(result);
    expect(opts).toStrictEqual([
      {
        kind: "spark-invoice",
        invoice,
        amountSats: 500,
        memo: "for coffee",
      },
    ]);
  });

  it("reports a spark token invoice as unsupported", () => {
    const invoice = encodeSparkAddress({
      network: "regtest",
      identityPublicKey: PUBKEY,
      invoice: {
        version: 1,
        id: "01936f00-0000-7000-8000-000000000002",
        payment: { type: "tokens", amount: new Uint8Array([0, 1]) },
      },
    });
    expect(parsePayment(invoice, REGTEST)).toStrictEqual({
      kind: "unsupported",
      format: "spark-token-invoice",
    });
  });

  it("reports an expired spark invoice", () => {
    const invoice = encodeSparkAddress({
      network: "regtest",
      identityPublicKey: PUBKEY,
      invoice: {
        version: 1,
        id: "01936f00-0000-7000-8000-000000000003",
        payment: { type: "sats", amount: 500 },
        expiresAt: NOW - 1,
      },
    });
    expect(parsePayment(invoice, REGTEST)).toStrictEqual({ kind: "invalid", reason: "expired" });
  });

  it("decodes a bech32 LNURL into an lnurl result", () => {
    const url = "https://service.io/api/lnurl-pay?tag=payRequest";
    const result = parsePayment(encodeLnurl(url), REGTEST);
    expect(result).toStrictEqual({ kind: "lnurl", url });
  });

  it("maps lnurlp:// and lnurlw:// to https urls", () => {
    const pay = parsePayment("lnurlp://service.io/api?tag=payRequest", REGTEST);
    expect(pay).toStrictEqual({ kind: "lnurl", url: "https://service.io/api?tag=payRequest" });
    const withdraw = parsePayment("lnurlw://service.io/api?tag=withdrawRequest", REGTEST);
    expect(withdraw).toStrictEqual({
      kind: "lnurl",
      url: "https://service.io/api?tag=withdrawRequest",
    });
  });

  it("rejects lnurl login endpoints as unsupported auth", () => {
    const keyauth = parsePayment("keyauth://auth.example/login?tag=login", REGTEST);
    expect(keyauth).toStrictEqual({ kind: "unsupported", format: "lnurl-auth" });
    const loginLnurl = parsePayment(
      encodeLnurl("https://auth.example/login?tag=login&k1=00"),
      REGTEST,
    );
    expect(loginLnurl).toStrictEqual({ kind: "unsupported", format: "lnurl-auth" });
  });

  it("maps a lightning address to an lnurl result with the address attached", () => {
    const result = parsePayment("satoshi@wallet.example", REGTEST);
    expect(result).toStrictEqual({
      kind: "lnurl",
      url: lightningAddressUrl("satoshi@wallet.example"),
      address: "satoshi@wallet.example",
    });
  });

  it("reports nostr+walletconnect as unsupported", () => {
    const result = parsePayment(
      "nostr+walletconnect://abcdef?relay=wss://relay.example&secret=00",
      REGTEST,
    );
    expect(result).toStrictEqual({ kind: "unsupported", format: "nostr-wallet-connect" });
  });

  it("recognises a WalletConnect v2 pairing URI", () => {
    const uri = `wc:${"ab".repeat(32)}@2?relay-protocol=irn&symKey=${"cd".repeat(32)}`;
    expect(parsePayment(uri, MAINNET)).toStrictEqual({ kind: "walletconnect", uri });
  });

  it("a v1 wc: URI keeps its old verdict", () => {
    const uri = `wc:${"ab".repeat(32)}@1?bridge=https%3A%2F%2Fbridge.example&key=${"cd".repeat(32)}`;
    expect(parsePayment(uri, MAINNET)).toStrictEqual({ kind: "unrecognized" });
  });

  it("returns unrecognized for garbage", () => {
    expect(parsePayment("hello world", REGTEST)).toStrictEqual({ kind: "unrecognized" });
    expect(parsePayment("lnbc1notaninvoice", REGTEST)).toStrictEqual({ kind: "unrecognized" });
    expect(parsePayment("", REGTEST)).toStrictEqual({ kind: "unrecognized" });
  });
});

describe("parsePayment fuzz", () => {
  const alphabet =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:/?&=@.%+-_#![]()";

  it("never throws on random strings", () => {
    const rand = mulberry32(0xdeadbeef);
    for (let i = 0; i < 500; i++) {
      const length = Math.floor(rand() * 200);
      let input = "";
      for (let j = 0; j < length; j++) {
        input += alphabet[Math.floor(rand() * alphabet.length)];
      }
      const result = parsePayment(input, REGTEST);
      expect(["request", "lnurl", "unsupported", "invalid", "unrecognized"]).toContain(result.kind);
    }
  });

  it("never throws on mutations of valid inputs", () => {
    const rand = mulberry32(0x1234);
    const seeds = [
      REGTEST_BOLT11,
      REGTEST_SPARK_ADDRESS,
      `bitcoin:${REGTEST_P2TR}?amount=0.001&label=x`,
      encodeLnurl("https://service.io/api?tag=payRequest"),
      "satoshi@wallet.example",
      REGTEST_P2TR,
    ];
    for (const seed of seeds) {
      for (let i = 0; i < 200; i++) {
        const chars = seed.split("");
        const position = Math.floor(rand() * chars.length);
        chars[position] = alphabet[Math.floor(rand() * alphabet.length)]!;
        const result = parsePayment(chars.join(""), REGTEST);
        expect(["request", "lnurl", "unsupported", "invalid", "unrecognized"]).toContain(
          result.kind,
        );
      }
    }
  });
});

const REF: SparkAccountRef = {
  walletId: "w",
  groupIndex: 0,
  network: "regtest",
};

const VERIFY = { kind: "password", password: "pw" } as never;

const PAY_REQUEST: LnurlPayRequest = {
  tag: "payRequest",
  callback: "https://service.io/invoice",
  minSendableMsat: 1000,
  maxSendableMsat: 100_000,
  metadata: "[]",
  description: "desc",
  commentAllowed: 255,
  allowsNostr: false,
};

const WITHDRAW_REQUEST: LnurlWithdrawRequest = {
  tag: "withdrawRequest",
  callback: "https://service.io/withdraw",
  k1: "k1",
  defaultDescription: "withdraw",
  minWithdrawableMsat: 1000,
  maxWithdrawableMsat: 100_000,
};

const CTX_ID = "req-test";

describe("resolvePayment", () => {
  const input = "lnurlp://service.io/api";
  const body = {
    tag: "payRequest",
    callback: "https://service.io/invoice",
    minSendable: 1000,
    maxSendable: 100_000,
    metadata: '[["text/plain","desc"]]',
  };
  const resolveOptions = { ...REGTEST, fetch: globalThis.fetch };

  it("resolves an lnurl endpoint without a caller signal", async () => {
    const fetch = (async () => {
      await Promise.resolve();
      return Response.json(body);
    }) as typeof globalThis.fetch;
    const resolved = await resolvePayment(input, { ...resolveOptions, fetch });
    expect(resolved).toMatchObject({
      kind: "request",
      request: { options: [{ kind: "lnurl-pay" }] },
    });
  });

  it("rejects with the abort reason before fetching when the signal is already aborted", async () => {
    const reason = new Error("cancelled");
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      await Promise.resolve();
      return Response.json(body);
    }) as typeof globalThis.fetch;
    await expect(
      resolvePayment(input, { ...resolveOptions, fetch, signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(calls).toBe(0);
  });

  it("rejects with the abort reason when the caller aborts mid-fetch", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    let fired = false;
    const fetch = (async (_input: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      // oxlint-disable-next-line vitest/no-conditional-in-test -- the mock asserts the combined signal exists.
      if (signal === undefined || signal === null) {
        throw new Error("missing signal");
      }
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => {
          fired = true;
          expect(signal.reason).toBe(reason);
          reject(reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        queueMicrotask(() => controller.abort(reason));
      });
    }) as typeof globalThis.fetch;
    await expect(
      resolvePayment(input, { ...resolveOptions, fetch, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(fired).toBe(true);
  });

  it("maps a network failure without a caller signal to PaymentError network", async () => {
    const fetch = (async () => {
      await Promise.resolve();
      throw new Error("offline");
    }) as typeof globalThis.fetch;
    await expect(resolvePayment(input, { ...resolveOptions, fetch })).rejects.toMatchObject({
      category: "network",
    });
  });
});

describe("payments.pay", () => {
  function context(opts: { readonly exitFeeSats?: number } = {}) {
    const calls: Array<{ method: string; params: unknown }> = [];
    const spark = {
      quoteExit: async (_ref: unknown, params: { amountSats: number }) => {
        calls.push({ method: "quoteExit", params });
        const feeSats = opts.exitFeeSats ?? 1;
        return Promise.resolve({ feeSats, exitSats: params.amountSats + feeSats });
      },
      send: async (_ref: unknown, params: unknown) => {
        calls.push({ method: "send", params });
        await Promise.resolve();
        return {};
      },
      paySparkInvoice: async (_ref: unknown, params: unknown) => {
        calls.push({ method: "paySparkInvoice", params });
        await Promise.resolve();
        return {};
      },
      payInvoice: async (_ref: unknown, params: unknown) => {
        calls.push({ method: "payInvoice", params });
        await Promise.resolve();
        return {};
      },
      createInvoice: async (_ref: unknown, params: unknown) => {
        calls.push({ method: "createInvoice", params });
        await Promise.resolve();
        return { invoice: "lnbcrt1stub" };
      },
      withdraw: async (_ref: unknown, params: unknown) => {
        calls.push({ method: "withdraw", params });
        await Promise.resolve();
        return {};
      },
      sendToken: async (_ref: unknown, params: unknown) => {
        calls.push({ method: "sendToken", params });
        await Promise.resolve();
        return "tok-hash";
      },
    } as unknown as SparkController;
    const fetchCalls: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchCalls.push(url);
      await Promise.resolve();
      if (url.includes("invoice")) {
        // requestInvoice verifies amount, network, and h = sha256(raw metadata).
        const amountMsat = BigInt(new URL(url).searchParams.get("amount") ?? "0");
        const invoice = bolt11({
          network: "regtest",
          amountMsat,
          descriptionHash: sha256(utf8ToBytes(PAY_REQUEST.metadata)),
          timestamp: Math.floor(NOW / 1000),
        });
        return Response.json({ pr: invoice, routes: [] }, { status: 200 });
      }
      return Response.json({ status: "OK" }, { status: 200 });
    }) as typeof globalThis.fetch;
    const ctx: TestContext = { spark, fetch, now: () => NOW, requestId: CTX_ID };
    return { ctx, calls, fetchCalls };
  }

  it("spark requires an amount", async () => {
    const { ctx } = context();
    await expect(
      pay(ctx, { account: REF, option: { kind: "spark", address: "spark1x" }, verify: VERIFY }),
    ).rejects.toThrow(PaymentError);
  });

  it("spark sends with the supplied amount", async () => {
    const { ctx, calls } = context();
    await pay(ctx, {
      account: REF,
      option: { kind: "spark", address: "spark1x" },
      amountSats: 42,
      verify: VERIFY,
    });
    expect(calls[0]).toStrictEqual({
      method: "send",
      params: {
        receiver: "spark1x",
        amountSats: 42,
        transferId: sparkTransferId(CTX_ID, NOW),
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
  });

  it("a spark token payment prepares the token display and sends it", async () => {
    const { ctx, calls } = context();
    const address = encodeSparkAddress({ network: "regtest", identityPublicKey: PUBKEY });
    const action = await preparePay(ctx, {
      account: REF,
      option: { kind: "spark", address },
      token: { identifier: "btknrt1token", amount: 123n },
    });
    expect(action.display).toStrictEqual({
      family: "spark",
      network: "regtest",
      kind: "token",
      tokenIdentifier: "btknrt1token",
      amount: "123",
      receiver: address,
    });
    const result = await action.execute(ctx.spark, VERIFY, () => undefined);
    expect(result).toStrictEqual({ kind: "token", transactionHash: "tok-hash" });
    expect(calls[0]).toStrictEqual({
      method: "sendToken",
      params: {
        receiver: address,
        tokenIdentifier: "btknrt1token",
        amount: 123n,
        transferId: sparkTransferId(CTX_ID, NOW),
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
  });

  it("a token send with a lost response ends pending with its open record", async () => {
    const { ctx } = context();
    const record = {
      id: sparkTransferId(CTX_ID, NOW),
      kind: "token",
      state: "unknown",
      receiver: "spark1x",
      amount: "5",
      tokenIdentifier: "btknrt1token",
      inputOutputIds: ["a:0", "b:1"],
      submittedAt: NOW,
    } as const;
    ctx.spark.sendToken = async (_ref, params) =>
      Promise.reject(
        new SparkControllerError("unknown", "token transfer outcome unknown", undefined, {
          ...record,
          id: params.transferId,
        }),
      );
    const result = await pay(ctx, {
      account: REF,
      option: { kind: "spark", address: "spark1x" },
      token: { identifier: "btknrt1token", amount: 5n },
      verify: VERIFY,
    });
    expect(result).toStrictEqual({ kind: "pending", payment: record });
  });

  const tokenCombos: ReadonlyArray<readonly [string, Omit<PayParams, "account">]> = [
    [
      "a non-spark option",
      {
        option: {
          kind: "bitcoin",
          address: REGTEST_P2TR,
          network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
        },
        token: { identifier: "btknrt1t", amount: 5n },
      },
    ],
    [
      "an amountSats field",
      {
        option: { kind: "spark", address: "spark1x" },
        amountSats: 10,
        token: { identifier: "btknrt1t", amount: 5n },
      },
    ],
  ];

  it.each(tokenCombos)("a token payment with %s is invalid-input", async (_name, params) => {
    const { ctx } = context();
    await expect(pay(ctx, { account: REF, verify: VERIFY, ...params })).rejects.toMatchObject({
      category: "invalid-input",
    });
  });

  it("spark-invoice delegates to paySparkInvoice", async () => {
    const { ctx, calls } = context();
    const invoice = encodeSparkAddress({
      network: "regtest",
      identityPublicKey: PUBKEY,
      invoice: {
        version: 1,
        id: "01936f00-0000-7000-8000-000000000001",
        payment: { type: "sats" },
      },
    });
    await pay(ctx, {
      account: REF,
      option: { kind: "spark-invoice", invoice },
      amountSats: 7,
      verify: VERIFY,
    });
    expect(calls[0]).toStrictEqual({
      method: "paySparkInvoice",
      params: {
        invoice,
        amountSats: 7,
        transferId: sparkTransferId(CTX_ID, NOW),
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
  });

  it("lightning requires maxFeeSats and pays", async () => {
    const { ctx, calls } = context();
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "lightning",
          invoice: REGTEST_BOLT11,
          amountSats: 5,
          paymentHash: "h",
          expiresAt: NOW + 120_000,
        },
        verify: VERIFY,
      }),
    ).rejects.toThrow(PaymentError);
    expect(calls).toHaveLength(0);

    await pay(ctx, {
      account: REF,
      option: {
        kind: "lightning",
        invoice: REGTEST_BOLT11,
        amountSats: 5,
        paymentHash: "h",
        expiresAt: NOW + 120_000,
      },
      maxFeeSats: 3,
      verify: VERIFY,
    });
    // the declared option amount is not forwarded — the kernel derives it from the invoice.
    expect(calls[0]).toStrictEqual({
      method: "payInvoice",
      params: {
        invoice: REGTEST_BOLT11,
        maxFeeSats: 3,
        transferId: sparkTransferId(CTX_ID, NOW),
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
  });

  it("lnurl-pay validates the amount range before requesting an invoice", async () => {
    const { ctx, calls } = context();
    await expect(
      pay(ctx, {
        account: REF,
        option: { kind: "lnurl-pay", request: PAY_REQUEST },
        amountSats: 200,
        maxFeeSats: 1,
        verify: VERIFY,
      }),
    ).rejects.toThrow(/outside the service's range/);
    expect(calls).toHaveLength(0);
  });

  it("lnurl-pay rejects a comment when the service allows none", async () => {
    const { ctx, calls } = context();
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "lnurl-pay",
          request: { ...PAY_REQUEST, commentAllowed: 0 },
        },
        amountSats: 10,
        comment: "hi",
        maxFeeSats: 1,
        verify: VERIFY,
      }),
    ).rejects.toThrow(/comments not accepted/);
    expect(calls).toHaveLength(0);
  });

  it("lnurl-pay requests the invoice then pays it", async () => {
    const { ctx, calls, fetchCalls } = context();
    await pay(ctx, {
      account: REF,
      option: { kind: "lnurl-pay", request: PAY_REQUEST },
      amountSats: 10,
      comment: "hi",
      maxFeeSats: 1,
      verify: VERIFY,
    });
    expect(fetchCalls[0]).toContain("https://service.io/invoice");
    expect(calls.at(-1)).toMatchObject({ method: "payInvoice" });
  });

  it("lnurl-withdraw creates an invoice and submits — never approving", async () => {
    const { ctx, calls, fetchCalls } = context();
    await withdrawLnurl(ctx, {
      account: REF,
      option: { kind: "lnurl-withdraw", request: WITHDRAW_REQUEST },
      amountSats: 50,
    });
    expect(calls.map((c) => c.method)).toStrictEqual(["createInvoice"]);
    expect(fetchCalls[0]).toContain("https://service.io/withdraw");
    expect(calls[0]?.params).toMatchObject({
      amountSats: 50,
      memo: "withdraw",
    });
  });

  it("lnurl-withdraw rejects an out-of-range amount", async () => {
    const { ctx, calls } = context();
    await expect(
      withdrawLnurl(ctx, {
        account: REF,
        option: { kind: "lnurl-withdraw", request: WITHDRAW_REQUEST },
        amountSats: 500,
      }),
    ).rejects.toThrow(/outside the service's range/);
    expect(calls).toHaveLength(0);
  });

  /** The controller's unknown outcome: the open record under the transfer id it was given. */
  const lost = (transferId: string): SparkControllerError =>
    new SparkControllerError("unknown", "payment outcome unknown", undefined, {
      id: transferId,
      kind: "transfer",
      state: "unknown",
      receiver: "r",
      amount: "1",
      submittedAt: NOW,
    });
  const SATS_SPARK_INVOICE = encodeSparkAddress({
    network: "regtest",
    identityPublicKey: PUBKEY,
    invoice: {
      version: 1,
      id: "01936f00-0000-7000-8000-000000000001",
      payment: { type: "sats" },
    },
  });

  it.each([
    {
      name: "spark",
      method: "send",
      params: { option: { kind: "spark", address: "spark1x" }, amountSats: 42 },
    },
    {
      name: "spark-invoice",
      method: "paySparkInvoice",
      params: {
        option: { kind: "spark-invoice", invoice: SATS_SPARK_INVOICE, amountSats: 7 },
        amountSats: 7,
      },
    },
    {
      name: "lightning",
      method: "payInvoice",
      params: {
        option: {
          kind: "lightning",
          invoice: REGTEST_BOLT11,
          amountSats: 5,
          paymentHash: "h",
          expiresAt: NOW + 120_000,
        },
        maxFeeSats: 3,
      },
    },
    {
      name: "bitcoin",
      method: "withdraw",
      params: {
        option: {
          kind: "bitcoin",
          address: REGTEST_P2TR,
          network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
        },
        amountSats: 10,
        maxFeeSats: 1,
      },
    },
  ] satisfies ReadonlyArray<{
    name: string;
    method: string;
    params: Omit<PayParams, "account">;
  }>)(
    "a lost $name commit response reports the payment pending, not failed",
    async ({ method, params }) => {
      const spark = {
        quoteExit: async () => Promise.resolve({ feeSats: 1, exitSats: 11 }),
        [method]: async (_ref: unknown, sent: { transferId: string }) =>
          Promise.reject(lost(sent.transferId)),
      } as unknown as SparkController;
      const ctx: TestContext = {
        spark,
        fetch: async () => {
          await Promise.resolve();
          return Response.json({});
        },
        now: () => NOW,
        requestId: CTX_ID,
      };
      await expect(pay(ctx, { account: REF, ...params, verify: VERIFY })).resolves.toStrictEqual({
        kind: "pending",
        payment: {
          id: sparkTransferId(CTX_ID, NOW),
          kind: "transfer",
          state: "unknown",
          receiver: "r",
          amount: "1",
          submittedAt: NOW,
        },
      });
    },
  );

  it("bitcoin requires a fee cap", async () => {
    const { ctx } = context();
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "bitcoin",
          address: REGTEST_P2TR,
          network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
        },
        amountSats: 10,
        verify: VERIFY,
      }),
    ).rejects.toMatchObject({ category: "invalid-input" });
  });

  it("bitcoin refuses a quoted fee above the cap before any approval", async () => {
    // The audit scenario: a 99 000-sat quote on a 100 000-sat payment capped at 1 000 — the
    // prepare-time quote refuses it and no withdrawal is ever approved.
    const { ctx, calls } = context({ exitFeeSats: 99_000 });
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "bitcoin",
          address: REGTEST_P2TR,
          network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
        },
        amountSats: 100_000,
        maxFeeSats: 1000,
        verify: VERIFY,
      }),
    ).rejects.toMatchObject({ category: "rejected" });
    expect(calls.map((c) => c.method)).not.toContain("withdraw");
  });

  it("bitcoin displays the arriving amount, the quoted fee and the cap", async () => {
    const { ctx } = context();
    const action = await preparePay(ctx, {
      account: REF,
      option: {
        kind: "bitcoin",
        address: REGTEST_P2TR,
        network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
      },
      amountSats: 10,
      maxFeeSats: 2,
    });
    expect(action.display).toStrictEqual({
      family: "spark",
      network: "regtest",
      kind: "exit",
      amountSats: 10,
      feeSats: 1,
      maxFeeSats: 2,
      receiver: REGTEST_P2TR,
    });
    expect(action.checks).toStrictEqual([]);
  });

  it("bitcoin delegates to withdraw", async () => {
    const { ctx, calls } = context();
    await pay(ctx, {
      account: REF,
      option: {
        kind: "bitcoin",
        address: REGTEST_P2TR,
        network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
      },
      amountSats: 10,
      maxFeeSats: 1,
      verify: VERIFY,
    });
    expect(calls).toContainEqual({
      method: "withdraw",
      params: {
        address: REGTEST_P2TR,
        amountSats: 10,
        maxFeeSats: 1,
        speed: "MEDIUM",
        transferId: sparkTransferId(CTX_ID, NOW),
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
  });
});

describe("review fixes", () => {
  it("a lightning address starting with 'lno' is not bolt12", () => {
    const result = parsePayment("lnolan@getalby.com", REGTEST);
    expect(result).toStrictEqual({
      kind: "lnurl",
      url: lightningAddressUrl("lnolan@getalby.com"),
      address: "lnolan@getalby.com",
    });
  });

  it("a real bolt12 offer is unsupported", () => {
    expect(parsePayment("lno1qcp4256ypgq2y4k8d8", REGTEST)).toStrictEqual({
      kind: "unsupported",
      format: "bolt12",
    });
  });

  it("lnurlp:// maps .onion hosts to http and others to https", () => {
    expect(parsePayment("lnurlp://service.io/api?tag=payRequest", REGTEST)).toStrictEqual({
      kind: "lnurl",
      url: "https://service.io/api?tag=payRequest",
    });
    expect(
      parsePayment("lnurlp://abcdwxyz1234567890.onion/api?tag=payRequest", REGTEST),
    ).toStrictEqual({
      kind: "lnurl",
      url: "http://abcdwxyz1234567890.onion/api?tag=payRequest",
    });
    expect(
      parsePayment("lnurlw://abcdef0123456789.onion/api?tag=withdrawRequest", REGTEST),
    ).toStrictEqual({
      kind: "lnurl",
      url: "http://abcdef0123456789.onion/api?tag=withdrawRequest",
    });
  });

  it("lightning rejects a caller amount conflicting with a fixed invoice", async () => {
    const spark = {
      payInvoice: () => {
        throw new Error("should not reach payInvoice");
      },
    } as unknown as SparkController;
    const ctx: TestContext = {
      spark,
      fetch: async () => {
        await Promise.resolve();
        return Response.json({});
      },
      now: () => NOW,
      requestId: CTX_ID,
    };
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "lightning",
          invoice: REGTEST_BOLT11,
          amountSats: 5,
          paymentHash: "h",
          expiresAt: NOW + 120_000,
        },
        amountSats: 7,
        maxFeeSats: 3,
        verify: VERIFY,
      }),
    ).rejects.toThrow(/conflicts with the invoice amount/);
  });

  it("lightning re-checks expiry at pay time", async () => {
    const spark = {
      payInvoice: () => {
        throw new Error("should not reach payInvoice");
      },
    } as unknown as SparkController;
    const ctx: TestContext = {
      spark,
      fetch: async () => {
        await Promise.resolve();
        return Response.json({});
      },
      now: () => NOW,
      requestId: CTX_ID,
    };
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "lightning",
          invoice: REGTEST_BOLT11,
          amountSats: 5,
          paymentHash: "h",
          expiresAt: NOW + 30_000,
        },
        maxFeeSats: 3,
        verify: VERIFY,
      }),
    ).rejects.toThrow(/expired/);
  });

  it("spark-invoice re-checks expiry at pay time", async () => {
    const spark = {
      paySparkInvoice: () => {
        throw new Error("should not reach paySparkInvoice");
      },
    } as unknown as SparkController;
    const ctx: TestContext = {
      spark,
      fetch: async () => {
        await Promise.resolve();
        return Response.json({});
      },
      now: () => NOW,
      requestId: CTX_ID,
    };
    await expect(
      pay(ctx, {
        account: REF,
        option: { kind: "spark-invoice", invoice: "spark1inv", amountSats: 5, expiresAt: NOW - 1 },
        verify: VERIFY,
      }),
    ).rejects.toThrow(/expired/);
  });

  it("spark-invoice rejects a caller amount conflicting with a fixed invoice", async () => {
    const spark = {
      paySparkInvoice: () => {
        throw new Error("should not reach paySparkInvoice");
      },
    } as unknown as SparkController;
    const ctx: TestContext = {
      spark,
      fetch: async () => {
        await Promise.resolve();
        return Response.json({});
      },
      now: () => NOW,
      requestId: CTX_ID,
    };
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "spark-invoice",
          invoice: "spark1inv",
          amountSats: 5,
          expiresAt: NOW + 60_000,
        },
        amountSats: 9,
        verify: VERIFY,
      }),
    ).rejects.toThrow(/conflicts with the invoice amount/);
  });

  it("bitcoin requires an explicit amountSats — no implicit sweep", async () => {
    let called = false;
    const spark = {
      withdraw: async () => {
        called = true;
        await Promise.resolve();
        return {};
      },
    } as unknown as SparkController;
    const ctx: TestContext = {
      spark,
      fetch: async () => {
        await Promise.resolve();
        return Response.json({});
      },
      now: () => NOW,
      requestId: CTX_ID,
    };
    await expect(
      pay(ctx, {
        account: REF,
        option: {
          kind: "bitcoin",
          address: REGTEST_P2TR,
          network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
        },
        verify: VERIFY,
      }),
    ).rejects.toThrow(/amountSats is required/);
    expect(called).toBe(false);
  });
});

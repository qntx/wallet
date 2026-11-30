// oxlint-disable typescript/require-await -- fake pipeline seams must match promise-returning signatures

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import type { Event } from "@qntx/nostr";
import { encodeSparkAddress } from "@qntx/spark";
import type { LnurlPayRequest } from "@qntx/spark/lnurl";
import { WalletError } from "@qntx/wallet";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import type { PaymentOption } from "../src/payments/parse.ts";
import { withdrawLnurl } from "../src/payments/pay.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { SparkControllerError } from "../src/spark/errors.ts";
import { sparkTransferId } from "../src/spark/keys.ts";
import type { TransactionController } from "../src/transactions/controller.ts";
import { approval } from "./approval.ts";
import { bookDeps, simulateSolanaStub, tokensStub } from "./send-helpers.ts";
import { encodeTestBolt11 } from "./support/bolt11.ts";

const NOW = 1_800_000_000_000;
const SECRET = new Uint8Array(32).fill(7);
const PAYEE = secp256k1.getPublicKey(SECRET, true);
const VERIFY = { kind: "password", password: "pw" } as const;
const REF: SparkAccountRef = { walletId: "w", groupIndex: 0, network: "regtest" };

const invoice = (amountMsat: bigint, metadata?: string): string =>
  encodeTestBolt11({
    network: "regtest",
    amountMsat,
    paymentHash: new Uint8Array(32).fill(3),
    secretKey: SECRET,
    timestamp: NOW / 1000,
    ...(metadata === undefined ? {} : { descriptionHash: sha256(utf8ToBytes(metadata)) }),
  });

const LIGHTNING_INVOICE = invoice(21_000n);

const lightningOption = (expiresAt: number): PaymentOption => ({
  kind: "lightning",
  invoice: LIGHTNING_INVOICE,
  amountSats: 21,
  paymentHash: "03".repeat(32),
  description: "coffee",
  expiresAt,
});

function world() {
  const calls: Array<{ method: string; params: unknown }> = [];
  let failWith: Error | undefined;
  const record = async (method: string, params: unknown) => {
    calls.push({ method, params });
    await Promise.resolve();
    if (failWith !== undefined) {
      throw failWith;
    }
    return { state: "succeeded" };
  };
  const unilateral = {
    step: undefined as unknown,
    plan: undefined as unknown,
    sweepParams: undefined as unknown,
    events: [] as string[],
    txs: undefined as unknown,
    childParams: undefined as unknown,
    verify: undefined as unknown,
  };
  const spark = {
    unilateralExitStep: async () => Promise.resolve(unilateral.step),
    planUnilateralExit: async () => Promise.resolve([unilateral.plan]),
    unilateralExitFeeRate: async () => Promise.resolve(1),
    quoteExitSweep: async (_r: unknown, _leafId: string, p: { address: string }) => {
      const step = unilateral.step as {
        refundTxid: string;
        refundHex: Uint8Array;
        valueSats: number;
      };
      const forced = unilateral.sweepParams as
        | { address: string; feeRateSatPerVbyte: number }
        | undefined;
      const feeRateSatPerVbyte = forced?.feeRateSatPerVbyte ?? 1;
      const feeSats = 112 * feeRateSatPerVbyte;
      return Promise.resolve({
        address: forced?.address ?? p.address,
        feeRateSatPerVbyte,
        feeSats,
        amountSats: step.valueSats - feeSats,
        valueSats: step.valueSats,
        refundTxid: step.refundTxid,
        refundHex: step.refundHex,
      });
    },
    ensureUnilateralExitRecord: async () => {
      unilateral.events.push("ensure");
      await Promise.resolve();
    },
    tickUnilateralExits: async () => {
      unilateral.events.push("tick");
      await Promise.resolve();
    },
    sweepExit: async (_r: unknown, p: unknown) => {
      calls.push({ method: "sweepExit", params: p });
      await Promise.resolve();
      return { txid: "bb".repeat(32), amountSats: 888, feeSats: 112 };
    },
    send: async (_r: unknown, p: unknown) => record("send", p),
    payInvoice: async (_r: unknown, p: unknown) => record("payInvoice", p),
    paySparkInvoice: async (_r: unknown, p: unknown) => record("paySparkInvoice", p),
    quoteExit: async (_r: unknown, p: { amountSats: number }) => {
      calls.push({ method: "quoteExit", params: p });
      await Promise.resolve();
      return { feeSats: 1, exitSats: p.amountSats + 1 };
    },
    withdraw: async (_r: unknown, p: unknown) => record("withdraw", p),
    sendToken: async (_r: unknown, p: unknown) => record("sendToken", p),
    quoteDepositRefund: async (_r: unknown, p: unknown) => {
      calls.push({ method: "quoteDepositRefund", params: p });
      await Promise.resolve();
      return { utxoSats: 1000, amountSats: 900, feeSats: 100, feeRateSatPerVbyte: 1 };
    },
    refundDeposit: async (_r: unknown, p: unknown) => {
      calls.push({ method: "refundDeposit", params: p });
      await Promise.resolve();
      return { txid: "aa".repeat(32) };
    },
    createInvoice: async (_r: unknown, p: unknown) => {
      calls.push({ method: "createInvoice", params: p });
      await Promise.resolve();
      return { invoice: "lnbcrt1stub" };
    },
  } as unknown as SparkController;
  const fetchCalls: string[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchCalls.push(url);
    await Promise.resolve();
    const amountMsat = BigInt(new URL(url).searchParams.get("amount") ?? "0");
    return Response.json({ pr: invoice(amountMsat, PAY_REQUEST.metadata), routes: [] });
  };
  let now = NOW;
  let counter = 0;
  const requests = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    nostrSign: async (_ref, _event): Promise<Event> => {
      await Promise.resolve();
      throw new Error("nostr-sign is not wired in this test");
    },
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => {
      await Promise.resolve();
      throw new Error("solana-sign is not wired in this test");
    },
    transactions: {
      getState: () => ({ txs: unilateral.txs ?? {} }),
      prepareAnchorChild: async (params: {
        readonly replaces?: string;
        readonly sparkExit: { readonly leafId: string };
      }) => {
        unilateral.events.push("prepare-child");
        unilateral.childParams = params;
        return {
          account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
          network: "bip122:000000000019d6689c085ae165831e93",
          intent: {
            family: "bitcoin",
            network: "bip122:000000000019d6689c085ae165831e93",
            summary: "contract-call",
            verifiability: "full",
            outflows: [],
            approvals: [],
            warnings: [],
            fee: { max: { amount: "150", asset: "sats", decimals: 8, symbol: "BTC" } },
          },
          changeAddress: "bc1qchange",
          checks: [],
          staleReason: async () => Promise.resolve(undefined),
          submit: async (verify: unknown, commit: () => void) => {
            unilateral.events.push("submit");
            unilateral.verify = verify;
            commit();
            unilateral.events.push("commit");
            return { id: "track-child", hash: "cc".repeat(32), state: "submitted" };
          },
          release: () => {
            unilateral.events.push("release");
          },
        };
      },
      nextReceiveAddress: async () =>
        Promise.resolve({
          address: "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz",
        }),
    } as unknown as TransactionController,
    ...bookDeps(),
    spark,
    fetch: fetchImpl,
    random: (n) => {
      counter += 1;
      return new Uint8Array(n).fill(counter);
    },
    now: () => now,
    setTimer: () => () => undefined,
    logger: { warn: () => undefined },
  });
  return {
    requests,
    calls,
    fetchCalls,
    advance: (ms: number) => {
      now += ms;
    },
    failWith: (error: Error | undefined) => {
      failWith = error;
    },
    spark,
    unilateral,
    fetch: fetchImpl,
    now: () => now,
  };
}

const PAY_REQUEST: LnurlPayRequest = {
  tag: "payRequest",
  callback: "https://service.io/invoice",
  minSendableMsat: 1000,
  maxSendableMsat: 100_000_000,
  metadata: "[]",
  description: "pay Alice",
  commentAllowed: 0,
  allowsNostr: false,
};

describe("Spark requests", () => {
  it("a lightning request carries a display that matches what is paid", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: lightningOption(NOW + 120_000),
      maxFeeSats: 5,
    });
    expect(request).toMatchObject({
      method: "pay",
      stage: "awaiting-approval",
      verification: "verified",
      checks: [],
      display: {
        family: "spark",
        kind: "lightning",
        network: "regtest",
        amountSats: 21,
        maxFeeSats: 5,
        receiver: bytesToHex(PAYEE),
        description: "coffee",
      },
    });
    const result = await w.requests.approve(request.id, "pay", approval(request, VERIFY));
    expect(result.kind).toBe("lightning");
    expect(w.calls).toStrictEqual([
      {
        method: "payInvoice",
        params: {
          invoice: LIGHTNING_INVOICE,
          maxFeeSats: 5,
          transferId: sparkTransferId(request.id, NOW),
          verify: VERIFY,
          commit: expect.any(Function),
        },
      },
    ]);
    expect(w.requests.getState().requests[request.id]?.stage).toBe("submitted");
  });

  it("a transfer display names the receiver and amount", async () => {
    const w = world();
    await w.requests.init();
    const address = encodeSparkAddress({ network: "regtest", identityPublicKey: PAYEE });
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: { kind: "spark", address },
      amountSats: 42,
    });
    expect(request.display).toStrictEqual({
      family: "spark",
      kind: "transfer",
      network: "regtest",
      amountSats: 42,
      receiver: address,
    });
    await w.requests.approve(request.id, "pay", approval(request, VERIFY));
    expect(w.calls[0]).toStrictEqual({
      method: "send",
      params: {
        receiver: address,
        amountSats: 42,
        transferId: sparkTransferId(request.id, NOW),
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
  });

  it("a token request displays the token, checks the recipient and logs a token summary", async () => {
    const w = world();
    await w.requests.init();
    const address = encodeSparkAddress({ network: "regtest", identityPublicKey: PAYEE });
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: { kind: "spark", address },
      token: { identifier: "btknrt1token", amount: 123n },
    });
    expect(request.display).toStrictEqual({
      family: "spark",
      kind: "token",
      network: "regtest",
      tokenIdentifier: "btknrt1token",
      amount: "123",
      receiver: address,
    });
    expect(request.risk).toStrictEqual([{ code: "first-recipient", level: "warning" }]);
    await w.requests.approve(request.id, "pay", approval(request, VERIFY));
    expect(w.calls[0]).toStrictEqual({
      method: "sendToken",
      params: {
        receiver: address,
        tokenIdentifier: "btknrt1token",
        amount: 123n,
        transferId: sparkTransferId(request.id, NOW),
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
    const [entry] = await w.requests.signLog();
    expect(entry).toMatchObject({
      outcome: "submitted",
      summary: "token 123 btknrt1token",
    });
  });

  it("a token send whose broadcast response was lost ends submitted as pending", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: {
        kind: "spark",
        address: encodeSparkAddress({ network: "regtest", identityPublicKey: PAYEE }),
      },
      token: { identifier: "btknrt1token", amount: 42n },
    });
    const record = {
      id: sparkTransferId(request.id, NOW),
      kind: "token",
      state: "unknown",
      receiver: "r",
      amount: "42",
      tokenIdentifier: "btknrt1token",
      inputOutputIds: ["a:0", "b:1"],
      submittedAt: NOW,
    } as const;
    w.failWith(
      new SparkControllerError("unknown", "token transfer outcome unknown", undefined, record),
    );
    const result = await w.requests.approve(request.id, "pay", approval(request, VERIFY));
    expect(result).toStrictEqual({ kind: "pending", payment: record });
    expect(w.requests.getState().requests[request.id]?.stage).toBe("submitted");
  });

  it("an invoice that nears expiry after prepare fails approval without touching spark", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: lightningOption(NOW + 120_000),
      maxFeeSats: 5,
    });
    w.advance(60_001);
    await expect(w.requests.approve(request.id, "pay", approval(request, VERIFY))).rejects.toThrow(
      "expired",
    );
    expect(w.requests.getState().requests[request.id]).toMatchObject({ stage: "failed" });
    expect(w.calls).toStrictEqual([]);
  });

  it("an LNURL invoice is fetched once, at prepare", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: { kind: "lnurl-pay", request: PAY_REQUEST },
      amountSats: 50,
      maxFeeSats: 5,
    });
    expect(w.fetchCalls).toHaveLength(1);
    expect(request.display).toMatchObject({ amountSats: 50, description: "pay Alice" });
    await w.requests.approve(request.id, "pay", approval(request, VERIFY));
    expect(w.fetchCalls).toHaveLength(1);
    expect(w.calls.map((c) => c.method)).toStrictEqual(["payInvoice"]);
  });

  it("records fee-exceeds-amount exactly when maxFeeSats reaches the amount", async () => {
    const w = world();
    await w.requests.init();
    const lightning = async (maxFeeSats: number) =>
      w.requests.prepare({
        method: "pay",
        account: REF,
        option: lightningOption(NOW + 120_000),
        maxFeeSats,
      });
    const below = await lightning(20);
    const at = await lightning(21);
    const above = await lightning(22);
    expect(below.checks).toStrictEqual([]);
    expect(at).toMatchObject({ checks: ["fee-exceeds-amount"], verification: "unverifiable" });
    expect(above.checks).toStrictEqual(["fee-exceeds-amount"]);

    const exit = async (maxFeeSats: number) =>
      w.requests.prepare({
        method: "pay",
        account: REF,
        option: {
          kind: "bitcoin",
          address: "bcrt1pexample",
          network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
        },
        amountSats: 1000,
        maxFeeSats,
      });
    const exitBelow = await exit(999);
    const exitAt = await exit(1000);
    expect(exitBelow.checks).toStrictEqual([]);
    expect(exitAt.checks).toStrictEqual(["fee-exceeds-amount"]);
  });

  it("a zap request pays the prepared invoice with its fee ceiling", async () => {
    const w = world();
    await w.requests.init();
    const zap = {
      zapRequest: {} as never,
      invoice: LIGHTNING_INVOICE,
      paymentHash: "03".repeat(32),
      expiresAt: NOW + 300_000,
      amountSats: 21,
      receiptPubkey: "aa".repeat(32),
      recipientPubkey: "ee".repeat(32),
      comment: "gm",
      lightning: "alice@svc.test",
    };
    const request = await w.requests.prepare({ method: "zap", account: REF, zap, maxFeeSats: 5 });
    expect(request.display).toMatchObject({ kind: "lightning", amountSats: 21, description: "gm" });
    await w.requests.approve(request.id, "zap", approval(request, VERIFY));
    expect(w.calls[0]).toMatchObject({
      method: "payInvoice",
      params: { invoice: LIGHTNING_INVOICE, maxFeeSats: 5, note: { kind: "zap" } },
    });
  });

  it("a lock invalidates an unfinished Spark request", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: lightningOption(NOW + 120_000),
      maxFeeSats: 5,
    });
    w.requests.lock();
    expect(w.requests.getState().requests[request.id]?.stage).toBe("invalidated");
    await expect(w.requests.approve(request.id, "pay", approval(request, VERIFY))).rejects.toThrow(
      "invalidated",
    );
    expect(w.calls).toStrictEqual([]);
  });

  it("a failed payment is `failed`, a refused verification `rejected`", async () => {
    const w = world();
    await w.requests.init();
    const prepare = async () =>
      w.requests.prepare({
        method: "pay",
        account: REF,
        option: lightningOption(NOW + 120_000),
        maxFeeSats: 5,
      });
    w.failWith(new Error("route not found"));
    const a = await prepare();
    await expect(w.requests.approve(a.id, "pay", approval(a, VERIFY))).rejects.toThrow(
      "route not found",
    );
    expect(w.requests.getState().requests[a.id]?.stage).toBe("failed");

    w.failWith(new WalletError("cancelled", "user cancelled"));
    const b = await prepare();
    await expect(w.requests.approve(b.id, "pay", approval(b, VERIFY))).rejects.toThrow("cancelled");
    expect(w.requests.getState().requests[b.id]?.stage).toBe("rejected");
  });

  it("a payment whose commit response was lost ends submitted as pending", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: {
        kind: "spark",
        address: encodeSparkAddress({ network: "regtest", identityPublicKey: PAYEE }),
      },
      amountSats: 42,
    });
    const record = {
      id: sparkTransferId(request.id, NOW),
      kind: "transfer",
      state: "unknown",
      receiver: "r",
      amount: "42",
      submittedAt: NOW,
    } as const;
    w.failWith(new SparkControllerError("unknown", "payment outcome unknown", undefined, record));
    const result = await w.requests.approve(request.id, "pay", approval(request, VERIFY));
    expect(result).toStrictEqual({ kind: "pending", payment: record });
    expect(w.requests.getState().requests[request.id]?.stage).toBe("submitted");
  });

  it("a definite payment failure fails the request — only a lost response is pending", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: {
        kind: "spark",
        address: encodeSparkAddress({ network: "regtest", identityPublicKey: PAYEE }),
      },
      amountSats: 42,
    });
    w.failWith(new SparkControllerError("rejected", "send refused"));
    await expect(w.requests.approve(request.id, "pay", approval(request, VERIFY))).rejects.toThrow(
      "send refused",
    );
    expect(w.requests.getState().requests[request.id]?.stage).toBe("failed");
  });

  it("the method must match: a pay request cannot be approved as zap", async () => {
    const w = world();
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "pay",
      account: REF,
      option: lightningOption(NOW + 120_000),
      maxFeeSats: 5,
    });
    await expect(w.requests.approve(request.id, "zap", approval(request, VERIFY))).rejects.toThrow(
      "not zap",
    );
    expect(w.calls).toStrictEqual([]);
  });

  it("withdrawLnurl needs no verification factor", async () => {
    const w = world();
    await withdrawLnurl(
      { spark: w.spark, fetch: w.fetch },
      {
        account: REF,
        option: {
          kind: "lnurl-withdraw",
          request: {
            tag: "withdrawRequest",
            callback: "https://service.io/withdraw",
            k1: "k",
            minWithdrawableMsat: 1000,
            maxWithdrawableMsat: 100_000,
            defaultDescription: "withdraw",
          },
        },
        amountSats: 50,
      },
    ).catch(() => undefined);
    expect(w.calls.map((c) => c.method)).toStrictEqual(["createInvoice"]);
    expect(JSON.stringify(w.calls[0]?.params)).not.toContain("verify");
  });
});

describe("Spark deposit refund requests", () => {
  it("prepares, approves and logs a refund once even under a concurrent approve", async () => {
    const w = world();
    await w.requests.init();
    const depositTxid = "11".repeat(32);
    const address = "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz";
    const request = await w.requests.prepare({
      method: "spark-deposit-refund",
      account: REF,
      txid: depositTxid,
      vout: 1,
      address,
      fee: "fast",
    });
    expect(request).toMatchObject({
      method: "spark-deposit-refund",
      stage: "awaiting-approval",
      verification: "verified",
      checks: [],
      display: {
        family: "spark",
        network: "regtest",
        kind: "deposit-refund",
        amountSats: 900,
        feeSats: 100,
        receiver: address,
        outpoint: `${depositTxid}:1`,
      },
    });
    expect(request.risk).toStrictEqual([{ code: "first-recipient", level: "warning" }]);
    expect(w.calls[0]).toStrictEqual({
      method: "quoteDepositRefund",
      params: { txid: depositTxid, vout: 1, address, fee: "fast" },
    });
    const first = w.requests.approve(request.id, "spark-deposit-refund", approval(request, VERIFY));
    const second = w.requests.approve(
      request.id,
      "spark-deposit-refund",
      approval(request, VERIFY),
    );
    await expect(second).rejects.toThrow("not awaiting approval");
    await expect(first).resolves.toStrictEqual({ kind: "deposit-refund", txid: "aa".repeat(32) });
    expect(w.calls.filter((call) => call.method === "refundDeposit")).toHaveLength(1);
    expect(w.calls.at(-1)).toStrictEqual({
      method: "refundDeposit",
      params: {
        txid: depositTxid,
        vout: 1,
        address,
        feeRateSatPerVbyte: 1,
        amountSats: 900,
        feeSats: 100,
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
    const [entry] = await w.requests.signLog();
    expect(entry).toMatchObject({ outcome: "submitted", summary: "deposit-refund 900" });
  });
});

describe("Spark unilateral-exit requests", () => {
  it("a unilateral-exit broadcast request persists the record, submits the child and logs its summary", async () => {
    const w = world();
    const parentHex =
      "030000000140404040404040404040404040404040404040404040404040404040404040400000000000fdffffff0288130000000000001600141e9ad59a75b1e5b47a9992008a2a8e70b6be0fc200000000000000000451024e7300000000";
    const parentTxid = "dd".repeat(32);
    w.unilateral.step = {
      kind: "broadcast",
      index: 0,
      txid: parentTxid,
      parent: hexToBytes(parentHex),
    };
    w.unilateral.plan = {
      leafId: "leaf-1",
      amountSats: 10_000,
      transactions: [
        {
          txid: parentTxid,
          kind: "node",
          nodeId: "n",
          timelock: 0,
          status: { state: "unbroadcast" },
        },
        {
          txid: "ee".repeat(32),
          kind: "refund",
          nodeId: "leaf-1",
          timelock: 10,
          status: { state: "unbroadcast" },
        },
      ],
      blocksRemaining: 12,
      estimatedFeeSats: 1000,
      economical: true,
    };
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "spark-unilateral-exit",
      account: REF,
      leafId: "leaf-1",
      fee: "normal",
    });
    expect(request).toMatchObject({
      method: "spark-unilateral-exit",
      display: {
        family: "spark",
        network: "regtest",
        kind: "unilateral-exit",
        step: "broadcast",
        leafId: "leaf-1",
        amountSats: 10_000,
        feeSats: 150,
        receiver: "bc1qchange",
        transaction: { txid: parentTxid, index: 0, count: 2 },
      },
    });
    const first = w.requests.approve(
      request.id,
      "spark-unilateral-exit",
      approval(request, VERIFY),
    );
    const second = w.requests.approve(
      request.id,
      "spark-unilateral-exit",
      approval(request, VERIFY),
    );
    await expect(second).rejects.toThrow("not awaiting approval");
    await expect(first).resolves.toStrictEqual({
      kind: "unilateral-exit",
      step: "broadcast",
      txid: "cc".repeat(32),
    });
    expect(w.unilateral.events.slice(1, 4)).toStrictEqual(["ensure", "submit", "commit"]);
    expect(w.unilateral.events).toContain("tick");
    expect(w.unilateral.verify).toStrictEqual(VERIFY);
    const [entry] = await w.requests.signLog();
    expect(entry).toMatchObject({
      outcome: "submitted",
      summary: "unilateral-exit broadcast leaf-1",
    });
  });

  it("a unilateral-exit mempool transaction is bumped only when the live child is ours", async () => {
    const parentHex =
      "030000000140404040404040404040404040404040404040404040404040404040404040400000000000fdffffff0288130000000000001600141e9ad59a75b1e5b47a9992008a2a8e70b6be0fc200000000000000000451024e7300000000";
    const parentTxid = "dd".repeat(32);
    const make = () => {
      const w = world();
      w.unilateral.step = {
        kind: "broadcast",
        index: 0,
        txid: parentTxid,
        parent: hexToBytes(parentHex),
      };
      w.unilateral.plan = {
        leafId: "leaf-1",
        amountSats: 10_000,
        transactions: [
          {
            txid: parentTxid,
            kind: "node",
            nodeId: "n",
            timelock: 0,
            status: { state: "mempool" },
          },
        ],
        blocksRemaining: 1,
        estimatedFeeSats: 500,
        economical: true,
      };
      return w;
    };
    const foreign = make();
    await foreign.requests.init();
    await expect(
      foreign.requests.prepare({ method: "spark-unilateral-exit", account: REF, leafId: "leaf-1" }),
    ).rejects.toThrow("not ours");

    const w = make();
    w.unilateral.txs = {
      "live-child": {
        id: "live-child",
        state: "submitted",
        sparkExit: { leafId: "leaf-1", parentTxid },
      },
    };
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "spark-unilateral-exit",
      account: REF,
      leafId: "leaf-1",
    });
    expect(request.display).toMatchObject({ kind: "unilateral-exit", step: "bump" });
    expect(w.unilateral.childParams).toMatchObject({ replaces: "live-child" });
  });

  it("a unilateral-exit sweep uses the next receive address and executes through the spark controller", async () => {
    const w = world();
    w.unilateral.step = {
      kind: "sweep",
      refundTxid: "ff".repeat(32),
      refundHex: new Uint8Array([0x02]),
      valueSats: 1000,
    };
    w.unilateral.plan = {
      leafId: "leaf-1",
      amountSats: 1000,
      transactions: [
        {
          txid: "ff".repeat(32),
          kind: "refund",
          nodeId: "leaf-1",
          timelock: 10,
          status: { state: "confirmed", height: 20 },
        },
      ],
      blocksRemaining: 0,
      estimatedFeeSats: 100,
      economical: true,
    };
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "spark-unilateral-exit",
      account: REF,
      leafId: "leaf-1",
    });
    expect(request).toMatchObject({
      display: {
        kind: "unilateral-exit",
        step: "sweep",
        amountSats: 888,
        feeSats: 112,
        receiver: "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz",
      },
      checks: [],
    });
    await expect(
      w.requests.approve(request.id, "spark-unilateral-exit", approval(request, VERIFY)),
    ).resolves.toStrictEqual({ kind: "unilateral-exit", step: "sweep", txid: "bb".repeat(32) });
    expect(w.calls.at(-1)).toStrictEqual({
      method: "sweepExit",
      params: {
        leafId: "leaf-1",
        refundTxid: "ff".repeat(32),
        refundHex: new Uint8Array([0x02]),
        valueSats: 1000,
        address: "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz",
        feeRateSatPerVbyte: 1,
        verify: VERIFY,
        commit: expect.any(Function),
      },
    });
    const [entry] = await w.requests.signLog();
    expect(entry).toMatchObject({ outcome: "submitted", summary: "unilateral-exit sweep leaf-1" });
  });

  it("a sweep request goes stale when the exit step changes", async () => {
    const w = world();
    const sweepStep = {
      kind: "sweep",
      refundTxid: "ff".repeat(32),
      refundHex: new Uint8Array([0x02]),
      valueSats: 1000,
    };
    w.unilateral.step = sweepStep;
    w.unilateral.plan = {
      leafId: "leaf-1",
      amountSats: 1000,
      transactions: [
        {
          txid: "ff".repeat(32),
          kind: "refund",
          nodeId: "leaf-1",
          timelock: 10,
          status: { state: "confirmed", height: 20 },
        },
      ],
      blocksRemaining: 0,
      estimatedFeeSats: 100,
      economical: true,
    };
    await w.requests.init();
    const request = await w.requests.prepare({
      method: "spark-unilateral-exit",
      account: REF,
      leafId: "leaf-1",
    });
    w.unilateral.step = {
      kind: "broadcast",
      index: 0,
      txid: "ee".repeat(32),
      parent: new Uint8Array([0x03]),
    };
    await expect(
      w.requests.approve(request.id, "spark-unilateral-exit", approval(request, VERIFY)),
    ).rejects.toThrow("the unilateral exit advanced — start over");
    expect(w.calls.some((c) => c.method === "sweepExit")).toBe(false);
  });
});

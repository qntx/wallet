// oxlint-disable vitest/no-conditional-in-test -- chain-state setup and union narrowing are inherently conditional
// oxlint-disable typescript/require-await -- fake spark/esplora seams must match promise-returning signatures

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";
import { describe, expect, it } from "vite-plus/test";

import { bitcoinAddressScript } from "@qntx/spark";
import type { SparkClient, SparkEvent, SparkExitChain } from "@qntx/spark";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import { EsploraError } from "../src/chains/bitcoin.ts";
import { SparkController } from "../src/spark/controller.ts";
import { buildExitRecord, loadExitRecords, putExitRecord } from "../src/spark/exit.ts";
import type { SparkExitRecord } from "../src/spark/exit.ts";
import { sparkStore } from "../src/spark/store.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { manualTimers } from "./support/timers.ts";

const REF: SparkAccountRef = { walletId: "w1", groupIndex: 0, network: "regtest" };
const KEY = "w1:0:regtest";
const ADDRESS = "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz";
const PK = new Uint8Array(33).fill(2);

const at = <T>(values: ReadonlyArray<T>, index: number): T => {
  const value = values[index];
  if (value === undefined) {
    throw new Error("missing fixture entry");
  }
  return value;
};

const PACKAGES = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "fixtures/spark-exit-packages.json"), "utf8"),
) as Array<{
  leafId: string;
  valueSats: number;
  transactions: Array<{
    nodeId: string;
    kind: "node" | "refund";
    transaction: string;
    txid: string;
  }>;
}>;

const chainFromPackage = (pkg: (typeof PACKAGES)[number]): SparkExitChain => ({
  leafId: pkg.leafId,
  nodes: pkg.transactions
    .filter((entry) => entry.kind === "node")
    .map((entry) => ({ nodeId: entry.nodeId, nodeTx: hex.decode(entry.transaction) })),
  refundTx: hex.decode(
    pkg.transactions.find((entry) => entry.kind === "refund")?.transaction ?? "",
  ),
});

const withRefundVariant = (record: SparkExitRecord): SparkExitRecord => {
  const refund = record.transactions.at(-1);
  if (refund === undefined) {
    throw new Error("missing refund");
  }
  return { ...record, refundVariants: [{ txid: refund.txid, hex: refund.hex }] };
};

function rig() {
  const statuses = new Map<string, { confirmed: boolean; block_height?: number }>();
  const spends = new Map<string, string>();
  const posts: string[] = [];
  const gets: string[] = [];
  let tip = 5000;
  let postError: EsploraError | undefined;
  const l1 = {
    get: async (url: string) => {
      gets.push(url);
      await Promise.resolve();
      if (url === "/blocks/tip/height") {
        return tip;
      }
      if (url === "/fee-estimates") {
        return { "1": 3, "3": 2, "6": 1, "144": 1 };
      }
      const tx = /^\/tx\/([0-9a-f]{64})$/.exec(url);
      if (tx !== null) {
        const got = statuses.get(tx[1] ?? "");
        if (got === undefined) {
          throw new EsploraError("not found", false);
        }
        return { status: got };
      }
      const outspends = /^\/tx\/([0-9a-f]{64})\/outspends$/.exec(url);
      if (outspends !== null) {
        const txid = outspends[1] ?? "";
        const rows: Array<Record<string, unknown>> = Array.from({ length: 32 }, () => ({
          spent: false,
        }));
        for (const [key, spent] of spends) {
          const [spentTxid, voutText] = key.split(":");
          if (spentTxid !== txid) {
            continue;
          }
          const vout = Number(voutText);
          if (vout < rows.length) {
            rows[vout] = { spent: true, txid: spent };
          }
        }
        return rows;
      }
      throw new EsploraError("not found", false);
    },
    post: async (url: string, body: string) => {
      await Promise.resolve();
      expect(url).toBe("/tx");
      posts.push(body);
      if (postError !== undefined) {
        throw postError;
      }
      return "";
    },
  };
  const approvals: unknown[] = [];
  const sweepCalls: unknown[] = [];
  let sweepImpl:
    | ((options: {
        leafId: string;
        refundTx: Uint8Array;
        destinationScript: Uint8Array;
        feeRateSatPerVbyte: number;
      }) => Promise<Uint8Array>)
    | undefined;
  const client = {
    identityPublicKey: async () => Promise.resolve(PK),
    balance: async () => Promise.resolve(42),
    transfers: {
      claimPending: async () => Promise.resolve({ leaves: [], failures: [] }),
      claim: async () => Promise.resolve([]),
      history: async () => Promise.resolve({ payments: [], nextOffset: undefined }),
    },
    tokens: { balances: async () => Promise.resolve([]) },
    deposits: {
      staticAddress: async () => Promise.resolve("bcrt1static"),
      staticUtxos: async () => Promise.resolve([]),
    },
    withdrawals: {
      sweepRefund: async (options: {
        leafId: string;
        refundTx: Uint8Array;
        destinationScript: Uint8Array;
        feeRateSatPerVbyte: number;
      }) => {
        sweepCalls.push(options);
        if (sweepImpl === undefined) {
          throw new Error("sweepImpl is not set");
        }
        return sweepImpl(options);
      },
    },
    events: (signal?: AbortSignal) =>
      (async function* (): AsyncGenerator<SparkEvent> {
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve());
        });
        yield* [];
      })(),
    close: () => undefined,
  } as unknown as SparkClient;
  const timers = manualTimers();
  const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  const store = createMemoryEngineStore(backing);
  const controller = new SparkController({
    depositMaxFee: () => 5000,
    setTimer: timers.setTimer,
    spark: {
      signer: () => null as never,
      approve: async (params: unknown) => {
        await Promise.resolve();
        approvals.push(params);
      },
    },
    fetch: async () => Promise.reject(new Error("offline")),
    now: () => 0,
    logger: { warn: () => undefined },
    createClient: () => client,
    l1: () => l1,
  });
  return {
    controller,
    store,
    statuses,
    spends,
    posts,
    gets,
    approvals,
    sweepCalls,
    timers,
    setSweepImpl: (impl: NonNullable<typeof sweepImpl>) => {
      sweepImpl = impl;
    },
    setTip: (height: number) => {
      tip = height;
    },
    setPostError: (error: EsploraError | undefined) => {
      postError = error;
    },
  };
}

const start = async (r: ReturnType<typeof rig>): Promise<void> => {
  r.controller.setAccounts([REF]);
  r.controller.setStore(r.store);
  await r.controller.init();
};

describe("SparkController unilateral exits", () => {
  it("shares L1 reads across every stored chain within one plan call", async () => {
    const first = chainFromPackage(at(PACKAGES, 0));
    const second = chainFromPackage(at(PACKAGES, 1));
    const firstRecord = buildExitRecord(first, 0);
    const secondRecord = buildExitRecord(second, 0);
    const sharedTxids = firstRecord.transactions
      .map((tx) => tx.txid)
      .filter((txid) => secondRecord.transactions.some((tx) => tx.txid === txid));
    expect(sharedTxids.length).toBeGreaterThan(0);
    const r = rig();
    await sparkStore(r.store.collection(`spark-exit-chains:${KEY}`)).putExitChains([first, second]);
    const [root] = firstRecord.transactions;
    if (root === undefined) {
      throw new Error("missing root fixture");
    }
    r.statuses.set(root.txid, { confirmed: true, block_height: 10 });
    await start(r);

    const plans = await r.controller.planUnilateralExit(REF);
    expect(plans.map((plan) => plan.leafId)).toStrictEqual([first.leafId, second.leafId]);
    expect(plans.map((plan) => plan.transactions[0]?.status)).toStrictEqual([
      { state: "confirmed", height: 10 },
      { state: "confirmed", height: 10 },
    ]);
    expect(
      plans.every((plan) => plan.transactions.length === firstRecord.transactions.length),
    ).toBe(true);
    expect(r.gets.filter((url) => url === "/fee-estimates")).toHaveLength(1);
    for (const txid of sharedTxids) {
      expect(r.gets.filter((url) => url === `/tx/${txid}`)).toHaveLength(1);
    }
    const txReads = r.gets.filter((url) => /^\/tx\/[0-9a-f]{64}$/.test(url));
    expect(new Set(txReads).size).toBe(txReads.length);
    await r.controller.lockAll();
  });

  it("chooses the root for a fresh ready chain and rejects while the deposit is unconfirmed", async () => {
    const pkg = at(PACKAGES, 0);
    const r = rig();
    const chainCollection = r.store.collection(`spark-exit-chains:${KEY}`);
    await sparkStore(chainCollection).putExitChains([chainFromPackage(pkg)]);
    await start(r);
    const record = buildExitRecord(chainFromPackage(pkg), 0);
    const root = at(record.transactions, 0);

    await expect(r.controller.unilateralExitStep(REF, pkg.leafId)).rejects.toMatchObject({
      category: "rejected",
      message: expect.stringContaining("parent"),
    });

    r.statuses.set(root.parentTxid, { confirmed: true, block_height: 10 });
    const step = await r.controller.unilateralExitStep(REF, pkg.leafId);
    expect(step).toStrictEqual({
      kind: "broadcast",
      index: 0,
      txid: root.txid,
      parent: hex.decode(root.hex),
    });

    r.statuses.set(root.txid, { confirmed: false });
    await expect(r.controller.unilateralExitStep(REF, pkg.leafId)).resolves.toStrictEqual(step);
    await r.controller.lockAll();
  });

  it("sweeps with the exact approval intent and persists signing before library signing", async () => {
    const pkg = at(PACKAGES, 0);
    const chain = chainFromPackage(pkg);
    const base = withRefundVariant(buildExitRecord(chain, 0));
    const r = rig();
    await start(r);
    const collection = r.store.collection(`spark-unilateral-exits:${KEY}`);
    await putExitRecord(collection, base);
    const deposit = base.transactions[0]?.parentTxid ?? "";
    r.statuses.set(deposit, { confirmed: true, block_height: 10 });
    for (const [index, tx] of base.transactions.entries()) {
      r.statuses.set(tx.txid, { confirmed: true, block_height: 11 + index });
    }
    const step = await r.controller.unilateralExitStep(REF, pkg.leafId);
    if (step.kind !== "sweep") {
      throw new Error("expected sweep step");
    }
    expect(step.valueSats).toBe(pkg.valueSats);
    const quote = await r.controller.quoteExitSweep(REF, pkg.leafId, {
      address: ADDRESS,
      fee: "slow",
    });
    expect(quote).toMatchObject({
      address: ADDRESS,
      feeRateSatPerVbyte: 1,
      feeSats: 112,
      amountSats: step.valueSats - 112,
      valueSats: step.valueSats,
      refundTxid: step.refundTxid,
    });

    let sawSigning = false;
    let committed = false;
    r.setSweepImpl(async (options) => {
      const loaded = await loadExitRecords(collection, { warn: () => undefined });
      sawSigning = loaded.get(pkg.leafId)?.sweep?.state === "signing";
      const destinationScript = bitcoinAddressScript(ADDRESS, "regtest");
      expect(options.destinationScript).toStrictEqual(destinationScript);
      const script = destinationScript;
      const vsize = Math.ceil(10.5 + 58 + 9 + script.length);
      const fee = Math.ceil(options.feeRateSatPerVbyte * vsize);
      const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
      tx.addInput({ txid: step.refundTxid, index: 0, sequence: 0xffffffff });
      tx.addOutput({ script, amount: BigInt(step.valueSats - fee) });
      return tx.toBytes(true);
    });
    const result = await r.controller.sweepExit(REF, {
      leafId: pkg.leafId,
      refundTxid: step.refundTxid,
      refundHex: step.refundHex,
      valueSats: step.valueSats,
      address: ADDRESS,
      feeRateSatPerVbyte: 1,
      verify: { kind: "password", password: "pw" } as never,
      commit: () => {
        committed = true;
      },
    });
    const expectedFee = Math.ceil(10.5 + 58 + 9 + 34);
    expect(result).toStrictEqual({
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
      amountSats: step.valueSats - expectedFee,
      feeSats: expectedFee,
    });
    expect(committed).toBe(true);
    expect(sawSigning).toBe(true);
    expect(r.approvals).toStrictEqual([
      {
        account: REF,
        intent: {
          kind: "onchain",
          address: ADDRESS,
          amountSats: step.valueSats - expectedFee,
          maxFeeSats: expectedFee,
        },
        verify: { kind: "password", password: "pw" },
      },
    ]);
    const reloaded = await loadExitRecords(collection, { warn: () => undefined });
    const persisted = reloaded.get(pkg.leafId);
    expect(persisted?.sweep?.state).toBe("broadcast");
    expect(persisted?.sweep?.txid).toBe(result.txid);
    expect(r.posts).toHaveLength(1);
    await r.controller.lockAll();
  });

  it("a signing sweep record forces its address and rate", async () => {
    const pkg = at(PACKAGES, 0);
    const chain = chainFromPackage(pkg);
    const base = withRefundVariant(buildExitRecord(chain, 0));
    const refund = base.transactions.at(-1);
    if (refund === undefined) {
      throw new Error("missing refund");
    }
    const fee = 112;
    const record: SparkExitRecord = {
      ...base,
      sweep: {
        state: "signing",
        address: ADDRESS,
        feeRateSatPerVbyte: 1,
        feeSats: fee,
        amountSats: 1000 - fee,
        refundTxid: refund.txid,
      },
    };
    const r = rig();
    await start(r);
    const collection = r.store.collection(`spark-unilateral-exits:${KEY}`);
    await putExitRecord(collection, record);
    const deposit = base.transactions[0]?.parentTxid ?? "";
    r.statuses.set(deposit, { confirmed: true, block_height: 10 });
    for (const [index, tx] of base.transactions.entries()) {
      r.statuses.set(tx.txid, { confirmed: true, block_height: 11 + index });
    }
    await expect(
      r.controller.quoteExitSweep(REF, pkg.leafId, { address: "bcrt1qother", fee: "fast" }),
    ).resolves.toMatchObject({ address: ADDRESS, feeRateSatPerVbyte: 1, feeSats: fee });
    r.setSweepImpl(async () => {
      const script = bitcoinAddressScript(ADDRESS, "regtest");
      const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
      tx.addInput({ txid: refund.txid, index: 0, sequence: 0xffffffff });
      tx.addOutput({ script, amount: BigInt(1000 - fee) });
      return tx.toBytes(true);
    });
    const params = {
      leafId: pkg.leafId,
      refundTxid: refund.txid,
      refundHex: hex.decode(refund.hex),
      valueSats: 1000,
      address: ADDRESS,
      verify: { kind: "password", password: "pw" } as never,
      commit: () => undefined,
    };
    await expect(
      r.controller.sweepExit(REF, { ...params, feeRateSatPerVbyte: 2 }),
    ).rejects.toMatchObject({ category: "rejected" });
    expect(r.approvals).toHaveLength(0);
    await expect(
      r.controller.sweepExit(REF, { ...params, feeRateSatPerVbyte: 1 }),
    ).resolves.toMatchObject({ feeSats: fee });
    expect(r.sweepCalls).toHaveLength(1);
    await r.controller.lockAll();
  });

  it("marks a definite unknown sweep broadcast failed and allows a fresh sweep", async () => {
    const pkg = at(PACKAGES, 0);
    const chain = chainFromPackage(pkg);
    const base = withRefundVariant(buildExitRecord(chain, 0));
    const refund = base.transactions.at(-1);
    if (refund === undefined) {
      throw new Error("missing refund");
    }
    const r = rig();
    await start(r);
    const collection = r.store.collection(`spark-unilateral-exits:${KEY}`);
    await putExitRecord(collection, base);
    const deposit = base.transactions[0]?.parentTxid ?? "";
    r.statuses.set(deposit, { confirmed: true, block_height: 10 });
    for (const [index, tx] of base.transactions.entries()) {
      r.statuses.set(tx.txid, { confirmed: true, block_height: 11 + index });
    }
    r.setSweepImpl(async (options) => {
      const script = bitcoinAddressScript(ADDRESS, "regtest");
      const fee = Math.ceil(options.feeRateSatPerVbyte * 112);
      const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
      tx.addInput({ txid: refund.txid, index: 0, sequence: 0xffffffff });
      tx.addOutput({ script, amount: BigInt(1000 - fee) });
      return tx.toBytes(true);
    });
    const params = {
      leafId: pkg.leafId,
      refundTxid: refund.txid,
      refundHex: hex.decode(refund.hex),
      valueSats: 1000,
      address: ADDRESS,
      verify: { kind: "password", password: "pw" } as never,
      commit: () => undefined,
    };
    r.setPostError(new EsploraError("bad-txns-inputs-missingorspent", false));
    await expect(r.controller.sweepExit(REF, { ...params, feeRateSatPerVbyte: 1 })).rejects.toThrow(
      "spark action failed",
    );
    const failed = await loadExitRecords(collection, { warn: () => undefined });
    expect(failed.get(pkg.leafId)?.sweep).toMatchObject({
      state: "failed",
      error: expect.stringContaining("bad-txns-inputs-missingorspent"),
    });
    r.setPostError(undefined);
    await expect(
      r.controller.sweepExit(REF, { ...params, feeRateSatPerVbyte: 2 }),
    ).resolves.toMatchObject({ feeSats: 224 });
    const broadcast = await loadExitRecords(collection, { warn: () => undefined });
    expect(broadcast.get(pkg.leafId)?.sweep?.state).toBe("broadcast");
    await r.controller.lockAll();
  });
});

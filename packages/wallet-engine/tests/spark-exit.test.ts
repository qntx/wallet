// oxlint-disable vitest/no-conditional-in-test -- chain-state matrices and endpoint fakes are inherently conditional
// oxlint-disable typescript/require-await -- fake esplora methods must match promise-returning seams

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";
import { describe, expect, it } from "vite-plus/test";

import { EsploraError } from "../src/chains/bitcoin.ts";
import {
  bip68Blocks,
  deriveExitStatus,
  loadExitRecords,
  observeExit,
  planExitRecord,
  putExitRecord,
  SparkUnilateralExits,
  validateExitRecord,
} from "../src/spark/exit.ts";
import type { ExitObservation, SparkExitRecord, SparkExitState } from "../src/spark/exit.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";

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
    parentTxid: string;
  }>;
}>;

const parse = (raw: string) =>
  Transaction.fromRaw(hex.decode(raw), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });

const recordFromPackage = (pkg: (typeof PACKAGES)[number]): SparkExitRecord => ({
  leafId: pkg.leafId,
  amountSats: pkg.valueSats,
  createdAt: 1,
  transactions: pkg.transactions.map((entry) => {
    const tx = parse(entry.transaction);
    const input = tx.getInput(0);
    if (!(input.txid instanceof Uint8Array) || input.index === undefined) {
      throw new Error("bad fixture input");
    }
    return {
      nodeId: entry.nodeId,
      kind: entry.kind,
      txid: entry.txid,
      parentTxid: hex.encode(input.txid),
      parentVout: input.index,
      timelock: bip68Blocks(input.sequence ?? 0xffffffff),
      hex: entry.transaction,
    };
  }),
  directNodes: [],
  refundVariants: [],
});

const RECORDS = PACKAGES.map(recordFromPackage);
const TXID = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

const at = <T>(values: ReadonlyArray<T>, index: number): T => {
  const value = values[index];
  if (value === undefined) {
    throw new Error("missing fixture entry");
  }
  return value;
};

const observation = (
  record: SparkExitRecord,
  confirmed: Readonly<Record<string, number>> = {},
  tip = 100,
  spends: Readonly<Record<string, string>> = {},
  known: ReadonlyArray<string> = [],
): ExitObservation => {
  const statuses = new Map<string, { known: boolean; confirmed: boolean; height?: number }>();
  const ids = [
    record.transactions[0]?.parentTxid ?? TXID(99),
    ...record.transactions.map((t) => t.txid),
    ...record.directNodes.map((t) => t.txid),
    ...record.refundVariants.map((t) => t.txid),
  ];
  for (const id of ids) {
    const height = confirmed[id];
    statuses.set(
      id,
      height === undefined
        ? { known: known.includes(id), confirmed: false }
        : { known: true, confirmed: true, height },
    );
  }
  return {
    tip,
    statuses,
    spends: new Map(Object.entries(spends)),
  };
};

const confirmThrough = (record: SparkExitRecord, index: number): Record<string, number> => {
  const out: Record<string, number> = { [record.transactions[0]?.parentTxid ?? ""]: 10 };
  for (let i = 0; i <= index; i += 1) {
    const tx = record.transactions[i];
    if (tx !== undefined) {
      out[tx.txid] = 11 + i;
    }
  }
  return out;
};

describe("spark unilateral exit records and status", () => {
  it("parses the recorded regtest packages with BIP68 timelocks, never the disabled-sequence sentinel", () => {
    expect(RECORDS.map((r) => r.transactions.length)).toStrictEqual([14, 14, 14]);
    expect(RECORDS.map((r) => r.transactions.filter((t) => t.kind === "refund"))).toSatisfy(
      (refunds: Array<ReadonlyArray<unknown>>) => refunds.every((r) => r.length === 1),
    );
    expect(RECORDS[0]?.transactions.map((t) => t.timelock)).toStrictEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1900, 1400,
    ]);
    expect(RECORDS[1]?.transactions.at(-1)?.timelock).toBe(1600);
    expect(RECORDS[2]?.transactions.at(-2)?.timelock).toBe(1800);
    expect(RECORDS[2]?.transactions.at(-1)?.timelock).toBe(400);
  });

  it("derives waiting-confirmation, ready and waiting-timelock phases from chain facts", () => {
    const record = at(RECORDS, 0);
    const deposit = record.transactions[0]?.parentTxid ?? "";
    expect(deriveExitStatus(record, observation(record)).status).toStrictEqual({
      phase: "waiting-confirmation",
      index: 0,
      txid: deposit,
    });
    expect(
      deriveExitStatus(record, observation(record, { [deposit]: 10 }, 10)).status,
    ).toStrictEqual({ phase: "ready", index: 0, txid: record.transactions[0]?.txid });
    const root = at(record.transactions, 0);
    expect(
      deriveExitStatus(record, observation(record, { [deposit]: 10 }, 10, {}, [root.txid])).status,
    ).toStrictEqual({ phase: "waiting-confirmation", index: 0, txid: root.txid });

    const confirmed = confirmThrough(record, 11);
    const leafNode = at(record.transactions, 12);
    const immature = deriveExitStatus(record, observation(record, confirmed, 100));
    expect(immature.status).toMatchObject({
      phase: "waiting-timelock",
      index: 12,
      txid: leafNode.txid,
    });
    if (immature.status.phase !== "waiting-timelock") {
      throw new Error("wrong phase");
    }
    expect(immature.status.readyHeight).toBe(22 + 1900);
    expect(immature.status.blocks).toBe(1922 - 101);
    const ready = deriveExitStatus(record, observation(record, confirmed, 1921));
    expect(ready.status).toStrictEqual({
      phase: "ready",
      index: 12,
      txid: leafNode.txid,
      deadlineHeight: 22 + 1900 + 50,
    });
  });

  it("detects watchtower and foreign spends immediately, including before our timelock matures", () => {
    const base = at(RECORDS, 0);
    const deposit = base.transactions[0]?.parentTxid ?? "";
    const root = at(base.transactions, 0);
    const foreign = TXID(0x51);
    expect(
      deriveExitStatus(
        base,
        observation(base, { [deposit]: 10 }, 10, {
          [`${root.parentTxid}:${root.parentVout}`]: foreign,
        }),
      ).status,
    ).toStrictEqual({ phase: "blocked", reason: `conflict ${foreign}` });

    const intermediateDirect = TXID(0x52);
    const withRootDirect: SparkExitRecord = {
      ...base,
      directNodes: [{ nodeId: root.nodeId, txid: intermediateDirect }],
    };
    expect(
      deriveExitStatus(
        withRootDirect,
        observation(withRootDirect, { [deposit]: 10 }, 10, {
          [`${root.parentTxid}:${root.parentVout}`]: intermediateDirect,
        }),
      ).status,
    ).toStrictEqual({
      phase: "blocked",
      reason: "watchtower exit: the operators must recover this leaf",
    });

    const confirmed = confirmThrough(base, 11);
    const leafNode = at(base.transactions, 12);
    const leafDirect = TXID(0x53);
    const withLeafDirect: SparkExitRecord = {
      ...base,
      directNodes: [{ nodeId: leafNode.nodeId, txid: leafDirect }],
    };
    expect(
      deriveExitStatus(
        withLeafDirect,
        observation(withLeafDirect, confirmed, 100, {
          [`${leafNode.parentTxid}:${leafNode.parentVout}`]: leafDirect,
        }),
      ).status,
    ).toStrictEqual({ phase: "watchtower", txid: leafDirect });

    const refund = at(base.transactions, 13);
    const watchtowerRefund = TXID(0x54);
    const withRefundVariant: SparkExitRecord = {
      ...base,
      refundVariants: [{ txid: watchtowerRefund, hex: "00" }],
    };
    const refundSpent = {
      [`${refund.parentTxid}:${refund.parentVout}`]: watchtowerRefund,
    };
    expect(
      deriveExitStatus(
        withRefundVariant,
        observation(withRefundVariant, confirmThrough(base, 12), 5000, refundSpent, [
          watchtowerRefund,
        ]),
      ).status,
    ).toStrictEqual({ phase: "waiting-confirmation", index: 13, txid: watchtowerRefund });
    expect(
      deriveExitStatus(
        withRefundVariant,
        observation(
          withRefundVariant,
          { ...confirmThrough(base, 12), [watchtowerRefund]: 4999 },
          5000,
          refundSpent,
        ),
      ).status,
    ).toStrictEqual({ phase: "sweep-ready", refundTxid: watchtowerRefund });

    const directVariantTx = new Transaction({
      version: 2,
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    directVariantTx.addInput({ txid: hex.decode(leafDirect), index: 0, sequence: 0xfffffffd });
    directVariantTx.addOutput({ script: new Uint8Array([0x51]), amount: 400n });
    const directVariant = directVariantTx.id;
    const directVariantHex = hex.encode(directVariantTx.toBytes(true, true));
    const withDirectVariant: SparkExitRecord = {
      ...withLeafDirect,
      refundVariants: [{ txid: directVariant, hex: directVariantHex }],
    };
    const directSpends = {
      [`${leafNode.parentTxid}:${leafNode.parentVout}`]: leafDirect,
      [`${leafDirect}:0`]: directVariant,
    };
    expect(
      deriveExitStatus(
        withDirectVariant,
        observation(withDirectVariant, confirmThrough(base, 11), 100, directSpends, [
          directVariant,
        ]),
      ).status,
    ).toStrictEqual({ phase: "waiting-confirmation", index: 12, txid: directVariant });
    expect(
      deriveExitStatus(
        withDirectVariant,
        observation(
          withDirectVariant,
          { ...confirmThrough(base, 11), [directVariant]: 90 },
          100,
          directSpends,
        ),
      ).status,
    ).toStrictEqual({ phase: "sweep-ready", refundTxid: directVariant });
  });

  it("reaches sweep-ready after the package and sweeping/done from the sweep record", () => {
    const base = at(RECORDS, 0);
    const refund = at(base.transactions, 13);
    const all = confirmThrough(base, 13);
    expect(deriveExitStatus(base, observation(base, all, 5000)).status).toStrictEqual({
      phase: "sweep-ready",
      refundTxid: refund.txid,
    });
    const sweepTx = TXID(0x60);
    const sweeping: SparkExitRecord = {
      ...base,
      sweep: {
        state: "broadcast",
        address: "bc1qdestination",
        feeRateSatPerVbyte: 2,
        feeSats: 100,
        amountSats: 400,
        refundTxid: refund.txid,
        txid: sweepTx,
        hex: "aa",
      },
    };
    expect(deriveExitStatus(sweeping, observation(base, all, 5000)).status).toStrictEqual({
      phase: "sweeping",
      txid: sweepTx,
    });
    const sweepRecord = sweeping.sweep;
    if (sweepRecord === undefined) {
      throw new Error("missing sweep");
    }
    const done: SparkExitRecord = { ...sweeping, sweep: { ...sweepRecord, state: "confirmed" } };
    expect(deriveExitStatus(done, observation(base, all, 5000)).status).toStrictEqual({
      phase: "done",
      txid: sweepTx,
    });
    const statuses = observation(base, all, 5000);
    (statuses.statuses as Map<string, { known: boolean; confirmed: boolean; height?: number }>).set(
      sweepTx,
      {
        known: true,
        confirmed: true,
        height: 200,
      },
    );
    expect(deriveExitStatus(sweeping, statuses).status).toStrictEqual({
      phase: "done",
      txid: sweepTx,
    });
  });

  it("round-trips records through the collection codec and skips malformed rows", async () => {
    const record = at(RECORDS, 0);
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const col = createMemoryEngineStore(backing).collection("spark-unilateral-exits:test");
    await putExitRecord(col, record);
    await col.put("bad-json", new TextEncoder().encode("{"));
    await col.put("bad-shape", new TextEncoder().encode(JSON.stringify({ leafId: "bad-shape" })));
    await col.put("wrong-key", new TextEncoder().encode(JSON.stringify(record)));
    const warnings: string[] = [];
    const loaded = await loadExitRecords(col, { warn: (m) => warnings.push(m) });
    expect(loaded.get(record.leafId)).toStrictEqual(record);
    expect(loaded.size).toBe(1);
    expect(warnings).toHaveLength(3);
    expect(validateExitRecord(structuredClone(record))).toStrictEqual(record);
  });

  it("plans remaining blocks and marks the small recorded leaves uneconomical", async () => {
    const expectedBlocks = [1900 + 1400 + 14, 1900 + 1600 + 14, 1800 + 400 + 14];
    const es = {
      get: async () => {
        throw new EsploraError("not found", false);
      },
      post: async () => "",
    };
    const plans = await Promise.all(RECORDS.map(async (record) => planExitRecord(record, es, 1)));
    for (const [i, plan] of plans.entries()) {
      expect(plan.transactions).toHaveLength(14);
      expect(plan.transactions.every((t) => t.status.state === "unbroadcast")).toBe(true);
      expect(plan.blocksRemaining).toBe(expectedBlocks[i]);
      expect(plan.estimatedFeeSats).toBe(4423);
      expect(plan.economical).toBe(false);
    }
  });

  it("observes blockstream-shaped outspends with one query per parent transaction", async () => {
    const record = at(RECORDS, 0);
    const root = at(record.transactions, 0);
    const urls: string[] = [];
    const es = {
      get: async (url: string) => {
        urls.push(url);
        if (url === "/blocks/tip/height") {
          return 100;
        }
        if (url === `/tx/${root.parentTxid}/outspends`) {
          const rows: Array<Record<string, unknown>> = Array.from(
            { length: root.parentVout + 1 },
            () => ({ spent: false }),
          );
          rows[root.parentVout] = { spent: true, txid: root.txid };
          return rows;
        }
        if (url.endsWith("/outspends")) {
          return [];
        }
        throw new EsploraError("not found", false);
      },
      post: async () => "",
    };
    const got = await observeExit(es, record);
    expect(got.spends.get(`${root.parentTxid}:${root.parentVout}`)).toBe(root.txid);
    expect(urls).toContain(`/tx/${root.parentTxid}/outspends`);
    expect(urls.some((u) => u.includes("/outspend/"))).toBe(false);
  });

  it("infers a txid-less hosted outspend from the known record candidate", async () => {
    const record = at(RECORDS, 0);
    const root = at(record.transactions, 0);
    const es = {
      get: async (url: string) => {
        if (url === "/blocks/tip/height") {
          return 100;
        }
        if (url === `/tx/${root.txid}`) {
          return { status: { confirmed: false } };
        }
        if (url === `/tx/${root.parentTxid}/outspends`) {
          const rows: Array<Record<string, unknown>> = Array.from(
            { length: root.parentVout + 1 },
            () => ({ spent: false }),
          );
          rows[root.parentVout] = { spent: true };
          return rows;
        }
        if (url.endsWith("/outspends")) {
          return [];
        }
        throw new EsploraError("not found", false);
      },
      post: async () => "",
    };
    const got = await observeExit(es, record);
    expect(got.spends.get(`${root.parentTxid}:${root.parentVout}`)).toBe(root.txid);
    expect(got.unidentifiedSpends?.has(`${root.parentTxid}:${root.parentVout}`)).not.toBe(true);
  });

  it("marks txid-less foreign spends unidentified and endpoint 404s unknown rather than unspent", async () => {
    const record = at(RECORDS, 0);
    const root = at(record.transactions, 0);
    const key = `${root.parentTxid}:${root.parentVout}`;
    const txidLess = {
      get: async (url: string) => {
        if (url === "/blocks/tip/height") {
          return 100;
        }
        if (url === `/tx/${root.parentTxid}`) {
          return { status: { confirmed: true, block_height: 10 } };
        }
        if (url === `/tx/${root.parentTxid}/outspends`) {
          const rows: Array<Record<string, unknown>> = Array.from(
            { length: root.parentVout + 1 },
            () => ({ spent: false }),
          );
          rows[root.parentVout] = { spent: true };
          return rows;
        }
        if (url.endsWith("/outspends")) {
          return [];
        }
        throw new EsploraError("not found", false);
      },
      post: async () => "",
    };
    const foreign = await observeExit(txidLess, record);
    expect(foreign.unidentifiedSpends?.has(key)).toBe(true);
    expect(deriveExitStatus(record, foreign).status).toStrictEqual({
      phase: "blocked",
      reason: "conflict (unidentified spender)",
    });

    const missingEndpoint = {
      get: async (url: string) => {
        if (url === "/blocks/tip/height") {
          return 100;
        }
        if (url === `/tx/${root.parentTxid}`) {
          return { status: { confirmed: true, block_height: 10 } };
        }
        throw new EsploraError("not found", false);
      },
      post: async () => "",
    };
    const unknown = await observeExit(missingEndpoint, record);
    expect(unknown.unknownSpends?.has(key)).toBe(true);
    expect(unknown.spends.has(key)).toBe(false);
    const derived = deriveExitStatus(record, unknown);
    expect(derived.status.phase).not.toBe("ready");
    expect(derived.status).toStrictEqual({ phase: "blocked", reason: "spend status unavailable" });
    const previous: SparkExitState = {
      leafId: record.leafId,
      amountSats: record.amountSats,
      count: record.transactions.length,
      confirmed: 0,
      status: { phase: "waiting-timelock", index: 0, txid: root.txid, blocks: 2, readyHeight: 12 },
    };
    expect(deriveExitStatus(record, unknown, previous)).toStrictEqual(previous);
  });

  it("keeps the runner's previous derivation when outspends is definitively unavailable", async () => {
    const record = at(RECORDS, 0);
    const root = at(record.transactions, 0);
    const col = createMemoryEngineStore({ collections: new Map() }).collection(
      "spark-unilateral-exits:test",
    );
    await putExitRecord(col, record);
    let outspendsAvailable = true;
    const es = {
      get: async (url: string) => {
        if (url === "/blocks/tip/height") {
          return 100;
        }
        if (url === `/tx/${root.parentTxid}`) {
          return { status: { confirmed: true, block_height: 10 } };
        }
        if (url.endsWith("/outspends")) {
          if (!outspendsAvailable) {
            throw new EsploraError("not found", false);
          }
          return Array.from({ length: 32 }, () => ({ spent: false }));
        }
        throw new EsploraError("not found", false);
      },
      post: async () => "",
    };
    const runner = new SparkUnilateralExits(
      {
        network: "regtest",
        l1: () => es,
        logger: { warn: () => {} },
        onChange: () => {},
      },
      col,
      () => () => {},
    );
    const first = await runner.tick();
    expect(first[record.leafId]?.status.phase).toBe("ready");
    outspendsAvailable = false;
    const second = await runner.tick();
    expect(second[record.leafId]).toStrictEqual(first[record.leafId]);
  });

  it("rebroadcasts a signed sweep, confirms it, and derives identically after restart", async () => {
    const base = at(RECORDS, 0);
    const refund = at(base.transactions, 13);
    const sweepTx = TXID(0x70);
    const stored: SparkExitRecord = {
      ...base,
      sweep: {
        state: "signed",
        address: "bc1qdestination",
        feeRateSatPerVbyte: 1,
        feeSats: 100,
        amountSats: 400,
        refundTxid: refund.txid,
        txid: sweepTx,
        hex: "aa",
      },
    };
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const store = createMemoryEngineStore(backing);
    const col = store.collection("spark-unilateral-exits:test");
    await putExitRecord(col, stored);
    let posts = 0;
    let confirmSweep = false;
    const es = {
      get: async (url: string) => {
        if (url === "/blocks/tip/height") {
          return 100;
        }
        if (url === `/tx/${sweepTx}`) {
          return {
            status: confirmSweep ? { confirmed: true, block_height: 90 } : { confirmed: false },
          };
        }
        if (/^\/tx\/[0-9a-f]{64}$/.test(url)) {
          throw new EsploraError("not found", false);
        }
        return [];
      },
      post: async (url: string, body: string) => {
        expect(url).toBe("/tx");
        expect(body).toBe("aa");
        posts += 1;
        return "";
      },
    };
    const states: Array<Readonly<Record<string, SparkExitState>>> = [];
    let timers = 0;
    const opts = {
      network: "regtest" as const,
      l1: () => es as never,
      logger: { warn: () => {} },
      onChange: (s: Readonly<Record<string, SparkExitState>>) => {
        states.push(s);
      },
    };
    const runner = new SparkUnilateralExits(opts, col, () => {
      timers += 1;
      return () => {};
    });
    const first = await runner.tick();
    expect(posts).toBe(1);
    expect(first[base.leafId]?.status).toStrictEqual({ phase: "sweeping", txid: sweepTx });
    const reloadedBroadcast = await loadExitRecords(col, { warn: () => {} });
    expect(reloadedBroadcast.get(base.leafId)?.sweep?.state).toBe("broadcast");
    confirmSweep = true;
    const secondRunner = new SparkUnilateralExits(opts, col, () => {
      timers += 1;
      return () => {};
    });
    const second = await secondRunner.tick();
    expect(posts).toBe(1);
    expect(second[base.leafId]?.status).toStrictEqual({ phase: "done", txid: sweepTx });
    const reloadedConfirmed = await loadExitRecords(col, { warn: () => {} });
    expect(reloadedConfirmed.get(base.leafId)?.sweep?.state).toBe("confirmed");
    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(timers).toBeGreaterThan(0);
  });

  it("marks a signed sweep failed when the node definitely refuses it and does not know it", async () => {
    const base = at(RECORDS, 0);
    const refund = at(base.transactions, 13);
    const sweepTx = TXID(0x71);
    const stored: SparkExitRecord = {
      ...base,
      sweep: {
        state: "signed",
        address: "bc1qdestination",
        feeRateSatPerVbyte: 1,
        feeSats: 100,
        amountSats: 400,
        refundTxid: refund.txid,
        txid: sweepTx,
        hex: "aa",
      },
    };
    const col = createMemoryEngineStore({ collections: new Map() }).collection(
      "spark-unilateral-exits:test",
    );
    await putExitRecord(col, stored);
    const es = {
      get: async (url: string) => {
        if (url === "/blocks/tip/height") {
          return 100;
        }
        if (/^\/tx\/[0-9a-f]{64}$/.test(url)) {
          throw new EsploraError("not found", false);
        }
        return [];
      },
      post: async () => {
        throw new EsploraError("bad-txns-inputs-missingorspent", false);
      },
    };
    const runner = new SparkUnilateralExits(
      {
        network: "regtest",
        l1: () => es,
        logger: { warn: () => {} },
        onChange: () => {},
      },
      col,
      () => () => {},
    );
    await runner.tick();
    const loaded = await loadExitRecords(col, { warn: () => {} });
    expect(loaded.get(base.leafId)?.sweep).toMatchObject({
      state: "failed",
      txid: sweepTx,
      error: expect.stringContaining("bad-txns-inputs-missingorspent"),
    });
  });
});

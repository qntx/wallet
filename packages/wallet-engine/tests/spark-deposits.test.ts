import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";
import { describe, expect, it, vi } from "vite-plus/test";

import { bitcoinAddressScript, SparkInputError, SparkRequestError } from "@qntx/spark";
import type { SparkClient, SparkEvent, StaticDepositUtxo } from "@qntx/spark";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import { EsploraError } from "../src/chains/bitcoin.ts";
import { SparkController } from "../src/spark/controller.ts";
import { DEPOSIT_SCAN_MS, SparkDeposits } from "../src/spark/deposits.ts";
import type { SparkDeposit } from "../src/spark/deposits.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { manualTimers } from "./support/timers.ts";

const REF: SparkAccountRef = { walletId: "w1", groupIndex: 0, network: "regtest" };
const KEY = "w1:0:regtest";
const PK = new Uint8Array(33).fill(2);

type DepositTx = { readonly txid: string; readonly raw: Uint8Array; readonly amountSats: number };

const depositTx = (seed: number, amountSats: number): DepositTx => {
  const script = new Uint8Array(22);
  script[1] = 20;
  script.fill(seed, 2);
  const tx = new Transaction({ version: 2, allowUnknownOutputs: true });
  tx.addInput({ txid: String(seed).padStart(2, "0").repeat(32), index: 0, sequence: 0xffffffff });
  tx.addOutput({ script, amount: BigInt(amountSats) });
  tx.addOutput({ script: new Uint8Array([0x51]), amount: 1n });
  return { txid: tx.id, raw: tx.toBytes(true, false), amountSats };
};

const keyOf = (outpoint: { readonly txid: string; readonly vout: number }): string =>
  `${outpoint.txid}:${outpoint.vout}`;

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve: ((value: T | PromiseLike<T>) => void) | undefined;
  const promise = new Promise<T>((_resolve) => {
    resolve = _resolve;
  });
  return {
    promise,
    resolve: (value) => {
      if (resolve === undefined) {
        throw new Error("deferred already settled");
      }
      resolve(value);
    },
  };
}

function fakeDeposits() {
  const all: Array<{ readonly tx: DepositTx; readonly vout: number }> = [];
  const claimed = new Set<string>();
  const errors = new Map<string, Error[]>();
  const rawCalls: string[] = [];
  const listCalls: number[] = [];
  const claimCalls: Array<{
    readonly txid: string;
    readonly vout: number;
    readonly maxFeeSats: number;
  }> = [];
  const refundCalls: Array<{
    readonly txid: string;
    readonly vout: number;
    readonly destinationAddress: string;
    readonly feeRateSatPerVbyte: number;
  }> = [];
  const statuses = new Map<string, unknown>();
  const posted = new Map<string, string>();
  const postCalls: string[] = [];
  let postError: EsploraError | undefined;
  let refundMode: "correct" | "wrong-amount" | "extra-output" | "wrong-outpoint" = "correct";
  let refundError: Error | undefined;
  let listingError: Error | undefined;
  let claimGate: Promise<void> | undefined;
  const fake = {
    quoteFeeSats: 100,
    balanceSats: 42,
    all,
    claimed,
    errors,
    rawCalls,
    listCalls,
    claimCalls,
    refundCalls,
    statuses,
    posted,
    postCalls,
    setPostError(error: EsploraError | undefined): void {
      postError = error;
    },
    setRefundMode(mode: typeof refundMode): void {
      refundMode = mode;
    },
    setRefundError(error: Error | undefined): void {
      refundError = error;
    },
    add(tx: DepositTx, vout = 0): void {
      all.push({ tx, vout });
    },
    setListingError(error: Error | undefined): void {
      listingError = error;
    },
    setClaimGate(gate: Promise<void> | undefined): void {
      claimGate = gate;
    },
    client: {
      deposits: {
        staticAddress: async () => Promise.resolve("bcrt1static"),
        staticUtxos: async (): Promise<ReadonlyArray<StaticDepositUtxo>> => {
          await Promise.resolve();
          listCalls.push(listCalls.length + 1);
          if (listingError !== undefined) {
            throw listingError;
          }
          return all
            .filter(({ tx, vout }) => !claimed.has(`${tx.txid}:${vout}`))
            .map(({ tx, vout }) => ({ txid: tx.txid, vout }));
        },
        claimStatic: async (options: {
          readonly txid: string;
          readonly vout: number;
          readonly maxFeeSats: number;
        }) => {
          claimCalls.push(options);
          const key = keyOf(options);
          const error = errors.get(key)?.shift();
          if (error !== undefined) {
            throw error;
          }
          if (fake.quoteFeeSats > options.maxFeeSats) {
            throw new SparkInputError(
              `claimStatic: quoted fee ${fake.quoteFeeSats} exceeds maxFeeSats ${options.maxFeeSats}`,
            );
          }
          await claimGate;
          const row = all.find(({ tx, vout }) => tx.txid === options.txid && vout === options.vout);
          if (row === undefined) {
            throw new Error("unknown deposit");
          }
          claimed.add(key);
          fake.balanceSats += row.tx.amountSats - fake.quoteFeeSats;
          return {
            creditAmountSats: row.tx.amountSats - fake.quoteFeeSats,
            feeSats: fake.quoteFeeSats,
            leaves: [],
          };
        },
        refundStatic: async (options: {
          readonly txid: string;
          readonly vout: number;
          readonly destinationAddress: string;
          readonly feeRateSatPerVbyte: number;
        }) => {
          refundCalls.push(options);
          await Promise.resolve();
          if (refundError !== undefined) {
            throw refundError;
          }
          const row = all.find(({ tx, vout }) => tx.txid === options.txid && vout === options.vout);
          if (row === undefined) {
            throw new Error("unknown deposit");
          }
          const feeSats = options.feeRateSatPerVbyte * 194;
          const amount = row.tx.amountSats - feeSats + (refundMode === "wrong-amount" ? 1 : 0);
          const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
          tx.addInput({
            txid: refundMode === "wrong-outpoint" ? "00".repeat(32) : options.txid,
            index: options.vout,
            sequence: 0xffffffff,
          });
          tx.addOutput({
            script: bitcoinAddressScript(options.destinationAddress, "regtest"),
            amount: BigInt(amount),
          });
          if (refundMode === "extra-output") {
            tx.addOutput({ script: new Uint8Array([0x51]), amount: 1n });
          }
          return { transaction: tx.toBytes(true, false), txid: tx.id };
        },
      },
    },
  };
  const l1 = {
    get: async (path: string): Promise<unknown> => {
      await Promise.resolve();
      if (path === "/fee-estimates") {
        return { "1": 2, "3": 2, "6": 1, "144": 1 };
      }
      const match = /^\/tx\/([0-9a-f]+)\/hex$/.exec(path);
      if (match?.[1] !== undefined) {
        const [, txid] = match;
        rawCalls.push(txid);
        const row = all.find(({ tx }) => tx.txid === txid);
        if (row === undefined) {
          throw new Error("unknown transaction");
        }
        return hex.encode(row.tx.raw);
      }
      const fullTx = /^\/tx\/([0-9a-f]+)$/.exec(path);
      if (fullTx?.[1] !== undefined) {
        const value = statuses.get(fullTx[1]);
        if (value !== undefined) {
          return { status: value };
        }
        throw new EsploraError(`esplora ${path}: 404`, false);
      }
      const status = /^\/tx\/([0-9a-f]+)\/status$/.exec(path);
      if (status?.[1] !== undefined) {
        // Real providers answer this even for unknown txids; existence must never be inferred here.
        return statuses.get(status[1]) ?? { confirmed: false };
      }
      throw new Error(`unexpected esplora get ${path}`);
    },
    post: async (path: string, body: string): Promise<unknown> => {
      await Promise.resolve();
      if (path !== "/tx") {
        throw new Error(`unexpected esplora post ${path}`);
      }
      postCalls.push(body);
      if (postError !== undefined) {
        throw postError;
      }
      const txid = Transaction.fromRaw(hex.decode(body), {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
      }).id;
      posted.set(txid, body);
      statuses.set(txid, { confirmed: false });
      return txid;
    },
  };
  return Object.assign(fake, { l1 });
}

function claimerRig(options: { readonly maxFee?: (amountSats: number) => number } = {}) {
  const fake = fakeDeposits();
  const timers = manualTimers();
  const states: Array<ReadonlyArray<SparkDeposit>> = [];
  const warnings: string[] = [];
  const store = createMemoryEngineStore();
  const collection = store.collection("refunds");
  let claimedCount = 0;
  const claimer = new SparkDeposits({
    client: fake.client as unknown as SparkClient,
    collection,
    l1: () => fake.l1,
    network: "regtest",
    maxFee: options.maxFee ?? (() => 5000),
    setTimer: timers.setTimer,
    logger: {
      warn: (message) => {
        warnings.push(message);
      },
    },
    onChange: (deposits) => {
      states.push([...deposits]);
    },
    onClaimed: () => {
      claimedCount += 1;
    },
  });
  return { fake, timers, states, warnings, collection, claimer, claimedCount: () => claimedCount };
}

const listed = (tx: DepositTx): string => `${tx.txid}:0`;

describe("SparkDeposits", () => {
  it("claims two outpoints independently in one scan", async () => {
    const a = depositTx(1, 10_000);
    const b = depositTx(2, 20_000);
    const r = claimerRig();
    r.fake.add(a);
    r.fake.add(b);
    await r.claimer.scan();
    expect(r.fake.claimCalls).toHaveLength(2);
    expect(new Set(r.fake.claimCalls.map((call) => call.txid))).toStrictEqual(
      new Set([a.txid, b.txid]),
    );
    expect(r.fake.claimCalls.every((call) => call.maxFeeSats === 5000)).toBe(true);
    expect(r.states.at(-1)).toStrictEqual([]);
    expect(r.claimedCount()).toBe(2);
  });

  it("a restarted claimer claims only what the operator still lists", async () => {
    const a = depositTx(3, 10_000);
    const b = depositTx(4, 20_000);
    const first = claimerRig();
    first.fake.add(a);
    await first.claimer.scan();
    expect(first.fake.claimed.has(listed(a))).toBe(true);
    first.fake.add(b);
    first.fake.claimCalls.length = 0;

    const timers = manualTimers();
    const secondClaimer = new SparkDeposits({
      client: first.fake.client as unknown as SparkClient,
      collection: createMemoryEngineStore().collection("refunds"),
      l1: () => first.fake.l1,
      network: "regtest",
      maxFee: () => 5000,
      setTimer: timers.setTimer,
      logger: { warn: () => undefined },
      onChange: () => undefined,
      onClaimed: () => undefined,
    });
    await secondClaimer.scan();
    expect(first.fake.claimCalls).toHaveLength(1);
    expect(first.fake.claimCalls[0]?.txid).toBe(b.txid);
  });

  it("a partial failure leaves the failed outpoint listed and retries it next scan", async () => {
    const a = depositTx(5, 10_000);
    const b = depositTx(6, 20_000);
    const r = claimerRig();
    r.fake.add(a);
    r.fake.add(b);
    r.fake.errors.set(`${a.txid}:0`, [new Error("boom")]);
    await r.claimer.scan();
    expect(r.fake.claimed.has(`${b.txid}:0`)).toBe(true);
    expect(r.states.at(-1)).toStrictEqual([
      { txid: a.txid, vout: 0, amountSats: a.amountSats, errorCategory: "internal" },
    ]);
    await r.claimer.scan();
    expect(r.fake.claimed.has(`${a.txid}:0`)).toBe(true);
    expect(r.states.at(-1)).toStrictEqual([]);
  });

  it("a quote above the cap is categorized and a lower later quote claims", async () => {
    const a = depositTx(7, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    r.fake.quoteFeeSats = 6000;
    await r.claimer.scan();
    expect(r.fake.claimed.size).toBe(0);
    expect(r.states.at(-1)).toStrictEqual([
      { txid: a.txid, vout: 0, amountSats: a.amountSats, errorCategory: "rejected" },
    ]);
    r.fake.quoteFeeSats = 1000;
    await r.claimer.scan();
    expect(r.fake.claimed.has(`${a.txid}:0`)).toBe(true);
    expect(r.states.at(-1)).toStrictEqual([]);
  });

  it("manual claim with a user-consented higher cap succeeds where auto was blocked", async () => {
    const a = depositTx(8, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    r.fake.quoteFeeSats = 6000;
    await r.claimer.scan();
    expect(r.fake.claimed.size).toBe(0);
    const result = await r.claimer.claim({ txid: a.txid, vout: 0 }, 7000);
    expect(result.feeSats).toBe(6000);
    expect(r.fake.claimed.has(`${a.txid}:0`)).toBe(true);
    expect(r.states.at(-1)).toStrictEqual([]);
  });

  it("manual claim while the automatic attempt is in flight is rejected", async () => {
    const a = depositTx(9, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const gate = deferred();
    r.fake.setClaimGate(gate.promise);
    const scan = r.claimer.scan();
    await vi.waitFor(() => {
      expect(r.fake.claimCalls).toHaveLength(1);
    });
    await expect(r.claimer.claim({ txid: a.txid, vout: 0 }, 9000)).rejects.toMatchObject({
      category: "rejected",
    });
    gate.resolve();
    await scan;
    expect(r.fake.claimed.has(`${a.txid}:0`)).toBe(true);
  });

  it("stop ends scanning and suppresses callbacks", async () => {
    const a = depositTx(10, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    r.claimer.start();
    expect(r.timers.armed(DEPOSIT_SCAN_MS)).toBe(1);
    r.claimer.stop();
    expect(r.timers.armed(DEPOSIT_SCAN_MS)).toBe(0);
    await r.claimer.scan();
    expect(r.fake.listCalls).toHaveLength(0);
    expect(r.states).toHaveLength(0);
  });

  it.each([-1, Number.NaN])("an invalid host fee cap refuses before claimStatic", async (cap) => {
    const a = depositTx(11, 10_000);
    const r = claimerRig({ maxFee: () => cap });
    r.fake.add(a);
    await r.claimer.scan();
    expect(r.fake.claimCalls).toHaveLength(0);
    expect(r.states.at(-1)?.[0]?.errorCategory).toBe("internal");
  });

  it("a listing failure keeps the previous list", async () => {
    const a = depositTx(12, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    r.fake.errors.set(`${a.txid}:0`, [new Error("boom")]);
    await r.claimer.scan();
    const before = r.states.at(-1);
    expect(before).toHaveLength(1);
    r.fake.setListingError(new TypeError("fetch failed"));
    await r.claimer.scan();
    expect(r.states.at(-1)).toStrictEqual(before);
    expect(r.fake.claimCalls).toHaveLength(1);
    r.fake.setListingError(undefined);
    await r.claimer.scan();
    expect(r.states.at(-1)).toStrictEqual([]);
  });

  it("concurrent scans share the running pass", async () => {
    const a = depositTx(13, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const gate = deferred<ReadonlyArray<StaticDepositUtxo>>();
    const original = r.fake.client.deposits.staticUtxos;
    r.fake.client.deposits.staticUtxos = async () => gate.promise;
    const first = r.claimer.scan();
    const second = r.claimer.scan();
    expect(second).toBe(first);
    gate.resolve([{ txid: a.txid, vout: 0 }]);
    await first;
    r.fake.client.deposits.staticUtxos = original;
    expect(r.fake.claimed.has(`${a.txid}:0`)).toBe(true);
  });
});

function controllerRig(existing?: ReturnType<typeof fakeDeposits>) {
  const fake = existing ?? fakeDeposits();
  const timers = manualTimers();
  const client = {
    identityPublicKey: async () => Promise.resolve(PK),
    balance: async () => Promise.resolve(fake.balanceSats),
    transfers: {
      claimPending: async () => Promise.resolve({ leaves: [], failures: [] }),
      claim: async () => Promise.resolve([]),
      history: async () => Promise.resolve({ payments: [], nextOffset: undefined }),
    },
    tokens: {
      balances: async () => Promise.resolve([]),
    },
    deposits: fake.client.deposits,
    events: (signal?: AbortSignal) =>
      (async function* (): AsyncGenerator<SparkEvent> {
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => {
            resolve();
          });
        });
        yield* [];
      })(),
    close: () => undefined,
  } as unknown as SparkClient;
  const store = createMemoryEngineStore();
  const approvals: unknown[] = [];
  let l1Calls = 0;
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
    fetch: async () => Promise.reject(new Error("no fetch")),
    now: () => 0,
    logger: { warn: () => undefined },
    createClient: () => client,
    l1: () => {
      l1Calls += 1;
      return fake.l1;
    },
  });
  return { fake, timers, controller, client, store, approvals, l1Calls: () => l1Calls };
}

describe("SparkController static deposits", () => {
  it("scans on the catch-up pass, exposes deposits, claims manually and refreshes balance", async () => {
    const a = depositTx(14, 10_000);
    const r = controllerRig();
    r.fake.add(a);
    r.fake.quoteFeeSats = 6000;
    r.controller.setAccounts([REF]);
    r.controller.setStore(createMemoryEngineStore());
    await r.controller.init();
    await vi.waitFor(() => {
      expect(r.controller.getState().accounts[KEY]?.deposits).toStrictEqual([
        { txid: a.txid, vout: 0, amountSats: a.amountSats, errorCategory: "rejected" },
      ]);
    });
    expect(r.fake.listCalls.length).toBeGreaterThan(0);
    await expect(r.controller.depositAddress(REF)).resolves.toBe("bcrt1static");
    await r.controller.claimDeposit(REF, { txid: a.txid, vout: 0, maxFeeSats: 7000 });
    await vi.waitFor(() => {
      expect(r.controller.getState().accounts[KEY]?.balanceSats).toBe(42 + 10_000 - 6000);
    });
    expect(r.controller.getState().accounts[KEY]?.deposits).toStrictEqual([]);
    await r.controller.lockAll();
  });

  it("resolves the L1 endpoint lazily, not when the account connects", async () => {
    const r = controllerRig();
    r.controller.setAccounts([REF]);
    r.controller.setStore(r.store);
    await r.controller.init();
    expect(r.l1Calls()).toBe(0);
    await r.controller.lockAll();
  });

  it("lockAll stops the deposit scan timer", async () => {
    const r = controllerRig();
    r.controller.setAccounts([REF]);
    r.controller.setStore(createMemoryEngineStore());
    await r.controller.init();
    expect(r.timers.armed(DEPOSIT_SCAN_MS)).toBe(1);
    await r.controller.lockAll();
    expect(r.timers.armed(DEPOSIT_SCAN_MS)).toBe(0);
  });
});

const REFUND_ADDRESS = "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz";
const MAINNET_ADDRESS = "bc1pmfr3p9j00pfxjh0zmgp99y8zftmd3s5pmedqhyptwy6lm87hf5sspknck9";

const refundParams = (
  tx: DepositTx,
  quote: { amountSats: number; feeSats: number; feeRateSatPerVbyte: number },
  commit: () => void = () => undefined,
) => ({
  txid: tx.txid,
  vout: 0,
  address: REFUND_ADDRESS,
  feeRateSatPerVbyte: quote.feeRateSatPerVbyte,
  amountSats: quote.amountSats,
  feeSats: quote.feeSats,
  commit,
});

const noopApprove = async (): Promise<void> => {
  await Promise.resolve();
};

describe("SparkDeposits refunds", () => {
  it("warns and skips a malformed persisted refund record", async () => {
    const a = depositTx(29, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    await r.collection.put(`${a.txid}:0`, new TextEncoder().encode("not json"));
    await r.claimer.load();
    expect(
      r.warnings.some((warning) => warning.includes("malformed spark deposit refund record")),
    ).toBe(true);
    await expect(
      r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS }),
    ).resolves.toMatchObject({ utxoSats: 10_000 });
  });

  it("quotes a listed refund at the normal fee tier", async () => {
    const a = depositTx(30, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    await expect(
      r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS }),
    ).resolves.toStrictEqual({
      utxoSats: 10_000,
      amountSats: 9612,
      feeSats: 388,
      feeRateSatPerVbyte: 2,
    });
  });

  it("refuses an unlisted outpoint, dust output and other-network address", async () => {
    const small = depositTx(31, 500);
    const r = claimerRig();
    r.fake.add(small);
    await expect(
      r.claimer.quoteRefund({ txid: "00".repeat(32), vout: 0, address: REFUND_ADDRESS }),
    ).rejects.toMatchObject({ category: "rejected", message: "not listed by the operator" });
    await expect(
      r.claimer.quoteRefund({ txid: small.txid, vout: 0, address: REFUND_ADDRESS }),
    ).rejects.toMatchObject({ category: "insufficient-funds" });
    const a = depositTx(32, 10_000);
    r.fake.add(a);
    await expect(
      r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: MAINNET_ADDRESS }),
    ).rejects.toMatchObject({ category: "rejected" });
  });

  it("signs, validates, broadcasts, confirms and skips claiming a recorded refund", async () => {
    const a = depositTx(33, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    let commits = 0;
    let approvals = 0;
    const result = await r.claimer.refund(
      refundParams(a, quote, () => {
        commits += 1;
      }),
      async () => {
        await Promise.resolve();
        approvals += 1;
      },
    );
    expect(approvals).toBe(1);
    expect(commits).toBe(1);
    expect(r.fake.refundCalls).toHaveLength(1);
    expect(r.fake.postCalls).toHaveLength(1);
    expect(result.txid).toBe([...r.fake.posted.keys()][0]);
    await expect(r.claimer.claim({ txid: a.txid, vout: 0 }, 9000)).rejects.toMatchObject({
      category: "rejected",
    });
    r.fake.statuses.set(result.txid, { confirmed: true });
    await r.claimer.scan();
    expect(r.fake.claimCalls).toHaveLength(0);
    expect(r.states.at(-1)?.[0]?.refund).toStrictEqual({
      state: "confirmed",
      address: REFUND_ADDRESS,
      amountSats: quote.amountSats,
      feeSats: quote.feeSats,
      txid: result.txid,
    });
  });

  it.each(["wrong-amount", "extra-output", "wrong-outpoint"] as const)(
    "a mismatched returned refund (%s) is not broadcast",
    async (mode) => {
      const a = depositTx(34, 10_000);
      const r = claimerRig();
      r.fake.add(a);
      r.fake.setRefundMode(mode);
      r.fake.quoteFeeSats = 6000;
      const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
      await expect(r.claimer.refund(refundParams(a, quote), noopApprove)).rejects.toMatchObject({
        category: "internal",
      });
      expect(r.fake.postCalls).toHaveLength(0);
      await r.claimer.scan();
      expect(r.states.at(-1)?.[0]?.refund?.state).toBe("failed");
    },
  );

  it("a definite refund input error marks failed and the next scan claims the deposit", async () => {
    const a = depositTx(42, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const error = new SparkInputError("refundStatic: output is below dust");
    r.fake.setRefundError(error);
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    await expect(r.claimer.refund(refundParams(a, quote), noopApprove)).rejects.toBe(error);
    await r.claimer.scan();
    expect(r.fake.claimCalls).toHaveLength(1);
    expect(r.fake.claimed.has(`${a.txid}:0`)).toBe(true);
    expect(r.states.at(-1)).toStrictEqual([]);
  });

  it("a refund request error stays signing and blocks claiming", async () => {
    const a = depositTx(43, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const error = new SparkRequestError("operator unavailable", { code: "unavailable" });
    r.fake.setRefundError(error);
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    await expect(r.claimer.refund(refundParams(a, quote), noopApprove)).rejects.toBe(error);
    await r.claimer.scan();
    expect(r.fake.claimCalls).toHaveLength(0);
    expect(r.states.at(-1)?.[0]?.refund?.state).toBe("signing");
  });

  it("a transient broadcast failure stays signed and the next scan rebroadcasts", async () => {
    const a = depositTx(35, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    r.fake.setPostError(new EsploraError("esplora /tx: 500", true));
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    const result = await r.claimer.refund(refundParams(a, quote), noopApprove);
    expect(r.fake.posted.size).toBe(0);
    await expect(
      r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS }),
    ).rejects.toMatchObject({ category: "duplicate" });
    r.fake.setPostError(undefined);
    await r.claimer.scan();
    expect(r.fake.posted.has(result.txid)).toBe(true);
    expect(r.states.at(-1)?.[0]?.refund?.state).toBe("broadcast");
  });

  it("a definitive unknown broadcast failure marks failed and allows a fresh quote", async () => {
    const a = depositTx(36, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    r.fake.setPostError(new EsploraError("esplora /tx: 400", false));
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    await expect(r.claimer.refund(refundParams(a, quote), noopApprove)).rejects.toMatchObject({
      category: "rejected",
    });
    await expect(
      r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS }),
    ).resolves.toMatchObject({ amountSats: quote.amountSats });
  });

  it("a definitive failure for a transaction the endpoint knows is broadcast", async () => {
    const a = depositTx(37, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    const original = r.fake.client.deposits.refundStatic;
    r.fake.client.deposits.refundStatic = async (options) => {
      const result = await original(options);
      r.fake.statuses.set(result.txid, { confirmed: false });
      return result;
    };
    r.fake.setPostError(new EsploraError("esplora /tx: 400", false));
    const result = await r.claimer.refund(refundParams(a, quote), noopApprove);
    expect(result.txid).toMatch(/^[0-9a-f]{64}$/);
    await r.claimer.scan();
    expect(r.states.at(-1)?.[0]?.refund?.state).toBe("broadcast");
  });

  it("operator delisting deletes the record and deposit; continued listing keeps it", async () => {
    const a = depositTx(38, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    await r.claimer.refund(refundParams(a, quote), noopApprove);
    await r.claimer.scan();
    expect(r.states.at(-1)?.[0]?.refund?.state).toBe("broadcast");
    r.fake.claimed.add(`${a.txid}:0`);
    await r.claimer.scan();
    expect(r.states.at(-1)).toStrictEqual([]);
  });
});

describe("SparkController static deposit refunds", () => {
  const VERIFY = { kind: "password", password: "pw" } as const;

  const start = async (r: ReturnType<typeof controllerRig>): Promise<void> => {
    r.fake.quoteFeeSats = 6000;
    r.controller.setAccounts([REF]);
    r.controller.setStore(r.store);
    await r.controller.init();
  };

  it("passes the exact onchain intent to the kernel approval", async () => {
    const a = depositTx(40, 10_000);
    const r = controllerRig();
    r.fake.add(a);
    await start(r);
    const quote = await r.controller.quoteDepositRefund(REF, {
      txid: a.txid,
      vout: 0,
      address: REFUND_ADDRESS,
    });
    const result = await r.controller.refundDeposit(REF, {
      txid: a.txid,
      vout: 0,
      address: REFUND_ADDRESS,
      feeRateSatPerVbyte: quote.feeRateSatPerVbyte,
      amountSats: quote.amountSats,
      feeSats: quote.feeSats,
      verify: VERIFY,
      commit: () => undefined,
    });
    expect(result.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(r.approvals).toStrictEqual([
      {
        account: REF,
        intent: {
          kind: "onchain",
          address: REFUND_ADDRESS,
          amountSats: quote.amountSats,
          maxFeeSats: quote.feeSats,
        },
        verify: VERIFY,
      },
    ]);
    await r.controller.lockAll();
  });

  it("a crash in signing forces the persisted quote and a re-sign yields the same txid", async () => {
    const a = depositTx(41, 10_000);
    const first = controllerRig();
    first.fake.add(a);
    await start(first);
    const quote = await first.controller.quoteDepositRefund(REF, {
      txid: a.txid,
      vout: 0,
      address: REFUND_ADDRESS,
    });
    await expect(
      first.controller.refundDeposit(REF, {
        txid: a.txid,
        vout: 0,
        address: REFUND_ADDRESS,
        feeRateSatPerVbyte: quote.feeRateSatPerVbyte,
        amountSats: quote.amountSats,
        feeSats: quote.feeSats,
        verify: VERIFY,
        commit: () => {
          throw new Error("crash");
        },
      }),
    ).rejects.toMatchObject({ message: "spark action failed" });
    await first.controller.lockAll();

    const expected = await first.fake.client.deposits.refundStatic({
      txid: a.txid,
      vout: 0,
      destinationAddress: REFUND_ADDRESS,
      feeRateSatPerVbyte: quote.feeRateSatPerVbyte,
    });
    const second = controllerRig(first.fake);
    second.controller.setAccounts([REF]);
    second.controller.setStore(first.store);
    await second.controller.init();
    await expect(
      second.controller.quoteDepositRefund(REF, {
        txid: a.txid,
        vout: 0,
        address: MAINNET_ADDRESS,
      }),
    ).rejects.toMatchObject({ category: "rejected" });
    await expect(
      second.controller.quoteDepositRefund(REF, {
        txid: a.txid,
        vout: 0,
        address: REFUND_ADDRESS,
      }),
    ).resolves.toStrictEqual(quote);
    const resigned = await second.controller.refundDeposit(REF, {
      txid: a.txid,
      vout: 0,
      address: REFUND_ADDRESS,
      feeRateSatPerVbyte: quote.feeRateSatPerVbyte,
      amountSats: quote.amountSats,
      feeSats: quote.feeSats,
      verify: VERIFY,
      commit: () => undefined,
    });
    const signedTxid = resigned.txid;
    expect(signedTxid).toMatch(/^[0-9a-f]{64}$/);
    await expect(
      second.controller.quoteDepositRefund(REF, {
        txid: a.txid,
        vout: 0,
        address: REFUND_ADDRESS,
      }),
    ).rejects.toMatchObject({ category: "duplicate" });
    expect(second.fake.refundCalls.at(-1)?.txid).toBe(a.txid);
    expect(signedTxid).toBe(expected.txid);
    expect(signedTxid).toBe([...first.fake.posted.keys()][0]);
    await second.controller.lockAll();
  });
});

describe("SparkDeposits claim/refund exclusion", () => {
  it("a refund refuses while a claim attempt is in flight", async () => {
    const a = depositTx(50, 10_000);
    const r = claimerRig();
    r.fake.add(a);
    const gate = deferred();
    r.fake.setClaimGate(gate.promise);
    const claim = r.claimer.claim({ txid: a.txid, vout: 0 }, 9000);
    await vi.waitFor(() => {
      expect(r.fake.claimCalls).toHaveLength(1);
    });
    const quote = await r.claimer.quoteRefund({ txid: a.txid, vout: 0, address: REFUND_ADDRESS });
    await expect(r.claimer.refund(refundParams(a, quote), noopApprove)).rejects.toMatchObject({
      category: "rejected",
    });
    gate.resolve();
    await claim;
  });

  it("claimDeposit refuses while a refund is executing", async () => {
    const a = depositTx(51, 10_000);
    const r = controllerRig();
    r.fake.add(a);
    r.fake.quoteFeeSats = 6000;
    const gate = deferred();
    const original = r.fake.client.deposits.refundStatic;
    r.fake.client.deposits.refundStatic = async (options) => {
      await gate.promise;
      return original(options);
    };
    r.controller.setAccounts([REF]);
    r.controller.setStore(r.store);
    await r.controller.init();
    const quote = await r.controller.quoteDepositRefund(REF, {
      txid: a.txid,
      vout: 0,
      address: REFUND_ADDRESS,
    });
    const refund = r.controller.refundDeposit(REF, {
      txid: a.txid,
      vout: 0,
      address: REFUND_ADDRESS,
      feeRateSatPerVbyte: quote.feeRateSatPerVbyte,
      amountSats: quote.amountSats,
      feeSats: quote.feeSats,
      verify: { kind: "password", password: "pw" },
      commit: () => undefined,
    });
    await vi.waitFor(() => {
      expect(r.approvals).toHaveLength(1);
    });
    await expect(
      r.controller.claimDeposit(REF, { txid: a.txid, vout: 0, maxFeeSats: 9000 }),
    ).rejects.toMatchObject({ category: "rejected" });
    gate.resolve();
    await refund;
    await r.controller.lockAll();
  });
});

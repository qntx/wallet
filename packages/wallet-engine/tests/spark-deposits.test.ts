import { Transaction } from "@scure/btc-signer";
import { describe, expect, it, vi } from "vite-plus/test";

import { SparkInputError } from "@qntx/spark";
import type { SparkClient, SparkEvent, StaticDepositUtxo } from "@qntx/spark";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import { SparkController } from "../src/spark/controller.ts";
import { DEPOSIT_SCAN_MS, SparkDepositClaimer } from "../src/spark/deposits.ts";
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
      },
    },
  };
  const rawTransaction = async (txid: string): Promise<Uint8Array> => {
    rawCalls.push(txid);
    const row = all.find(({ tx }) => tx.txid === txid);
    if (row === undefined) {
      throw new Error("unknown transaction");
    }
    return Promise.resolve(row.tx.raw);
  };
  return Object.assign(fake, { rawTransaction });
}

function claimerRig(options: { readonly maxFee?: (amountSats: number) => number } = {}) {
  const fake = fakeDeposits();
  const timers = manualTimers();
  const states: Array<ReadonlyArray<SparkDeposit>> = [];
  const warnings: string[] = [];
  let claimedCount = 0;
  const claimer = new SparkDepositClaimer({
    client: fake.client as unknown as SparkClient,
    rawTransaction: fake.rawTransaction,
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
  return { fake, timers, states, warnings, claimer, claimedCount: () => claimedCount };
}

const listed = (tx: DepositTx): string => `${tx.txid}:0`;

describe("SparkDepositClaimer", () => {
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
    const secondClaimer = new SparkDepositClaimer({
      client: first.fake.client as unknown as SparkClient,
      rawTransaction: first.fake.rawTransaction,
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

function controllerRig() {
  const fake = fakeDeposits();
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
  const controller = new SparkController({
    depositMaxFee: () => 5000,
    setTimer: timers.setTimer,
    spark: { signer: () => null as never, approve: async () => Promise.resolve({}) },
    fetch: async () => Promise.reject(new Error("no fetch")),
    now: () => 0,
    logger: { warn: () => undefined },
    createClient: () => client,
    rawTransaction: async (_network, txid) => fake.rawTransaction(txid),
  });
  return { fake, timers, controller, client };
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

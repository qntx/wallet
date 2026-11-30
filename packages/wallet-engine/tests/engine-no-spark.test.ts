/**
 * An engine constructed without a Spark module: nothing in @qntx/spark or @qntx/wallet/spark is
 * ever invoked, no Spark operator or SSP host is contacted, no WebSocket opens, and every Spark
 * surface refuses with SparkControllerError "unsupported" / ProviderError 4200 while persisted
 * Spark records and tree totals survive untouched.
 */
import { randomBytes } from "node:crypto";

import { afterAll, describe, expect, it, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { encodeLnurl } from "@qntx/spark/lnurl";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";

import { createWalletEngine } from "../src/engine.ts";
import type { WalletEngine } from "../src/engine.ts";
import { SparkControllerError } from "../src/spark/errors.ts";
import { unsupportedSpark } from "../src/spark/unsupported.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import { encodeTestBolt11 } from "./support/bolt11.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const counts = vi.hoisted(() => ({ client: 0, walletSpark: 0 }));

vi.mock("@qntx/spark", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    createSparkClient: (...args: unknown[]) => {
      counts.client += 1;
      throw new Error(
        `createSparkClient must not run without a Spark module (${String(args.length)})`,
      );
    },
  };
});

vi.mock("@qntx/wallet/spark", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    spark: (...args: unknown[]) => {
      counts.walletSpark += 1;
      throw new Error(
        `wallet spark proxy must not run without a Spark module (${String(args.length)})`,
      );
    },
  };
});

/** Spark operator/SSP hosts as found in @qntx/spark's network config (not exported as a list). */
const SPARK_HOST = /(^|\.)(lightspark\.com|flashnet\.xyz|breez\.technology)$/;

const originalWebSocket = globalThis.WebSocket;
class ThrowingWebSocket {
  constructor(url: string) {
    throw new Error(`WebSocket must not open without a Spark module: ${url}`);
  }
}

const until = async (read: () => boolean, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) {
      throw new Error("until() timed out");
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

type EngineFixture = {
  readonly engine: WalletEngine;
  readonly wallet: Awaited<ReturnType<typeof createNodeWallet>>;
  readonly urls: string[];
  readonly sparkHosts: string[];
  readonly backing: Map<string, Map<string, Uint8Array>>;
  readonly openCount: () => number;
};

async function fixture(
  backing = new Map<string, Map<string, Uint8Array>>(),
): Promise<EngineFixture> {
  const urls: string[] = [];
  const sparkHosts: string[] = [];
  let opens = 0;
  const wallet = await createNodeWallet({
    verifyEvent,
    passkey: {
      rpId: "qntx.test",
      rpName: "qntx",
      walletSalt: "qntx/wallet",
      backupSalt: "qntx/backup",
      vaultSalt: "qntx/vault",
    },
    autoLock: { platform: "web", idleMinutes: 15 },
    authenticator: createSoftwarePasskey(randomBytes(32)),
    kernelUrl: KERNEL_URL,
  });
  const engine = createWalletEngine({
    publicStore: createMemoryPublicStore(),
    verifyEvent,
    wallet,
    fetch: async (input: string | Request | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      if (SPARK_HOST.test(new URL(url).hostname)) {
        sparkHosts.push(url);
      }
      return Promise.reject(new Error("offline"));
    },
    random: (n) => randomBytes(n),
    now: () => Date.now(),
    logger: { warn: () => undefined },
    showCallsStatus: () => undefined,
    openStore: async () => {
      opens += 1;
      const s = createMemoryEngineStore({ collections: backing });
      const close = s.close.bind(s);
      return Promise.resolve({
        ...s,
        close: async () => {
          // createMemoryEngineStore wipes its backing on close; emulate durability by
          // snapshotting before and restoring after.
          const copy = new Map([...backing].map(([k, v]) => [k, new Map(v)] as const));
          await close();
          for (const [k, v] of copy) {
            backing.set(k, v);
          }
        },
      });
    },
  });
  await wallet.wallets.importMnemonic({
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  await until(() => opens === 1 && engine.accounts.getState().status === "ready", 20_000);
  return { engine, wallet, urls, sparkHosts, backing, openCount: () => opens };
}

function unsupportedError(fn: () => unknown): unknown {
  let error: unknown;
  try {
    fn();
  } catch (error_) {
    error = error_;
  }
  if (error === undefined) {
    throw new Error("expected a synchronous throw");
  }
  return error;
}

function expectUnsupported(fn: () => unknown): void {
  const error = unsupportedError(fn);
  expect(error).toBeInstanceOf(SparkControllerError);
  expect((error as SparkControllerError).category).toBe("unsupported");
}

describe("engine without a Spark module", () => {
  afterAll(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  it("never touches @qntx/spark, Spark hosts or WebSocket across the lifecycle", async () => {
    globalThis.WebSocket = ThrowingWebSocket as never;
    const { engine, wallet, sparkHosts } = await fixture();
    try {
      const { walletId } = engine.accounts.getState().wallets[0]!;
      engine.accounts.select(walletId, 0);
      const index = engine.accounts.addGroup(walletId);
      engine.accounts.select(walletId, index);
      await engine.accounts.discoverGroups(walletId);
      await engine.accounts.refreshTotals();
      await engine.history.load({ walletId, groupIndex: 0 });
      await engine.portfolio.group({ walletId, groupIndex: 0 });

      // parse/resolve of lightning inputs classify as unsupported without any network fetch
      const invoice = encodeTestBolt11({
        network: "mainnet",
        amountMsat: 21_000n,
        paymentHash: new Uint8Array(32).fill(3),
        secretKey: new Uint8Array(32).fill(7),
        timestamp: 1_800_000_000,
      });
      for (const input of [
        invoice,
        `lightning:${invoice}`,
        "user@example.com",
        encodeLnurl("https://example.com/lnurl"),
      ]) {
        const parsed = engine.payments.parse(input);
        expect(parsed.kind).toBe("unsupported");
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential parse probes
        const resolved = await engine.payments.resolve(input);
        expect(resolved.kind).toBe("unsupported");
      }

      // every Spark request method refuses at prepare
      const prepare = engine.requests.prepare.bind(engine.requests);
      const sparkMethods: Array<[string, unknown]> = [
        [
          "pay",
          {
            account: { walletId: "w", groupIndex: 0 },
            option: { kind: "spark", address: "spark1qqqqqq" },
          },
        ],
        [
          "zap",
          {
            account: { walletId: "w", groupIndex: 0 },
            target: { kind: "profile", pubkey: "ab".repeat(32) },
            amountSats: 21,
          },
        ],
        ["webln-invoice", { ref: { walletId: "w", groupIndex: 0 }, amountSats: 21 }],
        ["spark-deposit", {}],
        ["spark-exit", {}],
        ["spark-deposit-refund", {}],
        ["spark-unilateral-exit", {}],
      ];
      for (const [label, input] of sparkMethods) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential refusals
        await expect(
          prepare({ origin: { kind: "app", id: "test" }, method: label, input } as never),
        ).rejects.toMatchObject({ category: "unsupported" });
      }

      // the spark facade refuses uniformly but exposes a readable empty state
      expect(engine.spark.getState()).toStrictEqual({ accounts: {} });
      expectUnsupported(() => {
        void engine.spark.accountBalance({ walletId: "w", groupIndex: 0, network: "regtest" });
      });
      await expect(
        engine.spark.depositAddress({ walletId: "w", groupIndex: 0, network: "regtest" }),
      ).rejects.toMatchObject({ category: "unsupported" });

      // webln refuses with ProviderError 4200, enable included
      for (const args of [
        ["enable", {}],
        ["getInfo", {}],
        ["sendPayment", { invoice }],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential webln probes
        await expect(
          engine.webln.handle("https://app.example", { method: args[0], params: args[1] }),
        ).rejects.toMatchObject({ code: 4200 });
      }

      // zaps and lnurl withdrawals refuse before any fetch
      await expect(
        engine.zaps.prepare({
          account: { walletId: "w", groupIndex: 0 },
          target: { kind: "profile", pubkey: "ab".repeat(32) },
          amountSats: 21,
        } as never),
      ).rejects.toMatchObject({ category: "unsupported" });
      await expect(
        engine.payments.withdrawLnurl({
          account: { walletId: "w", groupIndex: 0 },
          lnurl: encodeLnurl("https://example.com/lnurlw"),
          amountSats: 21,
        } as never),
      ).rejects.toMatchObject({ category: "unsupported" });

      // lock/unlock/lock cycle completes
      await wallet.vault.lock();
      await wallet.vault.unlock({ kind: "password", password: PASSWORD });
      await until(() => engine.accounts.getState().status === "ready", 20_000);
      await wallet.vault.lock();

      expect(counts.client).toBe(0);
      expect(counts.walletSpark).toBe(0);
      expect(sparkHosts).toStrictEqual([]);
    } finally {
      engine.unsubscribe();
      await wallet.destroy();
    }
  }, 120_000);

  it("preserves persisted Spark records and tree totals byte-for-byte", async () => {
    const backing = new Map<string, Map<string, Uint8Array>>();
    // seed Spark-owned collections
    const seed: Record<string, Record<string, string>> = {
      "spark-payments:w1:0:regtest": { p1: "payment-record" },
      "spark-exit-chains:w1:0:regtest": { e1: "exit-chain" },
      "spark-unilateral-exits:w1:0:regtest": { u1: "unilateral-exit" },
      "spark-deposit-refunds:w1:0:regtest": { d1: "deposit-refund" },
    };
    for (const [collection, records] of Object.entries(seed)) {
      const map = new Map<string, Uint8Array>();
      for (const [key, value] of Object.entries(records)) {
        map.set(key, new TextEncoder().encode(value));
      }
      backing.set(collection, map);
    }

    // phase 1: persist a tree, then inject spark totals into it as a Spark engine would have
    const first = await fixture(backing);
    try {
      const w = first.engine.accounts.getState().wallets[0]!;
      first.engine.accounts.select(w.walletId, 0);
      first.engine.accounts.renameGroup(w.walletId, 0, "seeded");
      await first.wallet.vault.lock();
    } finally {
      first.engine.unsubscribe();
      await first.wallet.destroy();
    }
    const treeBytes = backing.get("accounts")?.get("tree");
    expect(treeBytes).toBeDefined();
    const seededWalletId = first.engine.accounts.getState().wallets[0]!.walletId;
    const seededKey = `${seededWalletId}:0`;
    const tree = JSON.parse(new TextDecoder().decode(treeBytes)) as Record<string, unknown>;
    tree["totals"] = { [seededKey]: 12_345 };
    backing.get("accounts")!.set("tree", new TextEncoder().encode(JSON.stringify(tree)));

    // phase 2: a no-spark lifecycle mutating the tree keeps the injected totals byte-identical
    const second = await fixture(backing);
    try {
      const w = second.engine.accounts.getState().wallets[0]!;
      second.engine.accounts.select(w.walletId, 0);
      second.engine.accounts.renameGroup(w.walletId, 0, "renamed");
      second.engine.accounts.addGroup(w.walletId);
      await second.engine.accounts.refreshTotals();
      expect(second.engine.accounts.getState().totals).toStrictEqual({});
      await second.wallet.vault.lock();

      for (const [collection, records] of Object.entries(seed)) {
        const stored = backing.get(collection)!;
        for (const [key, value] of Object.entries(records)) {
          expect(new TextDecoder().decode(stored.get(key)), `${collection}/${key}`).toBe(value);
        }
      }
      const after = JSON.parse(new TextDecoder().decode(backing.get("accounts")!.get("tree"))) as {
        totals: Record<string, number>;
      };
      expect(after.totals).toStrictEqual({ [seededKey]: 12_345 });
    } finally {
      second.engine.unsubscribe();
      await second.wallet.destroy();
    }

    // phase 3: an engine with a module on the same store surfaces the seeded totals
    const stubStore = {
      getState: () => ({ accounts: {} }),
      subscribe: () => () => undefined,
    };
    const stubController = {
      store: stubStore,
      getState: () => ({ accounts: {} }),
      setAccounts: () => undefined,
      setStore: () => undefined,
      lockAll: () => undefined,
      lock: () => undefined,
      inspect: async () => Promise.resolve({ used: false, balanceSats: 0 }),
      init: async () => Promise.resolve(),
    };
    const module = {
      network: "regtest",
      lightningMaxFee: () => 0,
      weblnAlias: "test",
      controller: () => stubController,
    };
    let opens3 = 0;
    const wallet3 = await createNodeWallet({
      verifyEvent,
      passkey: {
        rpId: "qntx.test",
        rpName: "qntx",
        walletSalt: "qntx/wallet",
        backupSalt: "qntx/backup",
        vaultSalt: "qntx/vault",
      },
      autoLock: { platform: "web", idleMinutes: 15 },
      authenticator: createSoftwarePasskey(randomBytes(32)),
      kernelUrl: KERNEL_URL,
    });
    const engine3 = createWalletEngine({
      publicStore: createMemoryPublicStore(),
      verifyEvent,
      wallet: wallet3,
      spark: module as never,
      fetch: async () => Promise.reject(new Error("offline")),
      random: (n) => randomBytes(n),
      now: () => Date.now(),
      logger: { warn: () => undefined },
      showCallsStatus: () => undefined,
      openStore: async () => {
        opens3 += 1;
        return Promise.resolve(createMemoryEngineStore({ collections: backing }));
      },
    });
    try {
      await wallet3.wallets.importMnemonic({
        mnemonic: MNEMONIC,
        factor: { kind: "password", password: PASSWORD },
      });
      // oxlint-disable-next-line vitest/no-conditional-in-test -- readiness predicate, not a branch
      await until(() => opens3 === 1 && engine3.accounts.getState().status === "ready", 20_000);
      expect(engine3.accounts.getState().totals).toStrictEqual({ [seededKey]: 12_345 });
      await wallet3.vault.lock();
    } finally {
      engine3.unsubscribe();
      await wallet3.destroy();
    }
  }, 120_000);
});

describe("unsupportedSpark facade refusal shapes", () => {
  it("sync members throw synchronously; async members return rejected promises", async () => {
    const facade = unsupportedSpark();
    const ref = { walletId: "w", groupIndex: 0, network: "regtest" } as never;

    // synchronous members throw synchronously
    for (const fn of [
      () => facade.accountBalance(ref),
      () => facade.archivePayment(ref, "payment-id"),
    ]) {
      let error: unknown;
      try {
        fn();
      } catch (error_) {
        error = error_;
      }
      expect(error).toBeInstanceOf(SparkControllerError);
      expect((error as SparkControllerError).category).toBe("unsupported");
    }

    // async members return a rejected promise — `facade.history(ref).catch(...)` must work.
    // The members are invoked directly: a synchronous throw fails the test right here.
    const outcomes: unknown[] = [
      facade.history(ref),
      facade.receiveAddress(ref),
      facade.createInvoice(ref, { amountSats: 21 }),
      facade.depositAddress(ref),
      facade.claimDeposit(ref, { txid: "t", vout: 0, maxFeeSats: 1 }),
      facade.quoteDepositRefund(ref, { txid: "t", vout: 0, address: "a" }),
      facade.quoteExitSweep(ref, "leaf", undefined as never),
      facade.planUnilateralExit(ref),
      facade.paymentStatus(ref, { requestId: "r", paymentHash: new Uint8Array(32) }),
      facade.quoteExit(ref, { amountSats: 21, address: "a", speed: "FAST" }),
      facade.registerLightningAddress(ref, {
        serverUrl: "s",
        domain: "d",
        username: "u",
        description: "x",
      }),
      facade.unregisterLightningAddress(ref, undefined as never),
    ];
    for (const outcome of outcomes) {
      expect(outcome).toBeInstanceOf(Promise);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential rejection probes
      await expect(outcome).rejects.toMatchObject({ category: "unsupported" });
    }

    // no module-level shared mutable store: each facade holds its own
    expect(unsupportedSpark().store).not.toBe(facade.store);
    expect(facade.getState()).toStrictEqual({ accounts: {} });
  });
});

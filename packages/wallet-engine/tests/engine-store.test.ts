import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";

import { createWalletEngine } from "../src/engine.ts";
import type { EngineOptions } from "../src/engine.ts";
/**
 * Engine store lifecycle: every controller reads the one session EngineStore the engine opens at
 * unlock, so each unlock/lock round trip performs exactly one open and one close — nothing leaks
 * subkeys or connections per cycle.
 */
import { createSparkModule } from "../src/spark/module.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SOL_NET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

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

type TestWallet = Awaited<ReturnType<typeof createNodeWallet>>;

const createTestWallet = async (): Promise<TestWallet> =>
  createNodeWallet({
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

const testEngineOptions = (
  wallet: TestWallet,
  openStore: EngineOptions["openStore"],
  setTimer?: EngineOptions["setTimer"],
): EngineOptions => ({
  publicStore: createMemoryPublicStore(),
  verifyEvent,
  wallet,
  spark: createSparkModule({
    network: "regtest",
    depositMaxFee: () => 5000,
    lightningMaxFee: () => 0,
    weblnAlias: "test",
  }),
  fetch: async () => Promise.reject(new Error("offline")),
  random: (n) => randomBytes(n),
  now: () => Date.now(),
  logger: { warn: () => undefined },
  showCallsStatus: () => undefined,
  openStore,
  ...(setTimer === undefined ? {} : { setTimer }),
  rpc: { [SOL_NET]: ["https://solana.invalid"] },
});

type RecordedTimer = { readonly ms: number; cancelled: boolean; fired: boolean };

const timerInactive = (timer: RecordedTimer): boolean => timer.cancelled || timer.fired;

const recordingSetTimer = (timers: RecordedTimer[]): NonNullable<EngineOptions["setTimer"]> => {
  return (ms, fn) => {
    const timer: RecordedTimer = { ms, cancelled: false, fired: false };
    timers.push(timer);
    const id = setTimeout(() => {
      timer.fired = true;
      fn();
    }, ms);
    return () => {
      if (!timer.fired) {
        timer.cancelled = true;
        clearTimeout(id);
      }
    };
  };
};

describe("WalletEngine session store", () => {
  it("opens and closes exactly one EngineStore per unlock/lock cycle", async () => {
    let opens = 0;
    let closes = 0;
    let starts = 0;
    const backing = new Map<string, Map<string, Uint8Array>>();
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
      spark: createSparkModule({
        network: "regtest",
        depositMaxFee: () => 5000,
        lightningMaxFee: () => 0,
        weblnAlias: "test",
      }),
      fetch: async () => Promise.reject(new Error("offline")),
      random: (n) => randomBytes(n),
      now: () => Date.now(),
      logger: { warn: () => undefined },
      showCallsStatus: () => undefined,
      openStore: async () => {
        opens += 1;
        const s = createMemoryEngineStore({ collections: backing });
        return Promise.resolve({
          ...s,
          collection: (name: string) => {
            // The start sequence opens the connections collection last, after every other init.
            // oxlint-disable-next-line vitest/no-conditional-in-test -- start-sequence probe
            if (name === "connections") {
              starts += 1;
            }
            return s.collection(name);
          },
          close: async () => {
            closes += 1;
            await s.close();
          },
        });
      },
      rpc: { [SOL_NET]: ["https://solana.invalid"] },
    });
    try {
      await wallet.wallets.importMnemonic({
        mnemonic: MNEMONIC,
        factor: { kind: "password", password: PASSWORD },
      });
      await until(() => starts === 1);
      expect(opens).toBe(1);
      expect(closes).toBe(0);

      await wallet.vault.lock();
      await until(() => closes === 1);
      expect(opens).toBe(1);

      await wallet.vault.unlock({ kind: "password", password: PASSWORD });
      await until(() => starts === 2);
      expect(opens).toBe(2);
      await wallet.vault.lock();
      await until(() => closes === 2);
      expect(opens).toBe(2);
    } finally {
      await engine.destroy();
      await wallet.destroy();
    }
  }, 60_000);

  it("destroy stops an unlocked engine finally and idempotently", async () => {
    let opens = 0;
    let closes = 0;
    let starts = 0;
    const backing = new Map<string, Map<string, Uint8Array>>();
    const timers: RecordedTimer[] = [];
    const wallet = await createTestWallet();
    const engine = createWalletEngine(
      testEngineOptions(
        wallet,
        async () => {
          opens += 1;
          const s = createMemoryEngineStore({ collections: backing });
          return Promise.resolve({
            ...s,
            collection: (name: string) => {
              // oxlint-disable-next-line vitest/no-conditional-in-test -- start-sequence probe
              if (name === "connections") {
                starts += 1;
              }
              return s.collection(name);
            },
            close: async () => {
              closes += 1;
              await s.close();
            },
          });
        },
        recordingSetTimer(timers),
      ),
    );
    try {
      await wallet.wallets.importMnemonic({
        mnemonic: MNEMONIC,
        factor: { kind: "password", password: PASSWORD },
      });
      await until(() => starts === 1);
      await until(() => Object.keys(engine.spark.getState().accounts).length > 0);
      expect(Object.keys(engine.spark.getState().accounts)).not.toHaveLength(0);

      const first = engine.destroy();
      const second = engine.destroy();
      expect(second).toBe(first);
      await first;

      expect(opens).toBe(1);
      expect(closes).toBe(1);
      expect(engine.status.getState().status).toBe("stopped");
      expect(engine.spark.getState().accounts).toStrictEqual({});
      expect(timers.every(timerInactive)).toBe(true);

      await wallet.vault.lock();
      await wallet.vault.unlock({ kind: "password", password: PASSWORD });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(opens).toBe(1);
      expect(closes).toBe(1);
      expect(engine.status.getState().status).toBe("stopped");
    } finally {
      await engine.destroy();
      await wallet.destroy();
    }
  }, 60_000);

  it("destroy during an in-flight start waits for it and then stops", async () => {
    let opens = 0;
    let closes = 0;
    const events: string[] = [];
    let releaseOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const wallet = await createTestWallet();
    const engine = createWalletEngine(
      testEngineOptions(wallet, async () => {
        opens += 1;
        await gate;
        events.push("open");
        const s = createMemoryEngineStore();
        return Promise.resolve({
          ...s,
          close: async () => {
            events.push("close");
            closes += 1;
            await s.close();
          },
        });
      }),
    );
    try {
      await wallet.wallets.importMnemonic({
        mnemonic: MNEMONIC,
        factor: { kind: "password", password: PASSWORD },
      });
      await until(() => opens === 1);

      const destroying = engine.destroy();
      const pending = await Promise.race([
        destroying.then(() => "settled" as const),
        new Promise<"pending">((resolve) => {
          setTimeout(() => resolve("pending"), 25);
        }),
      ]);
      expect(pending).toBe("pending");

      releaseOpen();
      await destroying;
      expect(opens).toBe(1);
      expect(closes).toBe(1);
      expect(events.indexOf("open")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("open")).toBeLessThan(events.indexOf("close"));
    } finally {
      releaseOpen();
      await engine.destroy();
      await wallet.destroy();
    }
  }, 60_000);

  it("exposes stopped, starting and started across unlock and lock", async () => {
    let starts = 0;
    const backing = new Map<string, Map<string, Uint8Array>>();
    const wallet = await createTestWallet();
    const engine = createWalletEngine(
      testEngineOptions(wallet, async () => {
        const s = createMemoryEngineStore({ collections: backing });
        return Promise.resolve({
          ...s,
          collection: (name: string) => {
            // oxlint-disable-next-line vitest/no-conditional-in-test -- start-sequence probe
            if (name === "connections") {
              starts += 1;
            }
            return s.collection(name);
          },
        });
      }),
    );
    const sequence = [engine.status.getState().status];
    const unsubscribe = engine.status.subscribe((state) => {
      sequence.push(state.status);
    });
    try {
      const info = await wallet.wallets.importMnemonic({
        mnemonic: MNEMONIC,
        factor: { kind: "password", password: PASSWORD },
      });
      await until(() => engine.status.getState().status === "started");
      expect(starts).toBe(1);
      expect(sequence).toStrictEqual(["stopped", "starting", "started"]);
      await expect(
        engine.history.load({ walletId: info.walletId, groupIndex: 0 }),
      ).resolves.toBeUndefined();

      await wallet.vault.lock();
      await until(() => engine.status.getState().status === "stopped");
      expect(sequence).toStrictEqual(["stopped", "starting", "started", "stopped"]);
    } finally {
      unsubscribe();
      await engine.destroy();
      await wallet.destroy();
    }
  }, 60_000);

  it("ends stopped when a start fails mid-sequence", async () => {
    let opens = 0;
    let closes = 0;
    const wallet = await createTestWallet();
    const engine = createWalletEngine(
      testEngineOptions(wallet, async () => {
        opens += 1;
        const s = createMemoryEngineStore();
        return Promise.resolve({
          ...s,
          collection: (name: string) => {
            // oxlint-disable-next-line vitest/no-conditional-in-test -- injected start failure
            if (name === "connections") {
              throw new Error("collection failed");
            }
            return s.collection(name);
          },
          close: async () => {
            closes += 1;
            await s.close();
          },
        });
      }),
    );
    try {
      await wallet.wallets.importMnemonic({
        mnemonic: MNEMONIC,
        factor: { kind: "password", password: PASSWORD },
      });
      await until(() => closes === 1);
      expect(opens).toBe(1);
      expect(engine.status.getState().status).toBe("stopped");
    } finally {
      await engine.destroy();
      await wallet.destroy();
    }
  }, 60_000);
});

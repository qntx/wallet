import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";

import { createWalletEngine } from "../src/engine.ts";
/**
 * Engine start order: meta sync pulls run in the background — a relay fetch that never answers must
 * not delay transaction recovery or the request pipeline after unlock.
 */
import { createSparkModule } from "../src/spark/module.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const MAINNET = "eip155:1";

describe("WalletEngine meta sync start", () => {
  it("reaches requests-ready while a relay pull is still in flight", async () => {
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
    // Import before the engine exists so its first transition already sees the wallet — a pull
    // started from a later snapshot event would run off the critical path on its own.
    await wallet.wallets.importMnemonic({
      mnemonic: MNEMONIC,
      factor: { kind: "password", password: PASSWORD },
    });
    const walletId = wallet.getSnapshot().wallets[0]?.walletId;
    // oxlint-disable-next-line vitest/no-conditional-in-test -- narrowing
    if (walletId === undefined) {
      throw new Error("no wallet in snapshot");
    }
    let requestsReady: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      requestsReady = resolve;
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
        const store = createMemoryEngineStore();
        return Promise.resolve({
          ...store,
          collection: (name: string) => {
            // The start sequence opens the connections collection right after requests.init.
            // oxlint-disable-next-line vitest/no-conditional-in-test -- start-sequence probe
            if (name === "connections") {
              requestsReady();
            }
            return store.collection(name);
          },
        });
      },
      metaSync: {
        tag: "qntx-test",
        relays: {
          // A relay that never answers — the pull stays "syncing" forever.
          fetch: async () => new Promise<never>(() => {}),
          publish: async () => Promise.resolve(),
        },
      },
    });
    try {
      const account = {
        kind: "hd" as const,
        walletId,
        groupIndex: 0,
        template: "evm.bip44" as const,
      };
      const input = {
        method: "evm-sign" as const,
        origin: { kind: "browser" as const, origin: "https://dapp.test" },
        account,
        network: MAINNET,
        request: {
          kind: "evm.personal-message" as const,
          network: MAINNET,
          account,
          message: new Uint8Array([1, 2, 3]),
        },
      };

      // The old start order awaited the pull before requests.init, so this never resolved.
      await ready;
      const request = await engine.requests.prepare(input);
      expect(request.stage).toBe("awaiting-approval");
      engine.requests.reject(request.id);

      // The pull that would have blocked the old start order is still unfinished.
      expect(engine.metaSync.getState().wallets[walletId]?.status).toBe("syncing");

      await wallet.vault.lock();
    } finally {
      await engine.destroy();
      await wallet.destroy();
    }
  }, 60_000);
});

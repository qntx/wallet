import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest end to end for the engine — opt-in (ENGINE_E2E_SPARK=1, SPARK_REGTEST_MNEMONIC).
 * Two engine-managed accounts (fresh mnemonic, enclave-backed signers) funded by the hosted funder.
 * The nightly spark-regtest.yml workflow spends from the dedicated seed and runs serialized.
 */
import { createMemorySparkStore, createSparkClient } from "@qntx/spark";
import { spark } from "@qntx/wallet/spark";

import type { createWalletEngine } from "../src/engine.ts";
import type { PaymentOption, PaymentParse } from "../src/payments/parse.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { sparkStore } from "../src/spark/store.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { approval } from "./approval.ts";
import {
  HOSTED,
  PASSWORD,
  VERIFY,
  createHostedEngine,
  createHostedWallet,
  returnSpark,
  esploraTraffic,
  bestEffort,
  funderClient,
  memoryBacking,
  regtestSeed,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const lightningOptionOf = (parsed: PaymentParse): PaymentOption => {
  const option = parsed.kind === "request" ? parsed.request.options[0] : undefined;
  if (option === undefined) {
    throw new Error("not a payable invoice");
  }
  return option;
};

const DEADLINE_MS = 5 * 60_000;
type Engine = ReturnType<typeof createWalletEngine>;

/** Polls the controller state until the account's balance reaches `min` or the deadline. */
async function waitForBalance(engine: Engine, key: string, min: number, deadline: number) {
  const balance = engine.spark.getState().accounts[key]?.balanceSats ?? 0;
  if (balance >= min || Date.now() > deadline) {
    return balance;
  }
  await new Promise((resolve) => setTimeout(resolve, 3000));
  return waitForBalance(engine, key, min, deadline);
}

/** Waits until the account entry is dropped (declarative setAccounts([]) on lock). */
async function waitForAbsent(engine: Engine, key: string, deadline: number): Promise<void> {
  if (engine.spark.getState().accounts[key] === undefined || Date.now() > deadline) {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, 3000));
  return waitForAbsent(engine, key, deadline);
}

describe.skipIf(!HOSTED)("hosted engine e2e", () => {
  it(
    "transfers, invoices and lifecycle through the engine",
    async () => {
      const seed = regtestSeed();
      const { client: funder, identity: funderIdentity } = await funderClient(seed, 0);
      const { wallet, walletId } = await createHostedWallet();
      const created = { walletId };
      const backing = memoryBacking();
      const engine = createHostedEngine(wallet, {
        openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
      });
      const refA = { walletId: created.walletId, groupIndex: 0, network: "regtest" } as never;
      const refB = { walletId: created.walletId, groupIndex: 1, network: "regtest" } as never;
      const keyB = `${created.walletId}:1:regtest`;
      // The account tree drives setAccounts([selected]) on unlock reconcile — wait for that
      // drive to land before declaring both accounts, or the reconcile would drop refB.
      await waitForTreeReady(engine, Date.now() + 30_000);
      (engine.spark as SparkController).setAccounts([refA, refB]);

      const clientA = createSparkClient({
        network: "regtest",
        signer: spark(wallet).signer(refA),
        fetch: globalThis.fetch,
        store: createMemorySparkStore(),
      });
      const clientB = createSparkClient({
        network: "regtest",
        signer: spark(wallet).signer(refB),
        fetch: globalThis.fetch,
        store: createMemorySparkStore(),
      });

      try {
        // Funder → B: the engine's events() loop claims and updates the balance.
        const identityB = await spark(wallet).signer(refB).identityPublicKey();
        await funder.transfers.send({ receiver: identityB, amountSats: 1000 });
        const balanceB = await waitForBalance(engine, keyB, 1000, Date.now() + DEADLINE_MS);
        expect(balanceB).toBeGreaterThanOrEqual(1000);

        // A direct client call without approval fails inside the enclave.
        await expect(
          clientB.transfers.send({ receiver: funderIdentity, amountSats: 100 }),
        ).rejects.toThrow(/approval/);

        // E1-e-2: the funding receive populated the first history page.
        expect(engine.spark.getState().accounts[keyB]?.recent?.length).toBeGreaterThan(0);

        // B pays a Lightning invoice created by A — the engine approves before the client.
        const createdInvoice = await clientA.lightning.createInvoice({ amountSats: 300 });
        const paid = await engine.requests.prepare({
          method: "pay",
          account: refB,
          option: lightningOptionOf(engine.payments.parse(createdInvoice.invoice, "regtest")),
          maxFeeSats: 100,
        });
        await engine.requests.approve(paid.id, "pay", approval(paid, VERIFY));

        // Exit chains survive a store reopen (the same backing collections).
        const colName = `spark-exit-chains:${keyB}`;
        const reopened = sparkStore(createMemoryEngineStore(backing).collection(colName));
        await expect(reopened.exitChains()).resolves.toStrictEqual(
          await sparkStore(createMemoryEngineStore(backing).collection(colName)).exitChains(),
        );

        // Lock clears state; unlock restores B's real balance (funded minus the paid
        // invoice and its fee — the controller state can lag events, so compare with the
        // client-reported truth, not the cached state).
        await wallet.vault.lock();
        // Declarative lock: setAccounts([]) drops every account entry — keyB disappears.
        await waitForAbsent(engine, keyB, Date.now() + 30_000);
        expect(engine.spark.getState().accounts[keyB]).toBeUndefined();
        await wallet.vault.unlock({ kind: "password", password: PASSWORD });
        // The tree drives only the selected group on unlock; group 1 must be adopted into the
        // tree (it was declared manually, never via addGroups) before it can be selected.
        await waitForTreeReady(engine, Date.now() + 30_000);
        engine.accounts.addGroups(created.walletId, [1]);
        engine.accounts.select(created.walletId, 1);
        const restored = await waitForBalance(engine, keyB, 1, Date.now() + DEADLINE_MS);
        const realBalance = await clientB.balance();
        expect(restored).toBeGreaterThan(0);
        expect(restored).toBeLessThan(balanceB);
        expect(restored).toBe(realBalance);

        // E1-g: discovery walks indices from 0 — 0 (A's invoice) and 1 (B's activity) are used,
        // so the stop rule yields [0, 1]. refreshTotals fills the other visible groups — group 0
        // is not selected so it counts as "other".
        const discovered = await engine.accounts.discoverSpark(created.walletId);
        expect(discovered).toStrictEqual([0, 1]);
        await engine.accounts.refreshTotals();
        expect(engine.accounts.getState().totals[`${created.walletId}:1`]).toBe(realBalance);

        // Group 1 is selected (drove setAccounts above) — group 0's client stays closed.
        expect(engine.accounts.getState().selected?.groupIndex).toBe(1);
        expect(engine.spark.getState().accounts[`${created.walletId}:0:regtest`]).toBeUndefined();
        expect(engine.spark.getState().accounts[keyB]?.balanceSats).toBe(realBalance);
        expect(engine.spark.getState().accounts[keyB]?.recent?.length).toBeGreaterThan(0);
      } finally {
        await bestEffort("wallet unlock", async () => wallet.vault.unlock(VERIFY));
        await bestEffort("close direct client A", () => clientA.close());
        await bestEffort("close direct client B", () => clientB.close());
        await bestEffort("return group 0 spark", async () =>
          returnSpark(wallet, refA, funderIdentity),
        );
        await bestEffort("return group 1 spark", async () =>
          returnSpark(wallet, refB, funderIdentity),
        );
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("engine unsubscribe", () => engine.unsubscribe());
        await bestEffort("wallet destroy", async () => wallet.destroy());
        await bestEffort("funder close", () => funder.close());
      }
    },
    DEADLINE_MS * 2,
  );
});

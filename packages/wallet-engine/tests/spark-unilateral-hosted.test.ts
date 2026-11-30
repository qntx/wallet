import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest unilateral-exit recovery — opt-in (ENGINE_E2E_SPARK=1, SPARK_REGTEST_MNEMONIC).
 * The exit packages are only built and compared, never broadcast: their zero-fee v3 parents need
 * package relay plus CPFP, refund timelocks need far more blocks than the hosted chain mines on
 * demand, and these trees are shared with the funder's leaves. The test instead proves that the
 * persisted exit chains suffice offline, byte-for-byte, while their deposit parent is confirmed on
 * the hosted chain. The nightly spark-regtest.yml workflow spends from the dedicated seed and runs
 * serialized.
 */
import { createMemorySparkStore, createSparkClient } from "@qntx/spark";
import type { ExitTransaction } from "@qntx/spark";
import { spark } from "@qntx/wallet/spark";

import { sparkStore } from "../src/spark/store.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import {
  HOSTED,
  createHostedEngine,
  createHostedWallet,
  returnSpark,
  esploraTraffic,
  bestEffort,
  esploraTx,
  funderClient,
  memoryBacking,
  regtestSeed,
  sparkKey,
  sparkRef,
  until,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 8 * 60_000;

type Engine = ReturnType<typeof createHostedEngine>;

function balanceOf(engine: Engine, key: string): number {
  return engine.spark.getState().accounts[key]?.balanceSats ?? 0;
}

function offlineFetch(): typeof globalThis.fetch {
  return async () => Promise.reject(new TypeError("offline"));
}

function transactionBytes(transactions: ReadonlyArray<ExitTransaction>): ReadonlyArray<string> {
  return transactions.map(
    (entry) => `${entry.txid}:${Buffer.from(entry.transaction).toString("hex")}`,
  );
}

async function storedChainCount(store: ReturnType<typeof sparkStore>): Promise<number> {
  const chains = await store.exitChains();
  return chains.length;
}

async function chainOrderValid(transactions: ReadonlyArray<ExitTransaction>): Promise<boolean> {
  if (transactions.length === 0) {
    return false;
  }
  for (const [index, entry] of transactions.entries()) {
    const previous = transactions[index - 1];
    if (previous !== undefined && entry.parentTxid !== previous.txid) {
      return false;
    }
  }
  const parent = await esploraTx(transactions[0]?.parentTxid ?? "");
  return parent.status.confirmed;
}

describe.skipIf(!HOSTED)("hosted spark unilateral exit recovery", () => {
  it(
    "rebuilds the live exit package offline from persisted chains",
    async () => {
      const { client: funder, identity: funderIdentity } = await funderClient(regtestSeed(), 0);
      const { wallet, walletId } = await createHostedWallet();
      const backing = memoryBacking();
      const engine = createHostedEngine(wallet, {
        openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
      });
      const ref = sparkRef(walletId, 0);
      const key = sparkKey(walletId, 0);
      const collectionName = `spark-exit-chains:${key}`;
      const storedStore = () =>
        sparkStore(createMemoryEngineStore(backing).collection(collectionName));
      await waitForTreeReady(engine, Date.now() + 30_000);
      try {
        const identity = await spark(wallet).signer(ref).identityPublicKey();
        await funder.transfers.send({ receiver: identity, amountSats: 5000 });
        await expect(
          until(() => balanceOf(engine, key) >= 5000, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        await expect(
          until(async () => (await storedChainCount(storedStore())) > 0, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);

        const signer = spark(wallet).signer(ref);
        const offline = createSparkClient({
          network: "regtest",
          signer,
          fetch: offlineFetch(),
          store: storedStore(),
        });
        const live = createSparkClient({
          network: "regtest",
          signer,
          fetch: globalThis.fetch,
          store: createMemorySparkStore(),
        });
        const chains = await storedStore().exitChains();
        expect(chains.length).toBeGreaterThan(0);
        for (const chain of chains) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- each leaf comparison stays sequential
          const offlinePackage = await offline.withdrawals.offlineExitTransactions([chain.leafId]);
          // oxlint-disable-next-line eslint/no-await-in-loop -- compare with the same leaf immediately
          const livePackage = await live.withdrawals.unilateralExit([chain.leafId]);
          expect(transactionBytes(offlinePackage)).toStrictEqual(transactionBytes(livePackage));
          expect(offlinePackage.length).toBeGreaterThan(0);
          // oxlint-disable-next-line eslint/no-await-in-loop -- chain confirmation checks stay ordered
          await expect(chainOrderValid(offlinePackage)).resolves.toBe(true);
          console.log("offline exit package:", {
            leafId: chain.leafId,
            transactions: offlinePackage.length,
            rootParent: offlinePackage[0]?.parentTxid,
          });
        }
        offline.close();
        live.close();
      } finally {
        await bestEffort("return spark", async () => returnSpark(wallet, ref, funderIdentity));
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("engine unsubscribe", () => engine.unsubscribe());
        await bestEffort("funder close", () => funder.close());
        await bestEffort("wallet destroy", async () => wallet.destroy());
      }
    },
    15 * 60_000,
  );
});

import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest end to end — opt-in only (ENGINE_E2E_SPARK=1, seed from SPARK_REGTEST_MNEMONIC,
 * never printed). The funded funder is a LOCAL signer on account 0; wallet A is a fresh enclave
 * wallet (random mnemonic per run) whose SparkClient runs through the
 *
 * @qntx/wallet/spark proxy signer — every signature below happens inside the enclave.
 *
 * Flow: funder → A 1,000 sats (A claims); A invoices 500 sats, funder pays (A claims); A sends its
 * whole balance back (funder claims). Mirrors the spark repo's hosted wiring
 * (packages/spark/tests/support/hosted.ts). The nightly spark-regtest.yml workflow spends from the
 * dedicated seed and runs serialized.
 */
import { createMemorySparkStore, createSparkClient } from "@qntx/spark";
import type { SparkLeaf } from "@qntx/spark";
import type { createNodeWallet } from "@qntx/wallet-worker/node";
import { spark } from "@qntx/wallet/spark";

import {
  HOSTED,
  PASSWORD,
  createHostedWallet,
  esploraTraffic,
  bestEffort,
  funderClient,
  regtestSeed,
  sweepApprovedClient,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 5 * 60_000;

type Client = ReturnType<typeof createSparkClient>;

function failureText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

/** Claims what is claimable; a non-empty `failures` is a real error, not an empty round. */
async function claimPendingUntil(
  client: Client,
  deadline: number,
): Promise<ReadonlyArray<SparkLeaf>> {
  const claimed = await client.transfers.claimPending();
  if (claimed.failures.length > 0) {
    const detail = claimed.failures
      .map((f) => `${f.transferId}: ${failureText(f.error)}`)
      .join("; ");
    throw new Error(`claim failed for ${claimed.failures.length} transfer(s): ${detail}`);
  }
  if (claimed.leaves.length > 0 || Date.now() > deadline) {
    return claimed.leaves;
  }
  await new Promise((resolve) => setTimeout(resolve, 3000));
  return claimPendingUntil(client, deadline);
}

/** Sweeps A's leftover balance back to the funder; approves the transfer it will need. */
async function sweepLeftover(
  wallet: Awaited<ReturnType<typeof createNodeWallet>>,
  walletId: string,
  clientA: Client,
  funder: Client,
  funderIdentity: Uint8Array,
): Promise<void> {
  try {
    await claimPendingUntil(clientA, Date.now() + 120_000);
    const leftover = await sweepApprovedClient(
      wallet,
      { walletId, groupIndex: 0, network: "regtest" },
      clientA,
      funderIdentity,
    );
    if (leftover > 0) {
      console.log("swept leftover amount:", leftover);
      await claimPendingUntil(funder, Date.now() + 120_000);
    }
  } catch (error) {
    console.log("leftover sweep failed:", failureText(error));
  }
}

describe.skipIf(!HOSTED)("hosted regtest e2e", () => {
  it(
    "funds, receives over lightning and returns the balance through the enclave signer",
    async () => {
      const seed = regtestSeed();
      const { client: funder, identity: funderIdentity } = await funderClient(seed, 0);
      const funderBalance0 = await funder.balance();

      // Wallet A: a fresh enclave wallet with a random mnemonic; the proxy signer is its
      // SparkSigner.
      const { wallet, walletId } = await createHostedWallet();
      const created = { walletId };
      const proxy = spark(wallet).signer({
        walletId: created.walletId,
        groupIndex: 0,
        network: "regtest",
      });
      const clientA = createSparkClient({
        network: "regtest",
        signer: proxy,
        fetch: globalThis.fetch,
        store: createMemorySparkStore(),
      });
      const identityA = await proxy.identityPublicKey();

      try {
        // Funder → A: 1,000 sats over spark transfer; A claims inside the enclave.
        const sent = await funder.transfers.send({ receiver: identityA, amountSats: 1000 });
        console.log("funder sent:", sent.id, sent.status, "amount: 1000 sats");
        const claimed1 = await claimPendingUntil(clientA, Date.now() + DEADLINE_MS);
        expect(claimed1.length).toBeGreaterThan(0);
        await expect(clientA.balance()).resolves.toBeGreaterThanOrEqual(1000);

        // A invoices 500 sats; the funder pays; A claims the lightning receive.
        const invoice = await clientA.lightning.createInvoice({ amountSats: 500, memo: "e2e" });
        const paid = await funder.lightning.pay({ invoice: invoice.invoice, maxFeeSats: 200 });
        console.log("funder paid:", paid.requestId, paid.transferId, "fee:", paid.feeSats);
        const claimed2 = await claimPendingUntil(clientA, Date.now() + DEADLINE_MS);
        expect(claimed2.length).toBeGreaterThan(0);
        const balanceA = await clientA.balance();
        console.log("A balance:", balanceA);

        // Unapproved spends are refused inside the enclave: transfer…
        await expect(
          clientA.transfers.send({ receiver: funderIdentity, amountSats: 100 }),
        ).rejects.toThrow(/approval/);

        // …and lightning.
        const fundInvoice = await funder.lightning.createInvoice({
          amountSats: 200,
          memo: "e2e-back",
        });
        await expect(
          clientA.lightning.pay({ invoice: fundInvoice.invoice, maxFeeSats: 50 }),
        ).rejects.toThrow(/approval/);

        // One approval covers one lightning payment.
        await spark(wallet).approve({
          account: { walletId: created.walletId, groupIndex: 0, network: "regtest" },
          intent: { kind: "lightning", invoice: fundInvoice.invoice, maxFeeSats: 50 },
          verify: { kind: "password", password: PASSWORD },
        });
        const paidBack = await clientA.lightning.pay({
          invoice: fundInvoice.invoice,
          maxFeeSats: 50,
        });
        console.log("A paid back:", paidBack.requestId, "fee:", paidBack.feeSats);

        // A returns the rest; the receiver+amount approval must match the spend.
        const remaining = await clientA.balance();
        await spark(wallet).approve({
          account: { walletId: created.walletId, groupIndex: 0, network: "regtest" },
          intent: {
            kind: "transfer",
            receivers: [{ identityPublicKey: funderIdentity, amountSats: remaining }],
          },
          verify: { kind: "password", password: PASSWORD },
        });
        const back = await clientA.transfers.send({
          receiver: funderIdentity,
          amountSats: remaining,
        });
        console.log("A sent back:", back.id, back.status, "amount:", balanceA);
        const reclaimed = await claimPendingUntil(funder, Date.now() + DEADLINE_MS);
        expect(reclaimed.length).toBeGreaterThan(0);
        await expect(funder.balance()).resolves.toBeGreaterThanOrEqual(
          funderBalance0 - 1000 - paid.feeSats,
        );
        await expect(clientA.balance()).resolves.toBe(0);
      } finally {
        // Best-effort sweep back to the funder so a failed run never strands sats.
        await sweepLeftover(wallet, created.walletId, clientA, funder, funderIdentity);
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("client close", () => clientA.close());
        await bestEffort("funder close", () => funder.close());
        await bestEffort("wallet destroy", async () => wallet.destroy());
      }
    },
    15 * 60_000,
  );
});

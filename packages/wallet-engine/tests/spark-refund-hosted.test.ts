// oxlint-disable vitest/no-conditional-in-test -- hosted polling and union narrowing are inherently conditional
import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest end to end for static-deposit refunds — opt-in (ENGINE_E2E_SPARK=1,
 * SPARK_REGTEST_MNEMONIC). A zero deposit claim cap makes the automatic claim impossible; the
 * refund then goes through the request pipeline back to the funder's own static deposit address.
 * The funder finally claims that refunded UTXO, so the seed loses only network/SSP fees.
 */
import { approval } from "./approval.ts";
import {
  HOSTED,
  VERIFY,
  createHostedEngine,
  createHostedWallet,
  returnStaticDeposits,
  returnSpark,
  esploraTraffic,
  esploraRawTx,
  bestEffort,
  esploraTx,
  funderClient,
  regtestSeed,
  sparkKey,
  sparkRef,
  until,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 30 * 60_000;

describe.skipIf(!HOSTED)("hosted spark static deposit refund", () => {
  it(
    "refunds an unclaimable static deposit through the request pipeline",
    async () => {
      const startedAt = Date.now();
      const funder = await funderClient(regtestSeed(), 0);
      const { wallet, walletId } = await createHostedWallet();
      const engine = createHostedEngine(wallet, { depositMaxFee: () => 0 });
      const ref = sparkRef(walletId, 0);
      const key = sparkKey(walletId, 0);
      let refundTxid: string | undefined;
      try {
        await waitForTreeReady(engine, Date.now() + 30_000);
        const depositAddress = await engine.spark.depositAddress(ref);
        const destination = await funder.client.deposits.staticAddress();
        const funding = await funder.client.withdrawals.cooperativeExit({
          address: depositAddress,
          speed: "SLOW",
          maxFeeSats: 5000,
          amountSats: 10_000,
        });
        console.log("refund test static funding exit:", {
          txid: funding.coopExitTxid,
          payoutSats: funding.payoutSats,
          feeSats: funding.feeSats,
          at: new Date().toISOString(),
        });

        const listedDeadline = Date.now() + DEADLINE_MS;
        let deposit:
          | { txid: string; vout: number; amountSats?: number; errorCategory?: string }
          | undefined;
        await expect(
          until(
            () => {
              deposit = engine.spark
                .getState()
                .accounts[key]?.deposits?.find(
                  (entry) =>
                    entry.txid === funding.coopExitTxid && entry.errorCategory !== undefined,
                );
              return deposit !== undefined;
            },
            listedDeadline,
            10_000,
          ),
        ).resolves.toBe(true);
        if (deposit === undefined) {
          throw new Error("the static deposit never appeared with a claim error");
        }
        const listedDeposit = deposit;
        console.log("static deposit unclaimable as expected:", {
          txid: deposit.txid,
          vout: deposit.vout,
          amountSats: deposit.amountSats,
          errorCategory: deposit.errorCategory,
          at: new Date().toISOString(),
        });

        const request = await engine.requests.prepare({
          method: "spark-deposit-refund",
          account: ref,
          txid: listedDeposit.txid,
          vout: listedDeposit.vout,
          address: destination,
        });
        console.log("static deposit refund prepared:", {
          display: request.display,
          checks: request.checks,
          risk: request.risk,
          at: new Date().toISOString(),
        });
        const result = await engine.requests.approve(
          request.id,
          "spark-deposit-refund",
          approval(request, VERIFY),
        );
        if (result.kind !== "deposit-refund") {
          throw new Error(`expected a deposit refund, got ${result.kind}`);
        }
        refundTxid = result.txid;
        const broadcastRefundTxid = result.txid;
        console.log("static deposit refund broadcast:", {
          txid: refundTxid,
          at: new Date().toISOString(),
        });

        await expect(
          until(
            async () => {
              const tx = await esploraTx(broadcastRefundTxid);
              return tx.status.confirmed;
            },
            Date.now() + DEADLINE_MS,
            10_000,
          ),
        ).resolves.toBe(true);
        console.log("static deposit refund confirmed:", {
          txid: refundTxid,
          elapsedMs: Date.now() - startedAt,
          at: new Date().toISOString(),
        });

        let operatorStillLists = false;
        const disappeared = await until(
          () => {
            operatorStillLists =
              engine.spark
                .getState()
                .accounts[key]?.deposits?.some(
                  (entry) => entry.txid === listedDeposit.txid && entry.vout === listedDeposit.vout,
                ) === true;
            return !operatorStillLists;
          },
          Date.now() + DEADLINE_MS,
          10_000,
        );
        if (!disappeared) {
          console.log("operator still lists the refunded static UTXO:", {
            txid: listedDeposit.txid,
            vout: listedDeposit.vout,
            at: new Date().toISOString(),
          });
        }
        expect(disappeared).toBe(true);

        await expect(
          until(
            async () => {
              const utxos = await funder.client.deposits.staticUtxos();
              return utxos.some((utxo) => utxo.txid === broadcastRefundTxid && utxo.vout === 0);
            },
            Date.now() + DEADLINE_MS,
            10_000,
          ),
        ).resolves.toBe(true);
        const claim = await funder.client.deposits.claimStatic({
          txid: broadcastRefundTxid,
          vout: 0,
          maxFeeSats: 5000,
          rawTx: await esploraRawTx(broadcastRefundTxid),
        });
        console.log("funder reclaimed refunded static UTXO:", {
          refundTxid,
          creditAmountSats: claim.creditAmountSats,
          feeSats: claim.feeSats,
          elapsedMs: Date.now() - startedAt,
          at: new Date().toISOString(),
        });
      } finally {
        await bestEffort("return static deposits", async () => {
          await returnStaticDeposits(engine, ref, await funder.client.deposits.staticAddress());
        });
        await bestEffort("return spark", async () => returnSpark(wallet, ref, funder.identity));
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("engine unsubscribe", () => engine.unsubscribe());
        await bestEffort("funder close", () => funder.client.close());
        await bestEffort("funder signer dispose", () => funder.signer.dispose());
        await bestEffort("wallet destroy", async () => wallet.destroy());
      }
    },
    40 * 60_000,
  );
});

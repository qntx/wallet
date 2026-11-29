import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest end to end for Spark static deposits — opt-in (ENGINE_E2E_SPARK=1,
 * SPARK_REGTEST_MNEMONIC). The account first exits onto its own bip84 receive path, while the
 * funder's raw client cooperative-exits straight onto the account's reusable static deposit
 * address. A bitcoin spend from the same account then pays that static address too. Both externally
 * funded static UTXOs must be listed by the operator, claimed automatically, and swept back at the
 * end. The nightly spark-regtest.yml workflow spends from the dedicated seed and runs serialized.
 * Generous deadlines cover hosted mining plus the operator's confirmation threshold.
 */
import type { CooperativeExitResult } from "@qntx/spark";
import { spark } from "@qntx/wallet/spark";

import type { SparkResult } from "../src/payments/action.ts";
import { SPARK_L1_NETWORK } from "../src/spark/l1.ts";
import { approval } from "./approval.ts";
import {
  HOSTED,
  VERIFY,
  createHostedEngine,
  createHostedWallet,
  esploraTx,
  funderClient,
  regtestSeed,
  sparkKey,
  sparkRef,
  sweepEngineAccount,
  until,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 30 * 60_000;
const CLAIM_DEADLINE_MS = 24 * 60_000;

function asWithdrawal(result: SparkResult): CooperativeExitResult {
  if (result.kind !== "withdraw") {
    throw new Error(`expected a withdrawal, got ${result.kind}`);
  }
  return result.exit;
}

function receiverOf(display: unknown): string {
  if (
    typeof display === "object" &&
    display !== null &&
    "receiver" in display &&
    typeof display.receiver === "string"
  ) {
    return display.receiver;
  }
  throw new Error("display has no receiver");
}

function balanceOf(engine: ReturnType<typeof createHostedEngine>, key: string): number {
  return engine.spark.getState().accounts[key]?.balanceSats ?? 0;
}

function depositCount(engine: ReturnType<typeof createHostedEngine>, key: string): number {
  return engine.spark.getState().accounts[key]?.deposits?.length ?? 0;
}

async function confirmedOnEsplora(txid: string): Promise<boolean> {
  const tx = await esploraTx(txid);
  return tx.status.confirmed;
}

function bip84Total(
  balances: Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >,
): number {
  const source = balances.sources?.["btc.bip84"];
  return Number(source?.native ?? 0) + Number(source?.protected ?? 0);
}

function exitUtxo(
  balances: Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >,
  txid: string,
): { readonly txid: string; readonly vout: number } | undefined {
  return balances.utxos?.find((utxo) => utxo.txid === txid && utxo.height > 0);
}

function requireExitUtxo(
  balances: Awaited<
    ReturnType<ReturnType<typeof createHostedEngine>["assets"]["refreshBitcoinGroup"]>
  >,
  txid: string,
): { readonly txid: string; readonly vout: number } {
  const utxo = exitUtxo(balances, txid);
  if (utxo === undefined) {
    throw new Error("the engine does not see the confirmed exit UTXO");
  }
  return utxo;
}

function depositsCleared(
  engine: ReturnType<typeof createHostedEngine>,
  key: string,
  sawListed: boolean,
): boolean {
  return sawListed && depositCount(engine, key) === 0;
}

function claimsFinished(
  engine: ReturnType<typeof createHostedEngine>,
  key: string,
  sawListed: boolean,
  beforeClaims: number,
): boolean {
  return depositsCleared(engine, key, sawListed) && balanceOf(engine, key) - beforeClaims >= 10_000;
}

describe.skipIf(!HOSTED)("hosted spark static deposits", () => {
  it(
    "claims static deposits from the account's own bitcoin spend and from an external sender",
    async () => {
      const { client: funder, identity: funderIdentity } = await funderClient(regtestSeed(), 0);
      const { wallet, walletId } = await createHostedWallet();
      const engine = createHostedEngine(wallet);
      const ref = sparkRef(walletId, 0);
      const key = sparkKey(walletId, 0);
      const bitcoinFrom = {
        kind: "hd",
        walletId,
        groupIndex: 0,
        template: "btc.bip84",
      } as const;
      const l1 = SPARK_L1_NETWORK.regtest;
      let bip84Leftover = 0;

      await waitForTreeReady(engine, Date.now() + 30_000);
      try {
        const identity = await spark(wallet).signer(ref).identityPublicKey();
        await funder.transfers.send({ receiver: identity, amountSats: 40_000 });
        await expect(
          until(() => balanceOf(engine, key) >= 40_000, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        const initialSpark = balanceOf(engine, key);
        console.log("initial spark balance:", initialSpark);

        const exit = await engine.requests.prepare({
          method: "spark-exit",
          account: ref,
          amountSats: 15_000,
          speed: "SLOW",
          maxFeeSats: 5000,
        });
        const bip84Address = receiverOf(exit.display);
        const withdrawal = asWithdrawal(
          await engine.requests.approve(exit.id, "spark-exit", approval(exit, VERIFY)),
        );
        console.log("engine exit:", {
          txid: withdrawal.coopExitTxid,
          payoutSats: withdrawal.payoutSats,
          feeSats: withdrawal.feeSats,
          address: bip84Address,
        });

        const staticAddress = await engine.spark.depositAddress(ref);
        const externalExit = await funder.withdrawals.cooperativeExit({
          address: staticAddress,
          speed: "SLOW",
          maxFeeSats: 5000,
          amountSats: 10_000,
        });
        console.log("external static exit:", {
          txid: externalExit.coopExitTxid,
          payoutSats: externalExit.payoutSats,
          feeSats: externalExit.feeSats,
        });

        await expect(
          until(
            async () => confirmedOnEsplora(withdrawal.coopExitTxid),
            Date.now() + DEADLINE_MS,
            10_000,
          ),
        ).resolves.toBe(true);
        await expect(
          until(
            async () => {
              const balances = await engine.assets.refreshBitcoinGroup(
                { walletId, groupIndex: 0 },
                l1,
              );
              bip84Leftover = bip84Total(balances);
              return exitUtxo(balances, withdrawal.coopExitTxid) !== undefined;
            },
            Date.now() + DEADLINE_MS,
            10_000,
          ),
        ).resolves.toBe(true);

        const depositScan = await engine.assets.refreshBitcoinGroup(
          { walletId, groupIndex: 0 },
          l1,
        );
        const exitCoin = requireExitUtxo(depositScan, withdrawal.coopExitTxid);
        const deposit = await engine.requests.prepare({
          method: "spark-deposit",
          account: ref,
          from: bitcoinFrom,
          amountSats: 10_000,
          fee: "normal",
          inputs: [`${exitCoin.txid}:${String(exitCoin.vout)}`],
        });
        const depositTx = await engine.requests.approve(
          deposit.id,
          "spark-deposit",
          approval(deposit, VERIFY),
        );
        console.log("bitcoin static deposit:", { txid: depositTx.hash });
        const beforeClaims = balanceOf(engine, key);

        let sawListed = false;
        let listedMax = 0;
        const listedDeadline = Date.now() + CLAIM_DEADLINE_MS;
        await expect(
          until(
            () => {
              const listedCount = depositCount(engine, key);
              sawListed ||= listedCount > 0;
              listedMax = Math.max(listedMax, listedCount);
              return sawListed;
            },
            listedDeadline,
            10_000,
          ),
        ).resolves.toBe(true);
        console.log("static outpoints observed in state, maximum listed:", listedMax);

        await expect(
          until(() => claimsFinished(engine, key, sawListed, beforeClaims), listedDeadline, 10_000),
        ).resolves.toBe(true);
        const afterClaims = balanceOf(engine, key);
        const credited = afterClaims - beforeClaims;
        const staticValue = externalExit.payoutSats + 10_000;
        console.log("static claim credit:", {
          beforeClaims,
          afterClaims,
          credited,
          staticValue,
          observedFees: staticValue - credited,
        });
        expect(credited).toBeGreaterThanOrEqual(staticValue - 2 * 5000);
      } finally {
        await sweepEngineAccount(engine, ref, funderIdentity);
        engine.unsubscribe();
        funder.close();
        console.log("bip84 sats left on-chain:", bip84Leftover);
        await wallet.destroy();
      }
    },
    40 * 60_000,
  );
});

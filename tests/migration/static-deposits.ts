import type { EngineOptions, SparkDeposit, WalletEngine } from "@qntx/wallet-engine";
import type { SparkAccountRef } from "@qntx/wallet/spark";

/** The host caps the SSP fee for automatic static-deposit claims. */
export const depositFeeCap: EngineOptions["depositMaxFee"] = (amountSats) =>
  Math.max(100, Math.floor(amountSats / 50));

/** L1 receives use the account's reusable static deposit address. */
export async function depositAddress(engine: WalletEngine, ref: SparkAccountRef): Promise<string> {
  // oxlint-disable typescript/no-unsafe-call -- demonstrates the removed method
  // @ts-expect-error -- newDepositAddress is removed
  await engine.spark.newDepositAddress(ref);
  // oxlint-enable typescript/no-unsafe-call
  return engine.spark.depositAddress(ref);
}

/** The operator's unclaimed static-deposit UTXOs of one account, as the last scan listed them. */
export function unclaimedDeposits(
  engine: WalletEngine,
  ref: SparkAccountRef,
): ReadonlyArray<SparkDeposit> {
  const key = `${ref.walletId}:${String(ref.groupIndex)}:${ref.network}`;
  return engine.spark.getState().accounts[key]?.deposits ?? [];
}

/**
 * A deposit whose SSP quote is above `depositMaxFee` stays listed. Once the user consents to that
 * higher fee, claim exactly that outpoint with the consented cap.
 */
export async function claimConsentedDeposit(
  engine: WalletEngine,
  ref: SparkAccountRef,
  deposit: SparkDeposit,
  maxFeeSats: number,
): Promise<void> {
  await engine.spark.claimDeposit(ref, {
    txid: deposit.txid,
    vout: deposit.vout,
    maxFeeSats,
  });
}

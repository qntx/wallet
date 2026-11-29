import type { VerifyFactor } from "@qntx/wallet";
import type {
  SparkDeposit,
  SparkExitPlan,
  SparkExitState,
  WalletEngine,
} from "@qntx/wallet-engine";
import type { SparkAccountRef } from "@qntx/wallet/spark";

const accountKey = (ref: SparkAccountRef): string =>
  `${ref.walletId}:${String(ref.groupIndex)}:${ref.network}`;

/** Refunds a deposit the SSP will not claim to a bitcoin address the user chose. */
export async function refundDeposit(
  engine: WalletEngine,
  ref: SparkAccountRef,
  deposit: SparkDeposit,
  address: string,
  verify: VerifyFactor,
): Promise<string> {
  const request = await engine.requests.prepare({
    method: "spark-deposit-refund",
    account: ref,
    txid: deposit.txid,
    vout: deposit.vout,
    address,
  });
  const result = await engine.requests.approve(request.id, "spark-deposit-refund", { verify });
  if (result.kind !== "deposit-refund") {
    throw new Error(`unexpected ${result.kind} result`);
  }
  return result.txid;
}

/** What leaving without the operators would cost, per stored exit chain. */
export async function exitPlans(
  engine: WalletEngine,
  ref: SparkAccountRef,
): Promise<ReadonlyArray<SparkExitPlan>> {
  return engine.spark.planUnilateralExit(ref);
}

/** Runs the next signable step of one leaf's exit when its status says one is due. */
export async function advanceExit(
  engine: WalletEngine,
  ref: SparkAccountRef,
  leafId: string,
  verify: VerifyFactor,
): Promise<SparkExitState | undefined> {
  const exit = engine.spark.getState().accounts[accountKey(ref)]?.exits?.[leafId];
  const due =
    exit === undefined ||
    exit.status.phase === "ready" ||
    exit.status.phase === "sweep-ready" ||
    exit.status.phase === "waiting-confirmation";
  if (due) {
    const request = await engine.requests.prepare({
      method: "spark-unilateral-exit",
      account: ref,
      leafId,
    });
    await engine.requests.approve(request.id, "spark-unilateral-exit", { verify });
  }
  return engine.spark.getState().accounts[accountKey(ref)]?.exits?.[leafId];
}

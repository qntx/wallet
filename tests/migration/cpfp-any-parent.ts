import type { WalletEngine } from "@qntx/wallet-engine";

/**
 * Bump an unconfirmed Bitcoin transaction — the wallet's own send, or an incoming payment whose
 * output the account owns — with one CPFP child paying up to the target package fee rate.
 */
export async function bumpWithCpfp(
  engine: WalletEngine,
  account: { kind: "hd"; walletId: string; groupIndex: number; template: "btc.bip84" },
  network: string,
  txid: string,
  password: string,
  inputs?: ReadonlyArray<string>,
): Promise<void> {
  // before: { method: "cpfp", txId: trackedTransactionId, feeRate: 50 }
  const request = await engine.requests.prepare({
    method: "cpfp",
    account,
    network,
    txid,
    fee: { satPerVbyte: 50 },
    // Naming an output is the opt-in for spending one that may carry an inscription.
    ...(inputs === undefined ? {} : { inputs }),
  });
  // A child of an untracked parent carries no `target`; the build summary is still there.
  const spends = request.bitcoin?.inputs.map((input) => input.outpoint) ?? [];
  // oxlint-disable-next-line eslint/no-console -- the example logs to the console.
  console.log("cpfp child spends", spends);
  await engine.requests.approve(request.id, "cpfp", {
    verify: { kind: "password", password },
  });
}

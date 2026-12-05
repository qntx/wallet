import type { WalletEngine } from "@qntx/wallet-engine";

/** The fee UI renders the exact rates a send prepare builds at — never a second estimator. */
export async function feeTierRows(
  engine: WalletEngine,
  network: string,
): Promise<ReadonlyArray<{ readonly tier: string; readonly label: string }>> {
  const rates = await engine.transactions.bitcoinFeeRates(network);
  return rates.map(({ tier, satPerVbyte }) => ({
    tier,
    label: `${tier}: ~${String(satPerVbyte)} sat/vB`,
  }));
}

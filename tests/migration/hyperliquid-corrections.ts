/** After restart, read the original unlocked group. Unknown never means safe to re-place. */
import type {
  HyperliquidGroup,
  HyperliquidOutcomeCorrection,
  HyperliquidRecovery,
  HyperliquidTrade,
} from "@qntx/wallet-engine/apps/hyperliquid";

export async function recoverOrders(
  trade: HyperliquidTrade,
  group: HyperliquidGroup,
  update: (key: string, row: HyperliquidRecovery) => void,
): Promise<void> {
  for (const row of await trade.recover(group)) {
    // Modify keeps the cloid: originalOid identifies the old order, outcome.oid the replacement.
    update(`${row.id}/${row.leg}`, row);
  }
}

/** Live corrections update the order view; do not add a second fill when recovery reports it. */
export function watchOrderCorrections(
  trade: HyperliquidTrade,
  onCorrection: (correction: HyperliquidOutcomeCorrection) => void,
): () => void {
  return trade.corrections.subscribe(onCorrection);
}

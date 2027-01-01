/**
 * Use the same display for placement, `trade.recover(group)` after restart and late corrections.
 * Only placement can report a defensive `DELETE /order`. Never re-place an `unknown` order.
 */
import type {
  PolymarketCancelAttempt,
  PolymarketOrderOutcome,
  PolymarketProvider,
} from "@qntx/wallet-engine/apps/polymarket";

/** `unknown` never offers a retry. */
export function describeOutcome(outcome: PolymarketOrderOutcome): string {
  switch (outcome.kind) {
    case "resting":
    case "matched":
    case "delayed":
      return `order ${outcome.orderId} is on the book`;
    case "unmatched":
      return `order ${outcome.orderId} did not rest`;
    /* `canceled` carries `making` — the order row's `size_matched`. A value above "0" is a
       partial fill taken before the cancel; re-place only the unfilled remainder. */
    case "canceled":
      return `order ${outcome.orderId} canceled after filling ${outcome.making}`;
    case "rejected":
      return `refused: ${outcome.message}`;
    case "unknown": {
      const warning = `order ${outcome.orderId} may exist — do not place it again`;
      return outcome.cancel ? `${warning} (${cancelNote(outcome.cancel)})` : warning;
    }
    // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- the never assignment is the exhaustiveness proof
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

function cancelNote(cancel: PolymarketCancelAttempt): string {
  switch (cancel.kind) {
    case "canceled":
      return "canceled by id";
    case "not-canceled":
      return `cancel refused: ${cancel.reason}`;
    case "failed":
      return `cancel failed: ${cancel.message}`;
    // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- the never assignment is the exhaustiveness proof
    default: {
      const exhaustive: never = cancel;
      return exhaustive;
    }
  }
}

/** Fold late corrections into the order list — one per `unknown` that later proves a status. */
export function watchCorrections(
  pm: PolymarketProvider,
  onOutcome: (orderId: string, line: string) => void,
): () => void {
  return pm.trade.corrections.subscribe((correction) => {
    onOutcome(correction.orderId, describeOutcome(correction.outcome));
  });
}

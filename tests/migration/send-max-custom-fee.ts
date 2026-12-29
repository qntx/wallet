// oxlint-disable eslint/no-unused-expressions -- compile-time migration examples reference API shapes without executing them
import type { VerifyFactor } from "@qntx/wallet";
import type {
  PendingRequest,
  PrepareParams,
  RequestAcknowledgement,
  SendParams,
  TrackedTransaction,
  WalletEngine,
} from "@qntx/wallet-engine";
import { AmountChangedError, requiredAcknowledgement } from "@qntx/wallet-engine";

/**
 * `amount` is `bigint | "max"` on a send (`PayParams.amountSats`, `PayParams.token.amount` and
 * `SparkDepositInput.amountSats` widen the same way). Host arithmetic on the input must narrow
 * first — the resolved amount of a `"max"` build is what the prepared request's intent shows, never
 * the input.
 */
export const inputAmountBefore = (params: PrepareParams): void => {
  // oxlint-disable typescript/no-unsafe-assignment -- demonstrates the 0.15.0 narrowing
  // @ts-expect-error -- `amount` is `bigint | "max"`; narrow it before arithmetic
  const total: bigint = params.amount + 1n;
  // oxlint-enable typescript/no-unsafe-assignment
  total;
};

/** The exact upper bound a `"max"` input resolves against, or `undefined` for a fixed amount. */
export const amountCeiling = (params: PrepareParams): bigint | "max" => params.amount;

/** A wallet-origin send may sweep everything; a dApp-origin one is refused at `prepare`. */
export const sweepInput = (params: Omit<SendParams, "amount" | "verify">): PrepareParams => ({
  ...params,
  amount: "max",
});

/**
 * Custom fees: `{ maxFeePerGas, maxPriorityFeePerGas }` on eip1559 networks, `{ gasPrice }` on
 * legacy ones (the wrong shape is refused), `{ satPerVbyte }` on Bitcoin. The custom value signs
 * exactly as given, so `fee-below-network` and `fee-above-network` are checks the approval screen
 * must show and the user must acknowledge — they are part of `requiredAcknowledgement(request)`.
 */
export const customFeeInput = (
  params: Omit<SendParams, "amount" | "fee" | "verify">,
  amount: bigint,
): PrepareParams => ({
  ...params,
  amount,
  fee: { maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 1_500_000_000n },
});

/** The same send with a Bitcoin custom fee rate, an integer 1 … 10 000 sat/vB. */
export const customRateInput = (
  params: Omit<SendParams, "amount" | "fee" | "verify">,
  amount: bigint,
): PrepareParams => ({
  ...params,
  amount,
  fee: { satPerVbyte: 5 },
});

/**
 * Approving a `"max"` request re-reads the balance behind it: when the maximum moved since the
 * review, `approve` rebuilds the request under the same id, puts it back at `awaiting-approval`
 * with the new amount in its display and throws `AmountChangedError`. The host treats it exactly
 * like a changed simulation — re-read the request, confirm the new amount and approve again.
 */
export async function approveSend(
  engine: WalletEngine,
  request: PendingRequest,
  verify: VerifyFactor,
  confirm: (request: PendingRequest, shown: RequestAcknowledgement) => Promise<boolean>,
): Promise<string | undefined> {
  let current: PendingRequest | undefined = request;
  for (;;) {
    if (current === undefined) {
      return undefined;
    }
    const shown = requiredAcknowledgement(current);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one confirmation per rebuilt review
    if (!(await confirm(current, shown))) {
      engine.requests.reject(current.id);
      return undefined;
    }
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- retried only after a new confirmation
      const tx = await engine.requests.approve(current.id, "send", {
        verify,
        acknowledged: shown,
      });
      return tx.id;
    } catch (error) {
      if (error instanceof AmountChangedError) {
        current = engine.requests.getState().requests[current.id];
        continue;
      }
      throw error;
    }
  }
}

/**
 * A tracked Bitcoin send of a custom fee records `tier: "custom"` (a speed-up without `fee` quotes
 * the `fast` tier for it), and a sweep records `sweep: true` — its speed-up lowers the single payee
 * output instead of the change. Hosts decoding rows of the engine store must narrow both before
 * rendering fee or change details.
 */
export const bitcoinFeeLabel = (tx: TrackedTransaction): string | undefined => {
  const { btc } = tx;
  if (btc === undefined) {
    return undefined;
  }
  if (btc.tier === "custom") {
    return btc.sweep === true ? "custom sweep" : "custom";
  }
  return btc.tier;
};

/**
 * Polymarket funding: `deposit` answers a union — a direct deposit or an exact-amount approval the
 * host confirms before calling again — and the outcome type is `PolymarketActionOutcome` (the
 * 0.15.0 `PolymarketFundingOutcome` is gone). Withdraw pays out pUSD or unwrapped USDC.e/USDC, and
 * redeem/merge share the relayer lane's `unknown` outcome contract.
 */
import type { AppGroup } from "@qntx/wallet-engine/apps";
import type {
  PolymarketActionOutcome,
  PolymarketDeposit,
  PolymarketProvider,
} from "@qntx/wallet-engine/apps/polymarket";

declare const provider: PolymarketProvider;
declare const group: AppGroup;

/** The 0.15.0 shape — the deposit was itself the pending action. */
export async function deposit015(): Promise<string> {
  const pending = await provider.fund.deposit(group, { amount: 2_500_000n, fee: "normal" });
  // oxlint-disable typescript/no-unsafe-return -- demonstrates the removed 0.15.0 shape
  // @ts-expect-error — the union has no direct requestId; narrow on kind first
  return pending.requestId;
  // oxlint-enable typescript/no-unsafe-return
}

/** Narrow the union: an approval must confirm before `deposit` is called again. */
export async function depositUsdce(): Promise<{
  readonly step: string;
  readonly requestId: string;
}> {
  const result: PolymarketDeposit = await provider.fund.deposit(group, {
    amount: 25_000_000n,
    fee: "normal",
    asset: "USDC.e",
  });
  if (result.kind === "approval-required") {
    /* Exact-amount approval — or the zero reset when a short non-zero allowance stands. Confirm
       it, then call `deposit` again for the wrap itself. */
    return { step: "approval", requestId: result.approval.requestId };
  }
  return { step: "deposit", requestId: result.deposit.requestId };
}

/** Every funding/position action shares the outcome contract — `unknown` never means retry. */
export function describeAction(outcome: PolymarketActionOutcome): string {
  return outcome.kind === "ok"
    ? "confirmed"
    : "the submit was lost — reconcile from chain facts, never resubmit blindly";
}

/** The 0.15.0 outcome type name is gone. */
// oxlint-disable typescript/consistent-type-imports -- the removed name cannot be a type import
// @ts-expect-error — renamed to PolymarketActionOutcome
export type OldOutcome = import("@qntx/wallet-engine/apps/polymarket").PolymarketFundingOutcome;
// oxlint-enable typescript/consistent-type-imports

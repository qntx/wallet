import type { SimulationOutcome } from "../requests/simulation.ts";
import { assertOutflowSimulation } from "./index.ts";
import type { EvmApproval, QuoteNetworkFee } from "./index.ts";

export type AcrossBridgeQuote = {
  readonly provider: "across";
  /** Verified against the origin SpokePool; recomputed before preparing the deposit. */
  readonly approval: EvmApproval;
  /** Source-network fee estimate per leg (approval steps + deposit), display-only. */
  readonly networkFees: ReadonlyArray<QuoteNetworkFee>;
  /** Across protocol relay fee (`inputAmount - outputAmount` in `inputToken` base units). */
  readonly fees: {
    readonly relay: {
      readonly token: string;
      readonly amount: bigint;
    };
  };
  readonly inputToken: string;
  readonly outputToken: string;
  readonly inputAmount: bigint;
  readonly outputAmount: bigint;
  readonly destinationNetwork: string;
  readonly quoteTimestamp: number;
  readonly fillDeadline: number;
  /** Expected bridge delivery time in seconds from the Across quote. */
  readonly expectedFillTimeSec: number;
  readonly exclusiveRelayer: string;
  readonly exclusivityParameter: number;
  readonly spokePool: string;
  readonly taker: string;
  readonly fetchedAt: number;
};

/** The deposit status Across reports for an origin transaction — display only. */
export type AcrossBridgeStatus = {
  readonly status: "pending" | "filled" | "expired" | "refunded" | "failed" | "unknown";
  readonly fillTxHash?: string;
  /** True when a pending deposit has exceeded its persisted `expectedFillTimeSec`. */
  readonly delayed?: boolean;
};

/**
 * Asserts the origin-chain simulation keeps the deposit's terms: the input asset loses at most
 * `inputAmount` (plus the fee for a native deposit, whose gas pays in the same asset — the
 * simulation's native diff already includes it) and no other asset decreases. The destination leg
 * is invisible to an origin-chain simulation — the relayer fills it.
 */
export const assertBridgeSimulation = (
  quote: AcrossBridgeQuote,
  simulation: SimulationOutcome | undefined,
  gasCost: bigint,
): void => {
  assertOutflowSimulation(simulation, "bridge", quote.inputToken, quote.inputAmount, gasCost);
};

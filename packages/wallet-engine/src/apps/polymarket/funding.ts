/**
 * Polymarket funding — collateral in and out (design §3 Deposit/Withdraw):
 *
 * - `deposit`: pUSD moves as the described `send` from the owner's EOA to the located **deployed**
 *   deposit wallet. USDC.e/USDC wrap through the CollateralOnramp: paused asset → `unavailable`;
 *   the owner's chain allowance decides `approval-required` (exact amount, or a zero reset when a
 *   short non-zero allowance stands — the pipeline refuses a non-zero overwrite) vs the
 *   `evm.transaction` `wrap(asset, depositWallet, amount)` the pipeline rebuilds with fresh fees.
 * - `withdraw`: a relayer `Batch` — pUSD moves as one `transfer(owner, amount)`; USDC.e/USDC pay out
 *   unwrapped as `[pUSD.approve(Offramp, amount), Offramp.unwrap(asset, owner, amount)]` — the
 *   exact approval is consumed inside the same batch. Amount is bounded by the wallet's on-chain
 *   pUSD balance. The destination is always the owner's own EOA, so a lost submit is `unknown` and
 *   a user retry can never move funds out of the owner's control (never auto-resubmitted).
 *
 * Neither is eligibility-gated — a deposit or withdraw opens nothing on the exchange.
 */
import { RequestEndedError } from "../spi.ts";
import type { AppGroup, AppRequests, EvmFee } from "../spi.ts";
import { approveData, transferData, unwrapData, wrapData } from "./abi.ts";
import { locateForSigning } from "./account.ts";
import type { PolymarketAccountReads } from "./account.ts";
import type { PolymarketChain } from "./chain.ts";
import { COLLATERAL_OFFRAMP, COLLATERAL_ONRAMP, PUSD, USDC, USDC_E } from "./constants.ts";
import { PolymarketError } from "./errors.ts";
import type { PolymarketRelay } from "./relay.ts";
import { accountRef } from "./relayer.ts";
import type { RelayerCall } from "./relayer.ts";
import { PRODUCTION_VENUE } from "./venue.ts";
import type { PolymarketVenue } from "./venue.ts";
import { requireDepositWallet } from "./wallets.ts";

export type PolymarketActionOutcome = { readonly kind: "ok" } | { readonly kind: "unknown" };

export type PolymarketPendingAction = {
  readonly requestId: string;
  readonly outcome: Promise<PolymarketActionOutcome>;
};

export type PolymarketStablecoin = "USDC.e" | "USDC";

export type PolymarketDeposit =
  | { readonly kind: "approval-required"; readonly approval: PolymarketPendingAction }
  | { readonly kind: "deposit"; readonly deposit: PolymarketPendingAction };

export type PolymarketFunding = {
  /**
   * Move `amount` (6-decimal units) into the deposit wallet — pUSD directly, USDC.e/USDC wrapped
   * through the CollateralOnramp. Not eligibility-gated: a deposit opens nothing.
   */
  readonly deposit: (
    group: AppGroup,
    params: {
      readonly amount: bigint;
      readonly fee: EvmFee;
      readonly asset?: "pUSD" | PolymarketStablecoin;
    },
  ) => Promise<PolymarketDeposit>;
  /**
   * Move `amount` back to the owner's EOA — pUSD or unwrapped to USDC.e/USDC through the
   * CollateralOfframp. Needs the host's builder signer. `unknown` means the submit was lost;
   * `relay.reconcile` decides it from chain facts, never blind resubmission.
   */
  readonly withdraw: (
    group: AppGroup,
    params: { readonly amount: bigint; readonly asset?: "pUSD" | PolymarketStablecoin },
  ) => Promise<PolymarketPendingAction>;
};

export type PolymarketFundingOptions = {
  readonly account: PolymarketAccountReads;
  readonly chain: PolymarketChain;
  readonly relay: PolymarketRelay;
  /** Whether the host configured a builder — presence gates `withdraw` before any request. */
  readonly hasBuilder: boolean;
  readonly requests?: Pick<AppRequests, "prepare" | "outcome">;
  readonly venue?: PolymarketVenue;
};

const stablecoinAddress = (asset: PolymarketStablecoin): `0x${string}` =>
  asset === "USDC" ? USDC : USDC_E;

export function createPolymarketFunding(options: PolymarketFundingOptions): PolymarketFunding {
  const venue = options.venue ?? PRODUCTION_VENUE;
  const requirePipeline = (): Pick<AppRequests, "prepare" | "outcome"> => {
    if (options.requests === undefined) {
      throw new PolymarketError("not-enabled", "missing request pipeline");
    }
    return options.requests;
  };

  /* A `send`/`evm-approve`/wrap deposit confirms with the request itself — its outcome is the
     pipeline's, so a resolved request is `ok` and a refusal is `approval-rejected`. */
  const directOutcome = async (requestId: string): Promise<PolymarketActionOutcome> => {
    const requests = requirePipeline();
    try {
      const result = await requests.outcome(requestId);
      if (!("family" in result) && !("kind" in result)) {
        throw new PolymarketError("unavailable", "the request resolved without a result");
      }
      return { kind: "ok" };
    } catch (error) {
      if (error instanceof RequestEndedError) {
        throw new PolymarketError("approval-rejected", `the request was ${error.stage}`, error);
      }
      throw error;
    }
  };

  return {
    deposit: async (group, { amount, fee, asset = "pUSD" }) => {
      const requests = requirePipeline();
      if (amount <= 0n) {
        throw new PolymarketError("invalid-input", "amount must be positive");
      }
      const located = requireDepositWallet(await locateForSigning(options.account, group));
      if (asset === "pUSD") {
        const pending = await requests.prepare({
          method: "send",
          account: accountRef(group),
          network: venue.network,
          to: located.wallet,
          amount,
          token: PUSD,
          fee,
        });
        return {
          kind: "deposit",
          deposit: { requestId: pending.id, outcome: directOutcome(pending.id) },
        };
      }
      /* USDC.e / USDC wrap through the onramp — its pause flag and the owner's allowance are chain
         facts. */
      const token = stablecoinAddress(asset);
      if (await options.chain.paused(COLLATERAL_ONRAMP, token)) {
        throw new PolymarketError("unavailable", `the onramp is paused for ${asset}`);
      }
      const allowance = await options.chain.allowance(token, located.signer, COLLATERAL_ONRAMP);
      if (allowance < amount) {
        /* A short non-zero allowance is reset to zero first — the pipeline refuses a non-zero
           overwrite; the host calls `deposit` again once the approval confirmed. */
        const pending = await requests.prepare({
          method: "evm-approve",
          account: accountRef(group),
          network: venue.network,
          token,
          spender: COLLATERAL_ONRAMP,
          amount: allowance === 0n ? amount : 0n,
          fee,
        });
        return {
          kind: "approval-required",
          approval: { requestId: pending.id, outcome: directOutcome(pending.id) },
        };
      }
      const data = wrapData(token, located.wallet, amount);
      const pending = await requests.prepare({
        method: "evm-sign",
        account: accountRef(group),
        network: venue.network,
        request: {
          kind: "evm.transaction",
          network: venue.network,
          account: accountRef(group),
          /* The pipeline rebuilds nonce and fees; the skeleton only carries `to`/`data`/`value`. */
          tx: {
            type: "eip1559",
            chainId: venue.chainId,
            nonce: 0,
            gas: "0x0",
            to: COLLATERAL_ONRAMP,
            value: "0x0",
            data,
            accessList: [],
            maxFeePerGas: "0x0",
            maxPriorityFeePerGas: "0x0",
          },
        },
      });
      return {
        kind: "deposit",
        deposit: { requestId: pending.id, outcome: directOutcome(pending.id) },
      };
    },

    withdraw: async (selected, { amount, asset = "pUSD" }) => {
      const group = { ...selected };
      const checkSession = options.relay.checkpoint?.();
      requirePipeline();
      if (amount <= 0n) {
        throw new PolymarketError("invalid-input", "amount must be positive");
      }
      /* The batch submits through the builder-signed relayer — refuse before any request. */
      if (!options.hasBuilder) {
        throw new PolymarketError("builder-required", "relayer needs builder signer");
      }
      const located = requireDepositWallet(await locateForSigning(options.account, group));
      const balance = await options.chain.erc20Balance(PUSD, located.wallet);
      if (amount > balance) {
        throw new PolymarketError(
          "invalid-input",
          `the deposit wallet holds ${balance.toString(10)} pUSD base units — cannot withdraw ${amount.toString(10)}`,
        );
      }
      const transfer = transferData(located.signer, amount);
      let calls: ReadonlyArray<RelayerCall>;
      let metadata: string;
      if (asset === "pUSD") {
        calls = [{ target: PUSD, value: "0", data: transfer }];
        metadata = "Withdraw pUSD";
      } else {
        const token = stablecoinAddress(asset);
        if (await options.chain.paused(COLLATERAL_OFFRAMP, token)) {
          throw new PolymarketError("unavailable", `the offramp is paused for ${asset}`);
        }
        /* The exact approval is consumed by the unwrap inside the same batch — no residual
           allowance. */
        calls = [
          {
            target: PUSD,
            value: "0",
            data: approveData(COLLATERAL_OFFRAMP, amount),
          },
          {
            target: COLLATERAL_OFFRAMP,
            value: "0",
            data: unwrapData(token, located.signer, amount),
          },
        ];
        metadata = `Withdraw ${asset}`;
      }
      return options.relay.run({ group, located, kind: "withdraw", calls, metadata, checkSession });
    },
  };
}

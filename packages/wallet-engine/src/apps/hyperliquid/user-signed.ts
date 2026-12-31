import type { IRequestTransport } from "@nktkas/hyperliquid";

import { WalletError } from "@qntx/wallet";
import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import type { AppFlow, AppRequests } from "../spi.ts";
import type { HyperliquidGroup } from "./agents.ts";
import type { HyperliquidClock } from "./clock.ts";
import type {
  assertHyperliquidReview,
  buildUserSigned,
  HyperliquidUserSignedKey,
  HyperliquidUserSignedParams,
} from "./domain.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidActionOutcome } from "./exchange.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import {
  accountRef,
  assertClock,
  networks,
  post,
  signatureOf,
  trackPending,
  unavailable,
} from "./wire.ts";

/** A user-signed action waiting on approval — the host presents `requestId`'s prompt. */
export type HyperliquidPendingAction = {
  /** The approval request the host shows; the prompt is the kernel-described typed data. */
  readonly requestId: string;
  /**
   * Resolves once the approval resolved and the signed action was posted: `ok`, or `unknown` when
   * the POST's outcome is unknowable (the action may have committed — refresh the account). Rejects
   * with `approval-rejected` when the request is refused/expired and `rejected` when Hyperliquid
   * answers `status: "err"`.
   */
  readonly outcome: Promise<HyperliquidActionOutcome>;
};

type ApprovalFlow = Partial<Pick<AppFlow, "assertActive" | "write">> & {
  readonly dispatching?: (nonce: number) => void | Promise<void>;
};
export type HyperliquidUserSigned = {
  readonly [K in HyperliquidUserSignedKey]: (
    group: HyperliquidGroup,
    params: HyperliquidUserSignedParams[K],
    flow?: ApprovalFlow,
  ) => Promise<HyperliquidPendingAction>;
};

type DomainModule = {
  readonly buildUserSigned: typeof buildUserSigned;
  readonly assertHyperliquidReview: typeof assertHyperliquidReview;
};
let domainMod: Promise<DomainModule> | undefined;
const loadDomain = async (): Promise<DomainModule> => {
  domainMod ??= import("./domain.ts");
  return domainMod;
};

export function createHyperliquidUserSigned(options: {
  readonly requests: AppRequests;
  readonly transport: IRequestTransport;
  readonly clock: HyperliquidClock;
  readonly markets: HyperliquidMarkets;
  readonly ownerOf: (group: HyperliquidGroup) => Promise<string>;
  readonly network: HyperliquidNetwork;
}): HyperliquidUserSigned {
  const { network, requests } = options;
  const { id: chainId, caip } = networks[network];
  const actionFor =
    <K extends HyperliquidUserSignedKey>(key: K) =>
    async (
      group: HyperliquidGroup,
      params: HyperliquidUserSignedParams[K],
      flow?: ApprovalFlow,
    ) => {
      const current = flow?.assertActive ?? requests.checkpoint?.();
      current?.();
      const { buildUserSigned, assertHyperliquidReview } = await loadDomain();
      await assertClock(options);
      const owner = await options.ownerOf(group).catch((error: unknown) => {
        if (error instanceof WalletError && error.code === "locked") {
          throw new HyperliquidError("unlock-required", "vault locked", error);
        }
        throw error;
      });
      const nonce = options.clock.nextNonce(owner);
      const { typedData, action } = buildUserSigned(network, key, params, nonce);
      current?.();
      const account = accountRef(group);
      const pending = await requests.prepare(
        {
          method: "evm-sign",
          account: { ...account },
          network: caip,
          request: { kind: "evm.typed-data", network: caip, account: { ...account }, typedData },
        },
        (request) => {
          current?.(request);
          assertHyperliquidReview(request, {
            caip,
            chainId,
            network,
            owner,
            account,
            key,
            typedData,
          });
        },
      );
      flow?.assertActive?.();
      flow?.write?.({ requestId: pending.id });
      return trackPending(requests, pending, async (result) => {
        if (!("kind" in result) || result.kind !== "evm.typed-data") {
          unavailable("malformed signature");
        }
        const signature = signatureOf(result.signature);
        current?.();
        await flow?.dispatching?.(nonce);
        const reply = await post(options.transport, { action, nonce, signature });
        return { kind: reply?.["status"] === "ok" ? "ok" : "unknown" };
      });
    };
  return {
    approveAgent: actionFor("approveAgent"),
    approveBuilderFee: actionFor("approveBuilderFee"),
    usdClassTransfer: actionFor("usdClassTransfer"),
    usdSend: actionFor("usdSend"),
    spotSend: actionFor("spotSend"),
    withdraw: actionFor("withdraw"),
  };
}

import type { IRequestTransport } from "@nktkas/hyperliquid";

import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import type { AppRequests } from "../spi.ts";
import type { HyperliquidGroup } from "./agents.ts";
import type { HyperliquidClock } from "./clock.ts";
import type { HyperliquidActionOutcome } from "./exchange.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import {
  accountRef,
  address,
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

type Send = { readonly destination: string; readonly amount: string };
type Params = {
  approveAgent: { readonly agentAddress: string; readonly agentName: string };
  approveBuilderFee: { readonly builder: string; readonly maxFeeRate: string };
  usdClassTransfer: { readonly amount: string; readonly toPerp: boolean };
  usdSend: Send;
  spotSend: Send & { readonly token: string };
  withdraw: Send;
};
export type HyperliquidUserSigned = {
  readonly [K in keyof Params]: (
    group: HyperliquidGroup,
    params: Params[K],
  ) => Promise<HyperliquidPendingAction>;
};

const field = (name: string, type = "string") => ({ name, type });
const domain = [
  field("name"),
  field("version"),
  field("chainId", "uint256"),
  field("verifyingContract", "address"),
];
const amount = field("amount");
const destination = field("destination");
// The kernel recognizes these lists verbatim. The SDK constants are the test oracle.
const send = [destination, amount];

export function createHyperliquidUserSigned(options: {
  readonly requests: AppRequests;
  readonly transport: IRequestTransport;
  readonly clock: HyperliquidClock;
  readonly markets: HyperliquidMarkets;
  readonly ownerOf: (group: HyperliquidGroup) => Promise<string>;
  readonly network: HyperliquidNetwork;
}): HyperliquidUserSigned {
  const { network, requests } = options;
  const { id: chainId, caip, signatureChainId } = networks[network];
  const actionFor =
    <K extends keyof Params>(key: K, list: Array<ReturnType<typeof field>>) =>
    async (group: HyperliquidGroup, params: Params[K]) => {
      const nonceField = list[0] === destination ? "time" : "nonce";
      const primaryType = `HyperliquidTransaction:${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      const values: Record<string, unknown> = {};
      const input: Record<string, unknown> = params;
      for (const { name, type } of list) {
        const value = input[name];
        values[name] = type === "address" || name === "destination" ? address(value) : value;
      }
      await assertClock(options);
      const nonce = options.clock.nextNonce(await options.ownerOf(group));
      const message = { hyperliquidChain: network, ...values, [nonceField]: nonce };
      const typedData = JSON.stringify({
        types: {
          EIP712Domain: domain,
          [primaryType]: [field("hyperliquidChain"), ...list, field(nonceField, "uint64")],
        },
        primaryType,
        domain: {
          name: "HyperliquidSignTransaction",
          version: "1",
          chainId,
          verifyingContract: `0x${"0".repeat(40)}`,
        },
        message,
      });
      const account = accountRef(group);
      const pending = await requests.prepare({
        method: "evm-sign",
        account,
        network: caip,
        request: { kind: "evm.typed-data", network: caip, account, typedData },
      });
      const action = {
        type: key === "withdraw" ? "withdraw3" : key,
        signatureChainId,
        ...message,
      };
      return trackPending(requests, pending, async (result) => {
        if (
          !("kind" in result) ||
          (result.kind !== "evm.typed-data" && result.kind !== "evm.personal-message")
        ) {
          unavailable("malformed signature");
        }
        const signature = signatureOf(result.signature);
        const reply = await post(options.transport, { action, nonce, signature });
        return { kind: reply?.["status"] === "ok" ? "ok" : "unknown" };
      });
    };
  return {
    approveAgent: actionFor("approveAgent", [field("agentAddress", "address"), field("agentName")]),
    approveBuilderFee: actionFor("approveBuilderFee", [
      field("maxFeeRate"),
      field("builder", "address"),
    ]),
    usdClassTransfer: actionFor("usdClassTransfer", [amount, field("toPerp", "bool")]),
    usdSend: actionFor("usdSend", send),
    spotSend: actionFor("spotSend", [destination, field("token"), amount]),
    withdraw: actionFor("withdraw", send),
  };
}

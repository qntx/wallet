import type { IRequestTransport } from "@nktkas/hyperliquid";

import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import type { AppRequests } from "../spi.ts";
import type { HyperliquidGroup } from "./agents.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidActionOutcome } from "./exchange.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import {
  accountRef,
  address,
  assertClock,
  isRecord,
  readString,
  signatureOf,
  trackPending,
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
const fields = {
  approveAgent: [field("agentAddress", "address"), field("agentName")],
  approveBuilderFee: [field("maxFeeRate"), field("builder", "address")],
  usdClassTransfer: [amount, field("toPerp", "bool")],
  usdSend: [destination, amount],
  spotSend: [destination, field("token"), amount],
  withdraw: [destination, amount],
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
  const chainId = network === "Mainnet" ? 42161 : 421614;
  const caip = `eip155:${chainId}`;
  const actionFor =
    <K extends keyof Params>(key: K) =>
    async (group: HyperliquidGroup, params: Params[K]) => {
      const list = fields[key];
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
        signatureChainId: `0x${chainId.toString(16)}`,
        ...message,
      };
      return trackPending(requests, pending, async (result) => {
        if (
          !("kind" in result) ||
          (result.kind !== "evm.typed-data" && result.kind !== "evm.personal-message")
        ) {
          throw new HyperliquidError("unavailable", "missing signature");
        }
        const signature = signatureOf(result.signature);
        // A lost or malformed reply may have committed. User-signed actions are never re-posted.
        let body: unknown;
        try {
          body = await options.transport.request("exchange", { action, nonce, signature });
        } catch {
          return { kind: "unknown" };
        }
        if (isRecord(body)) {
          if (body["status"] === "ok") {
            return { kind: "ok" };
          }
          if (body["status"] === "err") {
            throw new HyperliquidError("rejected", readString(body["response"]) ?? "rejected");
          }
        }
        return { kind: "unknown" };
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

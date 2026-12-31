import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import type { AppRequests } from "../spi.ts";
import { address, invalid, networks } from "./wire.ts";

type Send = { readonly destination: string; readonly amount: string };
export type HyperliquidUserSignedParams = {
  approveAgent: { readonly agentAddress: string; readonly agentName: string };
  approveBuilderFee: { readonly builder: string; readonly maxFeeRate: string };
  usdClassTransfer: { readonly amount: string; readonly toPerp: boolean };
  usdSend: Send;
  spotSend: Send & { readonly token: string };
  withdraw: Send;
};
export type HyperliquidUserSignedKey = keyof HyperliquidUserSignedParams;

type Field = { readonly name: string; readonly type: string };
const field = (name: string, type = "string"): Field => ({ name, type });
const DOMAIN_FIELDS: ReadonlyArray<Field> = [
  field("name"),
  field("version"),
  field("chainId", "uint256"),
  field("verifyingContract", "address"),
];
const amount = field("amount");
const destination = field("destination");
const send: ReadonlyArray<Field> = [destination, amount];

// The kernel recognizes these lists verbatim. The SDK constants are the test oracle.
const FIELDS: Record<HyperliquidUserSignedKey, ReadonlyArray<Field>> = {
  approveAgent: [field("agentAddress", "address"), field("agentName")],
  approveBuilderFee: [field("maxFeeRate"), field("builder", "address")],
  usdClassTransfer: [amount, field("toPerp", "bool")],
  usdSend: send,
  spotSend: [destination, field("token"), amount],
  withdraw: send,
};

const ACTION: Record<HyperliquidUserSignedKey, string> = {
  approveAgent: "approve-agent",
  approveBuilderFee: "approve-builder-fee",
  usdClassTransfer: "usd-class-transfer",
  usdSend: "usd-send",
  spotSend: "spot-send",
  withdraw: "withdraw",
};

/** Build the exact EIP-712 typed-data document and exchange action for a user-signed request. */
export function buildUserSigned<K extends HyperliquidUserSignedKey>(
  network: HyperliquidNetwork,
  key: K,
  params: HyperliquidUserSignedParams[K],
  nonce: number,
): { readonly typedData: string; readonly action: Record<string, unknown> } {
  const list = FIELDS[key];
  const { id: chainId, signatureChainId } = networks[network];
  const nonceField = list[0] === destination ? "time" : "nonce";
  const primaryType = `HyperliquidTransaction:${key.charAt(0).toUpperCase()}${key.slice(1)}`;
  const values: Record<string, unknown> = {};
  const input: Record<string, unknown> = params;
  for (const { name, type } of list) {
    const value = input[name];
    values[name] = type === "address" || name === "destination" ? address(value) : value;
  }
  const message = { hyperliquidChain: network, ...values, [nonceField]: nonce };
  const typedData = JSON.stringify({
    types: {
      EIP712Domain: DOMAIN_FIELDS,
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
  return {
    typedData,
    action: { type: key === "withdraw" ? "withdraw3" : key, signatureChainId, ...message },
  };
}

/** Reject any review that does not match the recognized Hyperliquid domain, action, and account. */
export function assertHyperliquidReview(
  request: Parameters<NonNullable<Parameters<AppRequests["prepare"]>[1]>>[0],
  expected: {
    readonly caip: string;
    readonly chainId: number;
    readonly network: HyperliquidNetwork;
    readonly owner: string;
    readonly account: {
      readonly walletId: string;
      readonly groupIndex: number;
      readonly template: string;
    };
    readonly key: HyperliquidUserSignedKey;
    readonly typedData: string;
  },
): void {
  const { display, account: selected, appTypedData } = request;
  const decoded =
    "family" in display && display.family === "evm" && display.blind === undefined
      ? display.message
      : undefined;
  if (
    request.network !== expected.caip ||
    appTypedData?.signer.toLowerCase() !== expected.owner ||
    !("kind" in selected) ||
    selected.kind !== "hd" ||
    !("template" in selected) ||
    selected.template !== expected.account.template ||
    selected.walletId !== expected.account.walletId ||
    selected.groupIndex !== expected.account.groupIndex ||
    decoded?.kind !== "typed-data" ||
    decoded.hyperliquid?.kind !== ACTION[expected.key] ||
    decoded.hyperliquid.chain !== expected.network ||
    decoded.domain.chainId !== expected.chainId ||
    appTypedData.source !== expected.typedData
  ) {
    invalid("action mismatch");
  }
}

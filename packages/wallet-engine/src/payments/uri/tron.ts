/**
 * `tron:` payment URIs — the de-facto form Edge wallets emit:
 * `tron:<T-address>[?amount=<decimal>][&label=…][&message=…]`. No TRON standard exists; the URI
 * names no asset, so `asset` is `unspecified` and the host makes the user pick TRX or a TRC-20.
 */
import { isTronAddress } from "@qntx/wallet-chains/tron";

import type { TransferRequest } from "./types.ts";

export type TronResult =
  | { readonly kind: "transfer"; readonly transfer: TransferRequest }
  | { readonly kind: "invalid"; readonly reason: "malformed" };

const malformed: TronResult = { kind: "invalid", reason: "malformed" };

const KEYS = new Set(["amount", "label", "message"]);

/** Parse the payload of a `tron:` URI (scheme already stripped, case preserved). */
export function tronParse(rest: string): TronResult {
  if (rest.startsWith("//")) {
    return malformed;
  }
  const q = rest.indexOf("?");
  const address = q === -1 ? rest : rest.slice(0, q);
  const queryText = q === -1 ? "" : rest.slice(q + 1);
  if (!isTronAddress(address)) {
    return malformed;
  }
  const params = new Map<string, string>();
  if (queryText.length > 0) {
    for (const pair of queryText.split("&")) {
      const eq = pair.indexOf("=");
      if (eq === -1) {
        return malformed;
      }
      let key: string;
      let value: string;
      try {
        key = decodeURIComponent(pair.slice(0, eq));
        value = decodeURIComponent(pair.slice(eq + 1));
      } catch {
        return malformed;
      }
      if (!KEYS.has(key) || params.has(key)) {
        return malformed;
      }
      params.set(key, value);
    }
  }
  const amountText = params.get("amount");
  let amount: TransferRequest["amount"];
  if (amountText !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(amountText)) {
      return malformed;
    }
    amount = { kind: "decimal", value: amountText };
  }
  const label = params.get("label");
  const message = params.get("message");
  return {
    kind: "transfer",
    transfer: {
      format: "tron",
      family: "tron",
      to: address,
      asset: { kind: "unspecified" },
      ...(amount === undefined ? {} : { amount }),
      ...(label === undefined || label.length === 0 ? {} : { label }),
      ...(message === undefined || message.length === 0 ? {} : { message }),
    },
  };
}

/**
 * Solana Pay transfer-request URIs (`solana:<recipient>`). Query decoding follows the reference
 * implementation's `URLSearchParams` semantics — `+` is a space — except that a percent-decode
 * error is malformed rather than passing through. Transaction requests (`solana:<https link>`) are
 * unsupported, never followed.
 */
import { isAddress } from "@solana/kit";

import type { TransferRequest } from "./types.ts";

export type SolanaPayResult =
  | { readonly kind: "transfer"; readonly transfer: TransferRequest }
  | { readonly kind: "unsupported"; readonly format: "solana-transaction-request" }
  | { readonly kind: "invalid"; readonly reason: "malformed" };

const malformed: SolanaPayResult = { kind: "invalid", reason: "malformed" };
const unsupported: SolanaPayResult = { kind: "unsupported", format: "solana-transaction-request" };

const SINGLE_KEYS = new Set(["amount", "spl-token", "label", "message", "memo"]);
const MAX_REFERENCES = 8;

/** `+` is a space, then percent-decode; `undefined` on a decode error. */
function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text.replaceAll("+", " "));
  } catch {
    return undefined;
  }
}

/** Parse the payload of a `solana:` URI (scheme already stripped, case preserved). */
export function solanaPayParse(rest: string): SolanaPayResult {
  const q = rest.indexOf("?");
  const path = q === -1 ? rest : rest.slice(0, q);
  const queryText = q === -1 ? "" : rest.slice(q + 1);
  if (path.length === 0) {
    return malformed;
  }
  if (/[:%]/.test(path)) {
    // A transaction request is an https link in the path — never a transfer.
    return unsupported;
  }
  if (!isAddress(path)) {
    return malformed;
  }
  const singles = new Map<string, string>();
  const references: string[] = [];
  if (queryText.length > 0) {
    for (const pair of queryText.split("&")) {
      const eq = pair.indexOf("=");
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      const rawValue = eq === -1 ? "" : pair.slice(eq + 1);
      const key = decode(rawKey);
      const value = decode(rawValue);
      if (key === undefined || value === undefined) {
        return malformed;
      }
      if (key === "reference") {
        if (!isAddress(value) || references.includes(value)) {
          return malformed;
        }
        references.push(value);
        if (references.length > MAX_REFERENCES) {
          return malformed;
        }
        continue;
      }
      if (!SINGLE_KEYS.has(key)) {
        // Unknown keys are ignored, as the reference implementation does.
        continue;
      }
      if (singles.has(key)) {
        return malformed;
      }
      singles.set(key, value);
    }
  }
  const amountText = singles.get("amount");
  let amount: TransferRequest["amount"];
  if (amountText !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(amountText)) {
      return malformed;
    }
    const mint = singles.get("spl-token");
    if (mint === undefined) {
      const frac = /^\d+\.(\d+)$/.exec(amountText)?.[1] ?? "";
      if (frac.length > 9) {
        return malformed;
      }
    }
    amount = { kind: "decimal", value: amountText };
  }
  const mint = singles.get("spl-token");
  if (mint !== undefined && !isAddress(mint)) {
    return malformed;
  }
  const label = singles.get("label");
  const message = singles.get("message");
  const memo = singles.get("memo");
  return {
    kind: "transfer",
    transfer: {
      format: "solana-pay",
      family: "solana",
      to: path,
      asset: mint === undefined ? { kind: "native" } : { kind: "token", address: mint },
      ...(amount === undefined ? {} : { amount }),
      ...(label === undefined || label.length === 0 ? {} : { label }),
      ...(message === undefined || message.length === 0 ? {} : { message }),
      ...(memo === undefined || memo.length === 0 ? {} : { memo }),
      ...(references.length === 0 ? {} : { references }),
    },
  };
}

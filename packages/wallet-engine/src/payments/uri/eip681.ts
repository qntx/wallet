import { ens_normalize } from "@adraffy/ens-normalize";
/**
 * EIP-681 `ethereum:` payment-request URIs. Supported: a native send (`value`) or `/transfer` with
 * `address`/`uint256` on a token contract given by address. Any other function call — the spec's
 * escape hatch — is `unsupported ethereum-call`, never parsed further.
 */
import { getAddress } from "viem";

import { eip681Number } from "./amount.ts";
import type { TransferRequest } from "./types.ts";

export type Eip681Result =
  | { readonly kind: "transfer"; readonly transfer: TransferRequest }
  | { readonly kind: "unsupported"; readonly format: "ethereum-call" }
  | { readonly kind: "invalid"; readonly reason: "malformed" };

const malformed: Eip681Result = { kind: "invalid", reason: "malformed" };
const unsupported: Eip681Result = { kind: "unsupported", format: "ethereum-call" };

/**
 * Hex address with the EIP-55 rule: exactly 40 hex digits after `0x`/`0X` (hex always takes
 * precedence — never a name); all-lowercase or all-uppercase is accepted, mixed case must match the
 * checksum. Returns the checksummed form, `undefined` when invalid.
 */
export function evmAddress(text: string): string | undefined {
  if (!/^0[xX][0-9a-fA-F]{40}$/.test(text)) {
    return undefined;
  }
  const hex = text.slice(2);
  const checksummed = getAddress(`0x${hex.toLowerCase()}`);
  if (hex !== hex.toLowerCase() && hex !== hex.toUpperCase() && `0x${hex}` !== checksummed) {
    return undefined;
  }
  return checksummed;
}

/** An EIP-681 target or `address` parameter: hex per the checksum rule, else an ENS name. */
function target(text: string): string | undefined {
  if (/^0[xX]/.test(text)) {
    return evmAddress(text);
  }
  if (!text.includes(".")) {
    return undefined;
  }
  try {
    return ens_normalize(text);
  } catch {
    return undefined;
  }
}

/** Parse the payload of an `ethereum:` URI (the scheme already stripped, case preserved). */
export function eip681Parse(rest: string): Eip681Result {
  // Payload: optional `pay-` — but a `<word>-0x…` payload with any other prefix is the spec's
  // upgrade path, which we do not support.
  let payload = rest;
  const prefixed = /^([A-Za-z0-9]+)-(0x.*)$/.exec(payload);
  if (prefixed !== null) {
    if (prefixed[1] !== "pay") {
      return unsupported;
    }
    payload = prefixed[2] ?? "";
  }
  const targetEnd = payload.search(/[@/?]/);
  const targetText = targetEnd === -1 ? payload : payload.slice(0, targetEnd);
  let restAfterTarget = targetEnd === -1 ? "" : payload.slice(targetEnd);
  if (targetText.length === 0) {
    return malformed;
  }
  const to = target(targetText);
  if (to === undefined) {
    return malformed;
  }
  const isName = !/^0[xX]/.test(targetText);
  let network: string | undefined;
  if (restAfterTarget.startsWith("@")) {
    const end = restAfterTarget.search(/[/?]/);
    const chain = end === -1 ? restAfterTarget.slice(1) : restAfterTarget.slice(1, end);
    restAfterTarget = end === -1 ? "" : restAfterTarget.slice(end);
    if (!/^[1-9][0-9]*$/.test(chain) || Number(chain) > Number.MAX_SAFE_INTEGER) {
      return malformed;
    }
    network = `eip155:${chain}`;
  }
  let fn: string | undefined;
  if (restAfterTarget.startsWith("/")) {
    const q = restAfterTarget.indexOf("?");
    fn = q === -1 ? restAfterTarget.slice(1) : restAfterTarget.slice(1, q);
    restAfterTarget = q === -1 ? "" : restAfterTarget.slice(q);
    if (fn.length === 0) {
      return malformed;
    }
  }
  if (restAfterTarget.length > 0 && !restAfterTarget.startsWith("?")) {
    return malformed;
  }
  const queryText = restAfterTarget.startsWith("?") ? restAfterTarget.slice(1) : "";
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
      if (params.has(key)) {
        return malformed;
      }
      params.set(key, value);
    }
  }
  const gasKeys: ReadonlyArray<string> = ["gas", "gasLimit", "gasPrice"];
  if (fn === undefined) {
    for (const key of params.keys()) {
      if (key !== "value" && !gasKeys.includes(key)) {
        return malformed;
      }
    }
  } else if (fn === "transfer") {
    for (const key of params.keys()) {
      if (key === "value") {
        return unsupported;
      }
      if (key !== "address" && key !== "uint256" && !gasKeys.includes(key)) {
        return malformed;
      }
    }
  } else {
    return unsupported;
  }
  for (const key of gasKeys) {
    const text = params.get(key);
    if (text !== undefined && eip681Number(text) === undefined) {
      return malformed;
    }
  }
  if (fn === undefined) {
    const valueText = params.get("value");
    let amount: TransferRequest["amount"];
    if (valueText !== undefined) {
      const value = eip681Number(valueText);
      if (value === undefined) {
        return malformed;
      }
      amount = { kind: "base", value };
    }
    return {
      kind: "transfer",
      transfer: {
        format: "eip681",
        family: "evm",
        ...(network === undefined ? {} : { network }),
        to,
        asset: { kind: "native" },
        ...(amount === undefined ? {} : { amount }),
      },
    };
  }
  // `/transfer` on a token contract: the target must be a hex address, never a name.
  if (isName) {
    return malformed;
  }
  const beneficiaryText = params.get("address");
  if (beneficiaryText === undefined) {
    return malformed;
  }
  const beneficiary = target(beneficiaryText);
  if (beneficiary === undefined) {
    return malformed;
  }
  const amountText = params.get("uint256");
  let amount: TransferRequest["amount"];
  if (amountText !== undefined) {
    const value = eip681Number(amountText);
    if (value === undefined) {
      return malformed;
    }
    amount = { kind: "base", value };
  }
  return {
    kind: "transfer",
    transfer: {
      format: "eip681",
      family: "evm",
      ...(network === undefined ? {} : { network }),
      to: beneficiary,
      asset: { kind: "token", address: to },
      ...(amount === undefined ? {} : { amount }),
    },
  };
}

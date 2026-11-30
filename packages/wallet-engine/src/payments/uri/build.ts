/**
 * `buildPaymentUri` — pure builders for the four payment-request formats. Every output round-trips
 * through `parsePayment`; invalid input is a `PaymentError("invalid-input")`, never a partial URI.
 */
import { Address } from "@scure/btc-signer";
import { isAddress as isSolanaAddress } from "@solana/kit";

import { memoBytes } from "@qntx/wallet-chains";
import { bitcoinNetwork } from "@qntx/wallet-chains/bitcoin";
import { isTronAddress } from "@qntx/wallet-chains/tron";

import { PaymentError } from "../errors.ts";
import { baseToDecimal } from "./amount.ts";
import { evmAddress } from "./eip681.ts";
import type { PaymentUriSpec } from "./types.ts";

const invalid = (message: string): never => {
  throw new PaymentError("invalid-input", message);
};

const encode = encodeURIComponent;

const UINT256_MAX = 2n ** 256n - 1n;

/** `bitcoin:<address>` BIP-21 URI — fixed key order, absent keys omitted. */
function buildBip21(spec: Extract<PaymentUriSpec, { readonly format: "bip21" }>): string {
  try {
    Address(bitcoinNetwork(spec.network).params).decode(spec.address);
  } catch {
    return invalid(`address does not decode on ${spec.network}`);
  }
  if (
    spec.amountSats !== undefined &&
    (!Number.isSafeInteger(spec.amountSats) || spec.amountSats < 0)
  ) {
    return invalid("amountSats must be a non-negative integer");
  }
  const params: string[] = [];
  if (spec.amountSats !== undefined) {
    params.push(`amount=${baseToDecimal(BigInt(spec.amountSats), 8)}`);
  }
  if (spec.label !== undefined) {
    params.push(`label=${encode(spec.label)}`);
  }
  if (spec.message !== undefined) {
    params.push(`message=${encode(spec.message)}`);
  }
  if (spec.lightning !== undefined) {
    params.push(`lightning=${encode(spec.lightning)}`);
  }
  if (spec.spark !== undefined) {
    params.push(`spark=${encode(spec.spark)}`);
  }
  return `bitcoin:${spec.address}${params.length > 0 ? `?${params.join("&")}` : ""}`;
}

/** EIP-681 — always with `@chain_id`, plain integer amounts. */
function buildEip681(spec: Extract<PaymentUriSpec, { readonly format: "eip681" }>): string {
  const chain = /^eip155:([1-9][0-9]*)$/.exec(spec.network)?.[1];
  if (chain === undefined) {
    return invalid(`network is not an eip155 CAIP-2: ${spec.network}`);
  }
  if (spec.amount !== undefined && (spec.amount < 0n || spec.amount > UINT256_MAX)) {
    return invalid("amount must be a uint256");
  }
  if (spec.token === undefined) {
    const to = evmAddress(spec.to);
    if (to === undefined) {
      return invalid("to is not a valid hex address");
    }
    return `ethereum:${to}@${chain}${spec.amount === undefined ? "" : `?value=${spec.amount.toString()}`}`;
  }
  const token = evmAddress(spec.token);
  if (token === undefined) {
    return invalid("token is not a valid hex address");
  }
  const to = evmAddress(spec.to);
  if (to === undefined) {
    return invalid("to is not a valid hex address");
  }
  const amount = spec.amount === undefined ? "" : `&uint256=${spec.amount.toString()}`;
  return `ethereum:${token}@${chain}/transfer?address=${to}${amount}`;
}

/** Solana Pay transfer request. */
function buildSolanaPay(spec: Extract<PaymentUriSpec, { readonly format: "solana-pay" }>): string {
  if (!isSolanaAddress(spec.to)) {
    return invalid("to is not a valid Solana address");
  }
  if (spec.amount !== undefined && spec.amount < 0n) {
    return invalid("amount must not be negative");
  }
  const decimals = spec.token?.decimals ?? 9;
  if (spec.token !== undefined) {
    if (!isSolanaAddress(spec.token.mint)) {
      return invalid("mint is not a valid Solana address");
    }
    if (
      !Number.isInteger(spec.token.decimals) ||
      spec.token.decimals < 0 ||
      spec.token.decimals > 255
    ) {
      return invalid("decimals must be an integer in 0..255");
    }
  }
  const references = spec.references ?? [];
  if (references.length > 8) {
    return invalid("at most 8 references");
  }
  for (const reference of references) {
    if (!isSolanaAddress(reference)) {
      return invalid(`reference is not a valid Solana address: ${reference}`);
    }
  }
  if (new Set(references).size !== references.length) {
    return invalid("references must be distinct");
  }
  if (spec.memo !== undefined) {
    try {
      memoBytes(spec.memo);
    } catch (error) {
      throw new PaymentError("invalid-input", "memo breaks the memo rules", error);
    }
  }
  const params: string[] = [];
  if (spec.amount !== undefined) {
    params.push(`amount=${baseToDecimal(spec.amount, decimals)}`);
  }
  if (spec.token !== undefined) {
    params.push(`spl-token=${encode(spec.token.mint)}`);
  }
  for (const reference of references) {
    params.push(`reference=${encode(reference)}`);
  }
  if (spec.label !== undefined) {
    params.push(`label=${encode(spec.label)}`);
  }
  if (spec.message !== undefined) {
    params.push(`message=${encode(spec.message)}`);
  }
  if (spec.memo !== undefined) {
    params.push(`memo=${encode(spec.memo)}`);
  }
  return `solana:${spec.to}${params.length > 0 ? `?${params.join("&")}` : ""}`;
}

/** `tron:` — TRX only; the format cannot name a token. */
function buildTron(spec: Extract<PaymentUriSpec, { readonly format: "tron" }>): string {
  if (!isTronAddress(spec.to)) {
    return invalid("to is not a valid TRON address");
  }
  if (spec.amountSun !== undefined && spec.amountSun < 0n) {
    return invalid("amountSun must be non-negative");
  }
  const params: string[] = [];
  if (spec.amountSun !== undefined) {
    params.push(`amount=${baseToDecimal(spec.amountSun, 6)}`);
  }
  if (spec.label !== undefined) {
    params.push(`label=${encode(spec.label)}`);
  }
  if (spec.message !== undefined) {
    params.push(`message=${encode(spec.message)}`);
  }
  return `tron:${spec.to}${params.length > 0 ? `?${params.join("&")}` : ""}`;
}

/** Build a payment-request URI. Throws `PaymentError("invalid-input")` on invalid input. */
export function buildPaymentUri(spec: PaymentUriSpec): string {
  if (spec.format === "bip21") {
    return buildBip21(spec);
  }
  if (spec.format === "eip681") {
    return buildEip681(spec);
  }
  if (spec.format === "solana-pay") {
    return buildSolanaPay(spec);
  }
  return buildTron(spec);
}

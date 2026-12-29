// oxlint-disable eslint/no-unused-expressions -- compile-time migration examples reference API shapes without executing them
import type { AccountRef, PaymentParse, TransferRequest, WalletEngine } from "@qntx/wallet-engine";

/**
 * `payments.parse`/`payments.resolve` take only the input — the engine supplies the Spark and
 * bitcoin networks itself. Payment-request URIs decode into transfers: `ethereum:` (EIP-681),
 * `solana:` (Solana Pay) and `tron:` are `{ kind: "transfer", transfer }` — and so is a BIP-21 URI
 * or bare bitcoin address on an engine without Spark. With Spark a BIP-21 URI stays a `request`,
 * and its on-chain leg is the same transfer on `PaymentRequest.onchain`.
 */
export const describeParse = (parsed: PaymentParse): string => {
  if (parsed.kind === "transfer") {
    const transfer: TransferRequest = parsed.transfer;
    // eip681 | bip21 | solana-pay | tron — feed engine.payments.transfer.
    return transfer.format;
  }
  if (parsed.kind === "request") {
    // The on-chain leg a host may fall back to when the lightning/Spark rails fail.
    return parsed.request.onchain === undefined ? "no on-chain leg" : "has on-chain leg";
  }
  if (parsed.kind === "unsupported") {
    // Now also: "solana-transaction-request" | "ethereum-call" — plus Part A's lightning/spark/lnurl.
    return parsed.format;
  }
  return parsed.kind;
};

/** Pre-fill a send from a parsed transfer: the host adds the fee and calls `requests.prepare`. */
export const prefill = async (
  engine: WalletEngine,
  transfer: TransferRequest,
  account: AccountRef,
  network: string,
): Promise<void> => {
  const { send, asset, findings, label, message } = await engine.payments.transfer(transfer, {
    account,
    network,
  });
  [send, asset.decimals, asset.listed, findings, label, message];
};

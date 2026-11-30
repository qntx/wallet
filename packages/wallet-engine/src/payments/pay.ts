import { bytesToHex } from "@noble/hashes/utils.js";

import { decodeBolt11, encodeSparkAddress, parseSparkInvoice } from "@qntx/spark";
import type { LightningInvoice } from "@qntx/spark";
import { requestInvoice, submitWithdraw } from "@qntx/spark/lnurl";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import { sparkTransferId } from "../spark/controller.ts";
import type { SparkController } from "../spark/controller.ts";
import { SparkControllerError } from "../spark/errors.ts";
import { INVOICE_EXPIRY_GRACE_MS, feeCheck, pendingOnUnknown } from "./action.ts";
import type { PreparedSparkAction } from "./action.ts";
import { PaymentError } from "./errors.ts";
import type { PaymentOption } from "./parse.ts";

export type PayParams = {
  readonly account: SparkAccountRef;
  readonly option: PaymentOption;
  /** Caller-supplied amount — required by open invoices, the `spark` option, and LNURL flows. */
  readonly amountSats?: number | "max";
  readonly comment?: string;
  readonly maxFeeSats?: number;
  readonly speed?: "FAST" | "MEDIUM" | "SLOW";
  /** `amountSats` came from the service's minimum (WebLN `lnurl`), not an explicit amount. */
  readonly amountFromServiceMinimum?: boolean;
  /** Token payment — valid only with the plain `spark` option, and never with `amountSats`. */
  readonly token?: {
    /** Bech32m token identifier (`btkn`/`btknrt`). */
    readonly identifier: string;
    /** Base units. */
    readonly amount: bigint | "max";
  };
};

export type PayContext = {
  readonly fetch: typeof globalThis.fetch;
  readonly now: () => number;
  /** The request this payment is prepared for — keys its idempotent transfer id. */
  readonly requestId: string;
  /** Quotes cooperative exits at prepare, so the approval display carries a bound fee. */
  readonly spark: Pick<
    SparkController,
    "quoteExit" | "availableSats" | "tokenAmount" | "holdsOpenSats" | "holdsOpenToken"
  >;
};

const lightningDetails = (
  invoice: string,
): { readonly payee: string; readonly expiresAt: number } => {
  const decoded = decodeBolt11(invoice);
  return {
    payee: bytesToHex(decoded.payee),
    expiresAt: (decoded.timestamp + decoded.expirySeconds) * 1000,
  };
};

/**
 * Validates one parsed payment option and fixes everything the approval needs — including the
 * LNURL-pay invoice, fetched here exactly once. Every input validation happens before the approval
 * round, so a `PaymentError` here never consumed a verification. `lnurl-withdraw` receives funds
 * and has its own entry, {@link withdrawLnurl}.
 */
export async function preparePay(
  context: PayContext,
  params: PayParams,
): Promise<PreparedSparkAction> {
  const ref = params.account;
  const { network } = ref;
  if (params.option.kind === "lnurl-withdraw") {
    throw new PaymentError(
      "invalid-input",
      "lnurl-withdraw receives funds: use payments.withdrawLnurl",
    );
  }
  if (params.token !== undefined) {
    if (params.amountSats !== undefined) {
      throw new PaymentError("invalid-input", "token payment: amountSats must be absent");
    }
    if (params.option.kind !== "spark") {
      throw new PaymentError("invalid-input", "token payment: use the spark payment option");
    }
  }
  if (
    (params.amountSats === "max" || params.token?.amount === "max") &&
    params.option.kind !== "spark" &&
    params.option.kind !== "bitcoin"
  ) {
    throw new PaymentError(
      "invalid-input",
      `"max" is a spark or bitcoin payment — a ${params.option.kind} amount is fixed by the invoice`,
    );
  }
  /* The fixed-amount options refused "max" above — this narrowing is the proof for the compiler. */
  const fixedAmountSats: number | undefined =
    typeof params.amountSats === "number" ? params.amountSats : undefined;
  // Fixed at prepare: every execute pays under the request's idempotent transfer id, so a retry
  // after a lost response resumes the same payment.
  const transferId = sparkTransferId(context.requestId, context.now());
  switch (params.option.kind) {
    case "spark": {
      const { address } = params.option;
      if (params.token !== undefined) {
        const { token } = params;
        let resolved = token.amount;
        let maxChanged;
        if (resolved === "max") {
          if (context.spark.holdsOpenToken(ref, token.identifier)) {
            throw new PaymentError(
              "rejected",
              "an earlier payment of this token is still open — send the maximum after it resolves",
            );
          }
          resolved = await context.spark.tokenAmount(ref, token.identifier);
          if (resolved === 0n) {
            throw new PaymentError("invalid-input", "the token balance is zero — nothing to send");
          }
          const built = resolved;
          maxChanged = async (): Promise<boolean> => {
            if (context.spark.holdsOpenToken(ref, token.identifier)) {
              return true;
            }
            return (await context.spark.tokenAmount(ref, token.identifier)) !== built;
          };
        }
        const amount = resolved;
        return {
          display: {
            family: "spark",
            network,
            kind: "token",
            tokenIdentifier: token.identifier,
            amount: amount.toString(),
            receiver: address,
          },
          checks: [],
          staleReason: () => undefined,
          ...(maxChanged === undefined ? {} : { maxChanged }),
          execute: async (spark, verify, commit) =>
            pendingOnUnknown(async () => ({
              kind: "token",
              transactionHash: await spark.sendToken(ref, {
                receiver: address,
                tokenIdentifier: token.identifier,
                amount,
                transferId,
                verify,
                commit,
              }),
            })),
        };
      }
      if (params.amountSats === undefined) {
        throw new PaymentError("invalid-input", "spark payment: amountSats is required");
      }
      let { amountSats } = params;
      let satsMaxChanged;
      if (amountSats === "max") {
        if (context.spark.holdsOpenSats(ref)) {
          throw new PaymentError(
            "rejected",
            "an earlier payment is still open — send the maximum after it resolves",
          );
        }
        amountSats = await context.spark.availableSats(ref);
        if (amountSats === 0) {
          throw new PaymentError("invalid-input", "the balance is zero — nothing to send");
        }
        const built = amountSats;
        satsMaxChanged = async (): Promise<boolean> => {
          if (context.spark.holdsOpenSats(ref)) {
            return true;
          }
          return (await context.spark.availableSats(ref)) !== built;
        };
      }
      return {
        display: { family: "spark", network, kind: "transfer", amountSats, receiver: address },
        checks: [],
        staleReason: () => undefined,
        ...(satsMaxChanged === undefined ? {} : { maxChanged: satsMaxChanged }),
        execute: async (spark, verify, commit) =>
          pendingOnUnknown(async () => ({
            kind: "spark",
            transfer: await spark.send(ref, {
              receiver: address,
              amountSats,
              transferId,
              verify,
              commit,
            }),
          })),
      };
    }
    case "spark-invoice": {
      const { option } = params;
      if (option.expiresAt !== undefined && option.expiresAt <= context.now()) {
        throw new PaymentError("rejected", "spark invoice expired");
      }
      if (
        option.amountSats !== undefined &&
        fixedAmountSats !== undefined &&
        fixedAmountSats !== option.amountSats
      ) {
        throw new PaymentError(
          "invalid-input",
          "spark invoice: amountSats conflicts with the invoice amount",
        );
      }
      const amountSats = option.amountSats ?? fixedAmountSats;
      if (amountSats === undefined) {
        throw new PaymentError(
          "invalid-input",
          "spark invoice: amountless invoice requires amountSats",
        );
      }
      // A fixed-amount invoice derives the amount itself — only an open one takes the caller's.
      const openAmount = option.amountSats === undefined ? fixedAmountSats : undefined;
      const parsed = parseSparkInvoice(option.invoice, { network, now: context.now() });
      const { expiresAt } = option;
      return {
        display: {
          family: "spark",
          network,
          kind: "transfer",
          amountSats,
          receiver: encodeSparkAddress({
            network,
            identityPublicKey: parsed.receiverIdentityPublicKey,
          }),
          ...(option.memo === undefined ? {} : { description: option.memo }),
        },
        checks: [],
        staleReason: (now) =>
          expiresAt !== undefined && expiresAt <= now ? "spark invoice expired" : undefined,
        execute: async (spark, verify, commit) =>
          pendingOnUnknown(async () => ({
            kind: "spark",
            transfer: await spark.paySparkInvoice(ref, {
              invoice: option.invoice,
              ...(openAmount === undefined ? {} : { amountSats: openAmount }),
              transferId,
              verify,
              commit,
            }),
          })),
      };
    }
    case "lightning": {
      const { option } = params;
      if (option.amountSats === undefined && params.amountSats === undefined) {
        throw new PaymentError("invalid-input", "amountless invoice: amountSats is required");
      }
      if (params.maxFeeSats === undefined) {
        throw new PaymentError("invalid-input", "lightning payment: maxFeeSats is required");
      }
      if (option.expiresAt <= context.now() + INVOICE_EXPIRY_GRACE_MS) {
        throw new PaymentError("rejected", "lightning invoice expired");
      }
      if (
        option.amountSats !== undefined &&
        fixedAmountSats !== undefined &&
        fixedAmountSats !== option.amountSats
      ) {
        throw new PaymentError("invalid-input", "amountSats conflicts with the invoice amount");
      }
      const { maxFeeSats } = params;
      // amountSats is only for amountless invoices — a fixed-amount invoice must not carry it.
      const openAmount = option.amountSats === undefined ? fixedAmountSats : undefined;
      const amountSats = option.amountSats ?? fixedAmountSats ?? 0;
      const { payee } = lightningDetails(option.invoice);
      const { expiresAt } = option;
      return {
        display: {
          family: "spark",
          network,
          kind: "lightning",
          amountSats,
          maxFeeSats,
          ...(params.amountFromServiceMinimum === true ? { amountFromServiceMinimum: true } : {}),
          receiver: payee,
          ...(option.description === undefined ? {} : { description: option.description }),
        },
        checks: feeCheck(amountSats, maxFeeSats),
        staleReason: (now) =>
          expiresAt <= now + INVOICE_EXPIRY_GRACE_MS ? "lightning invoice expired" : undefined,
        execute: async (spark, verify, commit) =>
          pendingOnUnknown(async () => ({
            kind: "lightning",
            payment: await spark.payInvoice(ref, {
              invoice: option.invoice,
              maxFeeSats,
              ...(openAmount === undefined ? {} : { amountSats: openAmount }),
              transferId,
              verify,
              commit,
            }),
          })),
      };
    }
    case "lnurl-pay": {
      const { request } = params.option;
      if (params.amountSats === undefined) {
        throw new PaymentError("invalid-input", "lnurl-pay: amountSats is required");
      }
      if (params.maxFeeSats === undefined) {
        throw new PaymentError("invalid-input", "lnurl-pay: maxFeeSats is required");
      }
      const { maxFeeSats } = params;
      const amountSats = fixedAmountSats ?? 0;
      const amountMsat = amountSats * 1000;
      if (amountMsat < request.minSendableMsat || amountMsat > request.maxSendableMsat) {
        throw new PaymentError("rejected", "lnurl-pay: amount outside the service's range");
      }
      if (request.commentAllowed === 0 && params.comment !== undefined) {
        throw new PaymentError("rejected", "lnurl-pay: comments not accepted by this service");
      }
      if (params.comment !== undefined && params.comment.length > request.commentAllowed) {
        throw new PaymentError("rejected", "lnurl-pay: comment exceeds the service's limit");
      }
      let requested;
      try {
        requested = await requestInvoice(request, {
          fetch: context.fetch,
          network,
          amountMsat,
          ...(params.comment === undefined ? {} : { comment: params.comment }),
        });
      } catch (error) {
        if (error instanceof PaymentError || error instanceof SparkControllerError) {
          throw error;
        }
        throw new PaymentError("network", "lnurl-pay: invoice request failed", error);
      }
      const { invoice } = requested;
      const { payee, expiresAt } = lightningDetails(invoice);
      return {
        display: {
          family: "spark",
          network,
          kind: "lightning",
          amountSats,
          maxFeeSats,
          ...(params.amountFromServiceMinimum === true ? { amountFromServiceMinimum: true } : {}),
          receiver: payee,
          description: request.description,
        },
        checks: feeCheck(amountSats, maxFeeSats),
        staleReason: (now) =>
          expiresAt <= now + INVOICE_EXPIRY_GRACE_MS ? "lightning invoice expired" : undefined,
        execute: async (spark, verify, commit) =>
          pendingOnUnknown(async () => ({
            kind: "lightning",
            payment: await spark.payInvoice(ref, {
              invoice,
              maxFeeSats,
              transferId,
              verify,
              commit,
            }),
          })),
      };
    }
    default: {
      if (params.amountSats === undefined) {
        throw new PaymentError("invalid-input", "bitcoin payment: amountSats is required");
      }
      if (params.maxFeeSats === undefined) {
        throw new PaymentError("invalid-input", "bitcoin payment: maxFeeSats is required");
      }
      const { address } = params.option;
      const { maxFeeSats } = params;
      const speed = params.speed ?? "MEDIUM";
      /* A max exit spends the whole balance: the payout is the balance minus the SSP's converged
         quote for an exit of the full balance. */
      let gross = params.amountSats;
      if (gross === "max") {
        if (context.spark.holdsOpenSats(ref)) {
          throw new PaymentError(
            "rejected",
            "an earlier payment is still open — send the maximum after it resolves",
          );
        }
        gross = await context.spark.availableSats(ref);
      }
      // Quote at prepare: `amountSats` arrives at the address, the exit debits it plus the
      // converged SSP fee — which the caller's cap bounds before any approval.
      let feeSats: number;
      try {
        ({ feeSats } = await context.spark.quoteExit(ref, { address, amountSats: gross, speed }));
      } catch (error) {
        if (error instanceof PaymentError || error instanceof SparkControllerError) {
          throw error;
        }
        throw new PaymentError("network", "bitcoin payment: exit quote failed", error);
      }
      if (feeSats > maxFeeSats) {
        throw new PaymentError("rejected", "quoted exit fee exceeds maxFeeSats");
      }
      const amountSats = params.amountSats === "max" ? gross - feeSats : gross;
      if (params.amountSats === "max" && amountSats <= 0) {
        throw new PaymentError(
          "invalid-input",
          "the balance does not cover the exit fee — nothing is left to send",
        );
      }
      const exitMaxChanged =
        params.amountSats === "max"
          ? async (): Promise<boolean> => {
              if (context.spark.holdsOpenSats(ref)) {
                return true;
              }
              const balance = await context.spark.availableSats(ref);
              if (balance !== gross) {
                return true;
              }
              try {
                const again = await context.spark.quoteExit(ref, {
                  address,
                  amountSats: balance,
                  speed,
                });
                return balance - again.feeSats !== amountSats || balance - again.feeSats <= 0;
              } catch {
                return true;
              }
            }
          : undefined;
      return {
        display: {
          family: "spark",
          network,
          kind: "exit",
          amountSats,
          feeSats,
          maxFeeSats,
          receiver: address,
        },
        checks: feeCheck(amountSats, maxFeeSats),
        staleReason: () => undefined,
        ...(exitMaxChanged === undefined ? {} : { maxChanged: exitMaxChanged }),
        execute: async (spark, verify, commit) =>
          pendingOnUnknown(async () => ({
            kind: "withdraw",
            exit: await spark.withdraw(ref, {
              address,
              speed,
              verify,
              amountSats,
              maxFeeSats,
              transferId,
              commit,
            }),
          })),
      };
    }
  }
}

export type WithdrawLnurlParams = {
  readonly account: SparkAccountRef;
  readonly option: Extract<PaymentOption, { kind: "lnurl-withdraw" }>;
  readonly amountSats: number;
};

/**
 * LNURL-withdraw: asks the service to pay an invoice this wallet creates. It receives funds, so it
 * needs no verification factor and does not go through the request pipeline.
 */
export async function withdrawLnurl(
  context: { readonly spark: SparkController; readonly fetch: typeof globalThis.fetch },
  params: WithdrawLnurlParams,
): Promise<{ readonly kind: "lnurl-withdraw"; readonly invoice: LightningInvoice }> {
  const { request } = params.option;
  const amountMsat = params.amountSats * 1000;
  if (amountMsat < request.minWithdrawableMsat || amountMsat > request.maxWithdrawableMsat) {
    throw new PaymentError("rejected", "lnurl-withdraw: amount outside the service's range");
  }
  const invoice = await context.spark.createInvoice(params.account, {
    amountSats: params.amountSats,
    memo: request.defaultDescription,
  });
  try {
    await submitWithdraw(request, { fetch: context.fetch, invoice: invoice.invoice });
  } catch (error) {
    if (error instanceof PaymentError || error instanceof SparkControllerError) {
      throw error;
    }
    throw new PaymentError("network", "lnurl-withdraw: submission failed", error);
  }
  return { kind: "lnurl-withdraw", invoice };
}

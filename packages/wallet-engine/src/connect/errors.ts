import { ChainError } from "@qntx/wallet-chains";

import {
  InvalidTokenError,
  OriginBusyError,
  RequestEndedError,
  SignInOriginError,
} from "../requests/types.ts";

/** EIP-1193 / EIP-1474 / EIP-3326 error: `code` is what the page's promise rejects with. */
export class ProviderError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
  }
}

/** Only an invalidation before commitment can be offered again after unlock. */
export class InterruptedRequestError extends ProviderError {
  constructor(message: string) {
    super(4001, message);
    this.name = "InterruptedRequestError";
  }
}

export const userRejectedRequest = (message = "user rejected the request"): ProviderError =>
  new ProviderError(4001, message);

export const unauthorized = (message = "not authorized"): ProviderError =>
  new ProviderError(4100, message);

/** Refuse these at both the bridge boundary and the standalone EIP-1193 handler. */
export const REFUSED_EVM_METHODS: ReadonlySet<string> = new Set([
  "eth_sign",
  "eth_signTypedData",
  "eth_signTypedData_v1",
  "eth_signTypedData_v3",
  "eth_signTransaction",
  "eth_sendRawTransaction",
]);

export const unsupportedMethod = (method: string): ProviderError =>
  new ProviderError(4200, `${method} is not supported`);

export const unrecognizedChain = (message = "unrecognized chain"): ProviderError =>
  new ProviderError(4902, message);

export const invalidParams = (message: string): ProviderError => new ProviderError(-32602, message);

export const requestPending = (message: string): ProviderError =>
  new ProviderError(-32002, message);

/** EIP-1474 "limit exceeded": the request is valid but asks for more than the wallet serves. */
export const limitExceeded = (message: string): ProviderError => new ProviderError(-32005, message);

export const internalError = (message: string): ProviderError => new ProviderError(-32603, message);

export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  if (error instanceof InvalidTokenError || error instanceof SignInOriginError) {
    return invalidParams(error.message);
  }
  if (error instanceof OriginBusyError) {
    return userRejectedRequest(error.message);
  }
  if (error instanceof RequestEndedError) {
    if (error.stage === "invalidated" && !error.signed) {
      return new InterruptedRequestError(error.message);
    }
    return error.stage === "failed"
      ? internalError(error.message)
      : userRejectedRequest(error.message);
  }
  if (error instanceof ChainError) {
    return invalidParams(error.message);
  }
  return internalError(error instanceof Error ? error.message : String(error));
}

/** JSON-RPC implementation-defined server error (outside EIP-1474's assigned codes). */
export const PAYMENT_PENDING_CODE = -32010;

/**
 * The payment may have been made — it may still settle, or settled without a usable answer — never
 * an error the page can safely retry: an lnurl dApp that retries on failure would fetch a new
 * invoice and pay twice.
 */
export const paymentPending = (message: string): ProviderError =>
  new ProviderError(PAYMENT_PENDING_CODE, message);

/**
 * A batch send that stopped at `stopped.index` (never the first: a first failure fails the request
 * instead). `reason` is `"refused"` only when the node itself rejected those bytes — the stopped
 * input and everything after it never went out — while anything else means a local failure kept it
 * from being sent at all. The message lists the ids already submitted so the page does not resubmit
 * them.
 */
export const batchStopped = (
  stopped: {
    readonly index: number;
    readonly reason: "refused" | "not-sent";
    readonly error: string;
  },
  submitted: ReadonlyArray<string>,
): ProviderError => {
  const head =
    stopped.reason === "refused"
      ? `the network refused transaction ${String(stopped.index)}`
      : `transaction ${String(stopped.index)} was not sent`;
  return internalError(
    `${head}: ${stopped.error} — it and every later transaction were not sent; already ` +
      `submitted, do not resubmit: ${submitted.join(", ")}`,
  );
};

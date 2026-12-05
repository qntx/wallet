import type { UnsupportedReason } from "@qntx/wallet";
import { ChainError, memoBytes } from "@qntx/wallet-chains";

export type EngineErrorCode = "closed" | "invalid-input" | "unsupported";

/**
 * Typed engine errors: store codes are `closed`, `invalid-input` and `unsupported` (a persisted
 * format this build cannot read — `reason` is set exactly then: `older` for a pre-1.0 database this
 * build refuses to wipe, `newer` for one a newer build wrote).
 */
export class EngineStoreError extends Error {
  readonly code: EngineErrorCode;
  readonly reason: UnsupportedReason | undefined;

  constructor(code: EngineErrorCode, message: string, reason?: UnsupportedReason) {
    super(message);
    this.name = "EngineStoreError";
    this.code = code;
    this.reason = reason;
  }
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export type PrepareRefusal =
  | "insufficient-funds"
  | "insufficient-token-balance"
  | "sender-not-activated"
  | "self-send"
  | "memo-invalid"
  | "input-unknown"
  | "input-frozen"
  | "input-held"
  | "no-fee-quote"
  | "replacement-unfundable"
  | "not-nft"
  | "not-owned"
  | "programmable"
  | "frozen"
  | "not-found";

/** A prepare refusal: `code` stays `invalid-request`, `reason` names which guard fired. */
export class PrepareRefusedError extends ChainError {
  readonly reason: PrepareRefusal;

  constructor(reason: PrepareRefusal, message: string) {
    super("invalid-request", message);
    this.name = "PrepareRefusedError";
    this.reason = reason;
  }
}

/** A send memo's bytes; one the memo rules reject is refused as `memo-invalid`. */
export const sendMemoBytes = (memo: string): Uint8Array => {
  try {
    return memoBytes(memo);
  } catch (error) {
    if (error instanceof ChainError && error.code === "invalid-request") {
      throw new PrepareRefusedError("memo-invalid", error.message);
    }
    throw error;
  }
};

/** Prepare-time refusal: this session has no gateway-advertised private channel for `network`. */
export class PrivateBroadcastUnavailableError extends Error {
  readonly network: string;

  constructor(network: string) {
    super(`private broadcast is unavailable on ${network}: the gateway does not advertise it`);
    this.name = "PrivateBroadcastUnavailableError";
    this.network = network;
  }
}

/** Submit-time outcome: the gateway proved no private relay received the signed bytes. */
export class PrivateBroadcastUndeliveredError extends Error {
  constructor(cause: unknown) {
    super(
      "no private relay received this transaction — nothing reached the public mempool; send it again",
      { cause },
    );
    this.name = "PrivateBroadcastUndeliveredError";
  }
}

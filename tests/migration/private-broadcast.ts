import {
  PrivateBroadcastUnavailableError,
  PrivateBroadcastUndeliveredError,
} from "@qntx/wallet-engine";
import type {
  BroadcastChannel,
  EngineOptions,
  PendingRequest,
  SendParams,
  TrackedTransaction,
} from "@qntx/wallet-engine";

/** Make every Ethereum mainnet transaction that does not name a channel private by default. */
export const privateByDefault: EngineOptions["defaultBroadcast"] = () => "private";

/** A host choice on one send: omit the field for the engine default, never a compatibility value. */
export const broadcastChoice = (
  channel: BroadcastChannel | undefined,
): Pick<SendParams, "broadcast"> => (channel === undefined ? {} : { broadcast: channel });

/** The channel the engine resolved; show it before the user approves a mainnet transaction. */
export const resolvedChannel = (request: PendingRequest): BroadcastChannel | undefined =>
  request.broadcast;

/** Preparation and approval failures the host must distinguish from an ordinary broadcast error. */
export const privateBroadcastError = (error: unknown): "unavailable" | "undelivered" | "other" => {
  if (error instanceof PrivateBroadcastUnavailableError) {
    return "unavailable";
  }
  if (error instanceof PrivateBroadcastUndeliveredError) {
    return "undelivered";
  }
  return "other";
};

/**
 * `undelivered` and `expired` both free the nonce for the next send; neither forgets the signed
 * bytes. Keep showing the row until its receipt or a consumed nonce settles it.
 */
export const relayStatus = (
  tx: TrackedTransaction,
): "offered" | "undelivered" | "expired" | undefined => tx.private?.status;

import * as z from "zod/mini";

import type { HyperliquidGroup } from "./agents.ts";
import { HyperliquidError } from "./errors.ts";
import { integer, positive } from "./ledger.ts";
import type { OrderLeg } from "./ledger.ts";
import { difference } from "./numbers.ts";

/** Why Hyperliquid refused an order — the docs error table plus the wire status names. */
export type HyperliquidRejectReason =
  | "tick"
  | "min-notional"
  | "margin"
  | "reduce-only"
  | "post-only-would-match"
  | "ioc-no-match"
  | "bad-trigger"
  | "no-liquidity"
  | "open-interest-cap"
  | "insufficient-spot-balance"
  | "oracle"
  | "max-position"
  | "other";

/** What happened to one order of an order action, on the wire or after reconciliation. */
export type HyperliquidOrderOutcome =
  | {
      readonly kind: "resting";
      /** Absent for `waitingForFill`/`waitingForTrigger` statuses, which carry no oid. */
      readonly oid?: number | undefined;
      readonly cloid?: string | undefined;
      /** Size already filled while still resting — only from `orderStatus` reconciliation. */
      readonly filledSz?: string | undefined;
    }
  | {
      readonly kind: "filled";
      readonly oid?: number | undefined;
      readonly cloid?: string | undefined;
      readonly totalSz: string;
      /** `orderStatus` carries no fill price — absent on reconciled fills, never fabricated. */
      readonly avgPx?: string | undefined;
    }
  | {
      readonly kind: "rejected";
      readonly cloid?: string | undefined;
      readonly reason: HyperliquidRejectReason;
      readonly message: string;
    }
  | { readonly kind: "unknown"; readonly cloid?: string | undefined };

/**
 * An `unknown` order outcome proven later by the venue. Live frames only trigger a read. `unknown`
 * can never be proven "not placed": Hyperliquid documents no consistency between an info read and
 * L1 state, so only a definite later answer counts.
 */
export type HyperliquidOutcomeCorrection = {
  readonly group: HyperliquidGroup;
  readonly cloid: string;
  readonly outcome: HyperliquidOrderOutcome;
};

/** What happened to one entry of a cancel action. */
export type HyperliquidCancelOutcome =
  | { readonly kind: "cancelled" }
  | { readonly kind: "rejected"; readonly message: string }
  | { readonly kind: "unknown" };

/** What happened to an action without per-element statuses; `twapId` when a TWAP started. */
export type HyperliquidActionOutcome =
  | { readonly kind: "ok"; readonly twapId?: number }
  | { readonly kind: "unknown" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const stringOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Order statuses the docs list as `*Rejected` — mapped to reasons by name. */
export const statusReason = (status: string): HyperliquidRejectReason => {
  if (status.includes("OpenInterest")) {
    return "open-interest-cap";
  }
  switch (status) {
    case "tickRejected":
      return "tick";
    case "minTradeNtlRejected":
      return "min-notional";
    case "perpMarginRejected":
      return "margin";
    case "reduceOnlyRejected":
      return "reduce-only";
    case "badAloPxRejected":
      return "post-only-would-match";
    case "iocCancelRejected":
      return "ioc-no-match";
    case "badTriggerPxRejected":
      return "bad-trigger";
    case "marketOrderNoLiquidityRejected":
      return "no-liquidity";
    case "insufficientSpotBalanceRejected":
      return "insufficient-spot-balance";
    case "oracleRejected":
      return "oracle";
    case "perpMaxPositionRejected":
      return "max-position";
    default:
      return "other";
  }
};

/** The same classes for the `error` strings in order-statuses (docs error-responses table). */
const messageReason = (message: string): HyperliquidRejectReason => {
  if (message.includes("divisible by tick size")) {
    return "tick";
  }
  if (message.includes("minimum value")) {
    return "min-notional";
  }
  if (message.includes("Insufficient margin")) {
    return "margin";
  }
  if (message.includes("Reduce only order")) {
    return "reduce-only";
  }
  if (message.includes("Post only order")) {
    return "post-only-would-match";
  }
  if (message.includes("could not immediately match")) {
    return "ioc-no-match";
  }
  if (message.includes("Invalid TP/SL price")) {
    return "bad-trigger";
  }
  if (message.includes("No liquidity available for market order")) {
    return "no-liquidity";
  }
  if (message.includes("open interest")) {
    return "open-interest-cap";
  }
  if (message.includes("insufficient spot balance")) {
    return "insufficient-spot-balance";
  }
  if (message.includes("too far from oracle")) {
    return "oracle";
  }
  if (message.includes("margin tier limit")) {
    return "max-position";
  }
  return "other";
};

/**
 * `status: "err"` strings that mean the agent is unusable — never retried with another key. "User
 * or API Wallet 0x<X> does not exist" only condemns the agent when X is its own address: a
 * different X means the signature recovered to someone else — an encoding/signing mismatch, not a
 * revoked agent.
 */
const MISSING_DEPOSIT = "Must deposit before performing actions";
const WALLET_MISSING = /User or API Wallet (0x[0-9a-fA-F]{40}) does not exist/;

const errorReply = z.object({
  status: z.literal("err"),
  response: z.string().check(z.minLength(1)),
});
export const rejection = (body: unknown): string | undefined =>
  errorReply.safeParse(body).data?.response;

export const agentRejection = (message: string, agent: string): boolean => {
  if (message.includes(MISSING_DEPOSIT)) {
    return true;
  }
  const match = WALLET_MISSING.exec(message);
  return match?.[1]?.toLowerCase() === agent.toLowerCase();
};

/** Single modify acknowledges the operation, not the replacement oid. */
export const acknowledged = (body: unknown): boolean =>
  isRecord(body) &&
  body["status"] === "ok" &&
  isRecord(body["response"]) &&
  body["response"]["type"] === "default";

const echo = { oid: integer, cloid: z.optional(z.string()) };
const orderReply = z.union([
  z.strictObject({ resting: z.strictObject(echo) }),
  z.strictObject({ filled: z.strictObject({ ...echo, totalSz: positive, avgPx: positive }) }),
  z.strictObject({ error: z.string() }),
]);

/**
 * An answered order status — strict on the documented shapes: anything else means the response was
 * misread, and a misread "rejected" is how duplicate orders happen. `undefined` → reconcile.
 */
export const orderStatusOutcome = (
  entry: unknown,
  leg: OrderLeg,
): HyperliquidOrderOutcome | undefined => {
  const { cloid } = leg;
  if (entry === "waitingForFill" || entry === "waitingForTrigger") {
    // Accepted without an oid yet — resting without one.
    return { kind: "resting", cloid };
  }
  const { data } = orderReply.safeParse(entry);
  if (!data) {
    return undefined;
  }
  if ("error" in data) {
    return { kind: "rejected", cloid, reason: messageReason(data.error), message: data.error };
  }
  const reply = "resting" in data ? data.resting : data.filled;
  const { oid } = reply;
  if (
    (reply.cloid !== undefined && reply.cloid.toLowerCase() !== cloid) ||
    ("originalOid" in leg && oid === leg.originalOid)
  ) {
    return undefined;
  }
  if ("resting" in data) {
    return { kind: "resting", oid, cloid };
  }
  const { totalSz, avgPx } = data.filled;
  return difference(leg.size, totalSz).startsWith("-")
    ? undefined
    : { kind: "filled", oid, cloid, totalSz, avgPx };
};

export const cancelStatusOutcome = (entry: unknown): HyperliquidCancelOutcome => {
  if (entry === "success") {
    return { kind: "cancelled" };
  }
  const message = isRecord(entry) ? stringOf(entry["error"]) : undefined;
  return message === undefined ? { kind: "unknown" } : { kind: "rejected", message };
};

/**
 * The docs warn that a pre-validation failure returns ONE error for the whole batch; a single
 * `{error}` status among n orders applies to every entry (error-responses doc).
 */
const broadcast = (statuses: ReadonlyArray<unknown>, count: number): ReadonlyArray<unknown> => {
  const [only] = statuses;
  if (statuses.length === 1 && count > 1 && isRecord(only) && typeof only["error"] === "string") {
    return Array.from({ length: count }, () => only);
  }
  return statuses;
};

export const statusesOf = (
  body: unknown,
  count: number,
  type: "order" | "cancel",
): ReadonlyArray<unknown> | undefined => {
  if (
    !isRecord(body) ||
    body["status"] !== "ok" ||
    !isRecord(body["response"]) ||
    body["response"]["type"] !== type
  ) {
    return undefined;
  }
  const { data } = body["response"];
  if (!isRecord(data) || !Array.isArray(data["statuses"])) {
    return undefined;
  }
  const entries = broadcast(data["statuses"], count);
  return entries.length === count ? entries : undefined;
};

/** `data.status` of single-status responses like twapOrder: `{running:{twapId}} | {error}`. */
export const singleStatus = (body: unknown): HyperliquidActionOutcome | undefined => {
  if (!isRecord(body) || body["status"] !== "ok") {
    return { kind: "unknown" };
  }
  const data =
    isRecord(body["response"]) && isRecord(body["response"]["data"])
      ? body["response"]["data"]
      : undefined;
  const status = isRecord(data?.["status"]) ? data?.["status"] : undefined;
  if (status === undefined) {
    return undefined;
  }
  const message = stringOf(status["error"]);
  if (message !== undefined) {
    throw new HyperliquidError("rejected", message);
  }
  if (isRecord(status["running"])) {
    const twapId = numberOf(status["running"]["twapId"]);
    return twapId === undefined ? { kind: "ok" } : { kind: "ok", twapId };
  }
  return undefined;
};

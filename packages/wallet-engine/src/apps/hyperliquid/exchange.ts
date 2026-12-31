import type { IRequestTransport } from "@nktkas/hyperliquid";

import type { Wallet } from "@qntx/wallet";
import type { HyperliquidL1Action } from "@qntx/wallet/protocol";
import { sessions } from "@qntx/wallet/sessions";

import { formatDecimal, parseDecimal } from "../spi.ts";
import type { SetTimer } from "../spi.ts";
import type { HyperliquidAccount } from "./account.ts";
import type { HyperliquidAgentRegistry, HyperliquidGroup } from "./agents.ts";
import { MAX_SKEW_MS } from "./clock.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import {
  assertClock,
  isRecord,
  readString as stringOf,
  readNumber as numberOf,
  readRecord,
  orderDetail,
  signatureOf,
  post,
  sessionError,
  pollUntil,
  watch,
} from "./wire.ts";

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
 * An `unknown` order outcome proven later — by the late reconciler or by a live user-view frame
 * that saw the cloid. `unknown` can never be proven "not placed": Hyperliquid documents no
 * consistency between an info read and L1 state, so only a definite later answer counts.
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

/** The official app's action horizon: 15 s (research §Endpoints). */
const EXPIRES_AFTER_MS = 15_000;

/**
 * Late reconciliation cadence for `unknown` cloids — orderStatus is weight 2, so a 10 s cadence
 * over {@link MAX_UNRESOLVED} entries stays far under the 1200 weight/min limit.
 */
const RECONCILE_LATE_POLL_MS = 10_000;

/**
 * Endpoint catch-up budget: past ten minutes a pending cloid is dropped from the set silently — its
 * outcome stays `unknown`, it is simply no longer re-asked.
 */
const RECONCILE_LATE_WINDOW_MS = 600_000;

/** Outstanding cloids cannot grow without bound — past the cap the oldest entry is evicted. */
const MAX_UNRESOLVED = 64;

/** After `expiresAfter` plus the skew bound the action can no longer commit; +2 s of slack. */
const reconcileDeadline = (expiresAfter: number): number => expiresAfter + MAX_SKEW_MS + 2000;

/** The same rejection arrives as either an orderStatus name or an exchange error string. */
const reasons: ReadonlyArray<readonly [HyperliquidRejectReason, string, string]> = [
  ["tick", "tickRejected", "divisible by tick size"],
  ["min-notional", "minTradeNtlRejected", "minimum value"],
  ["margin", "perpMarginRejected", "Insufficient margin"],
  ["reduce-only", "reduceOnlyRejected", "Reduce only order"],
  ["post-only-would-match", "badAloPxRejected", "Post only order"],
  ["ioc-no-match", "iocCancelRejected", "could not immediately match"],
  ["bad-trigger", "badTriggerPxRejected", "Invalid TP/SL price"],
  ["no-liquidity", "marketOrderNoLiquidityRejected", "No liquidity available for market order"],
  ["open-interest-cap", "OpenInterest", "open interest"],
  ["insufficient-spot-balance", "insufficientSpotBalanceRejected", "insufficient spot balance"],
  ["oracle", "oracleRejected", "too far from oracle"],
  ["max-position", "perpMaxPositionRejected", "margin tier limit"],
];
const messageReason = (message: string) =>
  reasons.find((row) => message.includes(row[2]))?.[0] ?? "other";
const statusReason = (status: string) =>
  status.includes("OpenInterest")
    ? "open-interest-cap"
    : (reasons.find(([, name]) => status === name)?.[0] ?? "other");

/**
 * `status: "err"` strings that mean the agent is unusable — never retried with another key. "User
 * or API Wallet 0x<X> does not exist" only condemns the agent when X is its own address: a
 * different X means the signature recovered to someone else — an encoding/signing mismatch, not a
 * revoked agent.
 */
const MISSING_DEPOSIT = "Must deposit before performing actions";
const WALLET_MISSING = /User or API Wallet (0x[0-9a-fA-F]{40}) does not exist/;

const agentRejection = (message: string, agent: string): boolean => {
  if (message.includes(MISSING_DEPOSIT)) {
    return true;
  }
  const match = WALLET_MISSING.exec(message);
  return match?.[1]?.toLowerCase() === agent.toLowerCase();
};

const cloidOf = (entry: Record<string, unknown>): string | undefined => stringOf(entry["cloid"]);

/* Pending keys normalize case: a checksummed owner or an upper-case cloid in a WebSocket frame
   is the same pending order — the map must still match it. */
const pendingKey = (master: string, cloid: string): string => `${master}|${cloid}`.toLowerCase();

/**
 * An answered order status — strict on the documented shapes: anything else means the response was
 * misread, and a misread "rejected" is how duplicate orders happen. `undefined` → reconcile.
 */
const orderStatusOutcome = (
  entry: unknown,
  cloid?: string,
): HyperliquidOrderOutcome | undefined => {
  if (entry === "waitingForFill" || entry === "waitingForTrigger") {
    // Accepted without an oid yet — resting without one.
    return { kind: "resting", cloid };
  }
  if (!isRecord(entry)) {
    return undefined;
  }
  const { resting, filled, error } = entry;
  if (isRecord(resting)) {
    const oid = numberOf(resting["oid"]);
    return oid === undefined
      ? undefined
      : { kind: "resting", oid, cloid: cloidOf(resting) ?? cloid };
  }
  if (isRecord(filled)) {
    const { totalSz, avgPx } = filled;
    return typeof totalSz === "string" && typeof avgPx === "string"
      ? {
          kind: "filled",
          oid: numberOf(filled["oid"]),
          cloid: cloidOf(filled) ?? cloid,
          totalSz,
          avgPx,
        }
      : undefined;
  }
  const message = stringOf(error);
  return message === undefined
    ? undefined
    : { kind: "rejected", cloid, reason: messageReason(message), message };
};

const cancelStatusOutcome = (entry: unknown): HyperliquidCancelOutcome => {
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
const statusesOf = (
  body: Record<string, unknown> | undefined,
  count: number,
): ReadonlyArray<unknown> | undefined => {
  if (body?.["status"] !== "ok") {
    return undefined;
  }
  const statuses = dataOf(body)?.["statuses"];
  if (!Array.isArray(statuses)) {
    return undefined;
  }
  const only: unknown = statuses[0];
  if (statuses.length === 1 && count > 1 && isRecord(only) && typeof only["error"] === "string") {
    return Array.from({ length: count }, () => only);
  }
  return statuses.length === count ? statuses : undefined;
};

/** `origSz − sz` exactly — the filled part of an order, canonical, or undefined when unreadable. */
const filledSize = (order: Record<string, unknown>): string | undefined => {
  const orig = stringOf(order["origSz"]);
  const open = stringOf(order["sz"]);
  if (orig === undefined || open === undefined) {
    return undefined;
  }
  const a = parseDecimal(orig);
  const b = parseDecimal(open);
  const scale = Math.max(a.scale, b.scale);
  const diff = a.units * 10n ** BigInt(scale - a.scale) - b.units * 10n ** BigInt(scale - b.scale);
  return formatDecimal({ units: diff < 0n ? 0n : diff, scale });
};

/**
 * `orderStatus` → the outcome for one cloid, or `undefined` to keep polling (unknownOid and
 * malformed answers both keep polling — a misread is never a verdict).
 */
const statusOutcome = (result: unknown, cloid?: string): HyperliquidOrderOutcome | undefined => {
  const detail = orderDetail(result);
  const order = readRecord(detail?.["order"]) ?? {};
  const status = stringOf(detail?.["status"]) ?? "";
  const oid = numberOf(order["oid"]);
  if (!status) {
    return undefined;
  }
  const filled = filledSize(order);
  // filledSize is canonical and nonnegative. A terminal IOC with a partial fill committed it.
  const partial = filled !== undefined && filled !== "0";
  if (status === "open" || status === "triggered") {
    return { kind: "resting", oid, cloid, ...(partial && { filledSz: filled }) };
  }
  return status === "filled" || partial
    ? { kind: "filled", oid, cloid, totalSz: filled ?? stringOf(order["origSz"]) ?? "0" }
    : { kind: "rejected", cloid, reason: statusReason(status), message: status };
};

const cloids = (action: HyperliquidL1Action): ReadonlyArray<string | undefined> =>
  action.type === "order"
    ? action.orders.map((order) => order.c)
    : action.type === "batchModify"
      ? action.modifies.map((item) => item.order.c)
      : [];

/**
 * Modify outcomes carry their cloid but never reconcile by it: until the modify lands, the original
 * order rests under the same cloid.
 */
const unknownOutcome = (cloid: string | undefined): HyperliquidOrderOutcome =>
  cloid === undefined ? { kind: "unknown" } : { kind: "unknown", cloid };

/** `data.status` of single-status responses like twapOrder: `{running:{twapId}} | {error}`. */
const dataOf = (body: Record<string, unknown>) =>
  readRecord(readRecord(body["response"])?.["data"]);
const singleStatus = (body: Record<string, unknown>): HyperliquidActionOutcome => {
  const status = readRecord(dataOf(body)?.["status"]);
  const message = stringOf(status?.["error"]);
  if (message !== undefined) {
    throw new HyperliquidError("rejected", message);
  }
  const twapId = numberOf(readRecord(status?.["running"])?.["twapId"]);
  return twapId === undefined ? { kind: "ok" } : { kind: "ok", twapId };
};

export type HyperliquidExchange = {
  /** Sign and post an order action; reconcile each cloid if the POST's outcome is unknown. */
  readonly order: (
    group: HyperliquidGroup,
    action: HyperliquidL1Action,
  ) => Promise<ReadonlyArray<HyperliquidOrderOutcome>>;
  /** Sign and post a cancel/cancelByCloid action. */
  readonly cancel: (
    group: HyperliquidGroup,
    action: HyperliquidL1Action,
  ) => Promise<ReadonlyArray<HyperliquidCancelOutcome>>;
  /** Sign and post any other action — `{kind:"ok"}` or `{kind:"unknown"}` on a lost POST. */
  readonly action: (
    group: HyperliquidGroup,
    action: HyperliquidL1Action,
  ) => Promise<HyperliquidActionOutcome>;
  /**
   * Corrections for outcomes returned `unknown`: the late reconciler re-asks pending cloids for
   * {@link RECONCILE_LATE_WINDOW_MS} and live user-view frames prove or re-ask them too. Nothing is
   * ever re-sent.
   */
  readonly corrections: {
    readonly subscribe: (
      listener: (correction: HyperliquidOutcomeCorrection) => void,
    ) => () => void;
  };
  /** A live user-view frame for `user` — proves or re-asks pending cloids it carries. */
  readonly sighted: (user: string, entry: unknown) => void;
};

export function createHyperliquidExchange(options: {
  readonly wallet: Wallet;
  readonly transport: IRequestTransport;
  readonly clock: HyperliquidClock;
  readonly markets: HyperliquidMarkets;
  readonly account: HyperliquidAccount;
  readonly registry: HyperliquidAgentRegistry;
  readonly now: () => number;
  readonly setTimer: SetTimer;
}): HyperliquidExchange {
  const listeners = new Set<(correction: HyperliquidOutcomeCorrection) => void>();
  const { wallet, registry, now } = options;
  const unlocked = () => wallet.getSnapshot().vault.status === "unlocked";

  type Pending = {
    readonly group: HyperliquidGroup;
    readonly master: string;
    readonly cloid: string;
    readonly since: number;
  };
  /* C-loids returned `unknown`, awaiting a provable outcome — keyed `master|cloid`, insertion
     order is eviction order. */
  const pending = new Map<string, Pending>();
  let pollCancel: (() => void) | undefined;
  let lockWatch: (() => void) | undefined;
  /* Bumped by every lock — a cloid signed in one unlocked session is never registered in a later
     one, even when its in-call reconcile outlives a lock and an unlock. */
  let session = 0;

  /* The vault is the boundary: a lock drops every pending cloid and stops the poll — the
     corrections a new session earns are its own. Subscribed lazily, on the first signed action, so
     a reads-only provider never needs the wallet's subscription channel. */
  const watchLock = (): void => {
    lockWatch ??= wallet.subscribe(() => {
      if (!unlocked()) {
        session += 1;
        pending.clear();
        pollCancel?.();
        pollCancel = undefined;
      }
    });
  };

  const lookup = async (user: string, oid: string) => {
    try {
      return statusOutcome(await options.account.orderStatus({ user, oid }), oid);
    } catch {
      return undefined; // a failed read is not a verdict
    }
  };
  const correct = (entry: Pending, cloid: string, outcome: HyperliquidOrderOutcome) => {
    const key = pendingKey(entry.master, cloid);
    if (pending.get(key) !== entry) {
      return;
    } // locked, replaced or already corrected
    pending.delete(key);
    const correction = { group: entry.group, cloid, outcome };
    for (const listener of listeners) {
      listener(correction);
    }
  };
  const probe = async (entry: Pending) => {
    const outcome = await lookup(entry.master, entry.cloid);
    if (outcome) {
      correct(entry, entry.cloid, outcome);
    }
  };

  const schedulePoll = (): void => {
    if (pollCancel === undefined && pending.size > 0) {
      pollCancel = options.setTimer(RECONCILE_LATE_POLL_MS, () => {
        pollCancel = undefined;
        void (async (): Promise<void> => {
          for (const [key, entry] of pending) {
            if (now() - entry.since >= RECONCILE_LATE_WINDOW_MS) {
              pending.delete(key); // expired: stays unknown
            } else {
              // oxlint-disable-next-line eslint/no-await-in-loop -- sequential polls keep the weight bounded.
              await probe(entry);
            }
          }
          schedulePoll();
        })();
      });
    }
  };

  /* A live user-view frame is a second proof channel: `openOrders` carrying a pending cloid is
     the order resting; `userFills` carrying it only means a fill exists — re-ask orderStatus. */
  const sighted = (user: string, entry: unknown): void => {
    if (!isRecord(entry) || pending.size === 0) {
      return;
    }
    for (const field of ["orders", "fills"]) {
      const list = entry[field];
      if (!Array.isArray(list)) {
        continue;
      }
      for (const item of list) {
        if (!isRecord(item)) {
          continue;
        }
        const cloid = cloidOf(item);
        if (cloid === undefined) {
          continue;
        }
        const hit = pending.get(pendingKey(user, cloid));
        if (!hit) {
          continue;
        }
        if (field === "fills") {
          void probe(hit);
        } else {
          const oid = numberOf(item["oid"]);
          if (oid !== undefined) {
            correct(hit, cloid, { kind: "resting", oid, cloid });
          }
        }
      }
    }
  };

  /**
   * The POST's outcome is unknown — the action may have committed. Poll orderStatus by cloid every
   * second; never re-POST. Deadline: `expiresAfter + MAX_SKEW + 2 s` — past it the action cannot be
   * accepted anymore.
   */
  const reconcile = async (
    group: HyperliquidGroup,
    master: string,
    cloid: string | undefined,
    expiresAfter: number,
    signedIn: number,
  ): Promise<HyperliquidOrderOutcome> => {
    if (cloid === undefined) {
      return { kind: "unknown" };
    }
    const outcome = await pollUntil(
      options,
      async () => lookup(master, cloid),
      reconcileDeadline(expiresAfter),
    );
    if (outcome) {
      return outcome;
    }
    /* Every answer was unknownOid or a failed read — "not placed" cannot be proven: no
       documented consistency between an info read and L1 state, nor which server answered the
       polls. The cloid stays pending for late reconciliation instead. */
    if (signedIn === session && unlocked()) {
      pending.set(pendingKey(master, cloid), { group, master, cloid, since: now() });
      if (pending.size > MAX_UNRESOLVED) {
        for (const oldest of pending.keys()) {
          pending.delete(oldest);
          break;
        }
      }
      schedulePoll();
    }
    return { kind: "unknown", cloid };
  };

  /** Sign the exact frozen action. Only status reads, never a retry, can resolve a lost POST. */
  const execute = async (group: HyperliquidGroup, action: HyperliquidL1Action) => {
    const agent = registry.require(group);
    await assertClock(options);
    const nonce = options.clock.nextNonce(agent.address);
    const expiresAfter = now() + EXPIRES_AFTER_MS;
    watchLock();
    const signedIn = session;
    let bytes: Uint8Array;
    try {
      bytes = await sessions(wallet).sign({
        scheme: "hyperliquid-l1-agent",
        address: agent.address,
        params: { action, nonce, expiresAfter },
      });
    } catch (error) {
      const failure = sessionError(error, now() < agent.validUntil);
      if (failure.category === "reauthorization-required") {
        registry.markRejected(agent.address);
      }
      throw failure;
    }
    const signature = signatureOf(bytes);
    const response = await post(
      options.transport,
      { action, nonce, signature, expiresAfter },
      (message) => {
        if (agentRejection(message, agent.address)) {
          registry.markRejected(agent.address);
          throw new HyperliquidError("reauthorization-required", message);
        }
      },
    );
    return { master: agent.owner, expiresAfter, signedIn, response };
  };

  return {
    order: async (group, action) => {
      const { response, master, expiresAfter, signedIn } = await execute(group, action);
      const known = cloids(action);
      const entries = statusesOf(response, known.length);
      // A malformed or short reply is as unknown as a lost POST. Never reconcile a modify
      // by its cloid: the original order can still rest under the very same id.
      return Promise.all(
        known.map(
          async (cloid, i) =>
            orderStatusOutcome(entries?.[i], cloid) ??
            (action.type === "batchModify"
              ? unknownOutcome(cloid)
              : reconcile(group, master, cloid, expiresAfter, signedIn)),
        ),
      );
    },
    cancel: async (group, action) => {
      const count = "cancels" in action ? action.cancels.length : 1;
      const { response } = await execute(group, action);
      const entries = statusesOf(response, count);
      return Array.from({ length: count }, (_, i) => cancelStatusOutcome(entries?.[i]));
    },
    action: async (group, action) => {
      const { response } = await execute(group, action);
      return response ? singleStatus(response) : { kind: "unknown" };
    },
    corrections: {
      subscribe: (listener) => watch(listeners, listener),
    },
    sighted,
  };
}

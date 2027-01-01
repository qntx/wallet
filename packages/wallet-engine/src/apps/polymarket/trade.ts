/**
 * Polymarket trading: quotes, order placement through a kernel-described `TypedDataSign` approval,
 * and cancels (design.md §订单数学, research.md §3).
 *
 * `place` returns before the user approves: the order id is the order's EIP-712 hash — known before
 * the signature exists — and `outcome` resolves once the approval resolved and the POST's answer
 * was classified. The answer split:
 *
 * - `success: true` with our `orderID` → `resting`/`matched`/`delayed`/`unmatched` by status;
 * - `success: false`, or a definitive 4xx carrying a JSON error body → `rejected` with a reason
 *   classified from the message (docs resources/error-codes.md);
 * - Anything that can have committed without telling us — timeout, network, 5xx, a malformed or
 *   id-mismatched 2xx — is reconciled by `GET /data/order/{id}` at 0/+2 s/+5 s, never re-posted: V2
 *   orders sign no expiry, so a lost order stays submittable by whoever holds it. Found → its
 *   status. Never seen (every read absent or failed) → `unknown` after a best-effort `DELETE
 *   /order` by id — its result rides the outcome as `cancel`. An unproven absence is never proof
 *   the POST did not land, so `unknown` MUST NOT be blindly retried: re-placing creates a second
 *   order if the first one surfaces. Every `unknown` keeps reconciling for ten minutes and reports
 *   its eventual status through `trade.corrections`.
 *
 * The close-only gate is provider-level (invariant): any BUY — `place` or `quote` — requires
 * gateway availability `"available"` AND `closedOnly(group)` false; an unknown eligibility or a
 * failed read refuses closed. SELL, cancels and reads are never gated.
 */
import { utf8ToBytes } from "@noble/hashes/utils.js";

import type { Wallet } from "@qntx/wallet";

import { EngineStoreError, readJson } from "../spi.ts";
import type { AppAvailability, AppGroup, AppRequests, AppStorage, SetTimer } from "../spi.ts";
import { locateForSigning } from "./account.ts";
import type { PolymarketAccountReads } from "./account.ts";
import { PolymarketError } from "./errors.ts";
import type { PolymarketL2 } from "./l2.ts";
import type { PolymarketMarkets } from "./markets.ts";
import {
  buildPolymarketOrder,
  exchangeDomain,
  orderBody,
  polymarketOrderId,
  quoteLimit,
  quoteMarket,
  wireSignature,
} from "./orders.ts";
import type {
  PolymarketExchangeDomain,
  PolymarketLimitParams,
  PolymarketMarketParams,
  PolymarketOrderDraft,
  PolymarketQuote,
} from "./orders.ts";
import type { PolymarketPositions } from "./positions.ts";
import { validateBuilderFees } from "./relayer.ts";
import type { PolymarketBuilderFeeRates } from "./relayer.ts";
import { clobCancelResponse, clobPostOrderResponse, feeBps } from "./schemas.ts";
import type { SchemaOutput } from "./schemas.ts";
import { ownerSignature, prepareOwner } from "./signing.ts";
import { PRODUCTION_VENUE } from "./venue.ts";
import type { PolymarketVenue } from "./venue.ts";
import { requireDepositWallet } from "./wallets.ts";

const ORDER_ID = /^0x[0-9a-fA-F]{64}$/;
const GTD_MIN_SECONDS = 180;
const CANCEL_MANY_LIMIT = 500;
const SALT_MOD = 2n ** 53n;
/** Reconcile reads after an unknown POST answer — offsets from the answer. */
const RECONCILE_MS = [0, 2000, 5000] as const;
/* The late reconcile mirrors Hyperliquid's window in apps/hyperliquid/exchange.ts: pending
   outcomes are re-asked every 10 s for 10 minutes, bounded to 64 entries. */
const RECONCILE_LATE_POLL_MS = 10_000;
const RECONCILE_LATE_WINDOW_MS = 600_000;
const MAX_UNRESOLVED = 64;

const reconcileStatus = (
  orderId: string,
  status: string,
  row: { readonly sizeMatched: string },
): PolymarketOrderOutcome => {
  switch (status) {
    case "LIVE":
      return { kind: "resting", orderId };
    case "MATCHED":
      return { kind: "matched", orderId, making: row.sizeMatched };
    case "CANCELED":
      return { kind: "canceled", orderId, making: row.sizeMatched };
    case "DELAYED":
      return { kind: "delayed", orderId };
    case "UNMATCHED":
      return { kind: "unmatched", orderId };
    default:
      return { kind: "unknown", orderId };
  }
};

export type PolymarketPlaceParams = (
  | ({ readonly kind: "limit" } & PolymarketLimitParams & {
        readonly orderType: "GTC" | "GTD";
        /** GTD only — unix seconds ≥ now + 180 (unsigned on the wire; the CLOB enforces it). */
        readonly expiration?: number;
        /** The order must rest on the book, never match immediately. */
        readonly postOnly?: boolean;
      })
  | ({ readonly kind: "market" } & PolymarketMarketParams)
) & {
  /** Additional platform fee ceiling (0..1000 bps). It cannot authorize unsigned rates. */
  readonly maxPlatformFeeBps?: number;
};

/** Why the CLOB refused an order — classified from its `errorMsg`/`error` text. */
export type PolymarketRejectReason =
  | "balance-or-allowance"
  | "tick"
  | "min-size"
  | "market-closed"
  | "post-only-cross"
  | "fok-unfilled"
  | "invalid-signature"
  | "rate-limited"
  | "close-only"
  | "other";

/**
 * What the defensive `DELETE /order` after an unproven absence did — present on `unknown` outcomes
 * only when the order was never seen by any reconcile read.
 */
export type PolymarketCancelAttempt =
  /**
   * The CLOB listed our order id under `canceled` — only the remaining size was canceled; the order
   * may still have partially filled first (the outcome/correction carries the fill).
   */
  | { readonly kind: "canceled" }
  /** The CLOB refused — `reason` is its `not_canceled[id]` text, or that it listed neither. */
  | { readonly kind: "not-canceled"; readonly reason: string }
  /** The DELETE itself never produced an answer. */
  | { readonly kind: "failed"; readonly message: string };

export type PolymarketOrderOutcome =
  /** `live` — resting on the book. */
  | { readonly kind: "resting"; readonly orderId: string }
  | {
      readonly kind: "matched";
      readonly orderId: string;
      readonly making?: string;
      readonly taking?: string;
      readonly tradeIds?: ReadonlyArray<string>;
    }
  /** `delayed` — accepted, matching delayed by market conditions. */
  | { readonly kind: "delayed"; readonly orderId: string }
  | { readonly kind: "unmatched"; readonly orderId: string }
  /** The CLOB definitively refused — nothing was posted. */
  | {
      readonly kind: "rejected";
      readonly reason: PolymarketRejectReason;
      readonly message: string;
    }
  /**
   * Reconcile found the order canceled. `making` is the row's `size_matched` — > "0" means the
   * order partially filled before it was canceled; re-place only the unfilled remainder.
   */
  | { readonly kind: "canceled"; readonly orderId: string; readonly making: string }
  /**
   * The POST's fate is unknowable — the order may or may not exist; never blindly re-place (a
   * later-landing first order plus the retry is a duplicate position). `cancel` records a defensive
   * `DELETE /order` attempt during placement. `trade.recover` only reads the venue, so an absent
   * `cancel` does not prove the venue saw it. Watch `trade.corrections` for up to ten minutes.
   */
  | {
      readonly kind: "unknown";
      readonly orderId: string;
      readonly cancel?: PolymarketCancelAttempt;
    };

/** The eventual status of an outcome that resolved `unknown` — emitted by `trade.corrections`. */
export type PolymarketOutcomeCorrection = {
  readonly group: AppGroup;
  readonly orderId: string;
  readonly outcome: PolymarketOrderOutcome;
};

/** A persisted order hash reconciled by `trade.recover(group)` after restart. */
export type PolymarketRecoveredOrder = {
  readonly orderId: string;
  readonly outcome: PolymarketOrderOutcome;
};

export type PolymarketPlacedOrder = {
  /** The approval request the host shows — the kernel describes the deposit-wallet order. */
  readonly requestId: string;
  /** The order's EIP-712 hash — known before approval, asserted against the answer's `orderID`. */
  readonly orderId: string;
  readonly quote: PolymarketQuote;
  /** Resolves to the classified outcome; rejects with `approval-rejected`/`unlock-required`. */
  readonly outcome: Promise<PolymarketOrderOutcome>;
};

export type PolymarketCancelResult = {
  readonly canceled: ReadonlyArray<string>;
  /** Id → the server's reason it stayed. */
  readonly notCanceled: Readonly<Record<string, string>>;
};

export type PolymarketTrading = {
  /**
   * Quote an order against the current book — BUY quotes are gated like `place` (availability +
   * closed-only).
   */
  readonly quote: (group: AppGroup, params: PolymarketPlaceParams) => Promise<PolymarketQuote>;
  /** Build, get approval for and post an order — see the module doc for the outcome contract. */
  readonly place: (
    group: AppGroup,
    params: PolymarketPlaceParams,
  ) => Promise<PolymarketPlacedOrder>;
  readonly cancel: (group: AppGroup, orderId: string) => Promise<PolymarketCancelResult>;
  /** 1..500 ids per call. */
  readonly cancelMany: (
    group: AppGroup,
    orderIds: ReadonlyArray<string>,
  ) => Promise<PolymarketCancelResult>;
  readonly cancelAll: (group: AppGroup) => Promise<PolymarketCancelResult>;
  readonly cancelMarket: (
    group: AppGroup,
    params: { readonly market?: string; readonly assetId?: string },
  ) => Promise<PolymarketCancelResult>;
  /**
   * Reconcile persisted pending order hashes against `GET /data/order/{id}` without signing or
   * re-posting. Resolved orders leave encrypted storage; unresolved ones stay retained.
   */
  readonly recover: (group: AppGroup) => Promise<ReadonlyArray<PolymarketRecoveredOrder>>;
  /**
   * Late reconcile of `unknown` outcomes: the order id is re-asked every 10 s for 10 minutes and
   * the found status is emitted once — a correction is never re-posted and a lock drops every
   * pending entry.
   */
  readonly corrections: {
    readonly subscribe: (listener: (correction: PolymarketOutcomeCorrection) => void) => () => void;
  };
  /**
   * Redeem a resolved binary position into pUSD — chain reads only decide the system, the
   * resolution and the payout preview (see `positions.ts`); the signature does not bind the payout.
   * Never eligibility-gated — an exit of the user's own funds, like SELL.
   */
  readonly redeem: PolymarketPositions["redeem"];
  /** Merge a matched outcome pair back into pUSD — same chain-only discipline as `redeem`. */
  readonly merge: PolymarketPositions["merge"];
};

export type PolymarketTradeOptions = {
  readonly l2: Pick<PolymarketL2, "credentials" | "request">;
  readonly account: PolymarketAccountReads;
  readonly markets: PolymarketMarkets;
  readonly storage: AppStorage;
  readonly requests: Pick<AppRequests, "prepare" | "outcome" | "checkpoint">;
  /** Vault lock/unlock — a lock drops every pending `unknown` outcome. */
  readonly wallet: Wallet;
  readonly random: (length: number) => Uint8Array;
  readonly now: () => number;
  readonly setTimer: SetTimer;
  /** The gateway availability for `polymarket` — `undefined` means unverified (BUY refuses). */
  readonly availability: () => AppAvailability | undefined;
  /** Only the bytes32 `code` reaches the signed order — the host's `submit` is provider config. */
  readonly builder?: { readonly code?: `0x${string}`; readonly fees?: PolymarketBuilderFeeRates };
  readonly venue?: PolymarketVenue;
};

const pendingKey = (group: AppGroup, orderId: string) =>
  `${group.walletId}|${group.groupIndex}|${orderId.toLowerCase()}`;

/** A 53-bit salt — `Number(draft.salt)` must serialize exactly (salt rides the wire as a number). */
const saltOf = (random: (length: number) => Uint8Array): string => {
  let salt = 0n;
  for (const byte of random(8)) {
    salt = salt * 256n + BigInt(byte);
  }
  return (salt % SALT_MOD).toString(10);
};

/** The errorMsg/error text → the refusal class (docs resources/error-codes.md). */
const classify = (message: string | undefined, status?: number): PolymarketRejectReason => {
  const m = (message ?? "").toLowerCase();
  if (status === 429 || m.includes("too many requests") || m.includes("rate limit")) {
    return "rate-limited";
  }
  if (m.includes("signature") || m.includes("signer address")) {
    return "invalid-signature";
  }
  if (m.includes("balance") || m.includes("allowance")) {
    return "balance-or-allowance";
  }
  if (m.includes("tick")) {
    return "tick";
  }
  if (m.includes("minimum") || m.includes("min size")) {
    return "min-size";
  }
  if (m.includes("closed only")) {
    return "close-only";
  }
  if (m.includes("post-only") || m.includes("crosses book") || m.includes("crosses the book")) {
    return "post-only-cross";
  }
  if (m.includes("fok") || m.includes("fully filled") || m.includes("filled or killed")) {
    return "fok-unfilled";
  }
  if (
    m.includes("not yet ready") ||
    m.includes("not accepting") ||
    m.includes("market is closed") ||
    m.includes("cancel-only") ||
    m.includes("trading is currently")
  ) {
    return "market-closed";
  }
  return "other";
};

/** The message a non-2xx body carries — `{error}` or `{errorMsg}` strings only. */
const bodyMessage = (body: Readonly<Record<string, unknown>>): string | undefined => {
  const error = body["error"] ?? body["errorMsg"];
  return typeof error === "string" ? error.slice(0, 500) : undefined;
};

const ORDERS_MAX_BYTES = 64 * 1024;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^[0-9]+$/;

type StoredOrder = {
  readonly orderId: string;
  readonly wallet: string;
  readonly assetId: string;
  readonly side: "BUY" | "SELL";
  readonly makerAmount: string;
  readonly takerAmount: string;
  readonly createdAt: number;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStoredOrder = (v: unknown): v is StoredOrder => {
  if (!isRecord(v)) {
    return false;
  }
  return (
    Object.keys(v).length === 7 &&
    typeof v["orderId"] === "string" &&
    ORDER_ID.test(v["orderId"]) &&
    typeof v["wallet"] === "string" &&
    ADDRESS.test(v["wallet"]) &&
    typeof v["assetId"] === "string" &&
    DECIMAL.test(v["assetId"]) &&
    (v["side"] === "BUY" || v["side"] === "SELL") &&
    typeof v["makerAmount"] === "string" &&
    DECIMAL.test(v["makerAmount"]) &&
    typeof v["takerAmount"] === "string" &&
    DECIMAL.test(v["takerAmount"]) &&
    typeof v["createdAt"] === "number" &&
    Number.isSafeInteger(v["createdAt"]) &&
    v["createdAt"] >= 0
  );
};

const decodeOrders = (raw: Uint8Array, group: AppGroup): StoredOrder[] => {
  if (raw.length > ORDERS_MAX_BYTES) {
    throw new PolymarketError("unavailable", "order ledger corrupted");
  }
  const p = readJson(raw);
  if (!isRecord(p)) {
    throw new PolymarketError("unavailable", "order ledger corrupted");
  }
  if (
    Object.keys(p).length !== 4 ||
    p["format"] !== 1 ||
    p["walletId"] !== group.walletId ||
    p["groupIndex"] !== group.groupIndex ||
    !Array.isArray(p["orders"]) ||
    p["orders"].length > MAX_UNRESOLVED ||
    !p["orders"].every(isStoredOrder)
  ) {
    throw new PolymarketError("unavailable", "order ledger corrupted");
  }
  return [...p["orders"]];
};

const encodeOrders = (
  group: AppGroup,
  orders: ReadonlyArray<StoredOrder>,
): Uint8Array | undefined => {
  if (orders.length === 0) {
    return undefined;
  }
  const bytes = utf8ToBytes(
    JSON.stringify({ format: 1, walletId: group.walletId, groupIndex: group.groupIndex, orders }),
  );
  if (bytes.length > ORDERS_MAX_BYTES) {
    throw new PolymarketError("unavailable", "order ledger full");
  }
  return bytes;
};

const unlockedStore = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof EngineStoreError && error.code === "closed") {
      throw new PolymarketError("unlock-required", "vault locked", { cause: error });
    }
    throw error;
  }
};

type OrderIdentity = Pick<StoredOrder, "orderId" | "wallet" | "assetId" | "side">;

const matchesStoredOrder = (
  entry: OrderIdentity,
  row: {
    readonly id: string;
    readonly makerAddress: string;
    readonly assetId: string;
    readonly side: string;
  },
): boolean =>
  row.id.toLowerCase() === entry.orderId.toLowerCase() &&
  row.makerAddress.toLowerCase() === entry.wallet.toLowerCase() &&
  row.assetId === entry.assetId &&
  row.side.toUpperCase() === entry.side;

const sameStoredOrder = (a: StoredOrder, b: StoredOrder): boolean =>
  a.orderId.toLowerCase() === b.orderId.toLowerCase() &&
  a.wallet.toLowerCase() === b.wallet.toLowerCase() &&
  a.assetId === b.assetId &&
  a.side === b.side &&
  a.makerAmount === b.makerAmount &&
  a.takerAmount === b.takerAmount &&
  a.createdAt === b.createdAt;

const groupKey = (group: AppGroup): string => `${group.walletId}/${group.groupIndex}`;

export function createPolymarketTrade(
  options: PolymarketTradeOptions,
): Omit<PolymarketTrading, "redeem" | "merge"> {
  validateBuilderFees(options.builder?.fees, options.builder?.code);
  const venue = options.venue ?? PRODUCTION_VENUE;
  const ordersName = venue.storage.orders;
  // Known-unsent reservations whose conditional cleanup hit a closed store; drained on reopen.
  const deferredUnsent = new Map<string, StoredOrder[]>();

  const queueDeferredUnsent = (group: AppGroup, entry: StoredOrder): void => {
    const key = groupKey(group);
    const list = deferredUnsent.get(key) ?? [];
    if (!list.some((item) => sameStoredOrder(item, entry))) {
      list.push(entry);
      deferredUnsent.set(key, list);
    }
  };

  const updateLedger = async (
    group: AppGroup,
    fn: (orders: StoredOrder[]) => StoredOrder[] | undefined,
    onClosedAfterCas?: () => void,
  ): Promise<void> => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- CAS retry loop
      const raw = await unlockedStore(async () => options.storage.get(group, ordersName));
      const cur = raw === undefined ? [] : decodeOrders(raw, group);
      const next = fn(cur);
      if (next === undefined) {
        return;
      }
      const encoded = encodeOrders(group, next);
      let ok: boolean;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- CAS retry loop
        ok = await unlockedStore(async () =>
          options.storage.compareExchange(group, ordersName, raw, encoded),
        );
      } catch (error) {
        if (error instanceof PolymarketError && error.category === "unlock-required") {
          onClosedAfterCas?.();
        }
        throw error;
      }
      if (ok) {
        return;
      }
    }
    throw new PolymarketError("busy", "order ledger contended");
  };

  const drainDeferredUnsent = async (group: AppGroup): Promise<void> => {
    const key = groupKey(group);
    const snapshot = deferredUnsent.get(key);
    if (snapshot === undefined || snapshot.length === 0) {
      return;
    }
    const pendingDrain = [...snapshot];
    await updateLedger(group, (cur) => {
      const next = cur.filter(
        (item) => !pendingDrain.some((entry) => sameStoredOrder(item, entry)),
      );
      return next.length === cur.length ? undefined : next;
    });
    const remaining = (deferredUnsent.get(key) ?? []).filter(
      (item) => !pendingDrain.some((entry) => sameStoredOrder(item, entry)),
    );
    if (remaining.length === 0) {
      deferredUnsent.delete(key);
    } else {
      deferredUnsent.set(key, remaining);
    }
  };

  const retireUnsent = async (group: AppGroup, entry: StoredOrder): Promise<void> => {
    try {
      await updateLedger(group, (cur) => {
        const next = cur.filter((item) => !sameStoredOrder(item, entry));
        return next.length === cur.length ? undefined : next;
      });
    } catch (error) {
      if (error instanceof PolymarketError && error.category === "unlock-required") {
        queueDeferredUnsent(group, entry);
        return;
      }
      throw error;
    }
  };

  const recordOrder = async (group: AppGroup, entry: StoredOrder): Promise<void> => {
    await drainDeferredUnsent(group);
    await updateLedger(
      group,
      (cur) => {
        if (cur.length >= MAX_UNRESOLVED) {
          throw new PolymarketError("busy", "order ledger full; recover pending orders first");
        }
        if (cur.some((item) => item.orderId.toLowerCase() === entry.orderId.toLowerCase())) {
          throw new PolymarketError("busy", "order already pending; recover it instead");
        }
        return [...cur, entry];
      },
      () => {
        queueDeferredUnsent(group, entry);
      },
    );
  };

  const removeOrders = async (group: AppGroup, ids: ReadonlySet<string>): Promise<void> =>
    updateLedger(group, (cur) => {
      const next = cur.filter((item) => !ids.has(item.orderId.toLowerCase()));
      return next.length === cur.length ? undefined : next;
    });

  const listOrders = async (group: AppGroup): Promise<ReadonlyArray<StoredOrder>> => {
    const raw = await unlockedStore(async () => options.storage.get(group, ordersName));
    return raw === undefined ? [] : decodeOrders(raw, group);
  };
  const wait = async (ms: number): Promise<void> =>
    new Promise((resolve) => {
      options.setTimer(ms, resolve);
    });

  /** BUY refuses closed: unverified eligibility or a failed close-only read is a refusal. */
  const assertOpenable = async (group: AppGroup): Promise<void> => {
    const availability = options.availability();
    if (availability !== "available") {
      throw new PolymarketError(
        "close-only",
        availability === "close-only"
          ? "Polymarket is close-only in this jurisdiction"
          : "Polymarket availability is unverified — refusing to open a position",
      );
    }
    let closed: boolean;
    try {
      closed = await options.account.closedOnly(group);
    } catch (error) {
      throw new PolymarketError(
        "close-only",
        "the account's close-only status could not be read — refusing to open a position",
        { cause: error },
      );
    }
    if (closed) {
      throw new PolymarketError("close-only", "close-only mode");
    }
  };

  const listeners = new Set<(correction: PolymarketOutcomeCorrection) => void>();
  const emit = (correction: PolymarketOutcomeCorrection): void => {
    for (const listener of listeners) {
      listener(correction);
    }
  };

  type Pending = {
    readonly group: AppGroup;
    readonly order: OrderIdentity;
    readonly since: number;
  };
  /* Outcomes that resolved `unknown`, awaiting a provable status — keyed `group|orderId`,
     insertion order is eviction order. */
  const pending = new Map<string, Pending>();
  let pollCancel: (() => void) | undefined;
  let lockWatch: (() => void) | undefined;
  /* Bumped by every lock — an outcome signed in one unlocked session is never registered in a
     later one, even when its in-call reconcile outlives a lock and an unlock. */
  let session = 0;

  /* The vault is the boundary: a lock drops every pending order id and stops the poll — the
     corrections a new session earns are its own. Subscribed lazily, on the first signed action, so
     a reads-only provider never needs the wallet's subscription channel. */
  const watchLock = (): void => {
    lockWatch ??= options.wallet.subscribe(() => {
      if (options.wallet.getSnapshot().vault.status !== "unlocked") {
        session += 1;
        pending.clear();
        pollCancel?.();
        pollCancel = undefined;
      }
    });
  };

  /** One `order` read for a pending id — a found row corrects and drops it. */
  const probe = async (entry: Pending): Promise<void> => {
    const probing = session;
    let outcome: PolymarketOrderOutcome;
    try {
      const found = await options.account.order(entry.group, entry.order.orderId);
      if (found === undefined || !matchesStoredOrder(entry.order, found)) {
        return; // still absent or mismatched — the timer re-asks until the window closes
      }
      outcome = reconcileStatus(entry.order.orderId, found.status, found);
    } catch {
      return; // a failed late read stays pending — the timer re-asks
    }
    if (outcome.kind === "unknown") {
      return; // an unrecognised status proves nothing — a correction must be provable; re-ask
    }
    const key = pendingKey(entry.group, entry.order.orderId);
    if (
      probing !== session ||
      pending.get(key) !== entry ||
      options.wallet.getSnapshot().vault.status !== "unlocked"
    ) {
      return;
    }
    // Deliver to the still-current unlocked session before retiring the durable recovery hash.
    pending.delete(key);
    emit({ group: entry.group, orderId: entry.order.orderId, outcome });
    await removeOrders(entry.group, new Set([entry.order.orderId.toLowerCase()])).catch(
      () => undefined,
    );
  };

  const schedulePoll = (): void => {
    if (pollCancel === undefined && pending.size > 0) {
      pollCancel = options.setTimer(RECONCILE_LATE_POLL_MS, () => {
        pollCancel = undefined;
        void (async (): Promise<void> => {
          for (const entry of pending.values()) {
            if (options.now() - entry.since >= RECONCILE_LATE_WINDOW_MS) {
              pending.delete(pendingKey(entry.group, entry.order.orderId)); // expired: stays unknown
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

  const registerPending = (group: AppGroup, order: OrderIdentity, signedIn: number): void => {
    if (signedIn !== session || options.wallet.getSnapshot().vault.status !== "unlocked") {
      return; // a locked session drops its pending ids — nothing account-bound survives it
    }
    const key = pendingKey(group, order.orderId);
    if (!pending.has(key) && pending.size >= MAX_UNRESOLVED) {
      const [oldest] = pending.keys();
      if (oldest !== undefined) {
        pending.delete(oldest);
      }
    }
    pending.set(key, { group, order, since: options.now() });
    schedulePoll();
  };

  /**
   * The best-effort `DELETE /order` for an order no read ever saw — same authenticated request the
   * explicit `cancel` sends. Never throws: the attempt's fate rides the `unknown` outcome.
   */
  const cancelAttempt = async (
    group: AppGroup,
    orderId: string,
  ): Promise<PolymarketCancelAttempt> => {
    try {
      const answer = await options.l2.request(
        group,
        {
          method: "DELETE",
          path: "/order",
          body: JSON.stringify({ orderID: orderId }),
        },
        clobCancelResponse,
      );
      if ((answer.canceled ?? []).includes(orderId)) {
        return { kind: "canceled" };
      }
      const reason = (answer.not_canceled ?? {})[orderId];
      return {
        kind: "not-canceled",
        reason: reason ?? "the cancel answer lists the order in neither canceled nor not_canceled",
      };
    } catch (error) {
      return {
        kind: "failed",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  /**
   * Ask the CLOB for the order at 0/+2 s/+5 s — never re-post: a V2 order signs no expiry, so a
   * lost order could still be submitted by whoever holds the signed body. An order no read saw is
   * NOT proven absent, so the answer is `unknown` after a best-effort cancel attempt; every
   * `unknown` registers for the late reconcile.
   */
  const reconcile = async (
    group: AppGroup,
    order: OrderIdentity,
    signedIn: number,
  ): Promise<PolymarketOrderOutcome> => {
    let waited = 0;
    for (const at of RECONCILE_MS) {
      if (at > waited) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the reads are deliberately spaced
        await wait(at - waited);
        waited = at;
      }
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each read waits for the previous
        const found = await options.account.order(group, order.orderId);
        if (found !== undefined && matchesStoredOrder(order, found)) {
          const outcome = reconcileStatus(order.orderId, found.status, found);
          if (outcome.kind === "unknown") {
            registerPending(group, order, signedIn);
          }
          return outcome;
        }
      } catch {
        /* A failed read proves nothing either way. */
      }
    }
    const cancel = await cancelAttempt(group, order.orderId);
    registerPending(group, order, signedIn);
    return { kind: "unknown", orderId: order.orderId, cancel };
  };

  const settleAnswer = async (
    answer: SchemaOutput<typeof clobPostOrderResponse>,
    group: AppGroup,
    order: OrderIdentity,
    signedIn: number,
  ): Promise<PolymarketOrderOutcome> => {
    const { orderId } = order;
    if (!answer.success) {
      return {
        kind: "rejected",
        reason: classify(answer.errorMsg ?? undefined),
        message: answer.errorMsg ?? "the CLOB rejected the order",
      };
    }
    /* A mismatched or missing order id is never trusted — reconcile like a malformed answer. */
    if (answer.orderID !== orderId) {
      return reconcile(group, order, signedIn);
    }
    switch (answer.status) {
      case "live":
        return { kind: "resting", orderId };
      case "matched":
        return {
          kind: "matched",
          orderId,
          ...(answer.makingAmount === undefined || answer.makingAmount === null
            ? {}
            : { making: answer.makingAmount }),
          ...(answer.takingAmount === undefined || answer.takingAmount === null
            ? {}
            : { taking: answer.takingAmount }),
          ...(answer.tradeIDs === undefined || answer.tradeIDs === null
            ? {}
            : { tradeIds: answer.tradeIDs }),
        };
      case "delayed":
        return { kind: "delayed", orderId };
      case "unmatched":
        return { kind: "unmatched", orderId };
      default:
        return reconcile(group, order, signedIn);
    }
  };

  const settleError = async (
    error: unknown,
    group: AppGroup,
    order: OrderIdentity,
    signedIn: number,
  ): Promise<PolymarketOrderOutcome> => {
    if (error instanceof PolymarketError) {
      /* A definitive 4xx carrying a JSON error body: the server refused before matching. */
      if (
        error.category === "unavailable" &&
        error.status !== undefined &&
        error.status >= 400 &&
        error.status < 500 &&
        error.body !== undefined
      ) {
        const message = bodyMessage(error.body);
        return {
          kind: "rejected",
          reason: classify(message, error.status),
          message: message ?? `the CLOB answered ${error.status}`,
        };
      }
      /* The POST may have committed — timeout, network, 5xx, malformed 2xx: reconcile. */
      if (
        error.category === "network" ||
        error.category === "timeout" ||
        error.category === "unavailable" ||
        error.category === "malformed"
      ) {
        return reconcile(group, order, signedIn);
      }
    }
    /* unlock-required/not-enabled/clock-skew/invalid-input: definitive pre-post failures. */
    throw error;
  };

  const runOutcome = async (
    group: AppGroup,
    requestId: string,
    draft: PolymarketOrderDraft,
    domain: PolymarketExchangeDomain,
    orderId: string,
    params: PolymarketPlaceParams,
    apiKey: string,
    signedIn: number,
  ): Promise<PolymarketOrderOutcome> => {
    const checkSession = options.requests.checkpoint?.();
    const inner = await ownerSignature(options.requests, requestId);
    const signature = wireSignature(inner, draft, domain);
    const body = orderBody(
      draft,
      signature,
      apiKey,
      params.orderType,
      params.kind === "limit" && params.postOnly === true,
    );
    const stored: StoredOrder = {
      orderId,
      wallet: draft.maker,
      assetId: draft.tokenId,
      side: draft.side === 0 ? "BUY" : "SELL",
      makerAmount: draft.makerAmount,
      takerAmount: draft.takerAmount,
      createdAt: Math.floor(options.now()),
    };
    const dispatch: { phase: "initial" | "reserved" | "sent" } = { phase: "initial" };
    const assertSession = (): void => {
      checkSession?.();
      if (signedIn !== session || options.wallet.getSnapshot().vault.status !== "unlocked") {
        throw new PolymarketError("unlock-required", "vault locked");
      }
    };
    let outcome: PolymarketOrderOutcome;
    try {
      const answer = await options.l2.request(
        group,
        {
          method: "POST",
          path: "/order",
          body,
          beforeDispatch: async (credentials) => {
            assertSession();
            if (credentials.apiKey !== apiKey) {
              throw new PolymarketError("not-enabled", "order credentials changed before dispatch");
            }
            await recordOrder(group, stored);
            dispatch.phase = "reserved";
            assertSession();
            const live = await options.l2.credentials(group);
            if (
              live === undefined ||
              live.owner.toLowerCase() !== credentials.owner.toLowerCase() ||
              live.apiKey !== credentials.apiKey ||
              live.secret !== credentials.secret ||
              live.passphrase !== credentials.passphrase
            ) {
              throw new PolymarketError("not-enabled", "order credentials retired before dispatch");
            }
            return () => {
              assertSession();
              dispatch.phase = "sent";
            };
          },
        },
        clobPostOrderResponse,
      );
      outcome = await settleAnswer(answer, group, stored, signedIn);
    } catch (error) {
      if (dispatch.phase !== "sent") {
        if (dispatch.phase === "reserved") {
          await retireUnsent(group, stored);
        }
        throw error;
      }
      outcome = await settleError(error, group, stored, signedIn);
    }
    if (outcome.kind !== "unknown") {
      // A cleanup failure must not hide a definitive venue result. Recovery can re-read the hash.
      await removeOrders(group, new Set([orderId.toLowerCase()])).catch(() => undefined);
    }
    return outcome;
  };

  const validatePlace = (params: PolymarketPlaceParams): void => {
    if (
      params.maxPlatformFeeBps !== undefined &&
      !feeBps.safeParse(params.maxPlatformFeeBps).success
    ) {
      throw new PolymarketError("invalid-input", "invalid maxPlatformFeeBps");
    }
    if (params.kind === "limit") {
      if (params.orderType !== "GTC" && params.orderType !== "GTD") {
        throw new PolymarketError("invalid-input", "limit orders are GTC or GTD");
      }
      if (params.orderType === "GTC" && params.expiration !== undefined) {
        throw new PolymarketError("invalid-input", "expiration applies to GTD orders only");
      }
      if (params.orderType === "GTD") {
        if (params.expiration === undefined) {
          throw new PolymarketError("invalid-input", "GTD orders need an expiration");
        }
        if (
          !Number.isInteger(params.expiration) ||
          params.expiration < Math.floor(options.now() / 1000) + GTD_MIN_SECONDS
        ) {
          throw new PolymarketError(
            "invalid-input",
            "GTD expiration must be a unix time at least 3 minutes out",
          );
        }
      }
    } else if ("postOnly" in params || "expiration" in params) {
      /* postOnly is structurally absent on market params — refuse it reaching the wire anyway. */
      throw new PolymarketError("invalid-input", "postOnly/expiration apply to limit orders only");
    }
  };

  const quoteFor = async (params: PolymarketPlaceParams) => {
    const [book, hint] = await Promise.all([
      options.markets.book(params.assetId),
      options.markets.feeRate(params.assetId),
    ]);
    const market = await options.markets.clobMarket(book.conditionId);
    if (market.tokens.filter((token) => token.assetId === book.assetId).length !== 1) {
      throw new PolymarketError("malformed", "fee token mismatch");
    }
    const schedule = market.feeSchedule;
    if (hint > 0 && schedule === undefined) {
      throw new PolymarketError("invalid-input", "missing fee schedule");
    }
    const fees = {
      platformTakerBps: schedule?.rateBps ?? 0,
      platformMakerBps: schedule?.takerOnly === false ? schedule.rateBps : 0,
      platformExponent: schedule?.exponent ?? (1 as const),
      ...(options.builder?.fees === undefined ? {} : { builder: options.builder.fees }),
    };
    const quote =
      params.kind === "limit" ? quoteLimit(params, book, fees) : quoteMarket(params, book, fees);
    const exposure =
      params.kind === "limit" && params.postOnly === true
        ? fees.platformMakerBps
        : Math.max(fees.platformTakerBps, hint);
    return { book, quote, exposure };
  };

  return {
    quote: async (group, input) => {
      const params = { ...input };
      validatePlace(params);
      if (params.side === "BUY") {
        await assertOpenable(group);
      }
      const { quote } = await quoteFor(params);
      return quote;
    },

    place: async (selected, input) => {
      const current = options.requests.checkpoint?.();
      const group = { ...selected };
      const params = { ...input };
      validatePlace(params);
      /* Credentials first: a locked vault fails `unlock-required` before locate derives anything. */
      const creds = await options.l2.credentials(group);
      if (creds === undefined) {
        throw new PolymarketError("not-enabled", "no credentials");
      }
      const located = requireDepositWallet(await locateForSigning(options.account, group));
      /* A record written for another signer must never reach the approval — the L2 POST would
         refuse it anyway, but the user would already have signed the order. */
      if (creds.owner.toLowerCase() !== located.signer.toLowerCase()) {
        throw new PolymarketError("not-enabled", "signer mismatch");
      }
      if (params.side === "BUY") {
        await assertOpenable(group);
      }
      /* The domain and fee rate come from live reads — tick/neg-risk/version/fees can move. */
      const { book, quote, exposure } = await quoteFor(params);
      const accepted = params.maxPlatformFeeBps ?? 0;
      // Neither CLOB endpoint supplies independent fee authority.
      if (exposure !== 0) {
        throw new PolymarketError(
          "invalid-input",
          exposure > accepted ? "platform fee exceeds cap" : "unsigned platform fee",
        );
      }
      const domain = exchangeDomain(book, venue);
      const draft = buildPolymarketOrder({
        wallet: located.wallet,
        assetId: params.assetId,
        side: params.side,
        makerAmount: quote.makerAmount,
        takerAmount: quote.takerAmount,
        salt: saltOf(options.random),
        timestampMs: options.now(),
        ...(options.builder?.code === undefined ? {} : { builderCode: options.builder.code }),
        ...(params.kind === "limit" && params.orderType === "GTD"
          ? { expiration: String(params.expiration) }
          : {}),
      });
      const orderId = polymarketOrderId(draft, domain);
      /* Lock-watching and the session stamp start at the signed action — an outcome that resolves
         after the vault locked is never registered for late reconcile. */
      watchLock();
      const signedIn = session;
      const pending = await prepareOwner(
        options.requests,
        group,
        located,
        {
          kind: "order",
          draft,
          domain,
        },
        current,
        venue,
      );
      const outcome = runOutcome(
        group,
        pending.id,
        draft,
        domain,
        orderId,
        params,
        creds.apiKey,
        signedIn,
      );
      /* The consumer's own await still sees a rejection — this only marks it handled. */
      void (async () => {
        try {
          await outcome;
        } catch {
          /* marked handled */
        }
      })();
      return { requestId: pending.id, orderId, quote, outcome };
    },

    cancel: async (group, orderId) => {
      if (!ORDER_ID.test(orderId)) {
        throw new PolymarketError("invalid-input", `bad order id ${orderId}`);
      }
      const answer = await options.l2.request(
        group,
        { method: "DELETE", path: "/order", body: JSON.stringify({ orderID: orderId }) },
        clobCancelResponse,
      );
      return {
        canceled: answer.canceled ?? [],
        notCanceled: answer.not_canceled ?? {},
      };
    },

    cancelMany: async (group, orderIds) => {
      if (orderIds.length === 0 || orderIds.length > CANCEL_MANY_LIMIT) {
        throw new PolymarketError("invalid-input", "cancelMany takes 1..500 order ids");
      }
      for (const orderId of orderIds) {
        if (!ORDER_ID.test(orderId)) {
          throw new PolymarketError("invalid-input", `bad order id ${orderId}`);
        }
      }
      const answer = await options.l2.request(
        group,
        { method: "DELETE", path: "/orders", body: JSON.stringify([...orderIds]) },
        clobCancelResponse,
      );
      return {
        canceled: answer.canceled ?? [],
        notCanceled: answer.not_canceled ?? {},
      };
    },

    cancelAll: async (group) => {
      const answer = await options.l2.request(
        group,
        { method: "DELETE", path: "/cancel-all" },
        clobCancelResponse,
      );
      return {
        canceled: answer.canceled ?? [],
        notCanceled: answer.not_canceled ?? {},
      };
    },

    cancelMarket: async (group, params) => {
      if (params.market === undefined && params.assetId === undefined) {
        throw new PolymarketError("invalid-input", "cancelMarket needs a market or an assetId");
      }
      const answer = await options.l2.request(
        group,
        {
          method: "DELETE",
          path: "/cancel-market-orders",
          body: JSON.stringify({
            ...(params.market === undefined ? {} : { market: params.market }),
            ...(params.assetId === undefined ? {} : { asset_id: params.assetId }),
          }),
        },
        clobCancelResponse,
      );
      return {
        canceled: answer.canceled ?? [],
        notCanceled: answer.not_canceled ?? {},
      };
    },

    recover: async (group) => {
      watchLock();
      const recovering = session;
      const creds = await options.l2.credentials(group);
      if (creds === undefined) {
        throw new PolymarketError("not-enabled", "no credentials");
      }
      await drainDeferredUnsent(group);
      const entries = await listOrders(group);
      const results: PolymarketRecoveredOrder[] = [];
      const resolved = new Set<string>();
      const unresolved: StoredOrder[] = [];
      for (const entry of entries) {
        let outcome: PolymarketOrderOutcome = { kind: "unknown", orderId: entry.orderId };
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- sequential lookups bound load
          const found = await options.account.order(group, entry.orderId);
          if (found !== undefined && matchesStoredOrder(entry, found)) {
            outcome = reconcileStatus(entry.orderId, found.status, found);
          }
        } catch (error) {
          if (error instanceof PolymarketError && error.category === "unlock-required") {
            throw error;
          }
          outcome = { kind: "unknown", orderId: entry.orderId };
        }
        if (outcome.kind === "unknown") {
          unresolved.push(entry);
        } else {
          resolved.add(entry.orderId.toLowerCase());
        }
        results.push({ orderId: entry.orderId, outcome });
      }
      if (recovering !== session || options.wallet.getSnapshot().vault.status !== "unlocked") {
        throw new PolymarketError("unlock-required", "session ended during order recovery");
      }
      // Retire the whole pass together; an interrupted lookup must not consume earlier fills.
      if (resolved.size > 0) {
        await removeOrders(group, resolved);
        if (recovering === session) {
          for (const id of resolved) {
            pending.delete(pendingKey(group, id));
          }
        }
      }
      for (const entry of unresolved) {
        registerPending(group, entry, recovering);
      }
      return results;
    },

    corrections: {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

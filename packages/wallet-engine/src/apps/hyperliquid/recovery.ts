/** Zero-schema Hyperliquid encrypted recovery ledger, evidence verification, and exchange executor. */
import type { IRequestTransport } from "@nktkas/hyperliquid";

import { WalletError } from "@qntx/wallet";
import type { Wallet } from "@qntx/wallet";
import type {
  HyperliquidL1Action,
  HyperliquidL1Order,
  HyperliquidNetwork,
} from "@qntx/wallet/protocol";
import { sessions } from "@qntx/wallet/sessions";

import { EngineStoreError, formatDecimal, parseDecimal } from "../spi.ts";
import type { AppStorage, SetTimer } from "../spi.ts";
import type { HyperliquidAccount } from "./account.ts";
import type { HyperliquidAgent, HyperliquidAgentRegistry, HyperliquidGroup } from "./agents.ts";
import { MAX_SKEW_MS } from "./clock.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import { difference } from "./numbers.ts";
import {
  HyperliquidRecoveryKind,
  hasOnlyKeys,
  hex,
  info,
  isCloid,
  isDecimal,
  isHex40,
  isNonNegInt,
  isPositiveDecimal,
  isRecord,
  orderDetail,
  readNumber,
  readRecord,
  readString,
  sessionError,
  signatureOf,
} from "./wire.ts";

const { Place, Modify, Cancel } = HyperliquidRecoveryKind;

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
export type HyperliquidOrderOutcome =
  | {
      readonly kind: "resting";
      readonly oid?: number | undefined;
      readonly cloid?: string | undefined;
      readonly filledSz?: string | undefined;
    }
  | {
      readonly kind: "filled";
      readonly oid?: number | undefined;
      readonly cloid?: string | undefined;
      readonly totalSz: string;
      readonly avgPx?: string | undefined;
    }
  | {
      readonly kind: "rejected";
      readonly cloid?: string | undefined;
      readonly reason: HyperliquidRejectReason;
      readonly message: string;
    }
  | { readonly kind: "unknown"; readonly cloid?: string | undefined };
export type HyperliquidOutcomeCorrection = {
  readonly group: HyperliquidGroup;
  readonly cloid: string;
  readonly outcome: HyperliquidOrderOutcome;
};
export type HyperliquidCancelOutcome =
  | { readonly kind: "cancelled" }
  | { readonly kind: "rejected"; readonly message: string }
  | { readonly kind: "unknown" };
export type HyperliquidActionOutcome =
  | { readonly kind: "ok"; readonly twapId?: number }
  | { readonly kind: "unknown" };
export type Scope = {
  readonly group: HyperliquidGroup;
  readonly master: string;
  readonly signal: AbortSignal;
};
export type Submission = Scope & {
  readonly agent: HyperliquidAgent;
  readonly originalTimes?: ReadonlyArray<number | undefined>;
};
export type HyperliquidRecovery = { readonly id: string; readonly leg: number } & (
  | {
      readonly kind: typeof HyperliquidRecoveryKind.Place;
      readonly cloid: string;
      readonly outcome: HyperliquidOrderOutcome;
    }
  | {
      readonly kind: typeof HyperliquidRecoveryKind.Modify;
      readonly originalOid: number;
      readonly cloid: string;
      readonly outcome: HyperliquidOrderOutcome;
    }
  | {
      readonly kind: typeof HyperliquidRecoveryKind.Cancel;
      readonly originalOid: number;
      readonly outcome: HyperliquidCancelOutcome;
    }
);

type Evidence = { readonly oid: number; readonly status: string; readonly remaining: string };
type Execution =
  | { readonly tif: "Gtc" | "Ioc" | "Alo" }
  | { readonly triggerPx: string; readonly isMarket: boolean; readonly tpsl: "tp" | "sl" };
type Common = {
  readonly id: string;
  readonly leg: number;
  readonly asset: number;
  readonly coin: string;
  readonly nonce: number;
  readonly submitted: number;
  readonly deadline: number;
};
type Terms = Common & {
  readonly cloid: string;
  readonly side: "B" | "A";
  readonly price: string;
  readonly size: string;
  readonly reduceOnly: boolean;
  readonly execution: Execution;
  readonly evidence?: Evidence;
};
type OrderLeg =
  | (Terms & { readonly kind: typeof Place })
  | (Terms & {
      readonly kind: typeof Modify;
      readonly originalOid: number;
      readonly originalTime?: number;
    });
type CancelLeg = Common & {
  readonly kind: typeof Cancel;
  readonly originalOid: number;
  readonly evidence?: "canceled";
};
type Leg = OrderLeg | CancelLeg;
type Ledger = {
  readonly read: () => Promise<{
    readonly legs: ReadonlyArray<Leg>;
    readonly replace: (next: ReadonlyArray<Leg>) => Promise<boolean>;
  }>;
};
type WireOrder = Record<string, unknown> & {
  oid: number;
  coin: string;
  cloid?: unknown;
  timestamp?: number;
  side: "B" | "A";
  limitPx: string;
  origSz: string;
  sz: string;
  reduceOnly: boolean;
  isTrigger: boolean;
  triggerPx?: string;
  orderType?: string;
  tif?: unknown;
};

const CAP = 64;
const MAX_B = 128 * 1024;
const MAX_R = 2000;
const ENC = new TextEncoder();
const DEC = new TextDecoder("utf-8", { fatal: true });

const REASONS: ReadonlyArray<readonly [HyperliquidRejectReason, string, string]> = [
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
const STATUSES = new Set([
  ..."open,triggered,filled,canceled,rejected,scheduledCancel,internalCancel,positionIncreaseAtOpenInterestCapRejected,positionFlipAtOpenInterestCapRejected,tooAggressiveAtOpenInterestCapRejected,openInterestIncreaseRejected,tooManyOpenOrdersRejected".split(
    ",",
  ),
  ...REASONS.map((r) => r[1]).filter((s) => s !== "OpenInterest"),
  ..."margin,vaultWithdrawal,openInterestCap,selfTrade,reduceOnly,siblingFilled,delisted,liquidated,outcomeSettled"
    .split(",")
    .map((s) => `${s}Canceled`),
]);
const WALLET_MISSING = /User or API Wallet (0x[0-9a-fA-F]{40}) does not exist/;

const err = (c: "unavailable" | "busy" | "unlock-required" | "invalid-input", m: string) =>
  new HyperliquidError(c, m);
function inv(m: string): never {
  throw err("invalid-input", m);
}
const busy = () => err("busy", "busy");
const unavail = () => err("unavailable", "unavailable");
const checkSig = (s: AbortSignal) => {
  if (s.aborted) {
    throw err("unlock-required", "locked");
  }
};
const keyOf = (l: Leg) => `${l.id}/${l.leg}`;
const isStr = (v: unknown): v is string => typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isSide = (v: unknown): v is "B" | "A" => v === "B" || v === "A";
const isDec = (v: unknown): v is string => isDecimal(v) && v.length <= 80;
const isPos = (v: unknown): v is string => isPositiveDecimal(v) && v.length <= 80;
const optStr = (v: unknown) => v === null || v === undefined || isStr(v);
const optUint = (v: unknown) => v === undefined || isNonNegInt(v);
const only = (v: Record<string, unknown>, keys: string) => hasOnlyKeys(v, keys.split(","));
const canon = (v: string) => formatDecimal(parseDecimal(v));
const sameAddr = (v: unknown, m: string) => v === undefined || (isStr(v) && v.toLowerCase() === m);
const owned = (v: Record<string, unknown>, m: string) =>
  sameAddr(v["owner"], m) && sameAddr(v["user"], m);
const ack = (b: unknown) => isRecord(b) && b["status"] === "ok";
const dataOf = (b: unknown) => readRecord(readRecord(readRecord(b)?.["response"])?.["data"]);

const CK = "id,leg,asset,coin,nonce,submitted,deadline,kind";
const OK = `${CK},cloid,side,price,size,reduceOnly,execution,evidence`;
const MK = `${OK},originalOid,originalTime`;
const XK = `${CK},originalOid,evidence`;
const EK = "format,walletId,groupIndex,network,master,legs";

const filledSize = (size: string, { status, remaining }: Evidence) => {
  const empty = !/[1-9]/.test(remaining);
  if ((status === "open" && empty) || (status === "filled" && !empty)) {
    return undefined;
  }
  const f = difference(size, remaining);
  return f.startsWith("-") ? undefined : f;
};

const isExec = (v: unknown): v is Execution =>
  isRecord(v) &&
  ((only(v, "tif") && (v["tif"] === "Gtc" || v["tif"] === "Ioc" || v["tif"] === "Alo")) ||
    (only(v, "triggerPx,isMarket,tpsl") &&
      isPos(v["triggerPx"]) &&
      isBool(v["isMarket"]) &&
      (v["tpsl"] === "tp" || v["tpsl"] === "sl")));

const isLeg = (v: unknown): v is Leg => {
  if (
    !isRecord(v) ||
    !isCloid(v["id"]) ||
    !isNonNegInt(v["leg"]) ||
    v["leg"] >= CAP ||
    !isNonNegInt(v["asset"]) ||
    !isStr(v["coin"]) ||
    v["coin"].length === 0 ||
    v["coin"].length > 128 ||
    !isNonNegInt(v["nonce"]) ||
    !isNonNegInt(v["submitted"]) ||
    !isNonNegInt(v["deadline"])
  ) {
    return false;
  }
  const k = v["kind"];
  if (k === Cancel) {
    return (
      only(v, XK) &&
      isNonNegInt(v["originalOid"]) &&
      (v["evidence"] === undefined || v["evidence"] === "canceled")
    );
  }
  const mod = k === Modify;
  const ev = v["evidence"];
  return (
    (k === Place || mod) &&
    only(v, mod ? MK : OK) &&
    isCloid(v["cloid"]) &&
    isSide(v["side"]) &&
    isPos(v["price"]) &&
    isPos(v["size"]) &&
    isBool(v["reduceOnly"]) &&
    isExec(v["execution"]) &&
    (ev === undefined ||
      (isRecord(ev) &&
        only(ev, "oid,status,remaining") &&
        isNonNegInt(ev["oid"]) &&
        isStr(ev["status"]) &&
        STATUSES.has(ev["status"]) &&
        isDec(ev["remaining"]))) &&
    (!mod || (isNonNegInt(v["originalOid"]) && optUint(v["originalTime"])))
  );
};

const consistent = (legs: ReadonlyArray<Leg>) => {
  const keys = new Set<string>();
  const oids = new Set<number>();
  const cloids = new Set<string>();
  for (const l of legs) {
    const k = keyOf(l);
    if (keys.has(k) || l.deadline < l.submitted) {
      return false;
    }
    keys.add(k);
    if (l.kind !== Cancel) {
      if (l.evidence && filledSize(l.size, l.evidence) === undefined) {
        return false;
      }
      if (l.evidence === undefined) {
        if (cloids.has(l.cloid)) {
          return false;
        }
        cloids.add(l.cloid);
      }
    }
    if (l.kind !== Place && l.evidence === undefined) {
      if (oids.has(l.originalOid)) {
        return false;
      }
      oids.add(l.originalOid);
    }
  }
  return true;
};

const decode = (raw: Uint8Array, g: HyperliquidGroup, net: HyperliquidNetwork, m: string) => {
  if (raw.length > MAX_B) {
    throw unavail();
  }
  const p: unknown = JSON.parse(DEC.decode(raw));
  if (
    !isRecord(p) ||
    !only(p, EK) ||
    p["format"] !== 1 ||
    p["walletId"] !== g.walletId ||
    p["groupIndex"] !== g.groupIndex ||
    p["network"] !== net ||
    !isHex40(p["master"]) ||
    p["master"] !== m ||
    !Array.isArray(p["legs"]) ||
    p["legs"].length > CAP ||
    !p["legs"].every(isLeg) ||
    !consistent(p["legs"])
  ) {
    throw unavail();
  }
  return p["legs"];
};

const openLedger = (
  storage: AppStorage | undefined,
  net: HyperliquidNetwork,
  scope: Scope,
): Ledger => {
  if (!storage) {
    throw unavail();
  }
  const { group: g, master: m, signal } = scope;
  const name = `orders/${net}/${m}`;
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    checkSig(signal);
    try {
      const r = await fn();
      checkSig(signal);
      return r;
    } catch (error) {
      if (error instanceof HyperliquidError) {
        throw error;
      }
      throw signal.aborted || (error instanceof EngineStoreError && error.code === "closed")
        ? err("unlock-required", "locked")
        : unavail();
    }
  };
  return {
    read: async () => {
      const raw = await run(async () => storage.get(g, name));
      const legs = await run(async () => {
        const list = raw === undefined ? [] : decode(raw, g, net, m);
        if (!(await storage.compareExchange(g, name, raw, raw))) {
          throw busy();
        }
        return list;
      });
      return {
        legs,
        replace: async (next) => {
          const bytes =
            next.length === 0
              ? undefined
              : ENC.encode(
                  JSON.stringify({ format: 1, ...g, network: net, master: m, legs: next }),
                );
          if (bytes && bytes.length > MAX_B) {
            throw busy();
          }
          return run(async () => storage.compareExchange(g, name, raw, bytes));
        },
      };
    },
  };
};

const statusesOf = (
  b: unknown,
  count: number,
  type: "order" | "cancel",
): ReadonlyArray<unknown> | undefined => {
  const resp = readRecord(readRecord(b)?.["response"]);
  const s =
    ack(b) && (resp?.["type"] === undefined || resp["type"] === type)
      ? dataOf(b)?.["statuses"]
      : undefined;
  if (!Array.isArray(s)) {
    return undefined;
  }
  const onlyItem: unknown = s[0];
  return s.length === 1 && count > 1 && isRecord(onlyItem) && isStr(onlyItem["error"])
    ? Array.from({ length: count }, () => onlyItem)
    : s.length === count
      ? s
      : undefined;
};

const orderOut = (
  e: unknown,
  leg: OrderLeg,
  master: string,
): HyperliquidOrderOutcome | undefined => {
  const { cloid } = leg;
  if (e === "waitingForFill" || e === "waitingForTrigger") {
    return { kind: "resting", cloid };
  }
  if (!isRecord(e)) {
    return undefined;
  }
  const { resting, filled, error } = e;
  if (isRecord(resting)) {
    const oid = readNumber(resting["oid"]);
    const echoCloid = readString(resting["cloid"]);
    return oid === undefined ||
      !isNonNegInt(oid) ||
      !owned(resting, master) ||
      (echoCloid !== undefined && echoCloid.toLowerCase() !== cloid)
      ? undefined
      : { kind: "resting", oid, cloid };
  }
  if (isRecord(filled)) {
    const totalSz = readString(filled["totalSz"]);
    const avgPx = readString(filled["avgPx"]);
    const oid = readNumber(filled["oid"]);
    const echoCloid = readString(filled["cloid"]);
    return totalSz !== undefined &&
      avgPx !== undefined &&
      isDec(totalSz) &&
      !difference(leg.size, totalSz).startsWith("-") &&
      (oid === undefined || isNonNegInt(oid)) &&
      owned(filled, master) &&
      (echoCloid === undefined || echoCloid.toLowerCase() === cloid)
      ? { kind: "filled", oid, cloid, totalSz, avgPx }
      : undefined;
  }
  const msg = readString(error);
  return msg === undefined
    ? undefined
    : {
        kind: "rejected",
        cloid,
        reason: REASONS.find((r) => msg.includes(r[2]))?.[0] ?? "other",
        message: msg,
      };
};

const isRef = (
  v: unknown,
): v is Record<string, unknown> & {
  oid: number;
  coin: string;
  cloid?: unknown;
  timestamp?: number;
} =>
  isRecord(v) &&
  isNonNegInt(v["oid"]) &&
  isStr(v["coin"]) &&
  optStr(v["cloid"]) &&
  optUint(v["timestamp"]);
const isOrder = (v: unknown): v is WireOrder =>
  isRef(v) &&
  isSide(v["side"]) &&
  isDec(v["limitPx"]) &&
  isDec(v["origSz"]) &&
  isDec(v["sz"]) &&
  isBool(v["reduceOnly"]) &&
  isBool(v["isTrigger"]) &&
  (v["triggerPx"] === undefined || isDec(v["triggerPx"])) &&
  (v["orderType"] === undefined || isStr(v["orderType"])) &&
  optStr(v["tif"]);
const parseStatus = (data: unknown, m?: string) => {
  const d = orderDetail(data);
  const o = readRecord(d?.["order"]);
  return isRecord(data) &&
    d &&
    o &&
    isStr(d["status"]) &&
    STATUSES.has(d["status"]) &&
    (m === undefined || (owned(data, m) && owned(d, m) && owned(o, m)))
    ? { status: d["status"], order: o, outer: data, inner: d }
    : undefined;
};

export async function original(
  account: HyperliquidAccount,
  scope: Scope,
  coin: string,
  oid: number | string,
): Promise<{ oid: number; cloid: string; timestamp: number | undefined }> {
  const byStr = isStr(oid);
  if (byStr ? !isCloid(oid) : !isNonNegInt(oid)) {
    inv(byStr ? "not a cloid" : "invalid oid");
  }
  const { master: user, signal } = scope;
  const lookup = async (key: number | string) => {
    const p = parseStatus(await account.orderStatus({ user, oid: key }));
    checkSig(signal);
    const ref = p && isRef(p.order) ? p.order : undefined;
    if (!p || !ref || (p.status !== "open" && !(p.status === "canceled" && isStr(key)))) {
      inv(`order ${oid} is not open`);
    }
    const rawCloid = typeof ref.cloid === "string" ? ref.cloid.toLowerCase() : undefined;
    if (rawCloid === undefined || rawCloid.length === 0 || !isCloid(rawCloid)) {
      inv(`order ${oid} has a malformed cloid`);
    }
    const cloid = rawCloid;
    if (
      !owned(p.outer, user) ||
      !owned(p.inner, user) ||
      !owned(p.order, user) ||
      ref.coin !== coin ||
      (byStr && cloid !== oid) ||
      (typeof key === "number" && ref.oid !== key)
    ) {
      inv("unbound order identity");
    }
    return { oid: ref.oid, cloid, status: p.status, timestamp: ref.timestamp };
  };
  let found = await lookup(oid);
  if (found.status === "canceled") {
    const rows = await account.openOrders({ user });
    checkSig(signal);
    const open =
      Array.isArray(rows) && rows.length <= MAX_R
        ? rows.filter(
            (r) =>
              isRef(r) &&
              owned(r, user) &&
              r.coin === coin &&
              typeof r.cloid === "string" &&
              r.cloid.toLowerCase() === oid,
          )
        : [];
    const [cur] = open;
    if (!cur || open.length !== 1 || !isRef(cur) || cur.oid === found.oid) {
      inv("no unique open order");
    }
    found = await lookup(cur.oid);
  }
  return { oid: found.oid, cloid: found.cloid, timestamp: found.timestamp };
}

const matches = (o: WireOrder, leg: OrderLeg, m: string) =>
  owned(o, m) &&
  typeof o.cloid === "string" &&
  o.cloid.toLowerCase() === leg.cloid &&
  o.coin === leg.coin &&
  o.side === leg.side &&
  o.reduceOnly === leg.reduceOnly &&
  canon(o.limitPx) === leg.price &&
  canon(o.origSz) === leg.size &&
  (leg.kind !== Modify ||
    (o.oid !== leg.originalOid &&
      o.timestamp !== undefined &&
      (leg.originalTime === undefined || o.timestamp > leg.originalTime) &&
      o.timestamp >= leg.submitted - MAX_SKEW_MS &&
      o.timestamp <= leg.deadline + MAX_SKEW_MS)) &&
  ("tif" in leg.execution
    ? !o.isTrigger && o.tif === leg.execution.tif
    : o.isTrigger &&
      o.triggerPx !== undefined &&
      canon(o.triggerPx) === leg.execution.triggerPx &&
      o.orderType ===
        `${leg.execution.tpsl === "tp" ? "Take Profit" : "Stop"} ${leg.execution.isMarket ? "Market" : "Limit"}`);

async function replacement(transport: IRequestTransport, scope: Scope, leg: OrderLeg) {
  const { master: user, signal } = scope;
  const openRaw = await info({ transport }, "frontendOpenOrders", { user }, signal);
  checkSig(signal);
  const histRaw = await info({ transport }, "historicalOrders", { user }, signal);
  if (
    !Array.isArray(openRaw) ||
    openRaw.length > MAX_R ||
    !Array.isArray(histRaw) ||
    histRaw.length > MAX_R ||
    !openRaw.every(isOrder)
  ) {
    return undefined;
  }
  const past: Array<{ outer: Record<string, unknown>; order: WireOrder }> = [];
  for (const r of histRaw) {
    if (!isRecord(r) || !isOrder(r.order)) {
      return undefined;
    }
    past.push({ outer: r, order: r.order });
  }
  const all = [...openRaw, ...past.map((p) => p.order)];
  const cand = all.find((o) => matches(o, leg, user));
  return cand &&
    !past.some((p) => p.order.oid === cand.oid && !owned(p.outer, user)) &&
    all.every((o) => (o.oid === cand.oid) === matches(o, leg, user))
    ? cand.oid
    : undefined;
}

async function confirmsFill(
  transport: IRequestTransport,
  scope: Scope,
  o: WireOrder,
  filled: string,
) {
  const rows = await info({ transport }, "userFills", { user: scope.master }, scope.signal);
  if (!Array.isArray(rows) || rows.length > MAX_R) {
    return false;
  }
  const seen = new Map<number, string>();
  let rem = filled;
  for (const f of rows) {
    if (
      !isRecord(f) ||
      !isNonNegInt(f.oid) ||
      !isNonNegInt(f.tid) ||
      !isStr(f.coin) ||
      !isSide(f.side) ||
      !isDec(f.sz)
    ) {
      return false;
    }
    if (f.oid !== o.oid) {
      continue;
    }
    if (!owned(f, scope.master) || f.coin !== o.coin || f.side !== o.side) {
      return false;
    }
    const sz = canon(f.sz);
    const prev = seen.get(f.tid);
    if (prev !== undefined && prev !== sz) {
      return false;
    }
    if (prev === undefined) {
      rem = difference(rem, sz);
      seen.set(f.tid, sz);
    }
  }
  return rem === "0";
}

async function probe(transport: IRequestTransport, scope: Scope, leg: Leg): Promise<Leg> {
  if (leg.evidence !== undefined || scope.signal.aborted) {
    return leg;
  }
  const { master: user, signal } = scope;
  try {
    const oid =
      leg.kind === Place
        ? leg.cloid
        : leg.kind === Cancel
          ? leg.originalOid
          : await replacement(transport, scope, leg);
    if (oid === undefined || signal.aborted) {
      return leg;
    }
    const p = parseStatus(await info({ transport }, "orderStatus", { user, oid }, signal), user);
    if (!p) {
      return leg;
    }
    if (leg.kind === Cancel) {
      return isRef(p.order) &&
        p.status === "canceled" &&
        p.order.coin === leg.coin &&
        p.order.oid === leg.originalOid
        ? { ...leg, evidence: "canceled" }
        : leg;
    }
    if (
      !isOrder(p.order) ||
      (typeof oid === "number" && p.order.oid !== oid) ||
      !matches(p.order, leg, user)
    ) {
      return leg;
    }
    const evidence = { oid: p.order.oid, status: p.status, remaining: p.order.sz };
    const filled = filledSize(leg.size, evidence);
    if (
      filled === undefined ||
      (leg.kind === Modify &&
        filled !== "0" &&
        (checkSig(signal), !(await confirmsFill(transport, scope, p.order, filled))))
    ) {
      return leg;
    }
    return { ...leg, evidence };
  } catch {
    return leg;
  }
}

const outcomeOf = ({ cloid, evidence, size }: OrderLeg): HyperliquidOrderOutcome => {
  if (!evidence) {
    return { kind: "unknown", cloid };
  }
  const filled = difference(size, evidence.remaining);
  return evidence.status === "open" || evidence.status === "triggered"
    ? { kind: "resting", oid: evidence.oid, cloid, ...(filled === "0" ? {} : { filledSz: filled }) }
    : filled === "0"
      ? {
          kind: "rejected",
          cloid,
          reason: evidence.status.includes("OpenInterest")
            ? "open-interest-cap"
            : (REASONS.find((r) => evidence.status === r[1])?.[0] ?? "other"),
          message: evidence.status,
        }
      : { kind: "filled", oid: evidence.oid, cloid, totalSz: filled };
};

const report = (r: Leg): HyperliquidRecovery =>
  r.kind === Cancel
    ? {
        kind: r.kind,
        id: r.id,
        leg: r.leg,
        originalOid: r.originalOid,
        outcome: { kind: r.evidence ? "cancelled" : "unknown" },
      }
    : r.kind === Place
      ? { kind: r.kind, id: r.id, leg: r.leg, cloid: r.cloid, outcome: outcomeOf(r) }
      : {
          kind: r.kind,
          id: r.id,
          leg: r.leg,
          cloid: r.cloid,
          originalOid: r.originalOid,
          outcome: outcomeOf(r),
        };

type Observer = {
  readonly scope: Scope;
  readonly ledger: Ledger;
  readonly leg: Leg;
  readonly until: number;
  reading: boolean;
};
export type ExchangeImpl = {
  readonly order: (
    scope: Submission,
    action: HyperliquidL1Action,
  ) => Promise<ReadonlyArray<HyperliquidOrderOutcome>>;
  readonly cancel: (
    scope: Submission,
    action: HyperliquidL1Action,
  ) => Promise<ReadonlyArray<HyperliquidCancelOutcome>>;
  readonly action: (
    scope: Submission,
    action: HyperliquidL1Action,
  ) => Promise<HyperliquidActionOutcome>;
  readonly recover: (scope: Scope) => Promise<ReadonlyArray<HyperliquidRecovery>>;
  readonly sighted: (user: string, frame: unknown) => void;
  readonly reset: () => void;
};

export function createHyperliquidExchangeImpl(
  options: {
    readonly wallet: Wallet;
    readonly transport: IRequestTransport;
    readonly clock: HyperliquidClock;
    readonly markets: HyperliquidMarkets;
    readonly registry: HyperliquidAgentRegistry;
    readonly network: HyperliquidNetwork;
    readonly storage: AppStorage | undefined;
    readonly random: (length: number) => Uint8Array;
    readonly coin: (asset: number) => string;
    readonly now: () => number;
    readonly setTimer: SetTimer;
  },
  listeners: Set<(correction: HyperliquidOutcomeCorrection) => void>,
  checkScope: (scope: Submission) => void,
): ExchangeImpl {
  const obs = new Map<string, Observer>();
  let cancel: (() => void) | undefined;
  const alive = (s: Submission) => {
    checkSig(s.signal);
    checkScope(s);
  };
  const forget = (r: Leg) => {
    obs.delete(keyOf(r));
    if (obs.size === 0) {
      cancel?.();
      cancel = undefined;
    }
  };
  const late = async (e: Observer) => {
    const key = keyOf(e.leg);
    if (e.reading || e.scope.signal.aborted) {
      return;
    }
    if (options.now() >= e.until) {
      forget(e.leg);
      return;
    }
    e.reading = true;
    try {
      const { legs, replace } = await e.ledger.read();
      const cur = legs.find((r) => keyOf(r) === key);
      if (!cur || cur.evidence !== undefined) {
        forget(e.leg);
        return;
      }
      const ans = await probe(options.transport, e.scope, cur);
      if (
        ans.evidence === undefined ||
        options.now() >= e.until ||
        obs.get(key) !== e ||
        !(await replace(legs.map((r) => (r === cur ? ans : r))))
      ) {
        return;
      }
      forget(e.leg);
      if (ans.kind !== Cancel && !e.scope.signal.aborted) {
        const c = { group: e.scope.group, cloid: ans.cloid, outcome: outcomeOf(ans) };
        for (const l of listeners) {
          l(c);
        }
      }
    } catch {
      if (options.now() >= e.until) {
        forget(e.leg);
      }
    } finally {
      e.reading = false;
    }
  };
  const schedule = () => {
    if (cancel !== undefined || obs.size === 0) {
      return;
    }
    const stop = options.setTimer(10_000, () => {
      void (async () => {
        for (const e of obs.values()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one venue probe at a time.
          await late(e);
        }
        if (cancel === stop) {
          cancel = undefined;
          schedule();
        }
      })();
    });
    cancel = stop;
  };
  const immediate = async (scope: Scope, leg: OrderLeg): Promise<HyperliquidOrderOutcome> => {
    const until = leg.deadline + MAX_SKEW_MS + 2000;
    while (!scope.signal.aborted && options.now() <= until) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- bounded sequential status reads.
      const ans = await probe(options.transport, scope, leg);
      if (ans.kind !== Cancel && ans.evidence && !scope.signal.aborted) {
        return outcomeOf(ans);
      }
      if (!scope.signal.aborted && options.now() <= until) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- poll at most once per second.
        await new Promise<void>((resolve) => {
          const done = () => {
            stop();
            scope.signal.removeEventListener("abort", done);
            resolve();
          };
          const stop = options.setTimer(1000, done);
          scope.signal.addEventListener("abort", done, { once: true });
        });
      }
    }
    return { kind: "unknown", cloid: leg.cloid };
  };
  const execute = async (scope: Submission, action: HyperliquidL1Action) => {
    alive(scope);
    const { agent, signal } = scope;
    const nonce = options.clock.nextNonce(agent.address);
    const submitted = options.now();
    const expiresAfter = submitted + 15_000;
    const t = action.type;
    const ledger =
      t === "order" || t === "modify" || t === "batchModify" || t === "cancel"
        ? openLedger(options.storage, options.network, scope)
        : undefined;
    let legs: Leg[] = [];
    let commit: (() => Promise<void>) | undefined;
    if (ledger) {
      const id = `0x${hex(options.random(16))}`;
      const base = (a: number, leg: number) => ({
        id,
        leg,
        nonce,
        submitted,
        deadline: expiresAfter,
        asset: a,
        coin: options.coin(a),
      });
      const check = (v: unknown): Leg => (isLeg(v) ? v : inv("bad order"));
      const orderLeg = (w: HyperliquidL1Order, leg: number, oid?: number | string) =>
        check({
          ...base(w.a, leg),
          cloid: w.c,
          side: w.b ? "B" : "A",
          price: w.p,
          size: w.s,
          reduceOnly: w.r,
          execution: "limit" in w.t ? w.t.limit : w.t.trigger,
          ...(oid === undefined
            ? { kind: Place }
            : {
                kind: Modify,
                originalOid: oid,
                ...(scope.originalTimes?.[leg] === undefined
                  ? {}
                  : { originalTime: scope.originalTimes[leg] }),
              }),
        });
      if (t === "order") {
        legs = action.orders.map((w, i) => orderLeg(w, i));
      } else if (t === "modify") {
        legs = [orderLeg(action.order, 0, action.oid)];
      } else if (t === "batchModify") {
        legs = action.modifies.map((m, i) => orderLeg(m.order, i, m.oid));
      } else {
        if (action.type !== "cancel" || action.cancels.length > CAP) {
          throw busy();
        }
        legs = action.cancels.map(({ a, o }, i) =>
          check({ ...base(a, i), kind: Cancel, originalOid: o }),
        );
      }
      const snap = await ledger.read();
      let overflow = snap.legs.length + legs.length - CAP;
      const kept =
        overflow > 0
          ? snap.legs.filter((l) => {
              if (overflow > 0 && l.evidence !== undefined) {
                overflow -= 1;
                return false;
              }
              return true;
            })
          : snap.legs;
      const next = [...kept, ...legs];
      if (next.length > CAP || !consistent(next) || snap.legs.some((l) => l.id === id)) {
        throw busy();
      }
      commit = async () => {
        if (!(await snap.replace(next))) {
          throw busy();
        }
      };
    }
    alive(scope);
    let bytes: Uint8Array;
    try {
      bytes = await sessions(options.wallet).sign({
        scheme: "hyperliquid-l1-agent",
        address: agent.address,
        params: { action, nonce, expiresAfter },
      });
    } catch (error) {
      const f = sessionError(
        error,
        error instanceof WalletError && options.now() < agent.validUntil,
      );
      if (f.category === "reauthorization-required") {
        options.registry.markRejected(agent.address);
      }
      throw f;
    }
    const signature = signatureOf(bytes);
    alive(scope);
    await commit?.();
    alive(scope);
    const finish = async (
      answers: ReadonlyArray<
        HyperliquidOrderOutcome | HyperliquidCancelOutcome | HyperliquidActionOutcome
      >,
    ) => {
      if (!ledger || signal.aborted) {
        return !signal.aborted;
      }
      const done = new Set(legs.filter((l) => answers[l.leg]?.kind !== "unknown").map(keyOf));
      let settled = done.size === 0;
      if (!settled) {
        try {
          const snap = await ledger.read();
          const pending = snap.legs.filter((r) => !done.has(keyOf(r)));
          settled =
            pending.length + done.size === snap.legs.length && (await snap.replace(pending));
        } catch {
          settled = false;
        }
      }
      for (const l of legs) {
        if (answers.length > 0 && (!settled || !done.has(keyOf(l)))) {
          obs.set(keyOf(l), {
            scope,
            ledger,
            leg: l,
            until: options.now() + 600_000,
            reading: false,
          });
          schedule();
        }
      }
      return settled;
    };
    let body: unknown;
    try {
      body = await options.transport.request(
        "exchange",
        { action, nonce, signature, expiresAfter },
        signal,
      );
    } catch (error) {
      if (!(error instanceof HyperliquidError)) {
        throw error;
      }
    }
    if (isRecord(body) && body["status"] === "err" && isStr(body["response"])) {
      const msg = body["response"];
      await finish([]);
      if (
        msg.includes("Must deposit before performing actions") ||
        WALLET_MISSING.exec(msg)?.[1]?.toLowerCase() === agent.address.toLowerCase()
      ) {
        if (!signal.aborted) {
          options.registry.markRejected(agent.address);
        }
        throw new HyperliquidError("reauthorization-required", msg);
      }
      throw new HyperliquidError("rejected", msg);
    }
    return { legs, body, finish };
  };
  return {
    order: async (scope, action) => {
      const { body, legs, finish } = await execute(scope, action);
      const entries = statusesOf(body, legs.length, "order");
      const answers = await Promise.all(
        legs.map(async (leg) =>
          leg.kind === Cancel
            ? inv("not an order")
            : (orderOut(entries?.[leg.leg], leg, scope.master) ??
              (leg.kind === Place
                ? immediate(scope, leg)
                : { kind: "unknown" as const, cloid: leg.cloid })),
        ),
      );
      return (await finish(answers))
        ? answers
        : answers.map(({ cloid }) => ({ kind: "unknown" as const, cloid }));
    },
    cancel: async (scope, action) => {
      const { body, finish } = await execute(scope, action);
      const count =
        action.type === "cancel" || action.type === "cancelByCloid" ? action.cancels.length : 0;
      const entries = statusesOf(body, count, "cancel");
      const answers: HyperliquidCancelOutcome[] = Array.from({ length: count }, (_, i) => {
        const e = entries?.[i];
        if (e === "success") {
          return { kind: "cancelled" };
        }
        const message = isRecord(e) ? readString(e["error"]) : undefined;
        return message === undefined ? { kind: "unknown" } : { kind: "rejected", message };
      });
      return (await finish(answers)) ? answers : answers.map(() => ({ kind: "unknown" as const }));
    },
    action: async (scope, action) => {
      const { body, finish } = await execute(scope, action);
      if (action.type === "modify") {
        const ans: HyperliquidActionOutcome = { kind: ack(body) ? "ok" : "unknown" };
        return (await finish([ans])) ? ans : { kind: "unknown" };
      }
      if (!ack(body)) {
        return { kind: "unknown" };
      }
      const st = readRecord(dataOf(body)?.["status"]);
      const msg = readString(st?.["error"]);
      if (msg !== undefined) {
        throw new HyperliquidError("rejected", msg);
      }
      const twapId = readNumber(readRecord(st?.["running"])?.["twapId"]);
      return twapId === undefined ? { kind: "ok" } : { kind: "ok", twapId };
    },
    recover: async (scope) => {
      const ledger = openLedger(options.storage, options.network, scope);
      const { legs, replace } = await ledger.read();
      const answers: Leg[] = [];
      for (const l of legs) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- recovery has no polling or fan-out.
        answers.push(await probe(options.transport, scope, l));
      }
      checkSig(scope.signal);
      const pending = answers.filter((r) => r.evidence === undefined);
      if (pending.length !== answers.length && !(await replace(pending))) {
        const current = await ledger.read();
        if (current.legs.length === 0) {
          return [];
        }
        throw busy();
      }
      for (const r of answers) {
        if (r.evidence !== undefined) {
          forget(r);
        }
      }
      return answers.map(report);
    },
    sighted: (user, frame) => {
      const items = isRecord(frame)
        ? "orders" in frame
          ? frame["orders"]
          : "fills" in frame
            ? frame["fills"]
            : undefined
        : undefined;
      if (!Array.isArray(items)) {
        return;
      }
      const cloids = new Set<string>();
      const oids = new Set<number>();
      for (const item of items.slice(0, MAX_R)) {
        if (isRecord(item)) {
          if (isStr(item["cloid"])) {
            cloids.add(item["cloid"].toLowerCase());
          }
          if (typeof item["oid"] === "number") {
            oids.add(item["oid"]);
          }
        }
      }
      for (const e of obs.values()) {
        if (
          e.scope.master === user.toLowerCase() &&
          (e.leg.kind === Cancel ? oids.has(e.leg.originalOid) : cloids.has(e.leg.cloid))
        ) {
          void late(e);
        }
      }
    },
    reset: () => {
      cancel?.();
      cancel = undefined;
      obs.clear();
    },
  };
}

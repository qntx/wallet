import type {
  ISubscription,
  ISubscriptionTransport,
  TransportError,
  IRequestTransport,
} from "@nktkas/hyperliquid";
import type * as Info from "@nktkas/hyperliquid/api/info";
import type {
  CandleEvent,
  ClearinghouseStateEvent,
  L2BookEvent,
  OpenOrdersEvent,
  SpotStateEvent,
  TradesEvent,
  UserFillsEvent,
} from "@nktkas/hyperliquid/api/subscription";

import { WalletError } from "@qntx/wallet";

import { RequestEndedError } from "../spi.ts";
import type { AppGroup, AppRequests, SetTimer } from "../spi.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError, SESSION_ERRORS } from "./errors.ts";

function venue(testnet: boolean, tokenMessenger: string, usdc: string, forwarder: string) {
  const id = testnet ? 421614 : 42161;
  const host = testnet ? "api.hyperliquid-testnet.xyz" : "api.hyperliquid.xyz";
  const caip = `eip155:${id}`;
  return {
    id,
    caip,
    signatureChainId: `0x${id.toString(16)}`,
    http: `https://${host}`,
    ws: `wss://${host}/ws`,
    fees: `https://iris-api${testnet ? "-sandbox" : ""}.circle.com/v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true`,
    deposit: {
      tokenMessenger,
      usdc,
      forwarder,
      network: caip,
      destinationDomain: 19,
      minFinalityThreshold: 1000,
      dex: "perps" as const,
    },
  };
}
export const networks = {
  Mainnet: venue(
    false,
    "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
    "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    "0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757",
  ),
  Testnet: venue(
    true,
    "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
    "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
    "0x02e39ECb8368b41bF68FF99ff351aC9864e5E2a2",
  ),
};

export function unavailable(message: string): never {
  throw new HyperliquidError("unavailable", message);
}

export const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** The kernel emits r‖s‖v with v already 27/28. */
export function signatureOf(bytes: Uint8Array): { r: string; s: string; v: number } {
  if (bytes.length !== 65) {
    unavailable("malformed signature");
  }
  const data = hex(bytes);
  return { r: `0x${data.slice(0, 64)}`, s: `0x${data.slice(64, 128)}`, v: bytes[64] ?? 27 };
}

export const sameGroup = (a: AppGroup, b: AppGroup): boolean =>
  a.walletId === b.walletId && a.groupIndex === b.groupIndex;
export function watch<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export const groupKey = (group: AppGroup): string => `${group.walletId}/${group.groupIndex}`;

export const accountRef = ({ walletId, groupIndex }: AppGroup) =>
  ({ kind: "hd", walletId, groupIndex, template: "evm.bip44" }) as const;

export async function assertClock({
  clock,
  markets,
}: {
  clock: HyperliquidClock;
  markets: { readonly mids: () => Promise<unknown> };
}): Promise<void> {
  if (clock.skew() === undefined) {
    await markets.mids();
  }
  clock.assertSkew();
}

export const sleep = async (timer: SetTimer, ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    timer(ms, resolve);
  });

/** One read per second until the venue confirms an approval or resolves a cloid. */
export async function pollUntil<T>(
  { now, setTimer }: { now: () => number; setTimer: SetTimer },
  check: () => Promise<T | undefined>,
  deadline = now() + 30000,
): Promise<T | undefined> {
  while (now() <= deadline) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one outstanding read per poll.
    const result = await check();
    if (result !== undefined && result !== false) {
      return result;
    }
    if (now() <= deadline) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- venue convergence cadence.
      await sleep(setTimer, 1000);
    }
  }
  return undefined;
}

export function sessionError(error: unknown, signingBeforeExpiry = false): HyperliquidError {
  const code = error instanceof WalletError ? error.code : undefined;
  // Before expiry a rejected nonce or malformed action must not invalidate the key.
  if (signingBeforeExpiry && code === "invalid-input") {
    return new HyperliquidError(code, "kernel rejected", error);
  }
  const mapped = code && SESSION_ERRORS[code];
  return new HyperliquidError(...(mapped ?? (["unavailable", "session failed"] as const)), error);
}

/** The signed operation, not the current state of the order. */
export const HyperliquidRecoveryKind = {
  Place: "place",
  Modify: "modify",
  Cancel: "cancel",
} as const;
/** Discriminant shared by the three recovery variants. */
export type HyperliquidRecoveryKind =
  (typeof HyperliquidRecoveryKind)[keyof typeof HyperliquidRecoveryKind];

/** Never retry a signed POST. A transport failure leaves the action uncertain. */
export async function post(
  transport: IRequestTransport,
  body: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  let reply: unknown;
  try {
    reply = await transport.request("exchange", body, signal);
  } catch {
    return undefined;
  }
  const response = readRecord(reply) ?? {};
  if (response["status"] === "err") {
    throw new HyperliquidError("rejected", readString(response["response"]) ?? "rejected");
  }
  return response;
}

type PendingOutcome =
  | { readonly kind: "ok"; readonly twapId?: number }
  | { readonly kind: "unknown" };

export function trackPending(
  requests: AppRequests,
  { id }: { id: string },
  finish: (
    result: Awaited<ReturnType<AppRequests["outcome"]>>,
  ) => PendingOutcome | Promise<PendingOutcome>,
): { requestId: string; outcome: Promise<PendingOutcome> } {
  const outcome = (async () => {
    try {
      return await finish(await requests.outcome(id));
    } catch (error) {
      if (error instanceof RequestEndedError) {
        throw new HyperliquidError("approval-rejected", `the request was ${error.stage}`, error);
      }
      throw error;
    }
  })();
  // Approval can end before the caller starts awaiting the original promise.
  void Promise.allSettled([outcome]);
  return { requestId: id, outcome };
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const readRecord = (v: unknown): Record<string, unknown> | undefined =>
  isRecord(v) ? v : undefined;

/** Both numeric modifies and cloid reconciliation read the nested orderStatus envelope. */
export function orderDetail(v: unknown): Record<string, unknown> | undefined {
  return isRecord(v) && v["status"] === "order" ? readRecord(v["order"]) : undefined;
}
export const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const isDecimal = (v: unknown): v is string =>
  typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v);
export const isPositiveDecimal = (v: unknown): v is string => isDecimal(v) && /[1-9]/.test(v);
export const isHex40 = (v: unknown): v is string =>
  typeof v === "string" && /^0x[\da-fA-F]{40}$/.test(v);
export const isCloid = (v: unknown): v is string =>
  typeof v === "string" && /^0x[\da-f]{32}$/.test(v);
export const hasOnlyKeys = (v: Record<string, unknown>, keys: ReadonlyArray<string>): boolean =>
  Object.keys(v).every((key) => keys.includes(key));
export const readString = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;
export const readNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

export function invalid(message = "bad input"): never {
  throw new HyperliquidError("invalid-input", message);
}

const uint = (v: unknown) => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return isNonNegInt(n) ? n : invalid();
};
export const address = (v: unknown): string => {
  const lower = readString(v)?.toLowerCase();
  return isHex40(lower) ? lower : invalid();
};
const flag = (v: unknown) => (v === undefined || typeof v === "boolean" ? v : invalid());
const nullableTime = (v: unknown) => (v === undefined || v === null ? v : uint(v));
const hour = 60,
  day = 24 * hour;
const minutes: Record<string, number> = {
  "1m": 1,
  "3m": 3,
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": hour,
  "2h": 2 * hour,
  "4h": 4 * hour,
  "8h": 8 * hour,
  "12h": 12 * hour,
  "1d": day,
  "3d": 3 * day,
  "1w": 7 * day,
  "1M": 30 * day,
};
export const intervalMs = (v: unknown): number => {
  const value = typeof v === "string" && minutes[v];
  return typeof value === "number" ? value * 60000 : invalid();
};
const coin = { coin: (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : invalid()) };
const candle = {
  ...coin,
  interval: (v: unknown) => {
    intervalMs(v);
    return v;
  },
};
const mantissa = (v: unknown) =>
  v === undefined || v === null || v === 2 || v === 5 ? v : invalid();
const book = {
  ...coin,
  nSigFigs: (v: unknown) => (v === 3 || v === 4 ? v : mantissa(v)),
  mantissa,
};
const user = { user: address };
const dex = { dex: (v: unknown) => (v === undefined || typeof v === "string" ? v : invalid()) };
const account = { ...user, ...dex };
const fills = { ...user, aggregateByTime: flag };
const windowFields = { startTime: uint, endTime: nullableTime };
const timed = { ...user, startTime: nullableTime, endTime: nullableTime };
const reads = {
  metaAndAssetCtxs: dex,
  allMids: dex,
  spotMetaAndAssetCtxs: {},
  predictedFundings: {},
  l2Book: book,
  candleSnapshot: { ...candle, ...windowFields },
  recentTrades: coin,
  fundingHistory: { ...coin, ...windowFields },
  clearinghouseState: account,
  frontendOpenOrders: account,
  userFills: fills,
  userFunding: timed,
  userNonFundingLedgerUpdates: timed,
  orderStatus: { ...user, oid: (v: unknown) => (isCloid(v) ? v : uint(v)) },
  maxBuilderFee: { ...user, builder: address },
  extraAgents: user,
  historicalOrders: user,
  portfolio: user,
  spotClearinghouseState: user,
  userFees: user,
  userRateLimit: user,
  userRole: user,
};

// Project only the declared fields, as the SDK does. A missing required field still runs its parser.
function fields(schema: Record<string, (v: unknown) => unknown>, params: unknown) {
  if (!isRecord(params)) {
    invalid();
  }
  const out: Record<string, unknown> = {};
  for (const [key, parse] of Object.entries(schema)) {
    const v = parse(params[key]);
    if (v !== undefined) {
      out[key] = v;
    }
  }
  return out;
}

type ReadType = keyof typeof reads;
type ResponseOf<K extends ReadType> = Awaited<ReturnType<(typeof Info)[K]>>;

export async function info<K extends ReadType>(
  { transport }: Info.InfoConfig,
  type: K,
  params: unknown = {},
  signal?: AbortSignal,
): Promise<ResponseOf<K>> {
  const args = fields(reads[type], params);
  return transport.request<ResponseOf<K>>(
    "info",
    type === "candleSnapshot" ? { type, req: args } : { type, ...args },
    signal,
  );
}

export type Events = {
  candle: CandleEvent;
  trades: TradesEvent;
  l2Book: L2BookEvent;
  clearinghouseState: ClearinghouseStateEvent;
  openOrders: OpenOrdersEvent;
  spotState: SpotStateEvent;
  userFills: UserFillsEvent;
};
const channels = {
  candle,
  trades: coin,
  l2Book: { ...book, fast: flag },
  clearinghouseState: account,
  openOrders: account,
  spotState: { ...user, ignorePortfolioMargin: flag },
  userFills: fills,
};

export async function subscribe<K extends keyof Events>(
  transport: ISubscriptionTransport,
  type: K,
  params: unknown,
  listener: (event: Events[K]) => void,
  onError?: (error: TransportError) => void,
): Promise<ISubscription> {
  const schema = channels[type];
  const args = fields(schema, params);
  if (schema === account) {
    args["dex"] ??= "";
  }
  if (type === "l2Book") {
    args["nSigFigs"] ??= null;
    args["mantissa"] ??= null;
  }
  if (type === "userFills") {
    args["aggregateByTime"] ??= false;
  }

  return transport.subscribe<Events[K]>(
    type,
    { type, ...args },
    ({ detail }) => {
      const event: unknown = type === "trades" ? Array.isArray(detail) && detail[0] : detail;
      if (!isRecord(event)) {
        return;
      }
      const matches =
        type === "candle"
          ? event["s"] === args["coin"] && event["i"] === args["interval"]
          : "coin" in schema
            ? event["coin"] === args["coin"]
            : event["user"] === args["user"] &&
              (schema !== account || event["dex"] === args["dex"]);
      if (matches) {
        listener(detail);
      }
    },
    onError ? { onError } : undefined,
  );
}

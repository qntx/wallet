import type { ISubscription, ISubscriptionTransport, TransportError } from "@nktkas/hyperliquid";
import type { InfoConfig } from "@nktkas/hyperliquid/api/info";
import type {
  CandleEvent,
  ClearinghouseStateEvent,
  L2BookEvent,
  OpenOrdersEvent,
  SpotStateEvent,
  TradesEvent,
  UserFillsEvent,
} from "@nktkas/hyperliquid/api/subscription";

import { RequestEndedError } from "../spi.ts";
import type { AppRequests, SetTimer } from "../spi.ts";
import type { HyperliquidGroup } from "./agents.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidActionOutcome } from "./exchange.ts";
import type { HyperliquidMarkets } from "./markets.ts";

export const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** The kernel emits r‖s‖v with v already 27/28. */
export function signatureOf(bytes: Uint8Array): { r: string; s: string; v: number } {
  if (bytes.length !== 65) {
    throw new HyperliquidError("unavailable", "malformed signature");
  }
  const data = hex(bytes);
  return { r: `0x${data.slice(0, 64)}`, s: `0x${data.slice(64, 128)}`, v: bytes[64] ?? 27 };
}

export const accountRef = ({ walletId, groupIndex }: HyperliquidGroup) =>
  ({ kind: "hd", walletId, groupIndex, template: "evm.bip44" }) as const;

export async function assertClock({
  clock,
  markets,
}: {
  clock: HyperliquidClock;
  markets: HyperliquidMarkets;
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

export function trackPending(
  requests: AppRequests,
  { id }: { id: string },
  finish: (
    result: Awaited<ReturnType<AppRequests["outcome"]>>,
  ) => HyperliquidActionOutcome | Promise<HyperliquidActionOutcome>,
): { requestId: string; outcome: Promise<HyperliquidActionOutcome> } {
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
const optional = (parse: (v: unknown) => unknown) => (v: unknown) =>
  v === undefined ? v : parse(v);
const flag = optional((v) => (typeof v === "boolean" ? v : invalid()));
const nullableTime = optional((v) => (v === null ? v : uint(v)));
const minutes: Record<string, number> = { m: 1, h: 60, d: 1440, w: 10080, M: 43200 };
export const intervalMs = (v: unknown): number => {
  if (typeof v !== "string" || !/^(?:[135]m|15m|30m|[1248]h|12h|[13]d|1[wM])$/.test(v)) {
    invalid();
  }
  return Number(v.slice(0, -1)) * (minutes[v.slice(-1)] ?? invalid()) * 60000;
};
const coin = { coin: (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : invalid()) };
const candle = { ...coin, interval: (v: unknown) => intervalMs(v) && v };
const book = {
  ...coin,
  nSigFigs: optional((v) =>
    v === null || v === 2 || v === 3 || v === 4 || v === 5 ? v : invalid(),
  ),
  mantissa: optional((v) => (v === null || v === 2 || v === 5 ? v : invalid())),
};
const user = { user: address };
const dex = { dex: optional((v) => readString(v) ?? invalid()) };
const account = { ...user, ...dex };
const fills = { ...user, aggregateByTime: flag };
const windowFields = { startTime: uint, endTime: nullableTime };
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
  userFunding: { ...user, startTime: nullableTime, endTime: nullableTime },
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

export async function info<T>(
  { transport }: InfoConfig,
  type: keyof typeof reads,
  params: unknown = {},
): Promise<T> {
  const args = fields(reads[type], params);
  return transport.request(
    "info",
    type === "candleSnapshot" ? { type, req: args } : { type, ...args },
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
      const event: unknown = type === "trades" && Array.isArray(detail) ? detail[0] : detail;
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

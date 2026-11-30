import * as z from "zod/mini";

import {
  MAX_PRICE_HISTORY_POINTS,
  accepts,
  fiatPrice,
  parseWith,
  pricePoint,
} from "@qntx/wallet-engine/gateway/contract";
import type {
  FiatCurrency,
  PriceHistoryRange,
  PriceHistoryRequest,
  PriceHistoryResponse,
  PricePoint,
} from "@qntx/wallet-engine/gateway/contract";

import { GatewayHttpError } from "../middleware/errors.ts";
import type { EdgeCache, ResolvedProvider } from "../types.ts";
import { ResponseTooLarge } from "./body.ts";
import type { Send } from "../types.ts";
import type { Forwarder, Meter } from "./forward.ts";
import { ProviderFailure, UNAVAILABLE_RETRY_AFTER_SECONDS } from "./forward.ts";
import { priceTarget } from "./prices-assets.ts";
import type { PriceTarget } from "./prices-assets.ts";
import { MAX_CLOCK_SKEW_MS, plainDecimal, providerJson } from "./prices.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** What each range asks of the providers, how long its answer lives and how fresh it must be. */
export const PRICE_HISTORY_RANGE = {
  "1d": {
    coingeckoDays: "1",
    defillamaSpan: 96,
    defillamaPeriod: "15m",
    cacheSeconds: 300,
    rangeMs: DAY_MS,
    maxAgeMs: HOUR_MS,
  },
  "1w": {
    coingeckoDays: "7",
    defillamaSpan: 168,
    defillamaPeriod: "1h",
    cacheSeconds: 900,
    rangeMs: 7 * DAY_MS,
    maxAgeMs: 3 * HOUR_MS,
  },
  "1m": {
    coingeckoDays: "30",
    defillamaSpan: 180,
    defillamaPeriod: "4h",
    cacheSeconds: 3600,
    rangeMs: 30 * DAY_MS,
    maxAgeMs: 6 * HOUR_MS,
  },
  "1y": {
    coingeckoDays: "365",
    defillamaSpan: 365,
    defillamaPeriod: "1d",
    cacheSeconds: 3600,
    rangeMs: 365 * DAY_MS,
    maxAgeMs: 2 * DAY_MS,
  },
} as const satisfies Readonly<
  Record<
    PriceHistoryRange,
    {
      readonly coingeckoDays: string;
      readonly defillamaSpan: number;
      readonly defillamaPeriod: string;
      readonly cacheSeconds: number;
      readonly rangeMs: number;
      readonly maxAgeMs: number;
    }
  >
>;

/**
 * `providerJson` for history: an oversized series is a malformed provider answer, never the
 * client's 400.
 */
export async function providerHistoryJson(
  response: Parameters<typeof providerJson>[0],
): Promise<unknown> {
  try {
    return await providerJson(response);
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      throw new ProviderFailure("malformed", false);
    }
    throw error;
  }
}

/** A provider point normalized to Unix ms before validation. */
export type RawSeries = ReadonlyArray<{ readonly at: number; readonly price: number }>;

/**
 * One price-history provider. `undefined` means the provider answered that it has no series for the
 * asset; a throw is a failure. Every upstream call is share-billed by the forwarder.
 */
export type PriceHistorySource = {
  readonly provider: ResolvedProvider;
  readonly serves: (currency: FiatCurrency) => boolean;
  readonly history: (
    send: Send,
    currency: FiatCurrency,
    target: PriceTarget,
    range: PriceHistoryRange,
    now: number,
  ) => Promise<RawSeries | undefined>;
};

export type PriceHistoryDeps = {
  readonly forwarder: Forwarder;
  readonly cache: EdgeCache;
  /** Tried in order; a series is never mixed across sources. */
  readonly sources: ReadonlyArray<PriceHistorySource>;
  readonly now: () => number;
  readonly log: (line: string) => void;
};

const increasing = (points: ReadonlyArray<PricePoint>): boolean =>
  points.every((point, index) => index === 0 || point.at > (points[index - 1]?.at ?? 0));

const pointsSchema = z
  .array(pricePoint)
  .check(z.minLength(2), z.maxLength(MAX_PRICE_HISTORY_POINTS), z.refine(increasing));

/** A cached answer: the series, or `null` when every serving provider answered without one. */
const cachedEntry = z.object({
  expiresAt: z.number(),
  provider: z.string(),
  points: z.union([pointsSchema, z.null()]),
});

// oxlint-disable-next-line typescript/no-restricted-types -- cache shape: null = every provider answered without a series
type Entry = { readonly points: ReadonlyArray<PricePoint> | null; readonly provider: string };

/**
 * The raw series as contract points, or `undefined` for any violation: the wrong point count,
 * unsafe or non-increasing timestamps, a window breach, or a price that is not a positive fiat
 * amount within the contract's decimal bounds.
 */
export function normalizeSeries(
  series: RawSeries,
  range: PriceHistoryRange,
  now: number,
): PricePoint[] | undefined {
  if (series.length < 2 || series.length > MAX_PRICE_HISTORY_POINTS) {
    return undefined;
  }
  const points: PricePoint[] = [];
  let previous = 0;
  for (const raw of series) {
    const price =
      typeof raw.price === "number" && Number.isFinite(raw.price) && raw.price > 0
        ? plainDecimal(raw.price, 18)
        : undefined;
    if (
      typeof raw.at !== "number" ||
      !Number.isSafeInteger(raw.at) ||
      raw.at <= 0 ||
      raw.at <= previous ||
      price === undefined ||
      !accepts(fiatPrice, price)
    ) {
      return undefined;
    }
    previous = raw.at;
    points.push({ at: raw.at, price });
  }
  const first = points[0]?.at;
  const last = points.at(-1)?.at;
  const bounds = PRICE_HISTORY_RANGE[range];
  if (
    first === undefined ||
    last === undefined ||
    first < now - bounds.rangeMs - bounds.maxAgeMs ||
    last > now + MAX_CLOCK_SKEW_MS ||
    last < now - bounds.maxAgeMs
  ) {
    return undefined;
  }
  return points;
}

const cacheKey = (currency: FiatCurrency, range: PriceHistoryRange, asset: string): string =>
  `history/${currency}/${range}/${asset}`;

async function readCached(
  deps: PriceHistoryDeps,
  key: string,
  now: number,
): Promise<Entry | undefined> {
  try {
    const raw = await deps.cache.get(key);
    if (raw === undefined) {
      return undefined;
    }
    const entry = parseWith(cachedEntry, JSON.parse(raw));
    return entry === undefined || entry.expiresAt <= now ? undefined : entry;
  } catch {
    deps.log(JSON.stringify({ event: "price-history-cache-failure", op: "get" }));
    return undefined;
  }
}

async function writeCached(
  deps: PriceHistoryDeps,
  key: string,
  entry: Entry,
  range: PriceHistoryRange,
  now: number,
): Promise<void> {
  const seconds = PRICE_HISTORY_RANGE[range].cacheSeconds;
  try {
    await deps.cache.put(
      key,
      JSON.stringify({ ...entry, expiresAt: now + seconds * 1000 }),
      seconds,
    );
  } catch {
    deps.log(JSON.stringify({ event: "price-history-cache-failure", op: "put" }));
  }
}

const responseOf = (
  request: PriceHistoryRequest,
  status: "missing" | "unsupported" | "ok",
  points?: ReadonlyArray<PricePoint>,
): PriceHistoryResponse =>
  status === "ok" ? { ...request, status, points: [...(points ?? [])] } : { ...request, status };

/**
 * Answers one asset's series. `unsupported` is permanent and never reaches a provider or the cache;
 * a series is cached with its source; `missing` is cached only when every source serving the
 * currency answered that it has no series. A provider failure instead answers 503, and a refused
 * share charge keeps its own 429/413.
 */
export async function quotePriceHistory(
  deps: PriceHistoryDeps,
  request: PriceHistoryRequest,
  meter: Meter,
): Promise<{ readonly response: PriceHistoryResponse; readonly providers: ReadonlyArray<string> }> {
  const { asset, currency, range } = request;
  const target = priceTarget(asset);
  if (target === undefined) {
    return { response: responseOf(request, "unsupported"), providers: [] };
  }
  const now = deps.now();
  const key = cacheKey(currency, range, asset);
  const cached = await readCached(deps, key, now);
  if (cached !== undefined) {
    return {
      response:
        cached.points === null
          ? responseOf(request, "missing")
          : responseOf(request, "ok", cached.points),
      providers: cached.points === null || cached.provider === "" ? [] : [cached.provider],
    };
  }

  const serving = deps.sources.filter((source) => source.serves(currency));
  let answered = 0;
  let failed = false;
  let chargeRefused: GatewayHttpError | undefined;
  for (const source of serving) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each source only runs when the last had no series
      const { value } = await deps.forwarder.run(
        [source.provider],
        async (send) => {
          const raw = await source.history(send, currency, target, range, now);
          if (raw === undefined) {
            return undefined;
          }
          const points = normalizeSeries(raw, range, now);
          if (points === undefined) {
            throw new ProviderFailure("malformed", false);
          }
          return points;
        },
        { meter },
      );
      if (value === undefined) {
        answered += 1;
        continue;
      }
      const entry = { points: value, provider: source.provider.id };
      // oxlint-disable-next-line eslint/no-await-in-loop -- the cache write is part of this source's ordered attempt
      await writeCached(deps, key, entry, range, now);
      return {
        response: responseOf(request, "ok", value),
        providers: [source.provider.id],
      };
    } catch (error) {
      if (!(error instanceof GatewayHttpError)) {
        throw error;
      }
      if (error.status === 429 || error.status === 413) {
        chargeRefused ??= error;
      } else {
        failed = true;
      }
    }
  }

  if (!failed && chargeRefused === undefined && answered === serving.length) {
    await writeCached(deps, key, { points: null, provider: "" }, range, now);
    return { response: responseOf(request, "missing"), providers: [] };
  }
  if (chargeRefused !== undefined && !failed) {
    throw chargeRefused;
  }
  throw new GatewayHttpError(503, "unavailable", UNAVAILABLE_RETRY_AFTER_SECONDS);
}

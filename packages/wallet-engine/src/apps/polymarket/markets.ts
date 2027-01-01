/**
 * Unauthenticated Polymarket market reads: Gamma (events/markets/search), CLOB (book/price/
 * midpoint/history/market details/fee rate/server time) and Data v2 (resolutions) — every answer
 * schema-parsed then normalised. Money/size/price fields are decimal strings; asset ids are uint256
 * decimal strings; JSON-text fields are parsed strictly.
 */

import { CLOB_HOST, DATA_HOST, GAMMA_HOST } from "./constants.ts";
import { PolymarketError } from "./errors.ts";
import type { PolymarketHttp, PolymarketServerTime } from "./http.ts";
import {
  clobBook,
  clobFeeRate,
  clobMarketDetails,
  clobMidpoint,
  clobPrice,
  clobPricesHistory,
  dataResolutions,
  gammaEvent,
  gammaEventList,
  gammaMarket,
  gammaMarketList,
  gammaSearch,
} from "./schemas.ts";
import type { SchemaOutput } from "./schemas.ts";
import type { PolymarketTestRouteHosts } from "./venue.ts";

export type PolymarketMarket = {
  readonly id: string;
  readonly conditionId: string;
  readonly questionId?: string;
  readonly question: string;
  readonly slug: string;
  /**
   * Complete Gamma terms for this condition and its verified parent, or absent. Display as plain
   * text.
   */
  readonly terms?: {
    readonly rules: string;
    readonly resolutionSource: string;
    readonly category: string;
    readonly eventId: string;
    readonly eventSlug: string;
  };
  /** Whether Gamma reports an active or recorded UMA dispute on this market. */
  readonly disputed: boolean;
  readonly outcomes: ReadonlyArray<string>;
  /** PositionIds on Gamma `version: "v2"` markets, parsed `clobTokenIds` otherwise. */
  readonly assetIds: ReadonlyArray<string>;
  readonly version: "v1" | "v2";
  readonly negRisk: boolean;
  readonly tickSize: string;
  readonly minOrderSize: string;
  readonly acceptingOrders: boolean;
  readonly active: boolean;
  readonly closed: boolean;
  readonly endDate?: string;
  readonly outcomePrices?: ReadonlyArray<string>;
  readonly volume?: string;
  readonly liquidity?: string;
  /** Display only — never used to sign. */
  readonly fees?: { readonly makerBaseFee?: number; readonly takerBaseFee?: number };
};

export type PolymarketEvent = {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly active: boolean;
  readonly closed: boolean;
  readonly negRisk?: boolean;
  readonly endDate?: string;
  readonly markets: ReadonlyArray<PolymarketMarket>;
};

export type PolymarketBook = {
  readonly assetId: string;
  readonly conditionId: string;
  readonly version: "v1" | "v2";
  /** Sorted by price descending. */
  readonly bids: ReadonlyArray<{ readonly price: string; readonly size: string }>;
  /** Sorted by price ascending. */
  readonly asks: ReadonlyArray<{ readonly price: string; readonly size: string }>;
  readonly tickSize: string;
  readonly minOrderSize: string;
  readonly negRisk: boolean;
  readonly timestamp: string;
  readonly hash: string;
};

export type PolymarketClobMarket = {
  readonly conditionId: string;
  /** Unsigned CLOB fee curve, for display only. */
  readonly feeSchedule?: {
    readonly rateBps: number;
    readonly exponent: 1 | 2;
    readonly takerOnly: boolean;
  };
  readonly tokens: ReadonlyArray<{ readonly assetId: string; readonly outcome?: string }>;
  readonly minOrderSize?: string;
  readonly tickSize?: string;
  readonly acceptingOrders?: boolean;
  /** The market only accepts buy orders against its closing book. */
  readonly buyOnly?: boolean;
  readonly version: "v1" | "v2";
  readonly blockaidEnabled?: boolean;
  readonly rewards?: {
    readonly enabled?: boolean;
    readonly minIncentiveSize?: string;
    readonly maxIncentiveRate?: string;
    readonly minOrderAgeSec?: number;
  };
};

export type PolymarketPricePoint = { readonly t: number; readonly p: string };

export type PolymarketResolution = {
  readonly conditionId?: string;
  readonly questionId?: string;
  readonly status: string;
  readonly resolved: boolean;
  readonly marketType?: string;
  readonly reporter?: string;
  readonly wasDisputed: boolean;
  readonly extendedReview: boolean;
  readonly resolvedAt?: string;
  /** Micro-USDC per share, `[outcome0, outcome1]`, on resolved rows. */
  readonly payouts?: ReadonlyArray<number>;
  readonly price?: string;
};

export type PolymarketEventsParams = {
  readonly limit?: number;
  readonly offset?: number;
  readonly closed?: boolean;
  readonly order?: string;
  readonly ascending?: boolean;
  readonly tag_id?: number;
};

export type PolymarketHistoryParams = {
  readonly startTs?: number;
  readonly endTs?: number;
  readonly interval?: "max" | "all" | "1m" | "1w" | "1d" | "6h" | "1h";
  readonly fidelity?: number;
};

export type PolymarketMarkets = {
  readonly events: (params?: PolymarketEventsParams) => Promise<ReadonlyArray<PolymarketEvent>>;
  readonly event: (slug: string) => Promise<PolymarketEvent>;
  readonly markets: (params?: PolymarketEventsParams) => Promise<ReadonlyArray<PolymarketMarket>>;
  readonly market: (slug: string) => Promise<PolymarketMarket>;
  readonly search: (query: string) => Promise<ReadonlyArray<PolymarketEvent>>;
  readonly book: (assetId: string) => Promise<PolymarketBook>;
  readonly price: (assetId: string, side: "BUY" | "SELL") => Promise<string>;
  readonly midpoint: (assetId: string) => Promise<string>;
  readonly history: (
    assetId: string,
    params?: PolymarketHistoryParams,
  ) => Promise<ReadonlyArray<PolymarketPricePoint>>;
  readonly clobMarket: (conditionId: string) => Promise<PolymarketClobMarket>;
  readonly feeRate: (assetId: string) => Promise<number>;
  readonly resolution: (conditionId: string) => Promise<ReadonlyArray<PolymarketResolution>>;
  readonly time: () => Promise<PolymarketServerTime>;
};

const EVENTS_LIMIT = 100;

const malformed = (where: string, what: string): PolymarketError =>
  new PolymarketError("malformed", `${where}: ${what}`);

type GammaMarket = SchemaOutput<typeof gammaMarket>;
type GammaEvent = SchemaOutput<typeof gammaEvent>;
type Parent = NonNullable<GammaMarket["events"]>[number];
type Member = NonNullable<Parent["markets"]>[number];
type Fact = Member["category"];

const field = <K extends string, T>(key: K, value: T) => {
  const out: Partial<Record<K, NonNullable<T>>> = {};
  if (value !== undefined && value !== null) {
    out[key] = value;
  }
  return out;
};

const isDisputed = (raw: Member): boolean =>
  raw.umaResolutionStatus?.toLowerCase() === "disputed" ||
  (raw.umaResolutionStatuses ?? []).some((s) => s.toLowerCase() === "disputed");

const normalizeMarket = (raw: GammaMarket, terms?: PolymarketMarket["terms"]): PolymarketMarket => {
  const { outcomes, assetIds, outcomePrices } = raw;
  const questionId = raw.questionID ?? raw.questionId ?? undefined;
  return {
    id: raw.id,
    conditionId: raw.conditionId,
    ...field("questionId", questionId),
    question: raw.question ?? "",
    slug: raw.slug,
    ...(terms ? { terms } : {}),
    disputed: isDisputed(raw),
    outcomes,
    assetIds,
    version: raw.version === "v2" ? "v2" : "v1",
    negRisk: raw.negRisk ?? false,
    tickSize: raw.orderPriceMinTickSize ?? "0.01",
    minOrderSize: raw.orderMinSize ?? "1",
    acceptingOrders: raw.acceptingOrders ?? false,
    active: raw.active ?? false,
    closed: raw.closed ?? false,
    ...field("endDate", raw.endDate),
    ...field("outcomePrices", outcomePrices),
    ...field("volume", raw.volume),
    ...field("liquidity", raw.liquidity),
    ...(raw.makerBaseFee === undefined && raw.takerBaseFee === undefined
      ? {}
      : {
          fees: {
            ...field("makerBaseFee", raw.makerBaseFee),
            ...field("takerBaseFee", raw.takerBaseFee),
          },
        }),
  };
};

const safeSlug = (slug: Fact): slug is string =>
  typeof slug === "string" && slug.length <= 256 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(slug);

const hasText = (value: Fact): value is string =>
  typeof value === "string" && value.trim() !== "" && !value.includes("\0");

const safeSource = (source: Fact): source is string => {
  if (!hasText(source)) {
    return false;
  }
  const value = source.trim();
  const urlLike = /^(?:[a-z][a-z\d+.-]*\s*:|\.{0,2}[/\\]|[\w-]+\.[\w-]+(?:\.\w|[/?#:]|$))/i;
  if (!urlLike.test(value.replaceAll(/\p{Cc}/gu, ""))) {
    return true;
  }
  /* URL accepts credentials, missing slashes and embedded controls; refuse them directly. */
  if (!/^https:\/\/[^/\\@?#]+(?:[/?#]|$)/i.test(value) || /\p{Cc}/u.test(source)) {
    return false;
  }
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

/* Any repeated identity key makes the association ambiguous, even if other keys differ. */
type Identity = { id: string; slug: string; conditionId?: string };
const requireUnique = (rows: ReadonlyArray<Identity>): void => {
  const seen = new Set<string>();
  const keys = (row: Identity) => [
    `id:${row.id}`,
    `slug:${row.slug}`,
    ...(row.conditionId === undefined ? [] : [row.conditionId.toLowerCase()]),
  ];
  for (const row of rows) {
    for (const key of keys(row)) {
      if (seen.has(key)) {
        throw malformed("Gamma", "ambiguous event or market identity");
      }
      seen.add(key);
    }
  }
};

const sameMarket = (a: Member, b: Member): boolean =>
  a.id === b.id &&
  a.slug === b.slug &&
  a.conditionId === b.conditionId &&
  a.outcomes.length === b.outcomes.length &&
  a.outcomes.every((outcome, i) => outcome === b.outcomes[i] && a.assetIds[i] === b.assetIds[i]);

const agrees = (a: Fact, b: Fact) => typeof a !== "string" || typeof b !== "string" || a === b;

const linksTo = (raw: Member, parent: Parent) => {
  const link = raw.events?.[0];
  return (
    link === undefined ||
    (raw.events?.length === 1 &&
      link.slug === parent.slug &&
      agrees(link.id, parent.id) &&
      agrees(link.category, parent.category) &&
      agrees(link.category, raw.category))
  );
};

const verifiedMember = <T extends Member>(
  raw: GammaMarket,
  parent: Parent,
  rows: ReadonlyArray<T>,
) => {
  requireUnique(rows);
  const child = rows.find((row) => sameMarket(raw, row));
  if (
    !child ||
    !linksTo(raw, parent) ||
    !linksTo(child, parent) ||
    isDisputed(child) !== isDisputed(raw) ||
    !agrees(child.description, raw.description) ||
    !agrees(child.resolutionSource, raw.resolutionSource) ||
    !agrees(child.category, raw.category ?? parent.category)
  ) {
    throw malformed("market", "parent event does not confirm the market");
  }
  return child;
};

const candidate = (raw: GammaMarket, parent: Parent) => {
  const link = raw.events?.[0];
  if (
    !hasText(raw.id) ||
    (typeof parent.id === "string" && !hasText(parent.id)) ||
    !safeSlug(raw.slug) ||
    !safeSlug(parent.slug) ||
    !agrees(raw.category, parent.category) ||
    !linksTo(raw, parent)
  ) {
    throw malformed("market", "invalid parent event link");
  }
  if (link?.markets) {
    verifiedMember(raw, link, link.markets);
  }
  if (!hasText(raw.description) || !safeSource(raw.resolutionSource)) {
    return undefined;
  }
  return { rules: raw.description, resolutionSource: raw.resolutionSource, eventSlug: parent.slug };
};

const marketTerms = (raw: GammaMarket, parent: Parent): PolymarketMarket["terms"] => {
  const facts = candidate(raw, parent);
  const category = raw.category ?? parent.category;
  return facts && hasText(category) && hasText(parent.id)
    ? { ...facts, category, eventId: parent.id }
    : undefined;
};

const normalizeEvent = (raw: GammaEvent): PolymarketEvent => ({
  id: raw.id,
  slug: raw.slug,
  title: raw.title ?? "",
  active: raw.active ?? false,
  closed: raw.closed ?? false,
  ...field("negRisk", raw.negRisk),
  ...field("endDate", raw.endDate),
  markets: (raw.markets ?? []).map((child) => normalizeMarket(child, marketTerms(child, raw))),
});

const normalizeEvents = (rows: GammaEvent[]): PolymarketEvent[] => {
  requireUnique(rows);
  requireUnique(rows.flatMap((row) => row.markets ?? []));
  return rows.map(normalizeEvent);
};

type ResolutionRow = SchemaOutput<typeof dataResolutions>["data"][number];

const normalizeResolution = (row: ResolutionRow): PolymarketResolution => ({
  ...field("conditionId", row.condition_id),
  ...field("questionId", row.question_id),
  status: row.status,
  resolved: row.status === "resolved",
  ...field("marketType", row.market_type),
  ...field("reporter", row.reporter),
  wasDisputed: row.was_disputed,
  extendedReview: row.extended_review,
  ...field("resolvedAt", row.resolved_at),
  ...field("payouts", row.payouts),
  ...field("price", row.price),
});

const eventsQuery = (
  params: PolymarketEventsParams | undefined,
): Record<string, string | number | boolean> => {
  if (params === undefined) {
    return {};
  }
  if (
    params.limit !== undefined &&
    (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > EVENTS_LIMIT)
  ) {
    throw new PolymarketError("invalid-input", `limit must be an integer in 1..${EVENTS_LIMIT}`);
  }
  return {
    ...field("limit", params.limit),
    ...field("offset", params.offset),
    ...field("closed", params.closed),
    ...field("order", params.order),
    ...field("ascending", params.ascending),
    ...field("tag_id", params.tag_id),
  };
};

const byPrice = (a: { price: string }, b: { price: string }): number =>
  Number(a.price) - Number(b.price);

const DEFAULT_MARKET_HOSTS: Pick<PolymarketTestRouteHosts, "gamma" | "clob" | "data"> = {
  gamma: GAMMA_HOST,
  clob: CLOB_HOST,
  data: DATA_HOST,
};

export function createPolymarketMarkets(
  http: PolymarketHttp,
  hosts: Pick<PolymarketTestRouteHosts, "gamma" | "clob" | "data"> = DEFAULT_MARKET_HOSTS,
): PolymarketMarkets {
  const event = async (slug: string) => {
    if (!safeSlug(slug)) {
      throw malformed("event", "invalid slug");
    }
    const raw = await http.request(
      { host: hosts.gamma, method: "GET", path: `/events/slug/${slug}` },
      gammaEvent,
    );
    if (raw.slug !== slug) {
      throw malformed("event", "requested slug mismatch");
    }
    return raw;
  };
  return {
    events: async (params) => {
      const rows = await http.request(
        { host: hosts.gamma, method: "GET", path: "/events", query: eventsQuery(params) },
        gammaEventList,
      );
      return normalizeEvents(rows);
    },

    event: async (slug) => {
      const raw = await event(slug);
      requireUnique(raw.markets ?? []);
      return normalizeEvent(raw);
    },

    markets: async (params) => {
      const rows = await http.request(
        { host: hosts.gamma, method: "GET", path: "/markets", query: eventsQuery(params) },
        gammaMarketList,
      );
      requireUnique(rows);
      return rows.map((raw) => {
        const parent = raw.events?.[0];
        if (parent && !parent.markets && !linksTo(raw, parent)) {
          throw malformed("market", "invalid parent event link");
        }
        return normalizeMarket(raw, parent?.markets ? marketTerms(raw, parent) : undefined);
      });
    },

    market: async (slug) => {
      if (!safeSlug(slug)) {
        throw malformed("market", "invalid slug");
      }
      const raw = await http.request(
        { host: hosts.gamma, method: "GET", path: `/markets/slug/${slug}` },
        gammaMarket,
      );
      if (raw.slug !== slug) {
        throw malformed("market", "requested slug mismatch");
      }
      const link = raw.events?.[0];
      if (!link) {
        throw malformed("market", "missing parent event link");
      }
      const facts = candidate(raw, link);
      if (!facts) {
        return normalizeMarket(raw);
      }
      const parent = await event(facts.eventSlug);
      const child = verifiedMember(raw, parent, parent.markets ?? []);
      const terms = marketTerms(child, parent);
      if (
        child.description !== facts.rules ||
        child.resolutionSource !== facts.resolutionSource ||
        (child.category ?? parent.category) !== (raw.category ?? parent.category)
      ) {
        throw malformed("market", "parent event does not confirm the terms");
      }
      return normalizeMarket(raw, terms);
    },

    search: async (query) => {
      const found = await http.request(
        { host: hosts.gamma, method: "GET", path: "/public-search", query: { q: query } },
        gammaSearch,
      );
      return normalizeEvents(found.events ?? []);
    },

    book: async (assetId) => {
      const raw = await http.request(
        { host: hosts.clob, method: "GET", path: "/book", query: { token_id: assetId } },
        clobBook,
      );
      if (raw.asset_id !== assetId) {
        throw malformed("book", "token mismatch");
      }
      return {
        assetId: raw.asset_id,
        conditionId: raw.market,
        version: raw.version === "v2" ? "v2" : "v1",
        bids: [...raw.bids].sort((a, b) => byPrice(b, a)),
        asks: [...raw.asks].sort(byPrice),
        tickSize: raw.tick_size,
        minOrderSize: raw.min_order_size,
        negRisk: raw.neg_risk,
        timestamp: raw.timestamp,
        hash: raw.hash,
      };
    },

    price: async (assetId, side) => {
      const raw = await http.request(
        {
          host: hosts.clob,
          method: "GET",
          path: "/price",
          query: { token_id: assetId, side },
        },
        clobPrice,
      );
      return raw.price;
    },

    midpoint: async (assetId) => {
      const raw = await http.request(
        { host: hosts.clob, method: "GET", path: "/midpoint", query: { token_id: assetId } },
        clobMidpoint,
      );
      return raw.mid;
    },

    history: async (assetId, params) => {
      const raw = await http.request(
        {
          host: hosts.clob,
          method: "GET",
          path: "/prices-history",
          query: {
            market: assetId,
            ...field("startTs", params?.startTs),
            ...field("endTs", params?.endTs),
            ...field("interval", params?.interval),
            ...field("fidelity", params?.fidelity),
          },
        },
        clobPricesHistory,
      );
      return raw.history;
    },

    clobMarket: async (condition) => {
      const raw = await http.request(
        {
          host: hosts.clob,
          method: "GET",
          path: `/clob-markets/${condition}`,
        },
        clobMarketDetails,
      );
      if (raw.c.toLowerCase() !== condition.toLowerCase()) {
        throw malformed("CLOB market", "condition mismatch");
      }
      return {
        ...(raw.fd === undefined
          ? {}
          : { feeSchedule: { rateBps: raw.fd.r, exponent: raw.fd.e, takerOnly: raw.fd.to } }),
        conditionId: raw.c,
        tokens: raw.t.map((token) => ({
          assetId: token.t,
          ...field("outcome", token.o),
        })),
        ...field("minOrderSize", raw.mos),
        ...field("tickSize", raw.mts),
        ...field("acceptingOrders", raw.ao),
        ...field("buyOnly", raw.cbos),
        version: raw.v === "v2" ? "v2" : "v1",
        ...field("blockaidEnabled", raw.ibce),
        ...(raw.r === undefined || raw.r === null
          ? {}
          : {
              rewards: {
                ...field("enabled", raw.r.e),
                ...field("minIncentiveSize", raw.r.mi),
                ...field("maxIncentiveRate", raw.r.ma),
                ...field("minOrderAgeSec", raw.r.moas),
              },
            }),
      };
    },

    feeRate: async (assetId) => {
      const raw = await http.request(
        { host: hosts.clob, method: "GET", path: "/fee-rate", query: { token_id: assetId } },
        clobFeeRate,
      );
      return raw.base_fee;
    },

    resolution: async (condition) => {
      const raw = await http.request(
        { host: hosts.data, method: "GET", path: "/v2/resolutions", query: { condition } },
        dataResolutions,
      );
      return raw.data.map(normalizeResolution);
    },

    time: http.time,
  };
}

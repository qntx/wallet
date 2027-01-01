/**
 * Compact boundary validators for the Gamma/CLOB/Data/WS answers the provider reads — no zod
 * dependency so `@qntx/wallet-engine/apps/polymarket` stays inside its gzip bundle budget. Unknown
 * keys are ignored on loose objects and rejected on strict ones; lengths are bounded so a hostile
 * answer cannot balloon memory.
 *
 * Wire quirks handled here: money/price/size fields arrive as numbers OR decimal strings and
 * normalise to strings; Gamma carries `outcomes`/`clobTokenIds`/`outcomePrices` as JSON text
 * (parsed strictly); `version` absent means "v1".
 */

import { parseDecimal } from "../spi.ts";
import { MAX_FEE_RATE_BPS } from "./constants.ts";

export type SchemaIssue = {
  readonly code: string;
  readonly path: ReadonlyArray<PropertyKey>;
  readonly input?: unknown;
};

export type SchemaResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error: { readonly issues: ReadonlyArray<SchemaIssue> } };

export type SchemaOpts = { readonly reportInput?: boolean };

export type Schema<T = unknown> = {
  readonly safeParse: (input: unknown, opts?: SchemaOpts) => SchemaResult<T>;
};

export type SchemaOutput<S> = S extends Schema<infer T> ? T : never;

type ObjectSchema<S extends Record<string, Schema>> = Schema<ShapeOutput<S>> & {
  readonly shape: S;
};

type OptKeys<S extends Record<string, Schema>> = {
  [K in keyof S]: undefined extends SchemaOutput<S[K]> ? K : never;
}[keyof S];
type ReqKeys<S extends Record<string, Schema>> = Exclude<keyof S, OptKeys<S>>;
type ShapeOutput<S extends Record<string, Schema>> = {
  [K in ReqKeys<S>]: SchemaOutput<S[K]>;
} & {
  [K in OptKeys<S>]?: SchemaOutput<S[K]>;
};

const ok = <T>(data: T): SchemaResult<T> => ({ success: true, data });
const fail = (
  input: unknown,
  opts?: SchemaOpts,
  code: SchemaIssue["code"] = "invalid",
  path: ReadonlyArray<string | number> = [],
): SchemaResult<never> => ({
  success: false,
  error: {
    issues: [opts?.reportInput === true ? { code, path, input } : { code, path }],
  },
});

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const make = <T>(fn: (input: unknown, opts?: SchemaOpts) => SchemaResult<T>): Schema<T> => ({
  safeParse: fn,
});

export const unknownSchema: Schema = make((v) => ok(v));

const str = (rules?: {
  readonly min?: number;
  readonly max?: number;
  readonly re?: RegExp;
  readonly test?: (v: string) => boolean;
}): Schema<string> =>
  make((v, o) => {
    if (typeof v !== "string") {
      return fail(v, o);
    }
    if (rules?.min !== undefined && v.length < rules.min) {
      return fail(v, o);
    }
    if (rules?.max !== undefined && v.length > rules.max) {
      return fail(v, o);
    }
    if (rules?.re !== undefined && !rules.re.test(v)) {
      return fail(v, o);
    }
    if (rules?.test !== undefined && !rules.test(v)) {
      return fail(v, o);
    }
    return ok(v);
  });

const num: Schema<number> = make((v, o) =>
  typeof v === "number" && Number.isFinite(v) ? ok(v) : fail(v, o),
);

const int = (min?: number, max?: number): Schema<number> =>
  make((v, o) =>
    typeof v === "number" &&
    Number.isSafeInteger(v) &&
    (min === undefined || v >= min) &&
    (max === undefined || v <= max)
      ? ok(v)
      : fail(v, o),
  );

export const safeInt: Schema<number> = int();

const bool: Schema<boolean> = make((v, o) => (typeof v === "boolean" ? ok(v) : fail(v, o)));

const lit = <T extends string | number | boolean>(value: T): Schema<T> =>
  make((v, o) => (v === value ? ok(value) : fail(v, o)));

const enm = <const T extends ReadonlyArray<string>>(values: T): Schema<T[number]> =>
  make((v, o) => (typeof v === "string" && values.includes(v) ? ok(v) : fail(v, o)));

const opt = <T>(s: Schema<T>): Schema<T | undefined> =>
  make((v, o) => (v === undefined ? ok(undefined) : s.safeParse(v, o)));

const nullable = <T>(s: Schema<T>) => make((v, o) => (v === null ? ok(v) : s.safeParse(v, o)));

const optNull = <T>(s: Schema<T>) => opt(nullable(s));

const arr = <T>(item: Schema<T>, max: number): Schema<T[]> =>
  make((v, o) => {
    if (!Array.isArray(v) || v.length > max) {
      return fail(v, o);
    }
    const out: T[] = [];
    for (let i = 0; i < v.length; i += 1) {
      const r = item.safeParse(v[i], o);
      if (!r.success) {
        return {
          success: false,
          error: {
            issues: r.error.issues.map((issue) => ({ ...issue, path: [i, ...issue.path] })),
          },
        };
      }
      out.push(r.data);
    }
    return ok(out);
  });

const obj = <S extends Record<string, Schema>>(shape: S, strict = false): ObjectSchema<S> => {
  const keys = Object.keys(shape);
  return {
    shape,
    safeParse: (v, o) => {
      if (!isPlainObject(v)) {
        return fail(v, o);
      }
      if (strict) {
        for (const k of Object.keys(v)) {
          if (!Object.hasOwn(shape, k)) {
            return fail(v, o, "unrecognized_keys", [k]);
          }
        }
      }
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        const present = Object.hasOwn(v, k);
        const val = present ? v[k] : undefined;
        const field = shape[k];
        if (field === undefined) {
          continue;
        }
        const r = field.safeParse(val, o);
        if (!r.success) {
          return {
            success: false,
            error: {
              issues: r.error.issues.map((issue) => ({ ...issue, path: [k, ...issue.path] })),
            },
          };
        }
        if (present || r.data !== undefined) {
          out[k] = r.data;
        }
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every key in shape was validated into out
      return ok(out as ShapeOutput<S>);
    },
  };
};

const rec = <K extends string, V>(
  keySchema: Schema<K>,
  valSchema: Schema<V>,
  maxKeys: number,
): Schema<Record<K, V>> =>
  make((v, o) => {
    if (!isPlainObject(v)) {
      return fail(v, o);
    }
    const entries = Object.entries(v);
    if (entries.length > maxKeys) {
      return fail(v, o);
    }
    const out: Record<string, V> = {};
    for (const [k, val] of entries) {
      const kr = keySchema.safeParse(k, o);
      if (!kr.success) {
        return fail(k, o, "invalid", [k]);
      }
      const vr = valSchema.safeParse(val, o);
      if (!vr.success) {
        return {
          success: false,
          error: {
            issues: vr.error.issues.map((issue) => ({ ...issue, path: [k, ...issue.path] })),
          },
        };
      }
      out[kr.data] = vr.data;
    }
    return ok(out as Record<K, V>);
  });

const MAX_TEXT = 8192;
const MAX_ITEMS = 512;
const MAX_MARKETS = 256;

const CONDITION_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT256_RE = /^[0-9]{1,78}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BASE_UNITS_RE = /^(?:0|[1-9][0-9]{0,77})$/;
const ORDER_DEC_RE = /^\d+(?:\.\d+)?$/;
const HEX_BLOCK_NUM_RE = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i;

/** `0x` + 64 hex — a condition/question/order id. */
export const conditionId: Schema<string> = str({ re: CONDITION_RE });

/** A uint256 as decimal text — token/asset ids. */
export const uint256: Schema<string> = str({ re: UINT256_RE });

/** Decimal-looking text or a finite number, normalised to its string form. */
export const wireDecimal: Schema<string> = make((v, o) =>
  typeof v === "string" && v.length <= 64
    ? ok(v)
    : typeof v === "number" && Number.isFinite(v)
      ? ok(String(v))
      : fail(v, o),
);

const wireDecimalOrNull = nullable(wireDecimal);
const boolOrNull = nullable(bool);
const text = str({ max: MAX_TEXT });
const textOrNull = nullable(text);
const dateOrNull = nullable(str({ max: 64 }));
const numOrNull = nullable(num);
const condOrNull = nullable(conditionId);

/* Gamma */

const jsonArray = (item: Schema<string>): Schema<string[]> => {
  const list = arr(item, 64);
  return make((v, o) => {
    if (typeof v !== "string" || v.length > MAX_TEXT) {
      return fail(v, o);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(v);
    } catch {
      return fail(v, o);
    }
    return list.safeParse(parsed, o);
  });
};
const UINT256_LIMIT = String(2n ** 256n);
const assetId: Schema<string> = str({
  re: UINT256_RE,
  test: (id) => id.length < UINT256_LIMIT.length || id < UINT256_LIMIT,
});
const gammaId = str({ max: 32 });
const gammaSlug = str({ max: 256 });
const parentFields = {
  id: optNull(gammaId),
  slug: optNull(gammaSlug),
  category: optNull(text),
};

const marketRow = <L, Q>(link: Schema<L>, question: Schema<Q>) => {
  const baseFields = obj({
    id: gammaId,
    conditionId,
    slug: gammaSlug,
    description: optNull(text),
    resolutionSource: optNull(text),
    category: optNull(text),
    umaResolutionStatus: optNull(text),
    umaResolutionStatuses: optNull(jsonArray(str())),
    questionID: opt(condOrNull),
    questionId: opt(condOrNull),
    outcomes: jsonArray(str()),
    clobTokenIds: optNull(jsonArray(assetId)),
    positionIds: optNull(arr(assetId, 16)),
    version: optNull(text),
    negRisk: optNull(bool),
    orderPriceMinTickSize: optNull(wireDecimal),
    orderMinSize: optNull(wireDecimal),
    acceptingOrders: optNull(bool),
    active: optNull(bool),
    closed: optNull(bool),
    endDate: opt(dateOrNull),
    outcomePrices: optNull(jsonArray(str())),
    volume: optNull(wireDecimal),
    liquidity: optNull(wireDecimal),
    makerBaseFee: opt(numOrNull),
    takerBaseFee: opt(numOrNull),
  });
  const eventsField = optNull(arr(link, MAX_ITEMS));
  type Out = SchemaOutput<typeof baseFields> & {
    readonly events?: SchemaOutput<typeof eventsField>;
    readonly question?: Q;
    readonly assetIds: string[];
  };
  return make<Out>((v, o) => {
    const r = baseFields.safeParse(v, o);
    if (!r.success || !isPlainObject(v)) {
      return r.success ? fail(v, o) : r;
    }
    const ev = eventsField.safeParse(Object.hasOwn(v, "events") ? v["events"] : undefined, o);
    if (!ev.success) {
      return ev;
    }
    const qr = question.safeParse(Object.hasOwn(v, "question") ? v["question"] : undefined, o);
    if (!qr.success) {
      return qr;
    }
    const row = r.data;
    const assetIds = row.version === "v2" ? row.positionIds : row.clobTokenIds;
    if (
      !assetIds ||
      assetIds.length === 0 ||
      assetIds.length !== row.outcomes.length ||
      (row.outcomePrices && row.outcomePrices.length !== row.outcomes.length)
    ) {
      return fail(v, o);
    }
    return ok({
      ...row,
      ...(ev.data === undefined ? {} : { events: ev.data }),
      question: qr.data,
      assetIds,
    });
  });
};

/* One embedded membership list proves a link; never recurse through backlinks. */
const member = marketRow(obj(parentFields), optNull(text));
const parent = obj({
  ...parentFields,
  markets: optNull(arr(member, MAX_MARKETS)),
});

/** Specs/gamma-openapi.yaml `Market` — the fields we read, nullable per the spec where noted. */
export const gammaMarket = marketRow(parent, textOrNull);

export const gammaMarketList = arr(gammaMarket, MAX_MARKETS);

/** Specs/gamma-openapi.yaml `Event` — `markets` embeds full Market rows. */
export const gammaEvent = obj({
  id: gammaId,
  slug: gammaSlug,
  category: optNull(text),
  title: textOrNull,
  active: optNull(bool),
  closed: optNull(bool),
  negRisk: optNull(bool),
  endDate: opt(dateOrNull),
  markets: optNull(gammaMarketList),
});

export const gammaEventList = arr(gammaEvent, MAX_ITEMS);

/** `/public-search` `Search` — events only; tags/profiles are ignored. */
export const gammaSearch = obj({
  events: optNull(gammaEventList),
});

/* CLOB */

const orderSummary = obj({
  price: str({ max: 32 }),
  size: str({ max: 64 }),
});

/** `OrderBookSummary` — bids desc / asks asc per the spec; markets.ts re-sorts defensively. */
export const clobBook = obj({
  market: conditionId,
  asset_id: uint256,
  timestamp: str({ max: 32 }),
  hash: str({ max: 128 }),
  bids: arr(orderSummary, MAX_ITEMS),
  asks: arr(orderSummary, MAX_ITEMS),
  min_order_size: wireDecimal,
  tick_size: wireDecimal,
  neg_risk: bool,
  last_trade_price: opt(wireDecimalOrNull),
  version: optNull(text),
});

export const clobPrice = obj({ price: wireDecimal });

/** The spec documents `mid_price`; the live key is `mid` (recording `midpoint-primary.json`). */
export const clobMidpoint = obj({ mid: wireDecimal });

export const feeBps = int(0, MAX_FEE_RATE_BPS);
export const builderFees = obj({ makerBps: feeBps, takerBps: feeBps });
export const clobFeeRate = obj({ base_fee: feeBps });

// CLOB fd.r is a decimal fraction, not the legacy /fee-rate integer hint.
const fractionBps = make<number>((v, o) => {
  if (typeof v !== "number" || !/^0(?:\.\d{1,4})?$/.test(String(v))) {
    return fail(v, o);
  }
  const { units, scale } = parseDecimal(String(v));
  return feeBps.safeParse(Number(units * 10n ** BigInt(4 - scale)), o);
});

export const clobPricesHistory = obj({
  history: arr(obj({ t: num, p: wireDecimal }), 10_000),
});

const clobRewards = obj({
  e: opt(boolOrNull),
  mi: opt(wireDecimalOrNull),
  ma: opt(wireDecimalOrNull),
  moas: opt(numOrNull),
});

export const clobMarketDetails = obj({
  c: conditionId,
  fd: opt(
    obj({
      r: fractionBps,
      e: make<1 | 2>((v, o) => (v === 1 || v === 2 ? ok(v) : fail(v, o))),
      to: bool,
    }),
  ),
  t: arr(obj({ t: uint256, o: optNull(text) }), 16),
  mos: opt(wireDecimalOrNull),
  mts: opt(wireDecimalOrNull),
  ao: opt(boolOrNull),
  cbos: opt(boolOrNull),
  aot: optNull(text),
  ibce: opt(boolOrNull),
  r: optNull(clobRewards),
  v: optNull(text),
});

/* Data */

const resolutionRow = obj({
  condition_id: opt(condOrNull),
  question_id: opt(condOrNull),
  status: str({ max: 32 }),
  market_type: optNull(text),
  reporter: optNull(text),
  was_disputed: bool,
  extended_review: bool,
  resolved_at: opt(dateOrNull),
  payouts: optNull(arr(num, 16)),
  price: opt(wireDecimalOrNull),
});

export const dataResolutions = obj({
  data: arr(resolutionRow, 64),
});

/* account */

/** `0x` + 40 hex — an EVM address; the output keeps the template type. */
export const evmAddress: Schema<`0x${string}`> = make((v, o) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- regex guarantees 0x + 40 hex
  typeof v === "string" && ADDRESS_RE.test(v) ? ok(v as `0x${string}`) : fail(v, o),
);

/** Relayer `GET /deployed` — the only field the locate step reads. */
export const relayerDeployed = obj({ deployed: bool });

const dataPagination = obj({
  has_more: bool,
  next_cursor: optNull(str({ max: 4096 })),
});

export const dataPosition = obj({
  proxy_wallet: evmAddress,
  token_id: uint256,
  condition_id: conditionId,
  current_size: wireDecimal,
  avg_price: opt(wireDecimalOrNull),
  entry_cost_usdc: opt(wireDecimalOrNull),
  entry_fees_usdc: opt(wireDecimalOrNull),
  total_cost_usdc: opt(wireDecimalOrNull),
  current_price: opt(wireDecimalOrNull),
  current_value: opt(wireDecimalOrNull),
  total_size: opt(wireDecimalOrNull),
  realized_pnl: opt(wireDecimalOrNull),
  unrealized_pnl: opt(wireDecimalOrNull),
  total_pnl: opt(wireDecimalOrNull),
  percent_pnl: opt(wireDecimalOrNull),
  percent_realized_pnl: opt(wireDecimalOrNull),
  status: str({ max: 32 }),
  redeemable: optNull(bool),
  mergeable: optNull(bool),
  negative_risk: optNull(bool),
  archived: optNull(bool),
  title: optNull(text),
  slug: optNull(text),
  outcome: optNull(text),
  outcome_index: opt(numOrNull),
  opposite_outcome: optNull(text),
  opposite_token_id: optNull(uint256),
  end_date: opt(dateOrNull),
});

export const dataPositions = obj({
  data: arr(dataPosition, MAX_ITEMS),
  pagination: dataPagination,
});

export const dataValue = obj({
  data: obj({ proxy_wallet: evmAddress, value: wireDecimal }),
});

export const dataActivityItem = obj({
  proxy_wallet: evmAddress,
  timestamp: num,
  condition_id: str({ max: 128 }),
  type: str({ max: 32 }),
  size: opt(wireDecimalOrNull),
  usdc_size: opt(wireDecimalOrNull),
  transaction_hash: str({ max: 128 }),
  price: opt(wireDecimalOrNull),
  token_id: str({ max: 128 }),
  side: opt(str({ max: 16 })),
  outcome_index: opt(numOrNull),
  outcome: optNull(text),
  title: optNull(text),
  slug: optNull(text),
});

export const dataActivity = obj({
  data: arr(dataActivityItem, MAX_ITEMS),
  pagination: dataPagination,
});

export const dataPnlPoint = obj({
  timestamp: num,
  source_block: opt(numOrNull),
  realized_pnl: wireDecimal,
  position_pnl: opt(wireDecimalOrNull),
  economic_pnl: opt(wireDecimalOrNull),
  settled_pnl: opt(wireDecimalOrNull),
  volume: opt(wireDecimalOrNull),
  volume_usdc: opt(wireDecimalOrNull),
  trade_count: opt(numOrNull),
});

export const dataUserPnl = obj({
  data: obj({
    proxy_wallet: evmAddress,
    interval: str({ max: 16 }),
    fidelity: str({ max: 16 }),
    points: arr(dataPnlPoint, 10_000),
  }),
});

const approvalContract = obj({
  id: str({ max: 128 }),
  feature: str({ max: 64 }),
  token: evmAddress,
  spender: evmAddress,
  standard: str({ max: 16 }),
  amount: optNull(str({ max: 80 })),
  approved: bool,
});

export const dataApprovals = obj({
  data: obj({
    address: evmAddress,
    chain_id: num,
    checked_at: str({ max: 64 }),
    contracts: arr(approvalContract, 128),
  }),
});

/* CLOB (L2) */

const clobBoundedText = str({ max: 128 });

const orderSize = str({ max: 64, re: ORDER_DEC_RE });
const clobOrderFields = obj({
  id: clobBoundedText,
  status: str({ max: 64 }),
  owner: clobBoundedText,
  maker_address: evmAddress,
  market: clobBoundedText,
  asset_id: clobBoundedText,
  side: str({ max: 8 }),
  original_size: orderSize,
  size_matched: orderSize,
  price: str({ max: 32 }),
  outcome: optNull(text),
  expiration: str({ max: 32 }),
  order_type: str({ max: 8 }),
  created_at: num,
});

export const clobOpenOrder = make<SchemaOutput<typeof clobOrderFields>>((input, opts) => {
  const row = clobOrderFields.safeParse(input, opts);
  if (!row.success) {
    return row;
  }
  const original = parseDecimal(row.data.original_size);
  const matched = parseDecimal(row.data.size_matched);
  return matched.units * 10n ** BigInt(original.scale) <=
    original.units * 10n ** BigInt(matched.scale)
    ? row
    : fail(input, opts, "invalid", ["size_matched"]);
});

export const clobApiKeyDelete = lit("OK");

export const clobApiKeyResponse = obj({
  apiKey: str({ max: 64 }),
  secret: str({ max: 256 }),
  passphrase: str({ max: 128 }),
});

/* relayer */

export const relayerSubmitResponse = obj({
  transactionID: str({ max: 64 }),
  state: str({ max: 32 }),
});

const relayerTransaction = obj({
  transactionID: str({ max: 64 }),
  state: str({ max: 32 }),
  transactionHash: opt(str({ max: 80 })),
  proxyAddress: opt(evmAddress),
});

export const relayerTransactions = arr(relayerTransaction, 16);

export const clobOrdersPage = obj({
  limit: num,
  next_cursor: str({ max: 4096 }),
  count: num,
  data: arr(clobOpenOrder, MAX_ITEMS),
});

const clobMakerOrder = obj({
  order_id: clobBoundedText,
  owner: opt(clobBoundedText),
  maker_address: opt(clobBoundedText),
  matched_amount: str({ max: 64 }),
  price: str({ max: 32 }),
  fee_rate_bps: optNull(clobBoundedText),
  asset_id: opt(clobBoundedText),
  outcome: optNull(text),
  side: opt(str({ max: 8 })),
});

export const clobTrade = obj({
  id: clobBoundedText,
  taker_order_id: clobBoundedText,
  market: clobBoundedText,
  asset_id: clobBoundedText,
  side: str({ max: 8 }),
  size: str({ max: 64 }),
  price: str({ max: 32 }),
  status: str({ max: 64 }),
  match_time: str({ max: 32 }),
  last_update: optNull(str({ max: 32 })),
  outcome: optNull(text),
  bucket_index: opt(numOrNull),
  owner: opt(clobBoundedText),
  maker_address: opt(clobBoundedText),
  transaction_hash: optNull(clobBoundedText),
  fee_rate_bps: optNull(clobBoundedText),
  err_msg: optNull(str({ max: 512 })),
  maker_orders: optNull(arr(clobMakerOrder, 64)),
  trader_side: str({ max: 8 }),
});

export const clobTradesPage = obj({
  limit: num,
  next_cursor: str({ max: 4096 }),
  count: num,
  data: arr(clobTrade, MAX_ITEMS),
});

export const clobBalanceAllowance = obj({
  balance: str({ max: 80 }),
  allowances: rec(str({ max: 64 }), str({ max: 80 }), 128),
});

const baseUnits = str({
  test: (value) => BASE_UNITS_RE.test(value) && BigInt(value) < 2n ** 256n,
});

export const collateralBalance = obj(
  {
    balance: baseUnits,
    allowances: rec(evmAddress, baseUnits, 128),
  },
  true,
);

const orderDecimal = str({ max: 80, re: ORDER_DEC_RE });

/** Unlike the API-key order feed, the wallet feed must identify every signer. */
const walletOrder = obj(
  {
    ...clobOrderFields.shape,
    signer: evmAddress,
    id: conditionId,
    market: conditionId,
    asset_id: baseUnits,
    status: lit("LIVE"),
    side: enm(["BUY", "SELL"]),
    order_type: enm(["GTC", "GTD"]),
    associate_trades: optNull(arr(clobBoundedText, MAX_ITEMS)),
    price: orderDecimal,
    original_size: orderDecimal,
    size_matched: orderDecimal,
  },
  true,
);

export const MAX_WALLET_ORDERS = 16_000;
export const walletOrdersPage = obj(
  {
    next_cursor: str({ max: 4096 }),
    count: safeInt,
    limit: int(1),
    data: arr(walletOrder, MAX_WALLET_ORDERS),
  },
  true,
);

export const polygonBlock = obj({
  number: str({ re: HEX_BLOCK_NUM_RE }),
  hash: conditionId,
});

export const settlementWatermark = obj(
  {
    network: enm(["eip155:137", "eip155:80002"]),
    wallet: evmAddress,
    signer: evmAddress,
    blockHash: conditionId,
    revision: int(0),
    observedAt: int(0),
    signerChangedAt: int(0),
    status: lit("settled"),
  },
  true,
);

export const clobClosedOnly = obj({ closed_only: bool });

const clobHashList = arr(str({ max: 80 }), 64);

export const clobPostOrderResponse = obj({
  success: bool,
  errorMsg: optNull(str({ max: 2048 })),
  orderID: optNull(str({ max: 80 })),
  status: optNull(str({ max: 32 })),
  makingAmount: opt(wireDecimalOrNull),
  takingAmount: opt(wireDecimalOrNull),
  transactionsHashes: optNull(clobHashList),
  tradeIDs: optNull(arr(clobBoundedText, 64)),
});

export const clobCancelResponse = obj({
  canceled: optNull(arr(clobBoundedText, 3000)),
  not_canceled: optNull(rec(clobBoundedText, str({ max: 1024 }), 3000)),
});

/* Market-channel WebSocket events */

const wsLevel = obj({ price: str({ max: 64 }), size: str({ max: 64 }) });
const wsAssetId = str({ min: 1, max: 80 });
const wsTimestamp = opt(str({ max: 20 }));

export const wsBookEvent = obj({
  event_type: lit("book"),
  asset_id: wsAssetId,
  market: str({ max: 80 }),
  bids: arr(wsLevel, 1000),
  asks: arr(wsLevel, 1000),
  timestamp: wsTimestamp,
  hash: opt(str({ max: 200 })),
  tick_size: opt(str({ max: 64 })),
});

export const wsPriceChangeEvent = obj({
  event_type: lit("price_change"),
  market: str({ max: 80 }),
  price_changes: arr(
    obj({
      asset_id: wsAssetId,
      price: str({ max: 64 }),
      size: str({ max: 64 }),
      side: enm(["BUY", "SELL"]),
    }),
    1000,
  ),
  timestamp: wsTimestamp,
});

export const wsLastTradePriceEvent = obj({
  event_type: lit("last_trade_price"),
  asset_id: wsAssetId,
  market: str({ max: 80 }),
  price: str({ max: 64 }),
  size: str({ max: 64 }),
  side: enm(["BUY", "SELL"]),
  timestamp: wsTimestamp,
});

export const wsBestBidAskEvent = obj({
  event_type: lit("best_bid_ask"),
  asset_id: wsAssetId,
  market: str({ max: 80 }),
  best_bid: str({ max: 64 }),
  best_ask: str({ max: 64 }),
  spread: str({ max: 64 }),
  timestamp: wsTimestamp,
});

export const wsTickSizeChangeEvent = obj({
  event_type: lit("tick_size_change"),
  asset_id: wsAssetId,
  market: str({ max: 80 }),
  old_tick_size: str({ max: 64 }),
  new_tick_size: str({ max: 64 }),
  timestamp: wsTimestamp,
});

export const wsMarketResolvedEvent = obj({
  event_type: lit("market_resolved"),
  id: opt(str({ max: 80 })),
  market: str({ max: 80 }),
  assets_ids: arr(wsAssetId, 100),
  winning_asset_id: str({ max: 80 }),
  winning_outcome: str({ max: 200 }),
  timestamp: wsTimestamp,
});

/* User-channel WebSocket events */

export const wsUserOrderEvent = obj({
  event_type: lit("order"),
  id: str({ max: 128 }),
  type: enm(["PLACEMENT", "UPDATE", "CANCELLATION"]),
  status: opt(str({ max: 32 })),
  market: opt(str({ max: 80 })),
  asset_id: opt(str({ max: 80 })),
  side: opt(str({ max: 8 })),
  original_size: opt(str({ max: 64 })),
  size_matched: opt(str({ max: 64 })),
  price: opt(str({ max: 32 })),
  outcome: optNull(text),
  order_type: opt(str({ max: 8 })),
  expiration: opt(str({ max: 32 })),
  created_at: opt(str({ max: 32 })),
  maker_address: opt(str({ max: 64 })),
  owner: opt(str({ max: 64 })),
  order_owner: opt(str({ max: 64 })),
  associate_trades: optNull(arr(str({ max: 128 }), 64)),
  timestamp: wsTimestamp,
});

export const wsUserTradeEvent = obj({
  event_type: lit("trade"),
  type: lit("TRADE"),
});

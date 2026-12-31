import type { HyperliquidL1Action, HyperliquidL1Order } from "@qntx/wallet/protocol";

import { parseDecimal } from "../spi.ts";
import type {
  HyperliquidMarkets,
  MetaAndAssetCtxsResponse,
  SpotMetaAndAssetCtxsResponse,
} from "./markets.ts";
import { limitPrice, meetsMinimum, roundSize, slippagePrice } from "./numbers.ts";
import type { HyperliquidMarket, OrderSide } from "./numbers.ts";
import { hex, invalid, isCloid, isNonNegInt, unavailable } from "./wire.ts";

/** An asset the main DEX can trade — the wire `a` plus the market's rounding context. */
export type HyperliquidAsset = {
  readonly asset: number;
  readonly szDecimals: number;
  readonly market: HyperliquidMarket;
  readonly maxLeverage?: number;
};

/** TP/SL parameters shared by attached children and standalone trigger orders. */
export type HyperliquidTriggerParams = {
  readonly triggerPx: string;
  /** `true` (default): a market trigger — the fill cap is the slippage price. */
  readonly market?: boolean;
  /** The cap `p` on the wire. Optional for market triggers; required for limit triggers. */
  readonly price?: string;
  /** Cap distance for market triggers without an explicit `price` — required then. */
  readonly slippageBps?: number;
};

/** What kind of order `place` builds. `market` is an IOC limit at a slippage cap. */
export type HyperliquidOrderKind =
  | { readonly kind: "limit"; readonly price: string; readonly tif?: "Gtc" | "Ioc" | "Alo" }
  | { readonly kind: "market"; readonly slippageBps: number; readonly price?: string }
  | ({ readonly kind: "trigger"; readonly tpsl: "tp" | "sl" } & HyperliquidTriggerParams);

/** One order to place — the entry; `takeProfit`/`stopLoss` attach reduce-only children. */
export type HyperliquidOrderParams = {
  readonly coin: string;
  readonly side: OrderSide;
  readonly size: string;
  readonly reduceOnly?: boolean;
  readonly order: HyperliquidOrderKind;
  readonly takeProfit?: HyperliquidTriggerParams;
  readonly stopLoss?: HyperliquidTriggerParams;
  /** Position TP/SL: the trigger sizes to the whole position (`positionTpsl` grouping). */
  readonly positionTpsl?: boolean;
};

/** `modify`/`batchModify` change a resting order — no attached children, no grouping. */
export type HyperliquidModifyParams = {
  readonly coin: string;
  readonly side: OrderSide;
  readonly size: string;
  readonly reduceOnly?: boolean;
  readonly order: HyperliquidOrderKind;
};

type Modify = { readonly oid: number | string; readonly cloid?: string } & HyperliquidModifyParams;
type Cancel = { readonly coin: string; readonly oid: number };
type CancelByCloid = { readonly coin: string; readonly cloid: string };
type Action<P> = (params: P) => Promise<HyperliquidL1Action>;
export type HyperliquidActions = {
  readonly place: (
    params: HyperliquidOrderParams,
  ) => Promise<{ action: HyperliquidL1Action; price: string }>;
  readonly modify: Action<Modify>;
  readonly batchModify: Action<ReadonlyArray<Modify>>;
  readonly cancel: Action<ReadonlyArray<Cancel>>;
  readonly cancelByCloid: Action<ReadonlyArray<CancelByCloid>>;
  readonly cancelBatches: (entries: ReadonlyArray<Cancel>) => Promise<HyperliquidL1Action[]>;
  readonly twapCancel: Action<{ coin: string; twapId: number }>;
  readonly setLeverage: Action<{
    coin: string;
    leverage: number;
    marginMode: "cross" | "isolated";
  }>;
  readonly adjustMargin: Action<{ coin: string; amount: string }>;
  readonly resolve: (coin: string) => Promise<HyperliquidAsset>;
  readonly coin: (asset: number) => string;
};

export const cloidOf = (random: (length: number) => Uint8Array): string => `0x${hex(random(16))}`;

export const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
    Object.freeze(value);
  }
  return value;
};

// Keep metadata reads sequential: the first cache fill serves the entire batch.
async function collect<T, U>(
  items: ReadonlyArray<T>,
  build: (item: T) => Promise<U>,
): Promise<U[]> {
  const result = [];
  for (const item of items) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- share the resolved universe.
    result.push(await build(item));
  }
  return result;
}
const cloid = (value: string): string => (isCloid(value) ? value : invalid("not a cloid"));

export function createHyperliquidActions(options: {
  readonly markets: HyperliquidMarkets;
  readonly random: (length: number) => Uint8Array;
  readonly now: () => number;
}): HyperliquidActions {
  let meta: MetaAndAssetCtxsResponse[0] | undefined;
  let spot: SpotMetaAndAssetCtxsResponse[0] | undefined;
  const refresh = async () => {
    [[meta], [spot]] = await Promise.all([options.markets.perps(), options.markets.spot()]);
  };
  const lookup = (coin: string): HyperliquidAsset | undefined => {
    const asset = meta?.universe.findIndex((a) => a.name === coin) ?? -1;
    const perp = meta?.universe[asset];
    if (perp) {
      return { asset, szDecimals: perp.szDecimals, market: "perp", maxLeverage: perp.maxLeverage };
    }
    const pair = spot?.universe.find((a) => a.name === coin);
    const base = pair && spot?.tokens[pair.tokens[0] ?? -1];
    // Spot ids use the pair index, while size precision belongs to the base token.
    if (pair && base) {
      return { asset: 10000 + pair.index, szDecimals: base.szDecimals, market: "spot" };
    }
    return undefined;
  };
  const resolve = async (coin: string) => {
    if (/:|^#/.test(coin)) {
      invalid("unknown market");
    }
    if (!meta || !spot) {
      await refresh();
    }
    const hit = lookup(coin);
    if (hit) {
      return hit;
    }
    await refresh();
    return lookup(coin) ?? invalid("unknown market");
  };

  const perp = async (coin: string) => {
    const asset = await resolve(coin);
    return asset.market === "perp" ? asset : invalid("perps only");
  };

  /** Build in the kernel's hashing order (a,b,p,s,r,t,c), including for TP/SL and modifies. */
  const order = async (
    { coin, order: spec, side, size, reduceOnly }: HyperliquidModifyParams,
    fresh: boolean,
    id?: string,
  ): Promise<HyperliquidL1Order> => {
    const { asset: a, szDecimals, market } = await resolve(coin);
    const s = roundSize(size, szDecimals);
    const limit = (px: string) => limitPrice(px, side, szDecimals, market);
    const cap = (px: string, bps: number) => slippagePrice(px, side, bps, szDecimals, market);
    let p: string;
    let t: HyperliquidL1Order["t"];
    if (spec.kind === "market") {
      const mids = await options.markets.mids();
      const mid = mids[coin] ?? unavailable(`no mid for ${coin}`);
      p = cap(mid, spec.slippageBps);
      if (spec.price !== undefined) {
        const { assertReviewedMarketPrice } = await import("./limits.ts");
        assertReviewedMarketPrice(p, spec.price, side);
      }
      t = { limit: { tif: "Ioc" } };
    } else if (spec.kind === "trigger") {
      const triggerPx = limit(spec.triggerPx);
      const isMarket = spec.market !== false;
      if (spec.price !== undefined) {
        p = limit(spec.price);
      } else if (isMarket && spec.slippageBps !== undefined) {
        p = cap(triggerPx, spec.slippageBps);
      } else {
        invalid("missing trigger price cap");
      }
      t = { trigger: { isMarket, triggerPx, tpsl: spec.tpsl } };
    } else {
      p = limit(spec.price);
      t = { limit: { tif: spec.tif ?? "Gtc" } };
    }
    if (!meetsMinimum(p, s)) {
      invalid("below 10-quote minimum");
    }
    const c = fresh ? cloidOf(options.random) : id;
    return {
      a,
      b: side === "buy",
      p,
      s,
      r: reduceOnly === true,
      t,
      ...(c === undefined ? {} : { c }),
    };
  };
  const modified = async (params: Modify) => {
    const { oid, cloid: id } = params;
    if (typeof oid === "string") {
      cloid(oid);
    } else if (!isNonNegInt(oid)) {
      invalid();
    }
    return { oid, order: await order(params, false, id === undefined ? undefined : cloid(id)) };
  };
  const cancels = async (items: ReadonlyArray<Cancel>) =>
    collect(items, async ({ coin, oid }) => {
      if (!isNonNegInt(oid)) {
        invalid();
      }
      const { asset: a } = await resolve(coin);
      return { a, o: oid };
    });
  return {
    place: async (params) => {
      const { takeProfit, stopLoss, positionTpsl, coin, side } = params;
      const attached = takeProfit !== undefined || stopLoss !== undefined;
      const trigger = params.order.kind === "trigger";
      if (trigger ? attached : positionTpsl === true) {
        invalid("invalid TP/SL grouping");
      }
      const entry = await order(params, true);
      const orders = [entry];
      for (const [tpsl, spec] of [
        ["tp", takeProfit],
        ["sl", stopLoss],
      ] as const) {
        if (spec !== undefined) {
          orders.push(
            // oxlint-disable-next-line eslint/no-await-in-loop -- generate cloids in wire order.
            await order(
              {
                coin,
                side: side === "buy" ? "sell" : "buy",
                size: entry.s,
                reduceOnly: true,
                order: { ...spec, kind: "trigger", tpsl },
              },
              true,
            ),
          );
        }
      }
      const grouping = attached ? "normalTpsl" : positionTpsl === true ? "positionTpsl" : "na";
      return { action: deepFreeze({ type: "order", orders, grouping }), price: entry.p };
    },
    modify: async (params) => deepFreeze({ type: "modify", ...(await modified(params)) }),
    batchModify: async (items) =>
      deepFreeze({ type: "batchModify", modifies: await collect(items, modified) }),
    cancel: async (items) => deepFreeze({ type: "cancel", cancels: await cancels(items) }),
    cancelByCloid: async (items) =>
      deepFreeze({
        type: "cancelByCloid",
        cancels: await collect(items, async (item) => {
          const id = cloid(item.cloid);
          const { asset } = await resolve(item.coin);
          return { asset, cloid: id };
        }),
      }),
    cancelBatches: async (items) => {
      // Resolve all assets before the first POST. The kernel caps each batch at 64.
      const entries = await cancels(items);
      const batches: HyperliquidL1Action[] = [];
      for (let i = 0; i < entries.length; i += 64) {
        batches.push(deepFreeze({ type: "cancel", cancels: entries.slice(i, i + 64) }));
      }
      return batches;
    },
    twapCancel: async ({ coin, twapId }) => {
      const { asset: a } = await resolve(coin);
      return deepFreeze({ type: "twapCancel", a, t: twapId });
    },
    setLeverage: async ({ coin, leverage, marginMode }) => {
      const { asset, maxLeverage } = await perp(coin);
      if (
        maxLeverage === undefined ||
        !Number.isInteger(leverage) ||
        leverage < 1 ||
        leverage > maxLeverage
      ) {
        invalid("invalid leverage");
      }
      return deepFreeze({
        type: "updateLeverage",
        asset,
        isCross: marginMode === "cross",
        leverage,
      });
    },
    adjustMargin: async (params) => {
      const { asset } = await perp(params.coin);
      const { units, scale } = parseDecimal(params.amount);
      if (scale > 6) {
        invalid("invalid margin adjustment");
      }
      const ntli = Number(units * 10n ** BigInt(6 - scale));
      if (!Number.isSafeInteger(ntli) || ntli === 0) {
        invalid("invalid margin adjustment");
      }
      return deepFreeze({ type: "updateIsolatedMargin", asset, isBuy: true, ntli });
    },
    resolve,
    coin: (asset) => {
      if (asset >= 10000) {
        return (
          spot?.universe.find((pair) => 10000 + pair.index === asset)?.name ??
          invalid("unknown market")
        );
      }
      return meta?.universe[asset]?.name ?? invalid("unknown market");
    },
  };
}

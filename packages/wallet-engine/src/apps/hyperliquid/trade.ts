import { parseDecimal } from "../spi.ts";
import type { HyperliquidAccount } from "./account.ts";
import { deepFreeze } from "./actions.ts";
import type {
  HyperliquidActions,
  HyperliquidModifyParams,
  HyperliquidOrderParams,
} from "./actions.ts";
import type { HyperliquidGroup } from "./agents.ts";
import { HyperliquidError } from "./errors.ts";
import { original } from "./evidence.ts";
import type {
  HyperliquidActionOutcome,
  HyperliquidCancelOutcome,
  HyperliquidExchange,
  HyperliquidOrderOutcome,
  HyperliquidOutcomeCorrection,
} from "./exchange.ts";
import type { Scope } from "./ledger.ts";
import type { HyperliquidRecovery } from "./recovery.ts";

/** `place`/`close` results: the order outcomes plus the entry cap to show the user. */
export type HyperliquidPlaceResult = {
  readonly outcomes: ReadonlyArray<HyperliquidOrderOutcome>;
  /** The entry order's wire price — for a market order or close, the slippage cap. */
  readonly price: string;
};

export type HyperliquidTrade = {
  /**
   * Check each interrupted order, modification or numeric cancel once, without signing or posting.
   * Returns pending legs (including while offline) and consumes proven outcomes once per id/leg. A
   * modify names the original oid; a resting or filled outcome names the distinct replacement. An
   * unknown result never authorizes replay. Requires the original unlocked group and network.
   */
  readonly recover: (group: HyperliquidGroup) => Promise<ReadonlyArray<HyperliquidRecovery>>;
  /** Place one order — entry plus optional attached TP/SL children. */
  readonly place: (
    group: HyperliquidGroup,
    params: HyperliquidOrderParams,
  ) => Promise<HyperliquidPlaceResult>;
  /** Replace a resting order by oid or cloid. */
  readonly modify: (
    group: HyperliquidGroup,
    params: { readonly oid: number | string } & HyperliquidModifyParams,
  ) => Promise<HyperliquidActionOutcome>;
  /** Replace many resting orders in one signed action. */
  readonly batchModify: (
    group: HyperliquidGroup,
    modifies: ReadonlyArray<{ readonly oid: number | string } & HyperliquidModifyParams>,
  ) => Promise<ReadonlyArray<HyperliquidOrderOutcome>>;
  /** Cancel open orders by oid. */
  readonly cancel: (
    group: HyperliquidGroup,
    cancels: ReadonlyArray<{ readonly coin: string; readonly oid: number }>,
  ) => Promise<ReadonlyArray<HyperliquidCancelOutcome>>;
  /** Cancel open orders by cloid. */
  readonly cancelByCloid: (
    group: HyperliquidGroup,
    cancels: ReadonlyArray<{ readonly coin: string; readonly cloid: string }>,
  ) => Promise<ReadonlyArray<HyperliquidCancelOutcome>>;
  /** Cancel every open order of the account — one batch action per ≤64-order chunk. */
  readonly cancelAll: (group: HyperliquidGroup) => Promise<ReadonlyArray<HyperliquidCancelOutcome>>;
  /**
   * Stop a running TWAP — starting one needs no price-less action the kernel could not meter, so it
   * is not offered.
   */
  readonly twapCancel: (
    group: HyperliquidGroup,
    params: { readonly coin: string; readonly twapId: number },
  ) => Promise<HyperliquidActionOutcome>;
  /** Set cross or isolated leverage within the market's maximum. */
  readonly setLeverage: (
    group: HyperliquidGroup,
    params: {
      readonly coin: string;
      readonly leverage: number;
      readonly marginMode: "cross" | "isolated";
    },
  ) => Promise<HyperliquidActionOutcome>;
  /** Add to (positive) or remove from (negative) an isolated position's margin, in USD. */
  readonly adjustMargin: (
    group: HyperliquidGroup,
    params: { readonly coin: string; readonly amount: string },
  ) => Promise<HyperliquidActionOutcome>;
  /** Market-close the whole position of `coin` — reduce-only IOC at the slippage cap. */
  readonly close: (
    group: HyperliquidGroup,
    params: { readonly coin: string; readonly slippageBps: number },
  ) => Promise<HyperliquidPlaceResult>;
  /**
   * Late order outcomes: the exchange checks for ten minutes or until lock. Live frames prompt a
   * read; they cannot prove a replacement or fill. `recover` can also return this evidence once.
   */
  readonly corrections: {
    readonly subscribe: (
      listener: (correction: HyperliquidOutcomeCorrection) => void,
    ) => () => void;
  };
};

export function createHyperliquidTrade(options: {
  readonly actions: HyperliquidActions;
  readonly exchange: HyperliquidExchange;
  readonly account: HyperliquidAccount;
  /**
   * The builder the controller confirmed for this group — `order` actions carry `builder: {b, f}`
   * only while this returns one; never above the confirmed maximum.
   */
  readonly builderFor?: (
    group: HyperliquidGroup,
  ) => { readonly address: string; readonly feeRateTenthsBps: number } | undefined;
}): HyperliquidTrade {
  const { exchange } = options;
  const place = async (
    scope: ReturnType<HyperliquidExchange["begin"]>,
    params: HyperliquidOrderParams,
  ): Promise<HyperliquidPlaceResult> => {
    const built = await options.actions.place(params);
    const builder = options.builderFor?.(scope.group);
    const action =
      builder === undefined
        ? built.action
        : deepFreeze({
            ...built.action,
            builder: { b: builder.address.toLowerCase(), f: builder.feeRateTenthsBps },
          });
    return {
      outcomes: await exchange.order(scope, action),
      price: built.price,
    };
  };

  const resolvedModify = async (
    scope: Scope,
    params: HyperliquidModifyParams & { readonly oid: number | string },
  ) => ({ ...params, ...(await original(options.account, scope, params.coin, params.oid)) });

  return {
    recover: exchange.recover,
    place: async (group, params) => place(exchange.begin(group), params),
    modify: async (group, params) => {
      const scope = exchange.begin(group);
      const resolved = await resolvedModify(scope, params);
      return exchange.action(
        { ...scope, originalTimes: [resolved.timestamp] },
        await options.actions.modify(resolved),
      );
    },
    batchModify: async (group, modifies) => {
      const scope = exchange.begin(group);
      if (modifies.length > 64) {
        throw new HyperliquidError("busy", "too many orders");
      }
      const resolved = await Promise.all(
        modifies.map(async (params) => resolvedModify(scope, params)),
      );
      return exchange.order(
        { ...scope, originalTimes: resolved.map((item) => item.timestamp) },
        await options.actions.batchModify(resolved),
      );
    },
    cancel: async (group, cancels) =>
      exchange.cancel(exchange.begin(group), await options.actions.cancel(cancels)),
    cancelByCloid: async (group, cancels) =>
      exchange.cancel(exchange.begin(group), await options.actions.cancelByCloid(cancels)),
    cancelAll: async (group) => {
      const scope = exchange.begin(group);
      const open = await options.account.openOrders({ user: scope.master });
      const entries = [];
      for (const order of open) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- meta resolves from cache after the first.
        const asset = await options.actions.resolve(order.coin);
        entries.push({ a: asset.asset, o: order.oid });
      }
      const outcomes: HyperliquidCancelOutcome[] = [];
      for (const batch of options.actions.cancelBatches(entries)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential posts keep nonce order simple.
        outcomes.push(...(await exchange.cancel(scope, batch)));
      }
      return outcomes;
    },
    twapCancel: async (group, params) =>
      exchange.action(exchange.begin(group), await options.actions.twapCancel(params)),
    setLeverage: async (group, params) =>
      exchange.action(exchange.begin(group), await options.actions.setLeverage(params)),
    adjustMargin: async (group, params) =>
      exchange.action(exchange.begin(group), await options.actions.adjustMargin(params)),
    close: async (group, params) => {
      const scope = exchange.begin(group);
      const state = await options.account.state({ user: scope.master });
      const position = state.assetPositions.find((entry) => entry.position.coin === params.coin);
      const szi = position === undefined ? undefined : position.position.szi;
      if (szi === undefined || parseDecimal(szi).units === 0n) {
        throw new HyperliquidError("invalid-input", `no open position in ${params.coin}`);
      }
      return place(scope, {
        coin: params.coin,
        side: szi.startsWith("-") ? "buy" : "sell",
        size: szi.replace(/^-/, ""),
        reduceOnly: true,
        order: { kind: "market", slippageBps: params.slippageBps },
      });
    },
    corrections: options.exchange.corrections,
  };
}

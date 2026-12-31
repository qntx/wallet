import { parseDecimal } from "../spi.ts";
import type { HyperliquidAccount } from "./account.ts";
import { deepFreeze } from "./actions.ts";
import type {
  HyperliquidActions,
  HyperliquidModifyParams,
  HyperliquidOrderParams,
} from "./actions.ts";
import type { HyperliquidGroup, HyperliquidAgentRegistry } from "./agents.ts";
import type {
  HyperliquidActionOutcome,
  HyperliquidCancelOutcome,
  HyperliquidExchange,
  HyperliquidOrderOutcome,
  HyperliquidOutcomeCorrection,
} from "./exchange.ts";
import { invalid, isCloid, orderDetail, readRecord, readString } from "./wire.ts";

/** `place`/`close` results: the order outcomes plus the entry cap to show the user. */
export type HyperliquidPlaceResult = {
  readonly outcomes: ReadonlyArray<HyperliquidOrderOutcome>;
  /** The entry order's wire price — for a market order or close, the slippage cap. */
  readonly price: string;
};

export type HyperliquidTrade = {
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
   * Corrections for orders whose outcome was `unknown`: the exchange re-asks them by cloid for ten
   * minutes after the call returned and learns others from live user-view frames. Nothing is ever
   * re-sent.
   */
  readonly corrections: {
    readonly subscribe: (
      listener: (correction: HyperliquidOutcomeCorrection) => void,
    ) => () => void;
  };
};

/** The original order's cloid for a numeric modify oid, or an invalid-input refusal before signing. */
const openOrderCloid = (result: unknown, oid: number): string | undefined => {
  const detail = orderDetail(result);
  const order = readRecord(detail?.["order"]);
  if (detail?.["status"] !== "open" || order === undefined) {
    invalid(`order ${oid} is not open`);
  }
  const lowered = readString(order["cloid"])?.toLowerCase();
  if (lowered !== undefined && !isCloid(lowered)) {
    invalid(`order ${oid} has a malformed cloid`);
  }
  return lowered;
};

export function createHyperliquidTrade(options: {
  readonly actions: HyperliquidActions;
  readonly exchange: HyperliquidExchange;
  readonly account: HyperliquidAccount;
  readonly registry: HyperliquidAgentRegistry;
  /**
   * The builder the controller confirmed for this group — `order` actions carry `builder: {b, f}`
   * only while this returns one; never above the confirmed maximum.
   */
  readonly builderFor:
    | ((
        group: HyperliquidGroup,
      ) => { readonly address: string; readonly feeRateTenthsBps: number } | undefined)
    | undefined;
}): HyperliquidTrade {
  const { actions, exchange, account, registry } = options;
  const place = async (
    group: HyperliquidGroup,
    params: HyperliquidOrderParams,
  ): Promise<HyperliquidPlaceResult> => {
    const built = await actions.place(params);
    const builder = options.builderFor?.(group);
    const action =
      builder === undefined
        ? built.action
        : deepFreeze({
            ...built.action,
            builder: { b: builder.address.toLowerCase(), f: builder.feeRateTenthsBps },
          });
    return {
      outcomes: await exchange.order(group, action),
      price: built.price,
    };
  };

  const resolvedModify = async <T extends { readonly oid: number | string }>(
    group: HyperliquidGroup,
    params: T,
  ): Promise<T & { readonly cloid?: string }> => {
    const { oid } = params;
    const cloid =
      typeof oid === "string"
        ? oid
        : openOrderCloid(
            await account.orderStatus({ user: registry.require(group).owner, oid }),
            oid,
          );
    return cloid === undefined ? params : { ...params, cloid };
  };

  return {
    place,
    modify: async (group, params) =>
      exchange.action(group, await actions.modify(await resolvedModify(group, params))),
    batchModify: async (group, modifies) =>
      exchange.order(
        group,
        await actions.batchModify(
          await Promise.all(modifies.map(async (params) => resolvedModify(group, params))),
        ),
      ),
    cancel: async (group, cancels) => exchange.cancel(group, await actions.cancel(cancels)),
    cancelByCloid: async (group, cancels) =>
      exchange.cancel(group, await actions.cancelByCloid(cancels)),
    cancelAll: async (group) => {
      const open = await account.openOrders({ user: registry.require(group).owner });
      const outcomes: HyperliquidCancelOutcome[] = [];
      for (const batch of await actions.cancelBatches(open)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential posts keep nonce order simple.
        outcomes.push(...(await exchange.cancel(group, batch)));
      }
      return outcomes;
    },
    twapCancel: async (group, params) => exchange.action(group, await actions.twapCancel(params)),
    setLeverage: async (group, params) => exchange.action(group, await actions.setLeverage(params)),
    adjustMargin: async (group, params) =>
      exchange.action(group, await actions.adjustMargin(params)),
    close: async (group, params) => {
      const state = await account.state({ user: registry.require(group).owner });
      const szi = state.assetPositions.find((entry) => entry.position.coin === params.coin)
        ?.position.szi;
      if (szi === undefined || parseDecimal(szi).units === 0n) {
        invalid(`no open position in ${params.coin}`);
      }
      return place(group, {
        coin: params.coin,
        side: szi.startsWith("-") ? "buy" : "sell",
        size: szi.replace(/^-/, ""),
        reduceOnly: true,
        order: { kind: "market", slippageBps: params.slippageBps },
      });
    },
    corrections: exchange.corrections,
  };
}

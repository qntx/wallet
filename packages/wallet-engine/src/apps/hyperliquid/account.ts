import type {
  ClearinghouseStateParameters,
  ClearinghouseStateResponse,
  ExtraAgentsResponse,
  FrontendOpenOrdersParameters,
  FrontendOpenOrdersResponse,
  InfoConfig,
  MaxBuilderFeeResponse,
  OrderStatusParameters,
  OrderStatusResponse,
  PortfolioResponse,
  SpotClearinghouseStateParameters,
  SpotClearinghouseStateResponse,
  UserFeesResponse,
  UserFillsParameters,
  UserFillsResponse,
  UserFundingParameters,
  UserFundingResponse,
  UserRateLimitResponse,
  UserRoleResponse,
} from "@nktkas/hyperliquid/api/info";

import { info } from "./wire.ts";

/** Every account read addresses the master account — agents query it lowercased. */
export type HyperliquidAccount = {
  /** Perpetual margin summary and open positions. */
  readonly state: (params: ClearinghouseStateParameters) => Promise<ClearinghouseStateResponse>;
  /** Spot balances. */
  readonly spot: (
    params: SpotClearinghouseStateParameters,
  ) => Promise<SpotClearinghouseStateResponse>;
  /** Open orders with frontend display fields (triggers, TP/SL info). */
  readonly openOrders: (
    params: FrontendOpenOrdersParameters,
  ) => Promise<FrontendOpenOrdersResponse>;
  /** The account's fills, optionally aggregated by time. */
  readonly fills: (params: UserFillsParameters) => Promise<UserFillsResponse>;
  /** Funding payments and non-funding ledger updates over `[startTime, endTime)`. */
  readonly funding: (params: UserFundingParameters) => Promise<UserFundingResponse>;
  /** The account's portfolio breakdown over the standard windows. */
  readonly portfolio: (user: string) => Promise<PortfolioResponse>;
  /** The account's REST rate-limit standing. */
  readonly rateLimit: (user: string) => Promise<UserRateLimitResponse>;
  /** Fee schedule and discounts for the account. */
  readonly fees: (user: string) => Promise<UserFeesResponse>;
  /** Order status by oid or cloid — `{status:"order"}` or `{status:"unknownOid"}`. */
  readonly orderStatus: (params: OrderStatusParameters) => Promise<OrderStatusResponse>;
  /** Named API wallets (agents) the account has approved. */
  readonly extraAgents: (user: string) => Promise<ExtraAgentsResponse>;
  /** The builder fee the account approved for `builder`, in tenths of a bp. */
  readonly maxBuilderFee: (user: string, builder: string) => Promise<MaxBuilderFeeResponse>;
  /** `missing`/`user`/`agent`/`vault`/`subAccount` — gates enabling an agent. */
  readonly role: (user: string) => Promise<UserRoleResponse>;
};

export type {
  ClearinghouseStateResponse,
  ExtraAgentsResponse,
  FrontendOpenOrdersResponse,
  MaxBuilderFeeResponse,
  OrderStatusResponse,
  PortfolioResponse,
  SpotClearinghouseStateResponse,
  UserFeesResponse,
  UserFillsResponse,
  UserFundingResponse,
  UserRateLimitResponse,
  UserRoleResponse,
} from "@nktkas/hyperliquid/api/info";

export function createHyperliquidAccount(config: InfoConfig): HyperliquidAccount {
  return {
    state: async (params) => info(config, "clearinghouseState", params),
    spot: async (params) => info(config, "spotClearinghouseState", params),
    openOrders: async (params) => info(config, "frontendOpenOrders", params),
    fills: async (params) => info(config, "userFills", params),
    funding: async (params) => info(config, "userFunding", params),
    portfolio: async (user) => info(config, "portfolio", { user }),
    rateLimit: async (user) => info(config, "userRateLimit", { user }),
    fees: async (user) => info(config, "userFees", { user }),
    orderStatus: async (params) => info(config, "orderStatus", params),
    extraAgents: async (user) => info(config, "extraAgents", { user }),
    maxBuilderFee: async (user, builder) => info(config, "maxBuilderFee", { user, builder }),
    role: async (user) => info(config, "userRole", { user }),
  };
}

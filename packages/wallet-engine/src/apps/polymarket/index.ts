/**
 * `@qntx/wallet-engine/apps/polymarket` — the Polymarket app: `polymarket(config)` returns the
 * definition `createApps` lists, and this entry carries the provider's whole surface
 * (market/account reads, kernel-described order signing, live book/account views, pUSD funding
 * through the request pipeline and the host's builder-signed relayer). A host that never imports it
 * bundles none of it.
 *
 * `PolymarketMarket.terms` is present only when Gamma supplies complete rules, a resolution source,
 * a category and an unambiguous parent event (`eventId`, `eventSlug`) for the same ordered
 * outcome/asset pairs and dispute state. Display the venue text as plain text, not HTML. The source
 * is not the resolution status or a URL to fetch. Use `terms.eventSlug` with `markets.event()` to
 * open the parent. Discovery uses only its response; `markets.market()` may read one parent event
 * to verify the match.
 *
 * For collateral, supply independent wallet-wide settlement evidence and the host's group-change
 * subscription: `polymarket({ settlement, onSelectedGroup: engine.accounts.onSelectedGroup })`.
 * Switching groups, even temporarily, invalidates an in-flight read. `account.balance` and
 * collateral `refreshAllowance` report total and available micro-pUSD under the venue's [balance
 * requirements](https://docs.polymarket.com/concepts/order-lifecycle). Neither the CLOB balance nor
 * [wallet orders](https://docs.polymarket.com/api-reference/trade/get-wallet-open-orders) prove
 * settlement alone. Re-read before spending; never substitute the total on failure.
 */
export { polymarket } from "./app.ts";
export type { AppsPolymarketConfig } from "./app.ts";
export type { PolymarketSettlement } from "./collateral.ts";
export { PolymarketError } from "./errors.ts";
export type {
  PolymarketErrorCategory,
  PolymarketRemainingApproval,
  PolymarketRemainingRevocation,
} from "./errors.ts";
export type {
  PolymarketBuilder,
  PolymarketBuilderFeeRates,
  PolymarketProvider,
  PolymarketRelayerSubmitRequest,
  PolymarketRelayerSubmitResponse,
} from "./provider.ts";
export type {
  PolymarketBook,
  PolymarketClobMarket,
  PolymarketEvent,
  PolymarketEventsParams,
  PolymarketHistoryParams,
  PolymarketMarket,
  PolymarketMarkets,
  PolymarketPricePoint,
  PolymarketResolution,
} from "./markets.ts";
export type {
  PolymarketAccount,
  PolymarketAccountReads,
  PolymarketActivity,
  PolymarketActivityParams,
  PolymarketApproval,
  PolymarketApprovals,
  PolymarketBalance,
  PolymarketOpenOrdersParams,
  PolymarketOrder,
  PolymarketPage,
  PolymarketPnl,
  PolymarketPnlParams,
  PolymarketPnlPoint,
  PolymarketPosition,
  PolymarketPositionsParams,
  PolymarketTokenBalance,
  PolymarketTrade,
  PolymarketTradesParams,
} from "./account.ts";
export type { PolymarketWalletCandidates, PolymarketWallets } from "./wallets.ts";
export type {
  PolymarketExchangeDomain,
  PolymarketFeeEstimate,
  PolymarketFeeSchedule,
  PolymarketLimitParams,
  PolymarketMarketParams,
  PolymarketOrderDraft,
  PolymarketOrderRole,
  PolymarketOrderType,
  PolymarketQuote,
  PolymarketQuoteFees,
  PolymarketSide,
} from "./orders.ts";
export type {
  PolymarketCancelAttempt,
  PolymarketCancelResult,
  PolymarketOrderOutcome,
  PolymarketOutcomeCorrection,
  PolymarketPlaceParams,
  PolymarketPlacedOrder,
  PolymarketRecoveredOrder,
  PolymarketRejectReason,
  PolymarketTrading,
} from "./trade.ts";
export type {
  PolymarketAccountLiveData,
  PolymarketBookData,
  PolymarketBookLevel,
  PolymarketLive,
  PolymarketLiveState,
  PolymarketLiveView,
  PolymarketMarketData,
} from "./live.ts";
export type {
  PolymarketActionOutcome,
  PolymarketDeposit,
  PolymarketFunding,
  PolymarketPendingAction,
  PolymarketStablecoin,
} from "./funding.ts";
export type { PolymarketPositionPreview, PolymarketPositions } from "./positions.ts";
export type { PolymarketRelayRecord, PolymarketRelayStatus } from "./relay.ts";
export type { RelayerCall } from "./relayer.ts";
export type {
  PolymarketAccountState,
  PolymarketDetail,
  PolymarketGroupState,
  PolymarketStep,
} from "./state.ts";
export type {
  PolymarketTestRouteConfig,
  PolymarketTestRouteContracts,
  PolymarketTestRouteHosts,
} from "./venue.ts";

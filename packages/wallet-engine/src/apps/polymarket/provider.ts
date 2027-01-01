/**
 * The Polymarket provider facade — unauthenticated market reads, account reads scoped to the
 * located wallet, L2-authenticated reads HMAC'd in the engine over the group's stored credentials,
 * order placement through a kernel-described `TypedDataSign` approval, live book/account views over
 * the injected socket, and pUSD funding through the request pipeline and the builder-signed
 * relayer.
 */
import type { Wallet } from "@qntx/wallet";
import { WalletError } from "@qntx/wallet";
import type { ChainsApi } from "@qntx/wallet/chains";

import type {
  AppAvailability,
  AppGroup,
  AppNetworks,
  AppRequests,
  AppSocket,
  AppStorage,
  EngineLogger,
  SetTimer,
} from "../spi.ts";
import { createPolymarketAccount } from "./account.ts";
import type { PolymarketAccountReads } from "./account.ts";
import { createPolymarketChain } from "./chain.ts";
import { createCollateralGuard, updateCollateral } from "./collateral.ts";
import type { CollateralOptions } from "./collateral.ts";
import type { PolymarketCredentialStore } from "./credentials.ts";
import { PolymarketError } from "./errors.ts";
import { createPolymarketFunding } from "./funding.ts";
import type { PolymarketFunding } from "./funding.ts";
import { createPolymarketHttp } from "./http.ts";
import { createPolymarketL2 } from "./l2.ts";
import { createPolymarketLive } from "./live.ts";
import type { PolymarketLive } from "./live.ts";
import { createPolymarketMarkets } from "./markets.ts";
import type { PolymarketMarkets } from "./markets.ts";
import { createPolymarketPositions } from "./positions.ts";
import { createPolymarketRelay } from "./relay.ts";
import type { PolymarketRelay, PolymarketRelayStatus } from "./relay.ts";
import { createPolymarketRelayer, validatePolymarketBuilder } from "./relayer.ts";
import type { PolymarketBuilder } from "./relayer.ts";
import { createPolymarketTrade } from "./trade.ts";
import type { PolymarketTrading } from "./trade.ts";
import { resolvePolymarketVenue, venueClients } from "./venue.ts";
import type { PolymarketTestRouteConfig } from "./venue.ts";
import { createPolymarketWallets } from "./wallets.ts";

export type {
  PolymarketBuilder,
  PolymarketBuilderFeeRates,
  PolymarketRelayerSubmitRequest,
  PolymarketRelayerSubmitResponse,
} from "./relayer.ts";

export type PolymarketProviderOptions = CollateralOptions & {
  readonly fetch: typeof globalThis.fetch;
  readonly setTimer: SetTimer;
  readonly now: () => number;
  readonly timeoutMs?: number;
  /** The wallet the kernel signs orders for. */
  readonly wallet: Wallet;
  /**
   * The group's `evm.bip44` account on Polygon — the apps context's account seam; absent on a
   * reads-only provider, whose order signing throws `not-enabled` first.
   */
  readonly account?: ChainsApi["account"];
  /** The group's stored CLOB credentials — built from `context.storage` by the app definition. */
  readonly credentials: PolymarketCredentialStore;
  /** The encrypted apps store — the relay record lives here, scoped per group. */
  readonly storage: AppStorage;
  /** The approval pipeline orders are signed through. */
  readonly requests: Pick<AppRequests, "prepare" | "outcome" | "checkpoint">;
  /** Order salts come from this — 8 bytes → 53-bit. */
  readonly random: (length: number) => Uint8Array;
  /** The Polygon RPC `locate` proves account-wallet code against — a relayer hint is never proof. */
  readonly networks: AppNetworks;
  /** The gateway availability for `polymarket` — `undefined` refuses BUY orders (fail closed). */
  readonly availability: () => AppAvailability | undefined;
  /** The WebSocket factory live views stream over — `(url) => new WebSocket(url)`. */
  readonly socket: (url: string) => AppSocket;
  readonly logger: EngineLogger;
  /** The host's Remote Builder Signing oracle for relayer submits — validated by `createApps`. */
  readonly builder?: PolymarketBuilder;
  /** Isolated non-production test-route venue configuration (`eip155:80002`). */
  readonly testRoute?: PolymarketTestRouteConfig;
};

export type PolymarketProvider = {
  readonly markets: PolymarketMarkets;
  readonly account: PolymarketAccountReads;
  readonly trade: PolymarketTrading;
  readonly live: PolymarketLive;
  readonly fund: PolymarketFunding;
  /** The relayer operations record — `reconcile` a persisted batch from chain facts. */
  readonly relay: {
    readonly reconcile: (group: AppGroup) => Promise<PolymarketRelayStatus>;
  };
};

const isEvmAddress = (address: string): address is `0x${string}` =>
  /^0x[0-9a-fA-F]{40}$/.test(address);

export function createPolymarketProvider(options: PolymarketProviderOptions): PolymarketProvider & {
  readonly updateCollateral: (group: AppGroup) => Promise<void>;
  readonly relayOps: PolymarketRelay;
  readonly signerOf: (group: AppGroup) => Promise<`0x${string}`>;
} {
  validatePolymarketBuilder(options, options.builder);
  const venue = resolvePolymarketVenue(options.testRoute);
  const beforeRequest = venue.isTest
    ? () => {
        venueClients(options.networks, venue);
      }
    : undefined;
  beforeRequest?.();
  const http = createPolymarketHttp({
    fetch: options.fetch,
    setTimer: options.setTimer,
    now: options.now,
    clobHost: venue.hosts.clob,
    ...(beforeRequest === undefined ? {} : { beforeRequest }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const signerOf = async (group: AppGroup): Promise<`0x${string}`> => {
    if (options.account === undefined) {
      throw new PolymarketError("not-enabled", "no account api");
    }
    let resolved;
    try {
      resolved = await options.account({
        walletId: group.walletId,
        groupIndex: group.groupIndex,
        template: "evm.bip44",
        network: venue.network,
      });
    } catch (error) {
      /* A lock landing between the store read and this derivation is the same gate — the
         session close is event-ordered, so a kernel `locked` still maps to unlock-required. */
      if (error instanceof WalletError && error.code === "locked") {
        throw new PolymarketError("unlock-required", "vault locked", { cause: error });
      }
      throw error;
    }
    if (!("address" in resolved) || !isEvmAddress(resolved.address)) {
      throw new PolymarketError("unavailable", "the group has no EVM address");
    }
    return resolved.address;
  };
  const guard = createCollateralGuard({ ...options, venue });
  const wallets = createPolymarketWallets(http, options.networks, venue);
  const l2 = createPolymarketL2({
    write: guard.write,
    http,
    credentials: options.credentials,
    signerOf,
    now: options.now,
    clobHost: venue.hosts.clob,
  });
  const account = createPolymarketAccount({
    http,
    l2,
    wallets,
    collateral: async (group, refresh) => guard.read(group, refresh, l2, wallets),
    signerOf,
    dataHost: venue.hosts.data,
  });
  const markets = createPolymarketMarkets(http, venue.hosts);
  const chain = createPolymarketChain(options.networks, venue);
  const relayer = createPolymarketRelayer({
    http,
    setTimer: options.setTimer,
    now: options.now,
    venue,
    ...(options.builder === undefined ? {} : { builder: options.builder }),
  });
  const relayerOps = createPolymarketRelay({
    random: options.random,
    chain,
    relayer: {
      ...relayer,
      submitBatch: async (input) => guard.write(async () => relayer.submitBatch(input)),
    },
    storage: options.storage,
    requests: options.requests,
    logger: options.logger,
    now: options.now,
    venue,
  });
  const positions = createPolymarketPositions({
    account,
    chain,
    relay: relayerOps,
    hasBuilder: options.builder !== undefined,
    venue,
  });
  const tradeBase = createPolymarketTrade({
    l2,
    account,
    markets,
    storage: options.storage,
    requests: options.requests,
    wallet: options.wallet,
    random: options.random,
    now: options.now,
    setTimer: options.setTimer,
    availability: options.availability,
    venue,
    ...(options.builder === undefined ? {} : { builder: options.builder }),
  });
  /* Redeem/merge sit on the trading surface — they close positions out, never open them. */
  const trade: PolymarketTrading = {
    ...tradeBase,
    redeem: positions.redeem,
    merge: positions.merge,
  };
  const live = createPolymarketLive({
    account,
    invalidate: guard.stream,
    credentials: options.credentials,
    socket: options.socket,
    setTimer: options.setTimer,
    now: options.now,
    random: options.random,
    wallet: options.wallet,
    logger: options.logger,
    urls: venue.hosts,
    ...(beforeRequest === undefined ? {} : { beforeConnect: beforeRequest }),
  });
  const fund = createPolymarketFunding({
    account,
    chain,
    relay: relayerOps,
    hasBuilder: options.builder !== undefined,
    venue,
    requests: {
      prepare: options.requests.prepare,
      outcome: async (id) => guard.write(async () => options.requests.outcome(id)),
    },
  });
  return {
    updateCollateral: async (group) => updateCollateral(l2, group),
    relayOps: relayerOps,
    signerOf,
    markets,
    account,
    trade,
    live,
    fund,
    relay: { reconcile: async (group) => relayerOps.reconcile(group) },
  };
}

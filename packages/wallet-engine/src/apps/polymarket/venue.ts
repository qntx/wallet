/**
 * Venue configuration for production Polygon (eip155:137) vs isolated non-production test routes
 * (eip155:80002). Test routes never fall back to production hosts, factories, contracts, RPCs, or
 * credential storage records.
 */
import { keccak256, toHex } from "viem";
import type { PublicClient } from "viem";

import type { AppNetworks } from "../spi.ts";
import {
  BINARY_MODULE,
  CLOB_HOST,
  COLLATERAL_OFFRAMP,
  COLLATERAL_ONRAMP,
  CONDITIONAL_TOKENS,
  CTF_COLLATERAL_ADAPTER,
  CTF_EXCHANGE_V3,
  DATA_HOST,
  DEPOSIT_WALLET_BEACON,
  DEPOSIT_WALLET_FACTORY,
  DEPOSIT_WALLET_IMPLEMENTATION,
  EXCHANGE_CHAIN_ID,
  GAMMA_HOST,
  MARKET_WS_URL,
  NEG_RISK_CTF_COLLATERAL_ADAPTER,
  NEG_RISK_MODULE,
  POSITION_MANAGER,
  RELAYER_HOST,
  ROUTER,
  SAFE_FACTORY,
  USDC,
  USDC_E,
  USER_WS_URL,
  WRAPPED_COLLATERAL,
} from "./constants.ts";
import { PolymarketError } from "./errors.ts";

export type PolymarketTestRouteHosts = {
  readonly gamma: string;
  readonly clob: string;
  readonly data: string;
  readonly relayer: string;
  readonly marketWs: string;
  readonly userWs: string;
};

export type PolymarketTestRouteContracts = {
  readonly depositWalletFactory: `0x${string}`;
  readonly depositWalletBeacon: `0x${string}`;
  readonly depositWalletImplementation: `0x${string}`;
  readonly safeFactory: `0x${string}`;
  readonly conditionalTokens?: `0x${string}`;
};

export type PolymarketTestRouteConfig = {
  readonly network: "eip155:80002";
  readonly hosts: PolymarketTestRouteHosts;
  readonly contracts: PolymarketTestRouteContracts;
};

export type PolymarketVenueContracts = {
  readonly depositWalletFactory: `0x${string}`;
  readonly depositWalletBeacon: `0x${string}`;
  readonly depositWalletImplementation: `0x${string}`;
  readonly safeFactory: `0x${string}`;
  readonly ctfExchangeV3?: `0x${string}`;
  readonly conditionalTokens: `0x${string}`;
};

export type PolymarketVenue = {
  readonly isTest: boolean;
  readonly network: "eip155:137" | "eip155:80002";
  readonly chainId: 137 | 80002;
  readonly chainIdHex: "0x89" | "0x13882";
  readonly hosts: PolymarketTestRouteHosts;
  readonly contracts: PolymarketVenueContracts;
  readonly storage: {
    readonly credentials: string;
    readonly relay: string;
    readonly orders: string;
  };
};

const PROD_CONTRACTS: PolymarketVenueContracts = {
  depositWalletFactory: DEPOSIT_WALLET_FACTORY,
  depositWalletBeacon: DEPOSIT_WALLET_BEACON,
  depositWalletImplementation: DEPOSIT_WALLET_IMPLEMENTATION,
  safeFactory: SAFE_FACTORY,
  ctfExchangeV3: CTF_EXCHANGE_V3,
  conditionalTokens: CONDITIONAL_TOKENS,
};

export const PRODUCTION_VENUE: PolymarketVenue = {
  isTest: false,
  network: "eip155:137",
  chainId: EXCHANGE_CHAIN_ID,
  chainIdHex: "0x89",
  hosts: {
    gamma: GAMMA_HOST,
    clob: CLOB_HOST,
    data: DATA_HOST,
    relayer: RELAYER_HOST,
    marketWs: MARKET_WS_URL,
    userWs: USER_WS_URL,
  },
  contracts: PROD_CONTRACTS,
  storage: { credentials: "eip155:137", relay: "relay", orders: "orders" },
};

const AMOY_CTF: `0x${string}` = "0x69308FB512518e39F9b16112fA8d994F4e2Bf8bB";
// The pinned SDK shares the V2 exchanges, pUSD and neg-risk adapter across both chains.
const productionOnly = new Set(
  [
    ...Object.values(PROD_CONTRACTS),
    POSITION_MANAGER,
    USDC,
    USDC_E,
    COLLATERAL_OFFRAMP,
    COLLATERAL_ONRAMP,
    CTF_COLLATERAL_ADAPTER,
    NEG_RISK_CTF_COLLATERAL_ADAPTER,
    ROUTER,
    BINARY_MODULE,
    NEG_RISK_MODULE,
    WRAPPED_COLLATERAL,
  ].map((address) => address.toLowerCase()),
);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PROD_RPC_RE =
  /polygon-(?:rpc|bor-rpc\.publicnode)\.com|rpc-mainnet\.matic|maticvigil\.com|polygon\.(?:llamarpc|drpc|meowrpc)\.com|1rpc\.io\/matic|polygon\.blockpi\.network|(?:polygon|matic)-mainnet|\/v1\/rpc\/eip155(?::|%3a)137/i;

const bad = (msg: string): never => {
  throw new PolymarketError("invalid-input", msg);
};
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseUrl = (v: string): URL => {
  if (typeof v !== "string") {
    return bad("invalid venue URL");
  }
  try {
    return new URL(v);
  } catch {
    return bad("invalid venue URL");
  }
};

const checkHost = (v: string, ws = false): string => {
  const u = parseUrl(v);
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  const okProto = ws
    ? u.protocol === "wss:" || (u.protocol === "ws:" && LOOPBACK.has(h))
    : u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(h));
  if (
    !okProto ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    /(?:^|\.)polymarket\.com$/.test(h)
  ) {
    return bad("isolated test host required");
  }
  return v.replace(/\/+$/, "");
};

const checkAddr = (v: `0x${string}`): `0x${string}` => {
  if (
    typeof v !== "string" ||
    !/^0x[0-9a-fA-F]{40}$/.test(v) ||
    productionOnly.has(v.toLowerCase())
  ) {
    return bad("isolated test contract required");
  }
  return v;
};

export function resolvePolymarketVenue(testRoute?: PolymarketTestRouteConfig): PolymarketVenue {
  if (testRoute === undefined) {
    return PRODUCTION_VENUE;
  }
  if (!isPlain(testRoute) || testRoute.network !== "eip155:80002") {
    return bad("testRoute.network must be eip155:80002");
  }
  const cid: unknown = Reflect.get(testRoute, "chainId");
  if (cid !== undefined && cid !== 80002) {
    return bad("testRoute.chainId mismatch");
  }
  const { hosts, contracts } = testRoute;
  if (!isPlain(hosts) || !isPlain(contracts)) {
    return bad("testRoute requires hosts and contracts");
  }
  const h: PolymarketTestRouteHosts = {
    gamma: checkHost(hosts.gamma),
    clob: checkHost(hosts.clob),
    data: checkHost(hosts.data),
    relayer: checkHost(hosts.relayer),
    marketWs: checkHost(hosts.marketWs, true),
    userWs: checkHost(hosts.userWs, true),
  };
  const depositWalletFactory = checkAddr(contracts.depositWalletFactory);
  const { conditionalTokens = AMOY_CTF } = contracts;
  const scope = `test:${keccak256(toHex(`eip155:80002|${h.clob}|${depositWalletFactory.toLowerCase()}`)).slice(2, 18)}`;
  return {
    isTest: true,
    network: "eip155:80002",
    chainId: 80002,
    chainIdHex: "0x13882",
    hosts: h,
    contracts: {
      depositWalletFactory,
      depositWalletBeacon: checkAddr(contracts.depositWalletBeacon),
      depositWalletImplementation: checkAddr(contracts.depositWalletImplementation),
      safeFactory: checkAddr(contracts.safeFactory),
      conditionalTokens: checkAddr(conditionalTokens),
    },
    storage: {
      credentials: `${scope}:eip155:80002`,
      relay: `${scope}:relay`,
      orders: `${scope}:orders`,
    },
  };
}

const norm = (raw: string) => {
  const url = parseUrl(raw);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
};
const rpcUrls = (c: PublicClient | undefined): string[] => {
  const out: string[] = [];
  for (const u of c?.chain?.rpcUrls?.default?.http ?? []) {
    out.push(norm(u));
  }
  const v: unknown = c?.transport["value"];
  if (isPlain(v)) {
    if (typeof v["url"] === "string") {
      out.push(norm(v["url"]));
    }
    const ts = v["transports"];
    if (Array.isArray(ts)) {
      for (const t of ts) {
        if (isPlain(t) && isPlain(t["value"]) && typeof t["value"]["url"] === "string") {
          out.push(norm(t["value"]["url"]));
        }
      }
    }
  }
  return out;
};

export const venueClients = (
  networks: AppNetworks,
  venue: PolymarketVenue,
): {
  primary: PublicClient;
  independent: ReturnType<AppNetworks["independentClient"]>;
} => {
  let primary: PublicClient;
  try {
    primary = networks.client(venue.network);
  } catch (error) {
    if (!venue.isTest) {
      throw error;
    }
    return bad("missing test RPC");
  }
  const independent = networks.independentClient(venue.network);
  const pair = { primary, independent };
  if (!venue.isTest) {
    return pair;
  }
  const secondary = independent.kind === "available" ? independent.client : undefined;
  if (
    (primary.chain?.id !== undefined && primary.chain.id !== venue.chainId) ||
    (secondary?.chain?.id !== undefined && secondary.chain.id !== venue.chainId)
  ) {
    bad("test route RPC chain mismatch");
  }
  const prodInd = networks.independentClient("eip155:137");
  let polygon: PublicClient | undefined;
  try {
    polygon = networks.client("eip155:137");
  } catch {
    // An Amoy-only host need not supply a Polygon client.
    polygon = undefined;
  }
  const prod = new Set([
    ...rpcUrls(polygon),
    ...rpcUrls(prodInd.kind === "available" ? prodInd.client : undefined),
  ]);
  for (const u of [...rpcUrls(primary), ...rpcUrls(secondary)]) {
    if (PROD_RPC_RE.test(u) || (/ankr\.com\/polygon/i.test(u) && !/amoy/i.test(u)) || prod.has(u)) {
      bad("production Polygon RPC");
    }
  }
  return pair;
};

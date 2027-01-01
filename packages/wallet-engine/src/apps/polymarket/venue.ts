/**
 * Venue configuration for production Polygon (eip155:137) vs isolated non-production test routes
 * (eip155:80002). Test routes never fall back to production hosts, factories, contracts, RPCs, or
 * credential storage records.
 */
import { keccak256, toHex } from "viem";
import type { PublicClient } from "viem";

import type { AppNetworks } from "../spi.ts";
import {
  CLOB_HOST,
  CONDITIONAL_TOKENS,
  CTF_EXCHANGE_V3,
  DATA_HOST,
  DEPOSIT_WALLET_BEACON,
  DEPOSIT_WALLET_FACTORY,
  DEPOSIT_WALLET_IMPLEMENTATION,
  EXCHANGE_CHAIN_ID,
  GAMMA_HOST,
  MARKET_WS_URL,
  RELAYER_HOST,
  SAFE_FACTORY,
  USER_WS_URL,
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
  readonly depositWalletBeacon?: `0x${string}`;
  readonly depositWalletImplementation?: `0x${string}`;
  readonly safeFactory?: `0x${string}`;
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
const AMOY_SAFE: `0x${string}` = "0x0000000000000000000000000000000000008002";
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PROD_RPC_RE =
  /polygon-(?:rpc|bor-rpc\.publicnode)\.com|rpc-mainnet\.matic|maticvigil\.com|polygon\.(?:llamarpc|drpc|meowrpc)\.com|1rpc\.io\/matic|polygon\.blockpi\.network|(?:polygon|matic)-mainnet|\/v1\/rpc\/eip155(?::|%3a)137/i;

const bad = (msg: string): never => {
  throw new PolymarketError("invalid-input", msg);
};
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const checkHost = (v: unknown, ws: boolean, k: string): string => {
  if (typeof v !== "string") {
    return bad(`bad testRoute.hosts.${k}`);
  }
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return bad(`bad testRoute.hosts.${k}`);
  }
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
    return bad(`isolated URL required for testRoute.hosts.${k}`);
  }
  return v.replace(/\/+$/, "");
};

const checkAddr = (v: unknown, k: string, deny: ReadonlyArray<string>): `0x${string}` => {
  if (
    typeof v !== "string" ||
    !ADDR_RE.test(v) ||
    deny.some((d) => d.toLowerCase() === v.toLowerCase())
  ) {
    return bad(`invalid testRoute.contracts.${k}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- regex verified 0x + 40 hex
  return v as `0x${string}`;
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
    gamma: checkHost(hosts.gamma, false, "gamma"),
    clob: checkHost(hosts.clob, false, "clob"),
    data: checkHost(hosts.data, false, "data"),
    relayer: checkHost(hosts.relayer, false, "relayer"),
    marketWs: checkHost(hosts.marketWs, true, "marketWs"),
    userWs: checkHost(hosts.userWs, true, "userWs"),
  };
  const depositWalletFactory = checkAddr(contracts.depositWalletFactory, "depositWalletFactory", [
    DEPOSIT_WALLET_FACTORY,
    SAFE_FACTORY,
  ]);
  const safeFactory =
    contracts.safeFactory === undefined
      ? AMOY_SAFE
      : checkAddr(contracts.safeFactory, "safeFactory", [SAFE_FACTORY, DEPOSIT_WALLET_FACTORY]);
  const conditionalTokens =
    contracts.conditionalTokens === undefined
      ? AMOY_CTF
      : checkAddr(contracts.conditionalTokens, "conditionalTokens", [CONDITIONAL_TOKENS]);
  const depositWalletBeacon =
    contracts.depositWalletBeacon === undefined
      ? DEPOSIT_WALLET_BEACON
      : checkAddr(contracts.depositWalletBeacon, "depositWalletBeacon", []);
  const depositWalletImplementation =
    contracts.depositWalletImplementation === undefined
      ? DEPOSIT_WALLET_IMPLEMENTATION
      : checkAddr(contracts.depositWalletImplementation, "depositWalletImplementation", []);
  const scope = `test:${keccak256(toHex(`eip155:80002|${h.clob}|${depositWalletFactory.toLowerCase()}`)).slice(2, 18)}`;
  const { ctfExchangeV3: _unused, ...v2Contracts } = PROD_CONTRACTS;
  return {
    isTest: true,
    network: "eip155:80002",
    chainId: 80002,
    chainIdHex: "0x13882",
    hosts: h,
    contracts: {
      ...v2Contracts,
      depositWalletFactory,
      depositWalletBeacon,
      depositWalletImplementation,
      safeFactory,
      conditionalTokens,
    },
    storage: {
      credentials: `${scope}:eip155:80002`,
      relay: `${scope}:relay`,
      orders: `${scope}:orders`,
    },
  };
}

const norm = (u: string) => u.trim().toLowerCase().replace(/\/+$/, "");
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

export const assertVenueRpc = (networks: AppNetworks, venue: PolymarketVenue): void => {
  if (!venue.isTest) {
    return;
  }
  let primary: PublicClient;
  try {
    primary = networks.client(venue.network);
  } catch (error) {
    throw new PolymarketError("invalid-input", "test route needs eip155:80002 RPC", {
      cause: error,
    });
  }
  const ind = networks.independentClient(venue.network);
  const secondary = ind.kind === "available" ? ind.client : undefined;
  if (
    (primary.chain?.id !== undefined && primary.chain.id !== venue.chainId) ||
    (secondary?.chain?.id !== undefined && secondary.chain.id !== venue.chainId)
  ) {
    bad("test route RPC chain mismatch");
  }
  let prod: Set<string>;
  try {
    const prodInd = networks.independentClient("eip155:137");
    prod = new Set([
      ...rpcUrls(networks.client("eip155:137")),
      ...rpcUrls(prodInd.kind === "available" ? prodInd.client : undefined),
    ]);
  } catch {
    prod = new Set();
  }
  for (const u of [...rpcUrls(primary), ...rpcUrls(secondary)]) {
    if (PROD_RPC_RE.test(u) || (/ankr\.com\/polygon/i.test(u) && !/amoy/i.test(u)) || prod.has(u)) {
      bad("test route cannot use production Polygon RPC");
    }
  }
};

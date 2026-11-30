import { PUSH_FAMILIES, PUSH_PLATFORMS } from "@qntx/wallet-engine/gateway/contract";

import { CORS_ORIGINS, corsProblems } from "./config/cors.ts";
import type { WorkerEnv } from "./env.ts";
import { goplusAuth } from "./providers/auth.ts";
import { GOPLUS_PROVIDER, goplusConfig, goplusScanner } from "./providers/risk-goplus.ts";
import type { RiskScanner } from "./providers/risk.ts";
import { zeroExConfig } from "./providers/zerox.ts";
import type { PushNamespace, PushService } from "./push/backend.ts";
import { pushRuntimeFor } from "./push/runtime.ts";
import type { PushRuntime } from "./push/runtime.ts";
import type { RiskStore } from "./risk/phishing.ts";
import { tokenListSources } from "./tokens/sources.ts";
import type { TokenListUpstream } from "./tokens/sources.ts";
import type { EdgeCache, GatewayOptions } from "./types.ts";
import { upstreamFor } from "./upstream.ts";

/**
 * The configured token-list sources — one call shared by `gatewayFor` (which networks the route can
 * ever serve) and `scheduled` (what the hourly build fetches), so they cannot drift apart.
 */
export const tokenSourcesFor = (env: WorkerEnv): ReadonlyArray<TokenListUpstream> =>
  tokenListSources({ coingecko: env.COINGECKO_API_KEY, jupiter: env.JUPITER_API_KEY });

export const riskStoreOf = (kv: KVNamespace): RiskStore => ({
  get: async (key) => (await kv.get(key)) ?? undefined,
  put: async (key, value) => kv.put(key, value),
});

/** Cache keys live under a per-route synthetic origin; nothing is ever fetched from them. */
const PRICE_CACHE_ORIGIN = "https://prices.cache.invalid";
const NFT_CACHE_ORIGIN = "https://nfts.cache.invalid";
const RISK_SCAN_CACHE_ORIGIN = "https://risk-scan.cache.invalid";
const YIELD_CACHE_ORIGIN = "https://yields.cache.invalid";

/**
 * A read-path cache on the Workers Cache API: free and per data centre, each entry expiring by its
 * `cache-control: max-age`. `open` is called per operation — `caches` exists only in the runtime.
 */
export const edgeCacheOf = (origin: string, open: () => Cache): EdgeCache => ({
  get: async (key) => {
    const hit = await open().match(`${origin}/${key}`);
    return hit === undefined ? undefined : hit.text();
  },
  put: async (key, value, ttlSeconds) =>
    open().put(
      `${origin}/${key}`,
      new Response(value, {
        headers: { "content-type": "application/json", "cache-control": `max-age=${ttlSeconds}` },
      }),
    ),
});

/**
 * The push service for `GatewayOptions.push`, or `undefined` — enabled only when the seal key, at
 * least one sender and at least one family config all exist (a complete Alchemy watcher env is the
 * only family today, so Solana/Bitcoin/TRON keep answering empty capabilities). Malformed secrets
 * throw at isolate startup.
 */
export async function pushServiceFor(
  env: WorkerEnv,
  runtime?: PushRuntime,
): Promise<PushService | undefined> {
  const resolved =
    runtime ??
    (await pushRuntimeFor(
      env,
      async (input, init) => fetch(input, init),
      (line) => console.log(line),
    ));
  const { materials, alchemy, families } = resolved;
  const served = PUSH_FAMILIES.filter((family) => families[family] !== undefined);
  if (materials === undefined || served.length === 0) {
    return undefined;
  }
  const namespace: PushNamespace = env.PUSH;
  return {
    platforms: PUSH_PLATFORMS.filter((platform) => materials.senders[platform] !== undefined),
    families: served,
    backend: (family) => {
      const object = namespace.get(namespace.idFromName(family));
      return {
        subscribe: async (request) => object.subscribe(family, request),
        unsubscribe: async (id) => object.unsubscribe(family, id),
        watch: async (request) => object.watch(family, request),
        ingest: async (items) => object.ingest(family, items),
      };
    },
    ...(alchemy === undefined ? {} : { alchemy: alchemy.hooks }),
    limiter: env.PUSH_LIMITER,
  };
}

/**
 * The GoPlus scanner when both secrets are configured, its costs resolved from the environment's
 * account table; a half-configured pair throws here, at option build. Absent, the scanners list is
 * empty and the route answers `unsupported` without an upstream call.
 */
const goplusScanners = (
  env: WorkerEnv,
  accounts: GatewayOptions["accounts"],
  fetchImpl: typeof globalThis.fetch,
): ReadonlyArray<RiskScanner> => {
  const config = goplusConfig(env);
  if (config === undefined) {
    return [];
  }
  const account = accounts["goplus"];
  if (account === undefined || account.costs.kind !== "request") {
    throw new Error("provider goplus has no request-priced account");
  }
  return [
    goplusScanner({
      ...GOPLUS_PROVIDER,
      account: GOPLUS_PROVIDER.id,
      costs: account.costs,
      auth: goplusAuth({
        fetch: fetchImpl,
        appKey: config.appKey,
        appSecret: config.appSecret,
        now: () => Date.now(),
      }),
    }),
  ];
};

/** Maps the worker's env bindings into gateway options; called once per isolate. */
export function gatewayFor(env: WorkerEnv): GatewayOptions {
  const corsOrigins = CORS_ORIGINS[env.NETWORKS];
  const invalidCors = corsProblems(env.NETWORKS, corsOrigins);
  if (invalidCors.length > 0) {
    throw new Error(`invalid ${env.NETWORKS} CORS origins: ${invalidCors.join("; ")}`);
  }
  const zeroEx = zeroExConfig(env);
  const base = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
    limiters: {
      ip: env.IP_LIMITER,
      rpc: env.RPC_LIMITER,
      default: env.DEFAULT_LIMITER,
      share: env.SHARE_LIMITER,
    },
    corsOrigins,
    risk: riskStoreOf(env.RISK),
    tokens: riskStoreOf(env.RISK),
    tokenNetworks: new Set(tokenSourcesFor(env).flatMap((source) => source.networks)),
    ...(zeroEx === undefined ? {} : { zeroEx }),
  };
  const cache = {
    prices: edgeCacheOf(PRICE_CACHE_ORIGIN, () => caches.default),
    nfts: edgeCacheOf(NFT_CACHE_ORIGIN, () => caches.default),
    riskScan: edgeCacheOf(RISK_SCAN_CACHE_ORIGIN, () => caches.default),
    yields: edgeCacheOf(YIELD_CACHE_ORIGIN, () => caches.default),
  };
  const upstream = upstreamFor(env, fetch, (line) => console.log(line));
  if (env.NETWORKS === "production") {
    return {
      ...base,
      networks: upstream.networks,
      accounts: upstream.accounts,
      budget: upstream.budget,
      privateRelays: upstream.privateRelays,
      // Both environments run behind Cloudflare, which always sets cf-connecting-ip.
      clientAddress: "required",
      auth: upstream.auth,
      jupiter: { apiKey: env.JUPITER_API_KEY },
      prices: { cache: cache.prices, coingecko: { apiKey: env.COINGECKO_API_KEY } },
      nfts: { cache: cache.nfts },
      riskScan: { cache: cache.riskScan, scanners: goplusScanners(env, upstream.accounts, fetch) },
      yields: { cache: cache.yields },
    };
  }
  return {
    ...base,
    networks: upstream.networks,
    accounts: upstream.accounts,
    budget: upstream.budget,
    privateRelays: upstream.privateRelays,
    // Both environments run behind Cloudflare, which always sets cf-connecting-ip.
    clientAddress: "required",
    auth: upstream.auth,
    prices: {
      cache: cache.prices,
      ...(env.COINGECKO_API_KEY === undefined
        ? {}
        : { coingecko: { apiKey: env.COINGECKO_API_KEY } }),
    },
    nfts: { cache: cache.nfts },
    riskScan: { cache: cache.riskScan, scanners: goplusScanners(env, upstream.accounts, fetch) },
    yields: { cache: cache.yields },
    ...(env.JUPITER_API_KEY === undefined ? {} : { jupiter: { apiKey: env.JUPITER_API_KEY } }),
  };
}

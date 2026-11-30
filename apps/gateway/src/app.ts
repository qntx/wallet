import { Hono } from "hono";
import { cors } from "hono/cors";

import {
  CLIENT_ID_HEADER,
  PRIVATE_NETWORKS,
  PROVIDERS_HEADER,
  PROVIDER_PIN_HEADER,
} from "@qntx/wallet-engine/gateway/contract";

import { requireClientId } from "./middleware/client-id.ts";
import type { ClientIdVariables } from "./middleware/client-id.ts";
import { mapError, notFound } from "./middleware/errors.ts";
import { indexNetworks } from "./middleware/network.ts";
import { rateLimit, sharePerMinute } from "./middleware/rate-limit.ts";
import type { RateLimitVariables } from "./middleware/rate-limit.ts";
import { requestLog } from "./middleware/request-log.ts";
import { ACROSS_PROVIDER } from "./providers/across.ts";
import { createForwarder } from "./providers/forward.ts";
import { JUPITER_PROVIDER } from "./providers/jupiter.ts";
import {
  COINGECKO_API,
  coingeckoHistorySource,
  coingeckoSource,
} from "./providers/prices-coingecko.ts";
import {
  DEFILLAMA_API,
  defillamaHistorySource,
  defillamaSource,
} from "./providers/prices-defillama.ts";
import { LIDO_PROVIDER } from "./providers/yields-lido.ts";
import { ZEROX_PROVIDER } from "./providers/zerox.ts";
import { approvalsRoutes } from "./routes/approvals.ts";
import { eligibilityRoutes } from "./routes/eligibility.ts";
import { esploraRoutes } from "./routes/esplora.ts";
import { healthRoutes } from "./routes/health.ts";
import { historyRoutes } from "./routes/history.ts";
import { hooksRoutes } from "./routes/hooks.ts";
import { networksRoutes } from "./routes/networks.ts";
import { nftRoutes } from "./routes/nfts.ts";
import { pricesRoutes } from "./routes/prices.ts";
import { privateRoutes } from "./routes/private.ts";
import { pushRoutes } from "./routes/push.ts";
import { quotesRoutes } from "./routes/quotes.ts";
import { riskScanRoutes } from "./routes/risk-scan.ts";
import { riskRoutes } from "./routes/risk.ts";
import { rpcRoutes } from "./routes/rpc.ts";
import { tokensRoutes } from "./routes/tokens.ts";
import { tronRoutes } from "./routes/tron.ts";
import { yieldsRoutes } from "./routes/yields.ts";
import type { GatewayOptions, ResolvedProvider } from "./types.ts";

export type { GatewayOptions } from "./types.ts";

/**
 * Builds the gateway. `options.fetch` goes to the forwarder alone: every route reaches an upstream
 * through it, so breaker accounting has one owner.
 */
export function createGateway(
  options: GatewayOptions,
): Hono<{ Variables: ClientIdVariables & RateLimitVariables }> {
  // A misconfigured account row fails at startup, not at request time.
  for (const [id, account] of Object.entries(options.accounts)) {
    try {
      sharePerMinute(account);
    } catch (error) {
      throw new Error(
        `provider account "${id}": ${error instanceof Error ? error.message : "invalid"}`,
        { cause: error },
      );
    }
  }
  const served = indexNetworks(options.networks, options.auth, options.accounts);
  for (const network of Object.keys(options.privateRelays)) {
    if (!(PRIVATE_NETWORKS as ReadonlyArray<string>).includes(network)) {
      throw new Error(`private relays configured for unsupported network ${network}`);
    }
    if (!served.has(network)) {
      throw new Error(`private relays configured for unserved network ${network}`);
    }
  }
  /** Resolves a code-built provider's billing account (`provider.id`) into the provider itself. */
  const priced = (provider: { readonly id: string; readonly url: string }): ResolvedProvider => {
    const account = options.accounts[provider.id];
    if (account === undefined) {
      throw new Error(`provider ${provider.id} has no account`);
    }
    if (account.costs.kind !== "request") {
      throw new Error(`provider ${provider.id} has a ${account.costs.kind} cost model`);
    }
    return { ...provider, account: provider.id, costs: account.costs };
  };
  const privateRelays = new Map(
    Object.entries(options.privateRelays).map(([network, relays]) => [
      network,
      relays.map((relay) => ({ ...priced(relay), statusUrl: relay.statusUrl })),
    ]),
  );
  const log = options.log ?? ((line) => console.log(line));
  const forwarder = createForwarder(options.fetch, log, {
    budget: options.budget,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const deps = { forwarder, served };
  const priceClock = options.now ?? (() => Date.now());
  const allowedOrigins = new Set(options.corsOrigins);

  const app = new Hono<{ Variables: ClientIdVariables & RateLimitVariables }>();
  app.use(requestLog(log));
  app.use(
    cors({
      origin: (origin) => (allowedOrigins.has(origin) ? origin : null),
      allowHeaders: [
        "authorization",
        "content-type",
        "if-none-match",
        CLIENT_ID_HEADER,
        PROVIDER_PIN_HEADER,
      ],
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      exposeHeaders: [PROVIDERS_HEADER, "etag", "retry-after"],
      maxAge: 600,
    }),
  );
  app.use("/v1/*", requireClientId);
  app.use("/v1/*", rateLimit(options.limiters, options.accounts, options.clientAddress));
  app.route("/", healthRoutes);
  app.route("/", eligibilityRoutes);
  app.route("/", networksRoutes(served, privateRelays));
  app.route("/", rpcRoutes(deps));
  app.route("/", privateRoutes({ ...deps, relays: privateRelays }));
  app.route("/", historyRoutes({ ...deps, log }));
  app.route("/", approvalsRoutes({ ...deps, log }));
  app.route("/", nftRoutes({ ...deps, cache: options.nfts.cache, log }));
  app.route("/", esploraRoutes(deps));
  app.route("/", tronRoutes(deps));
  app.route(
    "/",
    quotesRoutes({
      forwarder,
      zeroEx: options.zeroEx,
      jupiter: options.jupiter,
      providers: {
        zerox: priced(ZEROX_PROVIDER),
        jupiter: priced(JUPITER_PROVIDER),
        across: priced(ACROSS_PROVIDER),
      },
    }),
  );
  app.route(
    "/",
    yieldsRoutes({
      forwarder,
      provider: priced(LIDO_PROVIDER),
      cache: options.yields.cache,
      now: priceClock,
      log,
    }),
  );
  app.route("/", riskRoutes(options.risk));
  app.route(
    "/",
    riskScanRoutes({
      forwarder,
      served,
      cache: options.riskScan.cache,
      scanners: options.riskScan.scanners,
      log,
    }),
  );
  app.route("/", pushRoutes(options.push));
  app.route("/", hooksRoutes(options.push, log));
  app.route(
    "/",
    tokensRoutes({ served, store: options.tokens, tokenNetworks: options.tokenNetworks }),
  );
  const coingeckoKey = options.prices.coingecko?.apiKey;
  const coingecko =
    coingeckoKey === undefined
      ? undefined
      : {
          apiKey: coingeckoKey,
          provider: {
            ...priced({ id: "coingecko", url: COINGECKO_API }),
            probe: {
              url: `${COINGECKO_API}/ping`,
              headers: { "x-cg-pro-api-key": coingeckoKey },
              cost: 1,
            },
          },
        };
  const defillama = priced({ id: "defillama", url: DEFILLAMA_API });
  app.route(
    "/",
    pricesRoutes(
      {
        forwarder,
        cache: options.prices.cache,
        sources: [
          ...(coingecko === undefined
            ? []
            : [coingeckoSource(coingecko.provider, coingecko.apiKey)]),
          defillamaSource(defillama),
        ],
        now: priceClock,
        log,
      },
      {
        forwarder,
        cache: options.prices.cache,
        sources: [
          ...(coingecko === undefined
            ? []
            : [coingeckoHistorySource(coingecko.provider, coingecko.apiKey)]),
          defillamaHistorySource(defillama),
        ],
        now: priceClock,
        log,
      },
    ),
  );
  app.onError(mapError(log));
  app.notFound(notFound);
  return app;
}

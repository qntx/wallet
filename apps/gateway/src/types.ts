import type {
  NetworkInfo,
  RiskScanRequest,
  RiskScanResponse,
} from "@qntx/wallet-engine/gateway/contract";

import type { CostModel } from "./budget/costs.ts";
import type { Account } from "./config/accounts.ts";
import type { Limiters } from "./limits.ts";
import type { PushService } from "./push/backend.ts";
import type { RiskStore } from "./risk/phishing.ts";

/** One upstream exchange; `send` adds the provider's auth headers and the attempt's signal. */
export type UpstreamRequest = {
  readonly url: string | URL;
  readonly method?: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /**
   * What this call costs the provider account, in the account's own metering unit (compute units or
   * request credits) — required, so no call can reach the upstream unbilled.
   */
  readonly cost: number;
  /**
   * A deadline for a body streamed past the attempt (Esplora), which the attempt timeout no longer
   * bounds once the attempt has returned.
   */
  readonly bodyDeadlineMs?: number;
};

/** The provider account an upstream authenticates against, by name — never a secret. */
export type UpstreamAuthId = "alchemy" | "drpc" | "blockstream" | "ankr" | "trongrid" | "tatum";

/** One upstream endpoint for a network: a JSON-RPC URL (EVM, Solana) or an Esplora base URL. */
export type UpstreamProvider = {
  readonly id: string;
  readonly url: string;
  /** Which provider account authenticates requests to this endpoint. */
  readonly auth?: UpstreamAuthId;
};

/** Request headers authenticating one provider account, resolved per request. */
export type UpstreamAuth = () => Promise<Readonly<Record<string, string>>>;

/** A private broadcast relay before account resolution: JSON-RPC send endpoint and status template. */
export type PrivateRelayProvider = UpstreamProvider & {
  readonly statusUrl: string;
  readonly probe: UpstreamRequest;
};

/** A provider's answer to one request, for the attempt to interpret. */
export type UpstreamResponse = {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  /**
   * The body as text: over `maxBytes` throws {@link ResponseTooLarge} (the request's own answer), a
   * read that breaks mid-body is a transport outage.
   */
  readonly text: (maxBytes: number) => Promise<string>;
  /** The raw body for pass-through; the caller bounds it. */
  // oxlint-disable-next-line typescript/no-restricted-types -- fetch's own shape: null when bodiless
  readonly body: ReadableStream<Uint8Array> | null;
};

/**
 * Sends one request to the attempt's provider. Every status below 500 except 429 comes back for the
 * attempt to interpret; transport errors and 5xx throw the outage the breaker counts, while a 429
 * throws a refusal that parks the account and a parked account or a spent budget throws without a
 * byte being sent.
 */
export type Send = (request: UpstreamRequest) => Promise<UpstreamResponse>;

/** The slice of a resolved network a risk scanner judges coverage on and scans for. */
export type ScannerNetwork = {
  readonly id: string;
  readonly family: NetworkInfo["family"];
};

/**
 * A transaction risk-scanning vendor. `covers` decides coverage per network; `scan` returns the
 * normalized findings of the contract's closed enum. Failures are `ProviderFailure`s — a vendor's
 * refusal or junk is never a dead provider, so nothing here probes or counts against the breaker;
 * 5xx and transport stay outages through `send` itself.
 */
export type RiskScanner = {
  readonly provider: ResolvedProvider;
  readonly covers: (network: ScannerNetwork) => boolean;
  readonly scan: (
    send: Send,
    network: ScannerNetwork,
    request: RiskScanRequest,
  ) => Promise<RiskScanResponse["findings"]>;
};

/** A provider whose auth name and billing account were resolved at construction. */
export type ResolvedProvider = Omit<UpstreamProvider, "auth"> & {
  readonly auth?: UpstreamAuth;
  /** The provider account this provider's calls are metered against — `auth ?? id`. */
  readonly account: string;
  /** How `account` prices this provider's calls. */
  readonly costs: CostModel;
  /**
   * A cheap request the forwarder sends to learn whether the provider is alive after an attempt
   * times out. Providers without one never charge a timeout against their breaker.
   */
  readonly probe?: UpstreamRequest;
};

/** A served network: a registry CAIP-2 id and its upstreams in priority order. */
export type GatewayNetwork = {
  readonly id: string;
  readonly providers: ReadonlyArray<UpstreamProvider>;
  /**
   * `false` is a reviewed, probed fact that no configured provider serves `eth_simulateV1`; absent
   * means supported. Only the post-deploy smoke reads it: it requires a result where supported and
   * the provider's -32601 where declared unsupported, so the declaration cannot go stale silently.
   */
  readonly simulateV1?: false;
};

/** The verdict of one account-budget draw: granted, or refused with a wait hint. */
export type BudgetDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfterSeconds: number };

/** The store the published token lists live in — the worker passes the RISK KV namespace. */
export type TokenListStore = {
  readonly get: (key: string) => Promise<string | undefined>;
  readonly put: (key: string, value: string) => Promise<void>;
};

/**
 * The gateway-wide per-account budget — the counter every isolate shares, so the provider sees at
 * most the account's configured quota worldwide. A refused `take` means the shared quota is spent:
 * the caller must not reach the provider.
 */
export type ProviderBudget = {
  readonly take: (account: string, units: number) => Promise<BudgetDecision>;
};

/**
 * A read-path cache. `get` answers `undefined` on a miss; entries live at most `ttlSeconds` (the
 * reader also checks the embedded expiry, so a store that keeps entries longer cannot serve them
 * stale). Whether keys may carry client identity is the route's decision: shared read-path caches
 * never do; the risk-scan verdict cache is per client by design.
 */
export type EdgeCache = {
  readonly get: (key: string) => Promise<string | undefined>;
  readonly put: (key: string, value: string, ttlSeconds: number) => Promise<void>;
};

export type GatewayOptions = {
  readonly fetch: typeof globalThis.fetch;
  readonly networks: ReadonlyArray<GatewayNetwork>;
  readonly limiters: Limiters;
  readonly corsOrigins: ReadonlyArray<string>;
  readonly risk: RiskStore;
  /** Published token lists the scheduled build writes and `GET /v1/tokens` serves. */
  readonly tokens: TokenListStore;
  /**
   * Networks a configured token-list source covers. A served network outside the set is permanently
   * `unsupported`; inside it an absent stored list is temporary (`503`).
   */
  readonly tokenNetworks: ReadonlySet<string>;
  /**
   * Provider accounts by auth name. A configured provider naming an `auth` absent here fails
   * construction — a keyed endpoint is never called unauthenticated.
   */
  readonly auth: Readonly<Partial<Record<UpstreamAuthId, UpstreamAuth>>>;
  /**
   * Whether every `/v1` request must carry a parseable `cf-connecting-ip`: `required` — the Worker
   * deployments, which sit behind Cloudflare and are always given the header — rejects a missing or
   * unparseable client address with 400 before any limiter or upstream call; `optional` meters it
   * on the shared `unknown` key. Health is exempt either way.
   */
  readonly clientAddress: "required" | "optional";
  /**
   * Provider accounts by name (`auth ?? id`): cost model and budget for every upstream the gateway
   * can call. A configured provider without an account fails construction.
   */
  readonly accounts: Readonly<Record<string, Account>>;
  /**
   * The shared per-account budget every upstream call draws after the client's share. Backed by the
   * `PROVIDER_BUDGET` Durable Object in production, by an in-isolate implementation in tests.
   */
  readonly budget: ProviderBudget;
  /**
   * The 0x API key that enables `/v1/quotes/swap`, and the integrator fee the gateway charges on
   * top of a quote, when configured. Absent the route answers `unavailable`.
   */
  readonly zeroEx?: {
    readonly apiKey: string;
    readonly fee?: { readonly recipient: string; readonly bps: number };
  };
  /** A Jupiter API key for `/v1/quotes/swap/solana` — absent, the upstream is called keyless. */
  readonly jupiter?: { readonly apiKey: string };
  /**
   * The push service: capabilities, per-family object backends and the push limiter. Absent — no
   * seal key, no sender or no served family — `GET /v1/push` advertises empty arrays and the write
   * routes answer `unsupported`.
   */
  readonly push?: PushService;
  /**
   * Spot prices: the shared per-asset cache, and the CoinGecko Pro key that enables the primary
   * source. Without the key only the keyless DefiLlama fallback serves, and it quotes USD only.
   */
  readonly prices: {
    readonly cache: EdgeCache;
    readonly coingecko?: { readonly apiKey: string };
  };
  /** NFT reads: the shared per-route cache of upstream answers. */
  readonly nfts: {
    readonly cache: EdgeCache;
  };
  /**
   * Transaction risk scan: the per-client verdict cache and the configured scanners. Empty scanners
   * — no vendor key — make the route answer `unsupported` without an upstream call.
   */
  readonly riskScan: {
    readonly cache: EdgeCache;
    readonly scanners: ReadonlyArray<RiskScanner>;
  };
  /** Yield reads: the shared edge cache of upstream answers. */
  readonly yields: {
    readonly cache: EdgeCache;
  };
  /**
   * Private broadcast relays by network, in failover order. Required: construction rejects a key
   * outside the contract's private networks or one the gateway does not serve.
   */
  readonly privateRelays: Readonly<Record<string, ReadonlyArray<PrivateRelayProvider>>>;
  /** The wall clock, Unix ms; defaults to `Date.now`. */
  readonly now?: () => number;
  /** One JSON line per request; defaults to `console.log`. */
  readonly log?: (line: string) => void;
};

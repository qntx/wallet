import { createPublicClient, fallback, http } from "viem";
import type { CcipRequestParameters, Hex, PublicClient } from "viem";

/**
 * EVM network controller: the built-in registry plus host-provided and user-added RPC endpoints.
 * Each network gets a lazily-created viem PublicClient on a `fallback` transport — endpoints are
 * tried in order (custom → host), each with the injected fetch, so a dead endpoint fails over
 * without code here. Custom RPC URLs are validated against the registry chain (EVM chain id,
 * Bitcoin/Solana genesis hash) when added and again at every unlock, and persisted in the
 * EngineStore.
 */
import { esplora } from "../chains/bitcoin.ts";
import type { Esplora, EsploraDeps } from "../chains/bitcoin.ts";
import { pinnedTronCaller, tronCaller } from "../chains/tron.ts";
import type { PinnedTronApi, TronApi } from "../chains/tron.ts";
import { Controller } from "../controller.ts";
import { EngineStoreError } from "../errors.ts";
import type { EngineLogger } from "../events.ts";
import { gatewayFetch } from "../gateway/client.ts";
import type { GatewayConfig } from "../gateway/client.ts";
import {
  PROVIDERS_HEADER,
  PROVIDER_PIN_HEADER,
  parseWith,
  esploraBasePath,
  networksPath,
  rpcPath,
  servedNetworksResponse,
  tronBasePath,
} from "../gateway/contract/index.ts";
import { ccipRequest } from "../names/ccip.ts";
import { readJson } from "../store/json.ts";
import type { EngineStore } from "../store/port.ts";
import { timeoutSignal } from "../timer.ts";
import type { SetTimer } from "../timer.ts";
import { createPrivateRelay } from "../transactions/evm-private.ts";
import type { PrivateRelay } from "../transactions/evm-private.ts";
import { networkById } from "./registry.ts";
import type { NetworkInfo } from "./registry.ts";

/** Bound on each unlock-time endpoint probe so a dead gateway or RPC cannot stall unlocking. */
const PROBE_TIMEOUT_MS = 5000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const isStringArrayRecord = (v: unknown): v is Record<string, ReadonlyArray<string>> =>
  isObject(v) &&
  Object.values(v).every((urls) => Array.isArray(urls) && urls.every((u) => typeof u === "string"));

export type SolanaRpc = {
  readonly call: (method: string, params: unknown[]) => Promise<unknown>;
};

/** A `pinnedSolanaCaller` client plus the endpoint it committed to after its first answer. */
export type PinnedSolanaRpc = SolanaRpc & {
  /** The URL every later read goes to; `undefined` until the first call answers. */
  readonly pinnedUrl: () => string | undefined;
};

/**
 * A second-upstream client for cross-checking reads the primary endpoints answered. `not-needed`:
 * the primary already comes from a host endpoint — trusted configuration — so no other upstream is
 * involved. `unavailable`: a cross-check is needed but there is no second upstream to run it on.
 * `available` carries the corroborating client and names which upstream it reads: a `host` endpoint
 * is trusted configuration; `gateway` is the gateway a custom-endpoint list displaced — a different
 * upstream than the primary, but not trusted configuration.
 */
export type Independent<T> =
  | { readonly kind: "not-needed" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "available";
      readonly source: "host" | "gateway";
      readonly client: T;
    };

/**
 * True when the network's reads stay within trusted configuration: nothing but the host answered
 * (`not-needed`), or the cross-check ran on a host endpoint. A gateway corroborator is a second
 * upstream, but its reads are not trusted configuration.
 */
export const independentTrusted = <T>(independent: Independent<T>): boolean =>
  independent.kind === "not-needed" ||
  (independent.kind === "available" && independent.source === "host");

type StoreOrUndefined = EngineStore | undefined;

/** The gateway's observed state for this session. */
export type GatewayStatus =
  /** No `EngineOptions.gateway` is configured. */
  | { readonly status: "unconfigured" }
  /** A gateway is configured but the wallet is locked or its probe has not settled. */
  | { readonly status: "unknown" }
  /** The probe succeeded; `networks` is the served set after the configured bound, sorted. */
  | { readonly status: "active"; readonly networks: ReadonlyArray<string> }
  /** The probe settled without a usable served list. */
  | {
      readonly status: "unavailable";
      /**
       * `unreachable`: fetch threw or the probe timed out; `refused`: non-2xx; `incompatible`:
       * non-JSON or schema-incompatible body.
       */
      readonly reason: "unreachable" | "refused" | "incompatible";
      readonly httpStatus?: number;
    };

type GatewayUnavailable = Extract<GatewayStatus, { readonly status: "unavailable" }>;

export type NetworkControllerState = {
  readonly customRpc: Record<string, ReadonlyArray<string>>;
  readonly disabled: ReadonlyArray<string>;
  readonly gateway: GatewayStatus;
};

type Options = {
  readonly fetch: typeof globalThis.fetch;
  readonly rpc: Readonly<Record<string, ReadonlyArray<string>>>;
  /** The session EngineStore — the engine opens it once per unlock and closes it on lock. */
  readonly openStore: () => Promise<EngineStore>;
  readonly logger: EngineLogger;
  readonly gateway?: GatewayConfig | undefined;
  readonly gatewayNetworks?: ReadonlySet<string> | undefined;
  readonly setTimer: SetTimer;
  readonly random: (length: number) => Uint8Array;
  readonly now: () => number;
};

/**
 * One client builder for both call paths. `ccipRead` is `false` everywhere except ENS resolution:
 * viem's default CCIP-Read hits the ambient global fetch, so an `OffchainLookup` revert during an
 * ordinary `eth_call`/simulation could otherwise make the engine fetch an arbitrary URL.
 */
const makeClient = (
  info: NetworkInfo,
  urls: ReadonlyArray<string>,
  fetchFn: typeof globalThis.fetch,
  ccipRead: false | { readonly request: (parameters: CcipRequestParameters) => Promise<Hex> },
): PublicClient =>
  createPublicClient({
    chain: {
      id: info.chainId,
      name: info.name,
      nativeCurrency: { name: info.symbol, symbol: info.symbol, decimals: info.decimals },
      rpcUrls: { default: { http: [...urls] } },
    },
    transport: fallback(urls.map((url) => http(url, { fetchFn }))),
    batch: { multicall: true },
    ccipRead,
  });

/** An ENS-resolution client: identical endpoints, but CCIP-Read via the injected plain fetch. */
const makeEnsClient = (
  info: NetworkInfo,
  urls: ReadonlyArray<string>,
  transportFetch: typeof globalThis.fetch,
  ccipFetch: typeof globalThis.fetch,
  setTimer: SetTimer,
): PublicClient =>
  makeClient(info, urls, transportFetch, {
    request: ccipRequest({ fetch: ccipFetch, setTimer }),
  });

const esploraClient = (
  urls: ReadonlyArray<string>,
  fetchFn: typeof globalThis.fetch,
  deps: EsploraDeps,
): Esplora =>
  esplora(
    urls,
    async (url, init) => {
      const r = await fetchFn(url, init);
      return {
        ok: r.ok,
        status: r.status,
        headers: { get: (h: string) => r.headers.get(h) ?? undefined },
        json: async () => r.json(),
        text: async () => r.text(),
      };
    },
    deps,
  );

/**
 * One JSON-RPC POST. `provider` is the answering upstream's id when the response names one (the
 * gateway's `x-gateway-providers` header); a request carrying `pin` repeats it in
 * `x-gateway-provider` so the gateway serves the call from that one upstream. A transport error, a
 * non-JSON body, a body that is not a JSON object, or a JSON-RPC `error` throws — the callers
 * decide whether to move on to the next URL or propagate.
 */
const solanaPost = async (
  url: string,
  fetchFn: typeof globalThis.fetch,
  method: string,
  params: unknown[],
  pin: string | undefined,
): Promise<{ readonly result: unknown; readonly provider: string | undefined }> => {
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(pin === undefined ? {} : { [PROVIDER_PIN_HEADER]: pin }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // A non-JSON body (a proxy's error page) is an HTTP-level failure: name the status
    // and endpoint instead of leaking the parser's SyntaxError.
    throw new Error(`${method}: HTTP ${res.status} from ${url}`);
  }
  if (!isObject(body)) {
    throw new Error(`malformed response from ${url}`);
  }
  if (body["error"] !== undefined) {
    const msg = isObject(body["error"]) ? body["error"]["message"] : undefined;
    throw new Error(typeof msg === "string" ? msg : method);
  }
  return { result: body["result"], provider: res.headers.get(PROVIDERS_HEADER) ?? undefined };
};

const solanaCaller = (
  urls: ReadonlyArray<string>,
  fetchFn: typeof globalThis.fetch,
): SolanaRpc => ({
  call: async (method, params) => {
    const attempt = async (rest: ReadonlyArray<string>, last: unknown): Promise<unknown> => {
      const [url, ...next] = rest;
      if (url === undefined) {
        throw last instanceof Error ? last : new Error(typeof last === "string" ? last : method);
      }
      try {
        const { result } = await solanaPost(url, fetchFn, method, params, undefined);
        return result;
      } catch (error) {
        return attempt(next, error);
      }
    };
    return attempt(urls, undefined);
  },
});

/**
 * Ordered failover only until the first answer: whichever URL answers first is pinned and every
 * later call goes to it alone, so a sequence of reads comes from one upstream. When the answer
 * named a provider, later calls send `x-gateway-provider` so the gateway too serves them from that
 * one node. A pinned call that fails throws — no failover mid-sequence.
 */
export const pinnedSolanaCaller = (
  urls: ReadonlyArray<string>,
  fetchFn: typeof globalThis.fetch,
): PinnedSolanaRpc => {
  let pinned: { readonly url: string; readonly provider: string | undefined } | undefined;
  return {
    pinnedUrl: () => pinned?.url,
    call: async (method, params) => {
      if (pinned !== undefined) {
        const { result } = await solanaPost(pinned.url, fetchFn, method, params, pinned.provider);
        return result;
      }
      const attempt = async (rest: ReadonlyArray<string>, last: unknown): Promise<unknown> => {
        const [url, ...next] = rest;
        if (url === undefined) {
          throw last instanceof Error ? last : new Error(typeof last === "string" ? last : method);
        }
        try {
          const { result, provider } = await solanaPost(url, fetchFn, method, params, undefined);
          pinned = { url, provider };
          return result;
        } catch (error) {
          return attempt(next, error);
        }
      };
      return attempt(urls, undefined);
    },
  };
};

export class NetworkController extends Controller<NetworkControllerState> {
  private readonly options: Options;
  private engineStore?: StoreOrUndefined;
  private readonly clients = new Map<string, PublicClient>();
  private readonly gatewayBase: string | undefined;
  private readonly gatewayFetch: typeof globalThis.fetch;
  /** The persisted custom endpoints, verified or not — what `addRpc` writes back. */
  private storedRpc: Record<string, ReadonlyArray<string>> = {};
  /** Networks the gateway reported at unlock; empty while locked or when the read failed. */
  private gatewayServed: ReadonlySet<string> = new Set();
  /** Networks whose private broadcast the gateway advertised this session. */
  private gatewayPrivate: ReadonlySet<string> = new Set();

  constructor(options: Options) {
    super({
      name: "networks",
      defaultState: () => ({
        customRpc: {},
        disabled: [],
        gateway: options.gateway === undefined ? { status: "unconfigured" } : { status: "unknown" },
      }),
    });
    this.options = options;
    if (options.gateway !== undefined) {
      this.gatewayBase = options.gateway.url.replace(/\/+$/, "");
    }
    this.gatewayFetch = gatewayFetch(options.fetch, options.gateway);
  }

  async init(): Promise<void> {
    this.engineStore = await this.options.openStore();
    await Promise.all([
      this.loadCustomRpc(this.engineStore),
      this.loadDisabled(this.engineStore),
      this.loadGatewayNetworks(),
    ]);
  }

  /**
   * Loads the persisted custom endpoints and re-verifies each against its network before use: an
   * endpoint that no longer serves the chain (or does not answer) is skipped for this session and
   * stays persisted, so a transient failure costs nothing at the next unlock.
   */
  private async loadCustomRpc(store: EngineStore): Promise<void> {
    const raw = await store.collection("networks").get("customRpc");
    const parsed = raw === undefined ? undefined : readJson(raw);
    if (raw !== undefined && !isStringArrayRecord(parsed)) {
      throw new EngineStoreError(
        "unsupported",
        "networks: the customRpc record is not readable by this build",
        "newer",
      );
    }
    const stored = isStringArrayRecord(parsed) ? parsed : {};
    this.storedRpc = stored;
    const verified = await Promise.all(
      Object.entries(stored).map(async ([network, urls]) => {
        const info = networkById(network);
        const results =
          info === undefined
            ? []
            : await Promise.allSettled(urls.map(async (url) => this.probe(info, url)));
        const usable = urls.filter((_, i) => results[i]?.status === "fulfilled");
        for (const url of urls.filter((u) => !usable.includes(u))) {
          this.options.logger.warn(`custom endpoint not used for this session: ${network} ${url}`);
        }
        return [network, usable] as const;
      }),
    );
    this.update((s) => ({
      ...s,
      customRpc: Object.fromEntries(verified.filter(([, urls]) => urls.length > 0)),
    }));
  }

  /** Loads the persisted disabled list; unreadable bytes fail the start and stay untouched. */
  private async loadDisabled(store: EngineStore): Promise<void> {
    const raw = await store.collection("networks").get("disabled");
    const parsed = raw === undefined ? undefined : readJson(raw);
    const valid = Array.isArray(parsed) && parsed.every((id) => typeof id === "string");
    if (raw !== undefined && !valid) {
      throw new EngineStoreError(
        "unsupported",
        "networks: the disabled record is not readable by this build",
        "newer",
      );
    }
    this.update((s) => ({ ...s, disabled: valid ? parsed : [] }));
  }

  /** Probes the gateway's served networks without applying the outcome to controller state. */
  private async probeGatewayNetworks(
    url: string,
    signal: AbortSignal,
  ): Promise<
    | {
        readonly status: "served";
        readonly networks: ReadonlyArray<string>;
        readonly privateNetworks: ReadonlyArray<string>;
      }
    | GatewayUnavailable
  > {
    const res = await this.gatewayFetch(url, { signal });
    if (!res.ok) {
      return { status: "unavailable", reason: "refused", httpStatus: res.status };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      if (signal.aborted) {
        throw new Error("gateway probe aborted while reading the response body");
      }
      return { status: "unavailable", reason: "incompatible" };
    }
    const served = parseWith(servedNetworksResponse, body);
    return served === undefined
      ? { status: "unavailable", reason: "incompatible" }
      : { status: "served", networks: served.networks, privateNetworks: served.private };
  }

  /**
   * True unless a gateway bound is configured and leaves `network` out — whether the gateway may be
   * asked about it at all, not whether it serves it.
   */
  withinGatewayBound(network: string): boolean {
    const bound = this.options.gatewayNetworks;
    return bound === undefined || bound.has(network);
  }

  /** Reads the gateway's served networks; any failure leaves the gateway unused until next unlock. */
  private async loadGatewayNetworks(): Promise<void> {
    if (this.gatewayBase === undefined) {
      return;
    }
    const url = `${this.gatewayBase}${networksPath}`;
    const probe = timeoutSignal(PROBE_TIMEOUT_MS, this.options.setTimer);
    let outcome: Awaited<ReturnType<NetworkController["probeGatewayNetworks"]>>;
    try {
      outcome = await this.probeGatewayNetworks(url, probe.signal);
    } catch {
      outcome = { status: "unavailable", reason: "unreachable" };
    } finally {
      probe.cancel();
    }
    if (outcome.status === "served") {
      const within = (ids: ReadonlyArray<string>): ReadonlyArray<string> =>
        ids.filter((id) => this.withinGatewayBound(id));
      this.gatewayServed = new Set(within(outcome.networks));
      this.gatewayPrivate = new Set(within(outcome.privateNetworks));
      const networks = [...this.gatewayServed].sort();
      this.update((s) => ({ ...s, gateway: { status: "active", networks } }));
      return;
    }
    this.gatewayServed = new Set();
    this.gatewayPrivate = new Set();
    const gateway = outcome;
    this.update((s) => ({ ...s, gateway }));
    const detail =
      gateway.httpStatus === undefined ? gateway.reason : `${gateway.reason} ${gateway.httpStatus}`;
    this.options.logger.warn(`gateway unavailable (${detail}), not used for this session: ${url}`);
  }

  async destroy(): Promise<void> {
    this.lock();
    await Promise.resolve();
  }

  lock(): void {
    this.storedRpc = {};
    this.update((s) => ({
      ...s,
      customRpc: {},
      disabled: [],
      gateway: s.gateway.status === "unconfigured" ? s.gateway : { status: "unknown" },
    }));
    this.gatewayServed = new Set();
    this.gatewayPrivate = new Set();
    this.clients.clear();
    this.engineStore = undefined;
  }

  private isDisabled(network: string): boolean {
    return this.getState().disabled.includes(network);
  }

  /** The endpoints a read client may use: none while the network is turned off. */
  private readUrls(network: string): ReadonlyArray<string> {
    return this.isDisabled(network) ? [] : this.endpoints(network);
  }

  /** The private broadcast channel the gateway advertised for `network` this session, if any. */
  privateRelay(network: string): PrivateRelay | undefined {
    if (
      this.gatewayBase === undefined ||
      !this.gatewayPrivate.has(network) ||
      this.isDisabled(network)
    ) {
      return undefined;
    }
    return createPrivateRelay({
      gateway: this.gatewayBase,
      network,
      fetch: this.gatewayFetch,
      setTimer: this.options.setTimer,
    });
  }

  /** The gateway URL serving `network`'s family RPC, or `undefined` when the gateway cannot. */
  private gatewayUrl(network: string): string | undefined {
    if (this.gatewayBase === undefined || !this.gatewayServed.has(network)) {
      return undefined;
    }
    const family = networkById(network)?.family;
    const path =
      family === "bitcoin"
        ? esploraBasePath(network)
        : family === "tron"
          ? tronBasePath(network)
          : rpcPath(network);
    return `${this.gatewayBase}${path}`;
  }

  /**
   * Ordered endpoints: a network with custom endpoints uses custom → host and never the gateway;
   * otherwise a gateway-served network uses gateway → host; else host only.
   */
  endpoints(network: string): ReadonlyArray<string> {
    const custom = this.getState().customRpc[network] ?? [];
    const host = this.options.rpc[network] ?? [];
    if (custom.length > 0) {
      return [...custom, ...host];
    }
    const gateway = this.gatewayUrl(network);
    return gateway === undefined ? host : [gateway, ...host];
  }

  info(network: string): NetworkInfo {
    const info = networkById(network);
    if (info === undefined) {
      throw new Error(`unknown network ${network}`);
    }
    return info;
  }

  client(network: string): PublicClient {
    const info = this.info(network);
    const cached = this.clients.get(network);
    if (cached !== undefined) {
      return cached;
    }
    const urls = this.readUrls(network);
    if (urls.length === 0) {
      throw new Error(`no rpc endpoint for ${network}`);
    }
    const client = makeClient(info, urls, this.gatewayFetch, false);
    this.clients.set(network, client);
    return client;
  }

  /** True when the gateway heads this network's endpoint list (no custom endpoints, gateway-served). */
  gatewayFirst(network: string): boolean {
    return (
      (this.getState().customRpc[network] ?? []).length === 0 &&
      this.gatewayUrl(network) !== undefined
    );
  }

  /**
   * The upstream a network's reads corroborate on. A custom-endpoint network is never its own
   * proof: the host endpoints corroborate it when there are any, else the gateway it displaced when
   * the gateway serves the network, else nothing can. A gateway-first network corroborates on the
   * host endpoints as before; a host-only list needs nothing.
   */
  private independent<T>(
    network: string,
    make: (urls: ReadonlyArray<string>, fetch: typeof globalThis.fetch) => T,
  ): Independent<T> {
    if (this.isDisabled(network)) {
      return { kind: "unavailable" };
    }
    const hosts = this.options.rpc[network] ?? [];
    if ((this.getState().customRpc[network] ?? []).length > 0) {
      if (hosts.length > 0) {
        return { kind: "available", source: "host", client: make(hosts, this.options.fetch) };
      }
      const gateway = this.gatewayUrl(network);
      return gateway === undefined
        ? { kind: "unavailable" }
        : {
            kind: "available",
            source: "gateway",
            client: make([gateway], this.gatewayFetch),
          };
    }
    if (!this.gatewayFirst(network)) {
      return { kind: "not-needed" };
    }
    return hosts.length === 0
      ? { kind: "unavailable" }
      : { kind: "available", source: "host", client: make(hosts, this.options.fetch) };
  }

  /** A decisive read must not silently fail over to its own comparison endpoint. */
  approvalClients(network: string): {
    primary: PublicClient;
    independent: Independent<PublicClient>;
  } {
    const info = this.info(network);
    const [url] = this.readUrls(network);
    if (url === undefined) {
      throw new Error(`no rpc endpoint for ${network}`);
    }
    return {
      primary: makeClient(info, [url], this.gatewayFetch, false),
      independent: this.independent(network, (urls, fetchFn) =>
        makeClient(info, urls.slice(0, 1), fetchFn, false),
      ),
    };
  }

  /** Second-upstream EVM client for cross-checking reads; a host never gets the install id. */
  independentClient(network: string): Independent<PublicClient> {
    return this.independent(network, (urls, fetchFn) =>
      makeClient(this.info(network), urls, fetchFn, false),
    );
  }

  /**
   * The client's sibling for ENS resolution: same ordered endpoints, CCIP-Read enabled over the
   * plain injected fetch — gateway URLs come from contracts, not the host, so they never get the
   * install id.
   */
  ensClient(network: string): PublicClient {
    const urls = this.readUrls(network);
    if (urls.length === 0) {
      throw new Error(`no rpc endpoint for ${network}`);
    }
    return makeEnsClient(
      this.info(network),
      urls,
      this.gatewayFetch,
      this.options.fetch,
      this.options.setTimer,
    );
  }

  /** Second-upstream ENS client for cross-checking resolutions. */
  independentEnsClient(network: string): Independent<PublicClient> {
    return this.independent(network, (urls, fetchFn) =>
      makeEnsClient(this.info(network), urls, fetchFn, this.options.fetch, this.options.setTimer),
    );
  }

  independentSolanaRpc(network: string): Independent<SolanaRpc> {
    return this.independent(network, (urls, fetchFn) => solanaCaller(urls, fetchFn));
  }

  /**
   * Fresh pinned second-upstream Solana client — for proofs whose reads must all come from one
   * upstream. Only a different upstream than `primaryUrl` corroborates: when the poll's pin already
   * landed on a host endpoint, the host-only continuity rule applies instead of a second read of
   * the same upstream.
   */
  independentPinnedSolanaRpc(
    network: string,
    primaryUrl: string | undefined,
  ): Independent<SolanaRpc> {
    if (primaryUrl === undefined || (this.options.rpc[network] ?? []).includes(primaryUrl)) {
      return { kind: "not-needed" };
    }
    return this.independent(network, (urls, fetchFn) => pinnedSolanaCaller(urls, fetchFn));
  }

  /** Second-upstream TRON client for cross-checking reads; a host never gets the install id. */
  independentTronApi(network: string): Independent<TronApi> {
    return this.independent(network, (urls, fetchFn) => tronCaller(urls, fetchFn));
  }

  /**
   * Fresh pinned second-upstream TRON client — for proofs whose reads must all come from one
   * upstream. Only a different upstream than `primaryUrl` corroborates: when the poll's pin already
   * landed on a host endpoint, the host-only continuity rule applies instead of a second read of
   * the same upstream.
   */
  independentPinnedTronApi(network: string, primaryUrl: string | undefined): Independent<TronApi> {
    if (primaryUrl === undefined || (this.options.rpc[network] ?? []).includes(primaryUrl)) {
      return { kind: "not-needed" };
    }
    return this.independent(network, (urls, fetchFn) => pinnedTronCaller(urls, fetchFn));
  }

  independentEsplora(network: string): Independent<Esplora> {
    return this.independent(network, (urls, fetchFn) =>
      esploraClient(urls, fetchFn, {
        setTimer: this.options.setTimer,
        random: this.options.random,
      }),
    );
  }

  /** Networks with at least one configured endpoint or served by the gateway, by family. */
  enabled(family: "evm" | "solana" | "bitcoin" | "tron"): ReadonlyArray<string> {
    const ids = new Set([
      ...Object.keys(this.options.rpc),
      ...Object.keys(this.getState().customRpc),
      ...this.gatewayServed,
    ]);
    return [...ids].filter((id) => {
      const info = networkById(id);
      return (
        info !== undefined &&
        info.family === family &&
        !this.isDisabled(id) &&
        this.endpoints(id).length > 0
      );
    });
  }

  /** Solana JSON-RPC over the ordered endpoint list — kit's transport is single-endpoint. */
  solanaRpc(network: string): SolanaRpc {
    const urls = this.readUrls(network);
    if (urls.length === 0) {
      throw new Error(`no rpc endpoint for ${network}`);
    }
    return solanaCaller(urls, this.gatewayFetch);
  }

  /**
   * Fresh one-upstream Solana client: failover on the first call, then pinned — for a sequence of
   * reads that must agree with each other.
   */
  pinnedSolanaRpc(network: string): PinnedSolanaRpc {
    const urls = this.readUrls(network);
    if (urls.length === 0) {
      throw new Error(`no rpc endpoint for ${network}`);
    }
    return pinnedSolanaCaller(urls, this.gatewayFetch);
  }

  /** TRON node API over the ordered endpoint list — plain POSTs fail over like Solana's. */
  tronApi(network: string): TronApi {
    const urls = this.readUrls(network);
    if (urls.length === 0) {
      throw new Error(`no rpc endpoint for ${network}`);
    }
    return tronCaller(urls, this.gatewayFetch);
  }

  /**
   * Fresh one-upstream TRON client: failover on the first call, then pinned — for a sequence of
   * reads that must agree with each other. `until` bounds throttled-read retries to the
   * transaction's validity window; absent, a 429/503 propagates like every other failure.
   */
  pinnedTronApi(network: string, until?: () => number): PinnedTronApi {
    const urls = this.readUrls(network);
    if (urls.length === 0) {
      throw new Error(`no rpc endpoint for ${network}`);
    }
    return pinnedTronCaller(
      urls,
      this.gatewayFetch,
      until === undefined
        ? undefined
        : {
            until,
            now: this.options.now,
            sleep: async (ms) =>
              new Promise<void>((resolve) => {
                this.options.setTimer(ms, resolve);
              }),
          },
    );
  }

  /** Bounded-concurrency + 429-aware ordered-failover Esplora client. */
  esplora(network: string): Esplora {
    const urls = this.readUrls(network);
    if (urls.length === 0) {
      throw new Error(`no esplora endpoint for ${network}`);
    }
    return esploraClient(urls, this.gatewayFetch, {
      setTimer: this.options.setTimer,
      random: this.options.random,
    });
  }

  /**
   * Throws unless `url` serves `info`'s chain: the genesis hash for Bitcoin (Esplora) and Solana,
   * `eth_chainId` for EVM. Bounded like the gateway probe, so a dead endpoint cannot stall unlock.
   */
  private async probe(info: NetworkInfo, url: string): Promise<void> {
    const bound = timeoutSignal(PROBE_TIMEOUT_MS, this.options.setTimer);
    try {
      if (info.family === "bitcoin") {
        const res = await this.options.fetch(`${url.replace(/\/$/, "")}/block-height/0`, {
          signal: bound.signal,
        });
        const text = await res.text();
        const genesis = text.trim();
        if (genesis !== info.genesisHash) {
          throw new Error(`${url} reports genesis ${genesis}, expected ${info.genesisHash ?? ""}`);
        }
        return;
      }
      if (info.family === "tron") {
        // TRON has no chain-id call; block 0's id is the chain's genesis hash.
        const res = await this.options.fetch(`${url.replace(/\/$/, "")}/wallet/getblockbynum`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ num: 0 }),
          signal: bound.signal,
        });
        const body: unknown = await res.json();
        const blockId = isObject(body) ? body["blockID"] : undefined;
        if (blockId !== info.genesisHash) {
          throw new Error(
            `${url} reports genesis ${String(blockId)}, expected ${info.genesisHash ?? ""}`,
          );
        }
        return;
      }
      const method = info.family === "solana" ? "getGenesisHash" : "eth_chainId";
      const res = await this.options.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
        signal: bound.signal,
      });
      const body: unknown = await res.json();
      const result = isObject(body) ? body["result"] : undefined;
      if (info.family === "solana") {
        if (result !== info.genesisHash) {
          throw new Error(
            `${url} reports genesis hash ${String(result)}, expected ${info.genesisHash ?? ""}`,
          );
        }
        return;
      }
      if (typeof result !== "string") {
        throw new TypeError(`eth_chainId returned a malformed response from ${url}`);
      }
      const chainId = Number.parseInt(result, 16);
      if (chainId !== info.chainId) {
        throw new Error(`${url} reports chain id ${chainId}, expected ${info.chainId}`);
      }
    } finally {
      bound.cancel();
    }
  }

  /** Validates a custom endpoint against the network's chain, then persists it first in the list. */
  async addRpc(network: string, url: string): Promise<void> {
    await this.probe(this.info(network), url);
    this.storedRpc = { ...this.storedRpc, [network]: [url, ...(this.storedRpc[network] ?? [])] };
    this.update((s) => ({
      ...s,
      customRpc: { ...s.customRpc, [network]: [url, ...(s.customRpc[network] ?? [])] },
    }));
    this.clients.delete(network);
    await this.engineStore
      ?.collection("networks")
      .put("customRpc", new TextEncoder().encode(JSON.stringify(this.storedRpc)));
  }

  /**
   * Turns a built-in network on or off. A turned-off network has no read client and stays out of
   * `enabled` until turned back on; turning on a network without endpoints enables nothing.
   */
  async setEnabled(network: string, enabled: boolean): Promise<void> {
    this.info(network);
    this.update((s) => {
      const disabled = enabled
        ? s.disabled.filter((id) => id !== network)
        : [...new Set([...s.disabled, network])].sort();
      return { ...s, disabled };
    });
    this.clients.delete(network);
    await this.engineStore
      ?.collection("networks")
      .put("disabled", new TextEncoder().encode(JSON.stringify(this.getState().disabled)));
  }

  /**
   * Removes a custom endpoint, persisted or not yet verified. Host and gateway URLs are never in
   * the custom list, so they cannot be removed; the network keeps its remaining endpoints.
   */
  async removeRpc(network: string, url: string): Promise<void> {
    this.info(network);
    const stored = this.storedRpc[network] ?? [];
    if (!stored.includes(url)) {
      throw new Error(`${url} is not a custom endpoint of ${network}`);
    }
    const remaining = stored.filter((u) => u !== url);
    this.storedRpc = Object.fromEntries(
      Object.entries({ ...this.storedRpc, [network]: remaining }).filter(
        ([, urls]) => urls.length > 0,
      ),
    );
    this.update((s) => ({
      ...s,
      customRpc: Object.fromEntries(
        Object.entries({
          ...s.customRpc,
          [network]: (s.customRpc[network] ?? []).filter((u) => u !== url),
        }).filter(([, urls]) => urls.length > 0),
      ),
    }));
    this.clients.delete(network);
    await this.engineStore
      ?.collection("networks")
      .put("customRpc", new TextEncoder().encode(JSON.stringify(this.storedRpc)));
  }
}

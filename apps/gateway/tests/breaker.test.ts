import { describe, expect, it, vi } from "vite-plus/test";

import * as contract from "@qntx/wallet-engine/gateway/contract";
import {
  PROVIDERS_HEADER,
  PROVIDER_PIN_HEADER,
  approvalsPath,
  bridgeQuote,
  health,
  historyPath,
  nftCollection,
  nftCollectionPath,
  nftFloor,
  nftFloorPath,
  nftItem,
  nftItemPath,
  nftItems,
  nftItemsPath,
  phishingListPath,
  priceHistory,
  priceHistoryPath,
  prices,
  pricesPath,
  privateSendPath,
  privateStatusPath,
  riskScanPath,
  rpcPath,
  servedNetworks,
  lidoYield,
  swapQuote,
  swapQuoteSolana,
} from "@qntx/wallet-engine/gateway/contract";

import type { RateLimiter } from "../src/limits.ts";
import { UPSTREAM_TIMEOUT_MS } from "../src/providers/forward.ts";
import { COINGECKO_API } from "../src/providers/prices-coingecko.ts";
import { DEFILLAMA_API } from "../src/providers/prices-defillama.ts";
import { FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE } from "../src/providers/private.ts";
import { GOPLUS_API, goplusScanner } from "../src/providers/risk-goplus.ts";
import { LIDO_API } from "../src/providers/yields-lido.ts";
import type { GatewayNetwork } from "../src/types.ts";
import {
  SEPOLIA,
  SIGNET,
  allowAll,
  call,
  fakeFetch,
  gateway,
  headers,
  post,
  recordingLimiter,
  rpcOk,
  testProvider,
} from "./helpers.ts";
import type { Upstream, UpstreamCall } from "./helpers.ts";

const ETH = "eip155:1";
const NILE = "tron:3448148188";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const OWNER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const ALCHEMY = "https://alchemy.test/eth";

const NETWORKS: ReadonlyArray<GatewayNetwork> = [
  {
    id: SEPOLIA,
    providers: [
      { id: "a", url: "https://a.test/evm" },
      { id: "b", url: "https://b.test/evm" },
    ],
  },
  {
    id: SIGNET,
    providers: [
      { id: "a", url: "https://a.test/btc" },
      { id: "b", url: "https://b.test/btc" },
    ],
  },
  { id: ETH, providers: [{ id: "alchemy", url: ALCHEMY }] },
  {
    id: NILE,
    providers: [
      { id: "trongrid", url: "https://a.test/tron" },
      { id: "b", url: "https://b.test/tron" },
    ],
  },
  {
    id: SOLANA,
    providers: [
      { id: "a", url: "https://a.test/sol" },
      { id: "b", url: "https://b.test/sol" },
    ],
  },
];

const TAKER = "0x8f3796aa4dB3f47E0fE0D19f9c3c96a51aD5f0F8";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const WSOL = "So11111111111111111111111111111111111111112";
const SUSDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const STAKER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";

type Forwarded = {
  /** The request a client sends to the route. */
  readonly request: readonly [path: string, init: RequestInit];
  /** Every upstream the route may call; the first is the one whose breaker the test watches. */
  readonly upstreams: readonly [string, ...string[]];
};

const get = (path: string): readonly [string, RequestInit] => [path, { headers: headers() }];

/**
 * Every route the gateway registers, by `METHOD path`: `null` for a route that never calls an
 * upstream, else a request that reaches one. A new route fails the enumeration test until it is
 * listed here — and then the two breaker tests below hold it to the forwarder's accounting.
 */
const ROUTES: Readonly<Record<string, Forwarded | null>> = {
  [`GET ${health.path}`]: null,
  "GET /v1/eligibility": null,
  [`GET ${servedNetworks.path}`]: null,
  [`GET ${phishingListPath}`]: null,
  "GET /v1/tokens/:caip2": null,
  "POST /v1/rpc/:caip2": {
    // Not eth_chainId: the probe uses it, and the timeout tests tell the two bodies apart.
    request: [rpcPath(SEPOLIA), post(call("eth_blockNumber"))],
    upstreams: ["https://a.test/evm", "https://b.test/evm"],
  },
  "POST /v1/private/:caip2/send": {
    request: [
      privateSendPath(ETH),
      post(call("eth_sendRawTransaction", [`0x02${"ab".repeat(64)}`])),
    ],
    upstreams: [FLASHBOTS_PRIVATE.url, MEVBLOCKER_PRIVATE.url],
  },
  "POST /v1/private/:caip2/status": {
    request: [privateStatusPath(ETH), post({ hash: `0x${"ab".repeat(32)}` })],
    upstreams: [
      FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", ""),
      MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", ""),
    ],
  },
  "POST /v1/history/:caip2": {
    request: [historyPath(ETH), post({ address: OWNER })],
    upstreams: [ALCHEMY],
  },
  "POST /v1/approvals/:caip2": {
    request: [approvalsPath(ETH), post({ address: OWNER })],
    upstreams: [ALCHEMY],
  },
  [`POST ${nftItems.path}`]: {
    request: [nftItemsPath(ETH), post({ owner: OWNER })],
    upstreams: [`${ALCHEMY}/getNFTsForOwner`],
  },
  [`POST ${nftItem.path}`]: {
    request: [nftItemPath(ETH), post({ contract: USDC, tokenId: "1" })],
    upstreams: [`${ALCHEMY}/getNFTMetadata`],
  },
  [`POST ${nftCollection.path}`]: {
    request: [nftCollectionPath(ETH), post({ collection: USDC })],
    upstreams: [`${ALCHEMY}/getContractMetadata`],
  },
  [`POST ${nftFloor.path}`]: {
    request: [nftFloorPath(ETH), post({ collection: USDC })],
    upstreams: [`${ALCHEMY}/getFloorPrice`],
  },
  "GET /v1/esplora/:caip2/*": {
    request: get(`/v1/esplora/${SIGNET}/fee-estimates`),
    upstreams: ["https://a.test/btc", "https://b.test/btc"],
  },
  "POST /v1/esplora/:caip2/*": {
    request: [
      `/v1/esplora/${SIGNET}/tx`,
      { method: "POST", headers: headers({ "content-type": "text/plain" }), body: "02000000" },
    ],
    upstreams: ["https://a.test/btc", "https://b.test/btc"],
  },
  [`GET ${swapQuote.path}`]: {
    request: get(
      `${swapQuote.path}?network=${SEPOLIA}&sellToken=${USDC}&buyToken=${WETH}&sellAmount=1000000&taker=${TAKER}&slippageBps=100`,
    ),
    upstreams: ["https://api.0x.org"],
  },
  [`GET ${swapQuoteSolana.path}`]: {
    request: get(
      `${swapQuoteSolana.path}?network=${SOLANA}&inputMint=${WSOL}&outputMint=${SUSDC}&amount=100000000&taker=${STAKER}&slippageBps=50`,
    ),
    upstreams: ["https://api.jup.ag"],
  },
  [`GET ${bridgeQuote.path}`]: {
    request: get(
      `${bridgeQuote.path}?network=eip155:1&destinationNetwork=eip155:10&inputToken=${USDC}&outputToken=0x0b2c639c533813f4aa9d7837caf62653d097ff85&amount=300000000&taker=${TAKER}`,
    ),
    upstreams: ["https://app.across.to"],
  },
  "GET /v1/push": null,
  "PUT /v1/push/:family/subscription": null,
  "DELETE /v1/push/:family/subscription": null,
  "POST /v1/push/:family/transactions": null,
  "POST /hooks/alchemy": null,
  [`POST ${prices.path}`]: {
    request: [pricesPath("evm"), post({ currency: "usd", assets: [`${ETH}/slip44:60`] })],
    upstreams: [COINGECKO_API, DEFILLAMA_API],
  },
  [`POST ${priceHistory.path}`]: {
    request: [
      priceHistoryPath("evm"),
      post({ asset: `${ETH}/slip44:60`, currency: "usd", range: "1d" }),
    ],
    upstreams: [COINGECKO_API, DEFILLAMA_API],
  },
  [`GET ${lidoYield.path}`]: {
    request: get(lidoYield.path),
    upstreams: [LIDO_API],
  },
  "POST /v1/tron/:caip2/*": {
    request: [`/v1/tron/${NILE}/wallet/getchainparameters`, post({})],
    upstreams: ["https://a.test/tron", "https://b.test/tron"],
  },
  "POST /v1/risk/transaction/:caip2": {
    request: [
      riskScanPath(ETH),
      post({ kind: "evm", from: OWNER, to: TAKER, value: "1", data: "0x" }),
    ],
    upstreams: [`${GOPLUS_API}/api/v1/transaction_simulation`],
  },
};

/** A cache that never hits, so every request reaches the price upstreams. */
const noCache = {
  get: async () => Promise.resolve(undefined),
  put: async () => Promise.resolve(),
};

const appWith = (answer: Upstream, now: () => number = Date.now) => {
  const forwarded = Object.values(ROUTES).filter((route): route is Forwarded => route !== null);
  const up = fakeFetch(
    Object.fromEntries(forwarded.flatMap((route) => route.upstreams.map((url) => [url, answer]))),
  );
  const app = gateway({
    fetch: up.fetch,
    networks: NETWORKS,
    now,
    zeroEx: { apiKey: "k" },
    privateRelays: { [ETH]: [FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE] },
    prices: {
      cache: noCache,
      coingecko: { apiKey: "k" },
    },
    nfts: { cache: noCache },
    riskScan: { cache: noCache, scanners: [goplusScanner(testProvider("goplus"))] },
  });
  return { app, up };
};

/** Upstream answers any client can provoke with its own input: never a provider outage. */
const REQUEST_ANSWERS: ReadonlyArray<readonly [string, Upstream]> = [
  ...[400, 401, 403, 404, 413, 422].map((status): readonly [string, Upstream] => [
    `status ${String(status)}`,
    () => new Response("rejected", { status }),
  ]),
  ["a malformed 200 body", () => new Response("<html>")],
  [
    "a JSON-RPC error",
    () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad" } }),
  ],
  [
    "a body over every response cap",
    () => new Response("{}", { headers: { "content-length": String(64 * 1024 * 1024) } }),
  ],
];

/**
 * A refusal the provider announces before doing any work. It parks the account briefly but is never
 * an outage — the provider is reachable by definition, and a broadcast may safely fail over.
 */
const THROTTLED: ReadonlyArray<readonly [string, Upstream]> = [
  ["status 429", () => new Response("throttled", { status: 429 })],
  [
    "status 429 with a Retry-After",
    () => new Response("throttled", { status: 429, headers: { "retry-after": "3" } }),
  ],
];

/** The cheap reachability request the forwarder sends after an attempt times out. */
const isProbe = (call: UpstreamCall): boolean =>
  call.url.endsWith("/blocks/tip/height") ||
  call.url.endsWith("/ping") ||
  call.url.endsWith("/wallet/getnowblock") ||
  call.body.includes('"method":"eth_chainId"') ||
  call.body.includes('"method":"getHealth"');

/**
 * Settles a request under fake timers. Fake time moves only while a timer is armed and stops once
 * the request settles: real async work before the walk (the risk scan hashes its cache key with
 * WebCrypto) arms no fake timer, so a fixed fake-time budget can run out before the walk starts.
 */
const settleUnderFakeTime = async (pending: Response | Promise<Response>): Promise<Response> => {
  const state = { settled: false };
  const settled = Promise.resolve(pending).finally(() => {
    state.settled = true;
  });
  while (!state.settled) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- advancing fake time step by step
    await vi.advanceTimersByTimeAsync(vi.getTimerCount() === 0 ? 0 : 1000);
  }
  return settled;
};

/** Hangs every real call; probe-shaped calls get the given answer instead. */
const hangBut =
  (probe: Upstream): Upstream =>
  // oxlint-disable-next-line typescript/promise-function-async -- hangs by design
  (call, signal) =>
    isProbe(call) ? probe(call, signal) : new Promise<Response>(() => {});

/** Failures only the provider owns: these, and only these, open its breaker. */
const OUTAGES: ReadonlyArray<readonly [string, Upstream]> = [
  ...[500, 503].map((status): readonly [string, Upstream] => [
    `status ${String(status)}`,
    () => new Response("down", { status }),
  ]),
  [
    "a transport error",
    () => {
      throw new TypeError("connection reset");
    },
  ],
];

/**
 * Routes whose first provider declares a probe — the only ones where a timeout can count when the
 * probe also fails. Providers without a probe (0x, Jupiter, Across) never count a timeout.
 */
const PROBED = new Set([
  "POST /v1/rpc/:caip2",
  "POST /v1/private/:caip2/send",
  "POST /v1/private/:caip2/status",
  "POST /v1/history/:caip2",
  "POST /v1/approvals/:caip2",
  `POST ${nftItems.path}`,
  `POST ${nftItem.path}`,
  `POST ${nftCollection.path}`,
  `POST ${nftFloor.path}`,
  "GET /v1/esplora/:caip2/*",
  "POST /v1/esplora/:caip2/*",
  "POST /v1/tron/:caip2/*",
  `POST ${prices.path}`,
  `POST ${priceHistory.path}`,
]);

const forwardedRoutes = Object.entries(ROUTES).filter(
  (entry): entry is [string, Forwarded] => entry[1] !== null,
);

/**
 * The contract endpoints (`METHOD path`) no registered route serves. A `…/*` route serves every
 * narrower contract path under it — esplora's `/tx`, tron's method paths — so coverage is an exact
 * match or a wildcard prefix.
 */
const uncoveredContractRoutes = (routeKeys: ReadonlyArray<string>): string[] =>
  Object.values(contract as Record<string, unknown>)
    .filter(
      (value): value is { readonly method: string; readonly path: string } =>
        typeof value === "object" &&
        value !== null &&
        "method" in value &&
        "path" in value &&
        typeof value.method === "string" &&
        typeof value.path === "string",
    )
    .map((route) => `${route.method} ${route.path}`)
    .filter(
      (key) =>
        !routeKeys.some(
          (route) => route === key || (route.endsWith("/*") && key.startsWith(route.slice(0, -1))),
        ),
    );

describe("shared upstream breakers", () => {
  it("lists every registered route", () => {
    const { app } = appWith(() => new Response("{}"));
    const registered = new Set(
      app.routes.filter((route) => route.method !== "ALL").map((r) => `${r.method} ${r.path}`),
    );
    expect([...registered].toSorted()).toStrictEqual(Object.keys(ROUTES).toSorted());
  });

  it("the route table covers every contract endpoint", () => {
    /* A contract endpoint the app never registered would pass "lists every registered route"
       unnoticed — enumerate the contract module and hold the table to it. */
    expect(uncoveredContractRoutes(Object.keys(ROUTES))).toStrictEqual([]);
  });

  it.each([
    health.path,
    servedNetworks.path,
    phishingListPath,
    "/v1/eligibility",
    `/v1/tokens/${ETH}`,
  ])("GET %s never calls an upstream", async (path) => {
    const { app, up } = appWith(() => new Response("{}"));
    await app.request(path, { headers: headers() });
    expect(up.calls).toHaveLength(0);
  });

  describe.each(forwardedRoutes)("%s", (_key, { request, upstreams }) => {
    const [watched] = upstreams;

    it.each(REQUEST_ANSWERS)(
      "keeps its breaker closed after six requests answered with %s",
      async (_label, answer) => {
        const { app, up } = appWith(answer);
        for (let i = 0; i < 6; i += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive failures on purpose
          await app.request(...request);
        }
        const before = up.callsTo(watched).length;
        await app.request(...request);
        expect(up.callsTo(watched).length).toBeGreaterThan(before);
      },
    );

    it.each(THROTTLED)(
      "cools the account and keeps its breaker closed after %s",
      async (_label, answer) => {
        let clock = 0;
        const { app, up } = appWith(answer, () => clock);
        for (let i = 0; i < 6; i += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive refusals on purpose
          await app.request(...request);
        }
        const before = up.callsTo(watched).length;
        await app.request(...request);
        // The parked account is skipped without a call, whatever the breaker says.
        expect(up.callsTo(watched)).toHaveLength(before);
        clock += 31_000;
        await app.request(...request);
        // Cool-down expired and the breaker never opened: the provider is tried again.
        expect(up.callsTo(watched).length).toBeGreaterThan(before);
      },
    );

    it("keeps its breaker closed after six attempt timeouts the probe survives", async () => {
      vi.useFakeTimers();
      try {
        const { app, up } = appWith(hangBut(() => new Response("{}")));
        // Each request advances the clock just past the walk's timeouts — under the breaker's
        // half-open window, so a call after the last request proves the breaker stayed closed, not
        // that a trial ran.
        const once = async () => {
          await settleUnderFakeTime(app.request(...request));
        };
        // Every request must reach the provider: one flat request is the breaker skipping it —
        // a count check only at the end cannot tell that apart from a half-open trial.
        let count = 0;
        for (let i = 0; i < 7; i += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive timeouts on purpose
          await once();
          const current = up.callsTo(watched).length;
          expect(current).toBeGreaterThan(count);
          count = current;
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(OUTAGES)("opens its breaker after five outages of %s", async (_label, answer) => {
      const { app, up } = appWith(answer);
      for (let i = 0; i < 5; i += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive failures on purpose
        await app.request(...request);
      }
      const before = up.callsTo(watched).length;
      await app.request(...request);
      expect(up.callsTo(watched)).toHaveLength(before);
    });
  });
});

describe.each(forwardedRoutes.filter(([key]) => PROBED.has(key)))(
  "probed route %s",
  (_key, { request, upstreams }) => {
    const [watched] = upstreams;

    it("opens its breaker after five timeouts whose probe also fails", async () => {
      vi.useFakeTimers();
      try {
        const { app, up } = appWith(hangBut(() => new Response("down", { status: 500 })));
        const once = async () => {
          const pending = app.request(...request);
          await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS * upstreams.length + 5000);
          await pending;
        };
        for (let i = 0; i < 5; i += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive failures on purpose
          await once();
        }
        const before = up.callsTo(watched).length;
        await once();
        expect(up.callsTo(watched)).toHaveLength(before);
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks the probe once for timeouts inside its verdict window", async () => {
      vi.useFakeTimers();
      try {
        // Real calls hang; the probe answers — the timeout is the provider's own slowness.
        const { app, up } = appWith(hangBut(() => new Response("{}")));
        // Two concurrent walks time out on the same providers at the same fake instant: each
        // provider's second classify hits the verdict cache, so every provider is probed once.
        const first = app.request(...request);
        const second = app.request(...request);
        await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS * upstreams.length + 5000);
        await first;
        await second;
        const probedUrls = new Set(up.calls.filter(isProbe).map((probe) => probe.url));
        expect(up.calls.filter(isProbe)).toHaveLength(probedUrls.size);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

describe("account cool-down", () => {
  it("skips every network's providers of a throttled account until the cool-down expires", async () => {
    let clock = 0;
    const up = fakeFetch({
      "https://a.test/btc": () => new Response("throttled", { status: 429 }),
      "https://b.test/btc": () => new Response("{}"),
      "https://a.test/evm": () => rpcOk("0xaa36a7"),
      "https://b.test/evm": () => rpcOk("0xaa36a7"),
    });
    const app = gateway({ fetch: up.fetch, networks: NETWORKS, now: () => clock });
    const btc = await app.request(`/v1/esplora/${SIGNET}/fee-estimates`, { headers: headers() });
    expect(btc.status).toBe(200);
    expect(up.callsTo("https://a.test/btc")).toHaveLength(1);
    // The same account is parked on every network, not only the one that throttled it.
    const evm = await app.request(rpcPath(SEPOLIA), post(call("eth_blockNumber")));
    expect(evm.status).toBe(200);
    expect(up.callsTo("https://a.test/evm")).toHaveLength(0);
    clock += 31_000;
    await app.request(rpcPath(SEPOLIA), post(call("eth_blockNumber")));
    expect(up.callsTo("https://a.test/evm")).toHaveLength(1);
  });

  it("answers the smallest announced wait when every provider is cooling", async () => {
    let clock = 0;
    const up = fakeFetch({
      "https://a.test/btc": () =>
        new Response("throttled", { status: 429, headers: { "retry-after": "7" } }),
      "https://b.test/btc": () =>
        new Response("throttled", { status: 429, headers: { "retry-after": "3" } }),
    });
    const app = gateway({ fetch: up.fetch, networks: NETWORKS, now: () => clock });
    const first = await app.request(`/v1/esplora/${SIGNET}/fee-estimates`, {
      headers: headers(),
    });
    expect(first.status).toBe(503);
    expect(first.headers.get("retry-after")).toBe("3");
    clock += 1000;
    const parked = await app.request(`/v1/esplora/${SIGNET}/fee-estimates`, {
      headers: headers(),
    });
    expect(parked.status).toBe(503);
    expect(parked.headers.get("retry-after")).toBe("2");
  });
});

describe("upstream cost metering", () => {
  /** The billing account each upstream URL prefix belongs to. */
  const ACCOUNTS: ReadonlyArray<readonly [string, string]> = [
    ["https://a.test/tron", "trongrid"],
    ["https://a.test", "a"],
    ["https://b.test", "b"],
    [ALCHEMY, "alchemy"],
    ["https://api.0x.org", "0x"],
    ["https://api.jup.ag", "jupiter"],
    ["https://app.across.to", "across"],
    [FLASHBOTS_PRIVATE.url, "flashbots"],
    [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", ""), "flashbots"],
    [MEVBLOCKER_PRIVATE.url, "mevblocker"],
    [MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", ""), "mevblocker"],
    [COINGECKO_API, "coingecko"],
    [DEFILLAMA_API, "defillama"],
    [LIDO_API, "lido"],
  ];
  const accountOf = (url: string): string => {
    const found = ACCOUNTS.find(([prefix]) => url.startsWith(prefix));
    if (found === undefined) {
      throw new Error(`no account for ${url}`);
    }
    return found[1];
  };

  it.each(forwardedRoutes)("meters every upstream call of %s", async (_key, { request }) => {
    const { up } = appWith(() => new Response("{}"));
    const share = recordingLimiter();
    const metered = gateway({
      fetch: up.fetch,
      networks: NETWORKS,
      limiters: { ip: allowAll, rpc: allowAll, default: allowAll, share },
      zeroEx: { apiKey: "k" },
      privateRelays: { [ETH]: [FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE] },
      prices: { cache: noCache, coingecko: { apiKey: "k" } },
      nfts: { cache: noCache },
    });
    await metered.request(...request);
    // One share charge per upstream call, keyed by that call's account and the client's prefix.
    const expected = up.calls.map((c) => `${accountOf(c.url)}:unknown`).toSorted();
    expect(share.keys.toSorted()).toStrictEqual(expected);
    expect(share.deltas.every((delta) => delta >= 1)).toBe(true);
  });

  /*
   * The pinned TRON node request (`x-gateway-provider`, the engine's drop-proof reads) is the same
   * route with a narrowed provider list: it must charge the client share and the account budget
   * exactly like the unpinned request that provider answers, and a refusal of either must neither
   * reach that provider nor fail over to another one.
   */
  describe("a pinned TRON node request", () => {
    const TRON_NODE = `/v1/tron/${NILE}/wallet/getchainparameters`;
    const pinnedPost = (pin: string): RequestInit => ({
      ...post({}),
      headers: headers({ "content-type": "application/json", [PROVIDER_PIN_HEADER]: pin }),
    });
    const metered = (options: {
      readonly up: ReturnType<typeof fakeFetch>;
      readonly share?: RateLimiter;
      readonly refuse?: string;
    }) => {
      const takes: Array<{ account: string; units: number }> = [];
      const app = gateway({
        fetch: options.up.fetch,
        networks: NETWORKS,
        limiters: {
          ip: allowAll,
          rpc: allowAll,
          default: allowAll,
          share: options.share ?? recordingLimiter(),
        },
        budget: {
          take: async (account, units) => {
            takes.push({ account, units });
            await Promise.resolve();
            return account === options.refuse ? { ok: false, retryAfterSeconds: 7 } : { ok: true };
          },
        },
      });
      return { app, takes };
    };
    const answering = () =>
      fakeFetch({
        "https://a.test/tron": () => Response.json({ chainParameter: [] }),
        "https://b.test/tron": () => Response.json({ chainParameter: [] }),
      });

    const ok = () => Response.json({ chainParameter: [] });
    const down = () => new Response("down", { status: 502 });

    it.each([
      // Unpinned, the walk reaches the pin first: trongrid leads, b answers once trongrid is down.
      { pin: "trongrid", url: "https://a.test/tron", first: ok },
      { pin: "b", url: "https://b.test/tron", first: down },
    ])(
      "charges the share and the budget of $pin exactly like its unpinned answer",
      async ({ pin, url, first }) => {
        const unpinnedUp = fakeFetch({ "https://a.test/tron": first, "https://b.test/tron": ok });
        const unpinnedShare = recordingLimiter();
        const unpinned = metered({ up: unpinnedUp, share: unpinnedShare });
        const plain = await unpinned.app.request(TRON_NODE, post({}));
        expect(plain.status).toBe(200);
        expect(plain.headers.get(PROVIDERS_HEADER)).toBe(pin);
        const account = accountOf(url);
        const charges = (share: ReturnType<typeof recordingLimiter>): string[] =>
          share.keys.map((key, i) => `${key}=${String(share.deltas[i])}`);

        const pinnedShare = recordingLimiter();
        const pinnedUp = answering();
        const pinned = metered({ up: pinnedUp, share: pinnedShare });
        const res = await pinned.app.request(TRON_NODE, pinnedPost(pin));
        expect(res.status).toBe(200);
        expect(res.headers.get(PROVIDERS_HEADER)).toBe(pin);

        // Exactly one upstream call, one share charge and one budget draw — all on the pin, each
        // equal to what the unpinned request charged that provider.
        expect(pinnedUp.callsTo(url)).toHaveLength(1);
        expect(pinnedUp.calls).toHaveLength(1);
        expect(pinnedShare.keys).toStrictEqual([`${account}:unknown`]);
        expect(charges(pinnedShare)).toStrictEqual(
          charges(unpinnedShare).filter((charge) => charge.startsWith(`${account}:`)),
        );
        expect(pinnedShare.deltas.every((delta) => delta >= 1)).toBe(true);
        expect(pinned.takes).toStrictEqual(unpinned.takes.filter((t) => t.account === account));
        expect(pinned.takes).toHaveLength(1);
      },
    );

    it("answers 429 on a spent share of the pinned provider without failing over", async () => {
      const up = answering();
      // Only b's share is spent — trongrid would answer if the pin let the walk move on.
      const share = {
        limit: async ({ key }: { key: string }) => {
          await Promise.resolve();
          return { success: !key.startsWith("b:") };
        },
      };
      const { app } = metered({ up, share });
      const res = await app.request(TRON_NODE, pinnedPost("b"));
      expect(res.status).toBe(429);
      expect(up.calls).toHaveLength(0);
    });

    it("answers 503 on a spent budget of the pinned provider without failing over", async () => {
      const up = answering();
      const { app, takes } = metered({ up, refuse: "b" });
      const res = await app.request(TRON_NODE, pinnedPost("b"));
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("7");
      expect(takes.map((t) => t.account)).toStrictEqual(["b"]);
      expect(up.calls).toHaveLength(0);
    });
  });

  /*
   * The pinned JSON-RPC request (`x-gateway-provider`, the engine's Solana drop-proof reads) is
   * the same route with a narrowed provider list: it must charge the client share and the
   * account budget exactly like the unpinned request that provider answers, and a refusal of
   * either must neither reach that provider nor fail over to another one.
   */
  describe("a pinned Solana rpc request", () => {
    const SOLANA_RPC = rpcPath(SOLANA);
    const pinnedPost = (pin: string): RequestInit => ({
      ...post(call("getSlot")),
      headers: headers({ "content-type": "application/json", [PROVIDER_PIN_HEADER]: pin }),
    });
    const metered = (options: {
      readonly up: ReturnType<typeof fakeFetch>;
      readonly share?: RateLimiter;
      readonly refuse?: string;
    }) => {
      const takes: Array<{ account: string; units: number }> = [];
      const app = gateway({
        fetch: options.up.fetch,
        networks: NETWORKS,
        limiters: {
          ip: allowAll,
          rpc: allowAll,
          default: allowAll,
          share: options.share ?? recordingLimiter(),
        },
        budget: {
          take: async (account, units) => {
            takes.push({ account, units });
            await Promise.resolve();
            return account === options.refuse ? { ok: false, retryAfterSeconds: 7 } : { ok: true };
          },
        },
      });
      return { app, takes };
    };
    const answering = () =>
      fakeFetch({
        "https://a.test/sol": () => rpcOk(42),
        "https://b.test/sol": () => rpcOk(42),
      });

    const ok = () => rpcOk(42);
    const down = () => new Response("down", { status: 502 });

    it.each([
      // Unpinned, the walk reaches the pin first: a leads, b answers once a is down.
      { pin: "a", url: "https://a.test/sol", first: ok },
      { pin: "b", url: "https://b.test/sol", first: down },
    ])(
      "charges the share and the budget of $pin exactly like its unpinned answer",
      async ({ pin, url, first }) => {
        const unpinnedUp = fakeFetch({ "https://a.test/sol": first, "https://b.test/sol": ok });
        const unpinnedShare = recordingLimiter();
        const unpinned = metered({ up: unpinnedUp, share: unpinnedShare });
        const plain = await unpinned.app.request(SOLANA_RPC, post(call("getSlot")));
        expect(plain.status).toBe(200);
        expect(plain.headers.get(PROVIDERS_HEADER)).toBe(pin);
        const account = accountOf(url);
        const charges = (share: ReturnType<typeof recordingLimiter>): string[] =>
          share.keys.map((key, i) => `${key}=${String(share.deltas[i])}`);

        const pinnedShare = recordingLimiter();
        const pinnedUp = answering();
        const pinned = metered({ up: pinnedUp, share: pinnedShare });
        const res = await pinned.app.request(SOLANA_RPC, pinnedPost(pin));
        expect(res.status).toBe(200);
        expect(res.headers.get(PROVIDERS_HEADER)).toBe(pin);

        // Exactly one upstream call, one share charge and one budget draw — all on the pin, each
        // equal to what the unpinned request charged that provider.
        expect(pinnedUp.callsTo(url)).toHaveLength(1);
        expect(pinnedUp.calls).toHaveLength(1);
        expect(pinnedShare.keys).toStrictEqual([`${account}:unknown`]);
        expect(charges(pinnedShare)).toStrictEqual(
          charges(unpinnedShare).filter((charge) => charge.startsWith(`${account}:`)),
        );
        expect(pinnedShare.deltas.every((delta) => delta >= 1)).toBe(true);
        expect(pinned.takes).toStrictEqual(unpinned.takes.filter((t) => t.account === account));
        expect(pinned.takes).toHaveLength(1);
      },
    );

    it("answers 429 on a spent share of the pinned provider without failing over", async () => {
      const up = answering();
      // Only b's share is spent — a would answer if the pin let the walk move on.
      const share = {
        limit: async ({ key }: { key: string }) => {
          await Promise.resolve();
          return { success: !key.startsWith("b:") };
        },
      };
      const { app } = metered({ up, share });
      const res = await app.request(SOLANA_RPC, pinnedPost("b"));
      expect(res.status).toBe(429);
      expect(up.calls).toHaveLength(0);
    });

    it("answers 503 on a spent budget of the pinned provider without failing over", async () => {
      const up = answering();
      const { app, takes } = metered({ up, refuse: "b" });
      const res = await app.request(SOLANA_RPC, pinnedPost("b"));
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("7");
      expect(takes.map((t) => t.account)).toStrictEqual(["b"]);
      expect(up.calls).toHaveLength(0);
    });

    it("rejects an unknown pin with 400 before any upstream call", async () => {
      const up = answering();
      const { app } = metered({ up });
      const res = await app.request(SOLANA_RPC, pinnedPost("nobody"));
      expect(res.status).toBe(400);
      expect(up.calls).toHaveLength(0);
    });
  });
});

describe("history cursor bounds", () => {
  const transfersPage = () => Response.json({ jsonrpc: "2.0", id: 1, result: { transfers: [] } });

  it.each([
    ["2^64", (2n ** 64n).toString()],
    ["just above int64", "9223372036854775808"],
    ["20 digits", "9".repeat(20)],
  ])("refuses a %s cursor before any upstream call", async (_label, cursor) => {
    const up = fakeFetch({ [ALCHEMY]: transfersPage });
    const app = gateway({ fetch: up.fetch, networks: NETWORKS });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive requests on purpose
      const res = await app.request(historyPath(ETH), post({ address: OWNER, cursor }));
      statuses.push(res.status);
    }
    expect(statuses).toStrictEqual([400, 400, 400, 400, 400]);
    expect(up.calls).toHaveLength(0);
    const victim = await app.request(historyPath(ETH), post({ address: OWNER }));
    expect(victim.status).toBe(200);
  });

  it("forwards the largest accepted cursor as its hex block bound", async () => {
    const up = fakeFetch({ [ALCHEMY]: transfersPage });
    const res = await gateway({ fetch: up.fetch, networks: NETWORKS }).request(
      historyPath(ETH),
      post({ address: OWNER, cursor: "9223372036854775807" }),
    );
    expect(res.status).toBe(200);
    const bodies = up.calls.map(
      (c) => (JSON.parse(c.body) as { params: Array<{ toBlock: string }> }).params[0]?.toBlock,
    );
    expect(bodies).toStrictEqual(["0x7fffffffffffffff", "0x7fffffffffffffff"]);
  });

  it("answers an upstream 400 for a client's history request with 400, not a provider failure", async () => {
    const up = fakeFetch({
      [ALCHEMY]: () => new Response('{"error":"Invalid block parameter"}', { status: 400 }),
    });
    const res = await gateway({ fetch: up.fetch, networks: NETWORKS }).request(
      historyPath(ETH),
      post({ address: OWNER, cursor: "100" }),
    );
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toStrictEqual({ error: "invalid-request" });
  });
});

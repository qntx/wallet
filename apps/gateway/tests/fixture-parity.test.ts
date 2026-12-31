// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- route-template probing and route-specific body shapes are inherently conditional
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod/mini";

import {
  accepts,
  approvals,
  bridgeQuote,
  eligibility,
  esploraGet,
  health,
  history,
  lidoYield,
  nftCollection,
  nftFloor,
  nftItem,
  nftItems,
  phishingList,
  priceHistory,
  prices,
  privateSend,
  privateStatus,
  pushCapabilities,
  pushSubscribe,
  pushUnsubscribe,
  pushWatch,
  riskScan,
  rpc,
  servedNetworks,
  swapQuote,
  swapQuoteSolana,
  tokenList,
  tron,
} from "@qntx/wallet-engine/gateway/contract";
import { createGatewayFixture } from "@qntx/wallet-engine/gateway/testing";
import type { GatewayFixtureScript } from "@qntx/wallet-engine/gateway/testing";

import { FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE } from "../src/providers/private.ts";
import { GOPLUS_API, goplusScanner } from "../src/providers/risk-goplus.ts";
import type { PushBackend, PushService } from "../src/push/backend.ts";
import { SNAPSHOT_KEY } from "../src/risk/phishing.ts";
import type { GatewayNetwork } from "../src/types.ts";
import {
  CLIENT_ID,
  SEPOLIA,
  SIGNET,
  call,
  expectContract,
  fakeFetch,
  gateway,
  headers,
  memoryEdgeCache,
  memoryRiskStore,
  post,
  rpcOk,
  testProvider,
} from "./helpers.ts";

const CLIENT = CLIENT_ID;
const MAINNET = "eip155:1";
const OPTIMISM = "eip155:10";
const TRON_NILE = "tron:3448148188";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const OWNER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const TAKER = "0x8f3796aa4dB3f47E0fE0D19f9c3c96a51aD5f0F8";
const AH = "0x0000000000001fF3684f28c67538d4D072C22734";
const HASH = `0x${"ab".repeat(32)}`;
const RAW = `0x02${"ab".repeat(64)}`;
const ASSET = "eip155:1/slip44:60";
const WSOL = "So11111111111111111111111111111111111111112";
const SUSDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const STAKER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
const STABLE = "5A5XJTxSYiFzmYtMiFwjqH9Cu3Lan6wFsjMuLTSjsGLB";
const PUSH_SECRET = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const PUSH_BEARER = { authorization: `Bearer ${PUSH_SECRET}` };

const appOf = gateway({ fetch: fakeFetch({}).fetch });
const routerTable = [
  ...new Set(
    appOf.routes
      .filter((route) => route.method !== "ALL" && route.path.startsWith("/v1/"))
      .map((route) => `${route.method} ${route.path}`),
  ),
].toSorted();

const probePath = (template: string): string =>
  template.replace(":caip2", SEPOLIA).replace(":family", "evm").replace("*", "x");

const probe = (row: string): Request =>
  new Request(`https://parity.test${probePath(row.slice(row.indexOf(" ") + 1))}`, {
    method: row.slice(0, row.indexOf(" ")),
    headers: { "x-client-id": CLIENT },
  });

const body = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

const NFT_NETWORKS: ReadonlyArray<GatewayNetwork> = [
  { id: MAINNET, providers: [{ id: "alchemy", url: "https://eth.alchemy.test/v2" }] },
  { id: SOLANA, providers: [{ id: "alchemy", url: "https://sol.alchemy.test/v2" }] },
];
const NFT_API = "https://eth.alchemy.test/nft/v3";
const nftFixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`fixtures/nfts/${name}.json`, import.meta.url).pathname, "utf8"));
const nftApp = (answer: unknown) =>
  gateway({
    fetch: fakeFetch({ [NFT_API]: () => Response.json(answer) }).fetch,
    networks: NFT_NETWORKS,
  });

const historyNetworks: ReadonlyArray<GatewayNetwork> = [
  { id: MAINNET, providers: [{ id: "alchemy", url: "https://eth.alchemy.test/v2" }] },
];
const alchemyRpc = (result: unknown) =>
  gateway({
    fetch: fakeFetch({
      "https://eth.alchemy.test": (upstream) => {
        const request = JSON.parse(upstream.body) as { method?: string };
        if (request.method === "eth_blockNumber") {
          return rpcOk("0x1934953");
        }
        if (request.method === "alchemy_getAssetTransfers") {
          return Response.json({ jsonrpc: "2.0", id: 1, result: { transfers: [] } });
        }
        return rpcOk(result);
      },
    }).fetch,
    networks: historyNetworks,
  });

const privateNetworks: ReadonlyArray<GatewayNetwork> = [
  { id: MAINNET, providers: [{ id: "a", url: "https://public.test/evm" }] },
];
const PRIVATE_STATUS_PENDING = { status: "PENDING", hash: HASH } as const;
const privateApp = (statusAnswer: unknown = PRIVATE_STATUS_PENDING) =>
  gateway({
    fetch: fakeFetch({
      [FLASHBOTS_PRIVATE.url]: () => rpcOk(HASH),
      [MEVBLOCKER_PRIVATE.url]: () => rpcOk(HASH),
      [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", "")]: () => Response.json(statusAnswer),
      [MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", "")]: () => Response.json(statusAnswer),
    }).fetch,
    networks: privateNetworks,
    privateRelays: { [MAINNET]: [FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE] },
  });

const zeroxFilled = {
  liquidityAvailable: true,
  allowanceTarget: AH,
  blockNumber: "21000000",
  buyAmount: "400000000000000",
  buyToken: WETH,
  sellAmount: "1000000",
  sellToken: USDC,
  minBuyAmount: "380000000000000",
  fees: { integratorFee: null, zeroExFee: { amount: "500", token: USDC, type: "volume" } },
  transaction: { to: AH, data: "0x2213bc0b00", value: "0", gas: "210000", gasPrice: "1" },
  zid: "zid",
};

const solIx = (overrides: Record<string, unknown> = {}) => ({
  programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  accounts: [{ pubkey: STAKER, isSigner: true, isWritable: true }],
  data: "CQ==",
  ...overrides,
});
const jupBuild = {
  inputMint: WSOL,
  outputMint: SUSDC,
  inAmount: "100000000",
  outAmount: "8944396",
  otherAmountThreshold: "8899675",
  swapMode: "ExactIn",
  slippageBps: 50,
  priceImpactPct: "0",
  computeBudgetInstructions: [solIx({ programId: "ComputeBudget111111111111111111111111111111" })],
  setupInstructions: [solIx()],
  swapInstruction: solIx({ programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" }),
  cleanupInstruction: solIx(),
  otherInstructions: [],
  tipInstruction: null,
  addressesByLookupTableAddress: { [STABLE]: [WSOL, SUSDC] },
  transactionVersion: 0,
};

const USDC10 = "0x0b2c639c533813f4aa9d7837caf62653d097ff85";
const acrossFees = {
  inputToken: { address: USDC },
  outputToken: { address: USDC10 },
  timestamp: 1794190799,
  isAmountTooLow: false,
  exclusiveRelayer: "0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0",
  exclusivityDeadline: 1794191119,
  fillDeadline: 1794197999,
  estimatedFillTimeSec: 120,
  outputAmount: "299966316",
  spokePoolAddress: "0x5c7bcd6e7de5423a257d81b442095a1a6ced35c5",
  limits: { minDeposit: "1000", maxDeposit: "900000000000000000000" },
};

const backend = (): PushBackend => ({
  subscribe: async () => {
    await Promise.resolve();
    return {
      ok: true,
      value: {
        id: "8ee86d90f223f4765aff16c21e04ecaf",
        networks: [MAINNET],
        expiresAt: 1_800_000_000_000,
      },
    };
  },
  unsubscribe: async () => {
    await Promise.resolve();
    return { ok: true, value: undefined };
  },
  watch: async () => {
    await Promise.resolve();
    return { ok: true, value: undefined };
  },
  ingest: async () => {
    await Promise.resolve();
    return { ok: true, value: undefined };
  },
});
const pushService: PushService = {
  platforms: ["apns"],
  families: ["evm"],
  backend,
  limiter: { limit: async () => Promise.resolve({ success: true }) },
};
const pushApp = () => gateway({ fetch: fakeFetch({}).fetch, push: pushService });

const scanner = () => goplusScanner(testProvider("goplus"));
const scannerApp = () =>
  gateway({
    fetch: fakeFetch({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
        Response.json(
          JSON.parse(
            readFileSync(
              new URL("fixtures/risk-goplus/goplus-evm-native-transfer.json", import.meta.url)
                .pathname,
              "utf8",
            ),
          ),
        ),
    }).fetch,
    networks: [
      { id: MAINNET, providers: [{ id: "a", url: "https://a.test/evm" }] },
      { id: SOLANA, providers: [{ id: "a", url: "https://a.test/sol" }] },
    ],
    riskScan: { cache: memoryEdgeCache(), scanners: [scanner()] },
  });

const cachedPricesApp = async (): Promise<ReturnType<typeof gateway>> => {
  const cache = memoryEdgeCache();
  const now = Date.now();
  await cache.put(
    `usd/${ASSET}`,
    JSON.stringify({
      expiresAt: now + 300_000,
      provider: "fixture",
      quote: { asset: ASSET, price: "1", change24h: null, updatedAt: now },
    }),
    300,
  );
  return gateway({ fetch: fakeFetch({}).fetch, prices: { cache } });
};

const cachedPriceHistoryApp = async (): Promise<ReturnType<typeof gateway>> => {
  const cache = memoryEdgeCache();
  const now = Date.now();
  await cache.put(
    `history/usd/1d/${ASSET}`,
    JSON.stringify({
      expiresAt: now + 300_000,
      provider: "fixture",
      points: [
        { at: now - 60_000, price: "1" },
        { at: now, price: "2" },
      ],
    }),
    300,
  );
  return gateway({ fetch: fakeFetch({}).fetch, prices: { cache } });
};

const cachedYieldApp = async (): Promise<ReturnType<typeof gateway>> => {
  const cache = memoryEdgeCache();
  const now = Date.now();
  await cache.put(
    "lido",
    JSON.stringify({ expiresAt: now + 3_600_000, answer: { apr: "2.31", at: now } }),
    3600,
  );
  return gateway({ fetch: fakeFetch({}).fetch, yields: { cache } });
};

const phishingApp = async (): Promise<ReturnType<typeof gateway>> => {
  const risk = memoryRiskStore();
  await risk.put(
    SNAPSHOT_KEY,
    JSON.stringify({ kind: "snapshot", version: 1, deny: "", allow: "" }),
  );
  return gateway({ fetch: fakeFetch({}).fetch, risk });
};

const tokensApp = async (): Promise<ReturnType<typeof gateway>> => {
  const tokens = memoryRiskStore();
  await tokens.put(
    `tokens:${SEPOLIA}`,
    JSON.stringify({ network: SEPOLIA, version: 1, sources: ["uniswap"], tokens: [] }),
  );
  return gateway({ fetch: fakeFetch({}).fetch, tokens });
};

const subscriptionBody = {
  platform: "apns",
  token: "abababababababababababababababababababababababababababababababab",
  key: PUSH_SECRET,
  networks: [MAINNET],
  addresses: ["0x1111111111111111111111111111111111111111"],
};
const authPost = (bodyValue: unknown): RequestInit => ({
  method: "POST",
  headers: headers({ "content-type": "application/json", ...PUSH_BEARER }),
  body: JSON.stringify(bodyValue),
});
const authPut = (bodyValue: unknown): RequestInit => ({
  method: "PUT",
  headers: headers({ "content-type": "application/json", ...PUSH_BEARER }),
  body: JSON.stringify(bodyValue),
});

type Sample = {
  readonly request: () => Request;
  readonly real: () => Promise<ReturnType<typeof gateway>> | ReturnType<typeof gateway>;
  readonly schema: z.ZodMiniType;
  readonly status?: number;
};

const req = (path: string, init?: RequestInit): (() => Request) => {
  const requestInit = init ?? { headers: headers() };
  const method = requestInit.method ?? "GET";
  return () => new Request(`https://parity.test${path}`, { ...requestInit, method });
};

const quoteQuery = `network=${SEPOLIA}&sellToken=${USDC}&buyToken=${WETH}&sellAmount=1000000&taker=${TAKER}&slippageBps=100`;
const solQuery = `network=${SOLANA}&inputMint=${WSOL}&outputMint=${SUSDC}&amount=100000000&taker=${STAKER}&slippageBps=50`;
const bridgeQuery = `network=${MAINNET}&destinationNetwork=${OPTIMISM}&inputToken=${USDC}&outputToken=${USDC10}&amount=300000000&taker=${TAKER}`;

const samples: Readonly<Record<string, Sample>> = {
  "GET /v1/health": {
    request: req("/v1/health", { method: "GET" }),
    real: () => gateway({ fetch: fakeFetch({}).fetch }),
    schema: health.response,
  },
  "GET /v1/networks": {
    request: req("/v1/networks"),
    real: () => gateway({ fetch: fakeFetch({}).fetch }),
    schema: servedNetworks.response,
  },
  "GET /v1/eligibility": {
    request: req("/v1/eligibility"),
    real: () => gateway({ fetch: fakeFetch({}).fetch }),
    schema: eligibility.response,
  },
  "POST /v1/rpc/:caip2": {
    request: req(`/v1/rpc/${SEPOLIA}`, post(call("eth_chainId"))),
    real: () =>
      gateway({ fetch: fakeFetch({ "https://a.test/evm": () => rpcOk("0xaa36a7") }).fetch }),
    schema: rpc.response,
  },
  "GET /v1/esplora/:caip2/*": {
    request: req(`/v1/esplora/${SIGNET}/fee-estimates`),
    real: () =>
      gateway({
        fetch: fakeFetch({ "https://a.test/btc": () => Response.json({ "1": 5.2 }) }).fetch,
      }),
    schema: esploraGet.response,
  },
  "POST /v1/esplora/:caip2/*": {
    request: req(`/v1/esplora/${SIGNET}/tx`, {
      method: "POST",
      headers: headers({ "content-type": "text/plain" }),
      body: "0200000001",
    }),
    real: () =>
      gateway({
        fetch: fakeFetch({ "https://a.test/btc": () => Response.json(HASH.slice(2)) }).fetch,
      }),
    schema: z.unknown(),
  },
  "POST /v1/tron/:caip2/*": {
    request: req(`/v1/tron/${TRON_NILE}/wallet/getchainparameters`, post({})),
    real: () =>
      gateway({
        fetch: fakeFetch({
          "https://a.test/tron": () => Response.json({ chainParameter: [] }),
        }).fetch,
        networks: [{ id: TRON_NILE, providers: [{ id: "trongrid", url: "https://a.test/tron" }] }],
      }),
    schema: tron.response,
  },
  "POST /v1/private/:caip2/send": {
    request: req(`/v1/private/${MAINNET}/send`, post(call("eth_sendRawTransaction", [RAW]))),
    real: () => privateApp(),
    schema: privateSend.response,
  },
  "POST /v1/private/:caip2/status": {
    request: req(`/v1/private/${MAINNET}/status`, post({ hash: HASH, relay: "flashbots" })),
    real: () => privateApp(),
    schema: privateStatus.response,
  },
  "POST /v1/history/:caip2": {
    request: req(`/v1/history/${MAINNET}`, post({ address: OWNER })),
    real: () => alchemyRpc([]),
    schema: history.response,
  },
  "POST /v1/approvals/:caip2": {
    request: req(`/v1/approvals/${MAINNET}`, post({ address: OWNER })),
    real: () => alchemyRpc([]),
    schema: approvals.response,
  },
  "POST /v1/nfts/items/:caip2": {
    request: req(`/v1/nfts/items/${MAINNET}`, post({ owner: OWNER.toLowerCase() })),
    real: () => nftApp({ ownedNfts: [], pageKey: null }),
    schema: nftItems.response,
  },
  "POST /v1/nfts/item/:caip2": {
    request: req(`/v1/nfts/item/${MAINNET}`, post({ contract: USDC, tokenId: "44" })),
    real: () => nftApp(nftFixture("evm-item-detail")),
    schema: nftItem.response,
  },
  "POST /v1/nfts/collection/:caip2": {
    request: req(`/v1/nfts/collection/${MAINNET}`, post({ collection: USDC })),
    real: () => nftApp(nftFixture("evm-collection")),
    schema: nftCollection.response,
  },
  "POST /v1/nfts/floor/:caip2": {
    request: req(`/v1/nfts/floor/${MAINNET}`, post({ collection: USDC })),
    real: () => nftApp(nftFixture("evm-floor")),
    schema: nftFloor.response,
  },
  "GET /v1/quotes/swap": {
    request: req(`/v1/quotes/swap?${quoteQuery}`),
    real: () =>
      gateway({
        fetch: fakeFetch({
          "https://api.0x.org/swap/allowance-holder/quote": () => Response.json(zeroxFilled),
        }).fetch,
        zeroEx: { apiKey: "k" },
      }),
    schema: swapQuote.response,
  },
  "GET /v1/quotes/swap/solana": {
    request: req(`/v1/quotes/swap/solana?${solQuery}`),
    real: () =>
      gateway({
        fetch: fakeFetch({ "https://api.jup.ag/swap/v2/build": () => Response.json(jupBuild) })
          .fetch,
      }),
    schema: swapQuoteSolana.response,
  },
  "GET /v1/quotes/bridge": {
    request: req(`/v1/quotes/bridge?${bridgeQuery}`),
    real: () =>
      gateway({
        fetch: fakeFetch({
          "https://app.across.to/api/suggested-fees": () => Response.json(acrossFees),
        }).fetch,
      }),
    schema: bridgeQuote.response,
  },
  "GET /v1/yields/lido": {
    request: req("/v1/yields/lido"),
    real: cachedYieldApp,
    schema: lidoYield.response,
  },
  "GET /v1/risk/lists/phishing": {
    request: req("/v1/risk/lists/phishing"),
    real: phishingApp,
    schema: phishingList.response,
  },
  "POST /v1/risk/transaction/:caip2": {
    request: req(
      `/v1/risk/transaction/${MAINNET}`,
      post({ kind: "evm", from: OWNER, value: "1", data: "0x" }),
    ),
    real: scannerApp,
    schema: riskScan.response,
  },
  "GET /v1/push": {
    request: req("/v1/push"),
    real: pushApp,
    schema: pushCapabilities.response,
  },
  "PUT /v1/push/:family/subscription": {
    request: req("/v1/push/evm/subscription", authPut(subscriptionBody)),
    real: pushApp,
    schema: pushSubscribe.response,
  },
  "DELETE /v1/push/:family/subscription": {
    request: req("/v1/push/evm/subscription", {
      method: "DELETE",
      headers: headers(PUSH_BEARER),
    }),
    real: pushApp,
    schema: pushUnsubscribe.response,
    status: 204,
  },
  "POST /v1/push/:family/transactions": {
    request: req("/v1/push/evm/transactions", authPost({ network: MAINNET, hash: "abc123" })),
    real: pushApp,
    schema: pushWatch.response,
  },
  "GET /v1/tokens/:caip2": {
    request: req(`/v1/tokens/${SEPOLIA}`),
    real: tokensApp,
    schema: tokenList.response,
  },
  "POST /v1/prices/:family": {
    request: req("/v1/prices/evm", post({ currency: "usd", assets: [ASSET] })),
    real: cachedPricesApp,
    schema: prices.response,
  },
  "POST /v1/prices/:family/history": {
    request: req("/v1/prices/evm/history", post({ asset: ASSET, currency: "usd", range: "1d" })),
    real: cachedPriceHistoryApp,
    schema: priceHistory.response,
  },
};

const fixtureScript: GatewayFixtureScript = {
  networks: {
    served: [SEPOLIA, MAINNET, OPTIMISM, SOLANA, SIGNET, TRON_NILE],
    private: [MAINNET],
  },
  rpc: (_network, rpcCall) => (rpcCall.method === "eth_chainId" ? "0xaa36a7" : null),
  esplora: (_network, request) => (request.path === "/tx" ? HASH.slice(2) : { "1": 5.2 }),
  tron: () => ({ chainParameter: [] }),
  eligibility: () => ({ country: null, region: null, apps: {} }),
  privateSend: () => ({ jsonrpc: "2.0", id: 1, result: HASH }),
  privateStatus: () => ({ status: "pending" }),
  history: () => ({ items: [], cursor: null, truncated: false }),
  approvals: () => ({ toBlock: "1", candidates: [], truncated: false }),
  nftItems: () => ({ items: [], cursor: null }),
  nftItem: () => ({
    item: {
      contract: USDC,
      tokenId: "44",
      standard: "erc721",
      balance: "1",
      name: null,
      image: null,
      animation: null,
      collection: null,
      spam: false,
    },
    description: null,
    attributes: [],
    externalUrl: null,
  }),
  nftCollection: () => ({
    id: USDC,
    name: null,
    symbol: null,
    description: null,
    image: null,
    totalSupply: null,
    standard: "erc721",
    spam: false,
    verified: false,
  }),
  nftFloor: () => ({ floors: [] }),
  swapQuote: () => ({ liquidity: false }),
  swapQuoteSolana: () => ({ liquidity: false }),
  bridgeQuote: () => ({ liquidity: false }),
  lidoYield: () => ({ apr: "1.00", at: 1 }),
  phishingList: () => ({ kind: "current", version: 1 }),
  riskScan: () => ({ provider: "fixture", findings: [] }),
  pushCapabilities: () => ({ platforms: ["apns"], families: ["evm"] }),
  pushSubscribe: () => ({ id: "0".repeat(32), networks: [MAINNET], expiresAt: 1 }),
  pushUnsubscribe: () => undefined,
  pushWatch: () => ({}),
  tokenList: () => ({ network: SEPOLIA, version: 1, sources: ["uniswap"], tokens: [] }),
  prices: () => ({ currency: "usd", prices: [], missing: [ASSET], unsupported: [] }),
  priceHistory: () => ({ asset: ASSET, currency: "usd", range: "1d", status: "missing" }),
};

const parseFixtureBody = async (response: Response, schema: z.ZodMiniType): Promise<void> => {
  if (response.status === 204) {
    expect(accepts(schema, undefined)).toBe(true);
    return;
  }
  const text = await response.text();
  let value: unknown = text;
  try {
    value = JSON.parse(text);
  } catch {
    // Esplora text responses are contract-valid opaque payloads.
  }
  expect(accepts(schema, value)).toBe(true);
};

describe("gateway fixture parity", () => {
  it("the sample table keys are the real gateway route table", () => {
    expect(Object.keys(samples).toSorted()).toStrictEqual(routerTable);
  });

  it.each(routerTable)("recognizes %s", async (row) => {
    const fixture = createGatewayFixture({});
    const response = await fixture(probe(row));
    expect([response.status, await body(response)]).not.toStrictEqual([
      404,
      { error: "not-found" },
    ]);
  });

  it("the probed empty fixture recognizes exactly the real route table", async () => {
    const fixture = createGatewayFixture({});
    const probed = await Promise.all(
      routerTable.map(async (row) => {
        const response = await fixture(probe(row));
        const envelope = await body(response);
        return {
          row,
          recognized: !(
            response.status === 404 && JSON.stringify(envelope) === '{"error":"not-found"}'
          ),
        };
      }),
    );
    expect(
      probed
        .filter(({ recognized }) => recognized)
        .map(({ row }) => row)
        .toSorted(),
    ).toStrictEqual(routerTable);
  });

  it.each(routerTable)("matches client-id and wrong-method envelopes for %s", async (row) => {
    const app = gateway({ fetch: fakeFetch({}).fetch });
    const fixture = createGatewayFixture({});
    const path = probePath(row.slice(row.indexOf(" ") + 1));
    const template = row.slice(row.indexOf(" ") + 1);
    const methods = new Set(
      routerTable
        .filter((candidate) => candidate.endsWith(` ${template}`))
        .map((candidate) => candidate.slice(0, candidate.indexOf(" "))),
    );
    const wrong =
      ["GET", "POST", "PUT", "DELETE"].find((method) => !methods.has(method)) ?? "PATCH";
    const cases = [
      { method: row.slice(0, row.indexOf(" ")), headers: {} },
      { method: row.slice(0, row.indexOf(" ")), headers: { "x-client-id": "bad" } },
      { method: wrong, headers: { "x-client-id": CLIENT } },
    ];
    await Promise.all(
      cases
        .filter(
          (init) =>
            !(path === "/v1/health" && !("x-client-id" in init.headers) && init.method === "GET"),
        )
        .map(async (init) => {
          const [real, imitation] = await Promise.all([
            app.fetch(new Request(`https://parity.test${path}`, init)),
            fixture(new Request(`https://parity.test${path}`, init)),
          ]);
          const [realBody, imitationBody] = await Promise.all([body(real), body(imitation)]);
          expect([imitation.status, imitationBody]).toStrictEqual([real.status, realBody]);
        }),
    );
  });

  it.each(Object.entries(samples))(
    "%s answers a schema-valid 2xx in both gateways",
    async (row, sample) => {
      const app = await sample.real();
      const fixture = createGatewayFixture(fixtureScript);
      const [real, imitation] = await Promise.all([
        app.fetch(sample.request()),
        fixture(sample.request()),
      ]);
      const expected = sample.status ?? 200;
      expect(real.status, `${row} real`).toBe(expected);
      expect(imitation.status, `${row} fixture`).toBe(expected);
      expect(imitation.headers.get("x-gateway-fixture")).toBe("1");
      if (expected === 204) {
        expect(accepts(sample.schema, undefined)).toBe(true);
        await expect(real.text()).resolves.toBe("");
        await expect(imitation.text()).resolves.toBe("");
        return;
      }
      if (row === "POST /v1/esplora/:caip2/*") {
        expect(accepts(sample.schema, await real.json())).toBe(true);
        await parseFixtureBody(imitation, sample.schema);
        return;
      }
      await expectContract(real, sample.schema);
      await parseFixtureBody(imitation, sample.schema);
    },
  );

  it.each([
    ["GET", "/v1/definitely-unknown"],
    ["DELETE", "/v1/health"],
    ["GET", "/v1/rpc/eip155:1"],
  ])("matches the real gateway envelope for %s %s", async (method, path) => {
    const app = gateway({ fetch: fakeFetch({}).fetch });
    const fixture = createGatewayFixture({});
    const init = { method, headers: { "x-client-id": CLIENT } };
    const real = await app.fetch(new Request(`https://parity.test${path}`, init));
    const imitation = await fixture(new Request(`https://parity.test${path}`, init));
    expect(imitation.status).toBe(real.status);
    await expect(body(imitation)).resolves.toStrictEqual(await body(real));
  });
});

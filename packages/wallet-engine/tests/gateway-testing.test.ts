// oxlint-disable vitest/no-conditional-in-test -- endpoint dispatch over the contract matrix is inherently conditional
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod/mini";

import * as contract from "../src/gateway/contract/index.ts";
import { createGatewayFixture } from "../src/gateway/contract/testing/index.ts";
import type { GatewayFixtureScript } from "../src/gateway/contract/testing/index.ts";

const CLIENT = "0".repeat(32);
const SECRET = `${"A".repeat(42)}A`;
const AUTH = { authorization: `Bearer ${SECRET}`, "x-client-id": CLIENT };
const EVM = "0x0000000000000000000000000000000000000001";
const EVM2 = "0x0000000000000000000000000000000000000002";
const HASH = `0x${"0".repeat(64)}`;
const SEPOLIA = "eip155:11155111";
const MAINNET = "eip155:1";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BITCOIN = "bip122:000000000019d6689c085ae165831e93";
const TRON = "tron:728126428";
const SOLANA_KEY = "11111111111111111111111111111111";
const ASSET = "eip155:1/slip44:60";
const NFT_ITEM = {
  contract: EVM,
  tokenId: "1",
  standard: "erc721",
  balance: "1",
  name: null,
  image: null,
  animation: null,
  collection: null,
  spam: false,
} as const;

const answers = {
  eligibility: { country: null, region: null, apps: {} },
  privateSend: { jsonrpc: "2.0", id: 1, result: HASH },
  privateStatus: { status: "unknown" },
  history: { items: [], cursor: null, truncated: false },
  approvals: { toBlock: "1", candidates: [], truncated: false },
  nftItems: { items: [], cursor: null },
  nftItem: { item: NFT_ITEM, description: null, attributes: [], externalUrl: null },
  nftCollection: {
    id: EVM,
    name: null,
    symbol: null,
    description: null,
    image: null,
    totalSupply: null,
    standard: "erc721",
    spam: false,
    verified: false,
  },
  nftFloor: { floors: [] },
  swapQuote: { liquidity: false },
  swapQuoteSolana: { liquidity: false },
  bridgeQuote: { liquidity: false },
  lidoYield: { apr: "1.00", at: 1 },
  phishingList: { kind: "current", version: 1 },
  riskScan: { provider: "fixture", findings: [] },
  pushCapabilities: { platforms: ["apns"], families: ["evm"] },
  pushSubscribe: { id: "0".repeat(32), networks: [SEPOLIA], expiresAt: 1 },
  pushUnsubscribe: undefined,
  pushWatch: {},
  tokenList: { network: SEPOLIA, version: 1, sources: ["uniswap"], tokens: [] },
  prices: { currency: "usd", prices: [], missing: [ASSET], unsupported: [] },
  priceHistory: { asset: ASSET, currency: "usd", range: "1d", status: "missing" },
} as const;

const fixtureNetworks = { served: [SEPOLIA, MAINNET, SOLANA, BITCOIN, TRON], private: [MAINNET] };

const script: GatewayFixtureScript = {
  networks: fixtureNetworks,
  rpc: (_network, call) => (call.method === "eth_chainId" ? "0x1" : null),
  esplora: (_network, request) => (request.path === "/tx" ? HASH.slice(2) : { ok: true }),
  tron: () => ({ witnesses: [] }),
  eligibility: () => answers.eligibility,
  privateSend: () => answers.privateSend,
  privateStatus: () => answers.privateStatus,
  history: () => answers.history,
  approvals: () => answers.approvals,
  nftItems: () => answers.nftItems,
  nftItem: () => answers.nftItem,
  nftCollection: () => answers.nftCollection,
  nftFloor: () => answers.nftFloor,
  swapQuote: () => answers.swapQuote,
  swapQuoteSolana: () => answers.swapQuoteSolana,
  bridgeQuote: () => answers.bridgeQuote,
  lidoYield: () => answers.lidoYield,
  phishingList: () => answers.phishingList,
  riskScan: () => answers.riskScan,
  pushCapabilities: () => answers.pushCapabilities,
  pushSubscribe: () => answers.pushSubscribe,
  pushUnsubscribe: () => undefined,
  pushWatch: () => answers.pushWatch,
  tokenList: () => answers.tokenList,
  prices: () => answers.prices,
  priceHistory: () => answers.priceHistory,
};

type EndpointExport = {
  readonly method: string;
  readonly path: string;
  readonly request: z.ZodMiniType;
  readonly response: z.ZodMiniType;
};

const endpointExports: ReadonlyArray<readonly [string, EndpointExport]> = [
  ["approvals", contract.approvals],
  ["bridgeQuote", contract.bridgeQuote],
  ["eligibility", contract.eligibility],
  ["esploraGet", contract.esploraGet],
  ["esploraPost", contract.esploraPost],
  ["health", contract.health],
  ["history", contract.history],
  ["lidoYield", contract.lidoYield],
  ["nftCollection", contract.nftCollection],
  ["nftFloor", contract.nftFloor],
  ["nftItem", contract.nftItem],
  ["nftItems", contract.nftItems],
  ["phishingList", contract.phishingList],
  ["priceHistory", contract.priceHistory],
  ["prices", contract.prices],
  ["privateSend", contract.privateSend],
  ["privateStatus", contract.privateStatus],
  ["pushCapabilities", contract.pushCapabilities],
  ["pushSubscribe", contract.pushSubscribe],
  ["pushUnsubscribe", contract.pushUnsubscribe],
  ["pushWatch", contract.pushWatch],
  ["riskScan", contract.riskScan],
  ["rpc", contract.rpc],
  ["servedNetworks", contract.servedNetworks],
  ["swapQuote", contract.swapQuote],
  ["swapQuoteSolana", contract.swapQuoteSolana],
  ["tokenList", contract.tokenList],
  ["tron", contract.tron],
];

const inputs: Readonly<Record<string, unknown>> = {
  privateSend: { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x12"] },
  privateStatus: { hash: HASH },
  history: { address: EVM },
  approvals: { address: EVM },
  nftItems: { owner: EVM },
  nftItem: { contract: EVM, tokenId: "1" },
  nftCollection: { collection: EVM },
  nftFloor: { collection: EVM },
  swapQuote: {
    network: MAINNET,
    sellToken: EVM,
    buyToken: EVM2,
    sellAmount: "1",
    taker: EVM,
    slippageBps: "10",
  },
  swapQuoteSolana: {
    network: SOLANA,
    inputMint: SOLANA_KEY,
    outputMint: SOLANA_KEY,
    amount: "1",
    taker: SOLANA_KEY,
    slippageBps: "10",
  },
  bridgeQuote: {
    network: MAINNET,
    destinationNetwork: "eip155:10",
    inputToken: EVM,
    outputToken: EVM2,
    amount: "1",
    taker: EVM,
  },
  riskScan: { kind: "evm", from: EVM, value: "0", data: "0x" },
  pushSubscribe: {
    platform: "apns",
    token: "token",
    key: SECRET,
    networks: [SEPOLIA],
    addresses: ["a"],
  },
  pushWatch: { network: SEPOLIA, hash: "abc" },
  prices: { currency: "usd", assets: [ASSET] },
  priceHistory: { asset: ASSET, currency: "usd", range: "1d" },
  rpc: { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
  tron: {},
  esploraPost: "00aa",
};

const successes: Readonly<Record<string, unknown>> = {
  health: { status: "ok" },
  servedNetworks: {
    networks: [SEPOLIA, MAINNET, SOLANA, BITCOIN, TRON],
    private: [MAINNET],
  },
  rpc: { jsonrpc: "2.0", id: 1, result: "0x1" },
  esploraGet: { ok: true },
  esploraPost: HASH.slice(2),
  tron: { witnesses: [] },
  ...answers,
};

const networkFor = (key: string): string => {
  if (key === "privateSend" || key === "privateStatus") {
    return MAINNET;
  }
  if (key === "esploraGet" || key === "esploraPost") {
    return BITCOIN;
  }
  if (key === "tron") {
    return TRON;
  }
  return SEPOLIA;
};

const fillPath = (key: string, endpoint: EndpointExport): string => {
  const wildcard =
    key === "esploraGet" ? "fee-estimates" : key === "tron" ? "wallet/listwitnesses" : "x";
  return endpoint.path
    .replace(":caip2", networkFor(key))
    .replace(":family", "evm")
    .replace("*", wildcard);
};

const requestFor = (key: string, endpoint: EndpointExport): Request => {
  const input = inputs[key];
  let url = `https://fixture.test${fillPath(key, endpoint)}`;
  const init: RequestInit = { method: endpoint.method, headers: { ...AUTH } };
  if (endpoint.method === "GET") {
    if (typeof input === "object" && input !== null) {
      const query = new URLSearchParams(input as Record<string, string>);
      url = `${url}?${query.toString()}`;
    }
  } else if (key === "esploraPost") {
    init.body = String(input);
  } else if (input !== undefined) {
    init.body = JSON.stringify(input);
    (init.headers as Record<string, string>)["content-type"] = "application/json";
  }
  return new Request(url, init);
};

describe("gateway fixture", () => {
  it("covers every Endpoint-valued contract export", () => {
    const missing = endpointExports.map(([key]) => key).filter((key) => !(key in successes));
    expect(endpointExports).toHaveLength(28);
    expect(missing).toStrictEqual([]);
  });

  it.each(endpointExports)("%s answers a scripted success that parses", async (key, endpoint) => {
    const fixture = createGatewayFixture(script);
    const response = await fixture(requestFor(key, endpoint));
    expect(response.status).toBe(key === "pushUnsubscribe" ? 204 : 200);
    const body =
      response.status === 204
        ? undefined
        : key === "esploraPost"
          ? await response.text()
          : await response.json();
    const parsed = z.safeParse(endpoint.response, body);
    expect(parsed.success).toBe(true);
    expect(body).toStrictEqual(successes[key]);
  });

  it("dispatches batch rpc calls per call and preserves their ids", async () => {
    const fixture = createGatewayFixture(script);
    const response = await fixture(
      new Request(`https://fixture.test/v1/rpc/${SEPOLIA}`, {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 7, method: "eth_chainId", params: [] },
          { jsonrpc: "2.0", id: "x", method: "net_version", params: [] },
        ]),
      }),
    );
    await expect(response.json()).resolves.toStrictEqual([
      { jsonrpc: "2.0", id: 7, result: "0x1" },
      { jsonrpc: "2.0", id: "x", result: null },
    ]);
  });

  it.each([
    [
      "an invalid client id",
      new Request("https://fixture.test/v1/networks", { headers: { "x-client-id": "bad" } }),
      400,
      "invalid-request",
    ],
    [
      "an unknown path",
      new Request("https://fixture.test/v1/nope", { headers: { "x-client-id": CLIENT } }),
      404,
      "not-found",
    ],
    [
      "the wrong method",
      new Request("https://fixture.test/v1/rpc/eip155:1", { headers: { "x-client-id": CLIENT } }),
      404,
      "not-found",
    ],
    [
      "an unserved network",
      new Request("https://fixture.test/v1/rpc/eip155:999", {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify(inputs["rpc"]),
      }),
      404,
      "unknown-network",
    ],
    [
      "a missing script",
      new Request("https://fixture.test/v1/history/eip155:11155111", {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify(inputs["history"]),
      }),
      404,
      "unsupported",
    ],
  ])("returns the contract envelope for %s", async (_name, request, status, code) => {
    const fixture = createGatewayFixture(
      code === "unsupported" ? { networks: fixtureNetworks } : script,
    );
    const response = await fixture(request);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toStrictEqual({ error: code });
  });

  it("two fixtures share no script or served-network state", async () => {
    const first = createGatewayFixture(script);
    const second = createGatewayFixture({});
    const request = () =>
      new Request("https://fixture.test/v1/networks", { headers: { "x-client-id": CLIENT } });
    const firstResponse = await first(request());
    const secondResponse = await second(request());
    const firstBody: unknown = await firstResponse.json();
    const secondBody: unknown = await secondResponse.json();
    expect(firstBody).toStrictEqual({
      networks: [SEPOLIA, MAINNET, SOLANA, BITCOIN, TRON],
      private: [MAINNET],
    });
    expect(secondBody).toStrictEqual({ networks: [], private: [] });
  });

  it("returns internal when a scripted answer does not fit the endpoint response schema", async () => {
    const fixture = createGatewayFixture({
      networks: fixtureNetworks,
      history: () => ({ items: [], cursor: false, truncated: false }) as never,
    });
    const response = await fixture(
      new Request(`https://fixture.test/v1/history/${SEPOLIA}`, {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify(inputs["history"]),
      }),
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({ error: "internal" });
  });
});

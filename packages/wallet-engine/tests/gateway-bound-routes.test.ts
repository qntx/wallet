// oxlint-disable vitest/no-conditional-in-test -- fixture routing and real-engine setup branch by input
import { randomBytes } from "node:crypto";

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult } from "viem";
import type { Hex } from "viem";
import { describe, expect, it } from "vite-plus/test";
import { createStore } from "zustand/vanilla";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { EVM_NATIVE_ASSET } from "@qntx/wallet-chains/evm";
import { SOLANA_NATIVE_ASSET } from "@qntx/wallet-chains/solana";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { ApprovalsController } from "../src/approvals/controller.ts";
import { AssetsController } from "../src/assets/controller.ts";
import { MULTICALL3_ABI } from "../src/assets/evm.ts";
import { TokenLists } from "../src/assets/token-lists.ts";
import { createWalletEngine } from "../src/engine.ts";
import { gatewayFetch, gatewaySession } from "../src/gateway/client.ts";
import type { GatewayFixtureScript } from "../src/gateway/contract/testing/index.ts";
import { createGatewayFixture } from "../src/gateway/contract/testing/index.ts";
import { LIDO_QUEUE_ABI, LIDO_STETH_ABI } from "../src/lido/index.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { networkById } from "../src/networks/registry.ts";
import { NftController } from "../src/nfts/controller.ts";
import { NotificationsController } from "../src/notifications/controller.ts";
import type { NotificationsControllerOptions } from "../src/notifications/controller.ts";
import { PricesController } from "../src/prices/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import { gatewayRiskScan } from "../src/requests/risk-scan-gateway.ts";
import type { RiskScanSubject } from "../src/requests/risk-scan.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import type { TransactionController } from "../src/transactions/controller.ts";
import type { PreparedRequest, TrackedTransaction } from "../src/transactions/route.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub, tokensStub } from "./send-helpers.ts";

const GATEWAY = "https://gateway.test";
const HOST_EVM = "https://host.test/evm";
const HOST_TRON = "https://host.test/tron";
const HOST_ESPLORA = "https://host.test/esplora";
const A = "eip155:1";
const B = "eip155:137";
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const TRON_MAINNET = "tron:728126428";
const SIGNET = "bip122:00000008819873e925422c1ff0f99f7c";
const OPTIMISM = "eip155:10";
const TRON_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const OWNER = "0x1111111111111111111111111111111111111111";
const NFT_CONTRACT = "0x2222222222222222222222222222222222222222";
const A_ASSET = "eip155:1/slip44:60";
const B_ASSET = "eip155:137/slip44:966";
const TRON_OWNER = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb";

type RecordedRequest = { readonly url: string; readonly body: string };

type LeakNetwork = {
  readonly caip2: string;
  readonly evmChainId?: number;
  readonly solanaGenesis?: string;
  readonly tronReference?: string;
  readonly addresses?: ReadonlyArray<string>;
};

const leaks = (requests: ReadonlyArray<RecordedRequest>, outside: ReadonlyArray<LeakNetwork>) => {
  const found: string[] = [];
  for (const request of requests) {
    const raw = `${request.url}\n${request.body}`;
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // A body may contain a literal percent sign; the raw form is still scanned.
    }
    const serialized = `${raw}\n${decoded}`;
    for (const network of outside) {
      const needles = [network.caip2, network.solanaGenesis, network.tronReference].filter(
        (value): value is string => value !== undefined,
      );
      for (const needle of needles) {
        if (serialized.includes(needle)) {
          found.push(`${needle} in ${request.url} ${request.body}`);
        }
      }
      if (network.evmChainId !== undefined) {
        const decimal = String(network.evmChainId);
        const keyed = new RegExp(
          `(?:chainId|chain_id|network|destinationNetwork)["']?\\s*[:=]\\s*["']?${decimal}(?![0-9])`,
          "i",
        );
        const hex = `"0x${network.evmChainId.toString(16)}"`;
        if (keyed.test(serialized) || serialized.includes(hex)) {
          found.push(`chain ${decimal} in ${request.url} ${request.body}`);
        }
      }
      for (const address of network.addresses ?? []) {
        if (serialized.toLowerCase().includes(address.toLowerCase())) {
          found.push(`address ${address} in ${request.url} ${request.body}`);
        }
      }
    }
  }
  return found;
};

const outsideDefaults = (network: string, addresses: ReadonlyArray<string> = []): LeakNetwork[] => {
  const info = networkById(network);
  return [
    {
      caip2: network,
      ...(info?.family === "evm" ? { evmChainId: info.chainId } : {}),
      ...(info?.family === "solana" ? { solanaGenesis: info.genesisHash } : {}),
      ...(info?.family === "tron" ? { tronReference: "728126428" } : {}),
      addresses,
    },
  ];
};

const random = (length: number): Uint8Array => new Uint8Array(length).fill(9);

type WorldOptions = {
  readonly bound?: ReadonlyArray<string>;
  readonly served?: ReadonlyArray<string>;
  readonly rpc?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly script?: GatewayFixtureScript;
  readonly hostFetch?: typeof globalThis.fetch;
};

const multicallAnswer = (params: unknown): Hex => {
  const [call] = Array.isArray(params) ? (params as [{ data?: Hex }]) : [{}];
  try {
    const { args } = decodeFunctionData({ abi: MULTICALL3_ABI, data: call.data ?? "0x" });
    return encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      result: args[0].map(() => ({
        success: true,
        returnData: encodeAbiParameters([{ type: "uint256" }], [0n]),
      })),
    });
  } catch {
    return encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      result: [],
    });
  }
};

const evmRpcResult = (network: string, method: string, params?: unknown): unknown => {
  const reference = network.split(":")[1] ?? "1";
  const chainId = `0x${Number(reference).toString(16)}`;
  switch (method) {
    case "eth_chainId":
      return chainId;
    case "eth_blockNumber":
      return "0x64";
    case "eth_getBlockByNumber":
      return { timestamp: "0x65" };
    case "eth_getCode":
      return "0x";
    case "eth_getBalance":
      return "0xde0b6b3a7640000";
    case "eth_getTransactionCount":
      return "0x0";
    case "eth_gasPrice":
      return "0x1";
    case "eth_call":
      return multicallAnswer(params);
    case "eth_estimateGas":
      return "0x5208";
    case "eth_feeHistory":
      return { baseFeePerGas: ["0x1"], reward: [["0x1"]] };
    case "eth_getLogs":
      return [];
    default:
      return null;
  }
};

const jsonRpc = (result: unknown): Response => Response.json({ jsonrpc: "2.0", id: 1, result });

const defaultHostFetch = async (
  input: Request | string | URL,
  init?: RequestInit,
): Promise<Response> => {
  await Promise.resolve();
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith(HOST_EVM) || url.startsWith(HOST_TRON)) {
    const network = url.includes("137") || url === HOST_EVM ? B : TRON_MAINNET;
    try {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (url.startsWith(HOST_TRON)) {
        const path = new URL(url).pathname.replace(/^\/tron(?=\/)/, "");
        if (path === "/wallet/getaccount") {
          return Response.json({ address: TRON_OWNER, balance: 1_000_000 });
        }
        if (path === "/wallet/getaccountresource") {
          return Response.json({});
        }
        if (path === "/wallet/getReward") {
          return Response.json({});
        }
        if (path === "/wallet/triggerconstantcontract") {
          return Response.json({ result: { result: true }, constant_result: ["00".repeat(32)] });
        }
        return Response.json({});
      }
      return jsonRpc(
        evmRpcResult(network, body.method ?? "", (body as { params?: unknown }).params),
      );
    } catch {
      return new Response("bad host request", { status: 500 });
    }
  }
  return new Response("not found", { status: 404 });
};

async function world(options: WorldOptions = {}) {
  const served = options.served ?? [A, B];
  const requests: RecordedRequest[] = [];
  const fixture = createGatewayFixture({
    networks: { served, private: served },
    rpc: (network, call) => evmRpcResult(network, call.method, call.params),
    approvals: () => ({ toBlock: "100", candidates: [], truncated: false }),
    nftItems: () => ({ items: [], cursor: null }),
    nftItem: ({ input }) => ({
      item: {
        contract: input.contract,
        tokenId: input.tokenId ?? null,
        standard: "erc721",
        balance: "1",
        name: "Fixture NFT",
        image: null,
        animation: null,
        collection: null,
        spam: false,
      },
      description: null,
      attributes: [],
      externalUrl: null,
    }),
    nftCollection: ({ input }) => ({
      id: input.collection,
      name: "Fixture Collection",
      symbol: "FIX",
      description: null,
      image: null,
      totalSupply: null,
      standard: "erc721",
      spam: false,
      verified: true,
    }),
    nftFloor: () => ({ floors: [] }),
    tokenList: ({ params }) => ({
      network: params["caip2"] ?? "",
      version: 1,
      sources: [],
      tokens: [],
    }),
    prices: ({ input }) => ({
      currency: input.currency,
      prices: input.assets.map((asset) => ({
        asset,
        price: "1",
        change24h: null,
        updatedAt: 1,
      })),
      missing: [],
      unsupported: [],
    }),
    priceHistory: ({ input }) => ({
      ...input,
      status: "ok",
      points: [
        { at: 1, price: "1" },
        { at: 2, price: "2" },
      ],
    }),
    riskScan: () => ({ provider: "fixture", findings: [] }),
    lidoYield: () => ({ apr: "3.20", at: 1 }),
    pushCapabilities: () => ({ platforms: ["apns"], families: ["evm", "solana"] }),
    pushSubscribe: ({ input }) => ({
      id: "00".repeat(16),
      networks: input.networks,
      expiresAt: 2_000_000,
    }),
    pushUnsubscribe: () => undefined,
    pushWatch: () => ({}),
    ...options.script,
  });
  const hostFetch = options.hostFetch ?? defaultHostFetch;
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin === GATEWAY) {
      requests.push({ url: request.url, body: await request.clone().text() });
      return fixture(request);
    }
    return hostFetch(request, init);
  };
  const session = gatewaySession(GATEWAY, random);
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: fetchImpl,
    rpc: options.rpc ?? { [B]: [HOST_EVM] },
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    logger: { warn: () => undefined },
    gateway: session,
    ...("bound" in options ? { gatewayNetworks: new Set(options.bound) } : {}),
  });
  await networks.init();
  return { networks, session, fetch: fetchImpl, requests, served };
}

const nftController = async (w: Awaited<ReturnType<typeof world>>, gateway = true) => {
  const controller = new NftController({
    networks: w.networks,
    gateway: gateway ? w.session : undefined,
    fetch: w.fetch,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    setTimer: () => () => undefined,
    now: () => 1,
    logger: { warn: () => undefined },
    balances: () => ({}),
    activity: () => ({ entries: [], txs: [] }),
    onActivityChange: () => () => undefined,
    onConfirmed: () => () => undefined,
  });
  await controller.init();
  return controller;
};

describe("gateway-bound NFT routes", () => {
  it("outside the bound every NFT route answers no-gateway and sends nothing", async () => {
    const w = await world({ bound: [A] });
    const controller = await nftController(w);
    await expect(controller.load(OWNER, B)).resolves.toMatchObject({ failure: "no-gateway" });
    await expect(controller.detail(B, NFT_CONTRACT, "1")).resolves.toStrictEqual({
      ok: false,
      failure: "no-gateway",
    });
    await expect(controller.collection(B, NFT_CONTRACT)).resolves.toStrictEqual({
      ok: false,
      failure: "no-gateway",
    });
    await expect(controller.floor(B, NFT_CONTRACT)).resolves.toStrictEqual({
      ok: false,
      failure: "no-gateway",
    });
    expect(w.requests.filter((r) => !r.url.endsWith("/v1/networks"))).toStrictEqual([]);
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);

    await controller.load(OWNER, A);
    await controller.detail(A, NFT_CONTRACT, "1");
    await controller.collection(A, NFT_CONTRACT);
    await controller.floor(A, NFT_CONTRACT);
    const paths = w.requests.map((r) => new URL(r.url).pathname);
    for (const route of ["items", "item", "collection", "floor"]) {
      expect(paths).toContain(`/v1/nfts/${route}/${A}`);
    }
    await controller.destroy();
  });
});

describe("gateway-bound token lists and TRON discovery", () => {
  it("a token list outside the bound is empty and never fetched", async () => {
    const w = await world({ bound: [A] });
    const lists = new TokenLists({
      gateway: w.session,
      networks: w.networks,
      fetch: w.fetch,
      setTimer: () => () => undefined,
      now: () => 1,
      logger: { warn: () => undefined },
    });
    await lists.load(createMemoryEngineStore());
    await expect(lists.entries(B)).resolves.toHaveProperty("size", 0);
    expect(w.requests.some((r) => r.url.includes(`/v1/tokens/${B}`))).toBe(false);
    await expect(lists.entries(A)).resolves.toHaveProperty("size", 0);
    expect(w.requests.some((r) => r.url.includes(`/v1/tokens/${A}`))).toBe(true);
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);
  });

  it("TRON indexer discovery outside the bound does not read the indexer", async () => {
    const hostPaths: string[] = [];
    const hostFetch: typeof globalThis.fetch = async (input, _init) => {
      await Promise.resolve();
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(HOST_TRON)) {
        return new Response("not found", { status: 404 });
      }
      const path = new URL(url).pathname;
      hostPaths.push(path);
      if (path === "/wallet/getaccount") {
        return Response.json({ address: TRON_OWNER, balance: 1_000_000 });
      }
      if (path === "/wallet/triggerconstantcontract") {
        return Response.json({ result: { result: true }, constant_result: ["00".repeat(32)] });
      }
      if (path === "/v1/accounts/account") {
        return Response.json({ data: [{ trc20: [] }] });
      }
      return Response.json({});
    };
    const w = await world({
      bound: [A],
      served: [A, TRON_MAINNET],
      rpc: { [TRON_MAINNET]: [HOST_TRON] },
      hostFetch,
    });
    const assets = new AssetsController({
      networks: w.networks,
      chains: { account: async () => Promise.reject(new Error("unused")) },
      ownBitcoinTxids: () => new Set(),
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      setTimer: () => () => undefined,
      logger: { warn: () => undefined },
      gateway: w.session,
      fetch: w.fetch,
      now: () => 1,
    });
    await assets.init();
    await assets.refresh(TRON_OWNER, TRON_MAINNET);
    expect(hostPaths).toContain("/tron/wallet/getaccount");
    expect(hostPaths.every((path) => path.startsWith("/tron/wallet/"))).toBe(true);
    expect(hostPaths).not.toContain("/v1/accounts/account");
    expect(leaks(w.requests, outsideDefaults(TRON_MAINNET, [TRON_OWNER]))).toStrictEqual([]);
    await assets.destroy();
  });
});

describe("gateway-bound prices", () => {
  const controller = async (
    w: Awaited<ReturnType<typeof world>>,
    held: () => ReadonlyArray<string>,
  ) => {
    const prices = new PricesController({
      gateway: w.session,
      networks: w.networks,
      fetch: w.fetch,
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      setTimer: () => () => undefined,
      now: () => 100,
      logger: { warn: () => undefined },
      held,
      onHeldChange: () => () => undefined,
    });
    await prices.init();
    return prices;
  };

  it("a mixed held set names only in-bound assets and history outside is no-gateway", async () => {
    const w = await world({ bound: [A] });
    const prices = await controller(w, () => [A_ASSET, B_ASSET]);
    w.requests.length = 0;
    await prices.refresh();
    const batches = w.requests
      .filter((r) => new URL(r.url).pathname === "/v1/prices/evm")
      .map((r) => JSON.parse(r.body) as { assets: string[] });
    expect(batches.length).toBeGreaterThan(0);
    expect(batches.every((batch) => batch.assets.join("\n") === A_ASSET)).toBe(true);
    await expect(
      prices.history({ asset: B_ASSET, currency: "usd", range: "1d" }),
    ).resolves.toStrictEqual({ kind: "unavailable", reason: "no-gateway" });
    await expect(
      prices.history({ asset: A_ASSET, currency: "usd", range: "1d" }),
    ).resolves.toMatchObject({ kind: "points" });
    expect(w.requests.some((r) => r.url.endsWith("/v1/prices/evm/history"))).toBe(true);
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);
    await prices.destroy();
  });

  it("an all-out-of-bound held set sends no prices request and does not retrigger itself", async () => {
    const w = await world({ bound: [A] });
    const prices = await controller(w, () => [B_ASSET]);
    w.requests.length = 0;
    await prices.refresh();
    await prices.refresh();
    expect(w.requests).toStrictEqual([]);
    expect(prices.getState().errors[B_ASSET]).toBeUndefined();
    expect(prices.getState().failure).toBeNull();
    await prices.destroy();
  });
});

describe("gateway-bound EVM approvals", () => {
  it("outside the bound the gateway source is unavailable and no approvals request is sent", async () => {
    const w = await world({ bound: [A] });
    const controller = new ApprovalsController({
      networks: w.networks,
      transactions: {
        getState: () => ({ txs: {} }),
        store: createStore(() => ({ txs: {} })),
      },
      gateway: w.session,
      fetch: w.fetch,
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      setTimer: () => () => undefined,
      now: () => 1,
      logger: { warn: () => undefined },
      addressOf: async () => Promise.resolve(OWNER),
      known: () => [],
      tokenMetadata: async () => Promise.resolve({ symbol: "?", decimals: 0 }),
      sessions: async () => Promise.resolve([]),
      prepare: async () => Promise.reject(new Error("unused")),
    });
    await controller.init();
    const key = await controller.load({ kind: "imported", family: "evm", keyId: "k" }, B);
    await controller.refresh(key);
    const view = controller.getState().views[key];
    expect(view?.sources.find((source) => source.source === "gateway")).toStrictEqual({
      source: "gateway",
      status: "unavailable",
    });
    expect(w.requests.some((r) => r.url.includes(`/v1/approvals/${B}`))).toBe(false);
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);

    const keyA = await controller.load({ kind: "imported", family: "evm", keyId: "k" }, A);
    await controller.refresh(keyA);
    expect(w.requests.some((r) => r.url.includes(`/v1/approvals/${A}`))).toBe(true);
    await controller.destroy();
  });
});

const requestRig = async (
  w: Awaited<ReturnType<typeof world>>,
  scan: RiskScanSubject | "unsupported",
) => {
  const transactions = {
    getState: () => ({ txs: {} }),
    prepareSend: async (params: { network: string }, requestId: string): Promise<PreparedRequest> =>
      Promise.resolve({
        txId: `tx-${requestId}`,
        account: { kind: "imported", family: "evm", keyId: "k" },
        network: params.network,
        intent: {
          family: "evm",
          network: params.network,
          summary: "transfer",
          outflows: [
            {
              to: "0x000000000000000000000000000000000000dEaD",
              amount: { asset: A_ASSET, amount: "1" },
              verified: false,
            },
          ],
          approvals: [],
          fee: undefined,
          warnings: [],
          verifiability: "full",
        },
        checks: [],
        scan,
        staleReason: () => undefined,
        submit: async () => Promise.reject(new Error("unused")),
        release: () => undefined,
      }),
  } as unknown as TransactionController;
  const requests = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...bookDeps(),
    riskScan: gatewayRiskScan({
      gateway: { url: GATEWAY, fetch: gatewayFetch(w.fetch, w.session) },
      setTimer: (ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      withinBound: (network) => w.networks.withinGatewayBound(network),
    }),
    spark: {} as never,
    nostrSign: async () => Promise.reject(new Error("unused")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => Promise.reject(new Error("unused")),
    fetch: w.fetch,
    random,
    now: () => 1,
    setTimer: () => () => undefined,
    logger: { warn: () => undefined },
  });
  await requests.init();
  return requests;
};

describe("gateway-bound transaction risk scan", () => {
  const subject: RiskScanSubject = {
    kind: "evm",
    from: OWNER,
    to: "0x000000000000000000000000000000000000dEaD",
    value: "1",
    data: "0x",
  };

  it("outside the bound the prepared request has no riskScan field, even for an unsupported subject", async () => {
    const w = await world({ bound: [A] });
    const scanned = await requestRig(w, subject);
    const input = (network: string) => ({
      method: "send" as const,
      account: { kind: "imported" as const, family: "evm" as const, keyId: "k" },
      network,
      to: "0x000000000000000000000000000000000000dEaD",
      amount: 1n,
      fee: "normal" as const,
    });
    const outside = await scanned.prepare(input(B));
    expect("riskScan" in outside).toBe(false);
    expect(w.requests.some((r) => r.url.includes(`/v1/risk/transaction/${B}`))).toBe(false);
    const inside = await scanned.prepare(input(A));
    expect(inside.riskScan).toStrictEqual({ status: "checked", provider: "fixture", findings: [] });
    expect(w.requests.some((r) => r.url.includes(`/v1/risk/transaction/${A}`))).toBe(true);
    await scanned.destroy();

    const unsupported = await requestRig(w, "unsupported");
    const unsupportedOutside = await unsupported.prepare(input(B));
    expect("riskScan" in unsupportedOutside).toBe(false);
    await unsupported.destroy();
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);
  });
});

const fakeWallet = (address: string, status: "locked" | "unlocked" = "locked"): Wallet =>
  ({
    getSnapshot: () => ({ vault: { status }, blindSigning: false, wallets: [] }),
    subscribe: () => () => undefined,
    keys: {
      list: async () =>
        Promise.resolve([
          { keyId: "evm-key", address, family: "evm" },
          {
            keyId: "sol-key",
            address: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM",
            family: "solana",
          },
        ]),
      import: async () => Promise.reject(new Error("unused")),
      remove: async () => Promise.reject(new Error("unused")),
      export: async () => Promise.reject(new Error("unused")),
    },
  }) as unknown as Wallet;

const engineForQuotes = async (options: {
  readonly bound?: ReadonlyArray<string>;
  readonly served?: ReadonlyArray<string>;
  readonly rpc?: Readonly<Record<string, ReadonlyArray<string>>>;
}) => {
  const w = await world({
    ...(options.bound === undefined ? {} : { bound: options.bound }),
    served: options.served ?? [A, B, SOLANA_MAINNET],
    rpc: options.rpc ?? {
      [B]: [HOST_EVM],
      [A]: [`${HOST_EVM}/1`],
      [SOLANA_MAINNET]: ["https://host.test/solana"],
    },
  });
  const engine = createWalletEngine({
    wallet: fakeWallet(OWNER, "unlocked"),
    verifyEvent: () => true,
    fetch: w.fetch,
    random,
    now: () => 1,
    logger: { warn: () => undefined },
    setTimer: () => () => undefined,
    showCallsStatus: () => undefined,
    publicStore: createMemoryPublicStore(),
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    gateway: {
      url: GATEWAY,
      ...(options.bound === undefined ? {} : { networks: options.bound }),
      riskScan: true,
    },
    rpc: options.rpc ?? {
      [B]: [HOST_EVM],
      [A]: [`${HOST_EVM}/1`],
      [SOLANA_MAINNET]: ["https://host.test/solana"],
    },
  });
  if (engine.status.getState().status !== "started") {
    await new Promise<void>((resolve, reject) => {
      const off = engine.status.subscribe(({ status }) => {
        if (status !== "starting") {
          off();
          if (status === "started") {
            resolve();
          } else {
            reject(new Error("engine failed to start"));
          }
        }
      });
    });
  }
  return { engine, w };
};

const evmQuoteAccount = { kind: "imported" as const, family: "evm" as const, keyId: "evm-key" };

const lidoHostFetch: typeof globalThis.fetch = async (_input, init) => {
  await Promise.resolve();
  const body = JSON.parse(String(init?.body ?? "{}")) as {
    method?: string;
    params?: [{ data?: `0x${string}` }];
  };
  if (body.method === "eth_call") {
    const data = body.params?.[0]?.data ?? "0x";
    try {
      const decoded = decodeFunctionData({ abi: LIDO_STETH_ABI, data });
      return jsonRpc(
        encodeFunctionResult({
          abi: LIDO_STETH_ABI,
          functionName: decoded.functionName,
          result: 0n,
        }),
      );
    } catch {
      try {
        const decoded = decodeFunctionData({ abi: LIDO_QUEUE_ABI, data });
        const result = decoded.functionName === "getWithdrawalRequests" ? [] : 0n;
        return jsonRpc(
          encodeFunctionResult({ abi: LIDO_QUEUE_ABI, functionName: decoded.functionName, result }),
        );
      } catch {
        return jsonRpc(`0x${"00".repeat(32)}`);
      }
    }
  }
  return jsonRpc(evmRpcResult(A, body.method ?? ""));
};

const lidoRpc = { [A]: [`${HOST_EVM}/1`], [B]: [HOST_EVM] };

const makeLidoEngine = (w: Awaited<ReturnType<typeof world>>, bound?: string[]) =>
  createWalletEngine({
    wallet: fakeWallet(OWNER),
    verifyEvent: () => true,
    fetch: w.fetch,
    random,
    now: () => 1,
    logger: { warn: () => undefined },
    showCallsStatus: () => undefined,
    publicStore: createMemoryPublicStore(),
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    gateway: { url: GATEWAY, ...(bound === undefined ? {} : { networks: bound }) },
    rpc: lidoRpc,
  });

describe("gateway-bound quote and yield wiring", () => {
  it("0x and bridge quotes outside the bound are the no-gateway unsupported error", async () => {
    const { engine, w } = await engineForQuotes({
      bound: [A, OPTIMISM],
      served: [A, B, OPTIMISM, SOLANA_MAINNET],
    });
    const base = {
      account: evmQuoteAccount,
      sell: EVM_NATIVE_ASSET,
      buy: "0x3333333333333333333333333333333333333333",
      amount: 1n,
      slippageBps: 50,
    };
    await expect(engine.swaps.quote({ ...base, network: B })).rejects.toMatchObject({
      code: "unsupported",
      message: "no gateway is configured",
    });
    await expect(
      engine.bridges.quote({
        account: evmQuoteAccount,
        network: B,
        destinationNetwork: A,
        inputToken: EVM_NATIVE_ASSET,
        outputToken: EVM_NATIVE_ASSET,
        amount: 1n,
        maxFeeBps: 100,
      }),
    ).rejects.toMatchObject({ code: "unsupported", message: "no gateway is configured" });
    await expect(
      engine.bridges.quote({
        account: evmQuoteAccount,
        network: A,
        destinationNetwork: B,
        inputToken: EVM_NATIVE_ASSET,
        outputToken: EVM_NATIVE_ASSET,
        amount: 1n,
        maxFeeBps: 100,
      }),
    ).rejects.toMatchObject({ code: "unsupported", message: "no gateway is configured" });
    expect(w.requests.some((r) => r.url.includes("/v1/quotes/"))).toBe(false);

    await expect(
      engine.bridges.quote({
        account: evmQuoteAccount,
        network: A,
        destinationNetwork: OPTIMISM,
        inputToken: EVM_NATIVE_ASSET,
        outputToken: EVM_NATIVE_ASSET,
        amount: 1n,
        maxFeeBps: 100,
      }),
    ).rejects.toThrow("bridge quote failed: 400");
    expect(w.requests.some((r) => r.url.includes("/v1/quotes/bridge"))).toBe(true);
    await expect(engine.swaps.quote({ ...base, network: A })).rejects.toThrow(
      "the quote service returned 404",
    );
    expect(w.requests.some((r) => r.url.includes("/v1/quotes/swap"))).toBe(true);
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);
    await engine.destroy();
  });

  it("Jupiter outside the bound is unsupported before any gateway quote request", async () => {
    const { engine, w } = await engineForQuotes({ bound: [A] });
    await expect(
      engine.swaps.quote({
        account: { kind: "imported", family: "solana", keyId: "sol-key" },
        network: SOLANA_MAINNET,
        sell: SOLANA_NATIVE_ASSET,
        buy: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: 1n,
        slippageBps: 50,
      }),
    ).rejects.toMatchObject({ code: "unsupported", message: "no gateway is configured" });
    expect(w.requests.some((r) => r.url.includes("/v1/quotes/swap/solana"))).toBe(false);
    expect(leaks(w.requests, outsideDefaults(SOLANA_MAINNET))).toStrictEqual([]);
    await engine.destroy();
  });

  it("Lido outside the bound has no APR request; inside it asks the yield route", async () => {
    const rpc = lidoRpc;
    const outside = await world({ bound: [B], served: [A, B], rpc, hostFetch: lidoHostFetch });
    const outsideEngine = makeLidoEngine(outside, [B]);
    const position = await outsideEngine.lido.position(evmQuoteAccount);
    expect(position.apr).toBeUndefined();
    expect(outside.requests.some((r) => r.url.includes("/v1/yields/lido"))).toBe(false);
    expect(leaks(outside.requests, outsideDefaults(A))).toStrictEqual([]);
    await outsideEngine.destroy();

    const inside = await world({
      bound: [A],
      served: [A, B],
      rpc,
      hostFetch: lidoHostFetch,
    });
    const insideEngine = makeLidoEngine(inside, [A]);
    const quoted = await insideEngine.lido.position(evmQuoteAccount);
    expect(quoted.apr).toStrictEqual({ percent: "3.20", at: 1 });
    expect(inside.requests.some((r) => r.url.includes("/v1/yields/lido"))).toBe(true);
    await insideEngine.destroy();
  });
});

const notificationHarness = (options: {
  readonly w: Awaited<ReturnType<typeof world>>;
  readonly enabled: Record<string, string[]>;
  readonly txs?: Record<string, TrackedTransaction>;
  readonly seedSubscription?: boolean;
}) => {
  const accountsStore = createStore(() => ({
    status: "ready" as const,
    wallets: [{ walletId: "w1", updatedAt: 0, custody: "vault" as const, state: "ready" as const }],
    groups: {},
    selected: null,
    totals: {},
  }));
  const networksStore = createStore(() => ({
    customRpc: {},
    disabled: [],
    gateway: { status: "active" as const, networks: [A] },
  }));
  const txStore = createStore(() => ({ txs: options.txs ?? {} }));
  const signersStore = createStore(() => ({ active: null, confirmations: 0 }));
  const timers: Array<() => void> = [];
  const networks: NotificationsControllerOptions["networks"] = {
    enabled: (family) => options.enabled[family] ?? [],
    store: networksStore,
    withinGatewayBound: (network) => options.w.networks.withinGatewayBound(network),
  };
  const controller = new NotificationsController({
    gateway: { url: GATEWAY, fetch: gatewayFetch(options.w.fetch, options.w.session) },
    openStore: async () => {
      const store = createMemoryEngineStore();
      if (options.seedSubscription === true) {
        await store.collection("notifications").put(
          "sub:w1:evm",
          new TextEncoder().encode(
            JSON.stringify({
              secret: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
              key: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
              id: "00".repeat(16),
              networks: [A, B],
              requested: [A, B],
              addresses: [OWNER],
              token: "device-token",
              refreshedAt: 1,
              expiresAt: 2_000_000,
            }),
          ),
        );
      }
      return store;
    },
    random,
    now: () => 1,
    setTimer: (_ms, fn) => {
      timers.push(fn);
      return () => undefined;
    },
    logger: { warn: () => undefined },
    keys: undefined,
    accounts: { getState: accountsStore.getState, store: accountsStore },
    networks,
    transactions: { store: txStore },
    signers: { store: signersStore },
    addresses: async () => Promise.resolve([OWNER]),
    reconcile: async () => Promise.resolve(),
  });
  const flush = async () => {
    for (let round = 0; round < 8; round += 1) {
      for (const fn of timers.splice(0)) {
        fn();
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- reconciliation rounds are deliberately sequential
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  return { controller, flush, txStore };
};

describe("gateway-bound endpoint-driven history and approvals", () => {
  it("RPC, Esplora and TRON reads outside the bound use only their host endpoints", async () => {
    const hostFetch: typeof globalThis.fetch = async (input, init) => {
      await Promise.resolve();
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(HOST_ESPLORA)) {
        return new Response("800000", { status: 200 });
      }
      return defaultHostFetch(input, init);
    };
    const w = await world({
      bound: [A],
      served: [A, B, SIGNET, TRON_MAINNET],
      rpc: {
        [B]: [HOST_EVM],
        [SIGNET]: [HOST_ESPLORA],
        [TRON_MAINNET]: [HOST_TRON],
      },
      hostFetch,
    });
    await expect(w.networks.client(B).getBalance({ address: OWNER })).resolves.toBe(
      1_000_000_000_000_000_000n,
    );
    await expect(w.networks.esplora(SIGNET).get("/blocks/tip/height")).resolves.toBe(800000);
    await expect(
      w.networks.tronApi(TRON_MAINNET).post("/wallet/getaccount", {
        address: TRON_OWNER,
        visible: true,
      }),
    ).resolves.toMatchObject({ address: TRON_OWNER });
    expect(w.requests.some((r) => r.url.includes(`/v1/rpc/${B}`))).toBe(false);
    expect(w.requests.some((r) => r.url.includes(`/v1/esplora/${SIGNET}`))).toBe(false);
    expect(w.requests.some((r) => r.url.includes(`/v1/tron/${TRON_MAINNET}`))).toBe(false);
    expect(
      leaks(w.requests, [
        ...outsideDefaults(B),
        ...outsideDefaults(SIGNET),
        ...outsideDefaults(TRON_MAINNET, [TRON_OWNER]),
      ]),
    ).toStrictEqual([]);
  });

  it("TRON approvals outside the bound read the host chain and never the gateway indexer", async () => {
    const hostPaths: string[] = [];
    const hostFetch: typeof globalThis.fetch = async (input) => {
      await Promise.resolve();
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url).pathname.replace(/^\/tron(?=\/)/, "");
      hostPaths.push(path);
      if (path === "/wallet/getnowblock") {
        return Response.json({
          blockID: "00".repeat(32),
          block_header: { raw_data: { number: 1, timestamp: 1 } },
        });
      }
      if (path === "/wallet/getaccount") {
        return Response.json({ address: TRON_OWNER, balance: 1_000_000 });
      }
      return Response.json({});
    };
    const w = await world({
      bound: [A],
      served: [A, TRON_MAINNET],
      rpc: { [TRON_MAINNET]: [HOST_TRON] },
      hostFetch,
    });
    const controller = new ApprovalsController({
      networks: w.networks,
      transactions: {
        getState: () => ({ txs: {} }),
        store: createStore(() => ({ txs: {} })),
      },
      gateway: w.session,
      fetch: w.fetch,
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      setTimer: () => () => undefined,
      now: () => 1,
      logger: { warn: () => undefined },
      addressOf: async () => Promise.resolve(TRON_OWNER),
      known: () => [],
      tokenMetadata: async () => Promise.resolve({ symbol: "?", decimals: 0 }),
      sessions: async () => Promise.resolve([]),
      prepare: async () => Promise.reject(new Error("unused")),
    });
    await controller.init();
    const key = await controller.load(
      { kind: "imported", family: "tron", keyId: "t" },
      TRON_MAINNET,
    );
    await controller.refresh(key);
    const view = controller.getState().views[key];
    expect(view?.status).toBe("ready");
    expect(view?.sources.find((source) => source.source === "gateway")).toStrictEqual({
      source: "gateway",
      status: "unavailable",
    });
    expect(hostPaths).toContain("/wallet/getnowblock");
    expect(hostPaths).toContain("/wallet/getaccount");
    expect(w.requests.some((r) => r.url.includes(`/v1/tron/${TRON_MAINNET}`))).toBe(false);
    expect(leaks(w.requests, outsideDefaults(TRON_MAINNET, [TRON_OWNER]))).toStrictEqual([]);
    await controller.destroy();
  });
});

describe("gateway-bound push subscriptions and watches", () => {
  it("subscription PUTs exclude outside networks and an all-outside family is not PUT", async () => {
    const w = await world({ bound: [A] });
    const h = notificationHarness({ w, enabled: { evm: [A, B], solana: [SOLANA_MAINNET] } });
    await h.controller.init();
    await h.controller.setToken("apns", "device-token");
    await h.controller.enable("w1");
    await h.flush();
    const puts = w.requests
      .filter((r) => r.url.includes("/subscription") && !r.url.endsWith("/v1/networks"))
      .map((r) => ({
        path: new URL(r.url).pathname,
        networks: (JSON.parse(r.body) as { networks: string[] }).networks,
      }));
    expect(puts).toStrictEqual([{ path: "/v1/push/evm/subscription", networks: [A] }]);
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);
    await h.controller.destroy();
  });

  it("a persisted broader subscription still does not watch a transaction outside the bound", async () => {
    const tx = (id: string, network: string): TrackedTransaction => ({
      id,
      family: "evm",
      network,
      account: "w1",
      hash: `0x${id.padStart(64, "0")}`,
      state: "submitted",
      intent: undefined,
      nonce: 0,
      submittedAt: 0,
      error: undefined,
    });
    const w = await world({ bound: [A] });
    const h = notificationHarness({
      w,
      enabled: { evm: [A] },
      seedSubscription: true,
      txs: { a: tx("a", A), b: tx("b", B) },
    });
    w.requests.length = 0;
    await h.controller.init();
    await h.flush();
    const watches = w.requests.filter((r) => r.url.includes("/v1/push/evm/transactions"));
    expect(watches).toHaveLength(1);
    expect(watches[0]?.body).toContain(A);
    expect(watches.some((r) => r.body.includes(B))).toBe(false);
    expect(leaks(w.requests, outsideDefaults(B))).toStrictEqual([]);
    await h.controller.destroy();
  });
});

describe("no configured bound preserves gateway behavior", () => {
  it("newly gated routes still ask the gateway for the second served network", async () => {
    const w = await world({});
    const nfts = await nftController(w);
    await nfts.load(OWNER, B);
    expect(w.requests.some((r) => r.url.includes(`/v1/nfts/items/${B}`))).toBe(true);
    await nfts.destroy();

    const lists = new TokenLists({
      gateway: w.session,
      networks: w.networks,
      fetch: w.fetch,
      setTimer: () => () => undefined,
      now: () => 1,
      logger: { warn: () => undefined },
    });
    await lists.load(createMemoryEngineStore());
    await lists.entries(B);
    expect(w.requests.some((r) => r.url.includes(`/v1/tokens/${B}`))).toBe(true);

    const prices = new PricesController({
      gateway: w.session,
      networks: w.networks,
      fetch: w.fetch,
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      setTimer: () => () => undefined,
      now: () => 100,
      logger: { warn: () => undefined },
      held: () => [B_ASSET],
      onHeldChange: () => () => undefined,
    });
    await prices.init();
    await prices.refresh();
    expect(w.requests.some((r) => r.body.includes(B_ASSET))).toBe(true);
    await prices.history({ asset: B_ASSET, currency: "usd", range: "1d" });
    expect(
      w.requests.some((r) => r.url.endsWith("/v1/prices/evm/history") && r.body.includes(B_ASSET)),
    ).toBe(true);
    await prices.destroy();

    const requests = await requestRig(w, {
      kind: "evm",
      from: OWNER,
      to: "0x000000000000000000000000000000000000dEaD",
      value: "1",
      data: "0x",
    });
    await requests.prepare({
      method: "send",
      account: { kind: "imported", family: "evm", keyId: "k" },
      network: B,
      to: "0x000000000000000000000000000000000000dEaD",
      amount: 1n,
      fee: "normal",
    });
    expect(w.requests.some((r) => r.url.includes(`/v1/risk/transaction/${B}`))).toBe(true);
    await requests.destroy();

    const approvals = new ApprovalsController({
      networks: w.networks,
      transactions: {
        getState: () => ({ txs: {} }),
        store: createStore(() => ({ txs: {} })),
      },
      gateway: w.session,
      fetch: w.fetch,
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      setTimer: () => () => undefined,
      now: () => 1,
      logger: { warn: () => undefined },
      addressOf: async () => Promise.resolve(OWNER),
      known: () => [],
      tokenMetadata: async () => Promise.resolve({ symbol: "?", decimals: 0 }),
      sessions: async () => Promise.resolve([]),
      prepare: async () => Promise.reject(new Error("unused")),
    });
    await approvals.init();
    const approvalsKey = await approvals.load({ kind: "imported", family: "evm", keyId: "k" }, B);
    await approvals.refresh(approvalsKey);
    expect(w.requests.some((r) => r.url.includes(`/v1/approvals/${B}`))).toBe(true);
    await approvals.destroy();

    const pushHarness = notificationHarness({ w, enabled: { evm: [B] } });
    await pushHarness.controller.init();
    await pushHarness.controller.setToken("apns", "device-token");
    await pushHarness.controller.enable("w1");
    await pushHarness.flush();
    expect(
      w.requests.some(
        (r) =>
          new URL(r.url).pathname === "/v1/push/evm/subscription" &&
          (JSON.parse(r.body) as { networks: string[] }).networks.includes(B),
      ),
    ).toBe(true);
    await pushHarness.controller.destroy();

    const tx = (id: string, network: string): TrackedTransaction => ({
      id,
      family: "evm",
      network,
      account: "w1",
      hash: `0x${id.padStart(64, "0")}`,
      state: "submitted",
      intent: undefined,
      nonce: 0,
      submittedAt: 0,
      error: undefined,
    });
    const watchHarness = notificationHarness({
      w,
      enabled: { evm: [B] },
      seedSubscription: true,
      txs: { b: tx("b", B) },
    });
    await watchHarness.controller.init();
    await watchHarness.flush();
    expect(
      w.requests.some((r) => r.url.includes("/v1/push/evm/transactions") && r.body.includes(B)),
    ).toBe(true);
    await watchHarness.controller.destroy();

    const tronWorld = await world({
      served: [TRON_MAINNET],
      rpc: { [TRON_MAINNET]: [HOST_TRON] },
      script: {
        tron: (_network, path) => {
          if (path === "/wallet/getaccount") {
            return { address: TRON_OWNER, balance: 1_000_000 };
          }
          if (path === "/wallet/triggerconstantcontract") {
            return { result: { result: true }, constant_result: ["00".repeat(32)] };
          }
          if (path === "/v1/accounts/account") {
            return {
              success: true,
              data: [{ trc20: [{ [TRON_USDT]: "1" }] }],
              meta: {},
            };
          }
          return {};
        },
      },
    });
    const tronAssets = new AssetsController({
      networks: tronWorld.networks,
      chains: { account: async () => Promise.reject(new Error("unused")) },
      ownBitcoinTxids: () => new Set(),
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      setTimer: () => () => undefined,
      logger: { warn: () => undefined },
      gateway: tronWorld.session,
      fetch: tronWorld.fetch,
      now: () => 1,
    });
    await tronAssets.init();
    await tronAssets.refresh(TRON_OWNER, TRON_MAINNET);
    expect(
      tronWorld.requests.some((r) =>
        r.url.includes(`/v1/tron/${TRON_MAINNET}/v1/accounts/account`),
      ),
    ).toBe(true);
    await tronAssets.destroy();

    const lidoWorld = await world({
      served: [A, B],
      rpc: lidoRpc,
      hostFetch: lidoHostFetch,
    });
    const unboundedLido = makeLidoEngine(lidoWorld);
    const lidoPosition = await unboundedLido.lido.position(evmQuoteAccount);
    expect(lidoPosition.apr).toStrictEqual({ percent: "3.20", at: 1 });
    expect(lidoWorld.requests.some((r) => r.url.includes("/v1/yields/lido"))).toBe(true);
    await unboundedLido.destroy();

    const quotes = await engineForQuotes({});
    const quoteBase = {
      account: evmQuoteAccount,
      sell: EVM_NATIVE_ASSET,
      buy: "0x3333333333333333333333333333333333333333",
      amount: 1n,
      slippageBps: 50,
    };
    await expect(quotes.engine.swaps.quote({ ...quoteBase, network: B })).rejects.toThrow(
      "the quote service returned 404",
    );
    await expect(
      quotes.engine.bridges.quote({
        account: evmQuoteAccount,
        network: B,
        destinationNetwork: A,
        inputToken: EVM_NATIVE_ASSET,
        outputToken: EVM_NATIVE_ASSET,
        amount: 1n,
        maxFeeBps: 100,
      }),
    ).rejects.toThrow("bridge quote failed: 400");
    await expect(
      quotes.engine.swaps.quote({
        account: { kind: "imported", family: "solana", keyId: "sol-key" },
        network: SOLANA_MAINNET,
        sell: SOLANA_NATIVE_ASSET,
        buy: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: 1n,
        slippageBps: 50,
      }),
    ).rejects.toThrow("the quote service returned 404");
    const quoteUrls = quotes.w.requests
      .filter((r) => r.url.includes("/v1/quotes/"))
      .map((r) => new URL(r.url));
    expect(
      quoteUrls.some(
        (url) => url.pathname === "/v1/quotes/swap" && url.searchParams.get("network") === B,
      ),
    ).toBe(true);
    expect(
      quoteUrls.some(
        (url) =>
          url.pathname === "/v1/quotes/bridge" &&
          url.searchParams.get("network") === B &&
          url.searchParams.get("destinationNetwork") === A,
      ),
    ).toBe(true);
    expect(
      quoteUrls.some(
        (url) =>
          url.pathname === "/v1/quotes/swap/solana" &&
          url.searchParams.get("network") === SOLANA_MAINNET,
      ),
    ).toBe(true);
    await quotes.engine.destroy();
  });
});

const until = async (read: () => boolean, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) {
      throw new Error("until() timed out");
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("the whole engine inside the gateway bound", () => {
  it("never names an outside network or an outside-only address in any gateway request", async () => {
    const hostSolana = "https://host.test/solana";
    const rpc = {
      [B]: [HOST_EVM],
      [SOLANA_MAINNET]: [hostSolana],
      [TRON_MAINNET]: [HOST_TRON],
    };
    const hostFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(hostSolana)) {
        return defaultHostFetch(input, init);
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      const result = (() => {
        switch (body.method) {
          case "getBalance":
            return { context: { slot: 1 }, value: 1_000_000_000 };
          case "getTokenAccountsByOwner":
            return { context: { slot: 1 }, value: [] };
          case "getSignaturesForAddress":
            return [];
          case "getBlockHeight":
            return 1;
          case "getLatestBlockhash":
            return {
              context: { slot: 1 },
              value: {
                blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM",
                lastValidBlockHeight: 150,
              },
            };
          case "getRecentPrioritizationFees":
            return [];
          default:
            return null;
        }
      })();
      return Response.json({ jsonrpc: "2.0", id: 1, result });
    };
    const w = await world({
      bound: [A],
      served: [A, B, SOLANA_MAINNET, TRON_MAINNET],
      rpc,
      hostFetch,
      script: {
        rpc: (network, call) => evmRpcResult(network, call.method, call.params),
      },
    });
    const wallet = await createNodeWallet({
      verifyEvent,
      passkey: {
        rpId: "qntx.test",
        rpName: "qntx",
        walletSalt: "qntx/wallet",
        backupSalt: "qntx/backup",
        vaultSalt: "qntx/vault",
      },
      autoLock: { platform: "web", idleMinutes: 15 },
      authenticator: createSoftwarePasskey(randomBytes(32)),
      kernelUrl: new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url),
    });
    const exported = new Map<string, Uint8Array>();
    const engine = createWalletEngine({
      publicStore: createMemoryPublicStore(),
      verifyEvent,
      wallet,
      fetch: w.fetch,
      random: (n) => randomBytes(n),
      now: () => Date.now(),
      logger: { warn: () => undefined },
      showCallsStatus: () => undefined,
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      gateway: { url: GATEWAY, networks: [A], riskScan: true },
      rpc,
      pushKeys: {
        put: async (id, key) => {
          await Promise.resolve();
          exported.set(id, key);
        },
        delete: async (id) => {
          await Promise.resolve();
          exported.delete(id);
        },
        ids: async () => Promise.resolve([...exported.keys()]),
      },
      setTimer: (ms, fn) => {
        const id = setTimeout(fn, Math.min(ms, 60));
        return () => clearTimeout(id);
      },
    });
    try {
      const { walletId } = await wallet.wallets.importMnemonic({
        mnemonic:
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        factor: { kind: "password", password: "correct horse battery staple" },
      });
      await until(() => engine.accounts.getState().selected !== null);
      await until(() => engine.networks.getState().gateway.status === "active");
      expect(engine.networks.enabled("evm").toSorted()).toStrictEqual([A, B].toSorted());
      expect(engine.networks.enabled("solana")).toStrictEqual([SOLANA_MAINNET]);
      expect(engine.networks.enabled("tron")).toStrictEqual([TRON_MAINNET]);

      const evm = await chains(wallet).account({
        walletId,
        groupIndex: 0,
        template: "evm.bip44",
        network: A,
      });
      const solana = await chains(wallet).account({
        walletId,
        groupIndex: 0,
        template: "solana.bip44-change",
        network: SOLANA_MAINNET,
      });
      const tron = await chains(wallet).account({
        walletId,
        groupIndex: 0,
        template: "tron.bip44",
        network: TRON_MAINNET,
      });
      if (!("address" in evm) || !("address" in solana) || !("address" in tron)) {
        throw new TypeError("derived accounts have no addresses");
      }
      const solanaAddress = solana.address;
      const tronAddress = tron.address;

      engine.assets.setVisible(true);
      for (const network of engine.networks.enabled("evm")) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each network's read is being driven deliberately
        await engine.assets.refresh(evm.address, network);
      }
      for (const network of engine.networks.enabled("solana")) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each network's read is being driven deliberately
        await engine.assets.refresh(solanaAddress, network);
      }
      for (const network of engine.networks.enabled("tron")) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each network's read is being driven deliberately
        await engine.assets.refresh(tronAddress, network);
      }
      await engine.prices.refresh();
      await engine.history.load({ walletId, groupIndex: 0 }).catch(() => undefined);

      await expect(engine.nfts.load(evm.address, B)).resolves.toMatchObject({
        failure: "no-gateway",
      });
      await engine.nfts.load(evm.address, A);

      const accountRef = {
        kind: "hd" as const,
        walletId,
        groupIndex: 0,
        template: "evm.bip44" as const,
      };
      const approvalsKey = await engine.approvals.load(accountRef, B);
      await engine.approvals.refresh(approvalsKey);

      await engine.notifications.setToken("apns", "device-token");
      await engine.notifications.enable(walletId);

      const prepared = await engine.requests.prepare({
        method: "send",
        account: accountRef,
        network: B,
        to: "0x000000000000000000000000000000000000dEaD",
        amount: 1n,
        fee: "normal",
      });
      expect("riskScan" in prepared).toBe(false);

      const quoteBase = {
        account: accountRef,
        sell: EVM_NATIVE_ASSET,
        buy: "0x3333333333333333333333333333333333333333",
        amount: 1n,
        slippageBps: 50,
      };
      await expect(engine.swaps.quote({ ...quoteBase, network: B })).rejects.toMatchObject({
        code: "unsupported",
      });
      await expect(
        engine.bridges.quote({
          account: accountRef,
          network: B,
          destinationNetwork: A,
          inputToken: EVM_NATIVE_ASSET,
          outputToken: EVM_NATIVE_ASSET,
          amount: 1n,
          maxFeeBps: 100,
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
      await expect(
        engine.swaps.quote({
          account: {
            kind: "hd",
            walletId,
            groupIndex: 0,
            template: "solana.bip44-change",
          },
          network: SOLANA_MAINNET,
          sell: SOLANA_NATIVE_ASSET,
          buy: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          amount: 1n,
          slippageBps: 50,
        }),
      ).rejects.toMatchObject({ code: "unsupported" });

      await until(() => w.requests.some((request) => request.url.includes(`/v1/nfts/items/${A}`)));
      expect(
        w.requests.some(
          (request) =>
            request.url.includes(`/v1/rpc/${A}`) ||
            request.url.includes(`/v1/nfts/items/${A}`) ||
            request.body.includes(A_ASSET),
        ),
      ).toBe(true);
      expect(
        leaks(w.requests, [
          ...outsideDefaults(B),
          ...outsideDefaults(SOLANA_MAINNET, [solanaAddress]),
          ...outsideDefaults(TRON_MAINNET, [tronAddress]),
        ]),
      ).toStrictEqual([]);
    } finally {
      await engine.destroy();
      await wallet.destroy();
    }
  }, 60_000);
});

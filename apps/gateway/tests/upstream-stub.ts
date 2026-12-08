/**
 * The shared upstream stub for the smoke checks: answers every provider call correctly for the
 * network its configured production or staging URL serves, so `runSmoke` passes identically against
 * the in-process gateway (tests/smoke-plan.test.ts) and the real workerd isolate
 * (tests/workerd/entry.ts). Kept free of test-framework imports — entry.ts is bundled into the
 * worker.
 */
import { networkById } from "@qntx/wallet-engine/gateway/contract";

import { PRODUCTION_NETWORKS, STAGING_NETWORKS } from "../src/config/networks.ts";
import { COINGECKO_API } from "../src/providers/prices-coingecko.ts";
import { DEFILLAMA_API } from "../src/providers/prices-defillama.ts";
import { LIDO_API } from "../src/providers/yields-lido.ts";

export type UpstreamStubCall = {
  readonly url: string;
  readonly body: string;
};

const rpcOk = (result: unknown): Response => Response.json({ jsonrpc: "2.0", id: 1, result });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Upstream URL → network id, looked up in the provider tables themselves. */
const NETWORK_BY_PREFIX: ReadonlyArray<readonly [string, string]> = [
  ...PRODUCTION_NETWORKS,
  ...STAGING_NETWORKS,
].flatMap((network) => network.providers.map((provider) => [provider.url, network.id] as const));

/** CoinGecko's `/simple` and `/market_chart` wire shapes for every requested id. */
const coingeckoPrices = (call: UpstreamStubCall): Response => {
  const url = new URL(call.url);
  if (url.pathname.endsWith("/market_chart")) {
    const now = Date.now();
    return Response.json({
      prices: Array.from({ length: 96 }, (_v, index) => [
        now - (95 - index) * 15 * 60 * 1000,
        3000 + index / 100,
      ]),
    });
  }
  const currency = url.searchParams.get("vs_currencies") ?? "usd";
  const ids = (url.searchParams.get("ids") ?? url.searchParams.get("contract_addresses") ?? "")
    .split(",")
    .filter((id) => id !== "");
  const now = Math.floor(Date.now() / 1000);
  return Response.json(
    Object.fromEntries(
      ids.map((id) => [
        id,
        { [currency]: 3000, [`${currency}_24h_change`]: 1.5, last_updated_at: now },
      ]),
    ),
  );
};

const defillamaKeys = (call: UpstreamStubCall): string[] =>
  call.url.split("/").pop()?.split("?")[0]?.split(",") ?? [];

/** DefiLlama's `/prices/current` wire shape: every requested key gets a fresh quote. */
const defillamaPrices = (call: UpstreamStubCall): Response =>
  Response.json({
    coins: Object.fromEntries(
      defillamaKeys(call).map((key) => [
        key,
        { price: 3000, timestamp: Math.floor(Date.now() / 1000), confidence: 1 },
      ]),
    ),
  });

/** DefiLlama's `/chart` wire shape: 96 fresh quarter-hour points per requested key. */
const defillamaChart = (call: UpstreamStubCall): Response => {
  const now = Math.floor(Date.now() / 1000);
  return Response.json({
    coins: Object.fromEntries(
      defillamaKeys(call).map((key) => [
        key,
        {
          confidence: 1,
          prices: Array.from({ length: 96 }, (_v, index) => ({
            timestamp: now - (95 - index) * 15 * 60,
            price: 3000 + index / 100,
          })),
        },
      ]),
    ),
  });
};

/** Lido's SMA wire shape: seven daily rows ending inside the freshness window. */
const lidoApr = (): Response => {
  const last = Math.floor(Date.now() / 1000) - 3600;
  return Response.json({
    data: {
      aprs: Array.from({ length: 7 }, (_v, index) => ({
        timeUnix: last - (6 - index) * 86400,
        apr: 2.2 + index / 100,
      })),
      smaApr: 2.25,
    },
    meta: {
      symbol: "stETH",
      address: "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
      chainId: 1,
    },
  });
};

/** DefiLlama's `/percentage` wire shape: a 24 h change per requested key. */
const defillamaChange = (call: UpstreamStubCall): Response =>
  Response.json({
    coins: Object.fromEntries(defillamaKeys(call).map((key) => [key, 1.5])),
  });

/** Answers every upstream call correctly for the network its provider URL serves. */
export const upstreamAnswer = (call: UpstreamStubCall): Response => {
  if (call.url.startsWith(COINGECKO_API)) {
    return coingeckoPrices(call);
  }
  if (call.url.startsWith(`${DEFILLAMA_API}/chart/`)) {
    return defillamaChart(call);
  }
  if (call.url.startsWith(`${DEFILLAMA_API}/percentage/`)) {
    return defillamaChange(call);
  }
  if (call.url.startsWith(LIDO_API)) {
    return lidoApr();
  }
  if (call.url.startsWith(DEFILLAMA_API)) {
    return defillamaPrices(call);
  }
  // RPC posts hit the provider URL itself; TRON and Esplora append a path — one provider URL
  // must not shadow another that shares its prefix (lb.drpc.live/arbitrum vs …/arbitrum-nova).
  const found = NETWORK_BY_PREFIX.find(
    ([prefix]) => call.url === prefix || call.url.startsWith(`${prefix}/`),
  );
  if (found === undefined) {
    throw new Error(`no upstream stub for ${call.url}`);
  }
  const [, id] = found;
  const info = networkById(id);
  if (info === undefined) {
    throw new Error(`configured network ${id} is not in the registry`);
  }
  if (info.family === "tron") {
    return Response.json({ chainParameter: [{ key: "getTransactionFee", value: 1 }] });
  }
  if (info.family === "bitcoin") {
    return new Response(info.genesisHash ?? "");
  }
  const parsed: unknown = call.body === "" ? {} : JSON.parse(call.body);
  const method =
    isObj(parsed) && typeof parsed["method"] === "string" ? parsed["method"] : undefined;
  if (method === "eth_chainId") {
    return rpcOk(`0x${BigInt(id.split(":")[1] ?? "0").toString(16)}`);
  }
  if (method === "getGenesisHash") {
    return rpcOk(info.genesisHash ?? "");
  }
  return rpcOk({});
};

const SIMULATE_UNSUPPORTED_200: ReadonlyMap<string, string> = new Map([
  ["https://rpc.hyperliquid-testnet.xyz/evm", "Method not found"],
  ["https://api.avax-test.network/ext/bc/C/rpc", "the method eth_simulateV1 does not exist"],
  [
    "https://avalanche-fuji-c-chain-rpc.publicnode.com",
    "the method eth_simulateV1 does not exist/is not available",
  ],
  [
    "https://evm-rpc-testnet.sei-apis.com",
    "the method eth_simulateV1 does not exist/is not available",
  ],
  ["https://rpc.sepolia.linea.build", "The method eth_simulateV1 does not exist/is not available"],
  ["https://sepolia.era.zksync.dev", "Method not found"],
  ["https://zksync-sepolia.api.onfinality.io/public", "Method not found"],
  ["https://rpc.curtis.apechain.com", "the method eth_simulateV1 does not exist/is not available"],
  ["https://rpc.testnet.frax.com", "Method not allowed or not found."],
  [
    "https://opbnb-testnet-rpc.bnbchain.org",
    "the method eth_simulateV1 does not exist/is not available",
  ],
  [
    "https://opbnb-testnet-rpc.publicnode.com",
    "the method eth_simulateV1 does not exist/is not available",
  ],
]);

const SIMULATE_UNSUPPORTED_400: ReadonlySet<string> = new Set([
  "https://monad-testnet.drpc.org",
  "https://sei-testnet.drpc.org",
  "https://apechain-curtis.drpc.org",
]);

/**
 * The 2026-12-08 staging probe, replayed for `eth_simulateV1`: the reviewed -32601 answers, dRPC's
 * HTTP 400 shape and Chainlink HyperEVM's 500; every other upstream call keeps the correct stub
 * answer, which exercises the Monad, Linea and Fraxtal failovers end to end.
 */
export const stagingUpstreamAnswer = (call: UpstreamStubCall): Response => {
  const parsed: unknown = call.body === "" ? {} : JSON.parse(call.body);
  const method =
    isObj(parsed) && typeof parsed["method"] === "string" ? parsed["method"] : undefined;
  if (method === "eth_simulateV1") {
    const message = SIMULATE_UNSUPPORTED_200.get(call.url);
    if (message !== undefined) {
      return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message } });
    }
    if (SIMULATE_UNSUPPORTED_400.has(call.url)) {
      return new Response(
        '{"id":1,"jsonrpc":"2.0","error":{"message":"method is not available","code":-32601}}',
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    if (call.url === "https://rpcs.chain.link/hyperevm/testnet") {
      return new Response("upstream unavailable", { status: 500 });
    }
  }
  return upstreamAnswer(call);
};

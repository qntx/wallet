// oxlint-disable vitest/no-conditional-in-test -- narrowing the response union is inherent to fixture assertions
/**
 * `POST /v1/prices/:family/history` against recorded provider answers. The CoinGecko and DefiLlama
 * fixtures are real keyless API responses recorded 2026-11-30 (the Pro API serves the same
 * market-chart shape); `now` is fixed just after them.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  PROVIDERS_HEADER,
  nativeAssetId,
  parseWith,
  priceHistoryPath,
  priceHistoryResponse,
  tokenAssetId,
} from "@qntx/wallet-engine/gateway/contract";
import type { PriceHistoryResponse } from "@qntx/wallet-engine/gateway/contract";

import { COINGECKO_API } from "../src/providers/prices-coingecko.ts";
import { DEFILLAMA_API } from "../src/providers/prices-defillama.ts";
import cgChart from "./fixtures/prices/coingecko-market-chart-ethereum-1d.json" with { type: "json" };
import cgUnknown from "./fixtures/prices/coingecko-market-chart-unknown-404.json" with { type: "json" };
import llamaChart from "./fixtures/prices/defillama-chart-ethereum-1d.json" with { type: "json" };
import {
  denyAll,
  fakeFetch,
  gateway,
  memoryEdgeCache,
  post,
  recordingLimiter,
  allowAll,
} from "./helpers.ts";

type Recorded = { readonly url: string; readonly status: number; readonly body: string };

const replay =
  (recorded: Recorded, body = recorded.body) =>
  (): Response =>
    new Response(body, {
      status: recorded.status,
      headers: { "content-type": "application/json" },
    });

/** Just after the recorded series end (their last points are 58–120 s old then). */
const NOW = 1_796_004_600_000;
const HOUR = 60 * 60 * 1000;

const ETH = "eip155:1";
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const must = (id: string | undefined): string => {
  if (id === undefined) {
    throw new TypeError("unpriceable fixture asset");
  }
  return id;
};
const ETH_NATIVE = must(nativeAssetId(ETH));
const BTC_NATIVE = must(nativeAssetId("bip122:000000000019d6689c085ae165831e93"));
const USDC_ETH = must(tokenAssetId(ETH, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"));
const USDC_SOL = must(tokenAssetId(SOL, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"));
const USDT_TRON = must(tokenAssetId("tron:728126428", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"));
const UNSUPPORTED = "eip155:9745/slip44:60";

const init = (asset: string, currency = "usd", range = "1d") => post({ asset, currency, range });
const request = (family: "evm" | "solana" | "bitcoin" | "tron", asset: string, currency = "usd") =>
  [priceHistoryPath(family), init(asset, currency)] as const;

const cgUrl = (path: string, currency = "usd", days = "1") =>
  `${COINGECKO_API}${path}?vs_currency=${currency}&days=${days}&precision=full`;
const LLAMA_CHART = `${DEFILLAMA_API}/chart/coingecko:ethereum`;

const chartPoints = (): Array<[number, number]> =>
  (JSON.parse(cgChart.body) as { prices: Array<[number, number]> }).prices;
const chartBody = (points: unknown): string => JSON.stringify({ prices: points });

const upstreams = (cgBody?: string) =>
  fakeFetch({
    [COINGECKO_API]: replay(cgChart, cgBody),
    [LLAMA_CHART]: replay(llamaChart),
  });

const appFor = (
  upstream: ReturnType<typeof fakeFetch>,
  cache = memoryEdgeCache(),
  share = allowAll,
) =>
  gateway({
    fetch: upstream.fetch,
    now: () => NOW,
    limiters: { ip: allowAll, rpc: allowAll, default: allowAll, share },
    prices: { cache, coingecko: { apiKey: "cg-key" } },
  });

const body = async (res: Response): Promise<PriceHistoryResponse> => {
  const json: unknown = await res.json();
  const parsed = parseWith(priceHistoryResponse, json);
  if (parsed === undefined) {
    throw new TypeError(`not a price-history response: ${JSON.stringify(json)}`);
  }
  return parsed;
};

describe("POST /v1/prices/:family/history provider URLs", () => {
  it.each([
    ["evm" as const, ETH_NATIVE, cgUrl("/coins/ethereum/market_chart")],
    [
      "evm" as const,
      USDC_ETH,
      cgUrl("/coins/ethereum/contract/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48/market_chart"),
    ],
    [
      "solana" as const,
      USDC_SOL,
      cgUrl("/coins/solana/contract/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/market_chart"),
    ],
    [
      "tron" as const,
      USDT_TRON,
      cgUrl("/coins/tron/contract/TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t/market_chart"),
    ],
  ])("serves %s through the exact CoinGecko market-chart URL", async (family, asset, url) => {
    const upstream = upstreams();
    const res = await appFor(upstream).request(...request(family, asset));
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("coingecko");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const answer = await body(res);
    expect(answer.status).toBe("ok");
    expect(upstream.calls[0]?.url).toBe(url);
    expect(upstream.calls[0]?.url).not.toContain("cg-key");
    expect(upstream.calls[0]?.url).not.toContain("x-cg-pro-api-key");
    expect(upstream.calls).toHaveLength(1);
    const headers = upstream.calls[0]?.headers as Record<string, string>;
    expect(headers["x-cg-pro-api-key"]).toBe("cg-key");
  });

  it("answers a full real 1d series with strictly increasing contract points", async () => {
    const upstream = upstreams();
    const res = await appFor(upstream).request(...request("evm", ETH_NATIVE));
    const answer = await body(res);
    if (answer.status !== "ok") {
      throw new TypeError("fixture did not answer ok");
    }
    expect(answer.points).toHaveLength(289);
    expect(answer.points[0]).toStrictEqual({ at: 1795918200000, price: "1644.9208707197013" });
    expect(
      answer.points.every((point, i) => i === 0 || point.at > (answer.points[i - 1]?.at ?? 0)),
    ).toBe(true);
  });
});

describe("POST /v1/prices/:family/history cache and fallback", () => {
  it("serves a cache hit without another upstream call", async () => {
    const cache = memoryEdgeCache();
    const upstream = upstreams();
    const app = appFor(upstream, cache);
    const first = await app.request(...request("evm", ETH_NATIVE));
    const second = await app.request(...request("evm", ETH_NATIVE));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(upstream.calls).toHaveLength(1);
    expect(cache.ttls).toStrictEqual([300]);
    expect(cache.data.has(`history/usd/1d/${ETH_NATIVE}`)).toBe(true);
  });

  it("falls back to DefiLlama in USD when CoinGecko answers 404", async () => {
    const upstream = fakeFetch({
      [COINGECKO_API]: replay(cgUnknown),
      [LLAMA_CHART]: replay(llamaChart),
    });
    const res = await appFor(upstream).request(...request("evm", ETH_NATIVE));
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("defillama");
    const answer = await body(res);
    expect(answer.status).toBe("ok");
    expect(upstream.calls).toHaveLength(2);
    expect(upstream.calls[1]?.url).toBe(`${LLAMA_CHART}?end=1796004600&span=96&period=15m`);
  });

  it("answers and caches missing in EUR when CoinGecko has no series", async () => {
    const cache = memoryEdgeCache();
    const upstream = fakeFetch({ [COINGECKO_API]: replay(cgUnknown) });
    const app = appFor(upstream, cache);
    const first = await app.request(...request("evm", ETH_NATIVE, "eur"));
    expect(first.status).toBe(200);
    await expect(body(first)).resolves.toStrictEqual({
      asset: ETH_NATIVE,
      currency: "eur",
      range: "1d",
      status: "missing",
    });
    expect(upstream.calls).toHaveLength(1);
    expect(cache.data.has(`history/eur/1d/${ETH_NATIVE}`)).toBe(true);
    const second = await app.request(...request("evm", ETH_NATIVE, "eur"));
    expect(second.status).toBe(200);
    expect(upstream.calls).toHaveLength(1);
  });

  it("answers missing when both sources have no series, and never caches a failure", async () => {
    const emptyLlama = { ...llamaChart, body: JSON.stringify({ coins: {} }) };
    const upstream = fakeFetch({
      [COINGECKO_API]: replay(cgUnknown),
      [LLAMA_CHART]: replay(emptyLlama),
    });
    const res = await appFor(upstream).request(...request("evm", ETH_NATIVE));
    expect(res.status).toBe(200);
    const answer = await body(res);
    expect(answer.status).toBe("missing");

    const lowConfidence = JSON.parse(llamaChart.body) as {
      coins: Record<string, { confidence?: number }>;
    };
    lowConfidence.coins["coingecko:ethereum"]!.confidence = 0.8;
    const failing = fakeFetch({
      [COINGECKO_API]: replay(cgUnknown),
      [LLAMA_CHART]: replay({ ...llamaChart, body: JSON.stringify(lowConfidence) }),
    });
    const missing = await appFor(failing).request(...request("evm", ETH_NATIVE));
    const lowConfidenceAnswer = await body(missing);
    expect(lowConfidenceAnswer.status).toBe("missing");
  });

  it("never fetches or caches an unsupported asset", async () => {
    const cache = memoryEdgeCache();
    const upstream = upstreams();
    const res = await appFor(upstream, cache).request(...request("evm", UNSUPPORTED));
    expect(res.status).toBe(200);
    const answer = await body(res);
    expect(answer.status).toBe("unsupported");
    expect(upstream.calls).toHaveLength(0);
    expect(cache.data.size).toBe(0);
  });
});

describe("POST /v1/prices/:family/history request validation", () => {
  it("404s an unknown family", async () => {
    const upstream = upstreams();
    const res = await appFor(upstream).request("/v1/prices/cosmos/history", init(ETH_NATIVE));
    expect(res.status).toBe(404);
    expect(upstream.calls).toHaveLength(0);
  });

  it("400s an asset of another family", async () => {
    const upstream = upstreams();
    const res = await appFor(upstream).request(...request("evm", BTC_NATIVE));
    expect(res.status).toBe(400);
    expect(upstream.calls).toHaveLength(0);
  });

  it.each([
    { asset: ETH_NATIVE, currency: "xau", range: "1d" },
    { asset: ETH_NATIVE, currency: "usd", range: "max" },
    { asset: ETH_NATIVE, currency: "usd", range: "1d", extra: 1 },
  ])("400s an invalid body %j", async (payload) => {
    const upstream = upstreams();
    const res = await appFor(upstream).request(priceHistoryPath("evm"), post(payload));
    expect(res.status).toBe(400);
    expect(upstream.calls).toHaveLength(0);
  });
});

describe("hostile price-history providers", () => {
  const points = chartPoints();
  const duplicated = chartPoints();
  duplicated[1] = [duplicated[0]?.[0] ?? 0, duplicated[1]?.[1] ?? 0];
  const backwards = chartPoints();
  backwards[1] = [(backwards[0]?.[0] ?? 0) - 1, backwards[1]?.[1] ?? 0];
  const beforeWindow = chartPoints();
  beforeWindow[0] = [NOW - 25 * HOUR - 1, beforeWindow[0]?.[1] ?? 0];
  const negative = chartPoints();
  negative[0] = [negative[0]?.[0] ?? 0, -1];
  const zero = chartPoints();
  zero[0] = [zero[0]?.[0] ?? 0, 0];
  const stringPrice = chartPoints() as unknown as Array<[number, unknown]>;
  stringPrice[0] = [stringPrice[0]?.[0] ?? 0, "1700"];
  const many = Array.from({ length: 1001 }, (_v, index) => [NOW - 1000 + index, 1700]);
  const padding = " ".repeat(260 * 1024);

  it.each([
    ["non-monotonic timestamps", chartBody(backwards)],
    ["a duplicate timestamp", chartBody(duplicated)],
    ["NaN price text", `{"prices":[[${NOW - 1000},NaN],[${NOW},2]]}`],
    ["Infinity price text", `{"prices":[[${NOW - 1000},Infinity],[${NOW},2]]}`],
    ["a negative price", chartBody(negative)],
    ["a zero price", chartBody(zero)],
    ["a price as a string", chartBody(stringPrice)],
    ["1001 points", chartBody(many)],
    ["one point", chartBody([[NOW, 1700]])],
    [
      "a future last point",
      chartBody([
        [NOW - HOUR, 1700],
        [NOW + 5 * 60 * 1000 + 1, 1701],
      ]),
    ],
    [
      "a stale last point",
      chartBody([
        [NOW - 2 * HOUR, 1700],
        [NOW - HOUR - 1, 1701],
      ]),
    ],
    ["a first point before the window", chartBody(beforeWindow)],
    ["non-JSON", "<html>"],
    ["the wrong shape", JSON.stringify({ prices: {} })],
    ["an oversized body", `{"prices":${JSON.stringify(points)}${padding}}`],
  ])("rejects %s and falls back to the next source", async (_name, hostile) => {
    const upstream = upstreams(hostile);
    const res = await appFor(upstream).request(...request("evm", ETH_NATIVE));
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("defillama");
    const answer = await body(res);
    expect(answer.status).toBe("ok");
    expect(upstream.calls).toHaveLength(2);
  });

  it("answers 503 when every serving source fails", async () => {
    const upstream = fakeFetch({
      [COINGECKO_API]: replay(cgChart, JSON.stringify({ prices: {} })),
      [LLAMA_CHART]: replay(llamaChart, JSON.stringify({ coins: [] })),
    });
    const res = await appFor(upstream).request(...request("evm", ETH_NATIVE));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toStrictEqual({ error: "unavailable" });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("rethrows a charge refusal as 429 before any upstream call", async () => {
    const upstream = upstreams();
    const res = await appFor(upstream, memoryEdgeCache(), denyAll).request(
      ...request("evm", ETH_NATIVE),
    );
    expect(res.status).toBe(429);
    expect(upstream.calls).toHaveLength(0);
  });
});

describe("price-history billing", () => {
  it("meters one unit per upstream call and none on a cache hit", async () => {
    const share = recordingLimiter();
    const upstream = fakeFetch({
      [COINGECKO_API]: replay(cgUnknown),
      [LLAMA_CHART]: replay(llamaChart),
    });
    const app = appFor(upstream, memoryEdgeCache(), share);
    const res = await app.request(...request("evm", ETH_NATIVE));
    expect(res.status).toBe(200);
    expect(share.deltas).toStrictEqual([1, 1]);
    expect(upstream.calls).toHaveLength(2);
    const cached = await app.request(...request("evm", ETH_NATIVE));
    expect(cached.status).toBe(200);
    expect(share.deltas).toStrictEqual([1, 1]);
    expect(upstream.calls).toHaveLength(2);
  });
});

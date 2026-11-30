/** `GET /v1/yields/lido` against the real SMA response recorded 2026-11-30. */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import {
  PROVIDERS_HEADER,
  lidoYield,
  parseWith,
  lidoYieldResponse,
} from "@qntx/wallet-engine/gateway/contract";

import { LIDO_API, LIDO_CACHE_KEY, normalizeLidoYield } from "../src/providers/yields-lido.ts";
import fixture from "./fixtures/yields/lido-sma.json" with { type: "json" };
import { allowAll, denyAll, fakeFetch, gateway, headers, memoryEdgeCache } from "./helpers.ts";

/** Just after the fixture was recorded; its newest row is about 13.7 h old then. */
const NOW = 1_796_004_600_000;

type LidoFixture = {
  data: {
    aprs: Array<{ timeUnix: number; apr: number }>;
    smaApr: number;
  };
  meta: { symbol: string; address: string; chainId: number };
};

const recorded = (): LidoFixture => JSON.parse(fixture.body) as LidoFixture;
const bodyOf = (mutate: (body: LidoFixture) => void = () => undefined): string => {
  const body = recorded();
  mutate(body);
  return JSON.stringify(body);
};
const rowsEnding = (last: number): Array<{ timeUnix: number; apr: number }> =>
  Array.from({ length: 7 }, (_v, index) => ({
    timeUnix: last - (6 - index) * 86400,
    apr: 2.2 + index / 100,
  }));

const upstream = (body = fixture.body, status = 200) =>
  fakeFetch({
    [LIDO_API]: () =>
      new Response(body, { status, headers: { "content-type": "application/json" } }),
  });

const appFor = (up: ReturnType<typeof upstream>, cache = memoryEdgeCache(), share = allowAll) =>
  gateway({
    fetch: up.fetch,
    now: () => NOW,
    limiters: { ip: allowAll, rpc: allowAll, default: allowAll, share },
    prices: { cache: memoryEdgeCache() },
    yields: { cache },
  });

const get = async (app: ReturnType<typeof appFor>): Promise<Response> =>
  app.request(lidoYield.path, { headers: headers() });

describe("GET /v1/yields/lido", () => {
  it("answers the recorded SMA rounded to the contract percent", async () => {
    const up = upstream();
    const res = await get(appFor(up));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("lido");
    const body: unknown = await res.json();
    expect(parseWith(lidoYieldResponse, body)).toStrictEqual({ apr: "2.31", at: 1795954919000 });
    expect(up.calls).toHaveLength(1);
    expect(up.calls[0]?.url).toBe(LIDO_API);
  });

  it("matches the independent Lido oracle vector", () => {
    const vector = JSON.parse(readFileSync("../../vectors/yields/mainnet.json", "utf8")) as {
      lido: { response: unknown; expected: { apr: string; at: number } };
    };
    expect(normalizeLidoYield(vector.lido.response, vector.lido.expected.at + 1000)).toStrictEqual(
      vector.lido.expected,
    );
  });

  it("serves the edge cache on a second call", async () => {
    const cache = memoryEdgeCache();
    const up = upstream();
    const app = appFor(up, cache);
    const first = await get(app);
    const second = await get(app);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(up.calls).toHaveLength(1);
    expect(cache.ttls).toStrictEqual([3600]);
    expect(cache.data.has(LIDO_CACHE_KEY)).toBe(true);
  });

  it("ignores a malformed cache entry and refetches", async () => {
    const cache = memoryEdgeCache();
    await cache.put(LIDO_CACHE_KEY, "not json", 3600);
    const up = upstream();
    const res = await get(appFor(up, cache));
    expect(res.status).toBe(200);
    expect(up.calls).toHaveLength(1);
  });

  it("ignores a schema-valid but stale cache entry and refetches", async () => {
    const cache = memoryEdgeCache();
    await cache.put(
      LIDO_CACHE_KEY,
      JSON.stringify({
        expiresAt: NOW + 3_600_000,
        answer: { apr: "2.31", at: NOW - 72 * 60 * 60 * 1000 - 1 },
      }),
      3600,
    );
    const up = upstream();
    const res = await get(appFor(up, cache));
    expect(res.status).toBe(200);
    expect(up.calls).toHaveLength(1);
  });

  it.each([
    [
      "a stale newest row",
      bodyOf((body) => {
        body.data.aprs = rowsEnding(Math.floor(NOW / 1000) - 72 * 60 * 60 - 1);
      }),
    ],
    [
      "a future newest row",
      bodyOf((body) => {
        body.data.aprs = rowsEnding(Math.floor(NOW / 1000) + 301);
      }),
    ],
    [
      "the wrong chain id",
      bodyOf((body) => {
        body.meta.chainId = 2;
      }),
    ],
    [
      "the wrong stETH address",
      bodyOf((body) => {
        body.meta.address = "0x0000000000000000000000000000000000000000";
      }),
    ],
    [
      "empty aprs",
      bodyOf((body) => {
        body.data.aprs = [];
      }),
    ],
    [
      "non-increasing aprs",
      bodyOf((body) => {
        body.data.aprs[1]!.timeUnix = body.data.aprs[0]!.timeUnix;
      }),
    ],
    [
      "a zero apr row",
      bodyOf((body) => {
        body.data.aprs[0]!.apr = 0;
      }),
    ],
    [
      "a 100 apr row",
      bodyOf((body) => {
        body.data.aprs[0]!.apr = 100;
      }),
    ],
    [
      "smaApr outside the rows",
      bodyOf((body) => {
        body.data.smaApr = 10;
      }),
    ],
    ["a non-finite apr", fixture.body.replace("2.267", "NaN")],
    ["a non-finite smaApr", fixture.body.replace("2.3122857142857143", "Infinity")],
    ["non-JSON", "<html>"],
    ["the wrong shape", JSON.stringify({ data: {} })],
  ])("answers 503 for %s", async (_name, body) => {
    const up = upstream(body);
    const res = await get(appFor(up));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toStrictEqual({ error: "unavailable" });
    expect(up.calls).toHaveLength(1);
  });

  it("answers 503 when the upstream fails", async () => {
    const up = upstream("upstream down", 500);
    const res = await get(appFor(up));
    expect(res.status).toBe(503);
  });

  it("keeps a charge refusal's 429 and sends nothing upstream", async () => {
    const up = upstream();
    const res = await get(appFor(up, memoryEdgeCache(), denyAll));
    expect(res.status).toBe(429);
    expect(up.calls).toHaveLength(0);
  });
});

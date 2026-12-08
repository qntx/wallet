import { describe, expect, it } from "vite-plus/test";

import { CLIENT_ID_HEADER } from "../src/gateway/contract/index.ts";
import { PricesController } from "../src/prices/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";

const GW = "https://gw.test",
  NOW = 1700000000000,
  ETH = "eip155:1/slip44:60",
  SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/slip44:501";
const ids = {
  evm: "evm-id",
  solana: "sol-id",
  bitcoin: "btc-id",
  tron: "tron-id",
  service: "svc-id",
} as const;
const rig = (answer: (init?: RequestInit) => Promise<Response> | Response, gateway = true) => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let fetches = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    fetches++;
    const url = String(input);
    calls.push(init === undefined ? { url } : { url, init });
    return answer(init);
  };
  const c = new PricesController({
    gateway: gateway ? { url: GW, clientIds: { ...ids } } : undefined,
    networks: { withinGatewayBound: () => true },
    fetch: fetchImpl,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    setTimer: (ms, fn) => {
      void ms;
      void fn;
      return () => {};
    },
    now: () => NOW,
    logger: { warn: () => {} },
    held: () => [],
    onHeldChange: () => () => {},
  });
  return { c, calls, fetches: () => fetches };
};
const params = { asset: ETH, currency: "usd" as const, range: "1d" as const },
  pts = [
    { at: NOW - 2000, price: "1" },
    { at: NOW - 1000, price: "2" },
  ];
const json = (x: unknown, status = 200) => Response.json(x, { status });
const ok = { ...params, status: "ok", points: pts };
describe("prices.history", () => {
  it("no gateway", async () => {
    const r = rig(() => json({}), false);
    await expect(r.c.history(params)).resolves.toStrictEqual({
      kind: "unavailable",
      reason: "no-gateway",
    });
    expect(r.fetches()).toBe(0);
  });

  it.each([
    { asset: "bad", currency: "usd", range: "1d" },
    { asset: "cosmos:cosmoshub-4/slip44:118", currency: "usd", range: "1d" },
  ])("invalid/no family unsupported", async (p) => {
    const r = rig(() => json({}));
    await expect(r.c.history(p as never)).resolves.toStrictEqual({
      kind: "unavailable",
      reason: "unsupported",
    });
    expect(r.fetches()).toBe(0);
  });

  it.each([
    ["unsupported", "unsupported"],
    ["missing", "unpriced"],
  ])("gateway %s", async (status, reason) => {
    const r = rig(() => json({ ...params, status }));
    await expect(r.c.history(params)).resolves.toStrictEqual({ kind: "unavailable", reason });
  });

  it.each([
    [429, "rate-limited"],
    [500, "unavailable"],
  ])("status %s", async (status, reason) => {
    const r = rig(() => json({}, status));
    await expect(r.c.history(params)).resolves.toStrictEqual({ kind: "unavailable", reason });
  });

  it("network error unavailable", async () => {
    const r = rig(() => {
      throw new Error("x");
    });
    await expect(r.c.history(params)).resolves.toStrictEqual({
      kind: "unavailable",
      reason: "unavailable",
    });
  });

  it.each([
    ["non-json", () => new Response("x")],
    ["echo asset", () => json({ ...ok, asset: SOL })],
    ["echo currency", () => json({ ...ok, currency: "eur" })],
    ["echo range", () => json({ ...ok, range: "1w" })],
    ["non-increasing", () => json({ ...ok, points: [pts[1], pts[0]] })],
    ["future", () => json({ ...ok, points: [pts[0], { at: NOW + 300001, price: "2" }] })],
  ])("%s invalid-response", async (_n, res) => {
    const r = rig(res);
    await expect(r.c.history(params)).resolves.toStrictEqual({
      kind: "unavailable",
      reason: "invalid-response",
    });
  });

  it("ok points, exact request and evm client id", async () => {
    const r = rig(() => json(ok));
    await expect(r.c.history(params)).resolves.toStrictEqual({ kind: "points", points: pts });
    const h = new Headers(r.calls[0]?.init?.headers);
    expect(r.calls[0]?.url).toBe(`${GW}/v1/prices/evm/history`);
    expect(h.get(CLIENT_ID_HEADER)).toBe("evm-id");
    expect(String(r.calls[0]?.init?.body)).toBe(JSON.stringify(params));
  });

  it("solana client id", async () => {
    const p = { ...params, asset: SOL };
    const r = rig(() => json({ ...ok, asset: SOL }));
    await r.c.history(p);
    expect(new Headers(r.calls[0]?.init?.headers).get(CLIENT_ID_HEADER)).toBe("sol-id");
  });

  it("lock aborts a pending call", async () => {
    const r = rig(
      async (init) =>
        new Promise<Response>((_resolve, _reject) =>
          init?.signal?.addEventListener("abort", () => _reject(new Error("abort"))),
        ),
    );
    const pending = r.c.history(params);
    r.c.lock();
    await expect(pending).resolves.toStrictEqual({ kind: "unavailable", reason: "unavailable" });
  });
});

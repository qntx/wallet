import { describe, expect, it } from "vite-plus/test";

import { CLIENT_ID_HEADER } from "../src/gateway/contract/index.ts";
import { fetchLidoYield } from "../src/yields/index.ts";

const GW = "https://gw.test",
  NOW = 1795954919000 + 1000,
  good = { apr: "2.31", at: 1795954919000 };
const rig = (res: Response, gateway = true, throws = false) => {
  const calls: Array<{ url: string; h: Headers }> = [];
  const fetchImpl: typeof fetch = async (i, init) => {
    await Promise.resolve();
    const url = String(i);
    calls.push({ url, h: new Headers(init?.headers) });
    if (throws) {
      throw new Error("x");
    }
    return res;
  };
  return {
    calls,
    yield: async () =>
      fetchLidoYield({
        gateway: gateway
          ? {
              url: GW,
              clientIds: { evm: "e", solana: "s", bitcoin: "b", tron: "t", service: "svc" },
            }
          : undefined,
        fetch: fetchImpl,
        setTimer: () => () => {},
        now: () => NOW,
        logger: { warn: () => {} },
      }),
  };
};
describe("fetchLidoYield", () => {
  it("accepts a valid answer and sends the service scope", async () => {
    const r = rig(Response.json(good));
    await expect(r.yield()).resolves.toStrictEqual({ percent: "2.31", at: good.at });
    expect(r.calls[0]?.url).toBe(`${GW}/v1/yields/lido`);
    expect(r.calls[0]?.h.get(CLIENT_ID_HEADER)).toBe("svc");
  });

  it("no gateway", async () => {
    await expect(rig(Response.json(good), false).yield()).resolves.toBeUndefined();
  });

  it.each([
    [new Response("x", { status: 503 }), "503"],
    [new Response("x"), "malformed"],
    [Response.json({ ...good, apr: "0.00" }), "zero"],
    [Response.json({ ...good, at: NOW - 72 * 3600 * 1000 - 1 }), "stale"],
    [Response.json({ ...good, at: NOW + 5 * 60 * 1000 + 1 }), "future"],
  ])("%s", async (res) => {
    await expect(rig(res).yield()).resolves.toBeUndefined();
  });

  it("network error", async () => {
    await expect(rig(new Response("x"), true, true).yield()).resolves.toBeUndefined();
  });
});

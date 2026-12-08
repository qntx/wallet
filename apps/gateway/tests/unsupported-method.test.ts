/* oxlint-disable vitest/no-conditional-in-test -- upstream fixtures branch on the method under test */
/**
 * A single non-broadcast JSON-RPC call answered -32601 is a provider decline: charged, failed over
 * without breaker accounting, remembered per network/provider/method, and answered as the last
 * decline when no configured provider serves the method. Batches and broadcasts keep wholesale
 * answers; other JSON-RPC errors and other HTTP 400s keep their existing meaning.
 */
import { describe, expect, it } from "vite-plus/test";

import { PROVIDERS_HEADER, PROVIDER_PIN_HEADER } from "@qntx/wallet-engine/gateway/contract";

import { UNSUPPORTED_MEMO_MS } from "../src/routes/rpc.ts";
import type { GatewayNetwork, ProviderBudget } from "../src/types.ts";
import { SEPOLIA, call, fakeFetch, gateway, headers, post, rpcFailure, rpcOk } from "./helpers.ts";
import type { UpstreamCall } from "./helpers.ts";

const SIMULATE_PARAMS = [{ blockStateCalls: [{ calls: [] }] }, "latest"];
const simulate = (id = 1) => call("eth_simulateV1", SIMULATE_PARAMS, id);

const methodOf = (upstream: UpstreamCall): string => {
  const parsed = JSON.parse(upstream.body) as { method?: string };
  return parsed.method ?? "";
};

const drpcDecline = (): Response =>
  new Response(
    '{"id":1,"jsonrpc":"2.0","error":{"message":"method is not available","code":-32601}}',
    {
      status: 400,
      headers: { "content-type": "application/json" },
    },
  );

const records = (lines: string[]): ReadonlyArray<Record<string, unknown>> =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);

describe("unsupported JSON-RPC methods", () => {
  it("fails a first-provider -32601 over, charges both providers, and logs unsupported", async () => {
    const up = fakeFetch({
      "https://a.test/evm": () => rpcFailure(-32601, "method not found"),
      "https://b.test/evm": () => rpcOk({ blocks: [] }),
    });
    const lines: string[] = [];
    const taken: string[] = [];
    const budget: ProviderBudget = {
      take: async (account) => {
        taken.push(account);
        await Promise.resolve();
        return { ok: true };
      },
    };
    const app = gateway({ fetch: up.fetch, log: (line) => lines.push(line), budget });
    const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { blocks: [] },
    });
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("b");
    expect(up.callsTo("https://a.test/evm")).toHaveLength(1);
    expect(up.callsTo("https://b.test/evm")).toHaveLength(1);
    expect(taken).toStrictEqual(["a", "b"]);
    expect(records(lines)).toContainEqual({
      event: "upstream-failure",
      provider: "a",
      upstream: "https://a.test/evm",
      reason: "unsupported",
    });
  });

  it("neither advances nor resets the consecutive-outage breaker count", async () => {
    const up = fakeFetch({
      "https://a.test/evm": (upstream) =>
        methodOf(upstream) === "eth_chainId"
          ? new Response("down", { status: 503 })
          : rpcFailure(-32601, "method not found"),
      "https://b.test/evm": () => rpcOk("0xaa36a7"),
    });
    const lines: string[] = [];
    const app = gateway({ fetch: up.fetch, log: (line) => lines.push(line) });
    const opened = () =>
      records(lines).some(
        (line) =>
          line["event"] === "breaker" && line["provider"] === "a" && line["state"] === "open",
      );
    for (let index = 0; index < 4; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive outage order is the assertion
      const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(call("eth_chainId")));
      expect(res.status).toBe(200);
    }
    expect(opened()).toBe(false);
    const declined = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(declined.status).toBe(200);
    expect(opened()).toBe(false);
    const fifth = await app.request(`/v1/rpc/${SEPOLIA}`, post(call("eth_chainId")));
    expect(fifth.status).toBe(200);
    expect(opened()).toBe(true);
  });

  it("answers a remembered decline without calling the provider again until the memo expires", async () => {
    let clock = 1000;
    const up = fakeFetch({
      "https://a.test/evm": () => rpcFailure(-32601, "method not found"),
      "https://b.test/evm": () => rpcOk({ blocks: [] }),
    });
    const app = gateway({ fetch: up.fetch, now: () => clock });
    const first = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(first.status).toBe(200);
    expect(up.callsTo("https://a.test/evm")).toHaveLength(1);
    expect(up.callsTo("https://b.test/evm")).toHaveLength(1);
    const second = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(second.status).toBe(200);
    expect(up.callsTo("https://a.test/evm")).toHaveLength(1);
    expect(up.callsTo("https://b.test/evm")).toHaveLength(2);
    clock += UNSUPPORTED_MEMO_MS;
    const third = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(third.status).toBe(200);
    expect(up.callsTo("https://a.test/evm")).toHaveLength(2);
  });

  it("answers the last decline when every provider declines, then replays it with the new id", async () => {
    const aText = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "a no" },
    });
    const bText = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "b no" },
    });
    const up = fakeFetch({
      "https://a.test/evm": () =>
        new Response(aText, { headers: { "content-type": "application/json" } }),
      "https://b.test/evm": () =>
        new Response(bText, { headers: { "content-type": "application/json" } }),
    });
    const lines: string[] = [];
    const app = gateway({ fetch: up.fetch, log: (line) => lines.push(line) });
    const first = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(first.status).toBe(200);
    await expect(first.text()).resolves.toBe(bText);
    expect(first.headers.get(PROVIDERS_HEADER)).toBe("b");
    expect(records(lines).some((line) => line["event"] === "breaker")).toBe(false);
    expect(records(lines).some((line) => line["event"] === "all-providers-failed")).toBe(false);
    const before = up.calls.length;
    const second = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate(42)));
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toStrictEqual({
      jsonrpc: "2.0",
      id: 42,
      error: { code: -32601, message: "b no" },
    });
    expect(second.headers.get(PROVIDERS_HEADER)).toBe("b");
    expect(up.calls).toHaveLength(before);
  });

  it("fails over dRPC's HTTP 400 carrying a JSON-RPC -32601 body", async () => {
    const up = fakeFetch({
      "https://a.test/evm": drpcDecline,
      "https://b.test/evm": () => rpcOk({ blocks: [] }),
    });
    const app = gateway({ fetch: up.fetch });
    const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { blocks: [] },
    });
    expect(up.callsTo("https://b.test/evm")).toHaveLength(1);
  });

  it.each([
    [
      "a JSON-RPC -32602 body",
      '{"id":1,"jsonrpc":"2.0","error":{"message":"bad params","code":-32602}}',
    ],
    ["non-JSON text", "nope"],
    ["a non-JSON-RPC object", '{"message":"Invalid request"}'],
  ])("does not fail over a different HTTP 400: %s", async (_name, text) => {
    const up = fakeFetch({
      "https://a.test/evm": () =>
        new Response(text, { status: 400, headers: { "content-type": "application/json" } }),
      "https://b.test/evm": () => rpcOk({ blocks: [] }),
    });
    const app = gateway({ fetch: up.fetch });
    const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toStrictEqual({ error: "invalid-request" });
    expect(up.callsTo("https://b.test/evm")).toHaveLength(0);
  });

  it("answers the later provider's HTTP-400 decline when both providers decline", async () => {
    const up = fakeFetch({
      "https://a.test/evm": () => rpcFailure(-32601, "method not found"),
      "https://b.test/evm": drpcDecline,
    });
    const app = gateway({ fetch: up.fetch });
    const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe(
      '{"id":1,"jsonrpc":"2.0","error":{"message":"method is not available","code":-32601}}',
    );
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("b");
  });

  it.each([
    [-32000, "execution reverted"],
    [-32602, "invalid params"],
    [-32005, "limit exceeded"],
  ])("returns another JSON-RPC error %i from the first provider as-is", async (code, message) => {
    const up = fakeFetch({
      "https://a.test/evm": () => rpcFailure(code, message),
      "https://b.test/evm": () => rpcOk({ blocks: [] }),
    });
    const app = gateway({ fetch: up.fetch });
    const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code, message },
    });
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("a");
    expect(up.callsTo("https://b.test/evm")).toHaveLength(0);
  });

  it.each(["eth_sign", "debug_traceTransaction"])(
    "rejects %s outside the allow-list without an upstream call",
    async (method) => {
      const up = fakeFetch({ "https://a.test/evm": () => rpcOk({}) });
      const app = gateway({ fetch: up.fetch });
      const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(call(method, [])));
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toStrictEqual({ error: "invalid-request" });
      expect(up.calls).toHaveLength(0);
    },
  );

  it("returns a batch containing -32601 from the first provider as-is", async () => {
    const batchAnswer = [
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } },
      { jsonrpc: "2.0", id: 2, result: "0xaa36a7" },
    ];
    const up = fakeFetch({
      "https://a.test/evm": () => Response.json(batchAnswer),
      "https://b.test/evm": () => rpcOk({}),
    });
    const app = gateway({ fetch: up.fetch });
    const res = await app.request(
      `/v1/rpc/${SEPOLIA}`,
      post([simulate(1), call("eth_chainId", [], 2)]),
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual(batchAnswer);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("a");
    expect(up.callsTo("https://b.test/evm")).toHaveLength(0);
  });

  it("returns a broadcast's -32601 from the first provider as-is", async () => {
    const up = fakeFetch({
      "https://a.test/evm": () => rpcFailure(-32601, "method not found"),
      "https://b.test/evm": () => rpcOk("0xabc"),
    });
    const app = gateway({ fetch: up.fetch });
    const res = await app.request(
      `/v1/rpc/${SEPOLIA}`,
      post(call("eth_sendRawTransaction", [`0x02${"ab".repeat(64)}`])),
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "method not found" },
    });
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("a");
    expect(up.callsTo("https://b.test/evm")).toHaveLength(0);
  });

  it("answers an earlier decline when the later provider is down", async () => {
    const aText = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "a no" },
    });
    const up = fakeFetch({
      "https://a.test/evm": () =>
        new Response(aText, { headers: { "content-type": "application/json" } }),
      "https://b.test/evm": () => new Response("down", { status: 503 }),
    });
    const lines: string[] = [];
    const app = gateway({ fetch: up.fetch, log: (line) => lines.push(line) });
    const res = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe(aText);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("a");
    expect(records(lines).some((line) => line["event"] === "all-providers-failed")).toBe(false);
  });

  it("answers a pinned provider's decline without trying another provider", async () => {
    const up = fakeFetch({
      "https://a.test/evm": () => rpcFailure(-32601, "method not found"),
      "https://b.test/evm": () => rpcOk({ blocks: [] }),
    });
    const app = gateway({ fetch: up.fetch });
    const res = await app.request(`/v1/rpc/${SEPOLIA}`, {
      method: "POST",
      headers: headers({ "content-type": "application/json", [PROVIDER_PIN_HEADER]: "a" }),
      body: JSON.stringify(simulate()),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "method not found" },
    });
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("a");
    expect(up.callsTo("https://b.test/evm")).toHaveLength(0);
  });

  it("never shares a decline across networks, provider URLs, or methods", async () => {
    const baseSepolia = "eip155:84532";
    const networks: ReadonlyArray<GatewayNetwork> = [
      {
        id: SEPOLIA,
        providers: [
          { id: "a", url: "https://a1.test/evm" },
          { id: "b", url: "https://b1.test/evm" },
        ],
      },
      {
        id: baseSepolia,
        providers: [
          { id: "a", url: "https://a2.test/evm" },
          { id: "b", url: "https://b2.test/evm" },
        ],
      },
    ];
    const up = fakeFetch({
      "https://a1.test/evm": (upstream) =>
        methodOf(upstream) === "eth_simulateV1"
          ? rpcFailure(-32601, "method not found")
          : rpcOk([]),
      "https://b1.test/evm": () => rpcOk({ blocks: [] }),
      "https://a2.test/evm": () => rpcOk({ blocks: [] }),
      "https://b2.test/evm": () => rpcOk({ blocks: [] }),
    });
    const app = gateway({ fetch: up.fetch, networks });
    const first = await app.request(`/v1/rpc/${SEPOLIA}`, post(simulate()));
    expect(first.status).toBe(200);
    expect(up.callsTo("https://a1.test/evm")).toHaveLength(1);
    const other = await app.request(`/v1/rpc/${baseSepolia}`, post(simulate()));
    expect(other.status).toBe(200);
    expect(up.callsTo("https://a2.test/evm")).toHaveLength(1);
    const receipts = await app.request(
      `/v1/rpc/${SEPOLIA}`,
      post(call("eth_getBlockReceipts", ["latest"])),
    );
    expect(receipts.status).toBe(200);
    expect(up.callsTo("https://a1.test/evm")).toHaveLength(2);
  });
});

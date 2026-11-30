import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  PROVIDERS_HEADER,
  privateSendPath,
  privateStatusPath,
} from "@qntx/wallet-engine/gateway/contract";

import { FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE } from "../src/providers/private.ts";
import type { BudgetDecision, GatewayNetwork, ProviderBudget } from "../src/types.ts";
import { SEPOLIA, call, fakeFetch, gateway, headers, post, rpcFailure, rpcOk } from "./helpers.ts";
import type { Upstream, UpstreamCall } from "./helpers.ts";

const ETH = "eip155:1";
const HASH = `0x${"ab".repeat(32)}`;
const RAW = `0x02${"ab".repeat(64)}`;
const MAINNET: ReadonlyArray<GatewayNetwork> = [
  { id: ETH, providers: [{ id: "a", url: "https://public.test/evm" }] },
];
const RELAYS = { [ETH]: [FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE] };
const STATUS_HASHES: Readonly<Record<string, string>> = { UNKNOWN: "" };

const fixture = (name: string, hash = HASH): Response => {
  const text = JSON.stringify(
    JSON.parse(readFileSync(`tests/fixtures/private/${name}`, "utf8")) as unknown,
  ).replaceAll("0xabababababababababababababababababababababababababababababababab", hash);
  return Response.json(JSON.parse(text));
};

const privateGateway = (handlers: Record<string, Upstream>, budget?: ProviderBudget) => {
  const up = fakeFetch({
    "https://public.test/evm": () => {
      throw new Error("the public provider must never be called");
    },
    [FLASHBOTS_PRIVATE.url]: () => rpcOk(HASH),
    [MEVBLOCKER_PRIVATE.url]: () => rpcOk(HASH),
    [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", "")]: () => fixture("flashbots-unknown.json"),
    [MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", "")]: () => fixture("mevblocker-unknown.json"),
    ...handlers,
  });
  const logs: string[] = [];
  const app = gateway({
    fetch: up.fetch,
    networks: MAINNET,
    privateRelays: RELAYS,
    ...(budget === undefined ? {} : { budget }),
    log: (line) => logs.push(line),
  });
  return { app, up, logs };
};

const isProbe = (call: UpstreamCall): boolean => call.body.includes('"method":"eth_chainId"');

/** Hangs every transaction send; probe-shaped calls get the scripted answer instead. */
const hangSendBut =
  (probe: Upstream): Upstream =>
  // oxlint-disable-next-line typescript/promise-function-async -- hangs by design
  (call, signal) =>
    isProbe(call) ? probe(call, signal) : new Promise<Response>(() => {});

const resetMidBody = (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
        controller.error(new TypeError("connection reset"));
      },
    }),
  );

const POST_DELIVERY_FAILURES: ReadonlyArray<readonly [string, Upstream]> = [
  [
    "a 500 with a JSON-RPC error body",
    () =>
      Response.json(
        { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "x" } },
        { status: 500 },
      ),
  ],
  ["a 502 with a JSON body", () => Response.json({ error: "bad-gateway" }, { status: 502 })],
  [
    "a 503 whose body mimics the gateway's own refusal",
    () =>
      new Response('{"error":"unavailable"}', {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
  ],
  ["a 504 with a JSON body", () => Response.json({ error: "gateway-timeout" }, { status: 504 })],
  [
    "a connection reset after the request was written",
    (call) => {
      JSON.parse(call.body);
      throw new TypeError("connection reset");
    },
  ],
  ["a connection reset mid-body", () => resetMidBody()],
  ["a 200 body over the send cap", () => new Response("0".repeat(64 * 1024 + 1))],
  ["a timeout with the probe answering", hangSendBut(() => rpcOk("0x1"))],
  [
    "a timeout with the probe failing",
    hangSendBut(() => {
      throw new TypeError("connection reset");
    }),
  ],
];

type FakeFetch = ReturnType<typeof fakeFetch>;
type Position = {
  readonly suffix: string;
  readonly handlers: (failure: Upstream) => Record<string, Upstream>;
  readonly expectBackup: (up: FakeFetch) => void;
};

const POSITIONS: ReadonlyArray<Position> = [
  {
    suffix: "when Flashbots answers it",
    handlers: (failure) => ({ [FLASHBOTS_PRIVATE.url]: failure }),
    expectBackup: (up) => {
      expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(0);
    },
  },
  {
    suffix: "when MEV Blocker answers it after a Flashbots refusal",
    handlers: (failure) => ({
      [FLASHBOTS_PRIVATE.url]: () => new Response("refused", { status: 403 }),
      [MEVBLOCKER_PRIVATE.url]: failure,
    }),
    expectBackup: (up) => {
      const sends = up
        .callsTo(MEVBLOCKER_PRIVATE.url)
        .filter((call) => call.body.includes('"method":"eth_sendRawTransaction"'));
      expect(sends).toHaveLength(1);
    },
  },
];

const POST_DELIVERY_CASES = POST_DELIVERY_FAILURES.flatMap(([label, failure]) =>
  POSITIONS.map((position) => [`${label} ${position.suffix}`, failure, position] as const),
);

const send = () => post(call("eth_sendRawTransaction", [RAW]));
const status = (relay?: string) =>
  post(relay === undefined ? { hash: HASH } : { hash: HASH, relay });

describe("private broadcast routes", () => {
  it("sends through Flashbots first and names the answering relay", async () => {
    const { app, up } = privateGateway({});
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("flashbots");
    await expect(res.json()).resolves.toStrictEqual({ jsonrpc: "2.0", id: 1, result: HASH });
    expect(up.callsTo(FLASHBOTS_PRIVATE.url)).toHaveLength(1);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(0);
    expect(up.callsTo("https://public.test")).toHaveLength(0);
  });

  it.each([401, 403, 429])("fails over past a Flashbots %s refusal", async (code) => {
    const { app, up } = privateGateway({
      [FLASHBOTS_PRIVATE.url]: () => new Response("refused", { status: code }),
    });
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("mevblocker");
    expect(up.callsTo(FLASHBOTS_PRIVATE.url)).toHaveLength(1);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(1);
  });

  it("fails over past a Flashbots budget refusal without calling it", async () => {
    const budget: ProviderBudget = {
      take: async (account) => {
        await Promise.resolve();
        const decisions = new Map<string, BudgetDecision>([
          ["flashbots", { ok: false, retryAfterSeconds: 3 }],
          ["mevblocker", { ok: true }],
        ]);
        // oxlint-disable-next-line vitest/no-conditional-in-test -- deterministic per-account upstream budget fixture
        return decisions.get(account) ?? { ok: true };
      },
    };
    const { app, up } = privateGateway({}, budget);
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("mevblocker");
    expect(up.callsTo(FLASHBOTS_PRIVATE.url)).toHaveLength(0);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(1);
  });

  it("fails over past an open Flashbots breaker without calling it", async () => {
    const { app, up } = privateGateway({
      [FLASHBOTS_PRIVATE.url]: () => new Response("down", { status: 500 }),
    });
    for (let i = 0; i < 5; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive outages open the breaker
      const res = await app.request(privateSendPath(ETH), send());
      expect(res.status).toBe(502);
    }
    up.calls.length = 0;
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("mevblocker");
    expect(up.callsTo(FLASHBOTS_PRIVATE.url)).toHaveLength(0);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(1);
  });

  it.each([
    ["a 5xx", () => new Response("down", { status: 500 })],
    [
      "a transport error",
      () => {
        throw new TypeError("connection reset");
      },
    ],
    ["malformed JSON", () => new Response("<html>")],
    ["a non-hash result", () => rpcOk("0x1234")],
  ] as const)(
    "answers 502 outcome-unknown after %s and never calls the backup",
    async (_label, answer) => {
      const { app, up } = privateGateway({ [FLASHBOTS_PRIVATE.url]: answer });
      const res = await app.request(privateSendPath(ETH), send());
      expect(res.status).toBe(502);
      await expect(res.json()).resolves.toStrictEqual({ error: "outcome-unknown" });
      expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(0);
      expect(up.callsTo("https://public.test")).toHaveLength(0);
    },
  );

  it("answers 502 after a Flashbots timeout and never calls the backup", async () => {
    vi.useFakeTimers();
    try {
      const { app, up } = privateGateway({
        [FLASHBOTS_PRIVATE.url]: async () => new Promise<Response>(() => {}),
      });
      const pending = app.request(privateSendPath(ETH), send());
      await vi.advanceTimersByTimeAsync(21_000);
      const res = await pending;
      expect(res.status).toBe(502);
      expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(POST_DELIVERY_CASES)(
    "answers 502 outcome-unknown after %s",
    async (_label, failure, position) => {
      vi.useFakeTimers();
      try {
        const { app, up } = privateGateway(position.handlers(failure));
        const pending = app.request(privateSendPath(ETH), send());
        await vi.advanceTimersByTimeAsync(21_000);
        const res = await pending;
        expect(res.status).toBe(502);
        await expect(res.json()).resolves.toStrictEqual({ error: "outcome-unknown" });
        position.expectBackup(up);
        expect(up.callsTo("https://public.test")).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("answers 400 for a relay 413 and never calls the backup", async () => {
    const { app, up } = privateGateway({
      [FLASHBOTS_PRIVATE.url]: () => new Response("too large", { status: 413 }),
    });
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toStrictEqual({ error: "invalid-request" });
    expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(0);
    expect(up.callsTo("https://public.test")).toHaveLength(0);
  });

  it("answers 502 when a failover relay may have the bytes after a Flashbots 429", async () => {
    const { app, up } = privateGateway({
      [FLASHBOTS_PRIVATE.url]: () => new Response("throttled", { status: 429 }),
      [MEVBLOCKER_PRIVATE.url]: () => new Response("down", { status: 500 }),
    });
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toStrictEqual({ error: "outcome-unknown" });
    expect(up.callsTo(FLASHBOTS_PRIVATE.url)).toHaveLength(1);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(1);
    expect(up.callsTo("https://public.test")).toHaveLength(0);
  });

  it("answers 503 when every relay refuses", async () => {
    const refused = () => new Response("throttled", { status: 429 });
    const { app } = privateGateway({
      [FLASHBOTS_PRIVATE.url]: refused,
      [MEVBLOCKER_PRIVATE.url]: refused,
    });
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toStrictEqual({ error: "unavailable" });
  });

  it("returns a relay JSON-RPC error as-is with the relay header", async () => {
    const error = rpcFailure(-32003, "nonce too low");
    const { app, up } = privateGateway({ [FLASHBOTS_PRIVATE.url]: () => error.clone() });
    const res = await app.request(privateSendPath(ETH), send());
    expect(res.status).toBe(200);
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("flashbots");
    await expect(res.json()).resolves.toStrictEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32003, message: "nonce too low" },
    });
    expect(up.callsTo(MEVBLOCKER_PRIVATE.url)).toHaveLength(0);
  });

  it.each([
    ["a batch", [call("eth_sendRawTransaction", [RAW])]],
    ["another method", call("eth_chainId")],
    ["a missing raw parameter", call("eth_sendRawTransaction", [])],
  ])("rejects %s with 400", async (_label, body) => {
    const { app, up } = privateGateway({});
    const res = await app.request(privateSendPath(ETH), post(body));
    expect(res.status).toBe(400);
    expect(up.calls).toHaveLength(0);
  });

  it("answers 404 on a served network without relays", async () => {
    const { app, up } = privateGateway({});
    const res = await app.request(privateSendPath(SEPOLIA), send());
    expect(res.status).toBe(404);
    expect(up.calls).toHaveLength(0);
  });

  it("maps every documented relay status", async () => {
    const cases = [
      ["PENDING", "pending"],
      ["INCLUDED", "included"],
      ["FAILED", "failed"],
      ["CANCELLED", "cancelled"],
      ["UNKNOWN", "unknown"],
    ] as const;
    for (const [wire, expected] of cases) {
      const { app } = privateGateway({
        [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", "")]: () =>
          Response.json({
            status: wire,
            // oxlint-disable-next-line vitest/no-conditional-in-test -- the documented UNKNOWN fixture echoes an empty hash
            hash: STATUS_HASHES[wire] ?? HASH,
          }),
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- one isolated app per status
      const res = await app.request(privateStatusPath(ETH), status("flashbots"));
      expect(res.status).toBe(200);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one isolated app per status
      await expect(res.json()).resolves.toStrictEqual({ status: expected });
    }
  });

  it("uses fixture-shaped Flashbots and MEV Blocker answers", async () => {
    const { app } = privateGateway({
      [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", "")]: () => fixture("flashbots-pending.json"),
    });
    const res = await app.request(privateStatusPath(ETH), status("flashbots"));
    await expect(res.json()).resolves.toStrictEqual({ status: "pending" });
  });

  it("asks only the selected relay when relay is given", async () => {
    const { app, up } = privateGateway({});
    const res = await app.request(privateStatusPath(ETH), status("mevblocker"));
    expect(res.status).toBe(200);
    expect(up.callsTo(FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", ""))).toHaveLength(0);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", ""))).toHaveLength(1);
  });

  it("rejects an unknown relay id with 400", async () => {
    const { app, up } = privateGateway({});
    const res = await app.request(privateStatusPath(ETH), status("bogus"));
    expect(res.status).toBe(400);
    expect(up.calls).toHaveLength(0);
  });

  it("merges every relay's answer by finality when relay is absent", async () => {
    const { app, up } = privateGateway({
      [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", "")]: () => fixture("flashbots-pending.json"),
      [MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", "")]: () =>
        fixture("mevblocker-included.json"),
    });
    const res = await app.request(privateStatusPath(ETH), status());
    await expect(res.json()).resolves.toStrictEqual({ status: "included" });
    expect(up.callsTo(FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", ""))).toHaveLength(1);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", ""))).toHaveLength(1);
  });

  it.each([
    ["an undocumented status", () => Response.json({ status: "MINED", hash: HASH })],
    ["a hash mismatch", () => Response.json({ status: "PENDING", hash: `0x${"cd".repeat(32)}` })],
    ["non-JSON", () => new Response("not json")],
    [
      "an oversize answer",
      () => new Response("{}", { headers: { "content-length": String(17 * 1024) } }),
    ],
  ] as const)("answers 503 for %s", async (_label, answer) => {
    const { app } = privateGateway({
      [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", "")]: answer,
    });
    const res = await app.request(privateStatusPath(ETH), status("flashbots"));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toStrictEqual({ error: "unavailable" });
  });

  it("propagates one failed relay read instead of inventing an absence", async () => {
    const { app, up } = privateGateway({
      [FLASHBOTS_PRIVATE.statusUrl.replace("<hash>", "")]: () =>
        new Response("down", { status: 500 }),
    });
    const res = await app.request(privateStatusPath(ETH), status());
    expect(res.status).toBe(503);
    expect(up.callsTo(MEVBLOCKER_PRIVATE.statusUrl.replace("<hash>", ""))).toHaveLength(0);
  });

  it("advertises private networks on /v1/networks", async () => {
    const { app } = privateGateway({});
    const res = await app.request("/v1/networks", { headers: headers() });
    await expect(res.json()).resolves.toStrictEqual({ networks: [ETH], private: [ETH] });
  });

  it("logs the route template and never the transaction hash", async () => {
    const { app, logs } = privateGateway({});
    await app.request(privateStatusPath(ETH), status("flashbots"));
    const line = logs.find((entry) => entry.includes('"route"'));
    expect(line).toBeDefined();
    expect(line).toContain("/v1/private/:caip2/status");
    expect(line).not.toContain(HASH);
  });
});

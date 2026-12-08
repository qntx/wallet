import { describe, expect, it } from "vite-plus/test";

import { networkById } from "@qntx/wallet-engine/gateway/contract";

import { checkSimulateV1, healthy, runSmoke, smokePlan } from "../scripts/smoke-plan.ts";
import { localBudget } from "../src/budget/local.ts";
import { PRODUCTION_ACCOUNTS, STAGING_ACCOUNTS } from "../src/config/accounts.ts";
import { CORS_ORIGINS } from "../src/config/cors.ts";
import { PRODUCTION_NETWORKS, STAGING_NETWORKS } from "../src/config/networks.ts";
import { STAGING_PRIVATE_RELAYS } from "../src/config/private.ts";
import { allowAll, fakeFetch, gateway, productionGateway, windowedCountBefore } from "./helpers.ts";
import { stagingUpstreamAnswer, upstreamAnswer } from "./upstream-stub.ts";

describe("smokePlan", () => {
  it.each([
    ["production", PRODUCTION_NETWORKS],
    ["staging", STAGING_NETWORKS],
  ] as const)("plans every configured %s network with its registry family", (_env, networks) => {
    expect(smokePlan(networks)).toStrictEqual(
      networks.map(({ id, simulateV1 }) => {
        const family = networkById(id)?.family;
        // oxlint-disable-next-line vitest/no-conditional-in-test -- the expectation mirrors the declaration matrix
        return { caip2: id, family, simulateV1: family === "evm" && simulateV1 !== false };
      }),
    );
    expect(smokePlan(networks).length).toBeGreaterThan(0);
  });

  it("maps a configured network to its family without resolving provider auth", () => {
    expect(
      smokePlan([{ id: "eip155:1", providers: [{ id: "a", url: "https://x", auth: "alchemy" }] }]),
    ).toStrictEqual([{ caip2: "eip155:1", family: "evm", simulateV1: true }]);
  });

  it("throws for a configured id the registry lacks", () => {
    expect(() => smokePlan([{ id: "nope:0", providers: [] }])).toThrow("nope:0");
  });
});

describe("healthy", () => {
  it("accepts the contract health body", () => {
    expect(healthy({ status: "ok" })).toBe(true);
  });

  it.each([{}, { status: "down" }, null, "ok", 5, []])("rejects %j", (body) => {
    expect(healthy(body)).toBe(false);
  });
});

/** `app.request` as a `fetch`: in-process, with the client IP the edge would have set. */
const appFetch =
  (app: ReturnType<typeof productionGateway>, ip: string): typeof globalThis.fetch =>
  async (input, init) => {
    const merged = new Headers(init?.headers);
    merged.set("cf-connecting-ip", ip);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return app.request(url, { ...init, headers: merged });
  };

describe("checkSimulateV1", () => {
  it("passes a result on a supported network", () => {
    expect(() => checkSimulateV1(200, { result: [] }, true)).not.toThrow();
  });

  it("throws a -32601 on a supported network", () => {
    expect(() =>
      checkSimulateV1(200, { error: { code: -32601, message: "method not found" } }, true),
    ).toThrow("rpc error: method not found");
  });

  it("passes a 200 -32601 on a declared-unsupported network", () => {
    expect(() =>
      checkSimulateV1(200, { error: { code: -32601, message: "method not found" } }, false),
    ).not.toThrow();
  });

  it("throws a result on a declared-unsupported network and names the declaration", () => {
    expect(() => checkSimulateV1(200, { result: [] }, false)).toThrow("simulateV1: false");
  });

  it.each([
    [400, { error: "invalid-request" }],
    [200, { error: { code: -32603, message: "internal" } }],
  ])("throws any other answer on a declared-unsupported network", (status, body) => {
    expect(() => checkSimulateV1(status, body, false)).toThrow(`status ${status}`);
  });
});

describe("runSmoke", () => {
  it("passes every production check against the in-process production gateway", async () => {
    const upstream = fakeFetch({ "https://": upstreamAnswer });
    const app = productionGateway({
      fetch: upstream.fetch,
      share: windowedCountBefore(1000, 60_000, Date.now),
      budget: localBudget(PRODUCTION_ACCOUNTS, Date.now),
    });
    const result = await runSmoke({
      fetch: appFetch(app, "203.0.113.99"),
      baseUrl: "https://gateway.test",
      env: "production",
    });
    expect(result.failures).toStrictEqual([]);
  });

  it("passes every staging check against the in-process staging gateway", async () => {
    const upstream = fakeFetch({ "https://": stagingUpstreamAnswer });
    const app = gateway({
      fetch: upstream.fetch,
      networks: STAGING_NETWORKS,
      accounts: STAGING_ACCOUNTS,
      privateRelays: STAGING_PRIVATE_RELAYS,
      limiters: {
        ip: allowAll,
        rpc: allowAll,
        default: allowAll,
        share: windowedCountBefore(1000, 60_000, Date.now),
      },
      corsOrigins: CORS_ORIGINS.staging,
      budget: localBudget(STAGING_ACCOUNTS, Date.now),
    });
    const result = await runSmoke({
      fetch: appFetch(app, "203.0.113.99"),
      baseUrl: "https://gateway.test",
      env: "staging",
    });
    expect(result.failures).toStrictEqual([]);
  });
});

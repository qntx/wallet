import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vite-plus/test";

import { PROVIDERS_HEADER, riskScanPath } from "@qntx/wallet-engine/gateway/contract";

import type { Account } from "../src/config/accounts.ts";
import { goplusAuth } from "../src/providers/auth.ts";
import { UPSTREAM_TIMEOUT_MS } from "../src/providers/forward.ts";
import { GOPLUS_API, goplusScanner } from "../src/providers/risk-goplus.ts";
import type { RiskScanner } from "../src/providers/risk.ts";
import type { GatewayNetwork } from "../src/types.ts";
import type { Upstream, UpstreamCall } from "./helpers.ts";
import {
  CLIENT_ID,
  TEST_ACCOUNTS,
  fakeFetch,
  gateway,
  memoryEdgeCache,
  post,
  testProvider,
} from "./helpers.ts";

const ETH = "eip155:1";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SEPOLIA = "eip155:11155111";
const SIGNET = "bip122:00000008819873e925422c1ff0f99f7c";
const OWNER = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const DEAD = "0x000000000000000000000000000000000000dEaD";
const SENDER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const NETWORKS: ReadonlyArray<GatewayNetwork> = [
  { id: ETH, providers: [{ id: "a", url: "https://a.test/evm" }] },
  { id: SOLANA, providers: [{ id: "a", url: "https://a.test/sol" }] },
  { id: SEPOLIA, providers: [{ id: "a", url: "https://a.test/sepolia" }] },
  { id: SIGNET, providers: [{ id: "a", url: "https://a.test/btc" }] },
];

/** The production row's price: 25 compute units per scan. */
const GOPLUS_ACCOUNT: Account = {
  costs: { kind: "request", request: { units: 25, source: "https://test.invalid" } },
  rate: [{ units: 50, seconds: 30 }],
  cap: { day: 12_000, month: 120_000 },
  clientShare: 0.5,
  source: "https://test.invalid",
};

const ACCOUNTS: Readonly<Record<string, Account>> = { ...TEST_ACCOUNTS, goplus: GOPLUS_ACCOUNT };

type ScanBody = {
  readonly provider: string;
  readonly findings: ReadonlyArray<{
    readonly code: string;
    readonly classification: string;
    readonly address?: string;
  }>;
};

const fixture = (name: string): string =>
  readFileSync(new URL(`fixtures/risk-goplus/${name}.json`, import.meta.url).pathname, "utf8");

const fixtureJson = (name: string): unknown => JSON.parse(fixture(name));

/** A recorded upstream call, failing loudly when the scripted exchange never happened. */
const firstCall = (calls: ReadonlyArray<UpstreamCall>): UpstreamCall => {
  const [call] = calls;
  if (call === undefined) {
    throw new Error("expected an upstream call");
  }
  return call;
};

const SOLANA_TRANSACTION = (
  fixtureJson("solana-transfer-request") as { readonly transaction: string }
).transaction;

const evmScan = {
  kind: "evm",
  from: OWNER,
  to: DEAD,
  value: "1",
  data: "0x",
} as const;

const solanaScan = { kind: "solana", from: SENDER, transaction: SOLANA_TRANSACTION } as const;

/** A scanner over the test provider table — unauthenticated unless `auth` is given. */
const scanner = (auth?: () => Promise<Readonly<Record<string, string>>>): RiskScanner =>
  goplusScanner({
    ...testProvider("goplus"),
    costs: GOPLUS_ACCOUNT.costs,
    ...(auth === undefined ? {} : { auth }),
  });

const appWith = (
  upstream: Parameters<typeof fakeFetch>[0],
  options: {
    readonly scanners?: ReadonlyArray<RiskScanner>;
    readonly cache?: ReturnType<typeof memoryEdgeCache>;
    readonly budget?: {
      readonly take: (
        account: string,
        units: number,
      ) => Promise<
        { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number }
      >;
    };
  } = {},
) => {
  const up = fakeFetch(upstream);
  const cache = options.cache ?? memoryEdgeCache();
  const app = gateway({
    fetch: up.fetch,
    networks: NETWORKS,
    accounts: ACCOUNTS,
    riskScan: { cache, scanners: options.scanners ?? [scanner()] },
    ...(options.budget === undefined ? {} : { budget: options.budget }),
  });
  return { app, up, cache };
};

const scanEvm = async (app: unknown): Promise<Response> =>
  (app as { request: (path: string, init: RequestInit) => Promise<Response> }).request(
    riskScanPath(ETH),
    post(evmScan),
  );

/** `post` helper pins the default client id; this rewrites the header when testing another. */
const postAs = (body: unknown, id: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", "x-client-id": id },
  body: JSON.stringify(body),
});

describe("POST /v1/risk/transaction/:caip2", () => {
  it("normalizes a clean EVM transfer to no findings", async () => {
    const { app } = appWith({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
        Response.json(fixtureJson("goplus-evm-native-transfer")),
    });
    const res = await scanEvm(app);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({ provider: "goplus", findings: [] });
    expect(res.headers.get(PROVIDERS_HEADER)).toBe("goplus");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("sends the hex chain_id and value, omitting nothing the contract carries", async () => {
    const { app, up } = appWith({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
        Response.json(fixtureJson("goplus-evm-native-transfer")),
    });
    await scanEvm(app);
    const call = firstCall(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`));
    expect(JSON.parse(call.body)).toStrictEqual({
      chain_id: "0x1",
      from: OWNER,
      to: DEAD,
      value: "0x1",
      data: "0x",
    });
  });

  it("omits `to` when the scan subject has none", async () => {
    const { app, up } = appWith({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
        Response.json(fixtureJson("goplus-evm-native-transfer")),
    });
    const { to: _to, ...noTo } = evmScan;
    await app.request(riskScanPath(ETH), post(noTo));
    const call = firstCall(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`));
    expect(JSON.parse(call.body)).not.toHaveProperty("to");
  });

  it.each(["goplus-evm-flagged-approval", "goplus-evm-flagged-recipient"])(
    "normalizes the flagged fixture %s",
    async (name) => {
      const { app } = appWith({
        [`${GOPLUS_API}/api/v1/transaction_simulation`]: () => Response.json(fixtureJson(name)),
      });
      const res = await scanEvm(app);
      expect(res.status).toBe(200);
      const body: ScanBody = await res.json();
      const flagged = fixtureJson(name) as {
        result: {
          flagged: Array<{ message: string }>;
          suspicious_addresses: Array<{ address: string; labels: string[] }>;
        };
      };
      // `potential_risk` is not `high_risk`: every flag is a suspicion, ordered after the address flag…
      expect(body.findings).toStrictEqual([
        {
          code: "flagged-address",
          classification: "phishing_activities, blacklist_doubt",
          address: flagged.result.suspicious_addresses[0]?.address,
        },
        ...flagged.result.flagged.map((flag) => ({
          code: "suspicious",
          classification: flag.message,
        })),
      ]);
    },
  );

  it("maps a high_risk flag to malicious, ordered first", async () => {
    const answer = fixtureJson("goplus-evm-flagged-recipient") as {
      result: { flagged: Array<{ type: string; message: string }> };
    };
    answer.result.flagged[0] = { type: "high_risk", message: "drainer contract interaction" };
    const { app } = appWith({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () => Response.json(answer),
    });
    const res = await scanEvm(app);
    const body: ScanBody = await res.json();
    expect(body.findings[0]).toStrictEqual({
      code: "malicious",
      classification: "drainer contract interaction",
    });
  });

  it("a revert is a valid clean answer", async () => {
    const { app } = appWith({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
        Response.json(fixtureJson("goplus-evm-revert")),
    });
    const res = await scanEvm(app);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({ provider: "goplus", findings: [] });
  });

  it("normalizes a clean Solana transfer to no findings", async () => {
    const { app, up } = appWith({
      [`${GOPLUS_API}/pis/api/v1/solana/pre_execution`]: () =>
        Response.json(fixtureJson("goplus-solana-transfer")),
    });
    const res = await app.request(riskScanPath(SOLANA), post(solanaScan));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toStrictEqual({ provider: "goplus", findings: [] });
    const call = firstCall(up.callsTo(`${GOPLUS_API}/pis/api/v1/solana/pre_execution`));
    expect(JSON.parse(call.body)).toStrictEqual({ encoded_transaction: SOLANA_TRANSACTION });
  });

  it("maps Solana risk types 6 and 7 to malicious, others to suspicious, and flags risky parties", async () => {
    const answer = fixtureJson("goplus-solana-transfer") as {
      result: Record<string, unknown>;
    };
    answer.result = {
      ...answer.result,
      risky_txn: "1",
      risk_type: [6, 7, 3],
      risk_detail: ["exact balance sweep", "malicious program", "unusual behavior"],
      ownership_changes: [
        { post_owner: "riskyowner11111111111111111111111111111111", risky_post_owner: 1 },
      ],
      allowance_upgrades: [
        {
          new_allowances: [
            { spender: "riskyspender11111111111111111111111111111", risky_spender: 1 },
          ],
        },
      ],
    };
    (
      answer.result["asset_changes"] as { sol_changes: Array<{ risky_address: number }> }
    ).sol_changes[1]!.risky_address = 1;
    const { app } = appWith({
      [`${GOPLUS_API}/pis/api/v1/solana/pre_execution`]: () => Response.json(answer),
    });
    const res = await app.request(riskScanPath(SOLANA), post(solanaScan));
    expect(res.status).toBe(200);
    const body: ScanBody = await res.json();
    expect(body.findings).toStrictEqual([
      { code: "malicious", classification: "exact balance sweep" },
      { code: "malicious", classification: "malicious program" },
      {
        code: "flagged-address",
        classification: "counterparty address flagged as risky",
        address: SENDER,
      },
      {
        code: "flagged-address",
        classification: "account ownership passes to a flagged address",
        address: "riskyowner11111111111111111111111111111111",
      },
      {
        code: "flagged-address",
        classification: "an allowance is raised for a flagged spender",
        address: "riskyspender11111111111111111111111111111",
      },
      { code: "suspicious", classification: "unusual behavior" },
    ]);
  });

  it("a numeric risky_txn scans the same as its string form", async () => {
    const answer = fixtureJson("goplus-solana-transfer") as {
      result: Record<string, unknown>;
    };
    answer.result = { ...answer.result, risky_txn: 1, risk_type: [2], risk_detail: [] };
    const { app } = appWith({
      [`${GOPLUS_API}/pis/api/v1/solana/pre_execution`]: () => Response.json(answer),
    });
    const res = await app.request(riskScanPath(SOLANA), post(solanaScan));
    const body: ScanBody = await res.json();
    expect(body.findings).toStrictEqual([{ code: "suspicious", classification: "risk type 2" }]);
  });

  it.each([
    [
      "the unsupported-chain answer",
      () => Response.json(fixtureJson("goplus-evm-unsupported-chain")),
    ],
    ["a system error", () => Response.json(fixtureJson("goplus-solana-system-error"))],
    ["junk", () => new Response("<html>not json")],
    ["a malformed 200", () => Response.json({ code: 1, result: { unexpected: true } })],
    [
      "is_simulated false",
      () => {
        const answer = fixtureJson("goplus-evm-native-transfer") as {
          result: { is_simulated: boolean };
        };
        answer.result.is_simulated = false;
        return Response.json(answer);
      },
    ],
    ["a client error status", () => new Response("bad", { status: 400 })],
    [
      "an answer over the byte cap",
      () => new Response(" ", { headers: { "content-length": String(2 * 1024 * 1024) } }),
    ],
  ])("answers 503 on %s — never a fabricated clean 200", async (_label, answer) => {
    const { app } = appWith({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: answer,
    });
    const res = await scanEvm(app);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toStrictEqual({ error: "unavailable" });
  });

  it("a Solana error field is a failure, not a clean scan", async () => {
    const answer = fixtureJson("goplus-solana-transfer") as {
      result: { error: string | null };
    };
    answer.result.error = "execution failed";
    const { app } = appWith({
      [`${GOPLUS_API}/pis/api/v1/solana/pre_execution`]: () => Response.json(answer),
    });
    const res = await app.request(riskScanPath(SOLANA), post(solanaScan));
    expect(res.status).toBe(503);
  });

  it("answers 503 when the scan attempt times out", async () => {
    vi.useFakeTimers();
    try {
      let reach = (): void => {};
      const reached = new Promise<void>((resolve) => {
        reach = resolve;
      });
      const { app } = appWith({
        // oxlint-disable-next-line typescript/promise-function-async -- hangs by design
        [`${GOPLUS_API}/api/v1/transaction_simulation`]: () => {
          reach();
          return new Promise<Response>(() => {});
        },
      });
      const pending = scanEvm(app);
      // The attempt's timer is armed before the upstream is called; advancing earlier would
      // run the clock out while the request is still being read and leave the timer unfired.
      await reached;
      await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS);
      const res = await pending;
      expect(res.status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a 5xx counts as an outage against the breaker; junk and refusals do not", async () => {
    // Five junk runs: the breaker stays closed — every request still reaches the upstream.
    const junk = {
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () => new Response("<html>"),
    };
    const junkRun = appWith(junk);
    for (let i = 0; i < 5; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive failures on purpose
      await scanEvm(junkRun.app);
    }
    await scanEvm(junkRun.app);
    expect(junkRun.up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(6);

    // Five outages: the sixth request never leaves the gateway.
    const down = {
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () => new Response("down", { status: 503 }),
    };
    const downRun = appWith(down);
    for (let i = 0; i < 5; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- consecutive failures on purpose
      await scanEvm(downRun.app);
    }
    const before = downRun.up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`).length;
    await scanEvm(downRun.app);
    expect(downRun.up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(before);
  });

  it("answers 404 unsupported on a network no scanner covers, without an upstream call", async () => {
    const { app, up } = appWith({});
    const res = await app.request(riskScanPath(SEPOLIA), post(evmScan));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toStrictEqual({ error: "unsupported" });
    expect(up.callsTo(GOPLUS_API)).toHaveLength(0);
  });

  it("answers 404 unsupported when no scanner is configured, without an upstream call", async () => {
    const { app, up } = appWith({}, { scanners: [] });
    const res = await scanEvm(app);
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toStrictEqual({ error: "unsupported" });
    expect(up.callsTo(GOPLUS_API)).toHaveLength(0);
  });

  it("answers 404 unknown-network on a family the route does not serve", async () => {
    const { app } = appWith({});
    const res = await app.request(riskScanPath(SIGNET), post(evmScan));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toStrictEqual({ error: "unknown-network" });
  });

  it("answers 400 when the body's kind is not the network's family", async () => {
    const { app, up } = appWith({});
    const res = await app.request(riskScanPath(ETH), post(solanaScan));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toStrictEqual({ error: "invalid-request" });
    expect(up.callsTo(GOPLUS_API)).toHaveLength(0);
  });

  it("answers 400 on a malformed body and 413 on an oversized one", async () => {
    const { app, up } = appWith({});
    const bad = await app.request(riskScanPath(ETH), post({ kind: "evm", from: "0x0" }));
    expect(bad.status).toBe(400);
    const big = await app.request(
      riskScanPath(ETH),
      post({ ...evmScan, data: `0x${"ab".repeat(80 * 1024)}` }),
    );
    expect(big.status).toBe(413);
    expect(up.callsTo(GOPLUS_API)).toHaveLength(0);
  });

  it("bills 25 units of the goplus account per scan", async () => {
    const taken: Array<[string, number]> = [];
    const budget = {
      take: async (account: string, units: number) => {
        taken.push([account, units]);
        await Promise.resolve();
        return { ok: true } as const;
      },
    };
    const { app } = appWith(
      {
        [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
          Response.json(fixtureJson("goplus-evm-native-transfer")),
      },
      { budget },
    );
    await scanEvm(app);
    expect(taken).toStrictEqual([["goplus", 25]]);
  });

  it("a spent budget fails the scan over to 503", async () => {
    const budget = {
      take: async () => {
        await Promise.resolve();
        return { ok: false as const, retryAfterSeconds: 3600 };
      },
    };
    const { app, up } = appWith({}, { budget });
    const res = await scanEvm(app);
    expect(res.status).toBe(503);
    expect(up.callsTo(GOPLUS_API)).toHaveLength(0);
  });

  it("caches a verdict for the same client id and never across clients", async () => {
    const cache = memoryEdgeCache();
    const { app, up } = appWith(
      {
        [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
          Response.json(fixtureJson("goplus-evm-flagged-recipient")),
      },
      { cache },
    );
    const first = await scanEvm(app);
    expect(first.status).toBe(200);
    expect(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(1);
    const second = await scanEvm(app);
    expect(second.status).toBe(200);
    // The cache answered: no second upstream call, and the entry lives a minute.
    expect(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(1);
    expect(cache.ttls).toStrictEqual([60]);
    await expect(second.json()).resolves.toStrictEqual(await first.clone().json());

    const other = await app.request(
      riskScanPath(ETH),
      postAs(evmScan, "fedcba9876543210fedcba9876543210"),
    );
    expect(other.status).toBe(200);
    expect(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(2);
  });

  it("a corrupt cache entry is a miss", async () => {
    const cache = memoryEdgeCache();
    const { app, up } = appWith(
      {
        [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
          Response.json(fixtureJson("goplus-evm-native-transfer")),
      },
      { cache },
    );
    await scanEvm(app);
    expect(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(1);
    // Corrupt every entry: the next scan reads them as misses and re-scans upstream.
    for (const key of cache.data.keys()) {
      cache.data.set(
        key,
        JSON.stringify({
          provider: "evil",
          findings: [{ code: "malicious", classification: "x".repeat(500) }],
        }),
      );
    }
    const res = await scanEvm(app);
    expect(res.status).toBe(200);
    expect(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(2);
    await expect(res.json()).resolves.toStrictEqual({ provider: "goplus", findings: [] });
  });

  it("never caches a failure", async () => {
    const cache = memoryEdgeCache();
    const upstream: Record<string, Upstream> = {
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () => new Response("<html>"),
    };
    const { app, up } = appWith(upstream, { cache });
    const failed = await scanEvm(app);
    expect(failed.status).toBe(503);
    expect(cache.data.size).toBe(0);
    upstream[`${GOPLUS_API}/api/v1/transaction_simulation`] = () =>
      Response.json(fixtureJson("goplus-evm-native-transfer"));
    const res = await scanEvm(app);
    expect(res.status).toBe(200);
    expect(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`)).toHaveLength(2);
  });

  it("forwards no client identifier, address or origin upstream", async () => {
    const { app, up } = appWith({
      [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
        Response.json(fixtureJson("goplus-evm-native-transfer")),
    });
    await app.request(riskScanPath(ETH), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-client-id": CLIENT_ID,
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "203.0.113.7",
        origin: "https://evil.example",
        "user-agent": "evil-client",
      },
      body: JSON.stringify(evmScan),
    });
    const call = firstCall(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`));
    const sent = Object.keys(call.headers as Record<string, string>);
    expect(sent).toStrictEqual(["content-type"]);
    expect(call.url).not.toContain(CLIENT_ID);
  });

  it("caches the auth token across scans and refreshes it near expiry", async () => {
    let clock = 1_700_000_000_000;
    const tokenFetch = fakeFetch({
      [`${GOPLUS_API}/api/v1/token`]: () =>
        Response.json({ code: 1, result: { access_token: "tok", expires_in: 3600 } }),
    });
    const authed = goplusAuth({
      fetch: tokenFetch.fetch,
      appKey: "key",
      appSecret: "secret",
      now: () => clock,
    });
    const { app, up } = appWith(
      {
        [`${GOPLUS_API}/api/v1/transaction_simulation`]: () =>
          Response.json(fixtureJson("goplus-evm-native-transfer")),
      },
      { scanners: [scanner(authed)] },
    );
    // Two different bodies, so the second scan is no cache hit: both reach the upstream, one token.
    await scanEvm(app);
    await app.request(riskScanPath(ETH), post({ ...evmScan, value: "2" }));
    expect(tokenFetch.callsTo(`${GOPLUS_API}/api/v1/token`)).toHaveLength(1);
    const scan = firstCall(up.callsTo(`${GOPLUS_API}/api/v1/transaction_simulation`));
    expect((scan.headers as Record<string, string>)["authorization"]).toBe("Bearer tok");
    // The token request signs sha1(app_key ‖ time ‖ secret) and never leaks the secret elsewhere.
    const token = firstCall(tokenFetch.callsTo(`${GOPLUS_API}/api/v1/token`));
    const signed = JSON.parse(token.body) as { app_key: string; sign: string; time: number };
    expect(signed.app_key).toBe("key");
    expect(signed.sign).toBe("9f48e9fc84a269c7dc7bcef7019050b5e30e04be");
    expect(token.body).not.toBe(signed.sign);
    expect(JSON.stringify(signed)).not.toContain("secret");

    // Past expiry minus the 30 s margin: the next scan refreshes the token.
    clock += 3600 * 1000;
    await app.request(riskScanPath(ETH), post({ ...evmScan, value: "3" }));
    expect(tokenFetch.callsTo(`${GOPLUS_API}/api/v1/token`)).toHaveLength(2);
  });
});

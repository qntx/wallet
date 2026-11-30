/**
 * Workerd harness worker: the REAL gateway (createGateway) over the REAL ProviderBudgetObject
 * Durable Object and REAL rate-limit bindings, with every upstream pointed at an in-worker stub —
 * no real provider is ever contacted.
 *
 * Two extra controls:
 *
 * - `x-test-ip` is copied into `cf-connecting-ip` (local workerd overwrites it); the literal `none`
 *   deletes it, which the required client address rejects.
 * - `SCALE=small` swaps PRODUCTION_ACCOUNTS for tiny buckets so exhaustion is fast; `SCALE=cap` keeps
 *   production rates but shrinks every spend cap.
 * - `UPSTREAM_DELAY_MS` adds a fixed delay inside the stub upstream. Driver bypass routes: `GET
 *   /__stats`, `POST /__reset`.
 */
import { createGateway } from "../../src/app.ts";
import { ALCHEMY_COSTS, rpcCost } from "../../src/budget/costs.ts";
import type { ProviderBudgetObject } from "../../src/budget/durable.ts";
import type { BudgetNamespace } from "../../src/budget/leased.ts";
import { durableBudget } from "../../src/budget/leased.ts";
import type { Account } from "../../src/config/accounts.ts";
import { PRODUCTION_ACCOUNTS } from "../../src/config/accounts.ts";
import { CORS_ORIGINS } from "../../src/config/cors.ts";
import { PRODUCTION_NETWORKS } from "../../src/config/networks.ts";
import type { WorkerEnv } from "../../src/env.ts";
import { GOPLUS_PROVIDER, goplusScanner } from "../../src/providers/risk-goplus.ts";
import { PushObject as PushObjectBase } from "../../src/push/object.ts";
import { pushRuntimeFor } from "../../src/push/runtime.ts";
import type { EdgeCache, UpstreamAuthId } from "../../src/types.ts";
import { pushServiceFor } from "../../src/worker.ts";
import { upstreamAnswer } from "../upstream-stub.ts";

export { ProviderBudgetObject } from "../../src/budget/durable.ts";

type HarnessEnv = {
  readonly PROVIDER_BUDGET: DurableObjectNamespace<ProviderBudgetObject>;
  readonly PUSH: DurableObjectNamespace<PushObject>;
  readonly PUSH_LIMITER: RateLimit;
  readonly IP_LIMITER: RateLimit;
  readonly RPC_LIMITER: RateLimit;
  readonly DEFAULT_LIMITER: RateLimit;
  readonly SHARE_LIMITER: RateLimit;
  readonly SCALE?: string;
  readonly UPSTREAM_DELAY_MS?: string;
  readonly PUSH_SEAL_KEY?: string;
  readonly APNS_KEY?: string;
  readonly APNS_KEY_ID?: string;
  readonly APNS_TEAM_ID?: string;
  readonly APNS_TOPIC?: string;
  readonly ALCHEMY_NOTIFY_TOKEN?: string;
  readonly ALCHEMY_WEBHOOKS?: string;
};

/**
 * The real `PushObject` — its only change is that every outbound call (provider RPC, APNs, the
 * Alchemy dashboard) goes to the in-worker stub instead of the network. The protected
 * `upstreamFetch` seam exists precisely for this override; production code carries no test switch.
 */
export class PushObject extends PushObjectBase {
  #stub: typeof globalThis.fetch | undefined;

  protected override async upstreamFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the harness env is WorkerEnv plus test-only vars
    const delayMs = Number((this.env as unknown as HarnessEnv).UPSTREAM_DELAY_MS ?? "0");
    this.#stub ??= upstream(delayMs);
    return this.#stub(input, init);
  }
}

type LeaseStats = { calls: number; granted: number; refused: number };
const leaseStats = new Map<string, LeaseStats>();
type UpstreamStats = { calls: number; units: number };
const upstreamStats = new Map<string, UpstreamStats>();
/** Push-provider and watcher-management requests the driver asserts on via `/__stats`. */
type SeenRequest = {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly body: string;
};
const seenRequests: SeenRequest[] = [];

const leaseStat = (account: string): LeaseStats => {
  const existing = leaseStats.get(account);
  if (existing !== undefined) {
    return existing;
  }
  const created: LeaseStats = { calls: 0, granted: 0, refused: 0 };
  leaseStats.set(account, created);
  return created;
};
const upstreamStat = (account: string): UpstreamStats => {
  const existing = upstreamStats.get(account);
  if (existing !== undefined) {
    return existing;
  }
  const created: UpstreamStats = { calls: 0, units: 0 };
  upstreamStats.set(account, created);
  return created;
};

const resetStats = (): void => {
  leaseStats.clear();
  upstreamStats.clear();
  seenRequests.length = 0;
};

/** Wraps the real DO namespace, counting lease RPCs, granted units and refusals per account. */
const countingNamespace = (
  namespace: DurableObjectNamespace<ProviderBudgetObject>,
): BudgetNamespace => {
  const names = new Map<string, string>(); // object id hex → account
  return {
    idFromName: (name) => {
      const id = namespace.idFromName(name);
      names.set(id.toString(), name);
      return id;
    },
    get: (id) => {
      let stub: ReturnType<typeof namespace.get>;
      try {
        stub = namespace.get(id);
      } catch (error) {
        console.log(JSON.stringify({ event: "harness-get-threw", error: String(error) }));
        throw error;
      }
      const account = names.get(id.toString()) ?? "unknown";
      return {
        lease: async (windows, want, min) => {
          const stat = leaseStat(account);
          stat.calls += 1;
          try {
            const result = await stub.lease(windows, want, min);
            if (result.ok) {
              stat.granted += result.granted;
            } else {
              stat.refused += 1;
            }
            return result;
          } catch (error) {
            console.log(
              JSON.stringify({ event: "harness-lease-threw", account, error: String(error) }),
            );
            throw error;
          }
        },
      };
    },
  };
};

const json = (body: unknown): Response => Response.json(body);

type Gateway = ReturnType<typeof createGateway>;

type RpcCalls = { method: string } | ReadonlyArray<{ method: string }>;
const isCalls = (value: unknown): value is RpcCalls =>
  Array.isArray(value) || (typeof value === "object" && value !== null && "method" in value);

const oneReply = (call: unknown): unknown => ({
  jsonrpc: "2.0",
  id: typeof call === "object" && call !== null && "id" in call ? call.id : null,
  result: "0x1",
});

/** JSON-RPC POST → `{"jsonrpc":"2.0","id":<same>,"result":"0x1"}` (batch → array). */
const rpcReply = (parsed: unknown): Response =>
  json(Array.isArray(parsed) ? parsed.map(batchReply) : oneReply(parsed));

/**
 * The batch shape the push receipt verifier sends: `eth_getBlockByNumber` gets a head just below
 * the receipt's block (non-final, so the record keeps checking), `eth_getTransactionReceipt` a
 * synthesized success receipt echoing the requested hash — everything else keeps the echo "0x1".
 */
const batchReply = (call: unknown): unknown => {
  const entry =
    typeof call === "object" && call !== null
      ? (call as { id?: unknown; method?: string; params?: unknown[] })
      : {};
  const result =
    entry.method === "eth_getTransactionReceipt"
      ? {
          transactionHash: entry.params?.[0],
          status: "0x1",
          blockNumber: "0x64",
          from: "0x2222222222222222222222222222222222222222",
          to: "0x1111111111111111111111111111111111111111",
        }
      : entry.method === "eth_getBlockByNumber"
        ? { number: "0x63", hash: `0x${"f".repeat(64)}` }
        : "0x1";
  return { jsonrpc: "2.0", id: entry.id ?? null, result };
};

const TRON_BLOCK = {
  blockID: "a".repeat(64),
  block_header: { raw_data: { number: 1, timestamp: 1 } },
};

/** Upstream host → billing account (mirrors PRODUCTION_NETWORKS + code-built providers). */
const accountOf = (host: string): string | undefined => {
  if (host.endsWith("g.alchemy.com")) {
    return "alchemy";
  }
  switch (host) {
    case "lb.drpc.live":
      return "drpc";
    case "rpc.ankr.com":
      return "ankr";
    case "api.trongrid.io":
      return "trongrid";
    case "tron-mainnet.gateway.tatum.io":
      return "tatum";
    case "enterprise.blockstream.info":
      return "blockstream";
    case "pro-api.coingecko.com":
      return "coingecko";
    case "eth-api.lido.fi":
      return "lido";
    case "coins.llama.fi":
      return "defillama";
    case "api.jup.ag":
      return "jupiter";
    case "app.across.to":
      return "across";
    case "api.0x.org":
      return "0x";
    case "api.gopluslabs.io":
      return "goplus";
    // Staging EVM providers (request-priced): the push verifier's batches reach them.
    case "ethereum-sepolia-rpc.publicnode.com":
      return "publicnode";
    case "1rpc.io":
      return "1rpc";
    default:
      return undefined;
  }
};

/** Hosts the push service calls directly (no billing account): APNs, FCM, the Alchemy dashboard. */
const PUSH_HOSTS = new Set([
  "api.push.apple.com",
  "api.sandbox.push.apple.com",
  "fcm.googleapis.com",
  "oauth2.googleapis.com",
  "dashboard.alchemy.com",
]);

const sleep = async (ms: number): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
};

const upstream = (delayMs: number): typeof globalThis.fetch => {
  const fetchStub: typeof globalThis.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const host = url.hostname;
    const body = typeof init?.body === "string" ? init.body : "";
    if (PUSH_HOSTS.has(host)) {
      // APNs/FCM token endpoints and the dashboard PATCH: a 200 the senders/sync treat as success.
      seenRequests.push({ host, method: init?.method ?? "GET", path: url.pathname, body });
      if (seenRequests.length > 1000) {
        seenRequests.shift();
      }
      if (host === "oauth2.googleapis.com") {
        return json({ access_token: "harness-token", expires_in: 3600 });
      }
      return json({});
    }
    const account = accountOf(host);
    if (account === undefined) {
      throw new TypeError(`harness stub: no upstream for ${raw}`);
    }
    if (delayMs > 0) {
      await sleep(delayMs);
    }

    // JSON-RPC providers: the stub computes the same per-call cost the route billed.
    if (
      account === "alchemy" ||
      account === "drpc" ||
      account === "ankr" ||
      account === "publicnode" ||
      account === "1rpc"
    ) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = undefined;
      }
      const calls = isCalls(parsed) ? parsed : undefined;
      const units =
        calls === undefined
          ? 0
          : account === "alchemy"
            ? rpcCost(ALCHEMY_COSTS, calls)
            : Array.isArray(calls)
              ? calls.length
              : 1;
      const stat = upstreamStat(account);
      stat.calls += 1;
      stat.units += units;
      // Single calls go through the shared smoke stub (a real chain id, the genesis hash, a
      // defined result for everything else); batches keep the generic echo reply.
      return calls !== undefined && !Array.isArray(calls)
        ? upstreamAnswer({ url: raw, body })
        : rpcReply(parsed);
    }

    const stat = upstreamStat(account);
    stat.calls += 1;
    stat.units += 1;

    if (account === "trongrid" || account === "tatum") {
      if (url.pathname.startsWith("/v1/accounts/")) {
        return json({ success: true, data: [], meta: {} });
      }
      if (url.pathname.endsWith("/getnowblock")) {
        return json(TRON_BLOCK);
      }
      // /wallet/getchainparameters and every other proxied path — the smoke stub answers them.
      return upstreamAnswer({ url: raw, body });
    }
    if (account === "jupiter") {
      return json({
        inputMint: url.searchParams.get("inputMint"),
        outputMint: url.searchParams.get("outputMint"),
        inAmount: url.searchParams.get("amount"),
        outAmount: "999000",
        otherAmountThreshold: "990000",
        slippageBps: Number(url.searchParams.get("slippageBps") ?? "50"),
        swapInstruction: {
          programId: "11111111111111111111111111111111",
          accounts: [],
          data: "",
        },
        transactionVersion: 0,
      });
    }
    // across / 0x are not network providers — the shared stub has no answer for them.
    if (account === "across" || account === "0x") {
      return json({});
    }
    if (account === "goplus") {
      return json({
        code: 1,
        result: { is_simulated: true, flagged: [], suspicious_addresses: [] },
      });
    }
    // blockstream (genesis hash text) and the price providers — the smoke stub answers them.
    return upstreamAnswer({ url: raw, body });
  };
  return fetchStub;
};

/** `SCALE=small`: production cost models, tiny windows so exhaustion happens in seconds. */
const scaledAccounts = (): Readonly<Record<string, Account>> =>
  Object.fromEntries(
    Object.entries(PRODUCTION_ACCOUNTS).map(([id, account]) => [
      id,
      {
        ...account,
        rate: [{ units: id === "alchemy" ? 400 : 10, seconds: 5 }],
      },
    ]),
  );

/**
 * `SCALE=cap`: production rates and cost models, but every spend cap tiny — alchemy's day cap buys
 * exactly 100 eth_calls (26 CU each), every other account is spent after a handful.
 */
const cappedAccounts = (): Readonly<Record<string, Account>> =>
  Object.fromEntries(
    Object.entries(PRODUCTION_ACCOUNTS).map(([id, account]) => [
      id,
      {
        ...account,
        cap: id === "alchemy" ? { day: 2600, month: 26_000 } : { day: 10, month: 100 },
      },
    ]),
  );

const costsFor = (accounts: Readonly<Record<string, Account>>, id: string): Account["costs"] => {
  const account = accounts[id];
  if (account === undefined) {
    throw new Error(`missing ${id} account`);
  }
  return account.costs;
};

const accountsFor = (scale: string | undefined): Readonly<Record<string, Account>> => {
  if (scale === "small") {
    return scaledAccounts();
  }
  if (scale === "cap") {
    return cappedAccounts();
  }
  return PRODUCTION_ACCOUNTS;
};

const AUTH_IDS: ReadonlyArray<UpstreamAuthId> = [
  "alchemy",
  "drpc",
  "blockstream",
  "ankr",
  "trongrid",
  "tatum",
];

/** An EdgeCache on a plain Map, honouring each entry's TTL. */
const mapCache = (): EdgeCache => {
  const entries = new Map<string, { value: string; expiresAt: number }>();
  return {
    get: async (key) => {
      const entry = entries.get(key);
      await Promise.resolve();
      return entry !== undefined && entry.expiresAt > Date.now() ? entry.value : undefined;
    },
    put: async (key, value, ttlSeconds) => {
      entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
      await Promise.resolve();
    },
  };
};

let gateway: Gateway | undefined;

const gatewayFor = async (env: HarnessEnv): Promise<Gateway> => {
  if (gateway === undefined) {
    const accounts = accountsFor(env.SCALE);
    const stubFetch = upstream(Number(env.UPSTREAM_DELAY_MS ?? "0"));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the harness env is WorkerEnv plus test-only vars
    const workerEnv = env as unknown as WorkerEnv;
    const push = await pushServiceFor(
      workerEnv,
      await pushRuntimeFor(workerEnv, stubFetch, console.log),
    );
    gateway = createGateway({
      fetch: stubFetch,
      networks: PRODUCTION_NETWORKS,
      privateRelays: {},
      limiters: {
        ip: env.IP_LIMITER,
        rpc: env.RPC_LIMITER,
        default: env.DEFAULT_LIMITER,
        share: env.SHARE_LIMITER,
      },
      corsOrigins: CORS_ORIGINS.production,
      risk: {
        get: async () => {
          await Promise.resolve();
          return undefined;
        },
        put: async () => {
          await Promise.resolve();
        },
      },
      tokens: {
        get: async () => {
          await Promise.resolve();
          return undefined;
        },
        put: async () => {
          await Promise.resolve();
        },
      },
      tokenNetworks: new Set(PRODUCTION_NETWORKS.map((network) => network.id)),
      auth: Object.fromEntries(
        AUTH_IDS.map((id) => [
          id,
          async () => {
            await Promise.resolve();
            return {};
          },
        ]),
      ),
      accounts,
      budget: durableBudget(
        countingNamespace(env.PROVIDER_BUDGET),
        accounts,
        () => Date.now(),
        (line) => {
          console.log(line);
        },
      ),
      prices: {
        cache: mapCache(),
        // Enables the CoinGecko source so the eur/413 share math runs; the key is fake.
        coingecko: { apiKey: "harness-stub" },
      },
      nfts: { cache: mapCache() },
      riskScan: {
        cache: mapCache(),
        scanners: [
          goplusScanner({
            ...GOPLUS_PROVIDER,
            account: "goplus",
            costs: costsFor(accounts, "goplus"),
          }),
        ],
      },
      yields: { cache: mapCache() },
      jupiter: { apiKey: "harness-stub" },
      clientAddress: "required",
      // Same service the production worker builds; `undefined` when the push vars are absent.
      ...(push === undefined ? {} : { push }),
      log: (line) => {
        console.log(line);
      },
    });
  }
  return gateway;
};

export default {
  async fetch(request: Request, env: HarnessEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__stats") {
      return json({
        leases: Object.fromEntries(leaseStats),
        upstream: Object.fromEntries(upstreamStats),
        seen: seenRequests,
      });
    }
    if (url.pathname === "/__reset") {
      resetStats();
      return new Response("ok");
    }
    // Local workerd decides cf-connecting-ip itself; let the driver override it.
    const headers = new Headers(request.headers);
    const testIp = headers.get("x-test-ip");
    headers.delete("x-test-ip");
    if (testIp === null || testIp === "none") {
      headers.delete("cf-connecting-ip");
    } else {
      headers.set("cf-connecting-ip", testIp);
    }
    const forwarded = new Request(request, { headers });
    const app = await gatewayFor(env);
    return app.fetch(forwarded);
  },
} satisfies ExportedHandler<HarnessEnv>;

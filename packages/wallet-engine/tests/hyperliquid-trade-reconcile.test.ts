import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

/**
 * Unknown-outcome and response mapping for `trade.*`: an /exchange POST that times out, drops, or
 * 502s may have committed — orders are reconciled by polling `orderStatus` by cloid on the injected
 * clock (never re-posted), everything else is `{kind:"unknown"}`. The wire actions of every other
 * trade method are checked against the captured body.
 */
import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import type { ChainsApi } from "@qntx/wallet/chains";
import { sessions } from "@qntx/wallet/sessions";

import { createHyperliquidAgentRegistry } from "../src/apps/hyperliquid/agents.ts";
import { HyperliquidError } from "../src/apps/hyperliquid/errors.ts";
import type { HyperliquidOutcomeCorrection } from "../src/apps/hyperliquid/exchange.ts";
import { createHyperliquidProvider } from "../src/apps/hyperliquid/provider.ts";
import type {
  HyperliquidProvider,
  HyperliquidProviderInternals,
} from "../src/apps/hyperliquid/provider.ts";
import { createHyperliquidSocket } from "../src/apps/hyperliquid/socket.ts";
import type { AppSocket } from "../src/apps/hyperliquid/socket.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import type { AppStorage } from "../src/apps/types.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "correct horse battery staple";
const VERIFY = { kind: "password" as const, password: PASSWORD };
/** Agent limits generous enough for every fixture trade — the metering tests pin their own. */
const HL_LIMITS = {
  notional: "1000000000000",
  maxLeverage: 100,
  assets: [0, 1, 3, 4, 5, 7, 40, 42].map((asset) => ({ asset, size: "1000000" })),
};
const NOW = Date.now();
const DAY = 86_400_000;
const CLOID = "0x07070707070707070707070707070707";
const MASTER = "0x000000000000000000000000000000000000dead";

const fixture = (name: string): { response: unknown } =>
  JSON.parse(
    readFileSync(new URL(`fixtures/hyperliquid/testnet/${name}.json`, import.meta.url), "utf8"),
  ) as { response: unknown };

const MIDS = { BTC: "57957.5", ETH: "4000", "PURR/USDC": "0.5" };

/** A clearinghouse state carrying one short BTC position — close() reads szi. */
const STATE = {
  assetPositions: [
    {
      type: "oneWay",
      position: { coin: "BTC", szi: "-0.5", leverage: { type: "cross", value: 5 } },
    },
  ],
  marginSummary: { accountValue: "1" },
  crossMarginSummary: { accountValue: "1" },
  withdrawable: "1",
};

type Posted = { readonly endpoint: "info" | "exchange"; readonly body: Record<string, unknown> };

const manualTimer = () => {
  const queue: Array<{ at: number; fn: () => unknown; cancelled: boolean }> = [];
  /* Anchor to the real clock at construction — the kernel validates `expiresAfter` against its
     own wall clock inside a 15 s window, and module-load `NOW` falls behind it as earlier tests
     consume real time. */
  const timers = {
    time: Date.now(),
    now: () => timers.time,
    setTimer: (ms: number, fn: () => unknown) => {
      const entry = { at: timers.time + ms, fn, cancelled: false };
      queue.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    /** Advance to the next pending timer and fire everything now due. */
    step: (): boolean => {
      const [next] = queue.filter((entry) => !entry.cancelled).toSorted((a, b) => a.at - b.at);
      if (next === undefined) {
        return false;
      }
      timers.time = Math.max(timers.time, next.at);
      for (const entry of queue.filter(
        (candidate) => !candidate.cancelled && candidate.at <= timers.time,
      )) {
        entry.cancelled = true;
        entry.fn();
      }
      return true;
    },
  };
  return timers;
};

type Timers = ReturnType<typeof manualTimer>;

/** Drive a promise to settlement by pumping manual timers and microtasks. */
const drive = async <T>(timers: Timers, promise: Promise<T>): Promise<T> => {
  let settled = false;
  const outcome = promise
    .then((v) => {
      settled = true;
      return v;
    })
    .catch((error_: unknown) => {
      settled = true;
      throw error_;
    });
  for (let i = 0; i < 10_000; i += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the pump must tick between timer steps.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    if (!timers.step()) {
      /* Nothing is due on the manual clock, so the call waits on real work — the kernel signing
         in its worker. Give it real time instead of spinning through the iteration budget. */
      // oxlint-disable-next-line eslint/no-await-in-loop -- the pump must tick between timer steps.
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
    }
    if (settled) {
      break;
    }
  }
  if (!settled) {
    throw new Error("the call never settled");
  }
  return outcome;
};

/** Step the manual timers like `drive` until `reached` holds — mid-call, before it settles. */
const stepUntil = async (timers: Timers, reached: () => boolean): Promise<void> => {
  for (let i = 0; i < 10_000; i += 1) {
    if (reached()) {
      return;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- the pump must tick between steps.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    if (!timers.step()) {
      /* As in `drive`: nothing is due on the manual clock, so the call waits on the kernel signing
         in its worker — give it real time instead of spinning through the iteration budget. */
      // oxlint-disable-next-line eslint/no-await-in-loop -- the pump must tick between steps.
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
    }
  }
  throw new Error("the awaited point was never reached");
};

type InfoAnswers = (body: Record<string, unknown>) => unknown;

const serve = (
  posted: Posted[],
  timers: Timers,
  answers: {
    readonly info?: InfoAnswers;
    readonly exchange?: (body: Record<string, unknown>) => unknown;
    readonly exchangeResponse?: Response;
  },
) => {
  const produce = async (
    endpoint: "info" | "exchange",
    body: Record<string, unknown>,
  ): Promise<Response> => {
    const headers = { date: new Date(timers.time).toUTCString() };
    if (endpoint === "exchange") {
      if (answers.exchangeResponse !== undefined) {
        return new Response(answers.exchangeResponse.body, {
          status: answers.exchangeResponse.status,
          headers,
        });
      }
      return Response.json(
        (await answers.exchange?.(body)) ?? {
          status: "ok",
          response: { type: "order", data: { statuses: [{ resting: { oid: 7 } }] } },
        },
        { headers },
      );
    }
    const override = await answers.info?.(body);
    const response =
      override === undefined
        ? body["type"] === "metaAndAssetCtxs"
          ? fixture("metaAndAssetCtxs").response
          : body["type"] === "spotMetaAndAssetCtxs"
            ? fixture("spotMetaAndAssetCtxs").response
            : body["type"] === "allMids"
              ? MIDS
              : body["type"] === "frontendOpenOrders"
                ? []
                : body["type"] === "orderStatus"
                  ? { status: "unknownOid" }
                  : {}
        : override;
    return Response.json(response, { headers });
  };
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const endpoint = String(url).endsWith("/exchange") ? "exchange" : "info";
    posted.push({ endpoint, body });
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          reject(new DOMException("aborted", "AbortError"));
        },
        { once: true },
      );
      void produce(endpoint, body).then(resolve).catch(reject);
    });
  };
  return fetch;
};

let shared: { wallet: Wallet; walletId: string } | undefined;

const nodeWallet = async (): Promise<{ wallet: Wallet; walletId: string }> => {
  if (shared === undefined) {
    const wallet = await createNodeWallet({
      verifyEvent,
      passkey: {
        rpId: "qntx.test",
        rpName: "qntx",
        walletSalt: "qntx/wallet",
        backupSalt: "qntx/backup",
        vaultSalt: "qntx/vault",
      },
      autoLock: { platform: "web", idleMinutes: 15 },
      authenticator: createSoftwarePasskey(new Uint8Array(32).fill(11)),
      kernelUrl: KERNEL_URL,
    });
    const { walletId } = await wallet.wallets.importMnemonic({
      mnemonic: MNEMONIC,
      factor: { kind: "password", password: PASSWORD },
    });
    shared = { wallet, walletId };
  }
  return shared;
};

class FakeSocket implements AppSocket {
  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  push(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  frames(method: string): unknown[] {
    return this.sent
      .map((f) => JSON.parse(f) as { method?: string; subscription?: unknown })
      .filter((f) => f.method === method)
      .map((f) => f.subscription);
  }
}

const rig = async (
  posted: Posted[],
  timers: Timers,
  answers: Parameters<typeof serve>[2] = {},
  extra: {
    readonly random?: (length: number) => Uint8Array;
    readonly sockets?: FakeSocket[];
    readonly storage?: AppStorage;
    readonly network?: "Mainnet" | "Testnet";
  } = {},
): Promise<{
  provider: Omit<HyperliquidProvider, "approveBuilder"> & HyperliquidProviderInternals;
  signCalls: () => number;
  wallet: Wallet;
  walletId: string;
}> => {
  const { wallet, walletId } = await nodeWallet();
  const api = sessions(wallet);
  let signCalls = 0;
  const { sign } = api;
  (api as { sign: typeof sign }).sign = async (params) => {
    signCalls += 1;
    return sign(params);
  };
  let seed = 7;
  const random = extra.random ?? ((length: number) => new Uint8Array(length).fill(seed++));
  const store = createMemoryEngineStore();
  const provider = createHyperliquidProvider({
    storage: extra.storage ?? createAppStorage("hyperliquid", () => store),
    network: extra.network ?? "Testnet",
    fetch: serve(posted, timers, answers),
    now: timers.now,
    setTimer: timers.setTimer,
    wallet,
    account: async (params: Parameters<ChainsApi["account"]>[0]) => chains(wallet).account(params),
    random,
    logger: { warn: () => undefined },
    ...(extra.sockets === undefined
      ? {}
      : {
          socket: createHyperliquidSocket({
            network: "Testnet",
            socket: () => {
              const s = new FakeSocket();
              extra.sockets?.push(s);
              return s;
            },
            setTimer: timers.setTimer,
            random,
          }),
        }),
  });
  return { provider, signCalls: () => signCalls, wallet, walletId };
};

/** A macrotask flushes every queued microtask — owner resolution, SDK chains, fetches. */
const tick = async (): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve);
  });
};

/** Step the manual timers and flush the async work one poll round at a time. */
const pump = async (timers: Timers, steps = 1): Promise<void> => {
  for (let i = 0; i < steps; i += 1) {
    timers.step();
    // oxlint-disable-next-line eslint/no-await-in-loop -- the pump must tick between steps.
    await tick();
  }
};

let agentAddress: string | undefined;

const enable = async (
  provider: Omit<HyperliquidProvider, "approveBuilder"> & HyperliquidProviderInternals,
  wallet: Wallet,
  walletId: string,
): Promise<{ address: string; group: { walletId: string; groupIndex: number } }> => {
  agentAddress ??= await sessions(wallet).create({
    scheme: "hyperliquid-l1-agent",
    limits: HL_LIMITS,
    verify: VERIFY,
    owner: { walletId, groupIndex: 0 },
    scope: "Testnet",
    name: "reconcile",
    validUntil: NOW + DAY,
  });
  /* The agent is shared across tests; a lock+unlock in one clears its opened mark, so a cached
     address must be re-opened (idempotent on a session just created). */
  await sessions(wallet).open(agentAddress, VERIFY);
  await provider.agents.refresh();
  provider.agents.markEnabled(agentAddress);
  return { address: agentAddress, group: { walletId, groupIndex: 0 } };
};

const ORDER = {
  coin: "BTC",
  side: "buy" as const,
  size: "0.05",
  order: { kind: "limit" as const, price: "58000" },
};

const errorFact = async (
  promise: Promise<unknown>,
): Promise<{ readonly category: string; readonly message: string }> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HyperliquidError) {
      return { category: error.category, message: error.message };
    }
    throw error;
  }
  throw new Error("expected rejection");
};

const category = async (promise: Promise<unknown>): Promise<string> => {
  const fact = await errorFact(promise);
  return fact.category;
};

const isOrderStatusPost = (entry: Posted): boolean =>
  entry.endpoint === "info" && entry.body["type"] === "orderStatus";

const exchangeCount = (posted: Posted[]): number =>
  posted.filter((entry) => entry.endpoint === "exchange").length;

/** An info answer that serves `value` only for `type` — keeps conditionals out of test bodies. */
const whenType = (type: string, value: unknown): InfoAnswers => {
  return (body) => (body["type"] === type ? value : undefined);
};

/** OrderStatus stays unknownOid until `exists` — the endpoint catching up after the call. */
const orderStatusAfter = (exists: () => boolean, found: unknown): InfoAnswers => {
  return (body) => (body["type"] === "orderStatus" && exists() ? found : undefined);
};

/** An info answer that throws for `type` — orderStatus polling failures. */
const throwOnType = (type: string, error: unknown): InfoAnswers => {
  return (body) => {
    if (body["type"] === type) {
      throw error;
    }
    return undefined;
  };
};

const resting = {
  oid: 424242,
  coin: "BTC",
  side: "B",
  origSz: "0.05",
  sz: "0.05",
  limitPx: "58000",
  reduceOnly: false,
  isTrigger: false,
  tif: "Gtc",
  cloid: CLOID,
};

const orderFound = (status: string, order: Record<string, unknown> = {}): unknown => ({
  status: "order",
  order: {
    order: { ...resting, ...order },
    status,
    statusTimestamp: NOW,
  },
});

const venueReads =
  (statuses: ReadonlyMap<unknown, unknown>, venue: Record<string, unknown> = {}): InfoAnswers =>
  (body) =>
    body["type"] === "orderStatus" ? statuses.get(body["oid"]) : venue[String(body["type"])];

const writeFault =
  (
    commit: AppStorage["compareExchange"],
    fault: "lost" | "conflict" | "unwritable",
  ): AppStorage["compareExchange"] =>
  async (group, name, expected, next) => {
    if (expected === next) {
      return commit(group, name, expected, next);
    }
    if (fault === "conflict") {
      return false;
    }
    if (fault === "lost") {
      await commit(group, name, expected, next);
    }
    throw new Error("storage failed");
  };

const lockOnCommit =
  (commit: AppStorage["compareExchange"], wallet: Wallet): AppStorage["compareExchange"] =>
  async (owner, name, before, after) => {
    const won = await commit(owner, name, before, after);
    if (after !== undefined && before === undefined) {
      await wallet.vault.lock();
    }
    return won;
  };

const interrupted = () => {
  let accept: () => void;
  const accepted = new Promise<void>((resolve) => {
    accept = resolve;
  });
  return {
    accepted,
    exchange: async () => {
      accept();
      return new Promise<never>(() => {});
    },
  };
};

function* traces(prefix = ""): Generator<string> {
  yield prefix;
  if (prefix.length < 4) {
    for (const event of "psdrwl") {
      yield* traces(prefix + event);
    }
  }
  if (prefix.length === 0) {
    let state = 649;
    for (let run = 0; run < 32; run += 1) {
      let events = "ps";
      for (let i = 0; i < 20; i += 1) {
        state = (state * 48271) % 2147483647;
        events += "psdrwl"[state % 6];
      }
      yield events;
    }
  }
}

/** Independent venue book. A dropped response does not change the book or make a trade repeatable. */
const exerciseTraces = async (modify: boolean) => {
  const timers = manualTimer();
  const posted: Posted[] = [];
  const statuses = new Map<unknown, unknown>();
  const open: unknown[] = [];
  const coin = "BTC";
  const fills = [{ coin, side: "B", oid: 51, tid: 1, sz: "0.02" }];
  const info = venueReads(statuses, {
    frontendOpenOrders: open,
    historicalOrders: [],
    userFills: fills,
  });
  let store = createMemoryEngineStore();
  const storage = createAppStorage("hyperliquid", () => store);
  let post = interrupted();
  let seed = 7;
  const sender = await rig(
    posted,
    timers,
    { info, exchange: async () => post.exchange() },
    { storage, random: (n) => new Uint8Array(n).fill(seed++) },
  );
  const { group } = await enable(sender.provider, sender.wallet, sender.walletId);
  const reader = await rig(posted, timers, { info }, { storage });
  let submissions = 0;
  const child = (oid: number, price: string, orderType: string) =>
    orderFound("open", {
      oid,
      side: "A",
      reduceOnly: true,
      isTrigger: true,
      triggerPx: price,
      limitPx: price,
      orderType,
      cloid: `0x${oid.toString().padStart(2, "0").repeat(16)}`,
    });
  const revision = { ...resting, oid: 51, sz: "0.03", timestamp: timers.time };
  const expected = modify
    ? [{ kind: "resting", oid: 51, filledSz: "0.02" }]
    : [
        { kind: "filled", oid: 424242, totalSz: "0.05" },
        { kind: "resting", oid: 8 },
        { kind: "resting", oid: 9 },
      ];
  const run = async (trace: string) => {
    const collections = new Map<string, Map<string, Uint8Array>>();
    store = createMemoryEngineStore({ collections });
    seed = 7;
    statuses.clear();
    open.length = 0;
    statuses.set(50, orderFound("open", { oid: 50, limitPx: "57000" }));
    let prepared = false;
    let submitted = false;
    let late = false;
    let switched = false;
    let consumed = false;
    let sending: Promise<unknown> | undefined;
    const drop = async () => {
      sender.provider.reset();
      await sending;
      sending = undefined;
    };
    const read = async () => {
      const result = await reader.provider.trade.recover(
        switched ? { ...group, groupIndex: 1 } : group,
      );
      const visible = submitted && !switched && !consumed;
      const outcomes = late ? expected : expected.map(() => ({ kind: "unknown" }));
      expect({ trace, outcomes: result.map((row) => row.outcome) }).toMatchObject({
        trace,
        outcomes: visible ? outcomes : [],
      });
      if (visible && late) {
        consumed = true;
      }
    };
    const step = async (event: string) => {
      switch (event) {
        case "p":
          prepared = !switched && !submitted;
          break;
        case "s":
          if (!prepared) {
            break;
          }
          post = interrupted();
          sending = modify
            ? sender.provider.trade.modify(group, { ...ORDER, oid: 50 })
            : sender.provider.trade.place(group, {
                ...ORDER,
                takeProfit: { triggerPx: "60000", price: "60000" },
                stopLoss: { triggerPx: "54000", price: "54000" },
              });
          await post.accepted;
          submissions += 1;
          submitted = true;
          prepared = false;
          break;

        case "d":
          await drop();
          break;
        case "r":
          await drop();
          prepared = false;
          reader.provider.reset();
          await store.close();
          store = createMemoryEngineStore({ collections });
          await read();
          break;
        case "w":
          switched = !switched;
          prepared = false;
          await read();
          break;
        case "l":
          if (submitted) {
            late = true;
            statuses.set(CLOID, orderFound("filled", { sz: "0" }));
            statuses.set(`0x${"08".repeat(16)}`, child(8, "60000", "Take Profit Market"));
            statuses.set(`0x${"09".repeat(16)}`, child(9, "54000", "Stop Market"));
            open.push(revision);
            statuses.set(51, orderFound("open", revision));
          }
          await read();
          break;
        default:
          throw new Error("unexpected model event");
      }
    };
    for (const event of trace) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each trace is an ordered event sequence.
      await step(event);
    }
    await drop();
    switched = false;
    await read();
    await store.close();
  };
  for (const trace of traces()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- isolate one durable backing per trace.
    await run(trace);
  }
  sender.provider.close();
  reader.provider.close();
  return {
    submissions,
    posts: exchangeCount(posted),
    signatures: sender.signCalls(),
    timer: timers.step(),
  };
};

describe("hyperliquid trade — unknown POST outcomes", () => {
  it.each([false, true])(
    "models prepare/submit/drop/restart/switch/late through depth four and 32 longer traces (modify=%s)",
    async (modify) => {
      const result = await exerciseTraces(modify);
      expect(result.submissions).toBeGreaterThan(32);
      expect(result.posts).toBe(result.submissions);
      expect(result.timer).toBe(false);
      expect(result.signatures).toBe(result.submissions);
    },
    30_000,
  );

  // @spec WE-HL-ORDER-RECOVERY
  it("recovers_placed_and_modified_orders_without_replay", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const collections = new Map<string, Map<string, Uint8Array>>();
    let seed = 7;
    const random = (n: number) => new Uint8Array(n).fill(seed++);
    const statuses = new Map<unknown, unknown>();
    const history: unknown[] = [];
    const fills: unknown[] = [];
    const venue: Record<string, unknown> = { historicalOrders: history, userFills: fills };
    const restart = async () => {
      const store = createMemoryEngineStore({ collections });
      const storage = createAppStorage("hyperliquid", () => store);
      const { accepted, exchange } = interrupted();
      const host = await rig(
        posted,
        timers,
        { info: venueReads(statuses, venue), exchange },
        { storage, random },
      );
      return {
        ...host,
        accepted,
        storage,
        stop: async () => {
          host.provider.close();
          await store.close();
        },
      };
    };
    const first = await restart();
    const { group } = await enable(first.provider, first.wallet, first.walletId);
    const placing = first.provider.trade.place(group, ORDER);
    await first.accepted;
    expect(posted.find((p) => p.endpoint === "exchange")?.body["action"]).toMatchObject({
      orders: [{ c: CLOID }],
    });
    await expect(first.storage.list(group)).resolves.toHaveLength(1);
    await first.stop();
    await placing;
    const second = await restart();
    const other = await rig(posted, timers, {}, { storage: second.storage, network: "Mainnet" });
    await expect(other.provider.trade.recover(group)).resolves.toStrictEqual([]);
    await expect(second.provider.trade.recover({ ...group, groupIndex: 1 })).resolves.toStrictEqual(
      [],
    );
    other.provider.close();
    const pending = await second.provider.trade.recover(group);
    expect(pending).toMatchObject([
      {
        id: expect.stringMatching(/^(0x)?[a-f0-9]{32}$/u),
        leg: 0,
        kind: "place",
        cloid: CLOID,
        outcome: { kind: "unknown" },
      },
    ]);
    const mismatch = async (change: Record<string, unknown>) => {
      statuses.set(CLOID, orderFound("filled", { sz: "0", ...change }));
      await expect(second.provider.trade.recover(group)).resolves.toStrictEqual(pending);
    };
    await mismatch({ side: "A" });
    await mismatch({ coin: "ETH" });
    await mismatch({ cloid: null });
    await mismatch({ limitPx: "58001" });
    await mismatch({ origSz: "0.051" });
    await mismatch({ reduceOnly: true });
    await mismatch({ tif: "Ioc" });
    await mismatch({ owner: MASTER });
    await mismatch({ isTrigger: true });
    statuses.set(CLOID, orderFound("open", { sz: "0.0" }));
    await expect(second.provider.trade.recover(group)).resolves.toStrictEqual(pending);
    const concurrent = await restart();
    await expect(concurrent.provider.trade.recover(group)).resolves.toStrictEqual(pending);
    statuses.set(CLOID, orderFound("filled", { sz: "0" }));
    const rivals = await Promise.all([
      second.provider.trade.recover(group),
      concurrent.provider.trade.recover(group),
    ]);
    await concurrent.stop();
    expect(rivals.flat()).toMatchObject([
      {
        id: pending[0]?.id,
        cloid: CLOID,
        outcome: { kind: "filled", oid: 424242, totalSz: "0.05" },
      },
    ]);
    await expect(second.provider.trade.recover(group)).resolves.toStrictEqual([]);
    expect(exchangeCount(posted)).toBe(1);
    expect(second.signCalls()).toBe(0);

    await enable(second.provider, second.wallet, second.walletId);
    const old = "0x11111111111111111111111111111111";
    statuses.set(old, orderFound("open", { oid: 10, cloid: old, timestamp: timers.time - 1000 }));
    const modifying = second.provider.trade.modify(group, { ...ORDER, oid: old, size: "0.1" });
    await second.accepted;
    expect(posted.filter((p) => p.endpoint === "exchange")[1]?.body["action"]).toMatchObject({
      oid: 10,
      order: { c: old, s: "0.1" },
    });
    await second.stop();
    await modifying;
    const third = await restart();
    statuses.set(old, orderFound("canceled", { oid: 10, cloid: old }));
    await enable(third.provider, third.wallet, third.walletId);
    await expect(
      category(third.provider.trade.cancel(group, [{ coin: "BTC", oid: 10 }])),
    ).resolves.toBe("busy");
    const prior = await third.provider.trade.recover(group);
    expect(prior).toMatchObject([
      { kind: "modify", originalOid: 10, cloid: old, outcome: { kind: "unknown" } },
    ]);
    const revision = {
      ...resting,
      oid: 11,
      cloid: old,
      origSz: "0.10",
      sz: "0",
      timestamp: timers.time,
    };
    // Reverting a recent price/size change can match an older revision inside the skew window.
    const earlier = { ...revision, oid: 9, timestamp: timers.time - 2000, sz: "0.1" };
    history.push({ order: earlier, status: "canceled" });
    statuses.set(9, orderFound("canceled", earlier));
    await expect(third.provider.trade.recover(group)).resolves.toStrictEqual(prior);
    history.push({ order: revision, status: "filled" });
    statuses.set(11, orderFound("filled", revision));
    fills.push({ coin: "BTC", side: "B", oid: 10, tid: 1, sz: "0.1" });
    await expect(third.provider.trade.recover(group)).resolves.toStrictEqual(prior);
    const fill = { coin: "BTC", side: "B", oid: 11, tid: 2, sz: "0.07" };
    fills.push(fill, fill, { ...fill, tid: 1, sz: "0.03" });
    history.push({ order: { ...revision, oid: 12 }, status: "filled" });
    await expect(third.provider.trade.recover(group)).resolves.toStrictEqual(prior);
    history.pop();
    venue["frontendOpenOrders"] = [{ ...revision, limitPx: "57000" }];
    await expect(third.provider.trade.recover(group)).resolves.toStrictEqual(prior);
    venue["frontendOpenOrders"] = [];
    await expect(third.provider.trade.recover(group)).resolves.toMatchObject([
      {
        id: prior[0]?.id,
        originalOid: 10,
        cloid: old,
        outcome: { kind: "filled", oid: 11, totalSz: "0.1" },
      },
    ]);
    expect(exchangeCount(posted)).toBe(2);
    expect(third.signCalls()).toBe(0);

    const cancelling = third.provider.trade.cancel(group, [{ coin: "BTC", oid: 33 }]);
    await third.accepted;
    await third.stop();
    await cancelling;
    const fourth = await restart();
    fills.push({ ...fill, oid: 33, sz: "0.01" });
    const cancel = await fourth.provider.trade.recover(group);
    expect(cancel).toMatchObject([
      { kind: "cancel", originalOid: 33, outcome: { kind: "unknown" } },
    ]);
    statuses.set(33, orderFound("filled", { oid: 33, sz: "0" }));
    await expect(fourth.provider.trade.recover(group)).resolves.toStrictEqual(cancel);
    statuses.set(33, orderFound("canceled", { oid: 32, sz: "0.04" }));
    await expect(fourth.provider.trade.recover(group)).resolves.toStrictEqual(cancel);
    statuses.set(33, orderFound("canceled", { oid: 33, sz: "0.04" }));
    await expect(fourth.provider.trade.recover(group)).resolves.toMatchObject([
      { originalOid: 33, outcome: { kind: "cancelled" } },
    ]);
    await expect(fourth.provider.trade.recover(group)).resolves.toStrictEqual([]);
    expect(exchangeCount(posted)).toBe(3);
    expect(fourth.signCalls()).toBe(0);
    await fourth.stop();
    expect(timers.step()).toBe(false);
    const failing = await restart();
    await enable(failing.provider, failing.wallet, failing.walletId);
    const { storage } = failing;
    const { compareExchange } = storage;
    const attempt = async () => category(failing.provider.trade.place(group, ORDER));
    Object.assign(storage, { compareExchange: writeFault(compareExchange, "conflict") });
    await expect(attempt()).resolves.toBe("busy");
    Object.assign(storage, { compareExchange: writeFault(compareExchange, "unwritable") });
    await expect(attempt()).resolves.toBe("unavailable");
    Object.assign(storage, { compareExchange: writeFault(compareExchange, "lost") });
    await expect(attempt()).resolves.toBe("unavailable");
    expect(failing.signCalls()).toBe(3);
    const [name] = await storage.list(group);
    expect(name).toBeDefined();
    const bytes = await storage.get(group, name!);
    expect(new TextDecoder().decode(bytes)).not.toMatch(/signature|action/iu);
    Object.assign(storage, { compareExchange });
    const impossible = new TextDecoder()
      .decode(bytes)
      .replace('"legs":[{', '"legs":[{"evidence":{"oid":10,"status":"open","remaining":"1"},');
    await storage.put(group, name!, new TextEncoder().encode(impossible));
    await expect(category(failing.provider.trade.recover(group))).resolves.toBe("unavailable");
    await expect(storage.get(group, name!)).resolves.toStrictEqual(
      new TextEncoder().encode(impossible),
    );
    await storage.put(group, name!, new TextEncoder().encode('{"format":1,"legs":[]}'));
    await expect(attempt()).resolves.toBe("unavailable");
    await expect(category(failing.provider.trade.recover(group))).resolves.toBe("unavailable");
    expect(failing.signCalls()).toBe(3);
    expect(exchangeCount(posted)).toBe(3);
    await failing.stop();
  });

  it("a lock after persistence spends the signature but prevents the POST", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const store = createMemoryEngineStore();
    const storage = createAppStorage("hyperliquid", () => store);
    const { provider, wallet, walletId, signCalls } = await rig(posted, timers, {}, { storage });
    const { group } = await enable(provider, wallet, walletId);
    Object.assign(storage, { compareExchange: lockOnCommit(storage.compareExchange, wallet) });
    await expect(category(provider.trade.place(group, ORDER))).resolves.toBe("unlock-required");
    await expect(category(provider.trade.recover(group))).resolves.toBe("unlock-required");
    expect(signCalls()).toBe(1);
    expect(exchangeCount(posted)).toBe(0);
    await wallet.vault.unlock(VERIFY);
    await expect(provider.trade.recover(group)).resolves.toMatchObject([
      { cloid: CLOID, outcome: { kind: "unknown" } },
    ]);
    provider.close();
  });

  it("keeps leading zeros in placement cloids on recovery", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const statuses = new Map<unknown, unknown>();
    const post = interrupted();
    const { provider, wallet, walletId } = await rig(
      posted,
      timers,
      { info: venueReads(statuses), exchange: post.exchange },
      { random: (length) => new Uint8Array(length) },
    );
    const { group } = await enable(provider, wallet, walletId);
    const placing = provider.trade.place(group, ORDER);
    await post.accepted;
    provider.reset();
    await placing;
    const cloid = `0x${"0".repeat(32)}`;
    statuses.set(cloid, orderFound("filled", { cloid, sz: "0" }));
    await expect(provider.trade.recover(group)).resolves.toMatchObject([
      { cloid, outcome: { kind: "filled", totalSz: "0.05" } },
    ]);
    expect(exchangeCount(posted)).toBe(1);
    provider.close();
  });

  it("recovers a reduce-only close at the rounded IOC cap", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const statuses = new Map<unknown, unknown>();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      info: venueReads(statuses, { clearinghouseState: STATE }),
      exchange: () => {
        throw new Error("lost");
      },
    });
    const { group } = await enable(provider, wallet, walletId);
    await drive(timers, provider.trade.close(group, { coin: "BTC", slippageBps: 100 }));
    provider.reset();
    statuses.set(
      CLOID,
      orderFound("filled", {
        limitPx: "58537",
        tif: "Ioc",
        origSz: "0.5",
        sz: "0",
        reduceOnly: true,
      }),
    );
    await expect(provider.trade.recover(group)).resolves.toMatchObject([
      { cloid: CLOID, outcome: { kind: "filled", totalSz: "0.5" } },
    ]);
    expect(exchangeCount(posted)).toBe(1);
    provider.close();
  });

  it("a dropped post is never retried; the cloid reconciles to its real outcome", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("connection reset");
      },
      info: whenType("orderStatus", orderFound("filled", { sz: "0" })),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(exchangeCount(posted)).toBe(1);
    expect(result.outcomes).toStrictEqual([
      { kind: "filled", oid: 424242, cloid: CLOID, totalSz: "0.05" },
    ]);
    const orderStatusCalls = posted.filter(isOrderStatusPost);
    expect(orderStatusCalls).toHaveLength(1);
    expect(orderStatusCalls[0]?.body["oid"]).toBe(CLOID);
  });

  it("a timeout reconciles to resting, and a rejected status maps its reason", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      // Never answers: the transport's own 10 s deadline fires the abort.
      exchange: async () => new Promise<never>(() => {}),
      info: whenType("orderStatus", orderFound("perpMarginRejected")),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(exchangeCount(posted)).toBe(1);
    expect(result.outcomes).toStrictEqual([
      {
        kind: "rejected",
        cloid: CLOID,
        reason: "margin",
        message: "perpMarginRejected",
      },
    ]);
  });

  it("a 502 reconciles to unknown — unknownOid can never prove the order was not placed", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchangeResponse: new Response("bad gateway", { status: 502 }),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(exchangeCount(posted)).toBe(1);
    expect(result.outcomes).toStrictEqual([{ kind: "unknown", cloid: CLOID }]);
    // expiresAfter + 5 s skew + 2 s slack — the last poll is past now+22 s.
    expect(timers.time).toBeGreaterThan(NOW + 22_000);
  });

  it("a status first answering in the deadline's last seconds still reconciles", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("connection reset");
      },
      /* The endpoint catches up only at now+20 s — inside the last 10 s of the 22 s window. */
      info: orderStatusAfter(() => timers.time >= NOW + 20_000, orderFound("filled", { sz: "0" })),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(result.outcomes).toStrictEqual([
      { kind: "filled", oid: 424242, cloid: CLOID, totalSz: "0.05" },
    ]);
  });

  it("orderStatus failures until the deadline leave the outcome unknown", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("connection reset");
      },
      info: throwOnType("orderStatus", new Error("info down")),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(result.outcomes).toStrictEqual([{ kind: "unknown", cloid: CLOID }]);
    expect(timers.time).toBeGreaterThan(NOW + 22_000);
  });

  it("a found open order reconciles to resting", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("connection reset");
      },
      info: whenType("orderStatus", orderFound("open")),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(result.outcomes).toStrictEqual([{ kind: "resting", oid: 424242, cloid: CLOID }]);
  });

  it("an open order that already filled in part reports its filled size", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("connection reset");
      },
      info: whenType("orderStatus", orderFound("open", { sz: "0.02" })),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(result.outcomes).toStrictEqual([
      { kind: "resting", oid: 424242, cloid: CLOID, filledSz: "0.03" },
    ]);
  });

  it("a terminal status with a partial fill reports the filled size, not a rejection", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("connection reset");
      },
      info: whenType("orderStatus", orderFound("canceled", { sz: "0.04" })),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(result.outcomes).toStrictEqual([
      { kind: "filled", oid: 424242, cloid: CLOID, totalSz: "0.01" },
    ]);
  });

  const originals =
    (first: string): InfoAnswers =>
    (body) =>
      body["type"] === "orderStatus"
        ? orderFound("open", { cloid: body["oid"], oid: body["oid"] === first ? 41 : 42 })
        : undefined;

  it("a lost batchModify stays unknown without evidence of replacement", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const first = "0x44444444444444444444444444444444";
    const second = "0x55555555555555555555555555555555";
    const { provider, wallet, walletId } = await rig(posted, timers, {
      info: originals(first),
      exchange: () => {
        throw new Error("connection reset");
      },
    });
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    const result = await drive(
      timers,
      provider.trade.batchModify(group, [
        { oid: first, ...ORDER },
        { oid: second, ...ORDER },
      ]),
    );

    expect(result).toStrictEqual([
      { kind: "unknown", cloid: first },
      { kind: "unknown", cloid: second },
    ]);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(2);
    await expect(provider.trade.recover(group)).resolves.toMatchObject([
      { leg: 0, originalOid: 41, cloid: first },
      { leg: 1, originalOid: 42, cloid: second },
    ]);
    await pump(timers, 3);
    expect(corrections).toStrictEqual([]);
  });

  it("a short batchModify status list is unknown per entry without orderStatus polling", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const first = "0x46464646464646464646464646464646";
    const second = "0x57575757575757575757575757575757";
    const { provider, wallet, walletId } = await rig(posted, timers, {
      info: originals(first),
      exchange: () => ({
        status: "ok",
        response: { type: "order", data: { statuses: [{ resting: { oid: 1 } }] } },
      }),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.batchModify(group, [
      { oid: first, ...ORDER },
      { oid: second, ...ORDER },
    ]);

    expect(result).toStrictEqual([
      { kind: "unknown", cloid: first },
      { kind: "unknown", cloid: second },
    ]);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(2);
  });

  it("an unparseable batchModify entry is unknown while answered entries carry their cloids", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const first = "0x66666666666666666666666666666666";
    const second = "0x77777777777777777777777777777777";
    const { provider, wallet, walletId } = await rig(posted, timers, {
      info: originals(first),
      exchange: () => ({
        status: "ok",
        response: {
          type: "order",
          data: {
            statuses: [{ resting: { oid: 1 } }, { filled: { totalSz: "0.05", oid: 2 } }],
          },
        },
      }),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.batchModify(group, [
      { oid: first, ...ORDER },
      { oid: second, ...ORDER },
    ]);

    expect(result).toStrictEqual([
      { kind: "resting", oid: 1, cloid: first },
      { kind: "unknown", cloid: second },
    ]);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(2);
  });

  it.each([
    { resting: { oid: 1, cloid: MASTER } },
    { resting: { oid: 1, owner: MASTER } },
    { filled: { oid: 1, totalSz: "0.15", avgPx: "58000" } },
  ])("does not accept a conflicting exchange echo %j", async (entry) => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({ status: "ok", response: { type: "order", data: { statuses: [entry] } } }),
      info: whenType("orderStatus", orderFound("filled", { sz: "0" })),
    });
    const { group } = await enable(provider, wallet, walletId);
    const result = await provider.trade.place(group, ORDER);
    expect(result.outcomes).toStrictEqual([
      { kind: "filled", oid: 424242, cloid: CLOID, totalSz: "0.05" },
    ]);
    expect(exchangeCount(posted)).toBe(1);
    provider.close();
  });

  it.each([
    { status: "ok", response: { type: "order", data: { statuses: [{ bogus: true }] } } },
    { status: "ok", response: { type: "cancel", data: { statuses: [{ error: "unrelated" }] } } },
    { status: "err", response: null },
  ])("a malformed reply %j reconciles by cloid instead of rejecting", async (body) => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => body,
      info: whenType("orderStatus", orderFound("filled", { sz: "0" })),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(exchangeCount(posted)).toBe(1);
    expect(result.outcomes).toStrictEqual([
      { kind: "filled", oid: 424242, cloid: CLOID, totalSz: "0.05" },
    ]);
  });

  it("a lost non-order action reports unknown — never re-posted", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("connection reset");
      },
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(
      timers,
      provider.trade.twapCancel(group, { coin: "BTC", twapId: 1 }),
    );

    expect(result).toStrictEqual({ kind: "unknown" });
    expect(exchangeCount(posted)).toBe(1);
  });
});

describe("hyperliquid trade — late reconciliation", () => {
  const UNKNOWN = { kind: "unknown" as const, cloid: CLOID };

  it("unknownOid until the deadline, filled after — unknown, then a correction", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    let orderExists = false;
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: async () => new Promise<never>(() => {}),
      info: orderStatusAfter(() => orderExists, orderFound("filled", { sz: "0" })),
    });
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    const result = await drive(timers, provider.trade.place(group, ORDER));

    expect(result.outcomes).toStrictEqual([UNKNOWN]);
    // expiresAfter + 5 s skew + 2 s slack — the last poll ran past now+22 s.
    expect(timers.time).toBeGreaterThan(NOW + 22_000);

    // The order committed after all: the endpoint knows it on the late poll's next beat.
    orderExists = true;
    await pump(timers, 3);
    expect(corrections).toStrictEqual([
      {
        group,
        cloid: CLOID,
        outcome: { kind: "filled", oid: 424242, cloid: CLOID, totalSz: "0.05" },
      },
    ]);
    // A corrected cloid leaves the pending set — no further orderStatus calls for it.
    const calls = posted.filter(isOrderStatusPost).length;
    await pump(timers, 3);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(calls);
    orderExists = false;
    const read = await provider.trade.recover(group);
    expect(read).toMatchObject([{ cloid: CLOID, outcome: { kind: "filled", totalSz: "0.05" } }]);
    await expect(provider.trade.recover(group)).resolves.toStrictEqual([]);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(calls);
  });

  it.each(["conflict", "unwritable"] as const)(
    "observes unknown orders after a cleanup %s",
    async (fault) => {
      const posted: Posted[] = [];
      const timers = manualTimer();
      const store = createMemoryEngineStore();
      const storage = createAppStorage("hyperliquid", () => store);
      const { compareExchange } = storage;
      const { provider, wallet, walletId } = await rig(
        posted,
        timers,
        {
          exchange: () => {
            Object.assign(storage, { compareExchange: writeFault(compareExchange, fault) });
            return {
              status: "ok",
              response: { type: "order", data: { statuses: [{ resting: { oid: 7 } }] } },
            };
          },
          info: whenType("orderStatus", orderFound("filled", { oid: 7, sz: "0" })),
        },
        { storage },
      );
      const { group } = await enable(provider, wallet, walletId);
      const corrections: HyperliquidOutcomeCorrection[] = [];
      provider.trade.corrections.subscribe((correction) => corrections.push(correction));
      const result = await provider.trade.place(group, ORDER);
      expect(result.outcomes).toStrictEqual([UNKNOWN]);
      Object.assign(storage, { compareExchange });
      await pump(timers, 2);
      expect(corrections).toMatchObject([
        { group, cloid: CLOID, outcome: { kind: "filled", oid: 7 } },
      ]);
      expect(exchangeCount(posted)).toBe(1);
      provider.close();
    },
  );

  it("the late window expires — no correction, nothing left to poll", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: async () => new Promise<never>(() => {}),
    });
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    const result = await drive(timers, provider.trade.place(group, ORDER));
    expect(result.outcomes).toStrictEqual([UNKNOWN]);

    // Sixty-one 10 s beats carry the pending cloid past its ten-minute window.
    await pump(timers, 62);
    expect(corrections).toStrictEqual([]);
    // The expired entry dropped out — no late-poll timer remains.
    expect(timers.step()).toBe(false);
  });

  it("locking the vault drops the pending set — the late poll never fires again", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: async () => new Promise<never>(() => {}),
    });
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    const result = await drive(timers, provider.trade.place(group, ORDER));
    expect(result.outcomes).toStrictEqual([UNKNOWN]);
    const calls = posted.filter(isOrderStatusPost).length;

    await wallet.vault.lock();
    await pump(timers, 3);
    expect(corrections).toStrictEqual([]);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(calls);
    expect(timers.step()).toBe(false);
    await wallet.vault.unlock({ kind: "password", password: PASSWORD });
  });

  it("a lock and unlock during the in-call reconcile leave its cloid out of the new session", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    let orderExists = false;
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: async () => new Promise<never>(() => {}),
      info: orderStatusAfter(() => orderExists, orderFound("filled", { sz: "0" })),
    });
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    // The POST is lost; step until the in-call orderStatus polling has begun.
    const placing = provider.trade.place(group, ORDER);
    placing.catch(() => undefined);
    await stepUntil(timers, () => posted.some(isOrderStatusPost));

    // The session that placed the order ends while its reconcile is still polling.
    await wallet.vault.lock();
    await wallet.vault.unlock({ kind: "password", password: PASSWORD });

    const result = await drive(timers, placing);
    expect(result.outcomes).toStrictEqual([UNKNOWN]);

    // The order committed after all — but it belongs to the locked session: no late poll, no
    // correction in the new one.
    orderExists = true;
    await pump(timers, 3);
    expect(corrections).toStrictEqual([]);
  });

  it("refuses a 65th leg without evicting the oldest unknown operation", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId, signCalls } = await rig(posted, timers, {
      exchange: () => {
        throw new Error("dropped");
      },
    });
    const { group } = await enable(provider, wallet, walletId);
    const orders = Array.from({ length: 64 }, (_, i) => ({ coin: "BTC", oid: i + 1 }));
    await provider.trade.cancel(group, orders);
    await expect(category(provider.trade.place(group, ORDER))).resolves.toBe("busy");
    expect(exchangeCount(posted)).toBe(1);
    expect(signCalls()).toBe(1);
    const pending = await provider.trade.recover(group);
    expect(pending).toHaveLength(64);
    expect(pending[0]).toMatchObject({ originalOid: 1, leg: 0, outcome: { kind: "unknown" } });
    expect(pending[63]).toMatchObject({ originalOid: 64, leg: 63, id: pending[0]?.id });
    provider.close();
  });

  it("allows modifying a late-corrected resting order by oid and cloid without busy", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    let corrected = false;
    let exchangeReply: () => unknown = () => new Response("gateway", { status: 502 });
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => exchangeReply(),
      info: orderStatusAfter(
        () => corrected,
        orderFound("open", { oid: 424242, cloid: CLOID, timestamp: NOW }),
      ),
    });
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    const placed = await drive(timers, provider.trade.place(group, ORDER));
    expect(placed.outcomes).toStrictEqual([UNKNOWN]);

    corrected = true;
    await pump(timers, 3);
    expect(corrections).toStrictEqual([
      {
        group,
        cloid: CLOID,
        outcome: { kind: "resting", oid: 424242, cloid: CLOID },
      },
    ]);

    exchangeReply = () => ({ status: "ok", response: { type: "default" } });
    const modified = await provider.trade.modify(group, {
      oid: 424242,
      coin: "BTC",
      side: "buy",
      size: "0.05",
      order: { kind: "limit", price: "57500" },
    });
    expect(modified).toStrictEqual({ kind: "ok" });

    exchangeReply = () => ({
      status: "ok",
      response: {
        type: "order",
        data: { statuses: [{ resting: { oid: 424243, cloid: CLOID } }] },
      },
    });
    const batched = await provider.trade.batchModify(group, [
      {
        oid: CLOID,
        coin: "BTC",
        side: "buy",
        size: "0.05",
        order: { kind: "limit", price: "57400" },
      },
    ]);
    expect(batched).toStrictEqual([{ kind: "resting", oid: 424243, cloid: CLOID }]);
    provider.close();
  });

  it("drops only oldest late-resolved legs when at capacity without evicting unresolved legs", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const statuses = new Map<unknown, unknown>();
    let exchangeReply: () => unknown = () => new Response("gateway", { status: 502 });
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => exchangeReply(),
      info: venueReads(statuses),
    });
    const { group } = await enable(provider, wallet, walletId);
    const cancels = Array.from({ length: 64 }, (_, i) => ({ coin: "BTC", oid: i + 101 }));
    await drive(timers, provider.trade.cancel(group, cancels));

    for (const { oid } of cancels) {
      statuses.set(oid, orderFound("canceled", { oid }));
    }
    await pump(timers, 3);

    exchangeReply = () => ({
      status: "ok",
      response: { type: "order", data: { statuses: [{ resting: { oid: 9001 } }] } },
    });
    const placed = await provider.trade.place(group, ORDER);
    expect(placed.outcomes).toMatchObject([{ kind: "resting", oid: 9001 }]);

    const recovered = await provider.trade.recover(group);
    expect(recovered).toHaveLength(63);
    expect(recovered[0]).toMatchObject({ originalOid: 102, outcome: { kind: "cancelled" } });
    expect(recovered[62]).toMatchObject({ originalOid: 164, outcome: { kind: "cancelled" } });
    provider.close();
  });

  it("mixed case openOrders frames trigger a read, never a verdict from a stale or duplicate frame", async () => {
    let found = false;
    const posted: Posted[] = [];
    const timers = manualTimer();
    const sockets: FakeSocket[] = [];
    const { provider, wallet, walletId } = await rig(
      posted,
      timers,
      {
        exchange: async () => new Promise<never>(() => {}),
        info: orderStatusAfter(() => found, orderFound("open", { oid: 100 })),
      },
      { sockets },
    );
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    const result = await drive(timers, provider.trade.place(group, ORDER));
    expect(result.outcomes).toStrictEqual([UNKNOWN]);
    const view = provider.live?.openOrders(group);
    await tick();
    const calls = posted.filter(isOrderStatusPost).length;
    const s = sockets[0]!;
    s.open();
    s.push({
      channel: "subscriptionResponse",
      data: { method: "subscribe", subscription: s.frames("subscribe")[0] },
    });
    const { user } = s.frames("subscribe")[0] as { user: string };
    const frame = {
      channel: "openOrders",
      data: {
        dex: "",
        user,
        orders: [{ coin: "BTC", oid: 99, cloid: CLOID.toUpperCase() }],
      },
    };
    s.push(frame);
    await tick();
    expect(corrections).toStrictEqual([]);
    found = true;
    s.push(frame);
    s.push(frame);
    await tick();
    expect(corrections).toStrictEqual([
      { group, cloid: CLOID, outcome: { kind: "resting", oid: 100, cloid: CLOID } },
    ]);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(calls + 2);
    await view?.close();
  });

  it("a fills frame carrying the pending cloid triggers an immediate orderStatus lookup", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const sockets: FakeSocket[] = [];
    let orderExists = false;
    const { provider, wallet, walletId } = await rig(
      posted,
      timers,
      {
        exchange: async () => new Promise<never>(() => {}),
        info: orderStatusAfter(() => orderExists, orderFound("filled", { sz: "0" })),
      },
      { sockets },
    );
    const { group } = await enable(provider, wallet, walletId);
    const corrections: HyperliquidOutcomeCorrection[] = [];
    provider.trade.corrections.subscribe((correction) => corrections.push(correction));

    const result = await drive(timers, provider.trade.place(group, ORDER));
    expect(result.outcomes).toStrictEqual([UNKNOWN]);
    const calls = posted.filter(isOrderStatusPost).length;

    const view = provider.live?.fills(group);
    await tick();
    const s = sockets[0]!;
    s.open();
    s.push({
      channel: "subscriptionResponse",
      data: { method: "subscribe", subscription: s.frames("subscribe")[0] },
    });
    const { user } = s.frames("subscribe")[0] as { user: string };
    orderExists = true;
    s.push({
      channel: "userFills",
      data: { user, fills: [{ tid: 1, coin: "BTC", cloid: CLOID, oid: 424242 }], isSnapshot: true },
    });
    await tick();
    // The fill alone could not prove the fill — orderStatus was re-asked immediately.
    expect(posted.filter(isOrderStatusPost).length).toBeGreaterThan(calls);
    expect(corrections).toStrictEqual([
      {
        group,
        cloid: CLOID,
        outcome: { kind: "filled", oid: 424242, cloid: CLOID, totalSz: "0.05" },
      },
    ]);
    await view?.close();
  });

  it("a filled answer without avgPx still reconciles — a misread is never a verdict", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({
        status: "ok",
        response: { type: "order", data: { statuses: [{ filled: { totalSz: "0.05", oid: 8 } }] } },
      }),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await drive(timers, provider.trade.place(group, ORDER));

    // orderStatus carries no fill price — without avgPx the status list answer cannot be trusted.
    expect(result.outcomes).toStrictEqual([UNKNOWN]);
  });
});

describe("hyperliquid trade — response mapping", () => {
  const statuses = (entries: ReadonlyArray<unknown>) => ({
    status: "ok",
    response: { type: "order", data: { statuses: entries } },
  });

  it.each([
    ["resting", [{ resting: { oid: 7 } }], [{ kind: "resting", oid: 7, cloid: CLOID }]],
    [
      "filled",
      [{ filled: { totalSz: "0.05", avgPx: "57900", oid: 8 } }],
      [{ kind: "filled", oid: 8, cloid: CLOID, totalSz: "0.05", avgPx: "57900" }],
    ],
    [
      "tick",
      [{ error: "Price must be divisible by tick size." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "tick",
          message: "Price must be divisible by tick size.",
        },
      ],
    ],
    [
      "min-notional",
      [{ error: "Order must have minimum value of $10." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "min-notional",
          message: "Order must have minimum value of $10.",
        },
      ],
    ],
    [
      "margin",
      [{ error: "Insufficient margin to place order." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "margin",
          message: "Insufficient margin to place order.",
        },
      ],
    ],
    [
      "reduce-only",
      [{ error: "Reduce only order would increase position." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "reduce-only",
          message: "Reduce only order would increase position.",
        },
      ],
    ],
    [
      "post-only",
      [{ error: "Post only order would have immediately matched, bbo was x." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "post-only-would-match",
          message: "Post only order would have immediately matched, bbo was x.",
        },
      ],
    ],
    [
      "ioc",
      [{ error: "Order could not immediately match against any resting orders." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "ioc-no-match",
          message: "Order could not immediately match against any resting orders.",
        },
      ],
    ],
    [
      "trigger",
      [{ error: "Invalid TP/SL price." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "bad-trigger",
          message: "Invalid TP/SL price.",
        },
      ],
    ],
    [
      "liquidity",
      [{ error: "No liquidity available for market order." }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "no-liquidity",
          message: "No liquidity available for market order.",
        },
      ],
    ],
    [
      "oi cap",
      [{ error: "Order would increase open interest while open interest is capped" }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "open-interest-cap",
          message: "Order would increase open interest while open interest is capped",
        },
      ],
    ],
    [
      "spot balance",
      [{ error: "(Spot-only) Order has insufficient spot balance to trade" }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "insufficient-spot-balance",
          message: "(Spot-only) Order has insufficient spot balance to trade",
        },
      ],
    ],
    [
      "oracle",
      [{ error: "Order price too far from oracle" }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "oracle",
          message: "Order price too far from oracle",
        },
      ],
    ],
    [
      "max position",
      [{ error: "Order would cause position to exceed margin tier limit at current leverage" }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "max-position",
          message: "Order would cause position to exceed margin tier limit at current leverage",
        },
      ],
    ],
    [
      "other",
      [{ error: "something unexpected" }],
      [
        {
          kind: "rejected",
          cloid: CLOID,
          reason: "other",
          message: "something unexpected",
        },
      ],
    ],
    ["waiting", ["waitingForTrigger"], [{ kind: "resting", cloid: CLOID }]],
  ] as const)("%s statuses map to typed outcomes", async (_name, entries, expected) => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => statuses(entries),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.place(group, ORDER);
    expect(result.outcomes).toStrictEqual(expected);
  });

  it("a single pre-validation error applies to the whole batch", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => statuses([{ error: "Insufficient margin to place order." }]),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.place(group, {
      ...ORDER,
      takeProfit: { triggerPx: "60000", price: "60000" },
      stopLoss: { triggerPx: "55000", price: "54000" },
    });
    expect(result.outcomes).toHaveLength(3);
    expect(result.outcomes[0]).toMatchObject({ kind: "rejected", reason: "margin" });
    expect(result.outcomes[2]).toMatchObject({ kind: "rejected", reason: "margin" });
  });

  it("cancel statuses map per element", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({
        status: "ok",
        response: {
          type: "cancel",
          data: {
            statuses: [
              "success",
              { error: "Order was never placed, already canceled, or filled." },
            ],
          },
        },
      }),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.cancel(group, [
      { coin: "BTC", oid: 1 },
      { coin: "BTC", oid: 2 },
    ]);
    expect(result).toStrictEqual([
      { kind: "cancelled" },
      { kind: "rejected", message: "Order was never placed, already canceled, or filled." },
    ]);
  });
});

describe("hyperliquid trade — wire actions", () => {
  const actionOf = (posted: Posted[]): Record<string, unknown> => {
    const post = posted.find((entry) => entry.endpoint === "exchange");
    if (post === undefined) {
      throw new Error("no exchange post");
    }
    return post.body["action"] as Record<string, unknown>;
  };

  it("modify by a numeric oid reads the open order and carries its cloid lowercase", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const serverCloid = "0xABCDEF0123456789ABCDEF0123456789";
    const cloid = serverCloid.toLowerCase();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({ status: "ok", response: { type: "default" } }),
      info: whenType(
        "orderStatus",
        orderFound("open", { oid: 5000000003, coin: "ETH", cloid: serverCloid }),
      ),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.modify(group, {
      oid: 5000000003,
      coin: "ETH",
      side: "buy",
      size: "0.25",
      reduceOnly: true,
      order: { kind: "limit", price: "1600" },
    });

    expect(result).toStrictEqual({ kind: "ok" });
    await expect(provider.trade.recover(group)).resolves.toStrictEqual([]);
    const lookups = posted.filter(isOrderStatusPost);
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.body).toMatchObject({
      user: "0x9858effd232b4033e47d90003d41ec34ecaeda94",
      oid: 5000000003,
    });
    expect(actionOf(posted)).toStrictEqual({
      type: "modify",
      oid: 5000000003,
      order: {
        a: 4,
        b: true,
        p: "1600",
        s: "0.25",
        r: true,
        t: { limit: { tif: "Gtc" } },
        c: cloid,
      },
    });
  });

  it.each(["0x11111111111111111111111111111111", "0x00000000000000000000000000000001"])(
    "modify by cloid %s binds the current numeric oid, not its canceled predecessor",
    async (cloid) => {
      const posted: Posted[] = [];
      const timers = manualTimer();
      const current = { oid: 9, coin: "ETH", cloid };
      const { provider, wallet, walletId } = await rig(posted, timers, {
        info: venueReads(
          new Map<unknown, unknown>([
            [cloid, orderFound("canceled", { ...current, oid: 8 })],
            [9, orderFound("open", current)],
          ]),
          { frontendOpenOrders: [current] },
        ),
      });
      const { group } = await enable(provider, wallet, walletId);

      await provider.trade.modify(group, {
        oid: cloid,
        coin: "ETH",
        side: "buy",
        size: "0.25",
        order: { kind: "limit", price: "1600" },
      });

      expect(posted.filter(isOrderStatusPost)).toHaveLength(2);
      expect(actionOf(posted)).toMatchObject({
        oid: 9,
        order: { c: cloid },
      });
    },
  );

  it.each([
    [
      "missing cloid",
      orderFound("open", { oid: 5000000003, coin: "ETH", cloid: null }),
      "order 5000000003 has a malformed cloid",
    ],
    ["wrong oid", orderFound("open", { oid: 7, coin: "ETH" }), "unbound order identity"],
    [
      "wrong owner",
      orderFound("open", { oid: 5000000003, coin: "ETH", owner: MASTER }),
      "unbound order identity",
    ],
    ["unknownOid", { status: "unknownOid" }, "order 5000000003 is not open"],
    ["filled", orderFound("filled", { sz: "0" }), "order 5000000003 is not open"],
    ["canceled", orderFound("canceled"), "order 5000000003 is not open"],
    ["malformed", {}, "order 5000000003 is not open"],
    [
      "a malformed cloid",
      orderFound("open", { oid: 5000000003, cloid: "not-a-cloid" }),
      "order 5000000003 has a malformed cloid",
    ],
  ] as const)(
    "refuses a numeric modify whose order is %s before signing",
    async (_name, answer, message) => {
      const posted: Posted[] = [];
      const timers = manualTimer();
      const { provider, signCalls, wallet, walletId } = await rig(posted, timers, {
        info: whenType("orderStatus", answer),
      });
      const { group } = await enable(provider, wallet, walletId);

      const refused = await errorFact(
        provider.trade.modify(group, {
          oid: 5000000003,
          coin: "ETH",
          side: "buy",
          size: "0.25",
          order: { kind: "limit", price: "1600" },
        }),
      );
      expect(refused).toStrictEqual({ category: "invalid-input", message });
      expect(signCalls()).toBe(0);
      expect(exchangeCount(posted)).toBe(0);
    },
  );

  it("refuses a malformed string oid before signing", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers);
    const { group } = await enable(provider, wallet, walletId);

    const refused = await errorFact(
      provider.trade.modify(group, {
        oid: "0xABCDEF0123456789ABCDEF0123456789",
        coin: "ETH",
        side: "buy",
        size: "0.25",
        order: { kind: "limit", price: "1600" },
      }),
    );
    expect(refused).toStrictEqual({ category: "invalid-input", message: "not a cloid" });
    expect(signCalls()).toBe(0);
    expect(exchangeCount(posted)).toBe(0);
    expect(posted.filter(isOrderStatusPost)).toHaveLength(0);
  });

  it("batchModify wraps mixed numeric and cloid oids with their carried cloids", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const numericCloid = "0x22222222222222222222222222222222";
    const directCloid = "0x33333333333333333333333333333333";
    const { provider, wallet, walletId } = await rig(posted, timers, {
      info: venueReads(
        new Map<unknown, unknown>([
          [directCloid, orderFound("open", { oid: 2, coin: "ETH", cloid: directCloid })],
          [1, orderFound("open", { oid: 1, cloid: numericCloid })],
        ]),
      ),
      exchange: () => ({
        status: "ok",
        response: {
          type: "order",
          data: { statuses: [{ resting: { oid: 11 } }, { resting: { oid: 12 } }] },
        },
      }),
    });
    const { group } = await enable(provider, wallet, walletId);

    const outcomes = await provider.trade.batchModify(group, [
      {
        oid: 1,
        coin: "BTC",
        side: "buy",
        size: "0.1",
        order: { kind: "limit", price: "30000", tif: "Alo" },
      },
      {
        oid: directCloid,
        coin: "ETH",
        side: "sell",
        size: "0.3",
        order: { kind: "limit", price: "1700", tif: "Gtc" },
      },
    ]);

    expect(outcomes).toStrictEqual([
      { kind: "resting", oid: 11, cloid: numericCloid },
      { kind: "resting", oid: 12, cloid: directCloid },
    ]);
    const lookups = posted.filter(isOrderStatusPost);
    expect(lookups).toHaveLength(2);
    expect(lookups[0]?.body["oid"]).toBe(1);
    expect(actionOf(posted)).toStrictEqual({
      type: "batchModify",
      modifies: [
        {
          oid: 1,
          order: {
            a: 3,
            b: true,
            p: "30000",
            s: "0.1",
            r: false,
            t: { limit: { tif: "Alo" } },
            c: numericCloid,
          },
        },
        {
          oid: 2,
          order: {
            a: 4,
            b: false,
            p: "1700",
            s: "0.3",
            r: false,
            t: { limit: { tif: "Gtc" } },
            c: directCloid,
          },
        },
      ],
    });
  });

  it("cancel and cancelByCloid use the cancel wire shapes", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({
        status: "ok",
        response: { type: "cancel", data: { statuses: ["success"] } },
      }),
    });
    const { group } = await enable(provider, wallet, walletId);
    await provider.trade.cancel(group, [{ coin: "BTC", oid: 5000000001 }]);
    expect(actionOf(posted)).toStrictEqual({
      type: "cancel",
      cancels: [{ a: 3, o: 5000000001 }],
    });
    await provider.trade.cancelByCloid(group, [
      { coin: "ETH", cloid: "0x0000000000000000000000000000000f" },
    ]);
    const posts = posted.filter((entry) => entry.endpoint === "exchange");
    expect(posts[1]?.body["action"]).toStrictEqual({
      type: "cancelByCloid",
      cancels: [{ asset: 4, cloid: "0x0000000000000000000000000000000f" }],
    });
  });

  it("cancelAll batches every open order into ≤64-entry cancel actions", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const opens = Array.from({ length: 70 }, (_, i) => ({ coin: "BTC", oid: i + 1 }));
    const { provider, wallet, walletId } = await rig(posted, timers, {
      info: whenType("frontendOpenOrders", opens),
      exchange: (body) => {
        const action = body["action"] as { cancels: ReadonlyArray<unknown> };
        return {
          status: "ok",
          response: {
            type: "cancel",
            data: { statuses: Array.from({ length: action.cancels.length }, () => "success") },
          },
        };
      },
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.cancelAll(group);
    expect(result).toHaveLength(70);
    const posts = posted.filter((entry) => entry.endpoint === "exchange");
    expect(posts).toHaveLength(2);
    const first = posts[0]?.body["action"] as { cancels: ReadonlyArray<unknown> };
    const second = posts[1]?.body["action"] as { cancels: ReadonlyArray<unknown> };
    expect(first.cancels).toHaveLength(64);
    expect(second.cancels).toHaveLength(6);
    expect(first.cancels[0]).toStrictEqual({ a: 3, o: 1 });
  });

  it("twapCancel uses the twap wire shape", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers);
    const { group } = await enable(provider, wallet, walletId);

    await provider.trade.twapCancel(group, { coin: "BTC", twapId: 42 });
    expect(actionOf(posted)).toStrictEqual({ type: "twapCancel", a: 3, t: 42 });
  });

  it("setLeverage and adjustMargin post the account wire actions", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers);
    const { group } = await enable(provider, wallet, walletId);

    await provider.trade.setLeverage(group, { coin: "BTC", leverage: 10, marginMode: "cross" });
    expect(actionOf(posted)).toStrictEqual({
      type: "updateLeverage",
      asset: 3,
      isCross: true,
      leverage: 10,
    });
    await provider.trade.adjustMargin(group, { coin: "BTC", amount: "-1" });
    const posts = posted.filter((entry) => entry.endpoint === "exchange");
    expect(posts[1]?.body["action"]).toStrictEqual({
      type: "updateIsolatedMargin",
      asset: 3,
      isBuy: true,
      ntli: -1_000_000,
    });
  });

  it("close places a reduce-only market order for the whole position", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      info: whenType("clearinghouseState", STATE),
      exchange: () => ({
        status: "ok",
        response: {
          type: "order",
          data: { statuses: [{ filled: { totalSz: "0.5", avgPx: "57000", oid: 9 } }] },
        },
      }),
    });
    const { group } = await enable(provider, wallet, walletId);

    const result = await provider.trade.close(group, { coin: "BTC", slippageBps: 100 });
    const action = actionOf(posted) as {
      orders: Array<Record<string, unknown>>;
      grouping: string;
    };
    expect(action.orders[0]).toMatchObject({ a: 3, b: true, s: "0.5", r: true });
    expect(action.orders[0]?.["t"]).toStrictEqual({ limit: { tif: "Ioc" } });
    expect(result.outcomes[0]?.kind).toBe("filled");
  });

  it("min notional and rounding rules hold on the wire", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers);
    const { group } = await enable(provider, wallet, walletId);

    await expect(
      category(
        provider.trade.place(group, {
          coin: "BTC",
          side: "buy",
          size: "0.0001",
          order: { kind: "limit", price: "10" },
        }),
      ),
    ).resolves.toBe("invalid-input");

    // Buy rounds down / sell rounds up; 58000.5x would be 6 significant figures.
    const down = await provider.trade.place(group, {
      coin: "BTC",
      side: "buy",
      size: "0.01",
      order: { kind: "limit", price: "58000.55" },
    });
    expect(down.price).toBe("58000");
    const up = await provider.trade.place(group, {
      coin: "BTC",
      side: "sell",
      size: "0.01",
      order: { kind: "limit", price: "58000.55" },
    });
    expect(up.price).toBe("58001");
  });
});

describe("hyperliquid trade — agents and vectors", () => {
  it("an owner-mismatched agent is logged and never usable", async () => {
    const warnings: string[] = [];
    const walletGroup = { walletId: "w1", groupIndex: 0 };
    const agent = {
      address: "0xagent",
      scheme: "hyperliquid-l1-agent" as const,
      supported: true,
      owner: "0xSomeoneElse",
      walletId: "w1",
      groupIndex: 0,
      scope: "Testnet" as const,
      name: "forged",
      validUntil: NOW + DAY,
      createdAt: NOW,
      limits: null,
      spent: null,
    };
    const registry = createHyperliquidAgentRegistry({
      agents: { list: async () => Promise.resolve([agent]) },
      evmAddress: async () => Promise.resolve("0xGroupOwner"),
      network: "Testnet",
      now: () => NOW,
      logger: { warn: (m) => warnings.push(m) },
    });
    await registry.refresh();
    registry.markEnabled("0xagent");
    expect(warnings).toHaveLength(1);
    expect(() => registry.require(walletGroup)).toThrow(/no Hyperliquid agent/u);
  });

  it("the registry picks the qualifying agent with the latest validUntil", async () => {
    const mk = (address: string, validUntil: number) => ({
      address,
      scheme: "hyperliquid-l1-agent" as const,
      supported: true,
      owner: "0xGroupOwner",
      walletId: "w1",
      groupIndex: 0,
      scope: "Testnet" as const,
      name: address,
      validUntil,
      createdAt: NOW,
      limits: null,
      spent: null,
    });
    const registry = createHyperliquidAgentRegistry({
      agents: {
        list: async () =>
          Promise.resolve([
            mk("0xaaa", NOW + 10_000),
            mk("0xbbb", NOW + 20_000),
            mk("0xccc", NOW + 30_000),
          ]),
      },
      evmAddress: async () => Promise.resolve("0xgroupowner"),
      network: "Testnet",
      now: () => NOW,
      logger: { warn: () => undefined },
    });
    await registry.refresh();
    registry.markEnabled("0xaaa");
    registry.markEnabled("0xbbb");
    registry.markRejected("0xccc");
    const found = registry.require({ walletId: "w1", groupIndex: 0 });
    expect(found.address).toBe("0xbbb");
  });

  it("rejects network-filtered agents of another network", async () => {
    const registry = createHyperliquidAgentRegistry({
      agents: {
        list: async () =>
          Promise.resolve([
            {
              address: "0xother",
              scheme: "hyperliquid-l1-agent" as const,
              supported: true,
              owner: "0xGroupOwner",
              walletId: "w1",
              groupIndex: 0,
              scope: "Mainnet" as const,
              name: "main",
              validUntil: NOW + DAY,
              createdAt: NOW,
              limits: null,
              spent: null,
            },
          ]),
      },
      evmAddress: async () => Promise.resolve("0xgroupowner"),
      network: "Testnet",
      now: () => NOW,
      logger: { warn: () => undefined },
    });
    await registry.refresh();
    registry.markEnabled("0xother");
    expect(() => registry.require({ walletId: "w1", groupIndex: 0 })).toThrow(
      /no Hyperliquid agent/u,
    );
  });
});

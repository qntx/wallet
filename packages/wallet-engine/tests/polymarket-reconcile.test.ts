// oxlint-disable vitest/no-conditional-in-test -- narrowing the union/JSON payloads is inherent to
// asserting on them (same convention as lido-fork.test.ts).

/**
 * Reconcile of an unproven `POST /order` answer: every read absent or failed proves nothing — a V2
 * order signs no expiry and may surface later — so the outcome is `unknown` after a best-effort
 * `DELETE /order` cancel attempt, never `not-found`. Every `unknown` outcome is then re-reconciled
 * for ten minutes via `trade.corrections`, dropped on lock and never re-posted.
 */
import { mnemonicToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { chains } from "@qntx/wallet/chains";
import type { ChainsApi } from "@qntx/wallet/chains";

import { CLOB_HOST, RELAYER_HOST } from "../src/apps/polymarket/constants.ts";
import { createPolymarketCredentials } from "../src/apps/polymarket/credentials.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import { createPolymarketHttp } from "../src/apps/polymarket/http.ts";
import { createPolymarketL2 } from "../src/apps/polymarket/l2.ts";
import type { PolymarketL2 } from "../src/apps/polymarket/l2.ts";
import { createPolymarketProvider } from "../src/apps/polymarket/provider.ts";
import type { PolymarketProvider } from "../src/apps/polymarket/provider.ts";
import { createPolymarketTrade } from "../src/apps/polymarket/trade.ts";
import type {
  PolymarketOrderOutcome,
  PolymarketOutcomeCorrection,
} from "../src/apps/polymarket/trade.ts";
import { derivePolymarketWallets } from "../src/apps/polymarket/wallets.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import type { AppGroup, AppStorage } from "../src/apps/types.ts";
import type { AppAvailability } from "../src/gateway/contract/eligibility.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import {
  MNEMONIC,
  VERIFY,
  manualTimer,
  networksStub,
  pmChainCode,
  until,
  world,
} from "./apps-helpers.ts";

const API = {
  apiKey: "7b1e2d60-6f9a-4dd7-8f3e-21b8f94c77a2",
  secret: "lqe4ydrr/A0eL0BRYnOElaa3yNnq+wwdLj9QYXKDlKU=",
  passphrase: "test-passphrase-1",
} as const;

const ASSET = "21742633143463906290569050155826241533067272736897614950488156847949938836455";
const CONDITION = `0x${"ab".repeat(32)}`;

const wireBook = (): Record<string, unknown> => ({
  market: CONDITION,
  asset_id: ASSET,
  timestamp: "1700000000",
  hash: "0x00",
  bids: [{ price: "0.5", size: "100" }],
  asks: [{ price: "0.55", size: "100" }],
  min_order_size: "1",
  tick_size: "0.01",
  neg_risk: false,
});

type Captured = {
  readonly url: URL;
  readonly method: string;
  readonly body?: string;
};

type FetchState = {
  skewSeconds?: number;
  book?: Record<string, unknown>;
  post?: { status: number; body: unknown } | (() => never);
  orderLookup?: ReadonlyArray<{ status: number; body: unknown } | "absent" | "error">;
  orderID?: string;
  /** `DELETE` answers — `"error"` throws (a lost cancel attempt). */
  cancel?: { status: number; body: unknown } | "error";
};

const makeFetch = (
  state: FetchState,
  requests: Captured[],
  now: () => number,
): typeof globalThis.fetch => {
  let lookups = 0;
  return async (input, init) => {
    await Promise.resolve();
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    requests.push({
      url,
      method: init?.method ?? "GET",
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    if (url.origin === RELAYER_HOST && url.pathname === "/deployed") {
      const address = (url.searchParams.get("address") ?? "").toLowerCase();
      const type = url.searchParams.get("type") ?? "SAFE";
      return Response.json({
        deployed: type === "WALLET" && address === depositWallet.toLowerCase(),
      });
    }
    if (url.origin !== CLOB_HOST) {
      throw new Error(`unrecorded request: ${url.toString()}`);
    }
    if (url.pathname === "/time") {
      return Response.json(Math.floor(now() / 1000) + (state.skewSeconds ?? 0));
    }
    if (url.pathname === "/book") {
      return Response.json(state.book ?? wireBook());
    }
    if (url.pathname === "/auth/ban-status/closed-only") {
      return new Response("no record", { status: 404 });
    }
    if (url.pathname.startsWith("/data/order/")) {
      const requestedId = url.pathname.slice("/data/order/".length);
      const attempt = state.orderLookup?.[lookups] ?? { status: 404, body: {} };
      lookups += 1;
      if (attempt === "error") {
        throw new Error("connection reset");
      }
      if (attempt === "absent") {
        return new Response("not found", { status: 404 });
      }
      const body =
        typeof attempt.body === "object" &&
        attempt.body !== null &&
        !Array.isArray(attempt.body) &&
        (attempt.body as Record<string, unknown>)["id"] === DEFAULT_ORDER_ID
          ? { ...(attempt.body as Record<string, unknown>), id: requestedId }
          : attempt.body;
      return Response.json(body, { status: attempt.status });
    }
    if (url.pathname === "/order" && init?.method === "POST") {
      const post = state.post ?? {
        status: 200,
        body: { success: true, orderID: state.orderID ?? "", status: "live" },
      };
      if (typeof post === "function") {
        return post();
      }
      return Response.json(post.body, { status: post.status });
    }
    if (init?.method === "DELETE") {
      if (state.cancel === "error") {
        throw new Error("connection reset");
      }
      const answer = state.cancel ?? {
        status: 200,
        body: { canceled: [], not_canceled: {} },
      };
      return Response.json(answer.body, { status: answer.status });
    }
    throw new Error(`unrecorded request: ${url.toString()}`);
  };
};

type Env = {
  readonly provider: PolymarketProvider;
  readonly requests: Captured[];
  readonly timers: ReturnType<typeof manualTimer>;
  approve: (id: string) => Promise<void>;
  readonly state: FetchState;
};

let w: Awaited<ReturnType<typeof world>>;
let group: AppGroup;
const depositWallet = derivePolymarketWallets(mnemonicToAccount(MNEMONIC).address).beacon;

/* The chain read mirrors makeFetch's `/deployed` answer — beacon only. */
const NETWORKS = networksStub(
  pmChainCode(
    (address, type) => type === "WALLET" && address === depositWallet.toLowerCase(),
    mnemonicToAccount(MNEMONIC).address,
  ),
);

beforeAll(async () => {
  w = await world(0, { hyperliquid: false });
  group = { walletId: w.walletId, groupIndex: 0 };
  await w.credentials.put(group, { owner: mnemonicToAccount(MNEMONIC).address, ...API });
}, 60_000);

const env = (
  state: FetchState,
  availability: () => AppAvailability | undefined = () => "available",
  backing = createMemoryEngineStore(),
): Env => {
  const requests: Captured[] = [];
  const timers = manualTimer(Date.now());
  const provider = createPolymarketProvider({
    fetch: makeFetch(state, requests, () => timers.time),
    setTimer: timers.setTimer,
    now: () => timers.time,
    wallet: w.wallet,
    account: async (params: Parameters<ChainsApi["account"]>[0]) =>
      chains(w.wallet).account(params),
    credentials: w.credentials,
    storage: createAppStorage("polymarket", () => backing),
    networks: NETWORKS,
    requests: {
      prepare: async (input) => w.requests.prepare(input),
      outcome: async (id) => w.requests.outcome(id),
    },
    random: () => new Uint8Array(8).fill(0x11),
    availability,
    socket: () => ({
      readyState: 0,
      send: () => undefined,
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }),
    logger: { warn: () => undefined },
  });
  return { provider, requests, timers, approve: w.approve, state };
};

const realDelay = async (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 10);
  });

const settled = async <T>(e: Pick<Env, "timers">, promise: Promise<T>): Promise<T> => {
  let done = false;
  void promise.finally(() => {
    done = true;
  });
  // oxlint-disable-next-line eslint/no-unmodified-loop-condition -- `done` flips on settlement
  for (let i = 0; !done && i < 400; i += 1) {
    e.timers.pump();
    // oxlint-disable-next-line eslint/no-await-in-loop -- the kernel roundtrip is real IPC
    await realDelay();
  }
  return promise;
};

const DEFAULT_ORDER_ID = `0x${"12".repeat(32)}`;

const orderRow = (status: string, over: Record<string, unknown> = {}) => ({
  id: DEFAULT_ORDER_ID,
  status,
  owner: "f4f247b7-4ac7-ff29-a152-04fda0a8755a",
  maker_address: depositWallet,
  market: CONDITION,
  asset_id: ASSET,
  side: "BUY",
  original_size: "10",
  size_matched: "4",
  price: "0.52",
  expiration: "0",
  order_type: "GTC",
  created_at: 1700000000,
  ...over,
});

const isOrderPost = (r: Captured) => r.method === "POST" && r.url.pathname === "/order";
const isCancelDelete = (r: Captured) => r.method === "DELETE" && r.url.pathname === "/order";
const isOrderRead = (r: Captured) => r.url.pathname.startsWith("/data/order");

const LIMIT_BUY = {
  kind: "limit" as const,
  assetId: ASSET,
  side: "BUY" as const,
  price: "0.52",
  size: "10",
  orderType: "GTC" as const,
};

describe("an unproven POST outcome resolves unknown — never not-found", () => {
  it.each<
    [
      string,
      NonNullable<FetchState["cancel"]>,
      Pick<PolymarketOrderOutcome & { kind: "unknown" }, "cancel">,
    ]
  >([
    [
      "the CLOB canceled it",
      { status: 200, body: { canceled: ["auto"], not_canceled: {} } },
      { cancel: { kind: "canceled" } },
    ],
    [
      "the CLOB refuses it",
      { status: 200, body: { canceled: [], not_canceled: { auto: "still open" } } },
      { cancel: { kind: "not-canceled", reason: "still open" } },
    ],
    [
      "the CLOB lists it in neither",
      { status: 200, body: { canceled: [], not_canceled: {} } },
      { cancel: { kind: "not-canceled", reason: expect.any(String) } },
    ],
    [
      "the DELETE itself is lost",
      "error",
      { cancel: { kind: "failed", message: expect.stringContaining("connection reset") } },
    ],
  ])(
    "absent on every read → unknown, then one cancel attempt (%s)",
    { timeout: 30_000 },
    async (_name, cancel, want) => {
      const e = env({
        post: { status: 503, body: {} },
        orderLookup: ["absent", "absent", "absent"],
        cancel,
      });
      const placed = await e.provider.trade.place(group, LIMIT_BUY);
      /* `"auto"` placeholders stand for the placed id in the scripted cancel answer. */
      const answer = e.state.cancel;
      if (answer !== undefined && answer !== "error") {
        const body = JSON.stringify(answer.body)
          .replaceAll('"auto"', JSON.stringify(placed.orderId))
          .replaceAll("auto", JSON.stringify(placed.orderId));
        e.state.cancel = { status: answer.status, body: JSON.parse(body) };
      }
      await e.approve(placed.requestId);
      const outcome = await settled(e, placed.outcome);
      expect(outcome).toMatchObject({ kind: "unknown", orderId: placed.orderId, ...want });
      const deletes = e.requests.filter(isCancelDelete);
      expect(deletes).toHaveLength(1);
      expect(JSON.parse(deletes[0]?.body ?? "{}")).toStrictEqual({ orderID: placed.orderId });
      expect(e.requests.filter(isOrderPost)).toHaveLength(1);
    },
  );

  it("every read failing → unknown plus the cancel attempt", { timeout: 30_000 }, async () => {
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: ["error", "error", "error"],
      cancel: { status: 200, body: { canceled: [], not_canceled: {} } },
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    const outcome = await settled(e, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    expect(outcome).toMatchObject({ cancel: { kind: "not-canceled" } });
    expect(e.requests.filter(isCancelDelete)).toHaveLength(1);
    expect(e.requests.filter(isOrderPost)).toHaveLength(1);
  });

  it("found LIVE settles resting — no cancel attempt", async () => {
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: ["absent", { status: 200, body: orderRow("LIVE") }, "absent"],
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    await expect(settled(e, placed.outcome)).resolves.toStrictEqual({
      kind: "resting",
      orderId: placed.orderId,
    });
    expect(e.requests.filter(isCancelDelete)).toHaveLength(0);
  });

  it("a found order with an unrecognized status stays unknown — never canceled, still reconciled", async () => {
    const corrections: PolymarketOutcomeCorrection[] = [];
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: [
        { status: 200, body: orderRow("SETTLING") },
        { status: 200, body: orderRow("LIVE") },
      ],
    });
    e.provider.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    const outcome = await settled(e, placed.outcome);
    expect(outcome).toStrictEqual({ kind: "unknown", orderId: placed.orderId });
    expect("cancel" in outcome).toBe(false);
    /* An order known to exist is never canceled on our behalf. */
    expect(e.requests.filter(isCancelDelete)).toHaveLength(0);
    /* …but it is registered for the late reconcile — a recognizable status corrects it. */
    for (let i = 0; i < 10 && corrections.length === 0; i += 1) {
      e.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
      await realDelay();
    }
    expect(corrections).toStrictEqual([
      { group, orderId: placed.orderId, outcome: { kind: "resting", orderId: placed.orderId } },
    ]);
  });

  it("an id-mismatched 2xx reaches the same cancel-attempt handling", async () => {
    const e = env({
      post: {
        status: 200,
        body: { success: true, orderID: `0x${"ff".repeat(32)}`, status: "live" },
      },
      orderLookup: ["absent", "absent", "absent"],
      cancel: { status: 200, body: { canceled: [], not_canceled: {} } },
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    const outcome = await settled(e, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    expect(e.requests.filter(isCancelDelete)).toHaveLength(1);
    expect(e.requests.filter(isOrderPost)).toHaveLength(1);
  });
});

describe("corrections — the late reconcile of unknown outcomes", () => {
  it("an order surfacing on a later poll emits one correction and drops the entry", async () => {
    const corrections: PolymarketOutcomeCorrection[] = [];
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: ["absent", "absent", "absent", { status: 200, body: orderRow("LIVE") }],
      cancel: { status: 200, body: { canceled: [], not_canceled: {} } },
    });
    const stop = e.provider.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    const outcome = await settled(e, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    /* The late poll re-asks every 10 s: the fourth read finds the order LIVE. */
    for (let i = 0; i < 10 && corrections.length === 0; i += 1) {
      e.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
      await realDelay();
    }
    expect(corrections).toStrictEqual([
      {
        group,
        orderId: placed.orderId,
        outcome: { kind: "resting", orderId: placed.orderId },
      },
    ]);
    const reads = e.requests.filter(isOrderRead).length;
    e.timers.pump();
    e.timers.pump();
    await realDelay();
    /* Dropped after the correction — no second emit, no further reads. */
    expect(corrections).toHaveLength(1);
    expect(e.requests.filter(isOrderRead)).toHaveLength(reads);
    stop();
  });

  it("a failed late read keeps the entry pending — the next poll re-asks", async () => {
    const corrections: PolymarketOutcomeCorrection[] = [];
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: ["absent", "absent", "absent", "error", { status: 200, body: orderRow("LIVE") }],
      cancel: { status: 200, body: { canceled: [], not_canceled: {} } },
    });
    e.provider.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    await settled(e, placed.outcome);
    /* First late poll: the read fails — the entry stays pending, no correction. */
    const reads = () => e.requests.filter(isOrderRead).length;
    const before = reads();
    e.timers.pump();
    for (let i = 0; i < 20 && reads() === before; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the probe settles over microtasks
      await realDelay();
    }
    expect(corrections).toHaveLength(0);
    /* Second poll: the order answers — the correction lands. */
    for (let i = 0; i < 10 && corrections.length === 0; i += 1) {
      e.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
      await realDelay();
    }
    expect(corrections).toHaveLength(1);
    expect(corrections[0]?.outcome).toStrictEqual({ kind: "resting", orderId: placed.orderId });
  });

  it("an unrecognised late status stays pending — the next poll re-asks", async () => {
    const corrections: PolymarketOutcomeCorrection[] = [];
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: [
        "absent",
        "absent",
        "absent",
        /* First late read: a row exists but its status is one reconcileStatus cannot name —
           that proves nothing, so it must not become a correction. */
        { status: 200, body: orderRow("SETTLING") },
        { status: 200, body: orderRow("LIVE") },
      ],
      cancel: { status: 200, body: { canceled: [], not_canceled: {} } },
    });
    e.provider.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    await settled(e, placed.outcome);
    /* First late poll answers the unrecognised status — no correction, the entry stays pending. */
    const reads = () => e.requests.filter(isOrderRead).length;
    const before = reads();
    for (let i = 0; i < 10 && reads() === before; i += 1) {
      e.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the probe settles over microtasks
      await realDelay();
    }
    expect(reads()).toBe(before + 1);
    expect(corrections).toHaveLength(0);
    /* Second poll answers LIVE — only now does the provable correction land. */
    for (let i = 0; i < 10 && corrections.length === 0; i += 1) {
      e.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
      await realDelay();
    }
    expect(corrections).toStrictEqual([
      {
        group,
        orderId: placed.orderId,
        outcome: { kind: "resting", orderId: placed.orderId },
      },
    ]);
  });

  it("past the reconcile window the entry drops silently — no correction, polling stops", async () => {
    const corrections: PolymarketOutcomeCorrection[] = [];
    const rig = unitRig({});
    rig.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    const outcome = await unitSettled(rig, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    /* 600 s window / 10 s polls — each pump pair advances one poll cycle; run past the window. */
    const started = rig.timers.time;
    for (let i = 0; rig.timers.time < started + 610_000 && i < 300; i += 1) {
      rig.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the probe settles over microtasks
      await realDelay();
    }
    expect(corrections).toHaveLength(0);
    const reads = rig.reads.length;
    for (let i = 0; i < 6; i += 1) {
      rig.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
      await realDelay();
    }
    /* Expired entries left the poll unarmed — no further reads. */
    expect(rig.reads).toHaveLength(reads);
  });

  it("a lock clears pending and an outcome resolving in the locked gap never registers", async () => {
    const corrections: PolymarketOutcomeCorrection[] = [];
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: ["absent", "absent", "absent", { status: 200, body: orderRow("LIVE") }],
      cancel: { status: 200, body: { canceled: [], not_canceled: {} } },
    });
    e.provider.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    await settled(e, placed.outcome);
    /* Registered for late reconcile — then the vault locks and clears it. */
    await w.wallet.vault.lock();
    try {
      for (let i = 0; i < 3; i += 1) {
        e.timers.pump();
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
        await realDelay();
      }
      expect(corrections).toHaveLength(0);
      const reads = e.requests.filter(isOrderRead).length;
      e.timers.pump();
      await realDelay();
      /* No pending entry survived the lock — the poll timer is gone too. */
      expect(e.requests.filter(isOrderRead)).toHaveLength(reads);
    } finally {
      await w.wallet.vault.unlock(VERIFY);
      await until(() => w.session() !== undefined);
    }
  });

  it("unsubscribe stops delivery", async () => {
    const corrections: PolymarketOutcomeCorrection[] = [];
    const e = env({
      post: { status: 503, body: {} },
      orderLookup: ["absent", "absent", "absent", { status: 200, body: orderRow("LIVE") }],
      cancel: { status: 200, body: { canceled: [], not_canceled: {} } },
    });
    const stop = e.provider.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    stop();
    const placed = await e.provider.trade.place(group, LIMIT_BUY);
    await e.approve(placed.requestId);
    await settled(e, placed.outcome);
    for (let i = 0; i < 3; i += 1) {
      e.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
      await realDelay();
    }
    expect(corrections).toHaveLength(0);
  });
});

/*
 * The pending-entry machinery at unit level — 65 unknowns would need 65 kernel
 * roundtrips through the real pipeline, so these stub every option of
 * createPolymarketTrade but the reconcile path itself.
 */
const UNIT_SIGNER = mnemonicToAccount(MNEMONIC).address;

const unitRig = (over: {
  readonly storage?: AppStorage;
  readonly l2?: PolymarketL2;
  readonly checkpoint?: () => () => void;
  readonly order?: () => Promise<{ status: string; sizeMatched: string } | undefined>;
  readonly vault?: () => "unlocked" | "locked";
  readonly onPost?: () => void;
}) => {
  const timers = manualTimer(Date.now());
  const vault = over.vault ?? (() => "unlocked" as const);
  const listeners = new Set<() => void>();
  let subscribes = 0;
  const wallet = {
    subscribe: (listener: () => void) => {
      subscribes += 1;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => ({ vault: { status: vault() }, wallets: [] }),
  };
  const fire = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const book = {
    assetId: ASSET,
    conditionId: CONDITION,
    version: "v2" as const,
    bids: [{ price: "0.5", size: "100" }],
    asks: [{ price: "0.55", size: "100" }],
    tickSize: "0.01",
    minOrderSize: "1",
    negRisk: false,
    timestamp: "1700000000",
    hash: "0x00",
  };
  const deletes: string[] = [];
  const reads: string[] = [];
  let nextId = 0;
  const trade = createPolymarketTrade({
    wallet: wallet as never,
    l2: over.l2 ?? {
      credentials: async () => Promise.resolve({ owner: UNIT_SIGNER, ...API }),
      request: async (_g, input, schema) => {
        await Promise.resolve();
        if (input.method === "DELETE" && input.path === "/order") {
          deletes.push(input.body ?? "");
          const answer = schema.safeParse({ canceled: [], not_canceled: {} });
          if (!answer.success) {
            throw new Error("invalid cancel fixture");
          }
          return answer.data;
        }
        if (input.method === "POST" && input.path === "/order") {
          const dispatch = await input.beforeDispatch?.({ owner: UNIT_SIGNER, ...API });
          dispatch?.();
          over.onPost?.();
          throw new PolymarketError("network", "connection reset");
        }
        throw new Error(`unrecorded l2 request ${input.method} ${input.path}`);
      },
    },
    account: {
      closedOnly: async () => Promise.resolve(false),
      locate: async () =>
        Promise.resolve({
          signer: UNIT_SIGNER,
          wallet: depositWallet,
          kind: "deposit-wallet" as const,
          deployed: true,
        }),
      order: async (_g: AppGroup, orderId: string) => {
        await Promise.resolve();
        reads.push(orderId);
        const row = over.order === undefined ? undefined : await over.order();
        return row === undefined
          ? undefined
          : { id: orderId, makerAddress: depositWallet, assetId: ASSET, side: "BUY", ...row };
      },
    } as never,
    markets: { book: async () => Promise.resolve(book) } as never,
    storage: over.storage ?? createAppStorage("polymarket", () => createMemoryEngineStore()),
    requests: {
      checkpoint: over.checkpoint,
      prepare: async () => {
        nextId += 1;
        return Promise.resolve({ id: `r-${nextId}` });
      },
      outcome: async () =>
        Promise.resolve({ kind: "evm.typed-data", signature: new Uint8Array(65) }),
    } as never,
    random: () => new Uint8Array(8).fill(0x11),
    now: () => timers.time,
    setTimer: timers.setTimer,
    availability: () => "available",
  });
  return { trade, timers, reads, deletes, fire, wallet, subscribes: () => subscribes };
};

const unitSettled = async <T>(
  rig: Pick<ReturnType<typeof unitRig>, "timers">,
  promise: Promise<T>,
): Promise<T> => {
  let done = false;
  void promise.finally(() => {
    done = true;
  });
  // oxlint-disable-next-line eslint/no-unmodified-loop-condition -- `done` flips on settlement
  for (let i = 0; !done && i < 2000; i += 1) {
    rig.timers.pump();
    // oxlint-disable-next-line eslint/no-await-in-loop -- sequential pumps
    await realDelay();
  }
  return promise;
};

describe("corrections — the pending map", () => {
  it("the 65th unknown evicts the oldest pending entry", { timeout: 60_000 }, async () => {
    const rig = unitRig({});
    /* 65 distinct cent-aligned prices → 65 distinct order ids. Placed concurrently so all 65
       register inside one reconcile window — sequential places would age entries past it. */
    const prices = ["0.29", ...Array.from({ length: 64 }, (_, i) => (0.3 + i * 0.01).toFixed(2))];
    const placed = await Promise.all(
      prices.map(async (price) =>
        rig.trade.place(group, {
          kind: "limit",
          assetId: ASSET,
          side: "BUY",
          price,
          size: "10",
          orderType: "GTC",
        }),
      ),
    );
    await Promise.all(placed.map(async (p) => unitSettled(rig, p.outcome)));
    rig.reads.length = 0;
    for (let i = 0; i < 10 && rig.reads.length === 0; i += 1) {
      rig.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the probes are deliberately sequential
      await realDelay();
    }
    /* 64 pending entries were re-asked — the oldest was evicted by the 65th. */
    expect(rig.reads).toHaveLength(64);
    expect(rig.reads).not.toContain(placed[0]?.orderId);
  });

  it("a lock between sign and resolve never registers the outcome", async () => {
    let locked = false;
    const rig = unitRig({
      vault: () => (locked ? "locked" : "unlocked"),
      onPost: () => {
        locked = true;
        rig.fire();
      },
    });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    const outcome = await unitSettled(rig, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    rig.reads.length = 0;
    rig.timers.pump();
    await realDelay();
    expect(rig.reads).toHaveLength(0);
  });

  it("a snapshot that reports locked — event never seen — never registers", async () => {
    /* The lock listener only sees transitions; a vault already locked when the outcome dispatches
       must be caught by the snapshot check itself — before POST /order leaves. */
    const rig = unitRig({ vault: () => "locked" });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    await expect(placed.outcome).rejects.toMatchObject({
      category: "unlock-required",
    });
    rig.reads.length = 0;
    rig.timers.pump();
    rig.timers.pump();
    await realDelay();
    expect(rig.reads).toHaveLength(0);
  });

  it("a lock+unlock cycle never lets the previous session's outcome register", async () => {
    let locked = false;
    let calls = 0;
    const rig = unitRig({
      vault: () => (locked ? "locked" : "unlocked"),
      onPost: () => {
        /* Lock then unlock inside the reconcile window — the new session must not inherit it. */
        locked = true;
        rig.fire();
        locked = false;
      },
      order: async () => {
        calls += 1;
        /* The in-call reconcile's three reads answer absent; any late probe finds it LIVE. */
        return calls <= 3
          ? Promise.resolve(undefined)
          : Promise.resolve({ status: "LIVE", sizeMatched: "0" });
      },
    });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    const outcome = await unitSettled(rig, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    rig.reads.length = 0;
    for (let i = 0; i < 5; i += 1) {
      rig.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential late polls
      await realDelay();
    }
    expect(rig.reads).toHaveLength(0);
  });

  it("a lock mid-probe discards the in-flight read — no correction from a cleared entry", async () => {
    let resolveRead:
      | ((row: { status: string; sizeMatched: string } | undefined) => void)
      | undefined;
    let probes = 0;
    let calls = 0;
    let locked = false;
    const corrections: PolymarketOutcomeCorrection[] = [];
    const rig = unitRig({
      vault: () => (locked ? "locked" : "unlocked"),
      order: async () => {
        calls += 1;
        /* The in-call reconcile's three reads answer absent; the late probe defers. */
        if (calls <= 3) {
          return Promise.resolve(undefined);
        }
        probes += 1;
        return new Promise((resolve) => {
          resolveRead = resolve;
        });
      },
    });
    rig.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    const outcome = await unitSettled(rig, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    /* The late poll's probe is in flight when the lock lands — its answer must not emit. The
       first pump advances time to the poll's deadline, the second fires it. */
    rig.timers.pump();
    rig.timers.pump();
    // oxlint-disable-next-line eslint/no-unmodified-loop-condition -- the callback bumps `probes`
    for (let i = 0; i < 20 && probes === 0; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the probe is one async hop
      await realDelay();
    }
    expect(probes).toBe(1);
    locked = true;
    rig.fire();
    resolveRead?.({ status: "LIVE", sizeMatched: "0" });
    await realDelay();
    expect(corrections).toHaveLength(0);
  });

  it("a reads-only trade never touches the wallet's subscription channel", async () => {
    const rig = unitRig({});
    await expect(
      rig.trade.quote(group, {
        kind: "limit",
        assetId: ASSET,
        side: "BUY",
        price: "0.51",
        size: "10",
        orderType: "GTC",
      }),
    ).resolves.toBeDefined();
    expect(rig.subscribes()).toBe(0);
  });
});

describe("a canceled row keeps its partial fill", () => {
  const canceledRow = (sizeMatched: string) => ({ status: "CANCELED", sizeMatched });

  it("an in-call CANCELED row resolves canceled with the row's size_matched", async () => {
    const rig = unitRig({ order: async () => Promise.resolve(canceledRow("4.5")) });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    const outcome = await unitSettled(rig, placed.outcome);
    expect(outcome).toStrictEqual({ kind: "canceled", orderId: placed.orderId, making: "4.5" });
  });

  it('a zero size_matched stays a plain cancel — making is "0"', async () => {
    const rig = unitRig({ order: async () => Promise.resolve(canceledRow("0")) });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    const outcome = await unitSettled(rig, placed.outcome);
    expect(outcome).toStrictEqual({ kind: "canceled", orderId: placed.orderId, making: "0" });
  });

  it("the late correction reports the fill the defensive DELETE raced", async () => {
    let calls = 0;
    const corrections: PolymarketOutcomeCorrection[] = [];
    const rig = unitRig({
      order: async () => {
        calls += 1;
        /* Three absent reconcile reads, then the late probe sees the row — canceled, but not
           before it had filled 4.5 of the 10. */
        return Promise.resolve(calls <= 3 ? undefined : canceledRow("4.5"));
      },
    });
    rig.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    const placed = await rig.trade.place(group, {
      kind: "limit",
      assetId: ASSET,
      side: "BUY",
      price: "0.51",
      size: "10",
      orderType: "GTC",
    });
    const outcome = await unitSettled(rig, placed.outcome);
    expect(outcome.kind).toBe("unknown");
    for (let i = 0; corrections.length === 0 && i < 200; i += 1) {
      rig.timers.pump();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the probe is async
      await realDelay();
    }
    expect(corrections).toStrictEqual([
      {
        group,
        orderId: placed.orderId,
        outcome: { kind: "canceled", orderId: placed.orderId, making: "4.5" },
      },
    ]);
  });
});

const otherId = `0x${"34".repeat(32)}`;
const ledger = (...ids: string[]) =>
  new TextEncoder().encode(
    JSON.stringify({
      format: 1,
      walletId: group.walletId,
      groupIndex: group.groupIndex,
      orders: ids.map((orderId) => ({
        orderId,
        wallet: depositWallet,
        assetId: ASSET,
        side: "BUY",
        makerAmount: "5200000",
        takerAmount: "10000000",
        createdAt: 1700000000000,
      })),
    }),
  );

// @spec WE-PM-ORDER-HASH
it.each([-31, 31])("leaves no unsent hash after %i seconds of clock skew", async (skewSeconds) => {
  const store = createMemoryEngineStore();
  const e = env({ skewSeconds }, undefined, store);
  const placed = await e.provider.trade.place(group, { ...LIMIT_BUY, side: "SELL" });
  await e.approve(placed.requestId);
  await expect(placed.outcome).rejects.toMatchObject({ category: "clock-skew" });
  expect(e.requests.filter(isOrderPost)).toHaveLength(0);
  await expect(env({}, undefined, store).provider.trade.recover(group)).resolves.toStrictEqual([]);
});

// @spec WE-PM-ORDER-HASH
it("commits recovery once after every lookup and preserves concurrent additions", async () => {
  const backing = createMemoryEngineStore();
  const storage = createAppStorage("polymarket", () => backing);
  const original = ledger(DEFAULT_ORDER_ID, otherId);
  await storage.put(group, "orders", original);
  const extra = `0x${"56".repeat(32)}`;
  let writes = 0;
  let reads = 0;
  const rig = unitRig({
    storage: {
      ...storage,
      compareExchange: async (g, name, expected, next) => {
        writes += 1;
        if (writes === 1) {
          await storage.put(g, name, ledger(DEFAULT_ORDER_ID, otherId, extra));
        }
        return storage.compareExchange(g, name, expected, next);
      },
    },
    order: async () => {
      await Promise.resolve();
      reads += 1;
      if (reads === 2) {
        throw new PolymarketError("unlock-required", "locked");
      }
      return { status: "CANCELED", sizeMatched: "4" };
    },
  });
  await expect(rig.trade.recover(group)).rejects.toMatchObject({ category: "unlock-required" });
  expect(writes).toBe(0);
  await expect(storage.get(group, "orders")).resolves.toStrictEqual(original);
  const recovered = await rig.trade.recover(group);
  expect(recovered).toMatchObject(
    [DEFAULT_ORDER_ID, otherId].map((orderId) => ({
      orderId,
      outcome: { kind: "canceled", making: "4" },
    })),
  );
  expect(writes).toBe(2);
  await expect(storage.get(group, "orders")).resolves.toStrictEqual(ledger(extra));
});

// @spec WE-PM-ORDER-HASH
it.each([true, false])(
  "delivers a fill before cleanup when lock interrupts cleanup and keeps evidence when suppressed (remain locked: %s)",
  async (stayLocked) => {
    const backing = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => backing);
    await storage.put(group, "orders", ledger(DEFAULT_ORDER_ID));
    let locked = false;
    let sawCleanup = false;
    let reads = 0;
    const rig = unitRig({
      vault: () => (locked ? "locked" : "unlocked"),
      storage: {
        ...storage,
        compareExchange: async (g, name, expected, next) => {
          sawCleanup = true;
          locked = true;
          rig.fire();
          locked = stayLocked;
          return storage.compareExchange(g, name, expected, next);
        },
      },
      order: async () =>
        Promise.resolve(++reads === 1 ? undefined : { status: "CANCELED", sizeMatched: "4" }),
    });
    const corrections: PolymarketOutcomeCorrection[] = [];
    const stop = rig.trade.corrections.subscribe((c) => {
      corrections.push(c);
    });
    await rig.trade.recover(group);
    rig.timers.pump();
    rig.timers.pump();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    stop();
    expect(sawCleanup).toBe(true);
    expect(corrections).toStrictEqual([
      {
        group,
        orderId: DEFAULT_ORDER_ID,
        outcome: { kind: "canceled", orderId: DEFAULT_ORDER_ID, making: "4" },
      },
    ]);

    // When lock lands BEFORE delivery (during account.order read), nothing is deleted and the fill
    // remains obtainable after unlock via trade.recover(group).
    const backing2 = createMemoryEngineStore();
    const storage2 = createAppStorage("polymarket", () => backing2);
    await storage2.put(group, "orders", ledger(DEFAULT_ORDER_ID));
    let locked2 = false;
    let sawCleanup2 = false;
    let reads2 = 0;
    const rig2 = unitRig({
      vault: () => (locked2 ? "locked" : "unlocked"),
      storage: {
        ...storage2,
        compareExchange: async (g, name, expected, next) => {
          sawCleanup2 = true;
          return storage2.compareExchange(g, name, expected, next);
        },
      },
      order: async () => {
        reads2 += 1;
        if (reads2 === 1) {
          return Promise.resolve(undefined);
        }
        if (reads2 === 2) {
          locked2 = true;
          rig2.fire();
          locked2 = stayLocked;
        }
        return Promise.resolve({ status: "CANCELED", sizeMatched: "4" });
      },
    });
    const suppressed: PolymarketOutcomeCorrection[] = [];
    const stop2 = rig2.trade.corrections.subscribe((c) => {
      suppressed.push(c);
    });
    await rig2.trade.recover(group);
    rig2.timers.pump();
    rig2.timers.pump();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    stop2();
    expect(suppressed).toHaveLength(0);
    expect(sawCleanup2).toBe(false);
    locked2 = false;
    await expect(rig2.trade.recover(group)).resolves.toStrictEqual([
      {
        orderId: DEFAULT_ORDER_ID,
        outcome: { kind: "canceled", orderId: DEFAULT_ORDER_ID, making: "4" },
      },
    ]);
  },
);

// @spec WE-PM-ORDER-HASH
it.each(["lock", "lock-unlock", "checkpoint", "retire"])(
  "guards the final HTTP handoff against %s",
  async (event) => {
    const backing = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => backing);
    const credentials = createPolymarketCredentials({ storage, logger: { warn: () => undefined } });
    await credentials.put(group, { owner: UNIT_SIGNER, ...API });
    const calls: Captured[] = [];
    const timers = manualTimer(Date.now());
    const now = () => timers.time;
    const http = createPolymarketHttp({
      fetch: makeFetch(
        { post: { status: 200, body: { success: false, errorMsg: "bad tick" } } },
        calls,
        now,
      ),
      now,
      setTimer: timers.setTimer,
    });
    const l2 = createPolymarketL2({
      http,
      credentials,
      signerOf: async () => Promise.resolve(UNIT_SIGNER),
      now,
    });
    let locked = false;
    let ended = false;
    const checkpoint = () => () => {
      if (ended) {
        throw new PolymarketError("unlock-required", "session ended");
      }
    };
    const rig = unitRig({
      storage,
      vault: () => (locked ? "locked" : "unlocked"),
      ...(event === "checkpoint" ? { checkpoint } : {}),
      l2: {
        ...l2,
        request: async (g, input, schema) => {
          const prepare = input.beforeDispatch;
          if (!prepare) {
            return l2.request(g, input, schema);
          }
          return l2.request(
            g,
            {
              ...input,
              beforeDispatch: async (authorized) => {
                // Pause after the ledger and last credential read, before L2 resumes the send.
                const ready = await prepare(authorized);
                ended = true;
                if (event === "retire") {
                  const current = await credentials.snapshot(g);
                  await credentials.transition(g, current, {
                    phase: "local",
                    operation: `0x${"ab".repeat(16)}`,
                  });
                } else if (event === "lock" || event === "lock-unlock") {
                  locked = true;
                  if (event === "lock-unlock") {
                    rig.fire();
                    locked = false;
                  }
                }
                return ready;
              },
            },
            schema,
          );
        },
      },
    });
    const placed = await rig.trade.place(group, { ...LIMIT_BUY, side: "SELL" });
    await expect(placed.outcome).rejects.toMatchObject({
      category: event === "retire" ? "not-enabled" : "unlock-required",
    });
    expect(ended).toBe(true);
    expect(calls.filter(isOrderPost)).toHaveLength(0);
    await expect(storage.get(group, "orders")).resolves.toBeUndefined();
  },
);

// @spec WE-PM-ORDER-HASH
it("fences POST /order against credential retirement and lock across ledger CAS", async () => {
  const SELL_201 = {
    kind: "limit" as const,
    assetId: "201",
    side: "SELL" as const,
    price: "0.52",
    size: "10",
    orderType: "GTC" as const,
  };
  const makeBook201 = () => ({ ...wireBook(), asset_id: "201" });

  // Run 2a: credential retirement while orders compareExchange is paused blocks POST /order.
  const backing1 = createMemoryEngineStore();
  const storage1 = createAppStorage("polymarket", () => backing1);
  let releaseCas1: (() => void) | undefined;
  let casEntered1 = false;
  const creds1 = createPolymarketCredentials({
    storage: storage1,
    logger: { warn: () => undefined },
  });
  await creds1.put(group, { owner: mnemonicToAccount(MNEMONIC).address, ...API });
  const reqs1: Captured[] = [];
  const timers1 = manualTimer(Date.now());
  const p1 = createPolymarketProvider({
    fetch: makeFetch({ book: makeBook201() }, reqs1, () => timers1.time),
    setTimer: timers1.setTimer,
    now: () => timers1.time,
    wallet: w.wallet,
    account: async (params: Parameters<ChainsApi["account"]>[0]) =>
      chains(w.wallet).account(params),
    credentials: creds1,
    storage: {
      ...storage1,
      compareExchange: async (g, name, expected, next) => {
        if (name === "orders" && next !== undefined) {
          casEntered1 = true;
          await new Promise<void>((resolve) => {
            releaseCas1 = resolve;
          });
        }
        return storage1.compareExchange(g, name, expected, next);
      },
    },
    networks: NETWORKS,
    requests: {
      checkpoint: w.requests.checkpoint,
      prepare: async (input) => w.requests.prepare(input),
      outcome: async (id) => w.requests.outcome(id),
    },
    random: () => new Uint8Array(8).fill(0x31),
    availability: () => "available",
    socket: () => ({
      readyState: 0,
      send: () => undefined,
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }),
    logger: { warn: () => undefined },
  });
  const placed1 = await p1.trade.place(group, SELL_201);
  await w.approve(placed1.requestId);
  await until(() => casEntered1);
  const snap1 = await creds1.snapshot(group);
  await creds1.transition(group, snap1, { phase: "local", operation: `0x${"ab".repeat(16)}` });
  await expect(creds1.get(group)).resolves.toBeUndefined();
  releaseCas1?.();
  await expect(placed1.outcome).rejects.toMatchObject({ category: "not-enabled" });
  expect(reqs1.filter(isOrderPost)).toHaveLength(0);
  await expect(storage1.get(group, "orders")).resolves.toBeUndefined();

  // Run 2b: omit optional requests.checkpoint; lock during orders CAS blocks POST /order.
  const backing2 = createMemoryEngineStore();
  const storage2 = createAppStorage("polymarket", () => backing2);
  let locked2 = false;
  let releaseCas2: (() => void) | undefined;
  let casEntered2 = false;
  const listeners2 = new Set<() => void>();
  const wallet2 = {
    subscribe: (listener: () => void) => {
      listeners2.add(listener);
      return () => {
        listeners2.delete(listener);
      };
    },
    getSnapshot: () => ({ vault: { status: locked2 ? "locked" : "unlocked" }, wallets: [] }),
  };
  const reqs2: Captured[] = [];
  const timers2 = manualTimer(Date.now());
  const p2 = createPolymarketProvider({
    fetch: makeFetch({ book: makeBook201() }, reqs2, () => timers2.time),
    setTimer: timers2.setTimer,
    now: () => timers2.time,
    wallet: wallet2 as never,
    account: async (params: Parameters<ChainsApi["account"]>[0]) =>
      chains(w.wallet).account(params),
    credentials: w.credentials,
    storage: {
      ...storage2,
      compareExchange: async (g, name, expected, next) => {
        if (name === "orders" && next !== undefined) {
          casEntered2 = true;
          await new Promise<void>((resolve) => {
            releaseCas2 = resolve;
          });
        }
        return storage2.compareExchange(g, name, expected, next);
      },
    },
    networks: NETWORKS,
    requests: {
      prepare: async (input) => w.requests.prepare(input),
      outcome: async (id) => w.requests.outcome(id),
    },
    random: () => new Uint8Array(8).fill(0x32),
    availability: () => "available",
    socket: () => ({
      readyState: 0,
      send: () => undefined,
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }),
    logger: { warn: () => undefined },
  });
  const placed2 = await p2.trade.place(group, SELL_201);
  await w.approve(placed2.requestId);
  await until(() => casEntered2);
  locked2 = true;
  for (const listener of listeners2) {
    listener();
  }
  releaseCas2?.();
  await expect(placed2.outcome).rejects.toMatchObject({ category: "unlock-required" });
  expect(reqs2.filter(isOrderPost)).toHaveLength(0);
  await expect(storage2.get(group, "orders")).resolves.toBeUndefined();
});

// @spec WE-PM-ORDER-HASH
it("drains deferred unsent reservation on reopen without removing an intervening replacement", async () => {
  const backing = createMemoryEngineStore();
  let closed = false;
  const storage = createAppStorage("polymarket", () => (closed ? undefined : backing));
  const reqs: Captured[] = [];
  const timers = manualTimer(Date.now());
  let checkpointFails = false;
  const provider = createPolymarketProvider({
    fetch: makeFetch({ orderLookup: ["absent"] }, reqs, () => timers.time),
    setTimer: timers.setTimer,
    now: () => timers.time,
    wallet: w.wallet,
    account: async (params: Parameters<ChainsApi["account"]>[0]) =>
      chains(w.wallet).account(params),
    credentials: w.credentials,
    storage: {
      ...storage,
      compareExchange: async (g, name, expected, next) => {
        const won = await storage.compareExchange(g, name, expected, next);
        if (name === "orders" && next !== undefined && won) {
          closed = true;
          checkpointFails = true;
        }
        return won;
      },
    },
    networks: NETWORKS,
    requests: {
      checkpoint: () => () => {
        if (checkpointFails) {
          throw new PolymarketError("unlock-required", "vault locked");
        }
      },
      prepare: async (input) => w.requests.prepare(input),
      outcome: async (id) => w.requests.outcome(id),
    },
    random: () => new Uint8Array(8).fill(0x33),
    availability: () => "available",
    socket: () => ({
      readyState: 0,
      send: () => undefined,
      close: () => undefined,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }),
    logger: { warn: () => undefined },
  });
  const placed = await provider.trade.place(group, LIMIT_BUY);
  await w.approve(placed.requestId);
  await expect(placed.outcome).rejects.toMatchObject({ category: "unlock-required" });
  expect(reqs.filter(isOrderPost)).toHaveLength(0);

  // Reopen the store and recover: the deferred known-unsent reservation drains with 0 CLOB reads.
  closed = false;
  checkpointFails = false;
  await expect(provider.trade.recover(group)).resolves.toStrictEqual([]);
  expect(reqs.filter((r) => r.url.pathname.startsWith("/data/order/"))).toHaveLength(0);
  await expect(storage.get(group, "orders")).resolves.toBeUndefined();

  // Verify intervening replacement (same orderId, different createdAt) is NOT removed on drain.
  const placed2 = await provider.trade.place(group, LIMIT_BUY);
  await w.approve(placed2.requestId);
  await expect(placed2.outcome).rejects.toMatchObject({ category: "unlock-required" });
  closed = false;
  checkpointFails = false;
  const raw = await storage.get(group, "orders");
  const parsed = JSON.parse(new TextDecoder().decode(raw)) as {
    format: number;
    walletId: string;
    groupIndex: number;
    orders: Array<{ orderId: string; createdAt: number }>;
  };
  const replacement = { ...parsed.orders[0], createdAt: (parsed.orders[0]?.createdAt ?? 0) + 1 };
  const replacementBytes = new TextEncoder().encode(
    JSON.stringify({ ...parsed, orders: [replacement] }),
  );
  await storage.put(group, "orders", replacementBytes);
  await expect(provider.trade.recover(group)).resolves.toMatchObject([
    { orderId: placed2.orderId, outcome: { kind: "unknown" } },
  ]);
  await expect(storage.get(group, "orders")).resolves.toStrictEqual(replacementBytes);
});

// @spec WE-PM-ORDER-HASH
it.each(["11", "-1", "NaN", "10.000000000000000001"])(
  "retains a hash on an impossible fill of %s",
  async (size_matched) => {
    const backing = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => backing);
    const original = ledger(DEFAULT_ORDER_ID);
    await storage.put(group, "orders", original);
    const e = env(
      {
        orderLookup: [
          { status: 200, body: orderRow("CANCELED", { size_matched }) },
          { status: 200, body: orderRow("MATCHED", { size_matched: "10.0000" }) },
        ],
      },
      undefined,
      backing,
    );
    await expect(e.provider.trade.recover(group)).resolves.toMatchObject([
      { outcome: { kind: "unknown" } },
    ]);
    await expect(storage.get(group, "orders")).resolves.toStrictEqual(original);
    await expect(e.provider.trade.recover(group)).resolves.toMatchObject([
      { outcome: { kind: "matched", making: "10.0000" } },
    ]);
  },
);

// @spec WE-PM-ORDER-HASH
it("retains_recoverable_order_hashes_before_dispatch", async () => {
  const makeEnvWithStore = (
    backing: ReturnType<typeof createMemoryEngineStore>,
    state: FetchState,
    opts?: { onPost?: () => Promise<void> | void; forbidPrepare?: boolean; locked?: () => boolean },
  ) => {
    const requests: Captured[] = [];
    const timers = manualTimer(Date.now());
    const baseFetch = makeFetch(state, requests, () => timers.time);
    const provider = createPolymarketProvider({
      fetch: async (input, init) => {
        const raw =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(raw);
        if (url.origin === CLOB_HOST && url.pathname === "/order" && init?.method === "POST") {
          await opts?.onPost?.();
        }
        return baseFetch(input, init);
      },
      setTimer: timers.setTimer,
      now: () => timers.time,
      wallet: w.wallet,
      account: async (params: Parameters<ChainsApi["account"]>[0]) =>
        chains(w.wallet).account(params),
      credentials: w.credentials,
      storage: createAppStorage("polymarket", () => (opts?.locked?.() ? undefined : backing)),
      networks: NETWORKS,
      requests: {
        prepare: async (input) => {
          if (opts?.forbidPrepare) {
            throw new Error("prepare must not be called during recovery");
          }
          return w.requests.prepare(input);
        },
        outcome: async (id) => w.requests.outcome(id),
      },
      random: () => new Uint8Array(8).fill(0x22),
      availability: () => "available",
      socket: () => ({
        readyState: 0,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      }),
      logger: { warn: () => undefined },
    });
    return { provider, requests, timers };
  };

  // 1. Pre-dispatch persistence + crash-before-reply reconciled across restart with zero re-signing.
  const store1 = createMemoryEngineStore();
  let seenAtDispatch: Uint8Array | undefined;
  let placedId = "";
  const e1 = makeEnvWithStore(
    store1,
    {
      post: () => {
        throw new Error("process crashed after dispatch");
      },
      orderLookup: ["absent", "absent", "absent"],
    },
    {
      onPost: async () => {
        seenAtDispatch = await store1
          .collection("apps.polymarket")
          .get(`${group.walletId}/${group.groupIndex}/orders`);
      },
    },
  );
  const placed = await e1.provider.trade.place(group, LIMIT_BUY);
  placedId = placed.orderId;
  await w.approve(placed.requestId);
  await settled(e1, placed.outcome);
  expect(seenAtDispatch).toBeDefined();
  const persisted = JSON.parse(new TextDecoder().decode(seenAtDispatch)) as {
    orders: Array<{ orderId: string; wallet: string; assetId: string; side: string }>;
  };
  expect(persisted.orders).toHaveLength(1);
  expect(persisted.orders[0]).toMatchObject({
    orderId: placedId,
    wallet: depositWallet,
    assetId: ASSET,
    side: "BUY",
  });

  // Restart with a fresh provider over the same encrypted store and forbid signing/POST.
  const e2 = makeEnvWithStore(
    store1,
    { orderLookup: [{ status: 200, body: orderRow("LIVE", { id: placedId }) }] },
    { forbidPrepare: true },
  );
  const recovered = await e2.provider.trade.recover(group);
  expect(recovered).toStrictEqual([
    { orderId: placedId, outcome: { kind: "resting", orderId: placedId } },
  ]);
  expect(e2.requests.filter(isOrderPost)).toHaveLength(0);
  await expect(e2.provider.trade.recover(group)).resolves.toStrictEqual([]);

  // 2. Vault locked before POST dispatch sends zero POST /order calls.
  let locked = false;
  const storeLocked = createMemoryEngineStore();
  const eLocked = makeEnvWithStore(
    storeLocked,
    { post: { status: 200, body: { success: true, orderID: "x", status: "live" } } },
    { locked: () => locked },
  );
  const lockedPlaced = await eLocked.provider.trade.place(group, LIMIT_BUY);
  locked = true;
  await w.approve(lockedPlaced.requestId);
  await expect(lockedPlaced.outcome).rejects.toMatchObject({ category: "unlock-required" });
  expect(eLocked.requests.filter(isOrderPost)).toHaveLength(0);

  // 3. 404, spoofed late probe(), and spoofed recover() retain order hash; later MATCHED clears it.
  const storeRetain = createMemoryEngineStore();
  const eCrash = makeEnvWithStore(storeRetain, {
    post: () => {
      throw new Error("dropped");
    },
    orderLookup: ["absent", "absent", "absent"],
  });
  const pRetain = await eCrash.provider.trade.place(group, LIMIT_BUY);
  await w.approve(pRetain.requestId);
  await settled(eCrash, pRetain.outcome);
  const eSpoof = makeEnvWithStore(
    storeRetain,
    {
      orderLookup: [
        "absent",
        {
          status: 200,
          body: orderRow("CANCELED", { id: pRetain.orderId, side: "SELL", size_matched: "0" }),
        },
        {
          status: 200,
          body: orderRow("LIVE", {
            id: pRetain.orderId,
            maker_address: "0x0000000000000000000000000000000000000099",
          }),
        },
        { status: 200, body: orderRow("MATCHED", { id: pRetain.orderId, size_matched: "10" }) },
      ],
    },
    { forbidPrepare: true },
  );
  const lateCorrections: PolymarketOutcomeCorrection[] = [];
  const stopCorrections = eSpoof.provider.trade.corrections.subscribe((c) => {
    lateCorrections.push(c);
  });
  await expect(eSpoof.provider.trade.recover(group)).resolves.toStrictEqual([
    { orderId: pRetain.orderId, outcome: { kind: "unknown", orderId: pRetain.orderId } },
  ]);
  // Advance past RECONCILE_LATE_POLL_MS so probe() completes its read of the spoofed CANCELED row.
  for (
    let i = 0;
    i < 50 && eSpoof.requests.filter((r) => r.url.pathname.startsWith("/data/order/")).length < 2;
    i += 1
  ) {
    eSpoof.timers.pump();
    // oxlint-disable-next-line eslint/no-await-in-loop -- wait for async probe read
    await realDelay();
  }
  await realDelay();
  stopCorrections();
  expect(eSpoof.requests.filter((r) => r.url.pathname.startsWith("/data/order/"))).toHaveLength(2);
  expect(lateCorrections).toStrictEqual([]);
  const ordersKey = `${group.walletId}/${group.groupIndex}/orders`;
  const afterSpoofProbe = await storeRetain.collection("apps.polymarket").get(ordersKey);
  expect(afterSpoofProbe).toBeDefined();
  expect(new TextDecoder().decode(afterSpoofProbe)).toContain(pRetain.orderId);

  await expect(eSpoof.provider.trade.recover(group)).resolves.toStrictEqual([
    { orderId: pRetain.orderId, outcome: { kind: "unknown", orderId: pRetain.orderId } },
  ]);
  await expect(eSpoof.provider.trade.recover(group)).resolves.toStrictEqual([
    {
      orderId: pRetain.orderId,
      outcome: { kind: "matched", orderId: pRetain.orderId, making: "10" },
    },
  ]);
  await expect(eSpoof.provider.trade.recover(group)).resolves.toStrictEqual([]);

  // 3b. In-call reconcile() rejects spoofed 0/+2s/+5s rows and retains the persisted order hash.
  const storeSpoofReconcile = createMemoryEngineStore();
  const eSpoofReconcile = makeEnvWithStore(storeSpoofReconcile, {
    post: () => {
      throw new Error("dropped");
    },
    orderLookup: [
      { status: 200, body: orderRow("CANCELED", { side: "SELL", size_matched: "0" }) },
      { status: 200, body: orderRow("LIVE", { asset_id: "999" }) },
      { status: 200, body: orderRow("MATCHED", { id: `0x${"ff".repeat(32)}` }) },
    ],
  });
  const pSpoofRec = await eSpoofReconcile.provider.trade.place(group, LIMIT_BUY);
  await w.approve(pSpoofRec.requestId);
  const spoofRecOutcome = await settled(eSpoofReconcile, pSpoofRec.outcome);
  expect(spoofRecOutcome).toMatchObject({ kind: "unknown", orderId: pSpoofRec.orderId });
  const afterSpoofRec = await storeSpoofReconcile.collection("apps.polymarket").get(ordersKey);
  expect(afterSpoofRec).toBeDefined();
  expect(new TextDecoder().decode(afterSpoofRec)).toContain(pSpoofRec.orderId);

  // 4. Corrupt encrypted ledger throws unavailable and preserves unreadable bytes.
  const storeCorrupt = createMemoryEngineStore();
  const corruptKey = `${group.walletId}/${group.groupIndex}/orders`;
  const garbage = new TextEncoder().encode("{corrupt");
  await storeCorrupt.collection("apps.polymarket").put(corruptKey, garbage);
  const eCorrupt = makeEnvWithStore(storeCorrupt, {}, { forbidPrepare: true });
  await expect(eCorrupt.provider.trade.recover(group)).rejects.toMatchObject({
    category: "unavailable",
  });
  await expect(storeCorrupt.collection("apps.polymarket").get(corruptKey)).resolves.toStrictEqual(
    garbage,
  );

  // Another writer fills the ledger or records this exact hash while approval is pending.
  const assertContended = async (count: number) => {
    const backing = createMemoryEngineStore();
    const concurrent = makeEnvWithStore(backing, {
      post: { status: 200, body: { success: false, errorMsg: "bad tick" } },
    });
    const pending = await concurrent.provider.trade.place(group, LIMIT_BUY);
    const orders = Array.from({ length: count }, (_, i) => ({
      ...persisted.orders[0],
      orderId: count === 1 ? pending.orderId : `0x${i.toString(16).padStart(64, "0")}`,
    }));
    const bytes = new TextEncoder().encode(JSON.stringify({ ...persisted, orders }));
    const collection = backing.collection("apps.polymarket");
    await collection.put(ordersKey, bytes);
    await w.approve(pending.requestId);
    await expect(pending.outcome).rejects.toMatchObject({ category: "busy" });
    expect(concurrent.requests.filter(isOrderPost)).toHaveLength(0);
    await expect(collection.get(ordersKey)).resolves.toStrictEqual(bytes);
  };
  await assertContended(64);
  await assertContended(1);

  // 5. V3 schedules: crash, zero to three misses, resolution and empty recovery up to length four.
  const schedules = [
    ["reject", "recover-empty"],
    ["crash", "recover-404", "recover-404", "recover-404"],
  ];
  for (const status of ["recover-live", "recover-matched", "recover-canceled"]) {
    for (let misses = 0; misses <= 2; misses += 1) {
      const absent = Array.from({ length: misses }, () => "recover-404");
      schedules.push(["crash", ...absent, status, "recover-empty"].slice(0, 4));
    }
  }
  const runRecoverSchedule = async (seq: ReadonlyArray<string>) => {
    const s = createMemoryEngineStore();
    let curOrderId = "";
    let status: "absent" | "LIVE" | "MATCHED" | "CANCELED" = "absent";
    const eSched = makeEnvWithStore(s, {
      post:
        seq[0] === "reject"
          ? { status: 200, body: { success: false, errorMsg: "bad tick" } }
          : () => {
              throw new Error("crash");
            },
      orderLookup: ["absent", "absent", "absent"],
    });
    const rec = await eSched.provider.trade.place(group, LIMIT_BUY);
    curOrderId = rec.orderId;
    await w.approve(rec.requestId);
    await settled(eSched, rec.outcome);
    for (const step of seq.slice(1)) {
      if (step === "recover-404") {
        status = "absent";
      } else if (step === "recover-live") {
        status = "LIVE";
      } else if (step === "recover-matched") {
        status = "MATCHED";
      } else if (step === "recover-canceled") {
        status = "CANCELED";
      }
      const next = makeEnvWithStore(
        s,
        {
          orderLookup: [
            status === "absent"
              ? "absent"
              : { status: 200, body: orderRow(status, { id: curOrderId }) },
          ],
        },
        { forbidPrepare: true },
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential crash/restart steps depend on prior persisted ledger
      const out = await next.provider.trade.recover(group);
      expect(next.requests.filter(isOrderPost)).toHaveLength(0);
      expect(next.requests.filter(isCancelDelete)).toHaveLength(0);
      const unknown = out.filter((row) => row.outcome.kind === "unknown");
      expect(unknown).toStrictEqual(
        step === "recover-404"
          ? [{ orderId: curOrderId, outcome: { kind: "unknown", orderId: curOrderId } }]
          : [],
      );
      const expectedIds = step === "recover-empty" ? [] : [curOrderId];
      expect(out.map((r) => r.orderId)).toStrictEqual(expectedIds);
    }
  };
  for (const seq of schedules) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- schedules share one RequestController instance
    await runRecoverSchedule(seq);
  }
});

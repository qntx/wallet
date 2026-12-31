import { readFileSync } from "node:fs";

/**
 * `trade.*` end to end on the real Node kernel: the provider signs through
 * `hyperliquid(wallet).signL1` with the enabled agent of exactly that group, posts the exact signed
 * action (the signature is independently recovered against the nktkas L1 hash and the phantom-Agent
 * typed data), and maps every outcome — including unknown POST outcomes reconciled by cloid, never
 * retried.
 */
import { createL1ActionHash } from "@nktkas/hyperliquid/signing";
import { recoverTypedDataAddress } from "viem";
import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import type { ChainsApi } from "@qntx/wallet/chains";
import { sessions } from "@qntx/wallet/sessions";

import { HyperliquidError } from "../src/apps/hyperliquid/errors.ts";
import { createHyperliquidProvider } from "../src/apps/hyperliquid/provider.ts";
import type {
  HyperliquidProvider,
  HyperliquidProviderInternals,
} from "../src/apps/hyperliquid/provider.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { EngineStore } from "../src/store/port.ts";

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

const fixture = (name: string): { response: unknown } =>
  JSON.parse(
    readFileSync(new URL(`fixtures/hyperliquid/testnet/${name}.json`, import.meta.url), "utf8"),
  ) as { response: unknown };

const MIDS = { BTC: "57957.5", ETH: "4000", "PURR/USDC": "0.5" };

/** The account with a BTC position, for close(). */
const STATE = {
  assetPositions: [
    {
      type: "oneWay",
      position: {
        coin: "BTC",
        szi: "0.5",
        leverage: { type: "cross", value: 5 },
        entryPx: "57000",
        positionValue: "28978.75",
        unrealizedPnl: "0",
        returnOnEquity: "0",
        liquidationPx: "0",
        marginUsed: "5795",
        maxLeverage: 40,
        cumFunding: { allTime: "0", sinceOpen: "0", sinceChange: "0" },
      },
    },
  ],
  marginSummary: {
    accountValue: "10000",
    totalNtlPos: "28978.75",
    totalRawUsd: "10000",
    totalMarginUsed: "5795",
  },
  crossMarginSummary: {
    accountValue: "10000",
    totalNtlPos: "28978.75",
    totalRawUsd: "10000",
    totalMarginUsed: "5795",
  },
  crossMaintenanceMarginUsed: "0",
  withdrawable: "4000",
};

type Posted = { readonly endpoint: "info" | "exchange"; readonly body: Record<string, unknown> };

const manualTimer = () => {
  const queue: Array<{ at: number; fn: () => unknown; cancelled: boolean }> = [];
  const timers = {
    setTimer: (ms: number, fn: () => unknown) => {
      const entry = { at: timers.now() + ms, fn, cancelled: false };
      queue.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    now: () => timers.time,
    time: NOW,
    /** Advance to the next pending timer's time and fire everything due. */
    pump: () => {
      const due = queue
        .filter((entry) => !entry.cancelled && entry.at <= timers.time)
        .toSorted((a, b) => a.at - b.at);
      const [next] = queue.filter((entry) => !entry.cancelled).toSorted((a, b) => a.at - b.at);
      for (const entry of due) {
        entry.cancelled = true;
        entry.fn();
      }
      if (due.length === 0 && next !== undefined) {
        timers.time = next.at;
      }
      return queue.some((entry) => !entry.cancelled);
    },
    pending: () => queue.some((entry) => !entry.cancelled),
  };
  return timers;
};

type FetchAnswers = {
  readonly info?: (body: Record<string, unknown>) => unknown;
  readonly exchange?: (body: Record<string, unknown>) => unknown;
  readonly exchangeError?: (body: Record<string, unknown>) => unknown;
  /** Extra ms the server's Date header is ahead of the device clock — skews the estimate. */
  readonly serverOffset?: number;
};

const serve = (posted: Posted[], timers: ReturnType<typeof manualTimer>, answers: FetchAnswers) => {
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const endpoint = String(url).endsWith("/exchange") ? "exchange" : "info";
    posted.push({ endpoint, body });
    const headers = { date: new Date(timers.time + (answers.serverOffset ?? 0)).toUTCString() };
    if (endpoint === "exchange") {
      if (answers.exchangeError !== undefined) {
        throw new Error("connection reset");
      }
      return Response.json(
        (await answers.exchange?.(body)) ?? { status: "ok", response: { type: "default" } },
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
                : body["type"] === "clearinghouseState"
                  ? STATE
                  : body["type"] === "orderStatus"
                    ? { status: "unknownOid" }
                    : { status: "err", response: `unhandled info ${String(body["type"])}` }
        : override;
    return Response.json(response, { headers });
  };
  return fetch;
};

const LOGGER = { warn: () => undefined };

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

const rig = async (
  posted: Posted[],
  timers: ReturnType<typeof manualTimer>,
  answers: FetchAnswers = {},
  builderFor?: (group: {
    walletId: string;
    groupIndex: number;
  }) => { readonly address: string; readonly feeRateTenthsBps: number } | undefined,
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
  const store = createMemoryEngineStore();
  let seed = 7;
  const provider = createHyperliquidProvider({
    storage: createAppStorage("hyperliquid", () => store),
    network: "Testnet",
    fetch: serve(posted, timers, answers),
    now: timers.now,
    setTimer: timers.setTimer,
    wallet,
    account: async (params: Parameters<ChainsApi["account"]>[0]) => chains(wallet).account(params),
    random: (length) => new Uint8Array(length).fill(seed++),
    logger: LOGGER,
    ...(builderFor === undefined ? {} : { builderFor }),
  });
  return { provider, signCalls: () => signCalls, wallet, walletId };
};

const AGENT_TYPES = {
  EIP712Domain: [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
  ],
  Agent: [
    { name: "source", type: "string" },
    { name: "connectionId", type: "bytes32" },
  ],
} as const;

/** Recover the signer of the posted body and check it is the agent — posted == signed. */
const verifyPosted = async (posted: Posted, agent: string): Promise<void> => {
  const { body } = posted;
  const { action } = body;
  const { nonce } = body;
  const signature = body["signature"] as { r: string; s: string; v: number };
  expect(signature).toMatchObject({ v: expect.any(Number) });
  expect([27, 28]).toContain(signature.v);
  expect(body["vaultAddress"]).toBeUndefined();
  const hash = createL1ActionHash({
    action: action as Parameters<typeof createL1ActionHash>[0]["action"],
    nonce: nonce as number,
    expiresAfter: body["expiresAfter"] as number,
  });
  const recovered = await recoverTypedDataAddress({
    domain: {
      name: "Exchange",
      version: "1",
      chainId: 1337n,
      verifyingContract: "0x0000000000000000000000000000000000000000",
    },
    types: AGENT_TYPES,
    primaryType: "Agent",
    message: { source: "b", connectionId: hash },
    signature: `0x${signature.r.slice(2)}${signature.s.slice(2)}${signature.v.toString(16)}`,
  });
  expect(recovered.toLowerCase()).toBe(agent.toLowerCase());
};

const category = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HyperliquidError) {
      return error.category;
    }
    throw error;
  }
  throw new Error("expected rejection");
};

const exchangePost = (posted: Posted[]): Posted | undefined =>
  posted.find((entry) => entry.endpoint === "exchange");

const mustPost = (post: Posted | undefined): Posted => {
  if (post === undefined) {
    throw new Error("no exchange post");
  }
  return post;
};

/* The kernel caps agents at 16 per wallet — reuse records across tests. */
const agents = new Map<string, string>();

const createEnabledAgent = async (
  provider: Omit<HyperliquidProvider, "approveBuilder"> & HyperliquidProviderInternals,
  wallet: Wallet,
  walletId: string,
  groupIndex = 0,
  validUntil = NOW + DAY,
): Promise<string> => {
  const key = `${groupIndex}:${validUntil}`;
  let address = agents.get(key);
  if (address === undefined) {
    address = await sessions(wallet).create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner: { walletId, groupIndex },
      scope: "Testnet",
      name: `a${groupIndex}t`,
      validUntil,
    });
    agents.set(key, address);
  }
  /* A cached agent loses its opened mark on lock+unlock — reopen it before signing. */
  await sessions(wallet).open(address, VERIFY);
  await provider.agents.refresh();
  provider.agents.markEnabled(address);
  return address;
};

const GROUP = (walletId: string, groupIndex = 0) => ({ walletId, groupIndex });

describe("hyperliquid trade on the node host", () => {
  it("signs and posts the exact action — the signature recovers to the agent", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({
        status: "ok",
        response: { type: "order", data: { statuses: [{ resting: { oid: 987654321 } }] } },
      }),
    });
    const agent = await createEnabledAgent(provider, wallet, walletId);

    const result = await provider.trade.place(GROUP(walletId), {
      coin: "BTC",
      side: "buy",
      size: "0.05",
      order: { kind: "limit", price: "58000", tif: "Gtc" },
    });

    expect(result.outcomes).toStrictEqual([
      { kind: "resting", oid: 987654321, cloid: "0x07070707070707070707070707070707" },
    ]);
    expect(result.price).toBe("58000");
    const post = mustPost(exchangePost(posted));
    await verifyPosted(post, agent);
    const action = post.body["action"] as {
      type: string;
      orders: Array<Record<string, unknown>>;
      grouping: string;
    };
    expect(action.type).toBe("order");
    expect(action.grouping).toBe("na");
    // BTC is index 3 in the recorded testnet meta (szDecimals 5).
    expect(action.orders[0]).toStrictEqual({
      a: 3,
      b: true,
      p: "58000",
      s: "0.05",
      r: false,
      t: { limit: { tif: "Gtc" } },
      c: "0x07070707070707070707070707070707",
    });
    expect(post.body["nonce"]).toBe(NOW);
    expect(post.body["expiresAfter"]).toBe(NOW + 15_000);
  });

  it("prices a market order off the mid with the slippage cap returned", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({
        status: "ok",
        response: {
          type: "order",
          data: { statuses: [{ filled: { totalSz: "0.05", avgPx: "58000", oid: 1 } }] },
        },
      }),
    });
    await createEnabledAgent(provider, wallet, walletId);

    const result = await provider.trade.place(GROUP(walletId), {
      coin: "BTC",
      side: "buy",
      size: "0.05",
      order: { kind: "market", slippageBps: 100 },
    });

    // 57957.5 × 1.01 = 58537.075 → rounded down to 5 significant figures (≤1 decimal).
    expect(result.price).toBe("58537");
    expect(result.outcomes[0]?.kind).toBe("filled");
    const action = exchangePost(posted)?.body["action"] as {
      orders: Array<{ t: { limit: { tif: string } } }>;
    };
    expect(action.orders[0]?.t.limit.tif).toBe("Ioc");
  });

  it("attaches reduce-only opposite-side TP/SL children under normalTpsl", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({
        status: "ok",
        response: {
          type: "order",
          data: {
            statuses: [{ resting: { oid: 1 } }, "waitingForTrigger", "waitingForTrigger"],
          },
        },
      }),
    });
    await createEnabledAgent(provider, wallet, walletId);

    await provider.trade.place(GROUP(walletId), {
      coin: "BTC",
      side: "buy",
      size: "0.1",
      order: { kind: "limit", price: "58000" },
      takeProfit: { triggerPx: "60000", market: false, price: "60000" },
      stopLoss: { triggerPx: "55000", market: false, price: "54000" },
    });

    const action = exchangePost(posted)?.body["action"] as {
      grouping: string;
      orders: Array<Record<string, unknown>>;
    };
    expect(action.grouping).toBe("normalTpsl");
    expect(action.orders).toHaveLength(3);
    const [entry, tp, sl] = action.orders;
    expect(entry?.["r"]).toBe(false);
    expect(tp).toMatchObject({
      b: false,
      r: true,
      s: "0.1",
      t: { trigger: { isMarket: false, triggerPx: "60000", tpsl: "tp" } },
    });
    expect(sl).toMatchObject({
      b: false,
      r: true,
      s: "0.1",
      t: { trigger: { isMarket: false, triggerPx: "55000", tpsl: "sl" } },
    });
    expect(tp?.["c"]).toBeTypeOf("string");
    expect(sl?.["c"]).toBeTypeOf("string");
  });

  it("never signs for another group's agent", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers);
    await createEnabledAgent(provider, wallet, walletId, 0);

    await expect(
      category(
        provider.trade.place(GROUP(walletId, 1), {
          coin: "BTC",
          side: "buy",
          size: "1",
          order: { kind: "limit", price: "58000" },
        }),
      ),
    ).resolves.toBe("not-enabled");
    expect(signCalls()).toBe(0);
    expect(exchangePost(posted)).toBeUndefined();
  });

  it("refuses to sign when the vault is locked", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers);
    const agent = await createEnabledAgent(provider, wallet, walletId);
    await wallet.vault.lock();

    await expect(
      category(
        provider.trade.place(GROUP(walletId), {
          coin: "BTC",
          side: "buy",
          size: "1",
          order: { kind: "limit", price: "58000" },
        }),
      ),
    ).resolves.toBe("unlock-required");
    expect(posted.filter((entry) => entry.endpoint === "exchange")).toHaveLength(0);
    // Unlock again for the shared wallet.
    await wallet.vault.unlock({ kind: "password", password: PASSWORD });
    expect(agent).toMatch(/^0x/);
  });

  it("requires reauthorization when the enabled agent has expired", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers);
    await createEnabledAgent(provider, wallet, walletId, 0, NOW + 60_000);
    timers.time = NOW + 61_000;

    await expect(
      category(
        provider.trade.place(GROUP(walletId), {
          coin: "BTC",
          side: "buy",
          size: "1",
          order: { kind: "limit", price: "58000" },
        }),
      ),
    ).resolves.toBe("reauthorization-required");
    expect(signCalls()).toBe(0);
    timers.time = NOW;
  });

  it("latches a missing-wallet rejection naming the agent itself", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    let agent = "";
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({
        status: "err",
        response: `User or API Wallet ${agent} does not exist`,
      }),
    });
    agent = await createEnabledAgent(provider, wallet, walletId);

    const params = {
      coin: "BTC",
      side: "buy" as const,
      size: "1",
      order: { kind: "limit" as const, price: "58000" },
    };
    await expect(category(provider.trade.place(GROUP(walletId), params))).resolves.toBe(
      "reauthorization-required",
    );
    expect(signCalls()).toBe(1);
    expect(posted.filter((entry) => entry.endpoint === "exchange")).toHaveLength(1);

    // The rejected agent latches: the same call fails at require() — no sign, no post.
    await expect(category(provider.trade.place(GROUP(walletId), params))).resolves.toBe(
      "reauthorization-required",
    );
    expect(signCalls()).toBe(1);
    expect(posted.filter((entry) => entry.endpoint === "exchange")).toHaveLength(1);
  });

  it("a missing-wallet rejection naming another address is plain rejected — the agent still signs", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    let calls = 0;
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers, {
      exchange: () => {
        calls += 1;
        // oxlint-disable-next-line vitest/no-conditional-in-test -- the scripted server rejects only the first signature
        return calls === 1
          ? {
              status: "err",
              response:
                "User or API Wallet 0x0000000000000000000000000000000000000000 does not exist",
            }
          : {
              status: "ok",
              response: { type: "order", data: { statuses: [{ resting: { oid: 42 } }] } },
            };
      },
    });
    await createEnabledAgent(provider, wallet, walletId);

    const params = {
      coin: "BTC",
      side: "buy" as const,
      size: "1",
      order: { kind: "limit" as const, price: "58000" },
    };
    await expect(category(provider.trade.place(GROUP(walletId), params))).resolves.toBe("rejected");
    const retry = await provider.trade.place(GROUP(walletId), params);
    expect(retry.outcomes[0]).toMatchObject({ kind: "resting", oid: 42 });
    expect(signCalls()).toBe(2);
    expect(posted.filter((entry) => entry.endpoint === "exchange")).toHaveLength(2);
  });

  it("latches a missing-deposit rejection", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({ status: "err", response: "Must deposit before performing actions" }),
    });
    await createEnabledAgent(provider, wallet, walletId);

    const params = {
      coin: "BTC",
      side: "buy" as const,
      size: "1",
      order: { kind: "limit" as const, price: "58000" },
    };
    await expect(category(provider.trade.place(GROUP(walletId), params))).resolves.toBe(
      "reauthorization-required",
    );
    await expect(category(provider.trade.place(GROUP(walletId), params))).resolves.toBe(
      "reauthorization-required",
    );
    expect(signCalls()).toBe(1);
    expect(posted.filter((entry) => entry.endpoint === "exchange")).toHaveLength(1);
  });

  it("other err responses map to rejected without latching the agent", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers, {
      exchange: () => ({ status: "err", response: "Insufficient margin" }),
    });
    await createEnabledAgent(provider, wallet, walletId);

    await expect(
      category(
        provider.trade.place(GROUP(walletId), {
          coin: "BTC",
          side: "buy",
          size: "1",
          order: { kind: "limit", price: "58000" },
        }),
      ),
    ).resolves.toBe("rejected");
    expect(signCalls()).toBe(1);
  });

  it("a sign primes the skew estimate with an info read when none exists", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, wallet, walletId } = await rig(posted, timers, {});
    await createEnabledAgent(provider, wallet, walletId);
    /* The registry's verified list is kernel state — enabling touched no wire endpoint, so the
       clock has no estimate and the sign must fetch one first. */
    expect(posted).toHaveLength(0);
    await provider.trade.cancel(GROUP(walletId), [{ coin: "BTC", oid: 1 }]);
    /* The clock's estimate comes from a response's Date header: the action's own meta read
       primes it, so an info read always lands before the exchange POST. */
    const exchange = posted.findIndex((entry) => entry.endpoint === "exchange");
    const firstInfo = posted.findIndex((entry) => entry.endpoint === "info");
    expect(firstInfo).toBeGreaterThanOrEqual(0);
    expect(firstInfo).toBeLessThan(exchange);
  });

  it("a user-signed send primes the estimate the same way and refuses on a skewed clock", async () => {
    const priming: Posted[] = [];
    const { provider: fresh, walletId } = await rig(priming, manualTimer(), {});
    /* This rig wires no request pipeline — assertClock runs before it, so the priming read is
       still observable before the refusal. */
    await fresh.userSigned
      .usdSend(GROUP(walletId), { destination: `0x${"00".repeat(20)}`, amount: "1" })
      .catch(() => undefined);
    const infoPosts = priming.filter((entry) => entry.endpoint === "info");
    expect(infoPosts.some((entry) => entry.body["type"] === "allMids")).toBe(true);

    const skewed: Posted[] = [];
    const { provider, walletId: id2 } = await rig(skewed, manualTimer(), {
      serverOffset: 10_000,
    });
    await expect(
      category(
        provider.userSigned.usdSend(GROUP(id2), {
          destination: `0x${"00".repeat(20)}`,
          amount: "1",
        }),
      ),
    ).resolves.toBe("clock-skew");
    expect(exchangePost(skewed)).toBeUndefined();
  });

  it("refuses to sign when the device clock is beyond the skew bound", async () => {
    const posted: Posted[] = [];
    const timers = manualTimer();
    const { provider, signCalls, wallet, walletId } = await rig(posted, timers, {
      serverOffset: 10_000,
    });
    await createEnabledAgent(provider, wallet, walletId);

    await expect(
      category(
        provider.trade.place(GROUP(walletId), {
          coin: "BTC",
          side: "buy",
          size: "1",
          order: { kind: "limit", price: "58000" },
        }),
      ),
    ).resolves.toBe("clock-skew");
    expect(signCalls()).toBe(0);
    expect(exchangePost(posted)).toBeUndefined();
  });
});

const isApproveAgentPost = (row: { endpoint: string; body: Record<string, unknown> }): boolean =>
  row.endpoint === "exchange" &&
  (row.body["action"] as { type?: string } | undefined)?.type === "approveAgent";

// @spec WE-HL-AGENT-180D
it("binds_agent_approval_to_180_days", async () => {
  const {
    HL_ENABLE,
    manualTimer: appTimer,
    pumpUntil,
    until,
    world,
  } = await import("./apps-helpers.ts");
  const start = Date.now() - 10_000;
  const timers = appTimer(start);
  const w = await world(0, { timers, now: () => timers.time });
  try {
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    // Enable binds validUntil to exact 180 elapsed days from the pre-create clock read.
    const enabling = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    const id = w.state()?.requestId;
    expect(id).toBeDefined();
    await w.approve(String(id));
    await enabling;
    const expected = start + 180 * DAY;
    const approved = w.posted.find(isApproveAgentPost);
    const action = approved?.body["action"] as { agentName: string; agentAddress: string };
    expect(action.agentName).toBe(`qntx-test valid_until ${expected}`);
    expect(w.state()?.agent?.validUntil).toBe(expected);
    expect(w.state()?.status).toBe("enabled");
    const enabledList = await sessions(w.wallet).list();
    const agentCountAfterEnable = enabledList.length;

    // Remote listing with mismatched validUntil (179d) must reject confirmation.
    const badStart = start + 5000;
    timers.time = badStart;
    w.hl.noAutoList = true;
    w.hl.exchange = (body) => {
      const a = body["action"] as { agentAddress: string; agentName: string };
      const [name] = a.agentName.split(" ");
      w.hl.listed.set(a.agentAddress, {
        address: a.agentAddress,
        name: String(name),
        validUntil: badStart + 179 * DAY,
      });
      return { status: "ok", response: { type: "default" } };
    };
    const renewing = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
    let renewError: unknown;
    let settled = false;
    void renewing
      .catch((error: unknown) => {
        renewError = error;
      })
      .finally(() => {
        settled = true;
      });
    await until(() => w.state()?.requestId !== undefined);
    const renewId = w.state()?.requestId;
    expect(renewId).toBeDefined();
    const renewAction = () =>
      w.posted.findLast(isApproveAgentPost)?.body["action"] as {
        agentAddress: string;
        agentName: string;
      };
    await w.approve(String(renewId));
    await pumpUntil(timers, () => settled, 300);
    expect(settled).toBe(true);
    expect(renewAction().agentName).toBe(`qntx-test valid_until ${badStart + 180 * DAY}`);
    expect(renewError).toMatchObject({ category: "unavailable" });
    expect(w.state()?.status).not.toBe("enabled");
    expect(agentCountAfterEnable).toBeGreaterThanOrEqual(1);
  } finally {
    await w.destroy();
  }

  // Clock ahead of the kernel's 180-day limit rejects without storing a new agent record.
  const aheadTimers = appTimer(Date.now() + 10_000);
  const w2 = await world(1, { timers: aheadTimers, now: () => aheadTimers.time });
  try {
    await w2.apps.acknowledgeTerms(w2.group, "hyperliquid");
    const beforeList = await sessions(w2.wallet).list();
    await expect(w2.apps.enable(w2.group, "hyperliquid", HL_ENABLE)).rejects.toMatchObject({
      code: "invalid-input",
    });
    const afterList = await sessions(w2.wallet).list();
    expect(afterList).toHaveLength(beforeList.length);
  } finally {
    await w2.destroy();
  }
});

// @spec WE-HL-ORDER-LIMITS
it("binds_orders_to_reviewed_limits_and_economics", async () => {
  const BUILDER = "0x1111111111111111111111111111111111111111";
  const okExchange = () => ({
    status: "ok",
    response: { type: "order", data: { statuses: [{ resting: { oid: 1 } }] } },
  });

  // 1. Market & close reviewed price cap: adverse move aborts before signing, favorable succeeds.
  let posted: Posted[] = [];
  let timers = manualTimer();
  let r = await rig(posted, timers, { exchange: okExchange });
  await createEnabledAgent(r.provider, r.wallet, r.walletId);
  const g = GROUP(r.walletId);
  // Buy mid 57957.5 * 1.01 = 58537.075 -> 58537 > reviewed 58500
  await expect(
    category(
      r.provider.trade.place(g, {
        coin: "BTC",
        side: "buy",
        size: "0.05",
        order: { kind: "market", slippageBps: 100, price: "58500" },
      }),
    ),
  ).resolves.toBe("invalid-input");
  // Sell mid 57957.5 * 0.99 = 57377.925 -> 57378 < reviewed 57400
  await expect(
    category(
      r.provider.trade.place(g, {
        coin: "BTC",
        side: "sell",
        size: "0.05",
        order: { kind: "market", slippageBps: 100, price: "57400" },
      }),
    ),
  ).resolves.toBe("invalid-input");
  // Close short BTC (-0.5) buys at 58537 > reviewed 58500
  await expect(
    category(r.provider.trade.close(g, { coin: "BTC", slippageBps: 100, price: "58500" })),
  ).resolves.toBe("invalid-input");
  // Malformed reviewed price rejects before signing.
  await expect(
    category(
      r.provider.trade.place(g, {
        coin: "BTC",
        side: "buy",
        size: "0.05",
        order: { kind: "market", slippageBps: 100, price: "0" },
      }),
    ),
  ).resolves.toBe("invalid-input");
  expect(r.signCalls()).toBe(0);
  expect(exchangePost(posted)).toBeUndefined();

  // Favorable reviewed price passes and posts the rounded slippage cap.
  const okMkt = await r.provider.trade.place(g, {
    coin: "BTC",
    side: "buy",
    size: "0.05",
    order: { kind: "market", slippageBps: 100, price: "58600" },
  });
  expect(okMkt.price).toBe("58537");
  expect(r.signCalls()).toBe(1);

  // 2. Limit rounding is never worse than user price (buy down, sell up).
  expect(
    r.provider.quote.limit({
      price: "58123.4",
      size: "0.05",
      side: "buy",
      szDecimals: 5,
      market: "perp",
    }).price,
  ).toBe("58123");
  expect(
    r.provider.quote.limit({
      price: "58123.4",
      size: "0.05",
      side: "sell",
      szDecimals: 5,
      market: "perp",
    }).price,
  ).toBe("58124");

  // 3. Min notional (< 10) and leverage bounds before signing.
  const beforeBounds = r.signCalls();
  await expect(
    category(
      r.provider.trade.place(g, {
        coin: "BTC",
        side: "buy",
        size: "0.0001",
        order: { kind: "limit", price: "58000" },
      }),
    ),
  ).resolves.toBe("invalid-input");
  await expect(
    category(r.provider.trade.setLeverage(g, { coin: "BTC", leverage: 0, marginMode: "cross" })),
  ).resolves.toBe("invalid-input");
  await expect(
    category(r.provider.trade.setLeverage(g, { coin: "BTC", leverage: 500, marginMode: "cross" })),
  ).resolves.toBe("invalid-input");
  expect(r.signCalls()).toBe(beforeBounds);

  // 4. Agent notional, asset size and leverage caps reject with limit-exceeded (0 POSTs).
  posted = [];
  timers = manualTimer();
  const capped = await rig(posted, timers, { exchange: okExchange });
  const cappedAddr = await sessions(capped.wallet).create({
    scheme: "hyperliquid-l1-agent",
    limits: { notional: "100", maxLeverage: 2, assets: [{ asset: 3, size: "0.01" }] },
    verify: VERIFY,
    owner: GROUP(capped.walletId, 2),
    scope: "Testnet",
    name: "hl-cap",
    validUntil: Date.now() + 7 * DAY,
  });
  await sessions(capped.wallet).open(cappedAddr, VERIFY);
  await capped.provider.agents.refresh();
  capped.provider.agents.markEnabled(cappedAddr);
  const gCap = GROUP(capped.walletId, 2);
  await expect(
    category(
      capped.provider.trade.place(gCap, {
        coin: "BTC",
        side: "buy",
        size: "0.005",
        order: { kind: "limit", price: "58000" },
      }),
    ),
  ).resolves.toBe("limit-exceeded");
  await expect(
    category(
      capped.provider.trade.place(gCap, {
        coin: "BTC",
        side: "sell",
        size: "0.02",
        order: { kind: "limit", price: "58000" },
      }),
    ),
  ).resolves.toBe("limit-exceeded");
  await expect(
    category(
      capped.provider.trade.setLeverage(gCap, { coin: "BTC", leverage: 5, marginMode: "cross" }),
    ),
  ).resolves.toBe("limit-exceeded");
  expect(exchangePost(posted)).toBeUndefined();

  // 5. Builder fee: approved attaches {b, f}; unapproved omits; invalid rate/address aborts before sign.
  let activeBuilder: { address: string; feeRateTenthsBps: number } | undefined = {
    address: BUILDER,
    feeRateTenthsBps: 10,
  };
  posted = [];
  timers = manualTimer();
  r = await rig(posted, timers, { exchange: okExchange }, () => activeBuilder);
  await createEnabledAgent(r.provider, r.wallet, r.walletId);
  const gBuilder = GROUP(r.walletId);
  await r.provider.trade.place(gBuilder, {
    coin: "BTC",
    side: "buy",
    size: "0.05",
    order: { kind: "limit", price: "58000" },
  });
  expect(
    (mustPost(exchangePost(posted)).body["action"] as { builder?: unknown }).builder,
  ).toStrictEqual({
    b: BUILDER,
    f: 10,
  });
  posted.length = 0;
  activeBuilder = undefined;
  await r.provider.trade.place(gBuilder, {
    coin: "BTC",
    side: "buy",
    size: "0.05",
    order: { kind: "limit", price: "58000" },
  });
  expect(
    (mustPost(exchangePost(posted)).body["action"] as { builder?: unknown }).builder,
  ).toBeUndefined();

  const signsBeforeBadBuilder = r.signCalls();
  for (const bad of [
    { address: BUILDER, feeRateTenthsBps: 0 },
    { address: BUILDER, feeRateTenthsBps: 101 },
    { address: BUILDER, feeRateTenthsBps: 1.5 },
    { address: "0xbad", feeRateTenthsBps: 10 },
  ]) {
    activeBuilder = bad;
    posted.length = 0;
    // oxlint-disable-next-line eslint/no-await-in-loop -- mutate builder per case.
    await expect(
      category(
        r.provider.trade.place(gBuilder, {
          coin: "BTC",
          side: "buy",
          size: "0.05",
          order: { kind: "limit", price: "58000" },
        }),
      ),
    ).resolves.toBe("invalid-input");
    expect(exchangePost(posted)).toBeUndefined();
  }
  expect(r.signCalls()).toBe(signsBeforeBadBuilder);

  // 6. Clock drift ±6 s rejects before signing; ±4 s succeeds.
  for (const offset of [6000, -6000]) {
    posted = [];
    timers = manualTimer();
    // oxlint-disable-next-line eslint/no-await-in-loop -- independent skew rigs.
    const skewed = await rig(posted, timers, { serverOffset: offset, exchange: okExchange });
    // oxlint-disable-next-line eslint/no-await-in-loop -- independent skew rigs.
    await createEnabledAgent(skewed.provider, skewed.wallet, skewed.walletId);
    // oxlint-disable-next-line eslint/no-await-in-loop -- independent skew rigs.
    await expect(
      category(
        skewed.provider.trade.place(GROUP(skewed.walletId), {
          coin: "BTC",
          side: "buy",
          size: "0.05",
          order: { kind: "limit", price: "58000" },
        }),
      ),
    ).resolves.toBe("clock-skew");
    expect(skewed.signCalls()).toBe(0);
    expect(exchangePost(posted)).toBeUndefined();
  }
  for (const offset of [4000, -4000]) {
    posted = [];
    timers = manualTimer();
    // oxlint-disable-next-line eslint/no-await-in-loop -- independent skew rigs.
    const ok = await rig(posted, timers, { serverOffset: offset, exchange: okExchange });
    // oxlint-disable-next-line eslint/no-await-in-loop -- independent skew rigs.
    await createEnabledAgent(ok.provider, ok.wallet, ok.walletId);
    // oxlint-disable-next-line eslint/no-await-in-loop -- independent skew rigs.
    const res = await ok.provider.trade.place(GROUP(ok.walletId), {
      coin: "BTC",
      side: "buy",
      size: "0.05",
      order: { kind: "limit", price: "58000" },
    });
    expect(res.outcomes[0]?.kind).toBe("resting");
    expect(ok.signCalls()).toBe(1);
  }
});

// @spec WE-HL-DEPOSIT
it("quotes_cctp_minimum_and_verifies_deposit", async () => {
  const { manualTimer: worldTimer, world } = await import("./apps-helpers.ts");
  const BURN = `0x${"ab".repeat(32)}`;
  const LEDGER = `0x${"cd".repeat(32)}`;
  const timers = worldTimer(Date.now() - 10_000);
  const receipts = new Map<string, { readonly status: "0x1" | "0x0" }>();
  let ledger: ReadonlyArray<Record<string, unknown>> = [];
  const w = await world(70, {
    timers,
    now: () => timers.time,
    hl: {
      iris: {
        status: 200,
        body: [
          {
            finalityThreshold: 1000,
            minimumFee: 10,
            forwardFee: { low: 100_000, med: 200_000, high: 300_000 },
          },
        ],
      },
      arb: { allowance: 0n, burnLimit: 50_000_000n, receipts },
      info: (body) =>
        new Map<string, unknown>([["userNonFundingLedgerUpdates", ledger]]).get(
          String(body["type"]),
        ),
    },
  });
  try {
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    // minimum = ceil((300_000 + 1) * 10_000 / (10_000 - 10)) = 300_302
    const minExpected = 300_302n;
    const fund = w.provider.fund as typeof w.provider.fund & {
      readonly quoteDeposit: (
        group: typeof w.group,
        params: { readonly amount: bigint; readonly dex?: "perps" | "spot" },
      ) => Promise<Record<string, unknown>>;
      readonly depositStatus: (
        group: typeof w.group,
        params: {
          readonly burnTxHash: string;
          readonly minAmount: bigint;
          readonly since: number;
        },
      ) => Promise<Record<string, unknown>>;
    };

    // Below minimum / zero / above burn limit refuse before any approval prompt opens.
    await expect(fund.quoteDeposit(w.group, { amount: 0n })).rejects.toMatchObject({
      category: "invalid-input",
    });
    await expect(fund.quoteDeposit(w.group, { amount: minExpected - 1n })).rejects.toMatchObject({
      category: "invalid-input",
    });
    await expect(
      w.provider.fund.deposit(w.group, { amount: minExpected - 1n, fee: "normal" }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    await expect(
      w.provider.fund.deposit(w.group, { amount: 50_000_001n, fee: "normal" }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    expect(w.requests.getState().requests).toStrictEqual({});

    // Quote returns exact CCTP minimum, fee, netMinimum, burnLimit, timing, and allowance state.
    const quoted = await fund.quoteDeposit(w.group, { amount: 5_000_000n });
    expect(quoted).toMatchObject({
      network: "eip155:421614",
      amount: 5_000_000n,
      minimum: minExpected,
      maxFee: 305_000n,
      netMinimum: 4_695_000n,
      burnLimit: 50_000_000n,
      expectedSeconds: 20,
      allowance: 0n,
      approvalRequired: true,
      dex: "perps",
    });

    // Short allowance opens only evm-approve; sufficient allowance opens evm-cctp.
    const first = await w.provider.fund.deposit(w.group, { amount: 5_000_000n, fee: "normal" });
    expect(first.kind).toBe("approval-required");
    expect(Object.values(w.requests.getState().requests).map((r) => r.method)).toStrictEqual([
      "evm-approve",
    ]);

    w.hl.arb = { allowance: 5_000_000n, burnLimit: 50_000_000n, receipts };
    const second = await w.provider.fund.deposit(w.group, { amount: 5_000_000n, fee: "normal" });
    expect.assert(second.kind === "deposit");
    expect(w.requests.getState().requests[second.deposit.requestId]?.method).toBe("evm-cctp");

    const since = timers.time;
    // Malformed burn hash or non-positive minAmount rejects before RPC.
    await expect(
      fund.depositStatus(w.group, { burnTxHash: "0xbad", minAmount: 4_695_000n, since }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    await expect(
      fund.depositStatus(w.group, { burnTxHash: BURN, minAmount: 0n, since }),
    ).rejects.toMatchObject({ category: "invalid-input" });

    // Stale ledger entry without confirmed Arbitrum burn stays pending (burnConfirmed: false).
    ledger = [{ time: since + 1000, hash: LEDGER, delta: { type: "deposit", usdc: "4.695" } }];
    await expect(
      fund.depositStatus(w.group, { burnTxHash: BURN, minAmount: 4_695_000n, since }),
    ).resolves.toStrictEqual({ status: "pending", burnTxHash: BURN, burnConfirmed: false });

    // Reverted Arbitrum burn rejects explicitly.
    receipts.set(BURN, { status: "0x0" });
    await expect(
      fund.depositStatus(w.group, { burnTxHash: BURN, minAmount: 4_695_000n, since }),
    ).rejects.toMatchObject({ category: "rejected" });

    // Confirmed Arbitrum burn without matching L1 credit remains pending (burnConfirmed: true).
    receipts.set(BURN, { status: "0x1" });
    ledger = [{ time: since + 1000, hash: LEDGER, delta: { type: "deposit", usdc: "4.694999" } }];
    await expect(
      fund.depositStatus(w.group, { burnTxHash: BURN, minAmount: 4_695_000n, since }),
    ).resolves.toStrictEqual({ status: "pending", burnTxHash: BURN, burnConfirmed: true });

    // Confirmed Arbitrum burn + qualifying Hyperliquid ledger deposit confirms credited.
    ledger = [{ time: since + 1000, hash: LEDGER, delta: { type: "deposit", usdc: "4.695" } }];
    await expect(
      fund.depositStatus(w.group, { burnTxHash: BURN, minAmount: 4_695_000n, since }),
    ).resolves.toStrictEqual({
      status: "credited",
      burnTxHash: BURN,
      amount: 4_695_000n,
      time: since + 1000,
      ledgerHash: LEDGER,
    });
  } finally {
    await w.destroy();
  }

  // Malformed Iris response and zero localMinter fail closed before approval.
  const badIris = await world(71, {
    timers: worldTimer(Date.now() - 10_000),
    hl: { iris: { status: 200, body: [] } },
  });
  try {
    await badIris.apps.acknowledgeTerms(badIris.group, "hyperliquid");
    await expect(
      (
        badIris.provider.fund as typeof badIris.provider.fund & {
          readonly quoteDeposit: (
            group: typeof badIris.group,
            params: { readonly amount: bigint },
          ) => Promise<unknown>;
        }
      ).quoteDeposit(badIris.group, { amount: 5_000_000n }),
    ).rejects.toMatchObject({ category: "unavailable" });
    expect(badIris.requests.getState().requests).toStrictEqual({});
  } finally {
    await badIris.destroy();
  }

  const zeroMinter = await world(72, {
    timers: worldTimer(Date.now() - 10_000),
    hl: { arb: { minter: `0x${"0".repeat(40)}` } },
  });
  try {
    await zeroMinter.apps.acknowledgeTerms(zeroMinter.group, "hyperliquid");
    await expect(
      (
        zeroMinter.provider.fund as typeof zeroMinter.provider.fund & {
          readonly quoteDeposit: (
            group: typeof zeroMinter.group,
            params: { readonly amount: bigint },
          ) => Promise<unknown>;
        }
      ).quoteDeposit(zeroMinter.group, { amount: 5_000_000n }),
    ).rejects.toMatchObject({ category: "unavailable" });
    expect(zeroMinter.requests.getState().requests).toStrictEqual({});
  } finally {
    await zeroMinter.destroy();
  }
});

// @spec WE-HL-WITHDRAW
it("quotes_withdrawal_and_confirms_credit", async () => {
  const { manualTimer: worldTimer, restartableStore, world } = await import("./apps-helpers.ts");
  const LEDGER = `0x${"ef".repeat(32)}`;
  const DEST = "0x1234567890abcdef1234567890abcdef12345678";
  const openStore = restartableStore();
  const withdrawable = "100";
  let ledger: ReadonlyArray<Record<string, unknown>> = [];
  let submittedNonce = 0;

  type WithdrawApi = {
    readonly quoteWithdraw: (
      group: { readonly walletId: string; readonly groupIndex: number },
      params: { readonly destination: string; readonly amount: string },
    ) => Promise<Record<string, unknown>>;
    readonly withdrawStatus: (group: {
      readonly walletId: string;
      readonly groupIndex: number;
    }) => Promise<Record<string, unknown> | undefined>;
  };

  const t1 = worldTimer(Date.now() - 10_000);
  const w1 = await world(73, {
    timers: t1,
    now: () => t1.time,
    openStore,
    hl: {
      arb: { balance: 10_000_000n },
      info: (body) =>
        new Map<string, unknown>([
          ["clearinghouseState", { assetPositions: [], withdrawable }],
          ["userNonFundingLedgerUpdates", ledger],
        ]).get(String(body["type"])),
      exchange: (body) => {
        const action = body["action"] as { readonly time: number };
        submittedNonce = action.time;
        throw new Error("dropped");
      },
    },
  });
  try {
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    const tr = w1.provider.transfer as typeof w1.provider.transfer & WithdrawApi;

    // Exact decimal quote: 25 -> 1 venue fee -> 24 net; 25.123456 -> 24.123456 net.
    await expect(
      tr.quoteWithdraw(w1.group, { destination: DEST, amount: "25" }),
    ).resolves.toMatchObject({
      destination: DEST,
      network: "eip155:421614",
      amount: "25",
      venueFee: "1",
      netAmount: "24",
      expectedSeconds: 300,
      withdrawable: "100",
    });
    await expect(
      tr.quoteWithdraw(w1.group, { destination: DEST, amount: "25.123456" }),
    ).resolves.toMatchObject({ netAmount: "24.123456" });

    // Failure paths before signing: <= fee, malformed decimal, bad destination, > withdrawable.
    for (const bad of [
      { destination: DEST, amount: "1" },
      { destination: DEST, amount: "0.5" },
      { destination: DEST, amount: "0" },
      { destination: DEST, amount: "1.1234567" },
      { destination: DEST, amount: "abc" },
      { destination: "0xbad", amount: "25" },
      { destination: DEST, amount: "101" },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- independent invalid inputs.
      await expect(tr.quoteWithdraw(w1.group, bad)).rejects.toMatchObject({
        category: "invalid-input",
      });
    }
    expect(w1.requests.getState().requests).toStrictEqual({});

    // Dropped POST preserves pending withdrawal record and resolves unknown.
    const pending = await w1.provider.transfer.withdraw(w1.group, {
      destination: DEST,
      amount: "25",
    });
    await w1.approve(pending.requestId);
    await expect(pending.outcome).resolves.toStrictEqual({ kind: "unknown" });
    expect(submittedNonce).toBeGreaterThan(0);
  } finally {
    await w1.wallet.vault.lock();
    await w1.destroy();
  }

  // Restart on the same encrypted store: blind re-signing is refused until credit confirms.
  const t2 = worldTimer(Date.now() - 5000);
  const w2 = await world(73, {
    timers: t2,
    now: () => t2.time,
    openStore,
    hl: {
      arb: { balance: 10_000_000n },
      info: (body) =>
        new Map<string, unknown>([
          ["clearinghouseState", { assetPositions: [], withdrawable }],
          ["userNonFundingLedgerUpdates", ledger],
        ]).get(String(body["type"])),
    },
  });
  try {
    const tr2 = w2.provider.transfer as typeof w2.provider.transfer & WithdrawApi;
    await expect(
      w2.provider.transfer.withdraw(w2.group, { destination: DEST, amount: "25" }),
    ).rejects.toMatchObject({ category: "busy" });
    expect(w2.requests.getState().requests).toStrictEqual({});

    // 1. Not yet recorded on venue ledger.
    await expect(tr2.withdrawStatus(w2.group)).resolves.toMatchObject({
      status: "pending",
      venueRecorded: false,
      withdrawal: {
        nonce: submittedNonce,
        destination: DEST,
        amount: "25",
        venueFee: "1",
        netAmount: "24",
      },
    });

    // 2. Recorded on venue ledger, but Arbitrum USDC not yet credited (+24 USDC missing).
    ledger = [
      {
        time: t2.time,
        hash: LEDGER,
        delta: { type: "withdraw", usdc: "25", nonce: submittedNonce, fee: "1" },
      },
    ];
    await expect(tr2.withdrawStatus(w2.group)).resolves.toMatchObject({
      status: "pending",
      venueRecorded: true,
    });
    await expect(
      w2.provider.transfer.withdraw(w2.group, { destination: DEST, amount: "25" }),
    ).rejects.toMatchObject({ category: "busy" });

    // 3. Arbitrum USDC balance reflects +24_000_000n -> credited & pending record cleared.
    w2.hl.arb = { balance: 34_000_000n };
    await expect(tr2.withdrawStatus(w2.group)).resolves.toMatchObject({
      status: "credited",
      amount: "24",
      time: t2.time,
      ledgerHash: LEDGER,
    });
    await expect(tr2.withdrawStatus(w2.group)).resolves.toBeUndefined();
  } finally {
    await w2.destroy();
  }

  // Explicit venue rejection clears the pending withdrawal record so caller can retry.
  const t3 = worldTimer(Date.now() - 5000);
  const w3 = await world(74, {
    timers: t3,
    now: () => t3.time,
    openStore: restartableStore(),
    hl: {
      arb: { balance: 0n },
      exchange: () => ({ status: "err", response: "insufficient balance" }),
    },
  });
  try {
    await w3.apps.acknowledgeTerms(w3.group, "hyperliquid");
    const tr3 = w3.provider.transfer as typeof w3.provider.transfer & WithdrawApi;
    const rej = await w3.provider.transfer.withdraw(w3.group, {
      destination: DEST,
      amount: "25",
    });
    await w3.approve(rej.requestId);
    await expect(rej.outcome).rejects.toMatchObject({ category: "rejected" });
    await expect(tr3.withdrawStatus(w3.group)).resolves.toBeUndefined();
  } finally {
    await w3.destroy();
  }
});

const isRevokeAction = (
  p: { endpoint: string; body: Record<string, unknown> },
  type: string,
): boolean => p.endpoint === "exchange" && (p.body["action"] as { type?: string }).type === type;

const approveSequential = async (
  w: {
    readonly state: () => { readonly requestId?: string } | undefined;
    readonly approve: (id: string) => Promise<void>;
  },
  until: (cond: () => boolean) => Promise<void>,
  done: () => boolean,
): Promise<void> => {
  const seen = new Set<string>();
  for (let i = 0; i < 4 && !done(); i++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- approve sequential prompts.
    await until(() => {
      const id = w.state()?.requestId;
      return (id !== undefined && !seen.has(id)) || done();
    });
    const id = w.state()?.requestId;
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      // oxlint-disable-next-line eslint/no-await-in-loop -- approve sequential prompts.
      await w.approve(id);
    }
  }
};

const pumpUntilError = async (
  timers: { readonly pump: () => boolean },
  state: () => { readonly error?: unknown } | undefined,
  tick: () => Promise<void>,
): Promise<void> => {
  for (let i = 0; i < 120 && state()?.error === undefined; i++) {
    timers.pump();
    // oxlint-disable-next-line eslint/no-await-in-loop -- advance polling cadence.
    await tick();
  }
};

const rejectBuilderRevoke = (body: Record<string, unknown>): Record<string, unknown> =>
  (body["action"] as { type?: string }).type === "approveBuilderFee"
    ? { status: "err", response: "builder revoke refused" }
    : { status: "ok", response: { type: "default" } };

const actionField = (
  entry: { readonly body: Record<string, unknown> } | undefined,
  key: string,
): unknown => (entry?.body["action"] as Record<string, unknown> | undefined)?.[key];

const isRevokeClean = (w: {
  readonly state: () => { readonly status?: string; readonly step?: string } | undefined;
}): boolean => w.state()?.status === "disabled" && w.state()?.step === undefined;

const counterRandom = () => {
  let n = 1;
  return (length: number): Uint8Array => new Uint8Array(length).fill(n++);
};

// @spec WE-HL-REVOKE
it("confirms_agent_and_builder_fee_revocation", { timeout: 20_000 }, async () => {
  const {
    HL_ENABLE,
    manualTimer: worldTimer,
    tick,
    until,
    world,
  } = await import("./apps-helpers.ts");
  const BUILDER = {
    address: "0x1111111111111111111111111111111111111111",
    feeRateTenthsBps: 10,
  };

  // 1. Happy path: disable({ revoke: true }) removes both agent key and builder fee authority.
  const w1 = await world(75, { builder: BUILDER, random: counterRandom() });
  try {
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    const en1 = w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE);
    await approveSequential(w1, until, () => w1.state()?.status === "enabled");
    await en1;
    const oldAgent = w1.state()?.agent?.address;
    expect(oldAgent).toMatch(/^0x/);
    expect(w1.hl.maxBuilderFee).toBe(10000);

    const dis1 = w1.apps.disable(w1.group, "hyperliquid", { revoke: true, verify: VERIFY });
    await approveSequential(w1, until, () => isRevokeClean(w1));
    await dis1;

    expect(w1.state()).toMatchObject({ status: "disabled" });
    expect(w1.state()?.step).toBeUndefined();
    expect(w1.state()?.builder).toBeUndefined();
    expect(w1.state()?.error).toBeUndefined();
    expect(w1.hl.maxBuilderFee).toBe(0);
    expect([...w1.hl.listed.values()].some((a) => a.address === oldAgent)).toBe(false);
    await expect(w1.apps.authorities(w1.group)).resolves.toStrictEqual([]);
    const builderRevokes = w1.posted.filter((p) => isRevokeAction(p, "approveBuilderFee"));
    expect(builderRevokes).toHaveLength(2);
    expect(actionField(builderRevokes[1], "maxFeeRate")).toBe("0%");
  } finally {
    await w1.destroy();
  }

  // 2. Partial failure: agent removed remotely, builder fee revocation rejected -> explicit error
  //    preserving step="revoke" and builder="approved"; retry skips redundant agent revoke.
  const w2 = await world(76, { builder: BUILDER, random: counterRandom() });
  try {
    await w2.apps.acknowledgeTerms(w2.group, "hyperliquid");
    const en2 = w2.apps.enable(w2.group, "hyperliquid", HL_ENABLE);
    await approveSequential(w2, until, () => w2.state()?.status === "enabled");
    await en2;

    w2.hl.exchange = rejectBuilderRevoke;
    const dis2 = w2.apps.disable(w2.group, "hyperliquid", { revoke: true, verify: VERIFY });
    void dis2.catch(() => undefined);
    await approveSequential(w2, until, () => w2.state()?.error !== undefined);
    await expect(dis2).rejects.toMatchObject({
      category: "incomplete-revocation",
      remaining: { agent: false, builderFee: true },
    });
    expect(w2.state()).toMatchObject({
      status: "disabled",
      step: "revoke",
      builder: "approved",
      error: { category: "incomplete-revocation" },
    });
    await expect(w2.apps.authorities(w2.group)).resolves.toMatchObject([
      { app: "hyperliquid", authority: { kind: "builder-fee", holder: BUILDER.address } },
    ]);

    const agentPostsBeforeRetry = w2.posted.filter((p) => isRevokeAction(p, "approveAgent")).length;
    w2.hl.exchange = () => ({ status: "ok", response: { type: "default" } });
    const retry = w2.apps.disable(w2.group, "hyperliquid", { revoke: true, verify: VERIFY });
    await approveSequential(w2, until, () => w2.state()?.step === undefined);
    await retry;
    expect(w2.posted.filter((p) => isRevokeAction(p, "approveAgent"))).toHaveLength(
      agentPostsBeforeRetry,
    );
    expect(w2.hl.maxBuilderFee).toBe(0);
    expect(w2.state()?.step).toBeUndefined();
    expect(w2.state()?.builder).toBeUndefined();
    expect(w2.state()?.error).toBeUndefined();
    await expect(w2.apps.authorities(w2.group)).resolves.toStrictEqual([]);
  } finally {
    await w2.destroy();
  }

  // 3. Partial failure: agent remote removal fails while builder fee remains active.
  const t3 = worldTimer(Date.now() - 5000);
  const w3 = await world(77, {
    timers: t3,
    now: () => t3.time,
    builder: BUILDER,
    random: counterRandom(),
  });
  try {
    await w3.apps.acknowledgeTerms(w3.group, "hyperliquid");
    const en3 = w3.apps.enable(w3.group, "hyperliquid", HL_ENABLE);
    await approveSequential(w3, until, () => w3.state()?.status === "enabled");
    await en3;

    w3.hl.noAutoList = true;
    const dis3 = w3.apps.disable(w3.group, "hyperliquid", { revoke: true, verify: VERIFY });
    void dis3.catch(() => undefined);
    await until(() => w3.state()?.requestId !== undefined);
    await w3.approve(String(w3.state()?.requestId));
    await pumpUntilError(t3, () => w3.state(), tick);
    await expect(dis3).rejects.toMatchObject({
      category: "incomplete-revocation",
      remaining: { agent: true, builderFee: true },
    });
    expect(w3.state()).toMatchObject({
      status: "disabled",
      step: "revoke",
      builder: "approved",
      error: { category: "incomplete-revocation" },
    });
  } finally {
    await w3.destroy();
  }
});

const wrapStoreFailRevokeDelete = (open: () => Promise<EngineStore>) => {
  return async (): Promise<EngineStore> => {
    const store = await open();
    return {
      ...store,
      collection: (name) => {
        const col = store.collection(name);
        if (name !== "apps.hyperliquid") {
          return col;
        }
        return {
          ...col,
          delete: async (key) => {
            if (key.includes("/revoke-")) {
              throw new Error("disk full on revoke delete");
            }
            return col.delete(key);
          },
        };
      },
    };
  };
};

// @spec WE-HL-WITHDRAW
it("handles early withdraw rejection and vault lock without unhandled rejection or masking", async () => {
  const { restartableStore, world } = await import("./apps-helpers.ts");
  const DEST = "0x1234567890abcdef1234567890abcdef12345678";

  // Case A: approval rejected before caller awaits pending.outcome emits no unhandledRejection.
  const w1 = await world(78, { openStore: restartableStore(), hl: { arb: { balance: 0n } } });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    const pending = await w1.provider.transfer.withdraw(w1.group, {
      destination: DEST,
      amount: "25",
    });
    w1.requests.reject(pending.requestId);
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
    expect(unhandled).toStrictEqual([]);
    await expect(pending.outcome).rejects.toMatchObject({
      name: "HyperliquidError",
      category: "approval-rejected",
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await w1.destroy();
  }

  // Case B: vault locked while /exchange POST is in flight; venue err still surfaces as rejected.
  let enteredExchange: (() => void) | undefined;
  let releaseExchange: (() => void) | undefined;
  const exchangeStarted = new Promise<void>((resolve) => {
    enteredExchange = resolve;
  });
  const exchangeGate = new Promise<void>((resolve) => {
    releaseExchange = resolve;
  });
  const w2 = await world(79, {
    openStore: restartableStore(),
    hl: {
      arb: { balance: 0n },
      exchange: async () => {
        enteredExchange?.();
        await exchangeGate;
        return { status: "err", response: "insufficient balance" };
      },
    },
  });
  try {
    await w2.apps.acknowledgeTerms(w2.group, "hyperliquid");
    const pending = await w2.provider.transfer.withdraw(w2.group, {
      destination: DEST,
      amount: "25",
    });
    await w2.approve(pending.requestId);
    await exchangeStarted;
    await w2.wallet.vault.lock();
    releaseExchange?.();
    await expect(pending.outcome).rejects.toMatchObject({
      name: "HyperliquidError",
      category: "rejected",
      message: "insufficient balance",
    });
  } finally {
    await w2.destroy();
  }
});

const maybeThrowBuilderRead = (body: Record<string, unknown>, fail: () => boolean) => {
  if (body["type"] === "maxBuilderFee" && fail()) {
    throw new Error("info down");
  }
  return undefined;
};

// @spec WE-HL-REVOKE
it(
  "preserves incomplete revocation across reconcile and fails closed on builder fee checks",
  { timeout: 25_000 },
  async () => {
    const {
      HL_ENABLE,
      manualTimer: worldTimer,
      restartableStore,
      tick,
      until,
      world,
    } = await import("./apps-helpers.ts");
    const BUILDER = {
      address: "0x1111111111111111111111111111111111111111",
      feeRateTenthsBps: 10,
    };

    // (a) reconcile (in-session and across lock+unlock) keeps step="revoke" and builder="approved";
    // (b) retrying while maxBuilderFee info read throws fails closed with builderFee: true.
    let failBuilderRead = false;
    const open1 = restartableStore();
    const w1 = await world(80, {
      builder: BUILDER,
      openStore: open1,
      random: counterRandom(),
      hl: {
        info: (body) => maybeThrowBuilderRead(body, () => failBuilderRead),
      },
    });
    try {
      await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
      const en1 = w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE);
      await approveSequential(w1, until, () => w1.state()?.status === "enabled");
      await en1;

      w1.hl.exchange = rejectBuilderRevoke;
      const dis1 = w1.apps.disable(w1.group, "hyperliquid", { revoke: true, verify: VERIFY });
      void dis1.catch(() => undefined);
      await approveSequential(w1, until, () => w1.state()?.error !== undefined);
      await expect(dis1).rejects.toMatchObject({
        category: "incomplete-revocation",
        remaining: { agent: false, builderFee: true },
      });

      await w1.apps.reconcile(w1.group);
      expect(w1.state()).toMatchObject({
        status: "disabled",
        step: "revoke",
        builder: "approved",
      });

      await w1.wallet.vault.lock();
      await until(() => w1.apps.getState().locked);
      await w1.wallet.vault.unlock(VERIFY);
      await until(() => w1.state()?.step === "revoke");
      expect(w1.state()).toMatchObject({
        status: "disabled",
        step: "revoke",
        builder: "approved",
      });

      failBuilderRead = true;
      await expect(
        w1.apps.disable(w1.group, "hyperliquid", { revoke: true, verify: VERIFY }),
      ).rejects.toMatchObject({
        category: "incomplete-revocation",
        remaining: { agent: false, builderFee: true },
      });
      expect(w1.state()).toMatchObject({
        status: "disabled",
        step: "revoke",
        builder: "approved",
        error: { category: "incomplete-revocation" },
      });
    } finally {
      await w1.destroy();
    }

    // (c) after local disable({ revoke: false }) clears in-memory builder, revoke checks remote
    //     maxBuilderFee and reports { agent: true, builderFee: true } when agent removal fails.
    const t2 = worldTimer(Date.now() - 5000);
    const w2 = await world(81, {
      timers: t2,
      now: () => t2.time,
      builder: BUILDER,
      random: counterRandom(),
    });
    try {
      await w2.apps.acknowledgeTerms(w2.group, "hyperliquid");
      const en2 = w2.apps.enable(w2.group, "hyperliquid", HL_ENABLE);
      await approveSequential(w2, until, () => w2.state()?.status === "enabled");
      await en2;

      await w2.apps.disable(w2.group, "hyperliquid", { revoke: false });
      expect(w2.state()?.builder).toBeUndefined();
      w2.hl.noAutoList = true;
      const dis2 = w2.apps.disable(w2.group, "hyperliquid", { revoke: true, verify: VERIFY });
      void dis2.catch(() => undefined);
      await until(() => w2.state()?.requestId !== undefined);
      await w2.approve(String(w2.state()?.requestId));
      await pumpUntilError(t2, () => w2.state(), tick);
      await expect(dis2).rejects.toMatchObject({
        category: "incomplete-revocation",
        remaining: { agent: true, builderFee: true },
      });
      expect(w2.state()).toMatchObject({
        status: "disabled",
        step: "revoke",
        builder: "approved",
        error: { category: "incomplete-revocation" },
      });
    } finally {
      await w2.destroy();
    }

    // (d) local clearRevoke storage failure after both remote authorities confirm 0 logs a warning
    //     and resolves cleanly without throwing incomplete-revocation.
    const w3 = await world(82, {
      builder: BUILDER,
      openStore: wrapStoreFailRevokeDelete(restartableStore()),
      random: counterRandom(),
    });
    try {
      await w3.apps.acknowledgeTerms(w3.group, "hyperliquid");
      const en3 = w3.apps.enable(w3.group, "hyperliquid", HL_ENABLE);
      await approveSequential(w3, until, () => w3.state()?.status === "enabled");
      await en3;

      const dis3 = w3.apps.disable(w3.group, "hyperliquid", { revoke: true, verify: VERIFY });
      await approveSequential(w3, until, () => isRevokeClean(w3));
      await expect(dis3).resolves.toBeUndefined();
      expect(w3.state()).toMatchObject({ status: "disabled" });
      expect(w3.state()?.step).toBeUndefined();
      expect(w3.state()?.builder).toBeUndefined();
      expect(w3.state()?.error).toBeUndefined();
      expect(w3.warns.some((msg) => msg.includes("revoke"))).toBe(true);
    } finally {
      await w3.destroy();
    }
  },
);

const declinedBuilderInfo = (body: Record<string, unknown>, failBuilder: () => boolean) => {
  const type = String(body["type"]);
  if (type === "maxBuilderFee" && failBuilder()) {
    throw new Error("info down");
  }
  if (type === "metaAndAssetCtxs") {
    return fixture("metaAndAssetCtxs").response;
  }
  if (type === "spotMetaAndAssetCtxs") {
    return fixture("spotMetaAndAssetCtxs").response;
  }
  if (type === "allMids") {
    return { BTC: "57957.5" };
  }
  return undefined;
};

const orderOkExchange = (body: Record<string, unknown>) =>
  (body["action"] as { type?: string }).type === "order"
    ? {
        status: "ok",
        response: { type: "order", data: { statuses: [{ resting: { oid: 987654321 } }] } },
      }
    : { status: "ok", response: { type: "default" } };

const hasNextRequest = (
  w: { readonly state: () => { readonly requestId?: string } | undefined },
  prev: string,
): boolean => {
  const id = w.state()?.requestId;
  return id !== undefined && id !== prev;
};

// @spec WE-HL-REVOKE
it(
  "does not promote declined or sub-rate builder state during revoke or reconcile",
  { timeout: 25_000 },
  async () => {
    const { HL_ENABLE, until, world } = await import("./apps-helpers.ts");
    const BUILDER = {
      address: "0x1111111111111111111111111111111111111111",
      feeRateTenthsBps: 10,
    };

    // Case A: declined builder (maxBuilderFee = 0) + transient read error in reconcile
    let failBuilderRead = false;
    const w1 = await world(83, {
      builder: BUILDER,
      random: counterRandom(),
      hl: {
        info: (body) => declinedBuilderInfo(body, () => failBuilderRead),
        exchange: orderOkExchange,
      },
    });
    try {
      await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
      const en1 = w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE);
      await until(() => w1.state()?.requestId !== undefined);
      const agentReq1 = String(w1.state()?.requestId);
      await w1.approve(agentReq1);
      await until(() => hasNextRequest(w1, agentReq1));
      w1.requests.reject(String(w1.state()?.requestId));
      await en1;
      expect(w1.state()).toMatchObject({ status: "enabled", builder: "declined" });

      const dis1 = w1.apps.disable(w1.group, "hyperliquid", { revoke: true, verify: VERIFY });
      void dis1.catch(() => undefined);
      await until(() => w1.state()?.requestId !== undefined);
      w1.requests.reject(String(w1.state()?.requestId));
      await expect(dis1).rejects.toMatchObject({
        category: "incomplete-revocation",
        remaining: { agent: true, builderFee: false },
      });
      expect(w1.state()).toMatchObject({
        status: "disabled",
        step: "revoke",
        builder: "declined",
      });

      failBuilderRead = true;
      await w1.apps.reconcile(w1.group);
      expect(w1.state()).toMatchObject({
        status: "disabled",
        step: "revoke",
        builder: "declined",
      });

      failBuilderRead = false;
      const re1 = w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE);
      await approveSequential(w1, until, () => w1.state()?.status === "enabled");
      await re1;
      expect(w1.state()).toMatchObject({ status: "enabled", builder: "declined" });

      await w1.provider.trade.place(w1.group, {
        coin: "BTC",
        side: "buy",
        size: "0.01",
        order: { kind: "limit", price: "57900", tif: "Gtc" },
      });
      const order1 = w1.posted.findLast((p) => isRevokeAction(p, "order"));
      expect(actionField(order1, "builder")).toBeUndefined();
    } finally {
      await w1.destroy();
    }

    // Case B: no network error, 0 < maxBuilderFee (5) < feeRateTenthsBps (10)
    const w2 = await world(84, {
      builder: BUILDER,
      random: counterRandom(),
      hl: {
        maxBuilderFee: 5,
        info: (body) => declinedBuilderInfo(body, () => false),
        exchange: orderOkExchange,
      },
    });
    try {
      await w2.apps.acknowledgeTerms(w2.group, "hyperliquid");
      const en2 = w2.apps.enable(w2.group, "hyperliquid", HL_ENABLE);
      await until(() => w2.state()?.requestId !== undefined);
      const agentReq2 = String(w2.state()?.requestId);
      await w2.approve(agentReq2);
      await until(() => hasNextRequest(w2, agentReq2));
      w2.requests.reject(String(w2.state()?.requestId));
      await en2;
      expect(w2.state()).toMatchObject({ status: "enabled", builder: "declined" });

      const dis2 = w2.apps.disable(w2.group, "hyperliquid", { revoke: true, verify: VERIFY });
      void dis2.catch(() => undefined);
      await until(() => w2.state()?.requestId !== undefined);
      w2.requests.reject(String(w2.state()?.requestId));
      await expect(dis2).rejects.toMatchObject({
        category: "incomplete-revocation",
        remaining: { agent: true, builderFee: true },
      });
      expect(w2.state()).toMatchObject({
        status: "disabled",
        step: "revoke",
        builder: "declined",
      });

      const re2 = w2.apps.enable(w2.group, "hyperliquid", HL_ENABLE);
      await approveSequential(w2, until, () => w2.state()?.status === "enabled");
      await re2;
      expect(w2.state()).toMatchObject({ status: "enabled", builder: "declined" });

      await w2.provider.trade.place(w2.group, {
        coin: "BTC",
        side: "buy",
        size: "0.01",
        order: { kind: "limit", price: "57900", tif: "Gtc" },
      });
      const order2 = w2.posted.findLast((p) => isRevokeAction(p, "order"));
      expect(actionField(order2, "builder")).toBeUndefined();
    } finally {
      await w2.destroy();
    }
  },
);

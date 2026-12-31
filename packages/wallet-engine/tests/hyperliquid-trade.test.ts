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

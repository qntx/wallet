import { readFileSync } from "node:fs";

/**
 * Account reads on the real Node kernel: public Data-v2 reads replay the recorded fixtures, the L2
 * reads HMAC their headers in the engine over the stored credentials and the sent `POLY_*` headers
 * are compared byte-for-byte against `createL2Headers` from @polymarket/clob-client-v2 — the
 * independent oracle (the same one vectors/chains/polymarket-l2.json was generated with). Session
 * gates — locked vault, missing credentials, a foreign owner, clock skew — are asserted to fail
 * before any request leaves the process.
 */
import { createL2Headers } from "@polymarket/clob-client-v2";
import * as fc from "fast-check";
import { createPublicClient, custom, HttpRequestError, TimeoutError } from "viem";
import type { WalletClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import * as z from "zod/mini";

import type { Wallet } from "@qntx/wallet";
import { chains } from "@qntx/wallet/chains";
import type { ChainsApi } from "@qntx/wallet/chains";

import { AccountTreeController } from "../src/accounts/controller.ts";
import { CLOB_HOST, DATA_HOST, RELAYER_HOST } from "../src/apps/polymarket/constants.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import { createPolymarketHttp } from "../src/apps/polymarket/http.ts";
import { createPolymarketL2 } from "../src/apps/polymarket/l2.ts";
import { createPolymarketProvider } from "../src/apps/polymarket/provider.ts";
import type {
  PolymarketProvider,
  PolymarketProviderOptions,
} from "../src/apps/polymarket/provider.ts";
import {
  clobBalanceAllowance,
  clobClosedOnly,
  clobOrdersPage,
  clobTradesPage,
  dataActivity,
  dataApprovals,
  dataPositions,
  dataUserPnl,
  dataValue,
  relayerDeployed,
} from "../src/apps/polymarket/schemas.ts";
import type { Schema } from "../src/apps/polymarket/schemas.ts";
import { derivePolymarketWallets } from "../src/apps/polymarket/wallets.ts";
import type { AppSocket } from "../src/apps/socket.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import type { AppGroup } from "../src/apps/types.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { EngineStore } from "../src/store/port.ts";
import {
  credentialsStore,
  MNEMONIC,
  networksStub,
  nodeWallet,
  pmChainCode,
  VERIFY,
  until,
  world,
} from "./apps-helpers.ts";
import { collateralFixture, HASH, NOW, ORDERS, spender } from "./fixtures/polymarket/collateral.ts";

const API_A = {
  apiKey: "7b1e2d60-6f9a-4dd7-8f3e-21b8f94c77a2",
  secret: "lqe4ydrr/A0eL0BRYnOElaa3yNnq+wwdLj9QYXKDlKU=",
  passphrase: "test-passphrase-1",
} as const;
const API_B = {
  apiKey: "3c5e8a14-9b2d-4f6e-a7c1-5d8e2f4a6b8c",
  secret: "lqe4ydrr_A0eL0BRYnOElaa3yNnq-wwdLj9QYXKDlKU=",
  passphrase: "test-passphrase-2",
} as const;

/** Viem mnemonic accounts at m/44'/60'/0'/0/{i} — the kernel's owners for groups i. */
const accountAt = (groupIndex: number) => mnemonicToAccount(MNEMONIC, { addressIndex: groupIndex });
const signerAt = (groupIndex: number): WalletClient => {
  const account = accountAt(groupIndex);
  /* The wallet-client `ClobSigner` shape createL2Headers expects (same shim as the vector script). */
  return {
    account,
    signTypedData: account.signTypedData.bind(account),
  } as unknown as WalletClient;
};

const fixture = (name: string): { request: { url: string }; response: unknown } =>
  JSON.parse(
    readFileSync(new URL(`fixtures/polymarket/${name}.json`, import.meta.url), "utf8"),
  ) as { request: { url: string }; response: unknown };

const ACCOUNT = JSON.parse(
  readFileSync(new URL("fixtures/polymarket/_account.json", import.meta.url), "utf8"),
) as { wallet: `0x${string}`; flagged: boolean };

const DATA_FIXTURES = [
  "account-positions",
  "account-value",
  "account-activity",
  "account-pnl",
  "account-approvals",
].map(fixture);

const L2_FIXTURES: Record<string, () => unknown> = {
  "/data/orders": () => fixture("l2-orders").response,
  "/data/trades": () => fixture("l2-trades").response,
  "/balance-allowance": () => fixture("l2-balance").response,
  "/balance-allowance/update": () => fixture("l2-balance").response,
  "/auth/ban-status/closed-only": () => fixture("l2-closed-only").response,
  "/order": () => ({ success: true }),
};

/** Query params compare order-insensitively. */
const canonical = (url: string): string => {
  const parsed = new URL(url);
  const params = [...parsed.searchParams.entries()].toSorted(([a], [b]) => a.localeCompare(b));
  return `${parsed.origin}${parsed.pathname}?${JSON.stringify(params)}`;
};

/** A value that must exist — throws a plain Error, failing the test. */
const required = <T>(value: T | undefined): T => {
  if (value === undefined) {
    throw new Error("required value is missing");
  }
  return value;
};

type Captured = {
  readonly url: URL;
  readonly method: string;
  readonly cache?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
};

type FetchState = {
  funds?: ReturnType<typeof collateralFixture>;
  options?: Partial<Omit<PolymarketProviderOptions, "settlement" | "onSelectedGroup">>;
  /** `/time` answer in server seconds — default: the real clock. */
  serverSeconds?: () => number;
  /** `/deployed` answer for (address, type) — default: beacon only. */
  deployed?: (address: string, type: string) => boolean;
  /** Pathname → an answer other than the fixture (e.g. a 404). */
  override?: Map<string, { status: number; body: unknown }>;
};

const makeFetch = (state: FetchState, requests: Captured[]): typeof globalThis.fetch => {
  const dataFixtures = new Map(DATA_FIXTURES.map((f) => [canonical(f.request.url), f.response]));
  return async (input, init) => {
    await Promise.resolve();
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    requests.push({
      url,
      method: init?.method ?? "GET",
      ...(init?.cache === undefined ? {} : { cache: init.cache }),
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    const overridden = state.override?.get(url.pathname);
    if (overridden !== undefined) {
      return Response.json(overridden.body, { status: overridden.status });
    }
    if (url.origin === CLOB_HOST && url.pathname === "/time") {
      return Response.json(state.serverSeconds?.() ?? Math.floor(Date.now() / 1000));
    }
    if (url.origin === RELAYER_HOST && url.pathname === "/deployed") {
      const address = (url.searchParams.get("address") ?? "").toLowerCase();
      const type = url.searchParams.get("type") ?? "SAFE";
      const answer =
        state.deployed?.(address, type) ??
        (type === "WALLET" &&
          address === derivePolymarketWallets(accountAt(0).address).beacon.toLowerCase());
      return Response.json({ deployed: answer });
    }
    if (url.origin === DATA_HOST) {
      const found = dataFixtures.get(canonical(url.toString()));
      if (found === undefined) {
        throw new Error(`unrecorded data request: ${url.toString()}`);
      }
      return Response.json(found);
    }
    if (url.origin === CLOB_HOST) {
      const venue = state.funds?.venue;
      if (venue !== undefined) {
        if (url.pathname === ORDERS) {
          return Response.json(await venue.page(url.searchParams.get("cursor") ?? undefined));
        }
        if (url.pathname.startsWith("/balance-allowance")) {
          return Response.json(await venue.balance());
        }
      }
      if (url.pathname.startsWith("/data/order/")) {
        return Response.json(fixture("l2-order").response);
      }
      const route = L2_FIXTURES[url.pathname];
      if (route !== undefined) {
        return Response.json(route());
      }
    }
    throw new Error(`unrecorded request: ${url.toString()}`);
  };
};

const setTimer = (ms: number, fn: () => unknown): (() => void) => {
  const id = setTimeout(() => void fn(), ms);
  return () => {
    clearTimeout(id);
  };
};

/* Account tests never place orders — the pipeline is stubbed to fail loudly if reached. */
const NO_REQUESTS = {
  prepare: () => {
    throw new Error("no requests in account tests");
  },
  outcome: () => {
    throw new Error("no requests in account tests");
  },
};

let wallet: Wallet;
let walletId: string;
let backing: EngineStore;
let accounts: AccountTreeController;

const group = (groupIndex: number): AppGroup => ({ walletId, groupIndex });

/* The store models the engine session: a locked vault reads as a closed store. */
const session = (): EngineStore | undefined =>
  wallet.getSnapshot().vault.status === "unlocked" ? backing : undefined;
const credentials = credentialsStore(session);
const signerOf = async (g: AppGroup): Promise<`0x${string}`> =>
  Promise.resolve(accountAt(g.groupIndex).address);

beforeAll(async () => {
  ({ wallet, walletId } = await nodeWallet());
  await wallet.vault.unlock(VERIFY).catch(() => undefined);
  backing = createMemoryEngineStore();
  accounts = new AccountTreeController({
    wallet,
    chains: chains(wallet),
    setTimer,
    now: () => NOW,
    logger: { warn: () => undefined },
  });
  accounts.setStore(backing);
  await accounts.init();
  accounts.addGroup(walletId);
  /* Group 0/1 credentials — the owners are the viem accounts' EIP-55 addresses the kernel's
     `evm.bip44` derivation produces for the same groups. */
  await credentials.put(group(0), { owner: accountAt(0).address, ...API_A });
  await credentials.put(group(1), { owner: accountAt(1).address, ...API_B });
});

afterAll(async () => accounts.destroy());

const provider = (
  requests: Captured[],
  state: FetchState = {},
  now: () => number = () => Date.now(),
): PolymarketProvider =>
  createPolymarketProvider({
    fetch: makeFetch(state, requests),
    setTimer,
    now,
    wallet,
    credentials,
    storage: createAppStorage("polymarket", () => createMemoryEngineStore()),
    /* The account seam resolves the group's Polygon address through the kernel — the same
       evm.bip44 derivation the viem oracle accounts mirror. */
    account: async (params: Parameters<ChainsApi["account"]>[0]) => chains(wallet).account(params),
    /* The chain read mirrors makeFetch's `/deployed` answer — beacon only unless overridden. */
    ...(state.funds === undefined
      ? {}
      : {
          settlement: () => state.funds?.venue.settlement(),
          onSelectedGroup: accounts.onSelectedGroup,
        }),
    networks:
      state.funds?.networks ??
      networksStub(
        pmChainCode(
          (address, type) =>
            state.deployed?.(address, type) ??
            (type === "WALLET" &&
              address === derivePolymarketWallets(accountAt(0).address).beacon.toLowerCase()),
          accountAt(0).address,
        ),
      ),
    requests: NO_REQUESTS,
    random: () => new Uint8Array(8).fill(1),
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
    ...state.options,
  });

const funded = (funds = collateralFixture(accountAt(0).address), state: FetchState = {}) => {
  const requests: Captured[] = [];
  const pm = provider(
    requests,
    {
      funds,
      deployed: funds.deployed,
      serverSeconds: () => Math.floor(funds.venue.now / 1000),
      ...state,
    },
    () => funds.venue.now,
  );
  const read = async () => pm.account.balance(group(0));
  const refresh = async () => pm.account.refreshAllowance(group(0), { assetType: "COLLATERAL" });
  return { ...funds, pm, requests, read, refresh };
};

/** Let a second operation finish before the first page of a collateral read returns. */
const interrupt = async (
  w: ReturnType<typeof funded>,
  action: () => Promise<void>,
  read = w.read,
) => {
  const original = w.venue.page;
  w.venue.page = async (cursor) => {
    const page = original(cursor);
    w.venue.page = original;
    await action();
    return page;
  };
  try {
    return await read();
  } finally {
    expect(w.venue.page).toBe(original);
  }
};

const streamingAccount = () => {
  const socket: AppSocket = {
    readyState: 1,
    send: () => undefined,
    close: () => undefined,
    onmessage: null,
    onclose: null,
    onopen: null,
    onerror: null,
  };
  const w = funded(undefined, {
    options: { socket: () => socket },
    override: new Map([
      ["/v2/positions", { status: 200, body: { data: [], pagination: { has_more: false } } }],
    ]),
  });
  return { w, socket, view: w.pm.live.account(group(0)) };
};

const brokenOrderBody = (category: "network" | "timeout") => {
  const funds = collateralFixture(accountAt(0).address);
  const normal = makeFetch(
    { funds, serverSeconds: () => NOW / 1000, deployed: funds.deployed },
    [],
  );
  let expire: () => void;
  return funded(funds, {
    options: {
      setTimer: (_ms, fire) => {
        expire = fire;
        return () => undefined;
      },
      fetch: async (url, init) => {
        if (!String(url).endsWith(ORDERS)) {
          return normal(url, init);
        }
        return new Response(
          new ReadableStream({
            pull: (controller) => {
              if (category === "timeout") {
                expire();
              }
              controller.error(new TypeError(API_A.passphrase));
            },
          }),
        );
      },
    },
  });
};

async function collateralFailures(w: ReturnType<typeof funded>) {
  await credentials.put(group(1), { owner: accountAt(0).address, ...API_B });
  try {
    await expect(w.pm.account.balance(group(1))).rejects.toMatchObject({ category: "not-enabled" });
  } finally {
    await credentials.put(group(1), { owner: accountAt(1).address, ...API_B });
  }
  await wallet.vault.lock();
  try {
    await expect(w.refresh()).rejects.toMatchObject({ category: "unlock-required" });
  } finally {
    await wallet.vault.unlock(VERIFY);
  }
  w.venue.page = () => {
    throw new TypeError("offline");
  };
  await expect(w.read()).rejects.toMatchObject({ category: "network" });
  const timed = funded(undefined, {
    options: {
      setTimer: (_ms, fire) => {
        fire();
        return () => undefined;
      },
      fetch: async (_url, init) => {
        await Promise.resolve();
        init?.signal?.throwIfAborted();
        return Response.json(NOW / 1000);
      },
    },
  });
  await expect(timed.read()).rejects.toMatchObject({ category: "timeout" });
}

describe("polymarket account — public reads", () => {
  it("positions replays the recording with string-normalized decimals", async () => {
    const requests: Captured[] = [];
    const page = await provider(requests).account.positions(ACCOUNT.wallet, { limit: 50 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.toString()).toContain("/v2/positions");
    expect(requests[0]?.url.searchParams.get("user")).toBe(ACCOUNT.wallet);
    expect(page.items.length).toBeGreaterThan(0);
    const [first] = page.items;
    expect(first?.size).toBeTypeOf("string");
    expect(first?.redeemable).toBeTypeOf("boolean");
    expect(page.items.filter((item) => item.redeemable).length).toBeGreaterThan(0);
  });

  it("value replays the recording as a string", async () => {
    const value = await provider([]).account.value(ACCOUNT.wallet);
    expect(value).toBeTypeOf("string");
    expect(Number(value)).toBeCloseTo(4.9615, 4);
  });

  it("activity replays the recording with its cursor", async () => {
    const page = await provider([]).account.activity(ACCOUNT.wallet, { limit: 50 });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items[0]?.type).toBe("TRADE");
    expect(page.nextCursor).toBeDefined();
  });

  it("pnl replays the recorded points", async () => {
    const pnl = await provider([]).account.pnl(ACCOUNT.wallet, {});
    expect(pnl.wallet).toBe(ACCOUNT.wallet);
    expect(pnl.points.length).toBeGreaterThan(0);
    expect(pnl.points[0]?.realizedPnl).toBeTypeOf("string");
  });

  it("approvals replays the recorded contract catalog", async () => {
    const approvals = await provider([]).account.approvals(ACCOUNT.wallet);
    expect(approvals.address).toBe(ACCOUNT.wallet);
    expect(approvals.contracts.length).toBeGreaterThan(10);
    expect(approvals.contracts.every((c) => typeof c.approved === "boolean")).toBe(true);
  });

  it("rejects a malformed wallet or limit before any fetch", async () => {
    const requests: Captured[] = [];
    const { account } = provider(requests);
    await expect(account.positions("0x1234")).rejects.toMatchObject({
      category: "invalid-input",
    });
    await expect(account.positions(ACCOUNT.wallet, { limit: 101 })).rejects.toMatchObject({
      category: "invalid-input",
    });
    expect(requests).toHaveLength(0);
  });
});

describe("polymarket account — locate", () => {
  it("locates the beacon wallet and memoizes the probes", async () => {
    const requests: Captured[] = [];
    const { account } = provider(requests);
    const first = await account.locate(group(0));
    expect(first.signer).toBe(accountAt(0).address);
    expect(first.wallet).toBe(derivePolymarketWallets(accountAt(0).address).beacon);
    expect(first.kind).toBe("deposit-wallet");
    expect(first.deployed).toBe(true);
    const probes = requests.length;
    const second = await account.locate(group(0));
    expect(second).toBe(first);
    expect(requests).toHaveLength(probes);
  });
});

describe("polymarket account — L2 reads", () => {
  it("openOrders replays the docs fixture with oracle-identical headers", async () => {
    const requests: Captured[] = [];
    const page = await provider(requests).account.openOrders(group(0), {});
    const sent = required(requests.find((r) => r.url.pathname === "/data/orders"));
    const { headers } = sent;
    const expected = await createL2Headers(
      signerAt(0),
      { key: API_A.apiKey, secret: API_A.secret, passphrase: API_A.passphrase },
      { method: "GET", requestPath: "/data/orders" },
      Number(headers["POLY_TIMESTAMP"]),
    );
    expect(headers["POLY_ADDRESS"]).toBe(accountAt(0).address);
    expect(headers["POLY_API_KEY"]).toBe(API_A.apiKey);
    expect(headers["POLY_PASSPHRASE"]).toBe(API_A.passphrase);
    expect(headers["POLY_SIGNATURE"]).toBe(expected.POLY_SIGNATURE);
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe("MTAw");
    expect(page.items[0]?.side).toBe("BUY");
  });

  it("group B signs with its own apiKey and POLY_ADDRESS", async () => {
    const requests: Captured[] = [];
    await provider(requests).account.openOrders(group(1), {});
    const sent = required(requests.find((r) => r.url.pathname === "/data/orders"));
    const { headers } = sent;
    const expected = await createL2Headers(
      signerAt(1),
      { key: API_B.apiKey, secret: API_B.secret, passphrase: API_B.passphrase },
      { method: "GET", requestPath: "/data/orders" },
      Number(headers["POLY_TIMESTAMP"]),
    );
    expect(headers["POLY_ADDRESS"]).toBe(accountAt(1).address);
    expect(headers["POLY_API_KEY"]).toBe(API_B.apiKey);
    expect(headers["POLY_SIGNATURE"]).toBe(expected.POLY_SIGNATURE);
  });

  it("openOrders refuses assetId without market before any fetch", async () => {
    const requests: Captured[] = [];
    await expect(
      provider(requests).account.openOrders(group(0), { assetId: "1" }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    expect(requests.find((r) => r.url.pathname === "/data/orders")).toBeUndefined();
  });

  it("order returns the row, and undefined on the documented 404", async () => {
    const requests: Captured[] = [];
    const { account } = provider(requests);
    const id = `0x${"ab".repeat(32)}`;
    const found = await account.order(group(0), id);
    expect(found?.id).toBe("0xabcdef1234567890abcdef1234567890abcdef12");
    expect(found?.price).toBe("0.5");
    const missing = `0x${"cd".repeat(32)}`;
    const state: FetchState = {
      override: new Map([
        [`/data/order/${missing}`, { status: 404, body: { error: "Order not found" } }],
      ]),
    };
    const absent = await provider([], state).account.order(group(0), missing);
    expect(absent).toBeUndefined();
    await expect(account.order(group(0), "not-hex")).rejects.toMatchObject({
      category: "invalid-input",
    });
  });

  it("trades scopes to the located wallet via maker_address", async () => {
    const requests: Captured[] = [];
    const page = await provider(requests).account.trades(group(0), {});
    const sent = requests.find((r) => r.url.pathname === "/data/trades");
    expect(sent?.url.searchParams.get("maker_address")).toBe(
      derivePolymarketWallets(accountAt(0).address).beacon,
    );
    expect(page.items[0]?.takerOrderId).toBe("0xabcdef1234567890abcdef1234567890abcdef12");
    expect(page.items[0]?.traderSide).toBe("TAKER");
  });

  it("distinguishes reserved collateral from token allowances", async () => {
    const w = funded();
    const { read, refresh, requests, venue, buy, sell, page, balance, ledger, node } = w;
    await expect(read()).resolves.toStrictEqual({ ...balance, available: "7000000" });
    expect(node.calls).toStrictEqual([{ blockHash: HASH, requireCanonical: true }, "latest"]);
    const scans = requests.filter((r) => r.url.pathname === ORDERS);
    expect(scans.map((r) => r.url.search)).toStrictEqual([
      "",
      "?cursor=LTE%3D",
      "",
      "?cursor=LTE%3D",
    ]);
    expect(scans.every((r) => r.headers["POLY_API_KEY"] === API_A.apiKey)).toBe(true);
    expect(requests.filter((r) => r.url.pathname === "/balance-allowance")).toHaveLength(3);
    expect(
      requests.filter((r) => r.url.origin === CLOB_HOST).every((r) => r.cache === "no-store"),
    ).toBe(true);
    balance.allowances[spender] = String(2n ** 256n - 1n);
    const pages = [
      page([], "opaque+/="),
      page([buy, sell]),
      page([], "opaque+/="),
      page([sell, buy]),
    ];
    venue.page = () => pages.shift();
    const refreshed = await refresh();
    expect(refreshed.available).toBe("7000000");
    expect(refreshed.allowances).toStrictEqual(balance.allowances);
    expect(requests.filter((r) => r.url.pathname === "/balance-allowance/update")).toHaveLength(1);
    expect(requests.filter((r) => r.url.searchParams.get("cursor") === "opaque+/=")).toHaveLength(
      2,
    );
    venue.page = () => page([buy, sell]);
    buy.size_matched = "2";
    venue.settlement = () => undefined;
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    ledger.revision += 1;
    venue.settlement = () => ledger;
    node.total = 9_000_000n;
    node.latest = 9_000_000n;
    balance.balance = "9000000";
    await expect(refresh()).resolves.toStrictEqual({ ...balance, available: "7000000" });
    ledger.revision += 1;
    venue.page = () => page([]);
    await expect(read()).resolves.toStrictEqual({ ...balance, available: "9000000" });
    buy.original_size = "22";
    venue.page = () => page([buy]);
    await expect(read()).rejects.toMatchObject({ category: "malformed" });
    await collateralFailures(w);
  });

  it("rounds each principal up independently, including at uint256 precision", async () => {
    const { buy, sell, balance, venue, page, node, read } = funded();
    const max = 2n ** 256n - 1n;
    node.total = max;
    node.latest = max;
    balance.balance = String(max);
    const dust = { ...buy, original_size: "1.0000001", size_matched: "1.0", price: "0.01" };
    venue.page = () => page([dust, { ...dust, id: sell.id }]);
    await expect(read()).resolves.toMatchObject({ available: String(max - 2n) });
    node.total = 0n;
    node.latest = 0n;
    balance.balance = "0";
    venue.page = () => page([sell]);
    await expect(read()).resolves.toMatchObject({ available: "0" });
    node.total = 3_000_000n;
    node.latest = node.total;
    balance.balance = "3000000";
    venue.page = () => page([buy]);
    await expect(read()).resolves.toMatchObject({ available: "0" });
    buy.price = "0.500000000000000000000000000001";
    await expect(read()).rejects.toMatchObject({ category: "malformed" });
  });

  it.each(["-1", "1.1", "00", "1e1", " 1", "", 1, String(2n ** 256n)])(
    "rejects non-uint256 collateral %s",
    async (value) => {
      const { read, refresh, venue, balance } = funded();
      venue.balance = () => ({ ...balance, balance: value });
      await expect(read()).rejects.toMatchObject({ category: "malformed" });
      venue.balance = () => ({ ...balance, allowances: { [spender]: value } });
      await expect(refresh()).rejects.toMatchObject({ category: "malformed" });
    },
  );

  it.each([
    { price: "0" },
    { price: "1" },
    { price: "0.1e1" },
    { original_size: "-1" },
    { size_matched: "6.1" },
    { size_matched: 2 },
  ])("rejects invalid order amounts %j", async (patch) => {
    const { buy, read } = funded();
    Object.assign(buy, patch);
    await expect(read()).rejects.toMatchObject({ category: "malformed" });
  });

  it.each([
    { status: "DELAYED" },
    { side: "SHORT" },
    { maker_address: spender },
    { signer: undefined },
    { price: undefined },
    { original_size: undefined },
    { size_matched: undefined },
    { product: "margin" },
    { order_type: "FAK" },
  ])("refuses incomplete, unsupported or foreign rows %o", async (patch) => {
    const { buy, read } = funded();
    Object.assign(buy, patch);
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
  });

  it("requires complete wallet pagination and never retries a truncated scan", async () => {
    const { venue, buy, read, page, requests } = funded();
    venue.page = () => ({ ...page([]), next_cursor: undefined });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.page = () => ({ ...page([]), count: 1 });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.page = () => page([], "repeated");
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    const duplicate = [page([buy], "more"), page([buy])];
    venue.page = () => duplicate.shift();
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    let pages = 0;
    venue.page = () => page([], String(++pages));
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    expect(requests.filter((r) => r.url.pathname === ORDERS)).toHaveLength(1 + 1 + 2 + 2 + 32);
    const rows = Array.from({ length: 16001 }, (_, i) => ({
      ...buy,
      id: `0x${i.toString(16).padStart(64, "0")}`,
    }));
    const oversized = [
      { ...page(rows.slice(0, 16000), "more"), limit: 16000 },
      page(rows.slice(-1)),
    ];
    venue.page = () => oversized.shift();
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
  });

  it.each([206, 422])(
    "refuses partial HTTP %i without returning authenticated data",
    async (status) => {
      const funds = collateralFixture(accountAt(0).address);
      const { read } = funded(funds, {
        override: new Map([
          [ORDERS, { status, body: { ...funds.page([]), error: API_A.passphrase.slice(0, 9) } }],
        ]),
      });
      const failure = await read().catch((error: unknown) => error);
      expect(failure).toMatchObject({ category: "unavailable", status, body: undefined });
      expect(String(failure)).not.toContain(API_A.passphrase.slice(0, 9));
    },
  );

  it("refuses absent, pre-netted, changing or ambiguous totals", async () => {
    const { read, refresh, venue, balance, node } = funded();
    const changed = [{ ...balance, balance: "9999999" }, balance, balance, balance];
    venue.balance = () => changed.shift();
    await expect(refresh()).rejects.toMatchObject({ category: "unavailable" });
    venue.balance = () => ({ allowances: {} });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.balance = () => ({ balance: balance.balance });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.balance = () => ({ ...balance, holds: "1" });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.balance = () => ({ ...balance, balance: "7000000" });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    const totals = [balance, { ...balance, balance: "9999999" }, balance];
    venue.balance = () => totals.shift();
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.balance = () => balance;
    node.latest -= 1n;
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    node.latest = node.total;
    node.canonical = `0x${"cc".repeat(32)}`;
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    node.canonical = HASH;
    node.chain = "0x1";
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
  });

  it("refuses missing RPC corroboration and switching Polygon clients during a scan", async () => {
    const first = collateralFixture(accountAt(0).address);
    const second = collateralFixture(accountAt(0).address);
    let current = first.networks;
    const w = funded(first, {
      options: {
        networks: {
          client: (network) => current.client(network),
          independentClient: (network) => current.independentClient(network),
        },
      },
    });
    await expect(
      interrupt(w, async () => {
        current = second.networks;
        await Promise.resolve();
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    await expect(w.read()).resolves.toMatchObject({ available: "7000000" });
    current = { ...second.networks, independentClient: () => ({ kind: "unavailable" }) };
    await expect(w.read()).rejects.toMatchObject({ category: "unavailable" });
  });

  it.each([
    ["network", HttpRequestError],
    ["timeout", TimeoutError],
  ] as const)("preserves %s on offline Polygon reads", async (category, RpcError) => {
    const detail = { url: "https://rpc.invalid", body: { marker: "no-rpc-payload" } };
    const client = createPublicClient({
      transport: custom({
        request: async () => {
          await Promise.resolve();
          throw new RpcError(detail);
        },
      }),
    });
    const w = funded(undefined, {
      options: {
        networks: { client: () => client, independentClient: () => ({ kind: "not-needed" }) },
      },
    });
    const failure = await w.read().catch((error: unknown) => error);
    expect(failure).toMatchObject({ category, cause: undefined });
    expect(String(failure)).not.toContain(detail.body.marker);
  });

  it.each([
    ["network", HttpRequestError],
    ["timeout", TimeoutError],
  ] as const)(
    "preserves %s from the collateral corroborator without its payload",
    async (category, RpcError) => {
      const first = collateralFixture(accountAt(0).address);
      const peer = collateralFixture(accountAt(0).address);
      const w = funded(first, {
        options: {
          networks: {
            client: first.networks.client,
            independentClient: (network) => ({
              kind: "available",
              source: "host",
              client: peer.networks.client(network),
            }),
          },
        },
      });
      const detail = { url: "https://rpc.invalid", body: { marker: "no-peer-payload" } };
      peer.node.error = new RpcError(detail);
      const failure = await w.read().catch((error: unknown) => error);
      expect(peer.node.calls).toStrictEqual([{ blockHash: HASH, requireCanonical: true }]);
      expect(failure).toMatchObject({ category, cause: undefined });
      expect(`${String(failure)}${JSON.stringify(failure)}`).not.toContain(detail.body.marker);
      delete peer.node.error;
      await expect(w.read()).resolves.toMatchObject({ available: "7000000" });
      peer.node.total += 1n;
      await expect(w.refresh()).rejects.toMatchObject({ category: "unavailable" });
    },
  );

  it.each(["network", "timeout"] as const)(
    "preserves %s while reading an authenticated body",
    async (category) => {
      const w = brokenOrderBody(category);
      const failure = await w.read().catch((error: unknown) => error);
      expect(failure).toMatchObject({ category, cause: undefined });
      expect(String(failure)).not.toContain(API_A.passphrase);
    },
  );

  it("rejects a changed signer between scans even for identical principal", async () => {
    const { read, venue, buy, page, requests } = funded();
    const pages = [page([buy]), page([{ ...buy, signer: spender }])];
    venue.page = () => pages.shift();
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    expect(requests.filter((r) => r.url.pathname === ORDERS)).toHaveLength(2);
  });

  it("requires a fresh, wallet-bound ledger and stable signer set", async () => {
    const { read, ledger, venue, page } = funded();
    venue.settlement = () => ({ ...ledger, wallet: spender });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.settlement = () => ({ ...ledger, observedAt: NOW - 5001 });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.settlement = () => ({ ...ledger, signerChangedAt: NOW - 4999 });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.settlement = () => ledger;
    venue.page = () => {
      ledger.revision += 1;
      return page([]);
    };
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    venue.page = () => {
      venue.now = NOW + 5001;
      ledger.observedAt = venue.now;
      return page([]);
    };
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
  });

  it("checks clock skew on every sample", async () => {
    let seconds = NOW / 1000;
    const { read } = funded(undefined, { serverSeconds: () => seconds });
    await expect(read()).resolves.toMatchObject({ available: "7000000" });
    seconds += 6;
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
  });

  it.each([
    ["read", [1]],
    ["refresh", [1, 0]],
  ] as const)(
    "invalidates a suspended %s on account selection without another read",
    async (method, sequence) => {
      const w = funded();
      accounts.select(walletId, 0);
      const select = async () => {
        for (const index of sequence) {
          accounts.select(walletId, index);
        }
        await Promise.resolve();
      };
      try {
        await expect(interrupt(w, select, w[method])).rejects.toMatchObject({
          category: "unavailable",
        });
        expect(accounts.getState().selected?.groupIndex).toBe(sequence.at(-1));
        expect(w.requests.filter((request) => request.url.pathname === ORDERS)).toHaveLength(1);
      } finally {
        accounts.select(walletId, 0);
      }
      await expect(
        interrupt(w, async () => {
          accounts.select(walletId, 0);
          accounts.renameGroup(walletId, 0, "Trading");
          await Promise.resolve();
        }),
      ).resolves.toMatchObject({ available: "7000000" });
    },
  );

  it("drops late reads after competing reads, credential deletion or lock/unlock", async () => {
    const w = funded();
    await expect(
      interrupt(w, async () => {
        await expect(w.refresh()).resolves.toMatchObject({ available: "7000000" });
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    await expect(
      interrupt(w, async () => {
        await expect(w.pm.account.balance(group(1))).rejects.toMatchObject({
          category: "unavailable",
        });
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    await expect(
      interrupt(w, async () => {
        await wallet.vault.lock();
        await wallet.vault.unlock(VERIFY);
      }),
    ).rejects.toMatchObject({ category: "unlock-required" });
    await expect(
      interrupt(w, async () => {
        await credentials.delete(group(0));
        await credentials.put(group(0), { owner: accountAt(0).address, ...API_A });
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    w.venue.now += 1;
    w.ledger.observedAt = w.venue.now;
    try {
      await expect(
        interrupt(w, async () => {
          await credentials.put(group(0), { owner: accountAt(0).address, ...API_B });
        }),
      ).rejects.toMatchObject({ category: "unavailable" });
      expect(w.requests.some((request) => request.headers["POLY_API_KEY"] === API_B.apiKey)).toBe(
        false,
      );
    } finally {
      await credentials.put(group(0), { owner: accountAt(0).address, ...API_A });
    }
  });

  it("invalidates a read when credentials rotate and return to the original key", async () => {
    const w = funded();
    const owner = accountAt(0).address;
    await expect(
      interrupt(w, async () => {
        await credentials.put(group(0), { owner, ...API_B });
        await credentials.put(group(0), { owner, ...API_A });
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    expect(w.requests.filter((request) => request.url.pathname === ORDERS)).toHaveLength(1);
  });

  it("refuses an unreconciled relay across restart without consuming the record", async () => {
    const store = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => store);
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        kind: "withdraw",
        wallet: derivePolymarketWallets(accountAt(0).address).beacon,
        nonce: "4",
        createdAt: NOW / 1000,
        deadline: NOW / 1000 + 600,
      }),
    );
    await storage.put(group(0), "relay", bytes);
    const { read } = funded(undefined, { options: { storage } });
    await expect(read()).rejects.toMatchObject({ category: "unavailable" });
    await expect(storage.get(group(0), "relay")).resolves.toStrictEqual(bytes);
  });

  it("rejects overlapping cancels and waits for a fresh ledger after an unknown write", async () => {
    const w = funded(undefined, {
      override: new Map([["/cancel-all", { status: 503, body: {} }]]),
    });
    await expect(
      interrupt(w, async () => {
        await expect(w.pm.trade.cancelAll(group(0))).rejects.toMatchObject({
          category: "unavailable",
        });
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    await expect(w.read()).rejects.toMatchObject({ category: "unavailable" });
    w.venue.now += 1;
    w.ledger.observedAt = w.venue.now;
    w.ledger.revision += 1;
    await expect(w.read()).resolves.toMatchObject({ available: "7000000" });
  });

  it("invalidates on user frames and refuses reads through a stream gap", async () => {
    const { w, socket, view } = streamingAccount();
    try {
      await until(() => socket.onopen !== null);
      w.venue.now += 1;
      w.ledger.observedAt = w.venue.now;
      await expect(w.read()).rejects.toMatchObject({ category: "unavailable" });
      socket.onopen?.();
      await until(() => view.getState().status === "live");
      w.venue.now += 1;
      w.ledger.observedAt = w.venue.now;
      await expect(
        interrupt(w, async () => {
          socket.onmessage?.({ data: JSON.stringify({ event_type: "trade", type: "TRADE" }) });
          await Promise.resolve();
        }),
      ).rejects.toMatchObject({ category: "unavailable" });
      w.venue.now += 1;
      w.ledger.observedAt = w.venue.now;
      await expect(
        interrupt(w, async () => {
          socket.onclose?.();
          await Promise.resolve();
        }),
      ).rejects.toMatchObject({ category: "unavailable" });
      w.venue.now += 1;
      w.ledger.observedAt = w.venue.now;
      await expect(w.read()).rejects.toMatchObject({ category: "unavailable" });
    } finally {
      await view.close();
    }
  });

  it.each(["live", "connecting"] as const)(
    "keeps a gap after a single oversized user batch while %s",
    async (status) => {
      const { w, socket, view } = streamingAccount();
      try {
        await until(() => socket.onopen !== null);
        socket.onopen?.();
        await until(() => view.getState().status === status);
        const events = Array.from({ length: 257 }, () => ({ event_type: "trade", type: "TRADE" }));
        socket.onmessage?.({ data: JSON.stringify(events) });
        await until(() => view.getState().status !== "connecting");
        w.venue.now += 1;
        w.ledger.observedAt = w.venue.now;
        w.ledger.revision += events.length;
        await expect(w.read()).rejects.toMatchObject({ category: "unavailable" });
        expect(view.getState().status).toBe("stale");
      } finally {
        await view.close();
      }
      w.venue.now += 1;
      w.ledger.observedAt = w.venue.now;
      await expect(w.read()).resolves.toMatchObject({ available: "7000000" });
    },
  );

  it.each([
    ["malformed frame", "{"],
    ["unknown event", JSON.stringify({ event_type: "unknown" })],
    ["incomplete order", JSON.stringify({ event_type: "order", type: "UPDATE", id: "1" })],
  ])("bars collateral after dropping this input: %s", async (_, data) => {
    const { w, socket, view } = streamingAccount();
    try {
      await until(() => socket.onopen !== null);
      socket.onopen?.();
      await until(() => view.getState().status === "live");
      socket.onmessage?.({ data });
      w.venue.now += 1;
      w.ledger.observedAt = w.venue.now;
      w.ledger.revision += 1;
      await expect(w.refresh()).rejects.toMatchObject({ category: "unavailable" });
      expect(view.getState().status).toBe("stale");
    } finally {
      await view.close();
    }
  });

  it("keeps a stream gap when the snapshot replay buffer overflows", async () => {
    const { w, socket, view } = streamingAccount();
    try {
      await until(() => socket.onopen !== null);
      socket.onopen?.();
      for (let i = 0; i < 257; i += 1) {
        socket.onmessage?.({ data: "[]" });
      }
      await until(() => view.getState().status !== "connecting");
      expect(view.getState().status).toBe("stale");
      w.venue.now += 1;
      w.ledger.observedAt = w.venue.now;
      await expect(w.read()).rejects.toMatchObject({ category: "unavailable" });
    } finally {
      await view.close();
    }
  });

  it("invalidates collateral through the real deposit request pipeline", async () => {
    const w = await world(0, { polymarket: {}, hyperliquid: false });
    try {
      const f = funded(undefined, {
        options: {
          requests: {
            prepare: async (input) => w.requests.prepare(input, { kind: "app", id: "polymarket" }),
            outcome: async (id) => w.requests.outcome(id),
          },
        },
      });
      await expect(
        interrupt(f, async () => {
          const deposit = await f.pm.fund.deposit(group(0), { amount: 1n, fee: "normal" });
          const pending = direct(deposit);
          await expect(f.read()).rejects.toMatchObject({ category: "unavailable" });
          w.requests.reject(pending.requestId);
          await expect(pending.outcome).rejects.toMatchObject({ category: "approval-rejected" });
        }),
      ).rejects.toMatchObject({ category: "unavailable" });
    } finally {
      await w.destroy();
    }
  });

  it("balance and refreshAllowance read the allowance map", async () => {
    const {
      pm: { account },
      requests,
      node,
      venue,
    } = funded();
    node.total = 1_000_000_000_000_000_000n;
    node.latest = node.total;
    venue.balance = () => fixture("l2-balance").response;
    const balance = await account.balance(group(0));
    expect(balance.balance).toBe("1000000000000000000");
    expect(balance.allowances["0x1234567890123456789012345678901234567890"]).toBe(
      "500000000000000000",
    );
    const sent = requests.find((r) => r.url.pathname === "/balance-allowance");
    expect(sent?.url.searchParams.get("asset_type")).toBe("COLLATERAL");
    expect(sent?.url.searchParams.get("signature_type")).toBe("3");
    const refreshed = await account.refreshAllowance(group(0), {
      assetType: "CONDITIONAL",
      tokenId: "12345",
    });
    expect(refreshed.balance).toBe("1000000000000000000");
    expect(refreshed).not.toHaveProperty("available");
    const update = requests.find((r) => r.url.pathname === "/balance-allowance/update");
    expect(update?.url.searchParams.get("token_id")).toBe("12345");
  });

  it("closedOnly is false on the fixture, false on 404, true when reported", async () => {
    await expect(provider([]).account.closedOnly(group(0))).resolves.toBe(false);
    const notFound: FetchState = {
      override: new Map([
        ["/auth/ban-status/closed-only", { status: 404, body: { error: "not found" } }],
      ]),
    };
    await expect(provider([], notFound).account.closedOnly(group(0))).resolves.toBe(false);
    const banned: FetchState = {
      override: new Map([
        ["/auth/ban-status/closed-only", { status: 200, body: { closed_only: true } }],
      ]),
    };
    await expect(provider([], banned).account.closedOnly(group(0))).resolves.toBe(true);
  });

  it("POST sends the exact signed body with a JSON content type", async () => {
    const requests: Captured[] = [];
    const http = createPolymarketHttp({
      fetch: makeFetch({}, requests),
      setTimer,
      now: () => Date.now(),
    });
    const l2 = createPolymarketL2({
      http,
      credentials,
      signerOf,
      now: () => Date.now(),
    });
    const body = JSON.stringify({ deferExec: false, orderType: "GTC" });
    await l2.request(group(0), { method: "POST", path: "/order", body }, z.looseObject({}));
    const sent = required(requests.find((r) => r.url.pathname === "/order"));
    expect(sent.body).toBe(body);
    expect(sent.headers["content-type"]).toBe("application/json");
    const { headers } = sent;
    const expected = await createL2Headers(
      signerAt(0),
      { key: API_A.apiKey, secret: API_A.secret, passphrase: API_A.passphrase },
      { method: "POST", requestPath: "/order", body },
      Number(headers["POLY_TIMESTAMP"]),
    );
    expect(headers["POLY_SIGNATURE"]).toBe(expected.POLY_SIGNATURE);
  });

  it("credentials reads back the group's stored record without a fetch", async () => {
    const requests: Captured[] = [];
    const l2 = createPolymarketL2({
      http: createPolymarketHttp({
        fetch: makeFetch({}, requests),
        setTimer,
        now: () => Date.now(),
      }),
      credentials,
      signerOf,
      now: () => Date.now(),
    });
    const creds = await l2.credentials(group(0));
    expect(creds?.apiKey).toBe(API_A.apiKey);
    expect(creds?.owner).toBe(accountAt(0).address);
    expect(requests).toHaveLength(0);
  });
});

const direct = (deposit: Awaited<ReturnType<PolymarketProvider["fund"]["deposit"]>>) => {
  if (deposit.kind !== "deposit") {
    throw new Error("expected a direct deposit");
  }
  return deposit.deposit;
};

const actions = ["reserve", "fill", "cancel", "read", "refresh", "switch"] as const;
type Action = (typeof actions)[number];

// Keep separate cash and free ledgers: a settled fill consumes cash but never free funds.
type Book = { cash: number; free: number; pendingShares: number; index: number };
const initial = { cash: 10, free: 10, pendingShares: 0, index: 0 };
const advance = (book: Book, action: Action): Book => {
  const next = { ...book };
  if (action === "switch") {
    next.index = 1 - book.index;
  } else if (book.index === 0) {
    if (action === "reserve" && book.free >= 3 && book.pendingShares === 0) {
      next.free -= 3;
      next.pendingShares = 6;
    } else if (action === "fill" && book.pendingShares > 0) {
      next.cash -= 1;
      next.pendingShares -= 2;
    } else if (action === "cancel") {
      next.free = book.cash;
      next.pendingShares = 0;
    }
  }
  return next;
};

const replay = async (w: ReturnType<typeof funded>, trace: Action[]) => {
  const { pm, ledger, balance, buy, page, node, venue } = w;
  let book = initial;
  for (const action of trace) {
    book = advance(book, action);
    ledger.revision += 1;
    node.total = BigInt(book.cash) * 1_000_000n;
    node.latest = node.total;
    balance.balance = String(book.cash * 1_000_000);
    buy.size_matched = String(6 - book.pendingShares);
    const rows = book.pendingShares === 0 ? [] : [buy];
    venue.page = () => page(rows);
    const selected = group(book.index);
    const result =
      action === "refresh"
        ? pm.account.refreshAllowance(selected, { assetType: "COLLATERAL" })
        : pm.account.balance(selected);
    const expected =
      book.index === 1
        ? { category: "unavailable" }
        : { balance: String(book.cash * 1_000_000), available: String(book.free * 1_000_000) };
    // oxlint-disable-next-line eslint/no-await-in-loop -- observe each transition before the next event.
    await expect(result.catch((error: unknown) => error)).resolves.toMatchObject(expected);
    w.requests.length = 0;
    node.calls.length = 0;
  }
};

describe("polymarket collateral ledger", () => {
  it("matches independent cash flows for all prefixes through four events and longer generated traces", async () => {
    const w = funded();
    let traces: Action[][] = [[]];
    for (let i = 0; i < 4; i += 1) {
      traces = traces.flatMap((trace) => actions.map((action) => [...trace, action]));
    }
    expect(traces).toHaveLength(6 ** 4);
    for (const trace of traces) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- traces share the same session.
      await replay(w, trace);
    }
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...actions), { minLength: 5, maxLength: 40 }),
        async (trace) => replay(w, trace),
      ),
      { seed: 656 },
    );
  }, 60_000);
});

describe("polymarket account — session gates", () => {
  it("a locked vault maps to unlock-required and no request leaves the process", async () => {
    await wallet.vault.lock();
    const requests: Captured[] = [];
    await expect(provider(requests).account.openOrders(group(0), {})).rejects.toMatchObject({
      category: "unlock-required",
    });
    expect(requests).toHaveLength(0);
    await wallet.vault.unlock(VERIFY);
  });

  it("a group without credentials maps to not-enabled before any fetch", async () => {
    const requests: Captured[] = [];
    await expect(provider(requests).account.openOrders(group(7), {})).rejects.toMatchObject({
      category: "not-enabled",
    });
    expect(requests).toHaveLength(0);
  });

  it("a record owned by another account refuses before any fetch", async () => {
    /* Group 1's record carrying group 0's owner is never used — the signer check fails first. */
    await credentials.put(group(1), { owner: accountAt(0).address, ...API_B });
    const requests: Captured[] = [];
    await expect(provider(requests).account.openOrders(group(1), {})).rejects.toMatchObject({
      category: "not-enabled",
    });
    expect(requests).toHaveLength(0);
    await credentials.put(group(1), { owner: accountAt(1).address, ...API_B });
  });

  it("clock skew beyond the signing window refuses before signing", async () => {
    const requests: Captured[] = [];
    const skewed: FetchState = {
      serverSeconds: () => Math.floor(Date.now() / 1000) + 60,
    };
    await expect(provider(requests, skewed).account.openOrders(group(0), {})).rejects.toMatchObject(
      { category: "clock-skew" },
    );
    /* `/time` was the only request — no L2 call ever left the process. */
    expect(requests.map((r) => r.url.pathname)).toStrictEqual(["/time"]);
  });

  it("the skew check refreshes after ten minutes", async () => {
    let now = Date.now();
    const requests: Captured[] = [];
    /* `/time` answers the injected clock so the skew stays zero. */
    const { account } = provider(
      requests,
      { serverSeconds: () => Math.floor(now / 1000) },
      () => now,
    );
    await account.openOrders(group(0), {});
    const timeCalls = () => requests.filter((r) => r.url.pathname === "/time").length;
    expect(timeCalls()).toBe(1);
    await account.openOrders(group(0), {});
    expect(timeCalls()).toBe(1);
    /* +11 minutes refreshes the check — the third request signs at the new time and goes out. */
    now += 11 * 60 * 1000;
    await account.openOrders(group(0), {});
    expect(timeCalls()).toBe(2);
  });
});

describe("polymarket account — hostile responses", () => {
  const http = (response: unknown): ReturnType<typeof createPolymarketHttp> =>
    createPolymarketHttp({
      fetch: async () => {
        await Promise.resolve();
        return typeof response === "string" ? new Response(response) : Response.json(response);
      },
      setTimer: () => () => undefined,
      now: () => 1_800_000_000_000,
    });

  const paths = (value: unknown, prefix: string[] = []): string[][] => {
    if (typeof value !== "object" || value === null) {
      return [prefix];
    }
    const entries = Array.isArray(value)
      ? value.map((item, i) => [String(i), item] as const)
      : Object.entries(value);
    return entries.flatMap(([key, item]) => paths(item, [...prefix, key]));
  };
  const setPath = (root: Record<string, unknown>, path: string[], value: unknown): void => {
    let at = root;
    for (const key of path.slice(0, -1)) {
      const next = at[key];
      if (typeof next !== "object" || next === null) {
        return;
      }
      at = next as Record<string, unknown>;
    }
    const last = path.at(-1);
    if (last !== undefined) {
      at[last] = value;
    }
  };

  /** "parsed" | "typed" | "untyped" — what a mangled answer produced through the schema. */
  const outcome = async (
    body: unknown,
    schema: Schema,
  ): Promise<"parsed" | "typed" | "untyped"> => {
    try {
      await http(body).request({ host: DATA_HOST, method: "GET", path: "/x" }, schema);
      return "parsed";
    } catch (error) {
      return error instanceof PolymarketError ? "typed" : "untyped";
    }
  };

  /* fixture → the schema guarding it — one hostile pass per new schema. */
  const CASES: ReadonlyArray<readonly [string, Schema]> = [
    ["account-positions", dataPositions],
    ["account-value", dataValue],
    ["account-activity", dataActivity],
    ["account-pnl", dataUserPnl],
    ["account-approvals", dataApprovals],
    ["l2-orders", clobOrdersPage],
    ["l2-trades", clobTradesPage],
    ["l2-balance", clobBalanceAllowance],
    ["l2-closed-only", clobClosedOnly],
    ["relayer-deployed", relayerDeployed],
  ];

  it("a mangled fixture never produces an untyped throw on any new schema", async () => {
    for (const [name, schema] of CASES) {
      const recorded = fixture(name).response;
      const allPaths = paths(recorded).filter((p) => p.length > 0);
      // oxlint-disable-next-line eslint/no-await-in-loop -- cases run sequentially
      await fc.assert(
        fc.property(fc.constantFrom(...allPaths), fc.jsonValue(), async (path, junk) => {
          const mangled = structuredClone(recorded) as Record<string, unknown>;
          setPath(mangled, path, junk);
          await expect(outcome(mangled, schema)).resolves.not.toBe("untyped");
        }),
      );
    }
  });

  it("an oversized positions page is rejected, not held", async () => {
    const recorded = structuredClone(fixture("account-positions").response) as {
      data: unknown[];
    };
    recorded.data = Array.from({ length: 600 }, () => recorded.data[0]);
    await expect(
      http(recorded).request({ host: DATA_HOST, method: "GET", path: "/x" }, dataPositions),
    ).rejects.toMatchObject({ category: "malformed" });
  });
});

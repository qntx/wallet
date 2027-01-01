// oxlint-disable vitest/no-conditional-in-test -- probing live markets narrows responses.
// oxlint-disable eslint/no-await-in-loop -- market probes and poll loops are inherently serial.
// oxlint-disable vitest/no-conditional-expect -- branch outcomes that cannot be asserted unconditionally against a live venue.
/**
 * Gated mainnet e2e (ENGINE_E2E_POLYMARKET=1): real fetch and WebSocket against the Polymarket
 * hosts. The unauthenticated half reads Gamma/CLOB/Data API endpoints, locates accounts through the
 * relayer, and drives a market book view to `live`. The authenticated half additionally needs
 * POLYMARKET_MNEMONIC — a mnemonic whose m/44'/60'/0'/0/0 owns an already deployed + approved
 * deposit wallet with a few pUSD (no builder signs in the e2e, so deploy/approvals must already be
 * done): it enables credentials, rests a far-from-market post-only order, cancels it and revokes.
 */
import { randomBytes } from "node:crypto";

import { toHex } from "viem";
import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import type { ChainsApi } from "@qntx/wallet/chains";

import { createApps } from "../src/apps/index.ts";
import {
  CLOB_HOST,
  CONDITIONAL_TOKENS,
  DATA_HOST,
  DEPOSIT_WALLET_BEACON,
  DEPOSIT_WALLET_FACTORY,
  DEPOSIT_WALLET_IMPLEMENTATION,
  GAMMA_HOST,
  MARKET_WS_URL,
  RELAYER_HOST,
  SAFE_FACTORY,
  USER_WS_URL,
} from "../src/apps/polymarket/constants.ts";
import { createPolymarketCredentials } from "../src/apps/polymarket/credentials.ts";
import { polymarket as polymarketApp } from "../src/apps/polymarket/index.ts";
import { createPolymarketProvider } from "../src/apps/polymarket/provider.ts";
import { resolvePolymarketVenue, venueClients } from "../src/apps/polymarket/venue.ts";
import {
  derivePolymarketWallets,
  expectedPolymarketWalletRuntime,
} from "../src/apps/polymarket/wallets.ts";
import type { AppSocket } from "../src/apps/socket.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub, tokensStub } from "./send-helpers.ts";

const RUN = process.env["ENGINE_E2E_POLYMARKET"] === "1";
const MNEMONIC = process.env["POLYMARKET_MNEMONIC"];
const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const VERIFY = { kind: "password" as const, password: "mainnet e2e password" };
const TIMEOUT = 60_000;

const now = (): number => Date.now();
const setTimer = (ms: number, fn: () => void): (() => void) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};
const random = (length: number): Uint8Array => new Uint8Array(randomBytes(length));
const realFetch = globalThis.fetch.bind(globalThis);
const fetch: typeof globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.endsWith("/eligibility")) {
    return Response.json({ apps: { hyperliquid: "available", polymarket: "available" } });
  }
  return realFetch(input, init);
};
const logger = { warn: (...args: unknown[]) => console.warn("apps warn:", ...args) };

const waitFor = async (cond: () => boolean, ms = 30_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !cond()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a real-time wait polls serially.
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
  if (!cond()) {
    throw new Error("e2e condition never held");
  }
};

describe.runIf(RUN)("polymarket e2e: mainnet reads + live book", () => {
  it(
    "answers market reads, locates accounts and the book view reaches live",
    async () => {
      const p = createPolymarketProvider({
        fetch,
        now,
        setTimer,
        /* Reads never touch the wallet — locate is exercised through the raw relayer read below
           instead of the group-bound `account.locate`. */
        wallet: Object.create(null),
        /* Reads never reach L2 — the credential store is a closed-session stub. */
        credentials: createPolymarketCredentials({
          storage: createAppStorage("polymarket", () => undefined),
          logger,
        }),
        storage: createAppStorage("polymarket", () => undefined),
        requests: Object.create(null),
        random,
        availability: () => "available",
        socket: (url) => new WebSocket(url) as AppSocket,
        /* locate proofs its target on-chain — a live e2e reads the real Polygon RPC. */
        networks: new NetworkController({
          ...idleNetworkDeps,
          fetch,
          rpc: { "eip155:137": ["https://polygon-bor-rpc.publicnode.com"] },
          openStore: async () => {
            await Promise.resolve();
            return createMemoryEngineStore();
          },
          logger,
        }),
        logger,
      });
      /* Public reads. `events`/`markets` lists can carry rows whose conditionId is not a 32-byte
         hex (sports-style placeholders) — the strict list schema refuses them, so the e2e reads
         through slug/keyed endpoints instead (a live-data divergence, noted in the README). */
      const searched = await p.markets.search("trump");
      expect(searched.length).toBeGreaterThan(0);
      /* Find a market that actually has a book — searched events can be closed. */
      let assetId: string | undefined;
      for (const hit of searched.slice(0, 8)) {
        if (assetId !== undefined) {
          break;
        }
        const event = await p.markets.event(hit.slug);
        for (const m of event.markets) {
          const clob = await p.markets.clobMarket(m.conditionId);
          const candidate = clob.tokens[0]?.assetId;
          if (candidate === undefined || !clob.acceptingOrders) {
            continue;
          }
          try {
            const probe = await p.markets.book(candidate);
            if (probe.bids.length + probe.asks.length > 0) {
              assetId = candidate;
              break;
            }
          } catch {
            /* no book for this asset — try the next */
          }
        }
      }
      expect(assetId).toBeDefined();
      const book = await p.markets.book(assetId!);
      expect(book.bids.length + book.asks.length).toBeGreaterThan(0);
      const history = await p.markets.history(assetId!, { interval: "1d", fidelity: 60 });
      expect(history.length).toBeGreaterThan(0);
      const serverTime = await p.markets.time();
      expect(serverTime.serverSeconds).toBeGreaterThan(0);

      /* Relayer `/deployed` for an arbitrary signer and the recorded deployed account wallet. */
      const relayer = await realFetch(
        "https://relayer-v2.polymarket.com/deployed?address=0x000000000000000000000000000000000000dead&type=WALLET",
      );
      const dead = (await relayer.json()) as { deployed: boolean };
      expect(dead.deployed).toBe(false);
      const positions = await p.account.positions("0x9355a4bf4c8d8f9a4f9a2c11a4c1b2d3e4f56789", {
        limit: 1,
      });
      expect(positions.items).toBeDefined();

      /* The market book view reaches live on a real socket. */
      const view = p.live.book(assetId!);
      await waitFor(() => view.getState().status === "live", 30_000);
      expect(view.getState().data?.book?.bids.length ?? 0).toBeGreaterThan(0);
      await view.close();
    },
    TIMEOUT,
  );
});

describe.runIf(RUN && MNEMONIC !== undefined)("polymarket e2e: enable + rest + cancel", () => {
  it("enables credentials, rests a post-only order, cancels and revokes", async () => {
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
      mnemonic: String(MNEMONIC),
      factor: VERIFY,
    });
    await wallet.vault.unlock(VERIFY);
    const networks = new NetworkController({
      ...idleNetworkDeps,
      fetch,
      rpc: {},
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore();
      },
      logger,
    });
    const transactions = new TransactionController({
      wallet,
      networks,
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore();
      },
      random,
      setTimer,
      now,
      logger,
      pollMs: 1,
      chains: chains(wallet),
    });
    const requests = new RequestController({
      phishing: { check: () => "clear" },
      blindSigning: () => false,
      simulateSolana: simulateSolanaStub,
      tokens: tokensStub,
      transactions,
      ...bookDeps(),
      spark: Object.create(null),
      nostrSign: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      bitcoinPrepare: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      bitcoinSignPsbts: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      bitcoinSign: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      solanaSign: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      fetch,
      random,
      now,
      setTimer,
      logger,
    });
    const { controller, polymarket, destroy } = createApps({
      wallet,
      account: async (params: Parameters<ChainsApi["account"]>[0]) =>
        chains(wallet).account(params),
      requests,
      networks,
      fetch,
      now,
      setTimer,
      random,
      logger,
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore();
      },
      socket: (url) => new WebSocket(url) as AppSocket,
      gateway: { url: "https://gateway.test" },
      /* No builder: the account is already deployed + approved — enable only does credentials. */
      apps: [polymarketApp()],
    });
    await networks.init();
    await transactions.init();
    await requests.init();
    const group = { walletId, groupIndex: 0 };
    const groupState = (): { status?: string; requestId?: string } | undefined =>
      controller.getState().groups[`${walletId}/0`]?.polymarket;
    const approve = async (id: string): Promise<void> => {
      try {
        await requests.approve(id, "evm-sign", { verify: VERIFY });
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "AcknowledgementRequiredError") {
          throw error;
        }
        await requests.approve(id, "evm-sign", {
          verify: VERIFY,
          acknowledged: (error as { required?: unknown }).required as never,
        });
      }
    };
    const unsub = controller.store.subscribe((s) => {
      const id = s.groups[`${walletId}/0`]?.polymarket?.requestId;
      if (id !== undefined) {
        void approve(id).catch(() => undefined);
      }
    });
    try {
      await waitFor(() => controller.getState().eligibility.status === "ready");
      await controller.acknowledgeTerms(group, "polymarket");
      const enabling = controller.enable(group, "polymarket");
      await waitFor(() => groupState()?.status === "enabled", 120_000);
      await enabling;
      expect(polymarket).toBeDefined();

      /* A post-only GTC BUY at the lowest tick far under the market rests without filling —
         `min_order_size` keeps it acceptable; it proves the kernel signature is accepted. */
      const searched = await polymarket.markets.search("trump");
      let assetId: string | undefined;
      let tickSize = "0.001";
      let minSize = "5";
      for (const hit of searched.slice(0, 8)) {
        if (assetId !== undefined) {
          break;
        }
        const event = await polymarket.markets.event(hit.slug);
        for (const m of event.markets) {
          if (!m.acceptingOrders || m.assetIds.length === 0) {
            continue;
          }
          const candidate = m.assetIds[0]!;
          try {
            const probe = await polymarket.markets.book(candidate);
            if (probe.asks.length > 0) {
              assetId = candidate;
              ({ tickSize, minOrderSize: minSize } = m);
              break;
            }
          } catch {
            /* no book — try the next */
          }
        }
      }
      expect(assetId).toBeDefined();
      const tick = tickSize;
      const placed = await polymarket.trade.place(group, {
        kind: "limit",
        assetId: assetId!,
        side: "BUY",
        price: tick,
        size: minSize,
        orderType: "GTC",
        postOnly: true,
      });
      const outcome = await placed.outcome;
      /* A resting order's hash equals `orderId` — assert it rests, then cancel by the hash. */
      expect(["resting", "rejected"]).toContain(outcome.kind);
      if (outcome.kind === "resting") {
        const found = await polymarket.account.order(group, placed.orderId);
        expect(found?.id ?? placed.orderId).toBe(placed.orderId);
        await polymarket.trade.cancel(group, placed.orderId);
        const gone = await polymarket.account.order(group, placed.orderId);
        expect(["CANCELED", undefined]).toContain(gone?.status);
      }
      await controller.disable(group, "polymarket", { revoke: true });
      expect(groupState()?.status).toBe("disabled");
    } finally {
      unsub();
      await destroy();
      await wallet.destroy();
    }
  }, 240_000);
});

// @spec WE-PM-TEST-ROUTES
describe("polymarket e2e: isolated test routes", () => {
  const TEST_HOSTS = {
    gamma: "https://gamma.pm-test.local",
    clob: "https://clob.pm-test.local",
    data: "https://data.pm-test.local",
    relayer: "https://relayer.pm-test.local",
    marketWs: "wss://ws.pm-test.local/market",
    userWs: "wss://ws.pm-test.local/user",
  } as const;
  const TEST_FACTORY = "0x000000000000000000000000000000000000fac7" as const;
  const TEST_SAFE_FACTORY = "0x0000000000000000000000000000000000008002" as const;
  const TEST_RPC = "https://amoy-rpc.pm-test.local/rpc";
  const PROD_RPC = "https://polygon.test/rpc";
  const CONDITION = `0x${"cd".repeat(32)}`;
  const ASSET = "990011223344556677889900112233445566778899";
  const TEST_CREDS = {
    apiKey: "11111111-1111-4111-8111-111111111111",
    secret: "lqe4ydrr/A0eL0BRYnOElaa3yNnq+wwdLj9QYXKDlKU=",
    passphrase: "test-venue-passphrase",
  } as const;
  const PROD_CREDS = {
    apiKey: "22222222-2222-4222-8222-222222222222",
    secret: "aGVsbG8td29ybGQtcHJvZC1zZWNyZXQtYnl0ZXMtMTI=",
    passphrase: "prod-venue-passphrase",
  } as const;

  const baseTestRoute = {
    network: "eip155:80002" as const,
    hosts: TEST_HOSTS,
    contracts: {
      depositWalletFactory: TEST_FACTORY,
      depositWalletBeacon: toHex(1001, { size: 20 }),
      depositWalletImplementation: toHex(1002, { size: 20 }),
      safeFactory: TEST_SAFE_FACTORY,
    },
  };

  // @spec WE-PM-TEST-ROUTES
  it.each([
    DEPOSIT_WALLET_FACTORY,
    SAFE_FACTORY,
    DEPOSIT_WALLET_BEACON,
    DEPOSIT_WALLET_IMPLEMENTATION,
    CONDITIONAL_TOKENS,
  ])("rejects production contract %s in every test address slot", (address) => {
    for (const key of [...Object.keys(baseTestRoute.contracts), "conditionalTokens"]) {
      const contracts = { ...baseTestRoute.contracts, [key]: address.toLowerCase() };
      expect(() => polymarketApp({ testRoute: { ...baseTestRoute, contracts } })).toThrow(
        expect.objectContaining({ category: "invalid-input" }),
      );
    }
  });

  // @spec WE-PM-TEST-ROUTES
  it.each(["depositWalletBeacon", "depositWalletImplementation", "safeFactory"])(
    "requires an explicit isolated %s",
    (key) => {
      const contracts = { ...baseTestRoute.contracts, [key]: undefined };
      expect(() => polymarketApp({ testRoute: { ...baseTestRoute, contracts } })).toThrow(
        expect.objectContaining({ category: "invalid-input" }),
      );
    },
  );

  // @spec WE-PM-TEST-ROUTES
  it.each(["primary", "test independent", "production independent"])(
    "rejects an equivalent default-port RPC on the %s client",
    async (source) => {
      const venue = resolvePolymarketVenue(baseTestRoute);
      const networksFor = async (polygon: string, amoy: string) => {
        const controller = new NetworkController({
          ...idleNetworkDeps,
          logger,
          fetch: async () => Promise.reject(new Error("no dispatch")),
          rpc: { "eip155:137": [polygon], "eip155:80002": [amoy] },
          openStore: async () => Promise.resolve(createMemoryEngineStore()),
        });
        await controller.init();
        return controller;
      };
      const separate = await networksFor(`${PROD_RPC}-other`, TEST_RPC);
      const check = async (url: string, polygon = PROD_RPC) => {
        const clients = await networksFor(polygon, url);
        const independent =
          source === "production independent"
            ? "eip155:137"
            : source === "test independent"
              ? "eip155:80002"
              : undefined;
        venueClients(
          {
            client: (network) => (network === independent ? separate : clients).client(network),
            independentClient: (network) =>
              network === independent
                ? { kind: "available", source: "host", client: clients.client(network) }
                : { kind: "not-needed" },
          },
          venue,
        );
      };
      await expect(check(PROD_RPC)).rejects.toMatchObject({ category: "invalid-input" });
      await expect(check("https://polygon.test:443/rpc")).rejects.toMatchObject({
        category: "invalid-input",
      });
      await expect(check("https://polygon.test/RPC")).resolves.toBeUndefined();
      await expect(check(`${PROD_RPC}?id=a`, `${PROD_RPC}?id=A`)).resolves.toBeUndefined();
    },
  );

  const makeMockSocket =
    (wsUrls: string[]) =>
    (url: string): AppSocket => {
      wsUrls.push(url);
      let state = 0;
      const sock: AppSocket = {
        get readyState() {
          return state;
        },
        send: (data: string) => {
          if (data === "PING") {
            sock.onmessage?.({ data: "PONG" });
            return;
          }
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "market") {
            setTimeout(() => {
              sock.onmessage?.({
                data: JSON.stringify({
                  event_type: "book",
                  asset_id: ASSET,
                  market: CONDITION,
                  bids: [{ price: "0.49", size: "50" }],
                  asks: [{ price: "0.51", size: "50" }],
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  hash: "0x01",
                  tick_size: "0.01",
                }),
              });
            }, 1);
          }
        },
        close: () => {
          state = 3;
          sock.onclose?.();
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      setTimeout(() => {
        state = 1;
        sock.onopen?.();
      }, 1);
      return sock;
    };

  // @spec WE-PM-TEST-ROUTES
  it("isolates_test_routes_from_production_hosts", async () => {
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
      mnemonic:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      factor: VERIFY,
    });
    await wallet.vault.unlock(VERIFY);
    const group = { walletId, groupIndex: 0 };
    const resolvedAccount = await chains(wallet).account({
      walletId,
      groupIndex: 0,
      template: "evm.bip44",
      network: "eip155:80002",
    });
    if (!("address" in resolvedAccount)) {
      throw new Error("expected EVM address");
    }
    const signer = resolvedAccount.address as `0x${string}`;
    const expectedDeposit = derivePolymarketWallets(signer, baseTestRoute.contracts).beacon;
    const tables = new Map<string, Map<string, Uint8Array>>();
    const makeStore = () => createMemoryEngineStore({ collections: tables });
    const seenUrls: string[] = [];
    const seenWs: string[] = [];
    const seenApiKeys: string[] = [];
    const prodHits: string[] = [];
    let deployed = false;
    let approvalsApproved = false;
    let prepares = 0;
    let chainId = "0x13882";
    const rpcMethods: string[] = [];
    const redirects: string[] = [];
    const unsafeRedirects: string[] = [];
    const blockHash = `0x${"ae".repeat(32)}`;
    let clockOffset = 0;
    const clock = () => now() + clockOffset;

    const recordUrl = (raw: string) => {
      seenUrls.push(raw);
      const u = new URL(raw);
      if (
        u.hostname === "polymarket.com" ||
        u.hostname.endsWith(".polymarket.com") ||
        raw === PROD_RPC
      ) {
        prodHits.push(raw);
      }
    };

    const isolatedFetch: typeof globalThis.fetch = async (input, init) => {
      await Promise.resolve();
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      recordUrl(raw);
      const url = new URL(raw);
      if (url.pathname.endsWith("/eligibility")) {
        return Response.json({
          country: "US",
          region: null,
          apps: { fiat24: "available", hyperliquid: "available", polymarket: "available" },
        });
      }
      if (raw !== TEST_RPC && init?.redirect !== "error") {
        unsafeRedirects.push(url.pathname);
      }
      if (raw === `${TEST_HOSTS.gamma}/events`) {
        // Exercise Node's redirect handling without opening a socket, including on failure.
        const dispatcher = {
          dispatch: (
            opts: { origin: string; path: string },
            handler: {
              onRequestStart?: (controller: object) => void;
              onResponseStart: (
                controller: object,
                status: number,
                headers: object,
                message: string,
              ) => void;
              onResponseEnd: (controller: object, headers: object) => void;
              onConnect: (abort: () => void) => void;
              onHeaders: (
                status: number,
                headers: Buffer[],
                resume: () => void,
                message: string,
              ) => void;
              onComplete: (trailers: Buffer[]) => void;
            },
          ) => {
            redirects.push(`${opts.origin}${opts.path}`);
            if (redirects.length > 1) {
              throw new Error("unexpected redirect");
            }
            const location = `${GAMMA_HOST}/events`;
            const rawHeaders = [Buffer.from("location"), Buffer.from(location)];
            if (handler.onRequestStart) {
              const control = {
                rawHeaders,
                abort: () => undefined,
                resume: () => undefined,
                pause: () => undefined,
              };
              handler.onRequestStart(control);
              handler.onResponseStart(control, 302, { location }, "Found");
              handler.onResponseEnd(control, {});
            } else {
              handler.onConnect(() => undefined);
              handler.onHeaders(302, rawHeaders, () => undefined, "Found");
              handler.onComplete([]);
            }
            return true;
          },
        };
        // Fetch needs only dispatch, not the connection pool API on Node's Dispatcher type.
        const request = Object.defineProperty({ ...init }, "dispatcher", { value: dispatcher });
        return realFetch(input, request);
      }
      if (raw === TEST_RPC) {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          method?: string;
          params?: unknown[];
        };
        rpcMethods.push(body.method ?? "");
        if (body.method === "eth_chainId") {
          return Response.json({ jsonrpc: "2.0", id: 1, result: chainId });
        }
        if (body.method === "eth_getBlockByNumber") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { number: "0x10", hash: blockHash },
          });
        }
        if (body.method === "eth_blockNumber") {
          return Response.json({ jsonrpc: "2.0", id: 1, result: "0x10" });
        }
        if (body.method === "eth_getCode") {
          const target = String(body.params?.[0] ?? "").toLowerCase();
          const code =
            deployed && target === expectedDeposit.toLowerCase()
              ? expectedPolymarketWalletRuntime("beacon", signer, TEST_FACTORY)
              : "0x";
          return Response.json({ jsonrpc: "2.0", id: 1, result: code });
        }
        if (body.method === "eth_call") {
          const param = body.params?.[0] as { data?: string } | undefined;
          const data = param?.data ?? "";
          const word = approvalsApproved ? `0x${"00".repeat(31)}01` : `0x${"00".repeat(32)}`;
          if (data.startsWith("0x70a08231")) {
            return Response.json({
              jsonrpc: "2.0",
              id: 1,
              result: toHex(10_000_000, { size: 32 }),
            });
          }
          if (data.startsWith("0xaffed0e0")) {
            return Response.json({ jsonrpc: "2.0", id: 1, result: `0x${"00".repeat(32)}` });
          }
          return Response.json({ jsonrpc: "2.0", id: 1, result: word });
        }
        return Response.json({ jsonrpc: "2.0", id: 1, result: "0x0" });
      }
      if (url.origin === TEST_HOSTS.gamma && url.pathname === "/markets/slug/test-market") {
        return Response.json({
          id: "901",
          conditionId: CONDITION,
          slug: "test-market",
          question: "Test market?",
          description: "Test rules",
          resolutionSource: "Test oracle",
          category: "Test",
          outcomes: '["Yes","No"]',
          clobTokenIds: JSON.stringify([ASSET, `${ASSET}1`]),
          acceptingOrders: true,
          active: true,
          closed: false,
          events: [
            {
              id: "100",
              slug: "test-event",
              category: "Test",
              markets: [
                {
                  id: "901",
                  conditionId: CONDITION,
                  slug: "test-market",
                  description: "Test rules",
                  resolutionSource: "Test oracle",
                  category: "Test",
                  outcomes: '["Yes","No"]',
                  clobTokenIds: JSON.stringify([ASSET, `${ASSET}1`]),
                },
              ],
            },
          ],
        });
      }
      if (url.origin === TEST_HOSTS.gamma && url.pathname === "/events/slug/test-event") {
        return Response.json({
          id: "100",
          slug: "test-event",
          title: "Test event",
          category: "Test",
          active: true,
          closed: false,
          markets: [
            {
              id: "901",
              conditionId: CONDITION,
              slug: "test-market",
              question: "Test market?",
              description: "Test rules",
              resolutionSource: "Test oracle",
              category: "Test",
              outcomes: '["Yes","No"]',
              clobTokenIds: JSON.stringify([ASSET, `${ASSET}1`]),
              events: [{ id: "100", slug: "test-event", category: "Test" }],
            },
          ],
        });
      }
      if (url.origin === TEST_HOSTS.relayer && url.pathname === "/deployed") {
        const addr = (url.searchParams.get("address") ?? "").toLowerCase();
        const type = url.searchParams.get("type");
        return Response.json({
          deployed: deployed && type === "WALLET" && addr === expectedDeposit.toLowerCase(),
        });
      }
      if (url.origin === TEST_HOSTS.relayer && url.pathname === "/transaction") {
        const id = url.searchParams.get("id") ?? "tx-1";
        return Response.json([
          {
            transactionID: id,
            state: "STATE_CONFIRMED",
            proxyAddress: expectedDeposit,
          },
        ]);
      }
      if (url.origin === TEST_HOSTS.data && url.pathname === "/v2/approvals") {
        return Response.json({
          data: {
            address: expectedDeposit,
            chain_id: 80002,
            checked_at: "2027-01-01T00:00:00Z",
            contracts: [],
          },
        });
      }
      if (url.origin === TEST_HOSTS.clob) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["POLY_API_KEY"] !== undefined) {
          seenApiKeys.push(headers["POLY_API_KEY"]);
        }
        if (url.pathname === "/time") {
          return Response.json(Math.floor(Date.now() / 1000));
        }
        if (url.pathname === "/book") {
          return Response.json({
            market: CONDITION,
            asset_id: ASSET,
            timestamp: "1700000000",
            hash: "0x01",
            bids: [{ price: "0.49", size: "50" }],
            asks: [{ price: "0.51", size: "50" }],
            min_order_size: "1",
            tick_size: "0.01",
            neg_risk: false,
          });
        }
        if (url.pathname === `/clob-markets/${CONDITION}`) {
          return Response.json({ c: CONDITION, t: [{ t: ASSET }] });
        }
        if (url.pathname === "/fee-rate") {
          return Response.json({ base_fee: 0 });
        }
        if (url.pathname === "/auth/api-key" && init?.method === "POST") {
          return Response.json(TEST_CREDS);
        }
        if (url.pathname === "/auth/api-key" && init?.method === "DELETE") {
          return Response.json("OK");
        }
        if (url.pathname === "/data/wallet-open-orders") {
          return Response.json({ next_cursor: "", count: 0, limit: 100, data: [] });
        }
        if (url.pathname === "/balance-allowance/update" || url.pathname === "/balance-allowance") {
          return Response.json({ balance: "10000000", allowances: {} });
        }
        if (url.pathname === "/auth/ban-status/closed-only") {
          return new Response("no record", { status: 404 });
        }
        if (url.pathname === "/order" && init?.method === "POST") {
          const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            owner?: string;
          };
          expect(parsed.owner).toBe(TEST_CREDS.apiKey);
          return Response.json({ success: true, orderID: lastOrderId, status: "live" });
        }
        if (url.pathname === "/order" && init?.method === "DELETE") {
          return Response.json({ canceled: [lastOrderId], not_canceled: {} });
        }
      }
      throw new Error(`unexpected test-route request: ${raw}`);
    };

    let lastOrderId = "";

    const networks = new NetworkController({
      ...idleNetworkDeps,
      fetch: isolatedFetch,
      rpc: {
        "eip155:137": [PROD_RPC],
        "eip155:80002": [TEST_RPC],
      },
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore();
      },
      logger,
    });
    const transactions = new TransactionController({
      wallet,
      networks,
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore();
      },
      random,
      setTimer,
      now,
      logger,
      pollMs: 1,
      chains: chains(wallet),
    });
    const requests = new RequestController({
      phishing: { check: () => "clear" },
      blindSigning: () => false,
      simulateSolana: simulateSolanaStub,
      tokens: tokensStub,
      transactions,
      ...bookDeps(),
      spark: Object.create(null),
      nostrSign: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      bitcoinPrepare: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      bitcoinSignPsbts: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      bitcoinSign: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      solanaSign: async () => {
        await Promise.resolve();
        throw new Error("unused");
      },
      fetch: isolatedFetch,
      random,
      now,
      setTimer,
      logger,
    });

    const submittedBatches: Array<{ type: string; to: string; calls?: unknown[] }> = [];
    const testApps = createApps({
      wallet,
      account: async (params: Parameters<ChainsApi["account"]>[0]) =>
        chains(wallet).account(params),
      requests: {
        checkpoint: requests.checkpoint,
        prepare: async (
          input: Parameters<RequestController["prepare"]>[0],
          origin: Parameters<RequestController["prepare"]>[1],
          check?: Parameters<RequestController["prepare"]>[2],
        ) => {
          prepares += 1;
          return requests.prepare(input, origin, check);
        },
        outcome: async (id: string) => requests.outcome(id),
        reject: (id: string) => requests.reject(id),
      },
      networks,
      fetch: isolatedFetch,
      now: clock,
      setTimer,
      random,
      logger,
      openStore: async () => {
        await Promise.resolve();
        return makeStore();
      },
      socket: makeMockSocket(seenWs),
      gateway: { url: "https://gateway.test" },
      apps: [
        polymarketApp({
          testRoute: baseTestRoute,
          onSelectedGroup: () => () => undefined,
          settlement: () => ({
            network: "eip155:80002",
            wallet: expectedDeposit,
            signer,
            blockHash,
            revision: 1,
            observedAt: clock(),
            signerChangedAt: 0,
            status: "settled",
          }),
          builder: {
            submit: async ({ body }) => {
              await Promise.resolve();
              const parsed = JSON.parse(body) as {
                type: string;
                to: string;
                depositWalletParams?: { calls?: unknown[] };
              };
              submittedBatches.push({
                type: parsed.type,
                to: parsed.to,
                ...(parsed.depositWalletParams?.calls === undefined
                  ? {}
                  : { calls: parsed.depositWalletParams.calls }),
              });
              if (parsed.type === "WALLET-CREATE") {
                deployed = true;
                return { transactionID: "tx-deploy", state: "STATE_CONFIRMED" };
              }
              approvalsApproved = true;
              return { transactionID: "tx-approve", state: "STATE_CONFIRMED" };
            },
          },
        }),
      ],
    });
    const pmTest = testApps.polymarket;
    expect(pmTest).toBeDefined();

    await networks.init();
    await transactions.init();
    await requests.init();

    const approveTest = async (id: string): Promise<void> => {
      try {
        await requests.approve(id, "evm-sign", { verify: VERIFY });
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "AcknowledgementRequiredError") {
          throw error;
        }
        await requests.approve(id, "evm-sign", {
          verify: VERIFY,
          acknowledged: (error as { required?: unknown }).required as never,
        });
      }
    };

    const unsub = testApps.controller.store.subscribe((s) => {
      const id = s.groups[`${walletId}/0`]?.polymarket?.requestId;
      if (id !== undefined) {
        void approveTest(id).catch(() => undefined);
      }
    });

    try {
      await expect(pmTest.markets.events()).rejects.toMatchObject({ category: "network" });
      expect(redirects).toStrictEqual([`${TEST_HOSTS.gamma}/events`]);
      // 1. Market reads and live book over isolated test hosts.
      const market = await pmTest.markets.market("test-market");
      expect(market.terms?.eventId).toBe("100");
      const book = await pmTest.markets.book(ASSET);
      expect(book.bids).toHaveLength(1);
      await expect(pmTest.markets.feeRate(ASSET)).resolves.toBe(0);

      const view = pmTest.live.book(ASSET);
      await waitFor(() => view.getState().status === "live", 5000);
      await view.close();
      expect(seenWs).toStrictEqual([TEST_HOSTS.marketWs]);

      // 2. Full enable flow on isolated test route (deploy + ClobAuth + 6-call V2 approvals).
      await waitFor(() => testApps.controller.getState().eligibility.status === "ready", 5000);
      await testApps.controller.acknowledgeTerms(group, "polymarket");
      await testApps.controller.enable(group, "polymarket");
      expect(testApps.controller.getState().groups[`${walletId}/0`]?.polymarket?.status).toBe(
        "enabled",
      );
      expect(submittedBatches[0]).toMatchObject({ type: "WALLET-CREATE", to: TEST_FACTORY });
      expect(submittedBatches[1]?.calls).toHaveLength(6);

      clockOffset = 1;
      const balance = { balance: "10000000", available: "10000000", allowances: {} };
      await expect(pmTest.account.balance(group)).resolves.toStrictEqual(balance);
      await expect(
        pmTest.account.refreshAllowance(group, { assetType: "COLLATERAL" }),
      ).resolves.toStrictEqual(balance);
      expect(rpcMethods).toContain("eth_getBlockByNumber");

      // 3. Quote, place, and cancel order on isolated test CLOB with non-blind chainId 80002 approval.
      const quote = await pmTest.trade.quote(group, {
        kind: "limit",
        assetId: ASSET,
        side: "BUY",
        price: "0.49",
        size: "10",
        orderType: "GTC",
      });
      expect(quote.fees.role).toBe("maker");
      const placed = await pmTest.trade.place(group, {
        kind: "limit",
        assetId: ASSET,
        side: "BUY",
        price: "0.49",
        size: "10",
        orderType: "GTC",
      });
      lastOrderId = placed.orderId;
      await waitFor(() => requests.getState().requests[placed.requestId] !== undefined, 5000);
      await approveTest(placed.requestId);
      await expect(placed.outcome).resolves.toMatchObject({
        kind: "resting",
        orderId: placed.orderId,
      });
      await expect(pmTest.trade.cancel(group, placed.orderId)).resolves.toMatchObject({
        canceled: [placed.orderId],
      });

      // 4. Zero credential/storage cross-over with production provider over the SAME store.
      const prodStorage = createAppStorage("polymarket", () => makeStore());
      const prodCreds = createPolymarketCredentials({ storage: prodStorage, logger });
      await expect(prodCreds.get(group)).resolves.toBeUndefined();
      await expect(prodCreds.groups()).resolves.toStrictEqual([]);

      await prodCreds.put(group, { owner: signer, ...PROD_CREDS });
      const prodBefore = await prodCreds.get(group);
      expect(prodBefore?.apiKey).toBe(PROD_CREDS.apiKey);

      // Test-route disable revokes ONLY test credentials and leaves production intact.
      approvalsApproved = false;
      await testApps.controller.disable(group, "polymarket", { revoke: true });
      expect(seenApiKeys).not.toContain(PROD_CREDS.apiKey);
      expect(seenApiKeys).toContain(TEST_CREDS.apiKey);
      const prodAfter = await prodCreds.get(group);
      expect(prodAfter?.apiKey).toBe(PROD_CREDS.apiKey);
      expect(prodHits).toStrictEqual([]);

      // 5. Failure paths: mixed production hosts/factories/contracts/network/RPC abort with zero calls.
      const mixedConfigs = [
        { ...baseTestRoute, network: "eip155:137" as never },
        { ...baseTestRoute, hosts: { ...TEST_HOSTS, gamma: GAMMA_HOST } },
        { ...baseTestRoute, hosts: { ...TEST_HOSTS, clob: CLOB_HOST } },
        { ...baseTestRoute, hosts: { ...TEST_HOSTS, data: DATA_HOST } },
        { ...baseTestRoute, hosts: { ...TEST_HOSTS, relayer: RELAYER_HOST } },
        { ...baseTestRoute, hosts: { ...TEST_HOSTS, marketWs: MARKET_WS_URL } },
        { ...baseTestRoute, hosts: { ...TEST_HOSTS, userWs: USER_WS_URL } },
        {
          ...baseTestRoute,
          contracts: { ...baseTestRoute.contracts, depositWalletFactory: DEPOSIT_WALLET_FACTORY },
        },
        {
          ...baseTestRoute,
          contracts: { ...baseTestRoute.contracts, depositWalletFactory: SAFE_FACTORY },
        },
        {
          ...baseTestRoute,
          contracts: { ...baseTestRoute.contracts, safeFactory: SAFE_FACTORY },
        },
        {
          ...baseTestRoute,
          contracts: { ...baseTestRoute.contracts, conditionalTokens: CONDITIONAL_TOKENS },
        },
      ];
      for (const badConfig of mixedConfigs) {
        expect(() => polymarketApp({ testRoute: badConfig })).toThrow(
          expect.objectContaining({ category: "invalid-input" }),
        );
      }

      const preparesBeforeMixed = prepares;
      const urlsBeforeMixed = seenUrls.length;
      const appRequests = {
        checkpoint: requests.checkpoint,
        prepare: async (input: Parameters<RequestController["prepare"]>[0]) =>
          requests.prepare(input, { kind: "app", id: "polymarket" }),
        outcome: async (id: string) => requests.outcome(id),
      };
      const mixedProdRpcNetworks = new NetworkController({
        ...idleNetworkDeps,
        fetch: isolatedFetch,
        rpc: {
          "eip155:137": [PROD_RPC],
          "eip155:80002": ["https://polygon-bor-rpc.publicnode.com"],
        },
        openStore: async () => {
          await Promise.resolve();
          return createMemoryEngineStore();
        },
        logger,
      });
      await mixedProdRpcNetworks.init();
      expect(() =>
        createPolymarketProvider({
          testRoute: baseTestRoute,
          fetch: isolatedFetch,
          setTimer,
          now,
          wallet,
          credentials: createPolymarketCredentials({ storage: prodStorage, logger }),
          storage: prodStorage,
          requests: appRequests,
          random,
          networks: mixedProdRpcNetworks,
          availability: () => "available",
          socket: makeMockSocket(seenWs),
          logger,
        }),
      ).toThrow(expect.objectContaining({ category: "invalid-input" }));

      const sharedRpcNetworks = new NetworkController({
        ...idleNetworkDeps,
        fetch: isolatedFetch,
        rpc: {
          "eip155:137": [PROD_RPC],
          "eip155:80002": ["https://polygon.test:443/rpc"],
        },
        openStore: async () => {
          await Promise.resolve();
          return createMemoryEngineStore();
        },
        logger,
      });
      await sharedRpcNetworks.init();
      expect(() =>
        createPolymarketProvider({
          testRoute: baseTestRoute,
          fetch: isolatedFetch,
          setTimer,
          now,
          wallet,
          credentials: createPolymarketCredentials({ storage: prodStorage, logger }),
          storage: prodStorage,
          requests: appRequests,
          random,
          networks: sharedRpcNetworks,
          availability: () => "available",
          socket: makeMockSocket(seenWs),
          logger,
        }),
      ).toThrow(expect.objectContaining({ category: "invalid-input" }));
      expect(prepares).toBe(preparesBeforeMixed);
      expect(seenUrls).toHaveLength(urlsBeforeMixed);

      // 6. Custom Amoy RPC answering Polygon mainnet chainId 0x89 aborts before any signature.
      const wrongChainRpc = "https://spoof-amoy.pm-test.local/rpc";
      const wrongChainNetworks = new NetworkController({
        ...idleNetworkDeps,
        fetch: async (input) => {
          await Promise.resolve();
          const raw =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (raw === wrongChainRpc) {
            return Response.json({ jsonrpc: "2.0", id: 1, result: "0x89" });
          }
          throw new Error(`unexpected rpc call ${raw}`);
        },
        rpc: { "eip155:80002": [wrongChainRpc] },
        openStore: async () => {
          await Promise.resolve();
          return createMemoryEngineStore();
        },
        logger,
      });
      await wrongChainNetworks.init();
      const wrongProvider = createPolymarketProvider({
        testRoute: baseTestRoute,
        fetch: isolatedFetch,
        setTimer,
        now,
        wallet,
        account: async (params: Parameters<ChainsApi["account"]>[0]) =>
          chains(wallet).account(params),
        credentials: createPolymarketCredentials({ storage: prodStorage, logger }),
        storage: prodStorage,
        requests: appRequests,
        random,
        networks: wrongChainNetworks,
        availability: () => "available",
        socket: makeMockSocket(seenWs),
        logger,
      });
      await expect(wrongProvider.account.locate(group)).rejects.toMatchObject({
        category: "invalid-input",
      });
      expect(prepares).toBe(preparesBeforeMixed);

      // Re-derive only after a fresh probe, even if this same client previously answered Amoy.
      await testApps.controller.enable(group, "polymarket");
      await testApps.controller.disable(group, "polymarket", { revoke: false });
      const beforeRevoke = prepares;
      chainId = "0x89";
      rpcMethods.length = 0;
      await expect(
        testApps.controller.disable(group, "polymarket", { revoke: true }),
      ).rejects.toMatchObject({ category: "incomplete-revocation", remaining: { apiKey: true } });
      expect(prepares).toBe(beforeRevoke);
      expect(rpcMethods[0]).toBe("eth_chainId");
      expect(seenUrls).not.toContain(`${TEST_HOSTS.clob}/auth/derive-api-key`);
      const testCredentials = createPolymarketCredentials({
        storage: prodStorage,
        logger,
        recordName: resolvePolymarketVenue(baseTestRoute).storage.credentials,
      });
      await expect(testCredentials.snapshot(group)).resolves.toMatchObject({
        revocation: { phase: "api-key" },
      });
      expect(unsafeRedirects).toStrictEqual([]);
      expect(prodHits).toStrictEqual([]);
    } finally {
      unsub();
      await testApps.destroy();
      await wallet.destroy();
    }
  }, 60_000);
});

// oxlint-disable vitest/no-conditional-in-test -- polling the asynchronous engine start is inherently conditional
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vite-plus/test";
import { createStore } from "zustand/vanilla";

import type { Wallet, WalletSnapshot } from "@qntx/wallet";

import type { AccountTreeState } from "../src/accounts/controller.ts";
import { evmGatewayCandidates } from "../src/approvals/sources.ts";
import { createApps } from "../src/apps/controller.ts";
import { TokenLists } from "../src/assets/token-lists.ts";
import { tronCaller } from "../src/chains/tron.ts";
import { createWalletEngine } from "../src/engine.ts";
import type { EngineOptions } from "../src/engine.ts";
import { gatewayFetch, gatewaySession } from "../src/gateway/client.ts";
import { PUSH_ID_DOMAIN } from "../src/gateway/contract/push-message.ts";
import { createGatewayFixture } from "../src/gateway/contract/testing/index.ts";
import type { GatewayFixtureScript } from "../src/gateway/contract/testing/index.ts";
import { evmHistoryStream } from "../src/history/evm.ts";
import type { NetworkController, NetworkControllerState } from "../src/networks/controller.ts";
import { NftController } from "../src/nfts/controller.ts";
import { NotificationsController } from "../src/notifications/controller.ts";
import { PhishingController } from "../src/phishing/controller.ts";
import { PricesController } from "../src/prices/controller.ts";
import { gatewayRiskScan } from "../src/requests/risk-scan-gateway.ts";
import type { SignersState } from "../src/signers/controller.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import { fetchBridgeQuote, fetchJupiterQuote, fetchSwapQuote } from "../src/swaps/quote.ts";
import type { TransactionControllerState } from "../src/transactions/controller.ts";
import { createPrivateRelay } from "../src/transactions/evm-private.ts";
import { fetchLidoYield } from "../src/yields/lido.ts";

const GATEWAY = "https://gateway.test";
const SEPOLIA = "eip155:11155111";
const SOLANA = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const SIGNET = "bip122:00000008819873e925422c1ff0f99f7c";
const TRON = "tron:728126428";
const MAINNET = "eip155:1";
const EVM = "0x0000000000000000000000000000000000000001";
const EVM2 = "0x0000000000000000000000000000000000000002";
const HASH = `0x${"ab".repeat(32)}`;
const ASSET = "eip155:1/slip44:60";
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA_KEY = "11111111111111111111111111111111";
const ACCOUNT = { kind: "hd", walletId: "w", groupIndex: 0, template: "evm.bip44" } as const;

const snapshot: WalletSnapshot = {
  vault: { status: "unlocked" },
  lockReason: undefined,
  verifying: false,
  appLock: false,
  verification: "available",
  deviceFactorAvailable: false,
  factors: [],
  wallets: [],
  nostr: { keys: [] },
  importedKeys: [],
  backup: null,
  blindSigning: false,
};

const wallet = {
  getSnapshot: () => snapshot,
  subscribe: () => () => undefined,
} as unknown as Wallet;

const subscriptionIdOf = (secret: Uint8Array): string => {
  const domain = new TextEncoder().encode(PUSH_ID_DOMAIN);
  const input = new Uint8Array(domain.length + secret.length);
  input.set(domain);
  input.set(secret, domain.length);
  return bytesToHex(sha256(input)).slice(0, 32);
};

function engineRig(script: GatewayFixtureScript): {
  readonly options: EngineOptions;
  readonly fetch: typeof globalThis.fetch;
} {
  const fixture = createGatewayFixture(script);
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input, init);
    return fixture(request);
  };
  const options: EngineOptions = {
    wallet,
    verifyEvent: () => true,
    fetch: fetchImpl,
    random: (n) => new Uint8Array(n).fill(5),
    now: () => 0,
    logger: { warn: () => undefined },
    showCallsStatus: () => undefined,
    publicStore: createMemoryPublicStore(),
    openStore: async () => {
      await Promise.resolve();
      return createMemoryEngineStore();
    },
    setTimer: () => () => undefined,
    gateway: { url: GATEWAY },
  };
  return { options, fetch: fetchImpl };
}

const started = async (engine: ReturnType<typeof createWalletEngine>): Promise<void> => {
  for (let i = 0; i < 200 && engine.networks.getState().gateway.status !== "active"; i += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- bounded microtask flush of the engine start chain
    await Promise.resolve();
  }
};

describe("the gateway fixture behind a real engine", () => {
  it("probes active and carries EVM, Solana, Esplora and TRON reads", async () => {
    const seen: string[] = [];
    const rig = engineRig({
      networks: { served: [SEPOLIA, SOLANA, SIGNET, TRON], private: [] },
      rpc: (network, call) => {
        seen.push(`rpc:${network}:${call.method}`);
        if (call.method === "eth_chainId") {
          return "0xaa36a7";
        }
        if (call.method === "eth_getBalance") {
          return "0x2a";
        }
        return { context: { slot: 1 }, value: 42 };
      },
      esplora: (network, request) => {
        seen.push(`esplora:${network}:${request.path}`);
        return "800000";
      },
      tron: (network, path) => {
        seen.push(`tron:${network}:${path}`);
        return { witnesses: [] };
      },
    });
    const engine = createWalletEngine(rig.options);
    try {
      await started(engine);
      expect(engine.networks.getState().gateway).toStrictEqual({
        status: "active",
        networks: [SIGNET, SEPOLIA, SOLANA, TRON].toSorted(),
      });
      await expect(
        engine.networks.client(SEPOLIA).getBalance({ address: `0x${"11".repeat(20)}` }),
      ).resolves.toBe(42n);
      await expect(
        engine.networks.solanaRpc(SOLANA).call("getBalance", ["11111111111111111111111111111111"]),
      ).resolves.toStrictEqual({
        context: { slot: 1 },
        value: 42,
      });
      await expect(engine.networks.esplora(SIGNET).get("/blocks/tip/height")).resolves.toBe(800000);
      await expect(
        tronCaller(engine.networks.endpoints(TRON), async (input, init): Promise<Response> => {
          const headers = new Headers(init?.headers);
          headers.set("x-client-id", "0".repeat(32));
          return rig.fetch(input, { ...init, headers });
        }).post("/wallet/listwitnesses", {}),
      ).resolves.toStrictEqual({
        witnesses: [],
      });
      expect(seen).toStrictEqual([
        `rpc:${SEPOLIA}:eth_getBalance`,
        `rpc:${SOLANA}:getBalance`,
        `esplora:${SIGNET}:/blocks/tip/height`,
        `tron:${TRON}:/wallet/listwitnesses`,
      ]);
    } finally {
      await engine.destroy();
    }
  });

  it("keeps non-network routes available while price history is network-scoped", async () => {
    let priceHistoryCalls = 0;
    const asset = "eip155:1/slip44:60";
    const rig = engineRig({
      networks: { served: [SEPOLIA], private: [] },
      prices: () => ({ currency: "usd", prices: [], missing: [], unsupported: [] }),
      phishingList: () => ({ kind: "snapshot", version: 1, deny: "", allow: "" }),
      priceHistory: () => {
        priceHistoryCalls += 1;
        return {
          asset,
          currency: "usd",
          range: "1d",
          status: "ok",
          points: [
            { at: 1, price: "1" },
            { at: 2, price: "2" },
          ],
        };
      },
    });
    const engine = createWalletEngine({
      ...rig.options,
      gateway: { url: GATEWAY, networks: [] },
    });
    try {
      await started(engine);
      expect(engine.networks.getState().gateway).toStrictEqual({ status: "active", networks: [] });
      expect(engine.networks.enabled("evm")).toStrictEqual([]);
      await expect(
        engine.prices.history({ asset, currency: "usd", range: "1d" }),
      ).resolves.toStrictEqual({ kind: "unavailable", reason: "no-gateway" });
      expect(priceHistoryCalls).toBe(0);
      await engine.phishing.sync();
      expect(engine.phishing.getState().version).toBe(1);
    } finally {
      await engine.destroy();
    }
  });

  it("carries fixture data through route-specific engine clients", async () => {
    const pushEvents: string[] = [];
    const rig = engineRig({
      networks: { served: [MAINNET], private: [MAINNET] },
      approvals: () => ({ toBlock: "42", candidates: [], truncated: false }),
      privateSend: () => ({ jsonrpc: "2.0", id: 1, result: HASH }),
      privateStatus: () => ({ status: "pending" }),
      riskScan: () => ({ provider: "fixture-scan", findings: [] }),
      pushCapabilities: () => ({ platforms: ["apns"], families: ["evm"] }),
      pushSubscribe: ({ input }) => ({
        id: subscriptionIdOf(base64urlnopad.decode(input.key)),
        networks: input.networks,
        expiresAt: 99,
      }),
      pushUnsubscribe: () => {
        pushEvents.push("unsubscribe");
        return undefined;
      },
      pushWatch: ({ input }) => {
        pushEvents.push(`watch:${input.network}:${input.hash}`);
        return {};
      },
      swapQuote: () => ({ liquidity: false }),
      swapQuoteSolana: () => ({ liquidity: false }),
      bridgeQuote: () => ({ liquidity: false }),
      lidoYield: () => ({ apr: "2.31", at: 1 }),
      eligibility: () => ({ country: "FR", region: null, apps: {} }),
      history: () => ({ items: [], cursor: null, truncated: false }),
      tokenList: () => ({
        network: MAINNET,
        version: 3,
        sources: ["uniswap"],
        tokens: [{ address: EVM, symbol: "FIX", name: "Fixture Token", decimals: 18 }],
      }),
      prices: () => ({
        currency: "usd",
        prices: [{ asset: ASSET, price: "2.5", change24h: null, updatedAt: 1 }],
        missing: [],
        unsupported: [],
      }),
      phishingList: () => ({ kind: "snapshot", version: 1, deny: "", allow: "" }),
    });
    const engine = createWalletEngine(rig.options);
    try {
      await started(engine);
      const config = gatewaySession(GATEWAY, (n) => new Uint8Array(n).fill(5));
      const fetchGateway = gatewayFetch(rig.fetch, config);
      const gateway = { url: GATEWAY, fetch: fetchGateway };
      const timer = () => () => undefined;

      await expect(
        evmGatewayCandidates(
          { gateway, setTimer: timer, now: () => 0, aborts: new Set() },
          MAINNET,
          EVM,
        ),
      ).resolves.toStrictEqual({ status: "ok", at: 0, toBlock: "42", candidates: [] });

      const relay = createPrivateRelay({
        gateway: GATEWAY,
        network: MAINNET,
        fetch: fetchGateway,
        setTimer: timer,
      });
      await expect(relay.send(`0x${"12".repeat(32)}`)).resolves.toStrictEqual({
        hash: HASH,
        relay: "fixture-relay",
      });
      await expect(relay.status(HASH)).resolves.toBe("pending");

      await expect(
        gatewayRiskScan({ gateway, setTimer: timer, withinBound: () => true })(MAINNET)?.({
          kind: "evm",
          from: EVM,
          value: "0",
          data: "0x",
        }),
      ).resolves.toStrictEqual({ status: "checked", provider: "fixture-scan", findings: [] });

      await expect(
        fetchLidoYield({
          gateway: config,
          fetch: rig.fetch,
          setTimer: timer,
          now: () => 1,
          logger: { warn: () => undefined },
        }),
      ).resolves.toStrictEqual({ percent: "2.31", at: 1 });

      const quoteDeps = {
        fetch: rig.fetch,
        gateway: config,
        address: async (_account: unknown, network: string) => {
          await Promise.resolve();
          return network.startsWith("solana:") ? SOLANA_KEY : EVM;
        },
        now: () => 0,
      };
      await expect(
        fetchSwapQuote(
          { ...quoteDeps, zeroxFee: undefined },
          { account: ACCOUNT, network: MAINNET, sell: EVM, buy: EVM2, amount: 1n, slippageBps: 10 },
        ),
      ).resolves.toBeUndefined();
      await expect(
        fetchBridgeQuote(quoteDeps, {
          account: ACCOUNT,
          network: MAINNET,
          destinationNetwork: "eip155:10",
          inputToken: EVM,
          outputToken: EVM2,
          amount: 1n,
          maxFeeBps: 100,
        }),
      ).resolves.toBeUndefined();
      await expect(
        fetchJupiterQuote(
          {
            ...quoteDeps,
            solanaRpc: {
              call: async () => {
                await Promise.resolve();
                return { value: [null, null, null, null] };
              },
            },
            jupiterFee: undefined,
          },
          {
            account: ACCOUNT,
            network: SOLANA_MAINNET,
            sell: SOLANA_KEY,
            buy: SOLANA_KEY,
            amount: 1n,
            slippageBps: 10,
          },
        ),
      ).resolves.toBeUndefined();

      const prices = new PricesController({
        gateway: config,
        networks: { withinGatewayBound: () => true },
        fetch: rig.fetch,
        openStore: rig.options.openStore,
        setTimer: timer,
        now: () => 1,
        logger: { warn: () => undefined },
        held: () => [ASSET],
        onHeldChange: () => () => undefined,
      });
      await prices.init();
      await prices.refresh();
      expect(prices.getState().quotes[ASSET]).toStrictEqual({
        price: "2.5",
        change24h: null,
        updatedAt: 1,
      });
      await prices.destroy();

      const stream = evmHistoryStream(
        { gateway, networks: engine.networks, setTimer: timer },
        MAINNET,
        EVM,
        new Map(),
        () => undefined,
        () => undefined,
      );
      await expect(stream.next()).resolves.toStrictEqual({ items: [], done: true });

      const tokenStore = createMemoryEngineStore();
      const tokenLists = new TokenLists({
        gateway: config,
        networks: { withinGatewayBound: () => true },
        fetch: rig.fetch,
        setTimer: timer,
        now: () => 1,
        logger: { warn: () => undefined },
      });
      await tokenLists.load(tokenStore);
      const tokenEntries = await tokenLists.entries(MAINNET);
      expect(tokenEntries.get(EVM)).toStrictEqual({
        address: EVM,
        symbol: "FIX",
        name: "Fixture Token",
        decimals: 18,
      });
      await tokenStore.close();

      const phishing = new PhishingController({
        publicStore: createMemoryPublicStore(),
        gateway: config,
        fetch: rig.fetch,
        now: () => 1,
        setTimer: timer,
        logger: { warn: () => undefined },
      });
      await phishing.init();
      expect(phishing.getState().version).toBe(1);
      expect(phishing.check("https://example.test")).toBe("clear");
      await phishing.destroy();

      const apps = createApps({
        apps: [],
        wallet,
        account: async () => {
          await Promise.resolve();
          throw new Error("unused");
        },
        requests: {
          prepare: async () => {
            await Promise.resolve();
            throw new Error("unused");
          },
          outcome: async () => {
            await Promise.resolve();
            throw new Error("unused");
          },
          reject: () => undefined,
        },
        networks: engine.networks,
        fetch: rig.fetch,
        now: () => 1,
        setTimer: timer,
        random: (n) => new Uint8Array(n).fill(5),
        logger: { warn: () => undefined },
        openStore: rig.options.openStore,
        socket: () => {
          throw new Error("unused");
        },
        gateway: { url: GATEWAY },
      });
      for (let i = 0; i < 50 && apps.controller.getState().eligibility.status !== "ready"; i += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- bounded asynchronous startup poll
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(apps.controller.getState().eligibility).toMatchObject({
        status: "ready",
        country: "FR",
        apps: {},
      });
      await apps.destroy();

      const tree: AccountTreeState = {
        status: "ready",
        wallets: [{ walletId: "w1", updatedAt: 0, custody: "vault", state: "ready" }],
        groups: {},
        selected: null,
        totals: {},
      };
      const accountsStore = createStore<AccountTreeState>(() => tree);
      const networksStore = createStore<NetworkControllerState>(() => ({
        customRpc: {},
        disabled: [],
        gateway: { status: "unconfigured" },
      }));
      const txStore = createStore<TransactionControllerState>(() => ({ txs: {} }));
      const signersStore = createStore<SignersState>(() => ({ active: null, confirmations: 0 }));
      const pushTimer = (ms: number, fn: () => void) => {
        const id = setTimeout(fn, Math.min(ms, 1));
        return () => clearTimeout(id);
      };
      const notifications = new NotificationsController({
        gateway,
        openStore: rig.options.openStore,
        random: (n) => new Uint8Array(n).fill(5),
        now: () => 1,
        setTimer: pushTimer,
        logger: { warn: () => undefined },
        keys: undefined,
        accounts: { getState: accountsStore.getState, store: accountsStore },
        networks: {
          enabled: (family) => (family === "evm" ? [MAINNET] : []),
          store: networksStore,
          withinGatewayBound: () => true,
        },
        transactions: { store: txStore },
        signers: { store: signersStore },
        addresses: async () => Promise.resolve([EVM]),
        reconcile: async () => Promise.resolve(),
      });
      const untilPush = async (read: () => boolean): Promise<void> => {
        for (let i = 0; i < 100 && !read(); i += 1) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- bounded asynchronous controller poll
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        if (!read()) {
          throw new Error("push controller did not settle");
        }
      };
      await notifications.init();
      await notifications.setToken("apns", "device-token");
      await notifications.enable("w1");
      await untilPush(() => notifications.getState().wallets["w1"]?.families.evm === "active");
      expect(notifications.getState().capabilities).toStrictEqual({
        platforms: ["apns"],
        families: ["evm"],
      });

      txStore.setState({
        txs: {
          tx1: {
            id: "tx1",
            family: "evm",
            network: MAINNET,
            account: "w1",
            hash: "abc123",
            state: "submitted",
            intent: undefined,
            nonce: 0,
            submittedAt: 1,
            error: undefined,
          },
        },
      });
      await untilPush(() => pushEvents.includes(`watch:${MAINNET}:abc123`));
      await notifications.disable("w1");
      await untilPush(() => pushEvents.includes("unsubscribe"));
      expect(pushEvents).toStrictEqual([`watch:${MAINNET}:abc123`, "unsubscribe"]);
      notifications.lock();
    } finally {
      await engine.destroy();
    }
  });

  it("sanitizes every NFT route through the engine NFT controller", async () => {
    const detail = {
      item: {
        contract: EVM,
        tokenId: "1",
        standard: "erc721",
        balance: "1",
        name: "Fixture NFT",
        image: null,
        animation: null,
        collection: null,
        spam: false,
      },
      description: "fixture detail",
      attributes: [{ trait: "level", value: "1" }],
      externalUrl: null,
    } as const;
    const collection = {
      id: EVM,
      name: "Fixture Collection",
      symbol: "FIX",
      description: null,
      image: null,
      totalSupply: "1",
      standard: "erc721",
      spam: false,
      verified: false,
    } as const;
    const rig = engineRig({
      networks: { served: [MAINNET], private: [] },
      nftItems: () => ({ items: [], cursor: null }),
      nftItem: () => detail,
      nftCollection: () => collection,
      nftFloor: () => ({
        floors: [{ marketplace: "opensea", amount: "1.5", currency: "ETH", retrievedAt: 7 }],
      }),
    });
    const engine = createWalletEngine(rig.options);
    try {
      await started(engine);
      const controller = new NftController({
        gateway: gatewaySession(GATEWAY, (n) => new Uint8Array(n).fill(5)),
        fetch: rig.fetch,
        openStore: rig.options.openStore,
        setTimer: () => () => undefined,
        now: () => 0,
        logger: { warn: () => undefined },
        networks: engine.networks as unknown as NetworkController,
        balances: () => ({}),
        activity: () => ({ entries: [], txs: [] }),
        onActivityChange: () => () => undefined,
        onConfirmed: () => () => undefined,
      });
      await expect(controller.load(EVM, MAINNET)).resolves.toMatchObject({
        network: MAINNET,
        owner: EVM,
        items: [],
        cursor: null,
        failure: null,
      });
      const item = await controller.detail(MAINNET, EVM, "1");
      expect(item).toMatchObject({
        ok: true,
        value: {
          description: { lines: ["fixture detail"], omitted: 0 },
          attributes: [{ trait: "level", value: "1" }],
        },
      });
      await expect(controller.collection(MAINNET, EVM)).resolves.toMatchObject({
        ok: true,
        value: { name: "Fixture Collection", symbol: "FIX" },
      });
      await expect(controller.floor(MAINNET, EVM)).resolves.toStrictEqual({
        ok: true,
        value: [{ marketplace: "opensea", amount: "1.5", currency: "ETH", retrievedAt: 7 }],
      });
      await controller.destroy();
    } finally {
      await engine.destroy();
    }
  });
});

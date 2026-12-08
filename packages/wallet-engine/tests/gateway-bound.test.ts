// oxlint-disable vitest/no-conditional-in-test -- real-engine discovery and polling assertions are inherently conditional
import { randomBytes } from "node:crypto";

import { encodeAbiParameters, encodeFunctionResult, decodeFunctionData } from "viem";
import type { Hex } from "viem";
import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { MULTICALL3_ABI } from "../src/assets/evm.ts";
import { createWalletEngine } from "../src/engine.ts";
import { gatewaySession } from "../src/gateway/client.ts";
import { networksPath, rpcPath, esploraBasePath } from "../src/gateway/contract/index.ts";
import { createGatewayFixture } from "../src/gateway/contract/testing/index.ts";
import { NetworkController } from "../src/networks/controller.ts";
import type { PushKeyStore } from "../src/notifications/controller.ts";
import { createSparkModule } from "../src/spark/module.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import { idleNetworkDeps } from "./send-helpers.ts";

const GATEWAY = "https://gw.test";
const HOST = "https://host.test";
const SEPOLIA = "eip155:11155111";
const BASE_SEPOLIA = "eip155:84532";
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const SIGNET = "bip122:00000008819873e925422c1ff0f99f7c";
const OPTIMISM = "eip155:10";
const POLYGON = "eip155:137";
const TRON_MAINNET = "tron:728126428";
const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const random = (n: number): Uint8Array => new Uint8Array(n).fill(3);

function controller(options: {
  readonly bound?: ReadonlyArray<string>;
  readonly rpc?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly served?: ReadonlyArray<string>;
  readonly privateServed?: ReadonlyArray<string>;
}) {
  const calls: string[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input) => {
    await Promise.resolve();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url === `${GATEWAY}${networksPath}`) {
      return Response.json({
        networks: options.served ?? [SEPOLIA, DEVNET, SIGNET],
        private: options.privateServed ?? [],
      });
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0xaa36a7" });
  };
  const warnings: string[] = [];
  const n = new NetworkController({
    ...idleNetworkDeps,
    fetch: fetchImpl,
    rpc: options.rpc ?? {},
    openStore: async () => {
      await Promise.resolve();
      return createMemoryEngineStore();
    },
    logger: { warn: (message) => warnings.push(message) },
    gateway: gatewaySession(GATEWAY, random),
    ...(options.bound === undefined ? {} : { gatewayNetworks: new Set(options.bound) }),
  });
  return { n, calls, warnings };
}

const evmAnswers = (chainId: string): Record<string, unknown> => ({
  eth_chainId: chainId,
  eth_blockNumber: "0x1",
  eth_call: `0x${"00".repeat(32)}`,
  eth_getBalance: "0x14d1120d7b160000",
  eth_getTransactionCount: "0x0",
  eth_estimateGas: "0x5208",
  eth_feeHistory: {
    baseFeePerGas: ["0x64", "0x64"],
    reward: [
      ["0x1", "0x2", "0x3"],
      ["0x1", "0x2", "0x3"],
    ],
  },
  eth_gasPrice: "0x1",
  eth_getLogs: [],
});

const multicallAnswer = (params: unknown): Hex => {
  const [call] = Array.isArray(params) ? (params as [{ data?: Hex }]) : [{}];
  try {
    const { args } = decodeFunctionData({ abi: MULTICALL3_ABI, data: call.data ?? "0x" });
    return encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      result: args[0].map(() => ({
        success: true,
        returnData: encodeAbiParameters([{ type: "uint256" }], [0n]),
      })),
    });
  } catch {
    return encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      result: [],
    });
  }
};

async function until(read: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) {
      throw new Error("until() timed out");
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function boundEngineRig() {
  const urls: string[] = [];
  const rpcNetworks: string[] = [];
  const historyNetworks: string[] = [];
  const pushBodies: Array<{ networks: string[]; addresses: string[] }> = [];
  const exported = new Map<string, Uint8Array>();
  const keys: PushKeyStore = {
    put: async (id, key) => {
      await Promise.resolve();
      exported.set(id, key);
    },
    delete: async (id) => {
      await Promise.resolve();
      exported.delete(id);
    },
    ids: async () => Promise.resolve([...exported.keys()]),
  };
  const answers = evmAnswers("0xaa36a7");
  const fixture = createGatewayFixture({
    networks: {
      served: [SEPOLIA, OPTIMISM, TRON_MAINNET],
      private: [SEPOLIA, OPTIMISM],
    },
    rpc: (network, call) => {
      rpcNetworks.push(network);
      if (call.method === "eth_call") {
        return multicallAnswer(call.params);
      }
      return answers[call.method] ?? null;
    },
    history: ({ params }) => {
      historyNetworks.push(params["caip2"] ?? "");
      return { items: [], cursor: null, truncated: false };
    },
    pushCapabilities: () => ({ platforms: ["apns"], families: ["evm"] }),
    pushSubscribe: ({ input }) => {
      pushBodies.push({ networks: [...input.networks], addresses: [...input.addresses] });
      return {
        id: "0".repeat(32),
        networks: input.networks,
        expiresAt: Date.now() + 30 * 86_400_000,
      };
    },
    pushUnsubscribe: () => undefined,
    pushWatch: () => ({}),
  });
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input, init);
    urls.push(request.url);
    if (request.url.startsWith(GATEWAY)) {
      return fixture(request);
    }
    return new Response("not found", { status: 404 });
  };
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
    authenticator: createSoftwarePasskey(randomBytes(32)),
    kernelUrl: KERNEL_URL,
  });
  const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  const engine = createWalletEngine({
    publicStore: createMemoryPublicStore(),
    verifyEvent,
    wallet,
    spark: createSparkModule({
      network: "regtest",
      depositMaxFee: () => 5000,
      lightningMaxFee: () => 0,
      weblnAlias: "test",
    }),
    fetch: fetchImpl,
    random: (n) => randomBytes(n),
    now: () => Date.now(),
    logger: { warn: () => undefined },
    showCallsStatus: () => undefined,
    openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
    gateway: { url: GATEWAY, networks: [SEPOLIA] },
    pushKeys: keys,
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, Math.min(ms, 60));
      return () => clearTimeout(id);
    },
  });
  const initialGateway = engine.networks.getState().gateway;
  const gatewayStatuses: string[] = [];
  let previousGateway = engine.networks.getState().gateway;
  engine.networks.store.subscribe((state) => {
    if (state.gateway !== previousGateway) {
      gatewayStatuses.push(state.gateway.status);
      previousGateway = state.gateway;
    }
  });
  const { walletId } = await wallet.wallets.importMnemonic({
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  await until(() => engine.accounts.getState().selected !== null);
  return {
    wallet,
    engine,
    urls,
    walletId,
    rpcNetworks,
    historyNetworks,
    pushBodies,
    gatewayStatuses,
    initialGateway,
  };
}

describe("gateway networks bound", () => {
  it("uses the gateway only for bounded networks while host-RPC networks stay enabled", async () => {
    const { n } = controller({
      bound: [SEPOLIA],
      rpc: { [BASE_SEPOLIA]: [`${HOST}/base`] },
      served: [SEPOLIA, DEVNET, SIGNET],
    });
    await n.init();
    expect(n.endpoints(SEPOLIA)).toStrictEqual([`${GATEWAY}${rpcPath(SEPOLIA)}`]);
    expect(n.endpoints(DEVNET)).toStrictEqual([]);
    expect(n.endpoints(SIGNET)).toStrictEqual([]);
    expect(n.endpoints(BASE_SEPOLIA)).toStrictEqual([`${HOST}/base`]);
    expect(n.enabled("evm")).toStrictEqual([BASE_SEPOLIA, SEPOLIA]);
    expect(n.enabled("solana")).toStrictEqual([]);
    expect(n.enabled("bitcoin")).toStrictEqual([]);
    expect(n.getState().gateway).toStrictEqual({ status: "active", networks: [SEPOLIA] });
  });

  it("does not create a private relay for a private network outside the bound", async () => {
    const { n } = controller({
      bound: [SEPOLIA],
      served: [SEPOLIA, DEVNET],
      privateServed: [SEPOLIA, DEVNET],
    });
    await n.init();
    expect(n.privateRelay(SEPOLIA)).toBeDefined();
    expect(n.privateRelay(DEVNET)).toBeUndefined();
  });

  it("an empty bound leaves only host networks enabled and keeps non-network routes configured", async () => {
    const { n, calls } = controller({
      bound: [],
      rpc: { [BASE_SEPOLIA]: [`${HOST}/base`] },
      served: [SEPOLIA, DEVNET, SIGNET],
    });
    await n.init();
    expect(n.enabled("evm")).toStrictEqual([BASE_SEPOLIA]);
    expect(n.enabled("solana")).toStrictEqual([]);
    expect(n.getState().gateway).toStrictEqual({ status: "active", networks: [] });
    expect(calls).toStrictEqual([`${GATEWAY}${networksPath}`]);
    expect(n.endpoints(SEPOLIA)).toStrictEqual([]);
    expect(n.endpoints(BASE_SEPOLIA)).toStrictEqual([`${HOST}/base`]);
  });

  it("without a bound uses every network the gateway reports", async () => {
    const { n } = controller({});
    await n.init();
    expect(n.endpoints(SEPOLIA)).toStrictEqual([`${GATEWAY}${rpcPath(SEPOLIA)}`]);
    expect(n.endpoints(SIGNET)).toStrictEqual([`${GATEWAY}${esploraBasePath(SIGNET)}`]);
    expect(n.getState().gateway).toStrictEqual({
      status: "active",
      networks: [SIGNET, SEPOLIA, DEVNET].toSorted(),
    });
  });

  it.each([
    [["eip155:999999999999"], "gateway.networks: eip155:999999999999 is not a known network"],
    [[SEPOLIA, SEPOLIA], `gateway.networks: ${SEPOLIA} is listed twice`],
  ])("createWalletEngine rejects %s before any fetch", (bound, message) => {
    const calls: string[] = [];
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      await Promise.resolve();
      calls.push(String(input));
      return Response.json({});
    };
    const options = {
      wallet: {} as Wallet,
      verifyEvent: () => true,
      fetch: fetchImpl,
      random,
      now: () => 0,
      logger: { warn: () => undefined },
      showCallsStatus: () => undefined,
      publicStore: createMemoryPublicStore(),
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore();
      },
      gateway: { url: GATEWAY, networks: bound },
    };
    expect(() => createWalletEngine(options)).toThrow(message);
    expect(calls).toStrictEqual([]);
  });

  it("over a real engine keeps accounts, polling, history, push and sends inside the bound", async () => {
    const r = await boundEngineRig();
    try {
      const { engine, wallet } = r;
      await until(() => engine.networks.getState().gateway.status === "active");
      expect(engine.networks.getState().gateway).toStrictEqual({
        status: "active",
        networks: [SEPOLIA],
      });
      expect(r.initialGateway).toStrictEqual({ status: "unknown" });
      expect(r.gatewayStatuses).toStrictEqual(["active"]);
      expect(engine.networks.enabled("evm")).toStrictEqual([SEPOLIA]);
      expect(engine.networks.enabled("tron")).toStrictEqual([]);
      expect(engine.networks.endpoints(OPTIMISM)).toStrictEqual([]);
      expect(engine.networks.endpoints(TRON_MAINNET)).toStrictEqual([]);

      const account = await chains(wallet).account({
        walletId: r.walletId,
        groupIndex: 0,
        template: "evm.bip44",
        network: SEPOLIA,
      });
      if (!("address" in account)) {
        throw new TypeError("the derived EVM account has no address");
      }
      expect(account.address).toMatch(/^0x[0-9a-fA-F]{40}$/);

      engine.assets.setVisible(true);
      await engine.assets.refresh(account.address, SEPOLIA);
      const seeded = r.rpcNetworks.length;
      await until(() => r.rpcNetworks.length > seeded);
      expect(new Set(r.rpcNetworks)).toStrictEqual(new Set([SEPOLIA]));

      const group = { walletId: r.walletId, groupIndex: 0 };
      await engine.history.load(group);
      await until(() => r.historyNetworks.length > 0);
      expect(new Set(r.historyNetworks)).toStrictEqual(new Set([SEPOLIA]));
      const entries = engine.history.getState().groups[`${r.walletId}:0`]?.entries ?? [];
      expect(
        entries.every((entry) => entry.network !== OPTIMISM && entry.network !== TRON_MAINNET),
      ).toBe(true);

      await engine.notifications.setToken("apns", "device-token");
      await engine.notifications.enable(r.walletId);
      await until(() => r.pushBodies.length > 0);
      expect(r.pushBodies[0]?.networks).toStrictEqual([SEPOLIA]);
      expect(r.pushBodies[0]?.addresses.length).toBeGreaterThan(0);
      expect(r.pushBodies[0]?.networks).not.toContain(OPTIMISM);
      expect(r.pushBodies[0]?.networks).not.toContain(TRON_MAINNET);

      const send = async (network: string) =>
        engine.requests.prepare({
          method: "send",
          account: { kind: "hd", walletId: r.walletId, groupIndex: 0, template: "evm.bip44" },
          network,
          to: "0x000000000000000000000000000000000000dEaD",
          amount: 1_000_000_000_000_000n,
          fee: "normal",
        });
      const boundedOut: unknown = await send(OPTIMISM).catch((error: unknown) => error);
      const endpointless: unknown = await send(POLYGON).catch((error: unknown) => error);
      expect(boundedOut).toBeInstanceOf(Error);
      expect((boundedOut as Error).constructor).toBe((endpointless as Error).constructor);
      expect((boundedOut as Error).message).toBe(
        (endpointless as Error).message.replace(POLYGON, OPTIMISM),
      );
      expect((boundedOut as Error).message).toBe(`no rpc endpoint for ${OPTIMISM}`);
      expect(r.urls.some((url) => url.includes(OPTIMISM) || url.includes(TRON_MAINNET))).toBe(
        false,
      );

      await wallet.vault.lock();
      await until(() => engine.networks.getState().gateway.status === "unknown");
      expect(r.gatewayStatuses).toStrictEqual(["active", "unknown"]);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  }, 60_000);
});

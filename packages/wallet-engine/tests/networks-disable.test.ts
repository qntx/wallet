import { randomBytes } from "node:crypto";

import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult } from "viem";
import type { Hex } from "viem";
import { describe, expect, it } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { MULTICALL3_ABI } from "../src/assets/evm.ts";
import { createWalletEngine } from "../src/engine.ts";
import { EngineStoreError } from "../src/errors.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { createSparkModule } from "../src/spark/module.ts";
import { createMemoryEngineStore, createMemoryPublicStore } from "../src/store/memory.ts";
import { idleNetworkDeps } from "./send-helpers.ts";

const logger = { warn: () => undefined };
const MAINNET = "eip155:1";
const OPTIMISM = "eip155:10";
const RPC1 = "https://rpc-1.example";
const RPC10 = "https://rpc-10.example";
const CUSTOM1 = "https://custom-1.example";
const CUSTOM2 = "https://custom-2.example";

const chainIdFetch = (hexId: string) =>
  (async () => Promise.resolve(Response.json({ result: hexId }, { status: 200 }))) as typeof fetch;

const controller = (options: {
  readonly store?: ReturnType<typeof createMemoryEngineStore>;
  readonly rpc?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly fetchFn?: typeof globalThis.fetch;
}): NetworkController =>
  new NetworkController({
    ...idleNetworkDeps,
    fetch: options.fetchFn ?? chainIdFetch("0x1"),
    rpc: options.rpc ?? { [MAINNET]: [RPC1], [OPTIMISM]: [RPC10] },
    openStore: async () => Promise.resolve(options.store ?? createMemoryEngineStore()),
    logger,
  });

const unreadable = async (
  key: string,
  bytes: string,
): Promise<{ readonly error: unknown; readonly after: Uint8Array | undefined }> => {
  const store = createMemoryEngineStore();
  await store.collection("networks").put(key, new TextEncoder().encode(bytes));
  const n = controller({ store });
  const error: unknown = await n.init().catch((error_: unknown) => error_);

  return { error, after: await store.collection("networks").get(key) };
};

describe("networks setEnabled", () => {
  it("a disabled network leaves enabled() and loses its read client until re-enabled", async () => {
    const n = controller({});
    await n.init();
    expect(n.enabled("evm")).toStrictEqual([MAINNET, OPTIMISM]);
    await n.setEnabled(MAINNET, false);
    expect(n.enabled("evm")).toStrictEqual([OPTIMISM]);
    expect(n.getState().disabled).toStrictEqual([MAINNET]);
    // The configured list is unchanged — the settings UI renders it — but reads are refused
    // exactly like a network without endpoints.
    expect(n.endpoints(MAINNET)).toStrictEqual([RPC1]);
    expect(() => n.client(MAINNET)).toThrow(`no rpc endpoint for ${MAINNET}`);
    expect(n.independentClient(MAINNET)).toStrictEqual({ kind: "unavailable" });
    expect(n.privateRelay(MAINNET)).toBeUndefined();
    await n.setEnabled(MAINNET, true);
    expect(n.enabled("evm")).toStrictEqual([MAINNET, OPTIMISM]);
    expect(n.getState().disabled).toStrictEqual([]);
  });

  it("a disabled-network read error matches the endpoint-less error in class and message", async () => {
    const n = controller({});
    await n.init();
    await n.setEnabled(MAINNET, false);
    const endpointless = `no rpc endpoint for eip155:137`;
    expect(() => n.client("eip155:137")).toThrow(endpointless);
    let disabledError: unknown;
    try {
      n.client(MAINNET);
    } catch (error) {
      disabledError = error;
    }
    let lessError: unknown;
    try {
      n.client("eip155:137");
    } catch (error) {
      lessError = error;
    }
    expect(disabledError).toBeInstanceOf(Error);
    expect((lessError as Error).constructor).toBe((disabledError as Error).constructor);
    expect((disabledError as Error).message).toBe(
      (lessError as Error).message.replace("eip155:137", MAINNET),
    );
    void endpointless;
  });

  it("setEnabled on a network without endpoints keeps it out of enabled()", async () => {
    const n = controller({ rpc: {} });
    await n.init();
    await n.setEnabled(MAINNET, true);
    expect(n.enabled("evm")).toStrictEqual([]);
    await n.setEnabled(MAINNET, false);
    expect(n.enabled("evm")).toStrictEqual([]);
  });

  it("setEnabled on an unknown network throws the info error", async () => {
    const n = controller({});
    await n.init();
    await expect(n.setEnabled("eip155:999999999999", false)).rejects.toThrow(
      "unknown network eip155:999999999999",
    );
  });

  it("lock clears the disabled state", async () => {
    const n = controller({});
    await n.init();
    await n.setEnabled(MAINNET, false);
    n.lock();
    expect(n.getState().disabled).toStrictEqual([]);
    expect(n.enabled("evm")).toStrictEqual([MAINNET, OPTIMISM]);
  });
});

describe("networks removeRpc", () => {
  it("addRpc then removeRpc restores the previous endpoints order", async () => {
    const n = controller({ fetchFn: chainIdFetch("0x1") });
    await n.init();
    await n.addRpc(MAINNET, CUSTOM1);
    await n.addRpc(MAINNET, CUSTOM2);
    expect(n.endpoints(MAINNET)).toStrictEqual([CUSTOM2, CUSTOM1, RPC1]);
    await n.removeRpc(MAINNET, CUSTOM2);
    expect(n.endpoints(MAINNET)).toStrictEqual([CUSTOM1, RPC1]);
    await n.removeRpc(MAINNET, CUSTOM1);
    expect(n.endpoints(MAINNET)).toStrictEqual([RPC1]);
    expect(n.getState().customRpc[MAINNET]).toBeUndefined();
  });

  it("rejects a host URL, a never-added URL and an unknown network", async () => {
    const n = controller({});
    await n.init();
    await expect(n.removeRpc(MAINNET, RPC1)).rejects.toThrow(
      `${RPC1} is not a custom endpoint of ${MAINNET}`,
    );
    await expect(n.removeRpc(MAINNET, CUSTOM1)).rejects.toThrow(
      `${CUSTOM1} is not a custom endpoint of ${MAINNET}`,
    );
    await expect(n.removeRpc("eip155:999999999999", CUSTOM1)).rejects.toThrow(
      "unknown network eip155:999999999999",
    );
  });

  it("persists the removal across a restart", async () => {
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const a = controller({
      store: createMemoryEngineStore(backing),
      fetchFn: chainIdFetch("0x1"),
    });
    await a.init();
    await a.addRpc(MAINNET, CUSTOM1);
    await a.removeRpc(MAINNET, CUSTOM1);
    const b = controller({
      store: createMemoryEngineStore(backing),
      fetchFn: chainIdFetch("0x1"),
    });
    await b.init();
    expect(b.endpoints(MAINNET)).toStrictEqual([RPC1]);
  });
});

describe("networks restart persistence", () => {
  it("a new controller on the same store sees the disabled list and the custom endpoints", async () => {
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const a = controller({
      store: createMemoryEngineStore(backing),
      fetchFn: chainIdFetch("0x1"),
    });
    await a.init();
    await a.setEnabled(OPTIMISM, false);
    await a.addRpc(MAINNET, CUSTOM1);
    await a.destroy();
    const b = controller({
      store: createMemoryEngineStore(backing),
      fetchFn: chainIdFetch("0x1"),
    });
    await b.init();
    expect(b.getState().disabled).toStrictEqual([OPTIMISM]);
    expect(b.enabled("evm")).toStrictEqual([MAINNET]);
    expect(b.endpoints(MAINNET)).toStrictEqual([CUSTOM1, RPC1]);
  });

  it("the persisted disabled record is written sorted", async () => {
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const store = createMemoryEngineStore(backing);
    const n = controller({ store });
    await n.init();
    await n.setEnabled(OPTIMISM, false);
    await n.setEnabled(MAINNET, false);
    const raw = await store.collection("networks").get("disabled");
    expect(new TextDecoder().decode(raw)).toBe(JSON.stringify([MAINNET, OPTIMISM].toSorted()));
  });
});

describe("unreadable networks records", () => {
  it("garbage at networks/disabled fails init as EngineStoreError unsupported/newer, bytes untouched", async () => {
    const { error, after } = await unreadable("disabled", "{torn");
    expect(error).toBeInstanceOf(EngineStoreError);
    expect(error).toMatchObject({ code: "unsupported", reason: "newer" });
    expect((error as Error).message).toBe(
      "networks: the disabled record is not readable by this build",
    );
    expect(new TextDecoder().decode(after)).toBe("{torn");
  });

  it("a non-array disabled record fails init the same way", async () => {
    const { error } = await unreadable("disabled", JSON.stringify({ [MAINNET]: true }));
    expect(error).toMatchObject({ code: "unsupported", reason: "newer" });
  });

  it("garbage at networks/customRpc fails init as EngineStoreError unsupported/newer, bytes untouched", async () => {
    const { error, after } = await unreadable("customRpc", "{torn");
    expect(error).toBeInstanceOf(EngineStoreError);
    expect(error).toMatchObject({ code: "unsupported", reason: "newer" });
    expect((error as Error).message).toBe(
      "networks: the customRpc record is not readable by this build",
    );
    expect(new TextDecoder().decode(after)).toBe("{torn");
  });

  it("a customRpc record whose entries are not string arrays fails init the same way", async () => {
    const { error } = await unreadable("customRpc", JSON.stringify({ [MAINNET]: [42] }));
    expect(error).toMatchObject({ code: "unsupported", reason: "newer" });
  });
});

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const PASSWORD = "correct horse battery staple";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const POLYGON = "eip155:137";

const hits = (urls: ReadonlyArray<string>, base: string): number =>
  urls.filter((u) => u.startsWith(base)).length;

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

/** A well-formed Multicall3 aggregate3 answer: every token balance zero. */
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
    return `0x${"00".repeat(32)}`;
  }
};

const ANSWERS1 = evmAnswers("0x1");
const ANSWERS10 = evmAnswers("0xa");

/**
 * A memory EngineStore whose close() keeps the bytes — unlike createMemoryEngineStore, durable
 * across the engine's lock/unlock store cycle.
 */
const durableMemoryStore = (backing: {
  readonly collections: Map<string, Map<string, Uint8Array>>;
}) => ({
  collection(name: string) {
    let table = backing.collections.get(name);
    if (table === undefined) {
      table = new Map();
      backing.collections.set(name, table);
    }
    return {
      get: async (key: string) => {
        await Promise.resolve();
        const value = table?.get(key);
        return Promise.resolve(value === undefined ? undefined : new Uint8Array(value));
      },
      put: async (key: string, bytes: Uint8Array) => {
        await Promise.resolve();
        table?.set(key, new Uint8Array(bytes));
      },
      delete: async (key: string) => {
        await Promise.resolve();
        table?.delete(key);
      },
      list: async () => Promise.resolve([...(table?.keys() ?? [])]),
    };
  },
  close: async () => Promise.resolve(),
});

function engineWorld() {
  const urls: string[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    const answers = url.startsWith(RPC1) ? ANSWERS1 : url.startsWith(RPC10) ? ANSWERS10 : undefined;
    if (answers !== undefined) {
      const body = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params?: unknown;
      };
      const result =
        body.method === "eth_call" ? multicallAnswer(body.params) : answers[body.method];
      return Promise.resolve(
        result === undefined
          ? Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32_601, message: `unmocked ${body.method}` },
            })
          : Response.json({ jsonrpc: "2.0", id: body.id, result }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  return { fetch: fetchImpl, urls };
}

async function engineRig() {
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
  const w = engineWorld();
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
    fetch: w.fetch,
    random: (n) => randomBytes(n),
    now: () => Date.now(),
    logger: { warn: () => undefined },
    showCallsStatus: () => undefined,
    openStore: async () => Promise.resolve(durableMemoryStore(backing)),
    rpc: { [MAINNET]: [RPC1], [OPTIMISM]: [RPC10] },
    setTimer: (ms, fn) => {
      const id = setTimeout(fn, Math.min(ms, 60));
      return () => clearTimeout(id);
    },
  });
  const { walletId } = await wallet.wallets.importMnemonic({
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  await until(() => engine.accounts.getState().selected !== null);
  return { wallet, engine, urls: w.urls, walletId };
}

const evmAddress = async (r: Awaited<ReturnType<typeof engineRig>>): Promise<string> => {
  const account = await chains(r.wallet).account({
    walletId: r.walletId,
    groupIndex: 0,
    template: "evm.bip44",
    network: OPTIMISM,
  });
  return "address" in account ? account.address : "";
};

describe("a turned-off network over a real engine", () => {
  it("a network turned off stays off and unread across a lock/unlock cycle", async () => {
    const r = await engineRig();
    try {
      const { engine, wallet } = r;
      await until(() => engine.networks.enabled("evm").length > 0);
      // Both networks start enabled; the host turns mainnet off through the engine.
      expect(engine.networks.enabled("evm")).toStrictEqual([MAINNET, OPTIMISM]);
      await engine.networks.setEnabled(MAINNET, false);
      expect(engine.networks.enabled("evm")).toStrictEqual([OPTIMISM]);

      await wallet.vault.lock();
      await until(() => engine.networks.getState().disabled.length === 0);
      const mark = r.urls.length;

      await wallet.vault.unlock({ kind: "password", password: PASSWORD });
      // The store reload after the unlock carries the disabled choice back — waiting for it is
      // itself the persistence proof.
      await until(() => engine.networks.getState().disabled.length > 0);
      expect(engine.networks.getState().disabled).toStrictEqual([MAINNET]);
      expect(engine.networks.enabled("evm")).toStrictEqual([OPTIMISM]);
      expect(hits(r.urls.slice(mark), RPC1)).toBe(0);

      // The host's post-unlock render marks the app visible and seeds the balance read; from
      // there the engine's own poll (timers shortened in this rig) re-reads without any further
      // host call — the hit count rising past the seeding refresh proves the polling, and none
      // of it touches mainnet.
      const address = await evmAddress(r);
      engine.assets.setVisible(true);
      await engine.assets.refresh(address, OPTIMISM);
      const seeded = hits(r.urls.slice(mark), RPC10);
      expect(seeded).toBeGreaterThan(0);
      await until(() => hits(r.urls.slice(mark), RPC10) > seeded);
      expect(hits(r.urls.slice(mark), RPC1)).toBe(0);

      const valuation = await engine.portfolio.group({ walletId: r.walletId, groupIndex: 0 });
      expect(valuation.currency).toBe("usd");
      expect(hits(r.urls.slice(mark), RPC1)).toBe(0);

      // Re-enabling restores reads; a manual refresh then reaches mainnet's endpoint.
      await engine.networks.setEnabled(MAINNET, true);
      expect(engine.networks.enabled("evm")).toStrictEqual([MAINNET, OPTIMISM]);
      await engine.assets.refresh(address, MAINNET);
      expect(hits(r.urls.slice(mark), RPC1)).toBeGreaterThan(0);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  }, 60_000);

  it("requests.prepare on a disabled network rejects like the same send with no endpoints", async () => {
    const r = await engineRig();
    try {
      const { engine } = r;
      await until(() => engine.networks.enabled("evm").length > 0);
      await engine.networks.setEnabled(MAINNET, false);
      const send = async (network: string) =>
        engine.requests.prepare({
          method: "send",
          account: { kind: "hd", walletId: r.walletId, groupIndex: 0, template: "evm.bip44" },
          network,
          to: "0x000000000000000000000000000000000000dEaD",
          amount: 1_000_000_000_000_000n,
          fee: "normal",
        });
      const disabled: unknown = await send(MAINNET).catch((error: unknown) => error);
      const endpointless: unknown = await send(POLYGON).catch((error: unknown) => error);
      expect(disabled).toBeInstanceOf(Error);
      expect((disabled as Error).constructor).toBe((endpointless as Error).constructor);
      expect((disabled as Error).message).toBe(
        (endpointless as Error).message.replace(POLYGON, MAINNET),
      );
      expect((disabled as Error).message).toBe(`no rpc endpoint for ${MAINNET}`);
    } finally {
      await r.engine.destroy();
      await r.wallet.destroy();
    }
  }, 60_000);
});

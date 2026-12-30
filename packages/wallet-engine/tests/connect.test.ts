import { randomBytes } from "node:crypto";

import { IDBFactory } from "fake-indexeddb";
import * as fc from "fast-check";
import { recoverMessageAddress, recoverTypedDataAddress } from "viem";
import { describe, expect, it, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { createMessage } from "@qntx/siwx";
import { evm } from "@qntx/siwx/evm";
import type { Wallet } from "@qntx/wallet";
import type { DisplayIntent } from "@qntx/wallet-chains";
import { openIndexedDbEngineStore } from "@qntx/wallet-engine/idb";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import { nostr } from "@qntx/wallet/nostr";

import {
  CONNECTION_REQUEST_TTL_MS,
  ConnectionController,
  MAX_PENDING_CONNECTIONS,
  SESSION_TTL_MS,
  isSession,
  sessionAccounts,
} from "../src/connect/controller.ts";
import type { LightningPolicy, NostrPolicy } from "../src/connect/controller.ts";
import { Eip1193Handler } from "../src/connect/eip1193.ts";
import type { Eip1193Event } from "../src/connect/eip1193.ts";
import { ProviderError } from "../src/connect/errors.ts";
import { createBrowserBridge } from "../src/connect/index.ts";
import { Nip07Handler } from "../src/connect/nip07.ts";
import { SOLANA_CHAIN_IDS, SolanaWalletHandler } from "../src/connect/solana.ts";
import { WeblnHandler } from "../src/connect/webln.ts";
import * as sdk from "../src/index.ts";
import { NetworkController } from "../src/networks/controller.ts";
import type { PhishingStatus } from "../src/phishing/status.ts";
import { BlindSigningDisabledError, RequestController } from "../src/requests/controller.ts";
import { miniAppKey, walletConnectKey } from "../src/requests/types.ts";
import type { MiniAppOrigin } from "../src/requests/types.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { approval } from "./approval.ts";
import { bookDeps, evmRpc, simulateSolanaStub, idleNetworkDeps } from "./send-helpers.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "correct horse battery staple";
const VERIFY = { kind: "password" as const, password: PASSWORD };
const SITE = "https://app.example";

const siweText = (domain: string, address: string): string =>
  evm().format(
    createMessage({
      domain,
      address,
      uri: `https://${domain}/login`,
      version: "1",
      chainId: "1",
      nonce: "12341234",
      issuedAt: "2022-03-17T12:45:13.610Z",
    }),
  );
const OTHER_SITE = "https://other.example";
const MAINNET = "eip155:1";
const SOL_NET = SOLANA_CHAIN_IDS["solana:mainnet"] ?? "solana:missing";
const SOL_PUBKEY = new Uint8Array(32).fill(2);
const NOSTR_PUBKEYS = ["a".repeat(64), "b".repeat(64)] as const;
const SEPOLIA = "eip155:11155111";

const logger = { warn: () => undefined };

const pendingId = (connections: ConnectionController): string => {
  const [first] = connections.pending();
  if (first === undefined) {
    throw new Error("no pending connection");
  }
  return first.id;
};

const lower = async (address: Promise<string>): Promise<string> => {
  const resolved = await address;
  return resolved.toLowerCase();
};

const codeOf = async (run: Promise<unknown>): Promise<number | string> =>
  run
    .then(() => "resolved")
    .catch((error: unknown) => (error instanceof ProviderError ? error.code : String(error)));

const newWallet = async (): Promise<Wallet> =>
  createNodeWallet({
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

async function rig(options: { allowLocalhost?: boolean; blindSigning?: boolean } = {}) {
  const wallet = await newWallet();
  const { walletId } = await wallet.wallets.importMnemonic({
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  await wallet.vault.setBlindSigning(options.blindSigning ?? false, VERIFY);
  const apis = chains(wallet);
  const addressAt = async (groupIndex: number, network = MAINNET): Promise<string> => {
    const account = await apis.account({
      walletId,
      groupIndex,
      template: "evm.bip44",
      network,
    });
    return "address" in account ? account.address : "";
  };
  let counter = 0;
  const random = (n: number): Uint8Array => {
    counter += 1;
    return new Uint8Array(n).fill(counter % 251);
  };
  const rpcCalls: string[] = [];
  const fetchedUrls: string[] = [];
  const tokenState = {
    metadata: { symbol: "TKN", decimals: 18 },
    added: [] as string[],
    tracked: new Set<string>(),
  };
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: async (input, init) => {
      fetchedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      rpcCalls.push(body.method);
      return Promise.resolve(Response.json({ jsonrpc: "2.0", id: body.id, result: "0x10" }));
    },
    rpc: { [MAINNET]: ["https://rpc.example"], [SEPOLIA]: ["https://sepolia.example"] },
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    logger,
  });
  const transactions = new TransactionController({
    wallet,
    chains: chains(wallet),
    networks,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random,
    setTimer: () => () => undefined,
    now: () => 1000,
    logger,
  });
  await transactions.init();
  let phishingStatus: PhishingStatus = "clear";
  const phishing = { check: () => phishingStatus };
  const requests = new RequestController({
    phishing,
    blindSigning: () => wallet.getSnapshot().blindSigning,
    simulateSolana: simulateSolanaStub,
    tokens: {
      metadata: async () => Promise.resolve(tokenState.metadata),
      add: async (_network, address) => {
        await Promise.resolve();
        tokenState.added.push(address);
      },
    },
    transactions,
    ...bookDeps(),
    spark: {} as SparkController,
    nostrSign: async () => Promise.reject(new Error("nostr-sign is not wired in this test")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => {
      await Promise.resolve();
      throw new Error("solana-sign is not wired in this test");
    },
    fetch: globalThis.fetch,
    random,
    now: () => 1000,
    setTimer: () => () => undefined,
    logger,
  });
  await requests.init();
  const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  let clock = 1_800_000_000_000;
  let selected: { readonly walletId: string; readonly groupIndex: number } | undefined = {
    walletId,
    groupIndex: 0,
  };
  const selectionListeners = new Set<() => void>();
  let evmGate: Promise<void> | undefined;
  const connectionTimers: Array<{ ms: number; fn: () => unknown; cancelled: boolean }> = [];
  const connectionOptions = {
    phishing,
    setTimer: (ms: number, fn: () => unknown) => {
      const timer = { ms, fn, cancelled: false };
      connectionTimers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
    random,
    now: () => clock,
    logger,
    allowLocalhost: options.allowLocalhost ?? false,
    selectedGroup: () => selected,
    onSelectedGroup: (listener: () => void) => {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
      };
    },
    invalidateAll: () => {
      requests.invalidateAll();
    },
    evmAddress: async (group: { walletId: string; groupIndex: number }, network: string) => {
      await evmGate;
      return addressAt(group.groupIndex, network);
    },
    enabledNetworks: () => [MAINNET, SEPOLIA, SOL_NET],
    bitcoinAddress: async () => Promise.resolve("bc1qunused"),
    solanaAddress: async (group: { walletId: string; groupIndex: number }, _network: string) => {
      await Promise.resolve();
      return `SoLaNaAdd${String(group.groupIndex)}`;
    },
    tronAddress: async (_group: { walletId: string; groupIndex: number }, _network: string) => {
      await Promise.resolve();
      return "TTronAddUnused123";
    },
    nostrPubkey: async (ref: { index: number }) =>
      Promise.resolve(NOSTR_PUBKEYS[ref.index] ?? NOSTR_PUBKEYS[0]),
    invalidate: (origin: string) => {
      requests.invalidateOrigin(origin);
    },
  };
  const connections = new ConnectionController(connectionOptions);
  await connections.init();
  const handlerOptions: ConstructorParameters<typeof Eip1193Handler>[0] = {
    connections,
    requests,
    networks,
    defaultNetwork: () => MAINNET,
    isTracked: (_network, address) => tokenState.tracked.has(address.toLowerCase()),
    delegationState: async () => {
      await Promise.resolve();
      return { supported: true, state: "none" };
    },
    batches: {
      record: async () => {
        await Promise.resolve();
      },
      get: () => undefined,
    },
    txById: () => undefined,
    showCallsStatus: () => undefined,
    now: () => 0,
    random: (n) => new Uint8Array(n),
  };
  const handler = new Eip1193Handler(handlerOptions);
  const events: Eip1193Event[] = [];
  handler.subscribe((event) => events.push(event));

  /** `eth_requestAccounts` answered by the host: approve the first pending connection. */
  const connect = async (origin = SITE, network = MAINNET): Promise<ReadonlyArray<string>> => {
    const accounts = handler.handle(origin, { method: "eth_requestAccounts" });
    await vi.waitFor(() => {
      expect(connections.pending().some((p) => p.origin.origin === origin)).toBe(true);
    });
    const pending = connections.pending().find((p) => p.origin.origin === origin);
    await connections.approveConnection(pending?.id ?? "", {
      accounts: [await addressAt(0, network)],
      network,
    });
    return (await accounts) as ReadonlyArray<string>;
  };

  const approveNext = async (origin = SITE): Promise<void> => {
    await vi.waitFor(() => {
      expect(
        Object.values(requests.getState().requests).some(
          (r) =>
            r.origin.kind === "browser" &&
            r.origin.origin === origin &&
            r.stage === "awaiting-approval",
        ),
      ).toBe(true);
    });
    const request = Object.values(requests.getState().requests).find(
      (r) =>
        r.origin.kind === "browser" &&
        r.origin.origin === origin &&
        r.stage === "awaiting-approval",
    );
    await requests.approve(request?.id ?? "", "evm-sign", approval(request, VERIFY));
  };

  return {
    wallet,
    walletId,
    addressAt,
    connections,
    connectionOptions,
    handlerOptions,
    backing,
    requests,
    networks,
    handler,
    events,
    rpcCalls,
    connect,
    approveNext,
    select: (group: { walletId: string; groupIndex: number } | undefined, notify = true) => {
      selected = group;
      if (notify) {
        for (const listener of selectionListeners) {
          listener();
        }
      }
    },
    /** Gates `evmAddress` derivations until the returned release runs. */
    gateEvm: () => {
      let release = (): void => undefined;
      evmGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        evmGate = undefined;
        release();
      };
    },
    advance: (ms: number) => {
      clock += ms;
    },
    fetchedUrls,
    connectionTimers,
    tokenState,
    setPhishing: (status: PhishingStatus) => {
      phishingStatus = status;
    },
    destroy: async () => wallet.destroy(),
  };
}

const started = async (engine: sdk.WalletEngine) => {
  await vi.waitFor(() => expect(engine.status.getState().status).toBe("started"), {
    timeout: 10_000,
  });
};

async function sharedVault() {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const dataKey = randomBytes(32);
  const wallet = await newWallet();
  const { walletId } = await wallet.wallets.importMnemonic({ mnemonic: MNEMONIC, factor: VERIFY });
  const account = await chains(wallet).account({
    walletId,
    groupIndex: 0,
    template: "evm.bip44",
    network: MAINNET,
  });
  if (!("address" in account)) {
    throw new Error("missing account");
  }
  const address = account.address.toLowerCase();
  const writes: string[] = [];
  const reads: string[] = [];
  const timers = new Map<() => void, number>();
  let now = 1_800_000_000_000;
  const engines: sdk.WalletEngine[] = [];
  const io: {
    list?: () => Promise<void>;
    put?: () => Promise<void>;
    delete?: () => Promise<void>;
  } = {};
  const open = async () =>
    openIndexedDbEngineStore({ name: "shared", dataKey, random: randomBytes });
  const start = async (name: string) => {
    const engine = sdk.createWalletEngine({
      connectionAdmission: sdk.ConnectionAdmission.Manual,
      wallet,
      verifyEvent,
      publicStore: sdk.createMemoryPublicStore(),
      now: () => now,
      random: randomBytes,
      logger,
      showCallsStatus: () => undefined,
      fetch: async (_input, init) => Promise.resolve(evmRpc("0x1", init)),
      rpc: { [MAINNET]: ["https://rpc.example"] },
      setTimer: (ms, fn) => {
        timers.set(fn, ms);
        return () => timers.delete(fn);
      },
      openStore: async () => {
        const store = await open();
        return {
          ...store,
          collection: (key) => {
            const collection = store.collection(key);
            if (key !== "connections") {
              return collection;
            }
            return {
              ...collection,
              list: async () => {
                reads.push(name);
                await io.list?.();
                return collection.list();
              },
              put: async (id, bytes) => {
                writes.push(`${name}+`);
                await io.put?.();
                await collection.put(id, bytes);
              },
              delete: async (id) => {
                writes.push(`${name}-`);
                await io.delete?.();
                await collection.delete(id);
              },
            };
          },
        };
      },
    });
    engines.push(engine);
    await started(engine);
    return engine;
  };
  const grant = async (engine: sdk.WalletEngine) => {
    const result = engine.eip1193.handle(SITE, { method: "eth_requestAccounts" });
    const [pending] = engine.connections.pending();
    await engine.connections.approveConnection(pending?.id ?? "", {
      network: MAINNET,
      accounts: [address],
    });
    await expect(result).resolves.toStrictEqual([address]);
  };
  return {
    start,
    grant,
    writes,
    reads,
    timers,
    io,
    wallet,
    walletId,
    open,
    address,
    advance: (ms: number) => {
      now += ms;
    },
    destroy: async () => {
      await Promise.all(engines.map(async (engine) => engine.destroy()));
      await wallet.destroy();
      vi.unstubAllGlobals();
    },
  };
}

it("hands off one session writer and expires at the exact idle boundary", async () => {
  expect(SESSION_TTL_MS).toBe(90 * 86_400_000);
  const vault = await sharedVault();
  try {
    const a = await vault.start("A");
    const b = await vault.start("B");
    expect(vault.reads).toStrictEqual([]);
    await expect(b.eip1193.handle(SITE, { method: "eth_requestAccounts" })).rejects.toMatchObject({
      code: 4100,
    });
    const first = a.connections.admit();
    expect(a.connections.admit()).toBe(first);
    await first;
    await vault.grant(a);
    await a.connections.revoke(SITE);
    const replies: string[] = [];
    const bridge = createBrowserBridge({
      ...a,
      bitcoin: a.bitcoinWallet,
      solana: a.solanaWallet,
      tron: a.tronWallet,
      inject: (text) => replies.push(text),
      now: Date.now,
    });
    bridge.navigated(SITE);
    const message = JSON.stringify({
      qntx: 1,
      doc: "11111111-2222-4333-8444-555555555555",
      id: 1,
      method: "eth_requestAccounts",
      provider: "eip1193",
    });
    bridge.message(SITE, message);
    expect(a.connections.pending()).toHaveLength(1);
    const drain = a.connections.withdraw();
    expect(a.connections.withdraw()).toBe(drain);
    expect(a.connections.getState().ready).toBe(false);
    await drain;
    bridge.message(SITE, message);
    await b.connections.admit();
    expect(b.connections.session(SITE)).toBeUndefined();
    expect(a.accounts.getState().status).toBe("ready");
    const account = {
      kind: "hd" as const,
      walletId: vault.walletId,
      groupIndex: 0,
      template: "evm.bip44" as const,
    };
    const local = await a.requests.prepare({
      method: "evm-sign",
      account,
      network: MAINNET,
      request: { kind: "evm.typed-data", account, network: MAINNET, typedData: TYPED },
    });
    a.accounts.select(vault.walletId, a.accounts.addGroup(vault.walletId));
    expect(a.requests.getState().requests[local.id]?.stage).toBe("invalidated");
    a.accounts.select(vault.walletId, 0);
    expect(replies).toStrictEqual([]);
    bridge.dispose();
    await expect(a.connections.revoke(SITE)).rejects.toMatchObject({ code: 4100 });
    expect(vault.writes).toStrictEqual(["A+", "A-"]);
    await vault.grant(b);
    const authorized = () => b.connections.authorize(SITE, MAINNET, "personal_sign");
    const wake = [...vault.timers].find(([, ms]) => ms === 2_147_483_647)?.[0];
    expect(wake).toBeDefined();
    vault.advance(2_147_483_647);
    wake?.();
    expect([...vault.timers.values()].filter((ms) => ms === 2_147_483_647)).toHaveLength(1);
    vault.advance(SESSION_TTL_MS - 2_147_483_647 - 1);
    const session = authorized();
    await expect(b.eip1193.handle(SITE, { method: "eth_chainId" })).resolves.toBe("0x1");
    await expect(
      b.eip1193.handle(SITE, { method: "personal_sign", params: ["0x00", "wrong"] }),
    ).rejects.toMatchObject({ code: 4100 });
    expect(authorized().lastUsedAt).toBe(session.createdAt);
    vault.advance(1);
    expect(authorized).toThrow(expect.objectContaining({ code: 4100 }));
    wake?.();
    await vault.grant(b);
    vault.advance(1000);
    await expect(b.eip1193.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([
      vault.address,
    ]);
    expect(authorized().lastUsedAt).toBe(authorized().createdAt + 1000);
    await b.destroy();
    const restarted = await vault.start("B");
    expect(restarted.connections.getState().ready).toBe(false);
    await restarted.connections.admit();
    vault.advance(SESSION_TTL_MS - 1);
    expect(restarted.connections.session(SITE)).toBeDefined();
    vault.advance(1);
    const timer = [...vault.timers].find(([, ms]) => ms === 2_147_483_647)?.[0];
    timer?.();
    expect(restarted.connections.getState().sessions).toStrictEqual({});
    await restarted.connections.withdraw();
    expect(vault.writes).toStrictEqual(["A+", "A-", "B+", "B-", "B+", "B+", "B-"]);
    vault.io.list = async () => Promise.reject(new Error("unavailable"));
    const publications: boolean[] = [];
    const off = a.connections.store.subscribe(({ ready }) => publications.push(ready));
    await expect(a.connections.admit()).rejects.toMatchObject({ code: -32603 });
    off();
    expect(publications).not.toContain(true);
    delete vault.io.list;
    await checkDrain(vault, a, restarted);
    await checkStorageFailures(vault, restarted);
    await checkCommittedSend(vault, restarted);
    await checkLateApproval(vault, restarted);
    await vault.wallet.vault.lock();
    await vi.waitFor(() => expect(restarted.status.getState().status).toBe("stopped"));
    await expect(restarted.connections.admit()).rejects.toMatchObject({ code: 4100 });
    await vault.wallet.vault.unlock(VERIFY);
    await started(restarted);
    expect(restarted.connections.getState().ready).toBe(false);
  } finally {
    await vault.destroy();
  }
});

type SharedVault = Awaited<ReturnType<typeof sharedVault>>;

function barrier() {
  let release = (): void => undefined;
  let mark = (): void => undefined;
  const entered = new Promise<void>((resolve) => {
    mark = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    wait: async () => {
      mark();
      await gate;
    },
  };
}

async function checkDrain(vault: SharedVault, a: sdk.WalletEngine, b: sdk.WalletEngine) {
  const list = barrier();
  vault.io.list = list.wait;
  const admitting = codeOf(a.connections.admit());
  await list.entered;
  const withdrawing = a.connections.withdraw();
  await expect(a.connections.admit()).rejects.toMatchObject({ code: 4100 });
  list.release();
  await withdrawing;
  await expect(admitting).resolves.toBe(4100);
  expect(a.connections.getState().ready).toBe(false);
  delete vault.io.list;
  await a.connections.admit();
  const failed = codeOf(a.eip1193.handle(SITE, { method: "eth_requestAccounts" }));
  vault.io.put = async () => Promise.reject(new Error("full"));
  await expect(
    a.connections.approveConnection(a.connections.pending()[0]?.id ?? "", {
      network: MAINNET,
      accounts: [vault.address],
    }),
  ).rejects.toMatchObject({ code: -32603 });
  expect(a.connections.pending()).toHaveLength(0);
  await expect(failed).resolves.toBe(-32603);
  delete vault.io.put;
  await vault.grant(a);
  const write = barrier();
  vault.io.put = write.wait;
  vault.advance(1000);
  const result = codeOf(a.eip1193.handle(SITE, { method: "eth_accounts" }));
  await write.entered;
  const queued = codeOf(a.connections.setCurrentNetwork(SITE, MAINNET));
  const before = vault.writes.length;
  const drained = vi.fn();
  const done = a.connections.withdraw().then(drained);
  expect(a.connections.session(SITE)).toBeUndefined();
  await expect(a.connections.admit()).rejects.toMatchObject({ code: 4100 });
  expect(drained).not.toHaveBeenCalled();
  write.release();
  await done;
  delete vault.io.put;
  await expect(result).resolves.toBe(4100);
  await expect(queued).resolves.toBe(4100);
  expect(vault.writes).toHaveLength(before);
  await b.connections.admit();
  const restored = b.connections.authorize(SITE, MAINNET, "personal_sign");
  expect(restored.lastUsedAt).toBe(restored.createdAt + 1000);
  const settlement = barrier();
  const topic = "a".repeat(64);
  const late = codeOf(
    b.connections.establishWalletConnect(
      { [MAINNET]: { methods: ["personal_sign"], notifications: [] } },
      async () => {
        await settlement.wait();
        return {
          kind: "walletconnect",
          origin: walletConnectKey(topic),
          topic,
          name: "peer",
          url: SITE,
          verify: { validation: "UNKNOWN", isScam: false },
        };
      },
    ),
  );
  await settlement.entered;
  await b.connections.withdraw();
  await b.connections.admit();
  settlement.release();
  await expect(late).resolves.toBe(4100);
  expect(vault.writes).toHaveLength(before);
}

async function checkStorageFailures(vault: SharedVault, engine: sdk.WalletEngine) {
  const { connections } = engine;
  const grant = connections.authorize(SITE, MAINNET, "personal_sign");
  vault.io.delete = async () => Promise.reject(new Error("read only"));
  const disconnect = connections.revoke(SITE);
  expect(connections.session(SITE)).toBeUndefined();
  await expect(disconnect).rejects.toMatchObject({ code: -32603 });
  await expect(
    engine.eip1193.handle(SITE, { method: "eth_requestAccounts" }),
  ).rejects.toMatchObject({ code: 4100 });
  delete vault.io.delete;
  await connections.withdraw();
  await connections.admit();
  expect(connections.session(SITE)).toStrictEqual(grant);
  await expect(connections.touch(grant)).rejects.toMatchObject({ code: 4100 });
  await connections.withdraw();
  const store = await vault.open();
  const collection = store.collection("connections");
  const encode = (patch: Record<string, unknown>) =>
    new TextEncoder().encode(JSON.stringify({ ...grant, ...patch }));
  const malformed = async (patch: Record<string, unknown>) => {
    const bytes = encode(patch);
    await collection.put(grant.id, bytes);
    await connections.admit();
    expect(connections.session(SITE)).toBeUndefined();
    await connections.withdraw();
    await expect(collection.get(grant.id)).resolves.toStrictEqual(bytes);
  };
  await malformed({ createdAt: 1.5 });
  await malformed({ lastUsedAt: grant.lastUsedAt + 1 });
  await malformed({ lastUsedAt: grant.lastUsedAt - 0.5 });
  await malformed({ createdAt: Number.MIN_SAFE_INTEGER - 1 });
  await malformed({ scopes: { [MAINNET]: { accounts: "wrong" } } });
  await collection.put(
    grant.id,
    encode({ createdAt: 0, lastUsedAt: grant.lastUsedAt - SESSION_TTL_MS }),
  );
  vault.io.delete = async () => Promise.reject(new Error("read only"));
  await expect(connections.admit()).rejects.toMatchObject({ code: -32603 });
  expect(connections.getState().ready).toBe(false);
  delete vault.io.delete;
  await connections.admit();
  await expect(collection.list()).resolves.toStrictEqual([]);
  await connections.withdraw();
  await collection.put(grant.id, encode({}));
  await store.close();
  await connections.admit();
}

async function awaitingApproval(engine: sdk.WalletEngine) {
  return vi.waitFor(() => {
    const request = Object.values(engine.requests.getState().requests).find(
      (entry) => entry.stage === "awaiting-approval",
    );
    if (!request) {
      throw new Error("waiting for approval");
    }
    return request;
  });
}

async function checkCommittedSend(vault: SharedVault, engine: sdk.WalletEngine) {
  const before = engine.connections.session(SITE)?.lastUsedAt;
  vault.advance(1);
  const send = codeOf(
    engine.eip1193.handle(SITE, {
      method: "eth_sendTransaction",
      params: [{ from: vault.address, to: `0x${"22".repeat(20)}`, value: "0x1" }],
    }),
  );
  const pending = await awaitingApproval(engine);
  vault.io.put = async () => Promise.reject(new Error("full"));
  const submitted = await engine.requests.approve(
    pending.id,
    "evm-sign",
    approval(pending, VERIFY),
  );
  await expect(send).resolves.toBe(-32603);
  expect(Object.values(engine.transactions.getState().txs)).toMatchObject([submitted]);
  expect(engine.connections.session(SITE)?.lastUsedAt).toBe(before);
  delete vault.io.put;
}

async function checkLateApproval(vault: SharedVault, engine: sdk.WalletEngine) {
  vault.advance(SESSION_TTL_MS - 2);
  const result = codeOf(
    engine.eip1193.handle(SITE, { method: "personal_sign", params: ["0x6869", vault.address] }),
  );
  const pending = await awaitingApproval(engine);
  vault.advance(1);
  await expect(
    engine.requests.approve(pending.id, "evm-sign", approval(pending, VERIFY)),
  ).rejects.toThrow(/invalidated/);
  await expect(result).resolves.toBe(4001);
  expect(engine.requests.getState().requests[pending.id]?.stage).toBe("invalidated");
}

const actions = ["admit", "grant", "use", "revoke", "switch", "timer", "lock", "restart"] as const;
type Action = (typeof actions)[number];

type ConnectRig = Awaited<ReturnType<typeof rig>>;

async function trace(r: ConnectRig, steps: ReadonlyArray<Action>) {
  const store = createMemoryEngineStore();
  const rows = store.collection("connections");
  const writes: string[] = [];
  const expected: string[] = [];
  const timers = new Set<() => unknown>();
  let now = 0;
  const make = (name: string) => {
    const connections = new sdk.ConnectionController({
      ...r.connectionOptions,
      connectionAdmission: sdk.ConnectionAdmission.Manual,
      evmAddress: async () => Promise.resolve("0x1"),
      now: () => now,
      setTimer: (_ms, fn) => {
        timers.add(fn);
        return () => timers.delete(fn);
      },
      openStore: async () =>
        Promise.resolve({
          ...store,
          collection: () => ({
            ...rows,
            put: async (key, value) => {
              writes.push(`${name}+`);
              await rows.put(key, value);
            },
            delete: async (key) => {
              writes.push(`${name}-`);
              await rows.delete(key);
            },
          }),
        }),
    });
    const handler = new Eip1193Handler({ ...r.handlerOptions, connections });
    return { name, connections, handler };
  };
  let a = make("A");
  let b = make("B");
  await Promise.all([a.connections.init(), b.connections.init()]);
  let owner: string | undefined;
  let deadline: number | undefined;
  const remove = () => {
    if (owner && deadline !== undefined) {
      expected.push(`${owner}-`);
      deadline = undefined;
    }
  };
  const step = async (action: Action) => {
    now += 1000;
    if (action === "switch") {
      await a.connections.withdraw();
      [a, b] = [b, a];
    }
    const { connections, handler, name } = a;
    let reply: unknown;
    let expectedReply: unknown;
    switch (action) {
      case "switch":
      case "admit":
        owner = name;
        await connections.admit();
        if (deadline !== undefined && now >= deadline) {
          remove();
        }
        break;
      case "grant":
        if (owner && deadline === undefined) {
          const result = handler.handle(SITE, { method: "eth_requestAccounts" });
          await connections.approveConnection(pendingId(connections), {
            accounts: ["0x1"],
            network: MAINNET,
          });
          await result;
          expected.push(`${name}+`);
          deadline = now + SESSION_TTL_MS;
        }
        break;
      case "use":
        reply = await handler
          .handle(SITE, { method: "eth_accounts" })
          .catch((error: unknown) => (error instanceof ProviderError ? error.code : error));
        expectedReply = owner ? (deadline === undefined ? [] : ["0x1"]) : 4100;
        if (owner && deadline !== undefined) {
          expected.push(`${name}+`);
          deadline = now + SESSION_TTL_MS;
        }
        break;

      case "revoke":
        reply = await codeOf(connections.revoke(SITE));
        expectedReply = owner ? "resolved" : 4100;
        remove();
        break;
      case "timer": {
        now += SESSION_TTL_MS;
        const [wake] = timers;
        wake?.();
        remove();
        break;
      }
      case "lock":
      case "restart":
        await Promise.all([a.connections.destroy(), b.connections.destroy()]);
        if (action === "restart") {
          a = make(a.name);
          b = make(b.name);
        }
        owner = undefined;
        await Promise.all([a.connections.init(), b.connections.init()]);
        break;
    }
    const state = [a, b].map(({ connections: c }) => [
      c.getState().ready,
      Object.values(c.getState().sessions)[0]?.lastUsedAt,
    ]);
    const live = owner && deadline !== undefined ? deadline - SESSION_TTL_MS : undefined;
    expect([reply, state, writes, timers.size]).toStrictEqual([
      expectedReply,
      [
        [owner === a.name, live],
        [false, undefined],
      ],
      expected,
      live === undefined ? 0 : 1,
    ]);
  };
  for (const action of steps) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a trace is a sequence of observable operations
    await step(action);
  }
  await Promise.all([a.connections.destroy(), b.connections.destroy()]);
}

async function visit(r: ConnectRig, steps: Action[]): Promise<void> {
  if (steps.length === 4) {
    return trace(r, steps);
  }
  for (const action of actions) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- enumerate without retaining the trace tree
    await visit(r, [...steps, action]);
  }
}

it("matches a single-writer clock for every prefix through four actions and longer traces", async () => {
  const r = await rig();
  try {
    await visit(r, []);
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...actions), { minLength: 5, maxLength: 80 }),
        async (steps) => trace(r, steps),
      ),
      { seed: 667 },
    );
    await expect(r.connections.admit()).rejects.toMatchObject({ code: -32602 });
    await expect(r.connections.withdraw()).rejects.toMatchObject({ code: -32602 });
    expect(r.connections.getState().ready).toBe(true);
  } finally {
    await r.destroy();
  }
});

const TYPED = JSON.stringify({
  types: {
    EIP712Domain: [
      { name: "name", type: "string" },
      { name: "chainId", type: "uint256" },
    ],
    Mail: [{ name: "contents", type: "string" }],
  },
  primaryType: "Mail",
  domain: { name: "Test", chainId: 1 },
  message: { contents: "hello" },
});

describe("connection sessions", () => {
  it("accepts https origins, rejects the rest, localhost only in development", async () => {
    const r = await rig();
    expect(r.connections.checkOrigin(SITE)).toStrictEqual({ kind: "browser", origin: SITE });
    for (const bad of [
      "http://app.example",
      "https://app.example/path",
      "https://u:p@app.example",
      "app.example",
      "http://localhost:3000",
    ]) {
      expect(() => r.connections.checkOrigin(bad)).toThrow(ProviderError);
    }
    await expect(
      codeOf(r.handler.handle("http://app.example", { method: "eth_accounts" })),
    ).resolves.toBe(4100);
    await r.destroy();

    const dev = await rig({ allowLocalhost: true });
    expect(dev.connections.checkOrigin("http://localhost:3000").origin).toBe(
      "http://localhost:3000",
    );
    await dev.destroy();
  });

  it("builds a session from an approval, persists it and checks scope", async () => {
    const r = await rig();
    const accounts = await r.connect();
    const address = await lower(r.addressAt(0));
    expect(accounts).toStrictEqual([address]);
    const session = r.connections.session(SITE);
    expect(session).toMatchObject({
      currentNetwork: MAINNET,
      scopes: { [MAINNET]: { accounts: [`${MAINNET}:${address}`] } },
    });
    expect(r.connections.authorize(SITE, MAINNET, "personal_sign")).toBe(session);
    expect(() => r.connections.authorize(SITE, SEPOLIA, "personal_sign")).toThrow(ProviderError);
    expect(() => r.connections.authorize(SITE, MAINNET, "eth_sign")).toThrow(ProviderError);
    expect(() => r.connections.authorize(OTHER_SITE, MAINNET, "personal_sign")).toThrow(
      ProviderError,
    );

    const reopened = new ConnectionController(r.connectionOptions);
    await reopened.init();
    expect(reopened.session(SITE)).toStrictEqual(session);
    await r.destroy();
  });

  it("rejection gives 4001, a second pending request gives -32002, lock rejects and clears", async () => {
    const r = await rig();
    const first = codeOf(r.handler.handle(SITE, { method: "eth_requestAccounts" }));
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await expect(codeOf(r.handler.handle(SITE, { method: "eth_requestAccounts" }))).resolves.toBe(
      -32002,
    );
    r.connections.rejectConnection(pendingId(r.connections));
    await expect(first).resolves.toBe(4001);
    expect(r.connections.pending()).toHaveLength(0);

    const second = codeOf(r.handler.handle(SITE, { method: "eth_requestAccounts" }));
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    r.connections.lock();
    await expect(second).resolves.toBe(4001);
    expect(r.connections.getState()).toStrictEqual({ sessions: {}, pending: {}, ready: false });
    await r.destroy();
  });

  it("drops sessions unused for 90 days when unlocking", async () => {
    const r = await rig();
    await r.connect();
    await r.connect(OTHER_SITE);
    r.advance(SESSION_TTL_MS - 1);
    await r.handler.handle(OTHER_SITE, { method: "eth_accounts" });
    r.advance(2);
    const reopened = new ConnectionController(r.connectionOptions);
    await reopened.init();
    expect(reopened.session(SITE)).toBeUndefined();
    expect(reopened.session(OTHER_SITE)).toBeDefined();
    await r.destroy();
  });

  it("revoking voids the origin's pending request", async () => {
    const r = await rig();
    await r.connect();
    const signing = codeOf(
      r.handler.handle(SITE, {
        method: "personal_sign",
        params: ["0x68656c6c6f", await r.addressAt(0)],
      }),
    );
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    await r.connections.revoke(SITE);
    await expect(signing).resolves.toBe(4001);
    expect(Object.values(r.requests.getState().requests)[0]?.stage).toBe("invalidated");
    expect(r.connections.session(SITE)).toBeUndefined();
    expect(r.events.map((e) => e.name)).toContain("disconnect");
    await r.destroy();
  });

  it("switching account group moves the accounts and emits accountsChanged", async () => {
    const r = await rig();
    const [first] = await r.connect();
    const second = await lower(r.addressAt(1));
    r.select({ walletId: r.walletId, groupIndex: 1 });
    await vi.waitFor(() => {
      expect(r.connections.sessionAccounts(SITE, MAINNET)?.addresses).toStrictEqual([second]);
    });
    // A fresh session's accounts go [] → [first] (connect emits accountsChanged), then the group
    // switch emits accountsChanged([second]).
    expect(r.events.filter((e) => e.name === "accountsChanged")).toStrictEqual([
      { name: "accountsChanged", origin: SITE, accounts: [first] },
      { name: "accountsChanged", origin: SITE, accounts: [second] },
    ]);
    await r.destroy();
  });
});

describe("session binding", () => {
  const HELLO = `0x${Buffer.from("hello dapp", "utf8").toString("hex")}`;

  const awaitingRequest = (r: Awaited<ReturnType<typeof rig>>) =>
    Object.values(r.requests.getState().requests).find((x) => x.stage === "awaiting-approval");

  const pendingId = (r: Awaited<ReturnType<typeof rig>>): string =>
    r.connections.pending()[0]?.id ?? "";

  const solanaHandler = (r: Awaited<ReturnType<typeof rig>>) =>
    new SolanaWalletHandler({
      connections: r.connections,
      requests: r.requests,
      solanaAccount: async (group, _network) => {
        await Promise.resolve();
        return {
          address: `SoLaNaAdd${String(group.groupIndex)}`,
          publicKey: SOL_PUBKEY,
        };
      },
      solanaNetwork: () => SOL_NET,
    });

  it("a selection change re-points the session, voids a pending request and signs with the new group", async () => {
    const r = await rig();
    const [first] = await r.connect();
    const second = await lower(r.addressAt(1));

    const signing = codeOf(
      r.handler.handle(SITE, { method: "personal_sign", params: [HELLO, first] }),
    );
    await vi.waitFor(() => {
      expect(awaitingRequest(r)).toBeDefined();
    });
    r.select({ walletId: r.walletId, groupIndex: 1 });
    await vi.waitFor(() => {
      expect(r.connections.sessionAccounts(SITE, MAINNET)?.addresses).toStrictEqual([second]);
    });
    await expect(signing).resolves.toBe(4001);
    expect(awaitingRequest(r)).toBeUndefined();

    await expect(r.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([
      second,
    ]);
    const changed = r.events.filter((e) => e.name === "accountsChanged");
    expect(changed.at(-1)).toStrictEqual({
      name: "accountsChanged",
      origin: SITE,
      accounts: [second],
    });

    const signature = r.handler.handle(SITE, {
      method: "personal_sign",
      params: [HELLO, second],
    });
    await r.approveNext();
    const recovered = await recoverMessageAddress({
      message: "hello dapp",
      signature: (await signature) as `0x${string}`,
    });
    expect(recovered.toLowerCase()).toBe(second);
    await expect(
      codeOf(r.handler.handle(SITE, { method: "personal_sign", params: [HELLO, first] })),
    ).resolves.toBe(4100);
    await r.destroy();
  });

  it("signs with the session's bound group even when the selection moved unobserved", async () => {
    const r = await rig();
    const [first] = await r.connect();
    /* A selection path the controller's subscription never sees leaves the binding as it is. */
    r.select({ walletId: r.walletId, groupIndex: 1 }, false);
    const signature = r.handler.handle(SITE, {
      method: "personal_sign",
      params: [HELLO, first],
    });
    await r.approveNext();
    const recovered = await recoverMessageAddress({
      message: "hello dapp",
      signature: (await signature) as `0x${string}`,
    });
    expect(recovered.toLowerCase()).toBe(first);
    await r.destroy();
  });

  it("a silent solana connect returns the session's account after an unobserved selection change", async () => {
    const r = await rig();
    const solana = solanaHandler(r);
    const pending = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "solana" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(pendingId(r), {
      accounts: [await r.addressAt(0)],
      network: MAINNET,
    });
    await pending;
    const bound = "SoLaNaAdd0";
    r.select({ walletId: r.walletId, groupIndex: 1 }, false);
    await expect(
      solana.handle(SITE, { method: "standard:connect", params: { silent: true } }),
    ).resolves.toMatchObject({ accounts: [{ address: bound }] });
    await expect(
      solana.handle(OTHER_SITE, { method: "standard:connect", params: { silent: true } }),
    ).rejects.toMatchObject({ code: 4100 });
    expect(r.connections.pending()).toHaveLength(0);
    await r.destroy();
  });

  it("a request prepared while a re-point is in flight is invalidated once it persists", async () => {
    const r = await rig();
    const [first] = await r.connect();
    const release = r.gateEvm();
    r.select({ walletId: r.walletId, groupIndex: 1 });
    const signing = codeOf(
      r.handler.handle(SITE, { method: "personal_sign", params: [HELLO, first] }),
    );
    await vi.waitFor(() => {
      expect(awaitingRequest(r)).toBeDefined();
    });
    release();
    const second = await lower(r.addressAt(1));
    await vi.waitFor(() => {
      expect(r.connections.sessionAccounts(SITE, MAINNET)?.addresses).toStrictEqual([second]);
    });
    await expect(signing).resolves.toBe(4001);
    await r.destroy();
  });

  it("concurrent touch, re-point and grant writes leave one consistent session", async () => {
    const r = await rig();
    await r.connect();
    const release = r.gateEvm();
    const grant = r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    r.select({ walletId: r.walletId, groupIndex: 1 });
    const approved = r.connections.approveConnection(pendingId(r), {
      accounts: [await r.addressAt(1, SEPOLIA)],
      network: SEPOLIA,
    });
    const touched = codeOf(r.handler.handle(SITE, { method: "eth_accounts" }));
    release();
    await Promise.all([approved, grant]);
    await expect(touched).resolves.toBe(4100);
    const second = await lower(r.addressAt(1));
    const secondSepolia = await lower(r.addressAt(1, SEPOLIA));
    await vi.waitFor(() => {
      expect(r.connections.sessionAccounts(SITE, MAINNET)?.addresses).toStrictEqual([second]);
    });
    const session = r.connections.session(SITE);
    expect(session?.group).toStrictEqual({ walletId: r.walletId, groupIndex: 1 });
    expect(session?.scopes[MAINNET]?.accounts).toStrictEqual([`${MAINNET}:${second}`]);
    expect(session?.scopes[SEPOLIA]?.accounts).toStrictEqual([`${SEPOLIA}:${secondSepolia}`]);
    await r.destroy();
  });

  it("a grant merging into a session bound to another group re-points it and voids requests", async () => {
    const r = await rig();
    const [first] = await r.connect();
    /* The selection moved unobserved — the session still binds group 0. */
    r.select({ walletId: r.walletId, groupIndex: 1 }, false);
    const grant = r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const signing = codeOf(
      r.handler.handle(SITE, { method: "personal_sign", params: [HELLO, first] }),
    );
    await vi.waitFor(() => {
      expect(awaitingRequest(r)).toBeDefined();
    });
    await r.connections.approveConnection(pendingId(r), {
      accounts: [await r.addressAt(1, SEPOLIA)],
      network: SEPOLIA,
    });
    await grant;
    await expect(signing).resolves.toBe(4001);
    const second = await lower(r.addressAt(1));
    const session = r.connections.session(SITE);
    expect(session?.group).toStrictEqual({ walletId: r.walletId, groupIndex: 1 });
    expect(session?.scopes[MAINNET]?.accounts).toStrictEqual([`${MAINNET}:${second}`]);
    await r.destroy();
  });

  it("a later grant keeps the session's nostr and lightning policies", async () => {
    const r = await rig();
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 0 });
    const nostrGrant = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(pendingId(r), {
      accounts: [await r.addressAt(0)],
      network: MAINNET,
      nostr: { pubkey: NOSTR_PUBKEYS[0], policy: { signing: "always", decrypt: true } },
    });
    await nostrGrant;
    const lightningGrant = r.connections.request(
      { kind: "browser", origin: SITE },
      {
        kind: "connect",
        namespace: "lightning",
      },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(pendingId(r), {
      accounts: [],
      network: MAINNET,
      lightning: { policy: { balance: true } },
    });
    await lightningGrant;
    await r.connect();
    const session = r.connections.session(SITE);
    expect(session?.nostrPolicy).toStrictEqual({ signing: "always", decrypt: true });
    expect(session?.lightningPolicy).toStrictEqual({ balance: true });
    await r.destroy();
  });

  it("clearing the selection empties chain scopes and providers resolve no account", async () => {
    const r = await rig();
    const [first] = await r.connect();
    r.select(undefined);
    await vi.waitFor(() => {
      expect(r.connections.session(SITE)?.group).toBeUndefined();
    });
    expect(r.connections.sessionAccounts(SITE, MAINNET)).toBeUndefined();
    expect(r.connections.session(SITE)?.scopes[MAINNET]?.accounts).toStrictEqual([]);
    await expect(r.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([]);
    await expect(
      codeOf(r.handler.handle(SITE, { method: "personal_sign", params: [HELLO, first] })),
    ).resolves.toBe(4100);
    await r.destroy();
  });

  it("isSession rejects malformed group and identity fields, a group-less session has no binding", () => {
    const base = {
      id: "s1",
      origin: { kind: "browser" as const, origin: SITE },
      scopes: {},
      currentNetwork: MAINNET,
      createdAt: 0,
      lastUsedAt: 0,
    };
    expect(isSession(base)).toBe(true);
    expect(isSession({ ...base, group: { walletId: "w", groupIndex: -1 } })).toBe(false);
    expect(isSession({ ...base, group: { walletId: "w", groupIndex: 0.5 } })).toBe(false);
    expect(isSession({ ...base, group: { walletId: 1, groupIndex: 0 } })).toBe(false);
    expect(isSession({ ...base, identity: { kind: "imported", walletId: "w", index: 0 } })).toBe(
      false,
    );
    expect(isSession({ ...base, identity: { kind: "derived", walletId: "w", index: -1 } })).toBe(
      false,
    );
    expect(isSession({ ...base, identity: { kind: "derived", walletId: "w", index: 0 } })).toBe(
      true,
    );
    const unbound = {
      ...base,
      scopes: {
        [MAINNET]: { accounts: [`${MAINNET}:0xabc`], methods: [], notifications: [] },
      },
    };
    expect(sessionAccounts(unbound, MAINNET)).toBeUndefined();
  });
});

describe("sign-in origin binding", () => {
  const solanaSignInHandler = (r: Awaited<ReturnType<typeof rig>>) =>
    new SolanaWalletHandler({
      connections: r.connections,
      requests: r.requests,
      solanaAccount: async (group, _network) => {
        await Promise.resolve();
        return {
          address: `SoLaNaAdd${String(group.groupIndex)}`,
          publicKey: SOL_PUBKEY,
        };
      },
      solanaNetwork: () => SOL_NET,
    });

  it("a malformed siwe claiming another domain is refused before a request exists", async () => {
    const r = await rig();
    const [first = ""] = await r.connect();
    const base = siweText("victim.example", first);
    const variants = [`${base}\nFoo: bar`, base.replace("Version: 1", "Version:  1")];
    for (const text of variants) {
      const hex = `0x${Buffer.from(text, "utf8").toString("hex")}`;
      // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time keeps failures readable
      await expect(
        codeOf(r.handler.handle(SITE, { method: "personal_sign", params: [hex, first] })),
      ).resolves.toBe(-32602);
    }
    expect(Object.keys(r.requests.getState().requests)).toHaveLength(0);
    await r.destroy();
  });

  it("solana:signMessage of a malformed siws for another domain is refused", async () => {
    const r = await rig();
    const solana = solanaSignInHandler(r);
    const connected = solana.handle(SITE, { method: "standard:connect" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(pendingId(r.connections), {
      accounts: [await r.addressAt(0)],
      network: MAINNET,
    });
    await connected;
    const text =
      "victim.example wants you to sign in with your Solana account:\nSoLaNaAdd0\nNonce: abc";
    await expect(
      solana.handle(SITE, {
        method: "solana:signMessage",
        params: { message: new TextEncoder().encode(text) },
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(Object.keys(r.requests.getState().requests)).toHaveLength(0);
    await r.destroy();
  });
});

describe("nostr connections", () => {
  const pendingNostrId = (r: Awaited<ReturnType<typeof rig>>, origin = SITE): string =>
    r.connections.pending().find((p) => p.origin.origin === origin)?.id ?? "";

  const nostrConnect = async (
    r: Awaited<ReturnType<typeof rig>>,
    pubkey: string,
    policy: NostrPolicy,
    origin = SITE,
  ): Promise<void> => {
    const pending = r.connections.request(
      { kind: "browser", origin },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending().some((p) => p.origin.origin === origin)).toBe(true);
    });
    const id = pendingNostrId(r, origin);
    await r.connections.approveConnection(id, {
      accounts: [await r.addressAt(0)],
      network: MAINNET,
      nostr: { pubkey, policy },
    });
    await pending;
  };

  it("a nostr approval creates the nostr scope and persists the policy", async () => {
    const r = await rig();
    const [pubkey] = NOSTR_PUBKEYS;
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 0 });
    const policy: NostrPolicy = { signing: "ask", decrypt: false };
    await nostrConnect(r, pubkey, policy);
    const session = r.connections.session(SITE);
    expect(session?.scopes["nostr"]?.accounts).toStrictEqual([`nostr:${pubkey}`]);
    expect(session?.scopes["nostr"]?.methods).toContain("signEvent");
    expect(r.connections.nostrPolicy(SITE)).toStrictEqual(policy);
    expect(r.connections.nostrIdentity(SITE)?.pubkey).toBe(pubkey);
    expect(r.connections.authorize(SITE, "nostr", "signEvent")).toBe(session);
    await r.destroy();
  });

  it("approving a pubkey other than the active identity's is rejected", async () => {
    const r = await rig();
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 0 });
    const pending = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending().length).toBeGreaterThan(0);
    });
    const id = pendingNostrId(r);
    await expect(
      r.connections.approveConnection(id, {
        accounts: [await r.addressAt(0)],
        network: MAINNET,
        nostr: { pubkey: "c".repeat(64), policy: { signing: "ask", decrypt: false } },
      }),
    ).rejects.toBeInstanceOf(ProviderError);
    r.connections.rejectConnection(id);
    await expect(pending).rejects.toBeInstanceOf(ProviderError);
    await r.destroy();
  });

  it("setActiveIdentity re-points authorized nostr sessions' account", async () => {
    const r = await rig();
    const [first, second] = NOSTR_PUBKEYS;
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 0 });
    await nostrConnect(r, first, { signing: "ask", decrypt: false });
    expect(r.connections.nostrIdentity(SITE)?.pubkey).toBe(first);
    // Switching to index 1 re-points the session's nostr account.
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 1 });
    expect(r.connections.nostrIdentity(SITE)?.pubkey).toBe(second);
    // Clearing the identity empties it.
    await r.connections.setActiveIdentity(undefined);
    expect(r.connections.nostrIdentity(SITE)).toBeUndefined();
    await r.destroy();
  });

  it("an identity switch voids a pending nostr-sign and crypt runs on the bound identity", async () => {
    const r = await rig();
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 0 });
    await nostrConnect(r, NOSTR_PUBKEYS[0], { signing: "ask", decrypt: true });
    const refs: unknown[] = [];
    const nip07 = new Nip07Handler({
      connections: r.connections,
      requests: r.requests,
      signerFor: (ref) => {
        refs.push(ref);
        return nostr(r.wallet).signer(ref);
      },
    });
    const signing = nip07.handle(SITE, {
      method: "signEvent",
      params: { kind: 1, content: "hi", created_at: 1, tags: [] },
    });
    await vi.waitFor(() => {
      expect(
        Object.values(r.requests.getState().requests).some((x) => x.stage === "awaiting-approval"),
      ).toBe(true);
    });
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 1 });
    const settled = await signing.then(() => undefined).catch((error: unknown) => error);
    expect(settled).toMatchObject({ stage: "invalidated" });
    expect(r.connections.session(SITE)?.identity).toStrictEqual({
      kind: "derived",
      walletId: r.walletId,
      index: 1,
    });
    await nip07
      .handle(SITE, {
        method: "nip44.decrypt",
        params: ["c".repeat(64), "ciphertext"],
      })
      .catch(() => undefined);
    expect(refs.at(-1)).toStrictEqual({ kind: "derived", walletId: r.walletId, index: 1 });
    await r.destroy();
  });
});

describe("Eip1193Handler", () => {
  it("answers an unconnected page with no accounts and the default chain", async () => {
    const r = await rig();
    await expect(r.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([]);
    await expect(r.handler.handle(SITE, { method: "eth_chainId" })).resolves.toBe("0x1");
    await expect(
      r.handler.handle(SITE, { method: "wallet_getPermissions" }),
    ).resolves.toStrictEqual([]);
    await r.destroy();
  });

  it("eth_requestAccounts waits for the host's approval by id", async () => {
    const r = await rig();
    const accounts = await r.connect();
    await expect(r.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual(
      accounts,
    );
    await expect(
      r.handler.handle(SITE, { method: "wallet_getPermissions" }),
    ).resolves.toMatchObject([{ parentCapability: "eth_accounts", invoker: SITE }]);
    expect(r.events.map((e) => e.name)).toContain("connect");
    await r.destroy();
  });

  it("personal_sign goes through the pipeline and the signature recovers to the account", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const signature = r.handler.handle(SITE, {
      method: "personal_sign",
      params: [`0x${Buffer.from("hello dapp").toString("hex")}`, address],
    });
    await r.approveNext();
    const hex = (await signature) as `0x${string}`;
    await expect(recoverMessageAddress({ message: "hello dapp", signature: hex })).resolves.toBe(
      address,
    );
    await vi.waitFor(async () => {
      await expect(r.requests.signLog()).resolves.toHaveLength(1);
    });
    const log = await r.requests.signLog();
    expect(log[0]).toMatchObject({
      method: "evm-sign",
      outcome: "submitted",
      origin: { kind: "browser", origin: SITE },
      summary: "message",
    });
    await r.destroy();
  });

  it("a SIWE message for another domain is refused with -32602 before approval", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const text = siweText("evil.example", address);
    await expect(
      r.handler.handle(SITE, {
        method: "personal_sign",
        params: [`0x${Buffer.from(text).toString("hex")}`, address],
      }),
    ).rejects.toMatchObject({ code: -32_602 });
    expect(Object.values(r.requests.getState().requests)).toHaveLength(0);
    await r.destroy();
  });

  it("a SIWE message for the page reaches approval with the parsed sign-in", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const text = siweText("app.example", address);
    const signature = r.handler.handle(SITE, {
      method: "personal_sign",
      params: [`0x${Buffer.from(text).toString("hex")}`, address],
    });
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    const [pending] = Object.values(r.requests.getState().requests);
    expect(pending?.display).toMatchObject({
      message: { kind: "text", text, signIn: { status: "valid" } },
    });
    expect(pending?.risk).toStrictEqual([]);
    await r.approveNext();
    await signature;
    await vi.waitFor(async () => {
      await expect(r.requests.signLog()).resolves.toHaveLength(1);
    });
    const [entry] = await r.requests.signLog();
    expect(entry?.summary).toBe("sign-in app.example");
    await r.destroy();
  });

  it("a blind personal_sign waits as a request until the vault allows blind signing", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const blind = r.handler.handle(SITE, {
      method: "personal_sign",
      params: ["0xff", address],
    });
    await vi.waitFor(() => {
      expect(
        Object.values(r.requests.getState().requests).some((q) => q.stage === "awaiting-approval"),
      ).toBe(true);
    });
    const [pending] = Object.values(r.requests.getState().requests);
    expect(pending?.display).toMatchObject({ message: { kind: "bytes", hex: "0xff" } });
    expect(pending?.risk).toContainEqual({ code: "blind-signing", level: "danger" });
    // oxlint-disable-next-line vitest/no-conditional-in-test -- narrowing find
    const id = pending?.id ?? "";
    await expect(
      r.requests.approve(id, "evm-sign", approval(pending, VERIFY)),
    ).rejects.toBeInstanceOf(BlindSigningDisabledError);
    expect(r.requests.getState().requests[id]?.stage).toBe("awaiting-approval");
    await expect(r.requests.signLog()).resolves.toHaveLength(0);

    await r.wallet.vault.setBlindSigning(true, VERIFY);
    await r.requests.approve(id, "evm-sign", approval(pending, VERIFY));
    const signature = (await blind) as `0x${string}`;
    await expect(recoverMessageAddress({ message: { raw: "0xff" }, signature })).resolves.toBe(
      address,
    );
    await expect(r.requests.signLog()).resolves.toMatchObject([{ summary: "blind message" }]);

    const text = r.handler.handle(SITE, {
      method: "personal_sign",
      params: [`0x${Buffer.from("héllo ✓").toString("hex")}`, address],
    });
    await r.approveNext();
    const hex = (await text) as `0x${string}`;
    await expect(recoverMessageAddress({ message: "héllo ✓", signature: hex })).resolves.toBe(
      address,
    );
    await r.destroy();
  });

  it("a rejected blind request fails the dApp call with 4001", async () => {
    const r = await rig();
    await r.connect();
    const blind = r.handler.handle(SITE, {
      method: "personal_sign",
      params: ["0xff", await r.addressAt(0)],
    });
    await vi.waitFor(() => {
      expect(
        Object.values(r.requests.getState().requests).some((q) => q.stage === "awaiting-approval"),
      ).toBe(true);
    });
    const [pending] = Object.values(r.requests.getState().requests);
    // oxlint-disable-next-line vitest/no-conditional-in-test -- narrowing find
    r.requests.reject(pending?.id ?? "");
    await expect(codeOf(blind)).resolves.toBe(4001);
    await r.destroy();
  });

  it("eth_signTypedData_v4 recovers to the account on a fresh vault", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const signature = r.handler.handle(SITE, {
      method: "eth_signTypedData_v4",
      params: [address, TYPED],
    });
    await vi.waitFor(() => {
      expect(
        Object.values(r.requests.getState().requests).some((q) => q.stage === "awaiting-approval"),
      ).toBe(true);
    });
    const [pending] = Object.values(r.requests.getState().requests);
    expect(pending?.checks).toStrictEqual(["decode-partial"]);
    expect(pending?.risk).not.toContainEqual({ code: "blind-signing", level: "danger" });
    await r.approveNext();
    const parsed = JSON.parse(TYPED) as {
      domain: { name: string; chainId: number };
      types: Record<string, Array<{ name: string; type: string }>>;
      message: { contents: string };
    };
    const { EIP712Domain: _domain, ...types } = parsed.types;
    await expect(
      recoverTypedDataAddress({
        domain: parsed.domain,
        types,
        primaryType: "Mail",
        message: parsed.message,
        signature: (await signature) as `0x${string}`,
      }),
    ).resolves.toBe(address);
    await r.destroy();
  });

  it("a CoW GPv2 Order is described, signs on a fresh vault and recovers the account", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const doc = {
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        Order: [
          { name: "sellToken", type: "address" },
          { name: "buyToken", type: "address" },
          { name: "receiver", type: "address" },
          { name: "sellAmount", type: "uint256" },
          { name: "buyAmount", type: "uint256" },
          { name: "validTo", type: "uint32" },
          { name: "appData", type: "bytes32" },
          { name: "feeAmount", type: "uint256" },
          { name: "kind", type: "string" },
          { name: "partiallyFillable", type: "bool" },
          { name: "sellTokenBalance", type: "string" },
          { name: "buyTokenBalance", type: "string" },
        ],
      },
      primaryType: "Order",
      domain: {
        name: "Gnosis Protocol",
        version: "v2",
        chainId: 1,
        verifyingContract: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41" as `0x${string}`,
      },
      message: {
        sellToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        buyToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
        receiver: address,
        sellAmount: "1000000",
        buyAmount: "1",
        validTo: 2_000_000_000,
        appData: `0x${"00".repeat(32)}`,
        feeAmount: "0",
        kind: "sell",
        partiallyFillable: false,
        sellTokenBalance: "erc20",
        buyTokenBalance: "erc20",
      },
    };
    const signature = r.handler.handle(SITE, {
      method: "eth_signTypedData_v4",
      params: [address, JSON.stringify(doc)],
    });
    await vi.waitFor(() => {
      expect(
        Object.values(r.requests.getState().requests).some((q) => q.stage === "awaiting-approval"),
      ).toBe(true);
    });
    const [pending] = Object.values(r.requests.getState().requests);
    expect(pending?.checks).toStrictEqual(["decode-partial"]);
    expect(pending?.risk).not.toContainEqual({ code: "blind-signing", level: "danger" });
    const display = pending?.display as DisplayIntent;
    // oxlint-disable-next-line vitest/no-conditional-in-test -- narrowing display variant
    const order = display.message?.kind === "typed-data" ? display.message.order : undefined;
    expect(order?.protocol).toBe("cow");
    await r.approveNext();
    const { EIP712Domain: _domain, ...types } = doc.types;
    await expect(
      recoverTypedDataAddress({
        domain: doc.domain,
        types,
        primaryType: "Order",
        message: doc.message,
        signature: (await signature) as `0x${string}`,
      }),
    ).resolves.toBe(address);
    await r.destroy();
  });

  it("typed data addressed to the signer's own account is refused with -32602", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const doc = JSON.parse(TYPED) as {
      domain: Record<string, unknown>;
      types: { EIP712Domain: Array<{ name: string; type: string }> };
    };
    doc.domain["verifyingContract"] = address.toLowerCase();
    doc.types.EIP712Domain.push({ name: "verifyingContract", type: "address" });
    await expect(
      r.handler.handle(SITE, {
        method: "eth_signTypedData_v4",
        params: [address, JSON.stringify(doc)],
      }),
    ).rejects.toMatchObject({ code: -32_602 });
    expect(Object.values(r.requests.getState().requests)).toHaveLength(0);
    await r.destroy();
  });

  it("typed data on the DelegationManager domain is refused with -32602", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const doc = JSON.parse(TYPED) as {
      domain: Record<string, unknown>;
      types: { EIP712Domain: Array<{ name: string; type: string }> };
    };
    doc.domain["verifyingContract"] = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";
    doc.types.EIP712Domain.push({ name: "verifyingContract", type: "address" });
    await expect(
      r.handler.handle(SITE, {
        method: "eth_signTypedData_v4",
        params: [address, JSON.stringify(doc)],
      }),
    ).rejects.toMatchObject({ code: -32_602 });
    expect(Object.values(r.requests.getState().requests)).toHaveLength(0);
    await r.destroy();
  });

  it("refuses unsafe and deferred methods with 4200", async () => {
    const r = await rig();
    await r.connect();
    for (const method of [
      "eth_sign",
      "eth_signTypedData",
      "eth_signTypedData_v3",
      "eth_signTransaction",
      "eth_sendRawTransaction",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time keeps failures readable
      await expect(codeOf(r.handler.handle(SITE, { method, params: [] }))).resolves.toBe(4200);
    }
    await r.destroy();
  });

  it("gives the second concurrent request from one origin 4001", async () => {
    const r = await rig();
    await r.connect();
    const address = await r.addressAt(0);
    const params = ["0x68656c6c6f", address];
    const first = r.handler.handle(SITE, { method: "personal_sign", params });
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    await expect(codeOf(r.handler.handle(SITE, { method: "personal_sign", params }))).resolves.toBe(
      4001,
    );
    await r.approveNext();
    await first;
    await r.destroy();
  });

  it("rejects signing without a session or for an account that was not granted", async () => {
    const r = await rig();
    const address = await r.addressAt(0);
    await expect(
      codeOf(r.handler.handle(SITE, { method: "personal_sign", params: ["0x01", address] })),
    ).resolves.toBe(4100);
    await r.connect();
    await expect(
      codeOf(
        r.handler.handle(SITE, { method: "personal_sign", params: ["0x01", await r.addressAt(1)] }),
      ),
    ).resolves.toBe(4100);
    await r.destroy();
  });

  it("switching network voids the session's pending request and emits chainChanged", async () => {
    const r = await rig();
    await r.connect();
    const signing = codeOf(
      r.handler.handle(SITE, { method: "personal_sign", params: ["0x01", await r.addressAt(0)] }),
    );
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    const switching = r.handler.handle(SITE, {
      method: "wallet_switchEthereumChain",
      params: [{ chainId: "0xaa36a7" }],
    });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(pendingId(r.connections), {
      accounts: [await r.addressAt(0, SEPOLIA)],
      network: SEPOLIA,
    });
    await expect(switching).resolves.toBeNull();
    await expect(signing).resolves.toBe(4001);
    await expect(r.handler.handle(SITE, { method: "eth_chainId" })).resolves.toBe("0xaa36a7");
    expect(r.events.filter((e) => e.name === "chainChanged")).toStrictEqual([
      { name: "chainChanged", origin: SITE, chainId: "0xaa36a7" },
    ]);
    await expect(
      codeOf(
        r.handler.handle(SITE, {
          method: "wallet_switchEthereumChain",
          params: [{ chainId: "0x539" }],
        }),
      ),
    ).resolves.toBe(4902);
    await r.destroy();
  });

  it("forwards read-only RPC and never eth_sendRawTransaction", async () => {
    const r = await rig();
    await expect(r.handler.handle(SITE, { method: "eth_blockNumber" })).resolves.toBe("0x10");
    expect(r.rpcCalls).toContain("eth_blockNumber");
    await expect(codeOf(r.handler.handle(SITE, { method: "eth_nope" }))).resolves.toBe(-32601);
    await r.destroy();
  });

  it("wallet_revokePermissions ends the session", async () => {
    const r = await rig();
    await r.connect();
    await r.handler.handle(SITE, {
      method: "wallet_revokePermissions",
      params: [{ eth_accounts: {} }],
    });
    await expect(r.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([]);
    await r.destroy();
  });
});

describe("lightning connections", () => {
  const pendingLightningId = (r: Awaited<ReturnType<typeof rig>>, origin = SITE): string =>
    r.connections.pending().find((p) => p.origin.origin === origin)?.id ?? "";

  const lightningConnect = async (
    r: Awaited<ReturnType<typeof rig>>,
    policy: LightningPolicy,
    origin = SITE,
  ): Promise<void> => {
    const pending = r.connections.request(
      { kind: "browser", origin },
      { kind: "connect", namespace: "lightning" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending().some((p) => p.origin.origin === origin)).toBe(true);
    });
    const id = pendingLightningId(r, origin);
    await r.connections.approveConnection(id, {
      accounts: [],
      network: "",
      lightning: { policy },
    });
    await pending;
  };

  it("a lightning approval creates the lightning scope and persists the policy", async () => {
    const r = await rig();
    const policy: LightningPolicy = { balance: true };
    await lightningConnect(r, policy);
    const session = r.connections.session(SITE);
    expect(session?.scopes["lightning"]?.accounts).toHaveLength(1);
    expect(session?.scopes["lightning"]?.methods).toContain("sendPayment");
    expect(r.connections.lightningPolicy(SITE)).toStrictEqual(policy);
    expect(r.connections.authorize(SITE, "lightning", "sendPayment")).toBe(session);
    await r.destroy();
  });
});

describe("Fiat24 session grant text", () => {
  const GRANT =
    "I agree to access my profile. " +
    "0xfa48d2c6c46ff6b326dbd0a56c06b06795d7b2e3e58fed6b9d367e2917065f82";

  /* Every variant stays blind; only a hidden character inside the claimed prefix or a leading
     BOM keeps the text rule from recognising the grant — those are blind as message-bytes. */
  const GRANT_VARIANTS: ReadonlyArray<
    readonly [name: string, text: string, blind: "fiat24-session-grant" | "message-bytes"]
  > = [
    ["unchanged", GRANT, "fiat24-session-grant"],
    ["a trailing space", `${GRANT} `, "fiat24-session-grant"],
    ["a trailing newline", `${GRANT}\n`, "fiat24-session-grant"],
    ["a trailing CRLF", `${GRANT}\r\n`, "fiat24-session-grant"],
    ["a trailing tab", `${GRANT}\t`, "fiat24-session-grant"],
    ["a trailing NBSP", `${GRANT}\u00A0`, "fiat24-session-grant"],
    ["a trailing zero-width space", `${GRANT}\u200B`, "fiat24-session-grant"],
    ["a trailing bidi override", `${GRANT}\u202E`, "fiat24-session-grant"],
    ["a trailing tag character", `${GRANT}\u{E0041}`, "fiat24-session-grant"],
    [
      "a hidden character inside the prefix",
      GRANT.replace("agree", "agr\u200Bee"),
      "message-bytes",
    ],
    ["a leading BOM", `\uFEFF${GRANT}`, "message-bytes"],
  ];

  const hex = (text: string) => `0x${Buffer.from(text).toString("hex")}` as const;

  const account = (r: Awaited<ReturnType<typeof rig>>) => ({
    kind: "hd" as const,
    walletId: r.walletId,
    groupIndex: 0,
    template: "evm.bip44" as const,
  });

  const grantRequest = (r: Awaited<ReturnType<typeof rig>>, text: string) => ({
    method: "evm-sign" as const,
    account: account(r),
    network: MAINNET,
    request: {
      kind: "evm.personal-message" as const,
      network: MAINNET,
      account: account(r),
      message: new TextEncoder().encode(text),
    },
  });

  const WC_ORIGIN = {
    kind: "walletconnect" as const,
    origin: walletConnectKey("fiat24-topic"),
    topic: "fiat24-topic",
    url: "https://fiat24.example",
    name: "Fiat24",
    verify: { validation: "VALID" as const, isScam: false },
  };

  const pendingFor = async (
    r: Awaited<ReturnType<typeof rig>>,
    input: Parameters<RequestController["prepare"]>[0],
    app?: Parameters<RequestController["prepare"]>[1],
  ) => {
    const pending = await r.requests.prepare(input, app);
    const request = r.requests.getState().requests[pending.id];
    expect(request?.risk).toContainEqual({ code: "blind-signing", level: "danger" });
    await expect(
      r.requests.approve(pending.id, "evm-sign", approval(request, VERIFY)),
    ).rejects.toBeInstanceOf(BlindSigningDisabledError);
    return request;
  };

  it.each(GRANT_VARIANTS)(
    "a raw grant from a browser origin is blind and gated on the setting: %s",
    async (_name, text, blind) => {
      const r = await rig();
      await r.connect();
      const address = await r.addressAt(0);
      const signing = r.handler.handle(SITE, {
        method: "personal_sign",
        params: [hex(text), address],
      });
      await vi.waitFor(() => {
        expect(
          Object.values(r.requests.getState().requests).some(
            (q) => q.stage === "awaiting-approval",
          ),
        ).toBe(true);
      });
      const [pending] = Object.values(r.requests.getState().requests);
      expect(pending?.display).toMatchObject({ blind });
      expect(pending?.risk).toContainEqual({ code: "blind-signing", level: "danger" });
      // oxlint-disable-next-line vitest/no-conditional-in-test -- narrowing find
      const id = pending?.id ?? "";
      await expect(
        r.requests.approve(id, "evm-sign", approval(pending, VERIFY)),
      ).rejects.toBeInstanceOf(BlindSigningDisabledError);
      r.requests.reject(id);
      await expect(signing).rejects.toBeDefined();
      await r.destroy();
    },
  );

  it.each(GRANT_VARIANTS)(
    "a raw grant from a walletconnect origin carries the blind-signing risk: %s",
    async (_name, text) => {
      const r = await rig();
      const request = await pendingFor(r, { ...grantRequest(r, text), origin: WC_ORIGIN });
      expect(request?.origin).toMatchObject({ kind: "walletconnect" });
      await r.destroy();
    },
  );

  /* Apps may sign transactions, typed data and fiat24 sessions — a raw personal-message grant
     fits none of them and is refused before it can ride any rule to approval. */
  it.each(GRANT_VARIANTS)("a raw grant from an app origin is refused: %s", async (_name, text) => {
    const r = await rig();
    await expect(
      r.requests.prepare(grantRequest(r, text), { kind: "app", id: "fiat24-test" }),
    ).rejects.toThrow("an app request cannot sign that kind");
    await r.destroy();
  });

  it.each(GRANT_VARIANTS)(
    "the internal origin cannot submit a raw grant: %s",
    async (_name, text) => {
      const r = await rig();
      await expect(r.requests.prepare(grantRequest(r, text))).rejects.toThrow(
        "an internal request can only sign typed data",
      );
      await r.destroy();
    },
  );

  const sessionRequest = (r: Awaited<ReturnType<typeof rig>>) => ({
    ...grantRequest(r, GRANT),
    request: {
      kind: "evm.fiat24-session" as const,
      network: "eip155:42161",
      account: account(r),
      tokenId: "123456",
      deadline: 1795278000,
    },
  });

  it.each([
    ["browser", { kind: "browser" as const, origin: SITE }],
    ["walletconnect", WC_ORIGIN],
  ])(
    "a structured evm.fiat24-session request is refused on the dApp path: %s",
    async (_name, origin) => {
      const r = await rig();
      await expect(r.requests.prepare({ ...sessionRequest(r), origin })).rejects.toThrow(
        "a dApp cannot sign a fiat24 session",
      );
      await r.destroy();
    },
  );

  it("a structured evm.fiat24-session request prepares on the app path", async () => {
    const r = await rig();
    const request = await r.requests.prepare(sessionRequest(r), {
      kind: "app",
      id: "fiat24-test",
    });
    expect(request).toMatchObject({
      origin: { kind: "app", id: "fiat24-test" },
      stage: "awaiting-approval",
      display: { fiat24: { kind: "session-grant", account: "123456" } },
    });
    await r.destroy();
  });
});

const idOf = (entry: { readonly id: string } | undefined): string => entry?.id ?? "";

describe("phishing enforcement", () => {
  const personalSign = async (r: Awaited<ReturnType<typeof rig>>) =>
    r.handler.handle(SITE, {
      method: "personal_sign",
      params: [`0x${Buffer.from("hello").toString("hex")}`, await r.addressAt(0)],
    });

  const preparePersonalSign = async (r: Awaited<ReturnType<typeof rig>>) =>
    r.requests.prepare({
      method: "evm-sign",
      origin: { kind: "browser", origin: SITE },
      account: { kind: "hd", walletId: r.walletId, groupIndex: 0, template: "evm.bip44" },
      network: MAINNET,
      request: {
        kind: "evm.personal-message",
        network: MAINNET,
        account: { kind: "hd", walletId: r.walletId, groupIndex: 0, template: "evm.bip44" },
        message: new TextEncoder().encode("hello"),
      },
    });

  const awaiting = (r: Awaited<ReturnType<typeof rig>>) =>
    Object.values(r.requests.getState().requests).find((x) => x.stage === "awaiting-approval");

  it("checkOrigin rejects a blocked origin with 4100 and lets a trusted one through", async () => {
    const r = await rig();
    r.setPhishing("blocked");
    expect(() => r.connections.checkOrigin(SITE)).toThrow("origin is on the phishing list");
    await expect(codeOf(r.handler.handle(SITE, { method: "eth_accounts" }))).resolves.toBe(4100);
    r.setPhishing("trusted");
    expect(r.connections.checkOrigin(SITE).origin).toBe(SITE);
    r.setPhishing("unchecked");
    expect(r.connections.checkOrigin(SITE).origin).toBe(SITE);
    await r.destroy();
  });

  it("approving a connection fails with 4100 once the origin has been listed", async () => {
    const r = await rig();
    const accounts = r.handler.handle(SITE, { method: "eth_requestAccounts" });
    const settled = codeOf(accounts);
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const pending = r.connections.pending().find((p) => p.origin.origin === SITE);
    r.setPhishing("blocked");
    await expect(
      r.connections.approveConnection(idOf(pending), {
        accounts: [await r.addressAt(0)],
        network: MAINNET,
      }),
    ).rejects.toMatchObject({ code: 4100 });
    await expect(settled).resolves.toBe(4100);
    expect(r.connections.pending()).toHaveLength(0);
    expect(r.connections.session(SITE)).toBeUndefined();
    await r.destroy();
  });

  it("prepare refuses a blocked browser origin before claiming anything", async () => {
    const r = await rig();
    r.setPhishing("blocked");
    await expect(preparePersonalSign(r)).rejects.toThrow("origin is on the phishing list");
    r.setPhishing("clear");
    const pending = await preparePersonalSign(r);
    expect(pending.risk).toStrictEqual([]);
    await r.destroy();
  });

  it("marks a trusted origin as a danger and an unchecked one as a warning", async () => {
    const r = await rig();
    r.setPhishing("trusted");
    const trusted = await preparePersonalSign(r);
    expect(trusted.risk).toStrictEqual([{ code: "phishing-origin", level: "danger" }]);
    r.requests.invalidateOrigin(SITE);

    r.setPhishing("unchecked");
    const unchecked = await preparePersonalSign(r);
    expect(unchecked.risk).toStrictEqual([{ code: "phishing-unchecked", level: "warning" }]);
    await r.destroy();
  });

  it("approve fails without signing when the origin was listed after prepare", async () => {
    const r = await rig();
    await r.connect();
    const signature = codeOf(personalSign(r));
    await vi.waitFor(() => {
      expect(awaiting(r)).toBeDefined();
    });
    const request = awaiting(r);
    r.setPhishing("blocked");
    await expect(r.requests.approve(idOf(request), "evm-sign", { verify: VERIFY })).rejects.toThrow(
      "origin is on the phishing list",
    );
    expect(r.requests.getState().requests[idOf(request)]?.stage).toBe("failed");
    await expect(signature).resolves.toBe(-32_603);
    await r.destroy();
  });
});

const DAPP_RPC = "https://dapp-rpc.example/evil";
const chain = (overrides: Record<string, unknown> = {}) => ({
  chainId: "0xaa36a7",
  chainName: "Sepolia",
  nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: [DAPP_RPC],
  blockExplorerUrls: ["https://explorer.example"],
  ...overrides,
});
const addChain = async (r: Awaited<ReturnType<typeof rig>>, param: unknown) =>
  r.handler.handle(SITE, { method: "wallet_addEthereumChain", params: [param] });
const USDC_ADDRESS = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const TOKEN_ADDRESS = "0x1111111111111111111111111111111111111111";
const watch = async (r: Awaited<ReturnType<typeof rig>>, params: unknown, origin = SITE) =>
  r.handler.handle(origin, { method: "wallet_watchAsset", params });
const erc20 = (options: Record<string, unknown>) => ({ type: "ERC20", options });

describe("wallet_addEthereumChain", () => {
  it.each([
    ["not an object", "x"],
    ["no chainId", chain({ chainId: undefined })],
    ["leading zero", chain({ chainId: "0x01" })],
    ["zero", chain({ chainId: "0x0" })],
    ["decimal chainId", chain({ chainId: "11155111" })],
    ["empty chainName", chain({ chainName: "" })],
    ["chainName not a string", chain({ chainName: 5 })],
    ["no nativeCurrency", chain({ nativeCurrency: undefined })],
    ["empty currency name", chain({ nativeCurrency: { name: "", symbol: "ETH", decimals: 18 } })],
    ["short symbol", chain({ nativeCurrency: { name: "E", symbol: "E", decimals: 18 } })],
    ["long symbol", chain({ nativeCurrency: { name: "E", symbol: "ETHERUM", decimals: 18 } })],
    ["decimals not 18", chain({ nativeCurrency: { name: "E", symbol: "ETH", decimals: 6 } })],
    ["no rpcUrls", chain({ rpcUrls: undefined })],
    ["empty rpcUrls", chain({ rpcUrls: [] })],
    ["rpcUrls not strings", chain({ rpcUrls: [1] })],
  ])("rejects %s with -32602", async (_name, param) => {
    const r = await rig();
    await expect(codeOf(addChain(r, param))).resolves.toBe(-32_602);
    await r.destroy();
  });

  it("accepts an upper-case chainId and ignores other keys", async () => {
    const r = await rig();
    await expect(addChain(r, chain({ chainId: "0xAA36A7", iconUrls: [1] }))).resolves.toBeNull();
    await r.destroy();
  });

  it("answers 4902 for a chain the wallet does not enable", async () => {
    const r = await rig();
    await expect(codeOf(addChain(r, chain({ chainId: "0x539" })))).resolves.toBe(4902);
    await r.destroy();
  });

  it("answers null without a session", async () => {
    const r = await rig();
    await expect(addChain(r, chain())).resolves.toBeNull();
    expect(r.connections.pending()).toHaveLength(0);
    await r.destroy();
  });

  it("answers null for a chain already in the session without asking", async () => {
    const r = await rig();
    await r.connect();
    await expect(addChain(r, chain({ chainId: "0x1" }))).resolves.toBeNull();
    expect(r.connections.pending()).toHaveLength(0);
    await r.destroy();
  });

  it("asks for approval for an enabled chain outside the session, then answers null", async () => {
    const r = await rig();
    await r.connect();
    const adding = addChain(r, chain());
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const [pending] = r.connections.pending();
    expect(pending).toMatchObject({ kind: "network", network: SEPOLIA });
    await r.connections.approveConnection(idOf(pending), {
      accounts: [await r.addressAt(0, SEPOLIA)],
      network: SEPOLIA,
    });
    await expect(adding).resolves.toBeNull();
    expect(r.connections.session(SITE)?.currentNetwork).toBe(MAINNET);
    await r.destroy();
  });

  it("never fetches or stores the dApp's rpcUrls", async () => {
    const r = await rig();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await r.connect();
    const adding = addChain(r, chain());
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    r.connections.rejectConnection(idOf(r.connections.pending()[0]));
    await adding.catch(() => undefined);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.fetchedUrls.some((url) => url.includes("dapp-rpc.example"))).toBe(false);
    expect(r.networks.endpoints(SEPOLIA)).not.toContain(DAPP_RPC);
    expect(r.networks.getState().customRpc).toStrictEqual({});
    fetchSpy.mockRestore();
    await r.destroy();
  });
});

describe("wallet_watchAsset", () => {
  const awaitingWatch = (r: Awaited<ReturnType<typeof rig>>) =>
    Object.values(r.requests.getState().requests).find(
      (x) => x.method === "watch-asset" && x.stage === "awaiting-approval",
    );

  it("rejects an unauthorized origin with 4100", async () => {
    const r = await rig();
    await expect(codeOf(watch(r, erc20({ address: TOKEN_ADDRESS })))).resolves.toBe(4100);
    await r.destroy();
  });

  it.each([
    ["array params", [erc20({ address: TOKEN_ADDRESS })]],
    ["no type", { options: { address: TOKEN_ADDRESS } }],
    ["ERC721", { type: "ERC721", options: { address: TOKEN_ADDRESS } }],
    ["no options", { type: "ERC20" }],
    ["no address", erc20({})],
    ["short address", erc20({ address: "0x1234" })],
    ["address not hex", erc20({ address: `0x${"zz".repeat(20)}` })],
    ["chainId of another network", erc20({ address: TOKEN_ADDRESS, chainId: 11_155_111 })],
  ])("rejects %s with -32602", async (_name, params) => {
    const r = await rig();
    await r.connect();
    await expect(codeOf(watch(r, params))).resolves.toBe(-32_602);
    await r.destroy();
  });

  it("answers true without asking for a token that is already tracked", async () => {
    const r = await rig();
    await r.connect();
    r.tokenState.tracked.add(USDC_ADDRESS.toLowerCase());
    await expect(watch(r, erc20({ address: USDC_ADDRESS.toLowerCase() }))).resolves.toBe(true);
    expect(awaitingWatch(r)).toBeUndefined();
    expect(r.tokenState.added).toStrictEqual([]);
    await r.destroy();
  });

  it("shows the on-chain token, adds it on approval and answers true", async () => {
    const r = await rig();
    await r.connect();
    const watching = watch(
      r,
      erc20({
        address: TOKEN_ADDRESS,
        symbol: "LIE",
        decimals: 2,
        image: "https://img.example/x.png",
        chainId: "0x1",
      }),
    );
    await vi.waitFor(() => {
      expect(awaitingWatch(r)).toBeDefined();
    });
    const request = awaitingWatch(r);
    expect(request?.display).toStrictEqual({
      kind: "token.watch",
      network: MAINNET,
      address: TOKEN_ADDRESS,
      symbol: "TKN",
      decimals: 18,
      verified: false,
    });
    expect(request?.risk).toStrictEqual([]);
    await r.requests.approve(idOf(request), "watch-asset");
    await expect(watching).resolves.toBe(true);
    expect(r.tokenState.added).toStrictEqual([TOKEN_ADDRESS]);
    const log = await r.requests.signLog();
    expect(log[0]).toMatchObject({
      method: "watch-asset",
      outcome: "submitted",
      summary: "watch token TKN",
    });
    await r.destroy();
  });

  it("answers 4001 when the user rejects", async () => {
    const r = await rig();
    await r.connect();
    const watching = codeOf(watch(r, erc20({ address: TOKEN_ADDRESS })));
    await vi.waitFor(() => {
      expect(awaitingWatch(r)).toBeDefined();
    });
    r.requests.reject(idOf(awaitingWatch(r)));
    await expect(watching).resolves.toBe(4001);
    expect(r.tokenState.added).toStrictEqual([]);
    await r.destroy();
  });

  it("marks a lookalike of a built-in symbol as a danger", async () => {
    const r = await rig();
    await r.connect();
    r.tokenState.metadata = { symbol: "usdc", decimals: 6 };
    const watching = codeOf(watch(r, erc20({ address: TOKEN_ADDRESS })));
    await vi.waitFor(() => {
      expect(awaitingWatch(r)).toBeDefined();
    });
    const request = awaitingWatch(r);
    expect(request?.risk).toContainEqual({ code: "token-impersonation", level: "danger" });
    r.requests.reject(idOf(request));
    await watching;
    await r.destroy();
  });

  it.each([
    ["a control character", "T\u0007K"],
    ["a bidi override", "T\u202EK"],
    ["a zero-width space", "T\u200BK"],
    ["too long a symbol", "S".repeat(33)],
    ["an empty symbol", " "],
  ])("rejects %s in the on-chain symbol with -32602 before any approval", async (_name, symbol) => {
    const r = await rig();
    await r.connect();
    r.tokenState.metadata = { symbol, decimals: 18 };
    await expect(codeOf(watch(r, erc20({ address: TOKEN_ADDRESS })))).resolves.toBe(-32_602);
    expect(awaitingWatch(r)).toBeUndefined();
    await r.destroy();
  });

  it.each([-1, 37, 1.5])("rejects decimals %s with -32602", async (decimals) => {
    const r = await rig();
    await r.connect();
    r.tokenState.metadata = { symbol: "TKN", decimals };
    await expect(codeOf(watch(r, erc20({ address: TOKEN_ADDRESS })))).resolves.toBe(-32_602);
    await r.destroy();
  });

  it("warns about a non-ASCII symbol such as a Cyrillic lookalike", async () => {
    const r = await rig();
    await r.connect();
    r.tokenState.metadata = { symbol: "USDС", decimals: 6 };
    const watching = codeOf(watch(r, erc20({ address: TOKEN_ADDRESS })));
    await vi.waitFor(() => {
      expect(awaitingWatch(r)).toBeDefined();
    });
    const request = awaitingWatch(r);
    expect(request?.risk).toContainEqual({ code: "token-symbol-unicode", level: "warning" });
    r.requests.reject(idOf(request));
    await watching;
    await r.destroy();
  });

  it("refuses a blocked origin before anything", async () => {
    const r = await rig();
    await r.connect();
    r.setPhishing("blocked");
    await expect(codeOf(watch(r, erc20({ address: TOKEN_ADDRESS })))).resolves.toBe(4100);
    await r.destroy();
  });
});

describe("pending connection limits", () => {
  const origin = (n: number): string => `https://site${String(n)}.example`;
  const settle = async (run: Promise<unknown>): Promise<number | string> => codeOf(run);

  it("caps pending requests at 64 across distinct origins", async () => {
    const r = await rig();
    const requests = Array.from({ length: MAX_PENDING_CONNECTIONS }, async (_, n) =>
      settle(r.connections.request({ kind: "browser", origin: origin(n) }, { kind: "connect" })),
    );
    expect(r.connections.pending()).toHaveLength(MAX_PENDING_CONNECTIONS);
    await expect(
      settle(
        r.connections.request(
          { kind: "browser", origin: origin(MAX_PENDING_CONNECTIONS) },
          { kind: "connect" },
        ),
      ),
    ).resolves.toBe(-32_002);
    expect(r.connections.pending()).toHaveLength(MAX_PENDING_CONNECTIONS);
    r.connections.lock();
    await expect(Promise.all(requests)).resolves.toStrictEqual(
      Array.from({ length: MAX_PENDING_CONNECTIONS }, () => 4001),
    );
    await r.destroy();
  });

  it("still dedupes by origin", async () => {
    const r = await rig();
    const first = settle(
      r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" }),
    );
    await expect(
      settle(r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" })),
    ).resolves.toBe(-32_002);
    expect(r.connections.pending()).toHaveLength(1);
    r.connections.lock();
    await first;
    await r.destroy();
  });

  it("expires an unanswered request: rejects with 4001 and clears the entry", async () => {
    const r = await rig();
    const pending = settle(
      r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" }),
    );
    const timer = r.connectionTimers.find((t) => t.ms === CONNECTION_REQUEST_TTL_MS);
    expect(timer).toBeDefined();
    timer?.fn();
    await expect(pending).resolves.toBe(4001);
    expect(r.connections.pending()).toHaveLength(0);
    await r.destroy();
  });

  it("cancels the timer on approve, reject, navigation and lock", async () => {
    const r = await rig();
    const cancelled = (): number =>
      r.connectionTimers
        .filter((t) => t.ms === CONNECTION_REQUEST_TTL_MS)
        .filter((t) => t.cancelled).length;
    const rejected = settle(
      r.connections.request({ kind: "browser", origin: origin(1) }, { kind: "connect" }),
    );
    r.connections.rejectConnection(idOf(r.connections.pending()[0]));
    await rejected;
    expect(cancelled()).toBe(1);

    const navigated = settle(
      r.connections.request({ kind: "browser", origin: origin(2) }, { kind: "connect" }),
    );
    r.connections.invalidateOrigin(origin(2));
    await navigated;
    expect(cancelled()).toBe(2);

    const approving = settle(
      r.connections.request({ kind: "browser", origin: origin(3) }, { kind: "connect" }),
    );
    await r.connections.approveConnection(idOf(r.connections.pending()[0]), {
      accounts: [await r.addressAt(0)],
      network: MAINNET,
    });
    await approving;
    expect(cancelled()).toBe(3);

    const locked = settle(
      r.connections.request({ kind: "browser", origin: origin(4) }, { kind: "connect" }),
    );
    r.connections.lock();
    await locked;
    expect(cancelled()).toBe(4);
    expect(r.connectionTimers.every((timer) => timer.cancelled)).toBe(true);
    expect(r.connections.pending()).toHaveLength(0);
    await r.destroy();
  });
});

describe("mini-app origins", () => {
  const HELLO = `0x${Buffer.from("hello dapp", "utf8").toString("hex")}`;
  const firstPendingId = (r: Awaited<ReturnType<typeof rig>>): string =>
    r.connections.pending()[0]?.id ?? "";
  const firstRequest = (r: Awaited<ReturnType<typeof rig>>) =>
    Object.values(r.requests.getState().requests)[0];
  const firstRequestId = (r: Awaited<ReturnType<typeof rig>>): string => firstRequest(r)?.id ?? "";
  const riskCodes = (risk: ReadonlyArray<{ readonly code: string }> | undefined): string[] =>
    risk?.map((x) => x.code) ?? [];
  const firstStoredRow = (
    r: Awaited<ReturnType<typeof rig>>,
  ): { id: string; origin: Record<string, unknown> } => {
    const [row] = [...(r.backing.collections.get("connections")?.values() ?? [])];
    return JSON.parse(new TextDecoder().decode(row ?? new Uint8Array())) as {
      id: string;
      origin: Record<string, unknown>;
    };
  };
  const miniapp = (url: string, listed = true, developer?: string): MiniAppOrigin => ({
    kind: "miniapp",
    origin: miniAppKey(url),
    url,
    ...(developer === undefined ? {} : { developer }),
    listed,
  });

  const connectMiniapp = async (
    r: Awaited<ReturnType<typeof rig>>,
    app: MiniAppOrigin,
    network = MAINNET,
  ): Promise<ReadonlyArray<string>> => {
    const accounts = r.handler.handle(app, { method: "eth_requestAccounts" });
    await vi.waitFor(() => {
      expect(r.connections.pending().some((p) => p.origin.origin === app.origin)).toBe(true);
    });
    const pending = r.connections.pending().find((p) => p.origin.origin === app.origin);
    await r.connections.approveConnection(pending?.id ?? "", {
      accounts: [await r.addressAt(0, network)],
      network,
    });
    return (await accounts) as ReadonlyArray<string>;
  };

  it("checkOrigin accepts a well-formed mini-app object and rejects a miniapp: string", async () => {
    const r = await rig();
    const app = miniapp(SITE);
    expect(r.connections.checkOrigin(app)).toBe(app);
    expect(() => r.connections.checkOrigin(miniAppKey(SITE))).toThrow(ProviderError);
    expect(() => r.connections.checkOrigin({ ...app, url: "http://insecure.example" })).toThrow(
      ProviderError,
    );
    expect(() => r.connections.checkOrigin({ ...app, origin: SITE })).toThrow(ProviderError);
    await r.destroy();
  });

  it("grants are isolated per embedding context: browser and mini-app keys are independent", async () => {
    const r = await rig();
    await r.connect();
    const app = miniapp(SITE);
    /* The browser grant does not extend to the same site as a mini-app. */
    await expect(r.handler.handle(app, { method: "eth_accounts" })).resolves.toStrictEqual([]);
    const accounts = await connectMiniapp(r, app);
    expect(accounts).toHaveLength(1);
    expect(r.connections.session(SITE)).toBeDefined();
    expect(r.connections.session(miniAppKey(SITE))).toBeDefined();
    /* And the mini-app grant does not extend back to the browser… but both share the URL key
       space of their own kind only. */
    const other = await rig();
    await connectMiniapp(other, app);
    await expect(other.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([]);
    /* Revoking the browser grant leaves the mini-app session untouched. */
    await r.connections.revoke(SITE);
    expect(r.connections.session(SITE)).toBeUndefined();
    expect(r.connections.session(miniAppKey(SITE))).toBeDefined();
    await expect(r.handler.handle(app, { method: "eth_accounts" })).resolves.toStrictEqual(
      accounts,
    );
    await r.destroy();
    await other.destroy();
  });

  it("PendingConnection.origin is the live MiniAppOrigin and risk carries miniapp-unlisted iff unlisted", async () => {
    const r = await rig();
    const unlisted = miniapp(SITE, false, "Example Inc");
    void r.handler.handle(unlisted, { method: "eth_requestAccounts" }).catch(() => undefined);
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const [entry] = r.connections.pending();
    expect(entry?.origin).toStrictEqual(unlisted);
    expect(entry?.risk).toStrictEqual([{ code: "miniapp-unlisted", level: "warning" }]);
    r.connections.rejectConnection(firstPendingId(r));
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(0);
    });

    const listed = miniapp(SITE, true);
    void r.handler.handle(listed, { method: "eth_requestAccounts" }).catch(() => undefined);
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    expect(r.connections.pending()[0]?.risk).toStrictEqual([]);
    r.connections.rejectConnection(firstPendingId(r));
    await r.destroy();
  });

  it("a trusted phishing status adds phishing-origin next to the unlisted warning", async () => {
    const r = await rig();
    r.setPhishing("trusted");
    const unlisted = miniapp(SITE, false);
    void r.handler.handle(unlisted, { method: "eth_requestAccounts" }).catch(() => undefined);
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    expect(r.connections.pending()[0]?.risk).toStrictEqual([
      { code: "phishing-origin", level: "danger" },
      { code: "miniapp-unlisted", level: "warning" },
    ]);
    await r.destroy();
  });

  it("a sign request of an unlisted mini-app carries the finding, a listed one does not", async () => {
    const r = await rig();
    const unlisted = miniapp(SITE, false);
    await connectMiniapp(r, unlisted);
    const address = await r.addressAt(0);
    void r.handler
      .handle(unlisted, { method: "personal_sign", params: [HELLO, address] })
      .catch(() => undefined);
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    const [pending] = Object.values(r.requests.getState().requests);
    expect(pending?.origin).toStrictEqual(unlisted);
    expect(riskCodes(pending?.risk)).toContain("miniapp-unlisted");
    expect(pending?.risk.some((x) => x.code.includes("verified"))).toBe(false);
    r.requests.reject(firstRequestId(r));

    const listed = miniapp("https://listed.example", true);
    await connectMiniapp(r, listed);
    void r.handler
      .handle(listed, { method: "personal_sign", params: [HELLO, address] })
      .catch(() => undefined);
    const awaiting = () =>
      Object.values(r.requests.getState().requests).filter((x) => x.stage === "awaiting-approval");
    await vi.waitFor(() => {
      expect(awaiting()).toHaveLength(1);
    });
    const [listedPending] = awaiting();
    expect(riskCodes(listedPending?.risk)).not.toContain("miniapp-unlisted");
    await r.destroy();
  });

  it("the busy-origin slot is per key: browser and mini-app requests pend together", async () => {
    const r = await rig();
    await r.connect();
    const app = miniapp(SITE);
    await connectMiniapp(r, app);
    const address = await r.addressAt(0);
    void r.handler
      .handle(SITE, { method: "personal_sign", params: [HELLO, address] })
      .catch(() => undefined);
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    /* The same URL as a mini-app has its own slot. */
    void r.handler
      .handle(app, { method: "personal_sign", params: [HELLO, address] })
      .catch(() => undefined);
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(2);
    });
    /* But a second mini-app request meets the busy slot, as a browser one would. */
    await expect(
      codeOf(r.handler.handle(app, { method: "personal_sign", params: [HELLO, address] })),
    ).resolves.toBe(4001);
    await r.destroy();
  });

  it("a phishing-blocked mini-app is refused at checkOrigin and at approveConnection", async () => {
    const r = await rig();
    r.setPhishing("blocked");
    const app = miniapp(SITE);
    await expect(codeOf(r.handler.handle(app, { method: "eth_requestAccounts" }))).resolves.toBe(
      4100,
    );
    /* Approved while clear, blocked before the grant: the approval itself refuses. */
    r.setPhishing("clear");
    void r.handler.handle(app, { method: "eth_requestAccounts" }).catch(() => undefined);
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    r.setPhishing("blocked");
    await expect(
      r.connections.approveConnection(firstPendingId(r), {
        accounts: [await r.addressAt(0)],
        network: MAINNET,
      }),
    ).rejects.toBeInstanceOf(ProviderError);
    await r.destroy();
  });

  it("nip07 signEvent carries the mini-app origin into the pipeline", async () => {
    const r = await rig();
    await r.connections.setActiveIdentity({ kind: "derived", walletId: r.walletId, index: 0 });
    const app = miniapp(SITE);
    const pending = r.connections.request(app, { kind: "connect", namespace: "nostr" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(firstPendingId(r), {
      accounts: [await r.addressAt(0)],
      network: MAINNET,
      nostr: { pubkey: NOSTR_PUBKEYS[0], policy: { signing: "ask", decrypt: false } },
    });
    await pending;
    const nip07 = new Nip07Handler({
      connections: r.connections,
      requests: r.requests,
      signerFor: (ref) => nostr(r.wallet).signer(ref),
    });
    void nip07
      .handle(app, {
        method: "signEvent",
        params: { kind: 1, content: "hi", created_at: 1, tags: [] },
      })
      .catch(() => undefined);
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    const [signRequest] = Object.values(r.requests.getState().requests);
    expect(signRequest?.origin).toStrictEqual(app);
    await r.destroy();
  });

  it("webln makeInvoice carries the mini-app origin and the unlisted finding into the pipeline", async () => {
    const r = await rig();
    const app = miniapp(SITE, false);
    const pending = r.connections.request(app, { kind: "connect", namespace: "lightning" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(firstPendingId(r), {
      accounts: [],
      network: "",
      lightning: { policy: { balance: false } },
    });
    await pending;
    const webln = new WeblnHandler({
      connections: r.connections,
      requests: r.requests,
      now: () => 1000,
      lightning: {
        spark: {
          accountBalance: () => 42000,
          paymentStatus: async () => Promise.reject(new Error("no payment in this test")),
        },
        network: "mainnet",
        alias: "qntx-test",
        maxFee: () => 10,
      },
      sleep: async () => {
        await Promise.resolve();
      },
    });
    void webln
      .handle(app, { method: "makeInvoice", params: { amount: 1000 } })
      .catch(() => undefined);
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    const [invoice] = Object.values(r.requests.getState().requests);
    expect(invoice?.origin).toStrictEqual(app);
    expect(riskCodes(invoice?.risk)).toContain("miniapp-unlisted");
    await r.destroy();
  });

  it("a sign log entry round-trips a mini-app origin", async () => {
    const r = await rig();
    const app = miniapp(SITE, false, "Example Inc");
    await connectMiniapp(r, app);
    const address = await r.addressAt(0);
    const signature = r.handler.handle(app, {
      method: "personal_sign",
      params: [`0x${Buffer.from("hello miniapp").toString("hex")}`, address],
    });
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    const [pending] = Object.values(r.requests.getState().requests);
    await r.requests.approve(firstRequestId(r), "evm-sign", approval(pending, VERIFY));
    await signature;
    await vi.waitFor(async () => {
      await expect(r.requests.signLog()).resolves.toHaveLength(1);
    });
    const [entry] = await r.requests.signLog();
    expect(entry?.origin).toStrictEqual(app);
    await r.destroy();
  });

  it("a persisted session whose mini-app origin is malformed is skipped at init", async () => {
    const r = await rig();
    const app = miniapp(SITE);
    await connectMiniapp(r, app);
    expect(r.connections.session(miniAppKey(SITE))).toBeDefined();
    const collection = r.backing.collections.get("connections");
    expect(collection?.size).toBe(1);
    const stored = firstStoredRow(r);

    const rewrite = async (origin: Record<string, unknown>): Promise<ConnectionController> => {
      collection?.clear();
      collection?.set(stored.id, new TextEncoder().encode(JSON.stringify({ ...stored, origin })));
      const reopened = new ConnectionController(r.connectionOptions);
      await reopened.init();
      return reopened;
    };

    /* A session key that is not miniAppKey(url) is skipped. */
    const wrongKey = await rewrite({ ...app, origin: "miniapp:https://evil.example" });
    expect(wrongKey.session(miniAppKey(SITE))).toBeUndefined();
    /* An extra key on the origin object is skipped. */
    const extraKey = await rewrite({ ...app, network: MAINNET });
    expect(extraKey.session(miniAppKey(SITE))).toBeUndefined();
    /* An unsafe developer string is skipped. */
    const unsafe = await rewrite({ ...app, developer: "evil\u200Ename" });
    expect(unsafe.session(miniAppKey(SITE))).toBeUndefined();
    /* The well-formed origin survives. */
    const good = await rewrite({ ...app });
    expect(good.session(miniAppKey(SITE))).toBeDefined();
    await r.destroy();
  });
});

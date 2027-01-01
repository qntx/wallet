import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";
import { nostr } from "@qntx/wallet/nostr";

import { BitcoinWalletHandler } from "../src/connect/bitcoin.ts";
import type { BitcoinEvent } from "../src/connect/bitcoin.ts";
import { createBrowserBridge } from "../src/connect/bridge.ts";
import {
  ConnectionAdmission,
  ConnectionController,
  SESSION_TTL_MS,
} from "../src/connect/controller.ts";
import type { AccountGroup, ConnectionControllerOptions } from "../src/connect/controller.ts";
import { Eip1193Handler } from "../src/connect/eip1193.ts";
import type { Eip1193Event } from "../src/connect/eip1193.ts";
import { ProviderError } from "../src/connect/errors.ts";
import { Nip07Handler } from "../src/connect/nip07.ts";
import { SOLANA_CHAIN_IDS, SolanaWalletHandler } from "../src/connect/solana.ts";
import type { SolanaEvent } from "../src/connect/solana.ts";
import { TronWalletHandler } from "../src/connect/tron.ts";
import type { TronEvent } from "../src/connect/tron.ts";
import { WeblnHandler } from "../src/connect/webln.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub } from "./send-helpers.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "correct horse battery staple";
const SITE = "https://app.example";
const OTHER_SITE = "https://other.example";
const MAINNET = "eip155:1";
const SEPOLIA = "eip155:11155111";
const SOL_NET = SOLANA_CHAIN_IDS["solana:mainnet"] ?? "solana:missing";
const BTC_NET = "bip122:000000000019d6689c085ae165831e93";
const TRON_NET = "tron:728126428";
const TRON_ADDR = "TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL";
const NOSTR_PUBKEYS = ["a".repeat(64), "b".repeat(64)] as const;
const FENCE_COLLECTION = "connections-fence";
const FENCE_KEY = "fence";
const logger = { warn: () => undefined };

const codeOf = async (run: Promise<unknown>): Promise<number | string> =>
  run
    .then(() => "resolved")
    .catch((error: unknown) => (error instanceof ProviderError ? error.code : String(error)));

async function makeRig(options: { connectionAdmission?: ConnectionAdmission } = {}) {
  const wallet: Wallet = await createNodeWallet({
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
  const { walletId } = await wallet.wallets.importMnemonic({
    mnemonic: MNEMONIC,
    factor: { kind: "password", password: PASSWORD },
  });
  const apis = chains(wallet);
  const addressAt = async (groupIndex: number, network = MAINNET): Promise<string> => {
    const account = await apis.account({ walletId, groupIndex, template: "evm.bip44", network });
    return "address" in account ? account.address : "";
  };
  let counter = 0;
  const random = (n: number): Uint8Array => {
    counter += 1;
    return new Uint8Array(n).fill(counter % 251);
  };
  let clock = 1_800_000_000_000;
  const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  let selected: AccountGroup | undefined = { walletId, groupIndex: 0 };
  const selectionListeners = new Set<() => void>();
  const timers: Array<{ ms: number; fn: () => unknown; cancelled: boolean }> = [];
  const phishing = { check: () => "clear" as const };
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number };
      return Promise.resolve(Response.json({ jsonrpc: "2.0", id: body.id, result: "0x10" }));
    },
    rpc: { [MAINNET]: ["https://rpc.example"], [SEPOLIA]: ["https://sepolia.example"] },
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    logger,
  });
  const transactions = new TransactionController({
    wallet,
    chains: apis,
    networks,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random,
    setTimer: () => () => undefined,
    now: () => clock,
    logger,
  });
  await transactions.init();
  const ref: { connections?: ConnectionController } = {};
  const requests = new RequestController({
    phishing,
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: {
      metadata: async () => Promise.resolve({ symbol: "TKN", decimals: 18 }),
      add: async () => Promise.resolve(),
    },
    transactions,
    ...bookDeps(),
    spark: {} as SparkController,
    nostrSign: async () => Promise.reject(new Error("unused")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => Promise.reject(new Error("unused")),
    fetch: globalThis.fetch,
    random,
    now: () => clock,
    setTimer: () => () => undefined,
    logger,
    recheckConnection: (origin) => {
      ref.connections?.session(origin);
    },
  });
  await requests.init();
  const baseOptions: ConnectionControllerOptions = {
    ...(options.connectionAdmission === undefined
      ? {}
      : { connectionAdmission: options.connectionAdmission }),
    phishing,
    setTimer: (ms, fn) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
    random,
    now: () => clock,
    logger,
    allowLocalhost: false,
    selectedGroup: () => selected,
    onSelectedGroup: (listener) => {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
      };
    },
    invalidateAll: () => {
      requests.invalidateAll();
    },
    evmAddress: async (group, network) => addressAt(group.groupIndex, network),
    solanaAddress: async (group) => Promise.resolve(`SoLaNaAdd${String(group.groupIndex)}`),
    tronAddress: async () => Promise.resolve(TRON_ADDR),
    bitcoinAddress: async (group, _network, purpose) =>
      Promise.resolve(
        purpose === "payment"
          ? `bc1qpay${String(group.groupIndex)}`
          : `bc1pord${String(group.groupIndex)}`,
      ),
    enabledNetworks: () => [MAINNET, SEPOLIA, SOL_NET, BTC_NET, TRON_NET],
    nostrPubkey: async (ref) => Promise.resolve(NOSTR_PUBKEYS[ref.index] ?? NOSTR_PUBKEYS[0]),
    invalidate: (origin) => {
      requests.invalidateOrigin(origin);
    },
  };
  const makeController = (admission?: ConnectionAdmission) =>
    new ConnectionController({
      ...baseOptions,
      ...(admission === undefined ? {} : { connectionAdmission: admission }),
    });
  const makeHandler = (connections: ConnectionController) =>
    new Eip1193Handler({
      connections,
      requests,
      networks,
      defaultNetwork: () => MAINNET,
      isTracked: () => false,
      delegationState: async () => Promise.resolve({ supported: true, state: "none" }),
      batches: { record: async () => Promise.resolve(), get: () => undefined },
      txById: () => undefined,
      showCallsStatus: () => undefined,
      now: () => clock,
      random,
    });
  const fireTimers = (ms: number): void => {
    const due = timers.filter((t) => !t.cancelled && t.ms <= ms);
    for (const timer of due) {
      timer.cancelled = true;
      timer.fn();
    }
  };
  const connections = makeController();
  ref.connections = connections;
  await connections.init();
  const handler = makeHandler(connections);
  const readFence = (): number | undefined => {
    const raw = backing.collections.get(FENCE_COLLECTION)?.get(FENCE_KEY);
    if (raw === undefined) {
      return undefined;
    }
    return (JSON.parse(new TextDecoder().decode(raw)) as { generation: number }).generation;
  };
  return {
    wallet,
    walletId,
    addressAt,
    backing,
    connections,
    handler,
    requests,
    makeController,
    makeHandler,
    readFence,
    select: (group: AccountGroup | undefined, notify = true) => {
      selected = group;
      if (notify) {
        for (const listener of selectionListeners) {
          listener();
        }
      }
    },
    storedSession: (id: string): Record<string, unknown> | undefined => {
      const raw = backing.collections.get("connections")?.get(id);
      return raw === undefined
        ? undefined
        : (JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>);
    },
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    fireTimers,
    destroy: async () => {
      await connections.destroy();
      requests.lock();
      transactions.lock();
      await wallet.destroy();
    },
  };
}

const pendingId = (connections: ConnectionController): string => {
  const [entry] = connections.pending();
  if (entry === undefined) {
    throw new Error("missing pending connection");
  }
  return entry.id;
};

const lastUsedAtOf = (connections: ConnectionController, origin: string): number =>
  connections.session(origin)?.lastUsedAt ?? 0;

const bitcoinAccountStub = (group: AccountGroup, purpose: "payment" | "ordinals") => ({
  address:
    purpose === "payment"
      ? `bc1qpay${String(group.groupIndex)}`
      : `bc1pord${String(group.groupIndex)}`,
  publicKey: new Uint8Array(purpose === "payment" ? 33 : 32).fill(1),
});

const grantNamespace = async (
  connections: ConnectionController,
  origin: string,
  namespace: "solana" | "bip122" | "tron",
  network: string,
): Promise<void> => {
  const pending = connections.request({ kind: "browser", origin }, { kind: "connect", namespace });
  await vi.waitFor(() => {
    expect(connections.pending()).toHaveLength(1);
  });
  const id = pendingId(connections);
  const preview = await connections.previewConnection(id);
  await connections.approveConnection(id, {
    accounts: [],
    network,
    scopes: Object.fromEntries(
      Object.entries(preview.scopes).map(([net, scope]) => [net, scope.availableAccounts]),
    ),
  });
  await pending;
};

describe("connection fencing and live expiry", () => {
  // @spec WE-CONN-FENCE
  it("fences_writes_and_expires_idle_sessions", async () => {
    const r = await makeRig();
    const addr0 = await r.addressAt(0, MAINNET);
    const addr0Sep = await r.addressAt(0, SEPOLIA);

    // Automatic mode rejects manual admission verbs with -32602.
    await expect(codeOf(r.connections.admit())).resolves.toBe(-32_602);
    await expect(codeOf(r.connections.withdraw())).resolves.toBe(-32_602);

    // Engine A connects SITE under generation 1.
    const connectA = r.handler.handle(SITE, { method: "eth_requestAccounts" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const pendingAId = pendingId(r.connections);
    const sessionA = await r.connections.approveConnection(pendingAId, {
      accounts: [addr0],
      network: MAINNET,
    });
    await connectA;
    expect(r.readFence()).toBe(1);

    // Engine B takes ownership (bumping fence to generation 2) and revokes SITE.
    const engineB = r.makeController();
    await engineB.init();
    expect(r.readFence()).toBe(2);
    expect(engineB.session(SITE)?.id).toBe(sessionA.id);
    await engineB.revoke(SITE);
    expect(engineB.session(SITE)).toBeUndefined();
    expect(r.backing.collections.get("connections")?.size).toBe(0);

    // Stale Engine A still holds generation 1; every write fails closed (4100) and reloads
    // authoritative revocations without bumping generation or resurrecting SITE.
    await expect(codeOf(r.connections.touch(sessionA))).resolves.toBe(4100);
    expect(r.readFence()).toBe(2);
    expect(r.connections.session(SITE)).toBeUndefined();
    expect(r.backing.collections.get("connections")?.size).toBe(0);

    await expect(codeOf(r.connections.setCurrentNetwork(SITE, SEPOLIA, sessionA))).resolves.toBe(
      4100,
    );
    expect(r.readFence()).toBe(2);
    expect(r.backing.collections.get("connections")?.size).toBe(0);

    await expect(codeOf(r.connections.revoke(SITE))).resolves.toBe("resolved");
    const newPendingPromise = r.connections.request(
      { kind: "browser", origin: OTHER_SITE },
      { kind: "connect" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const newPendingId = pendingId(r.connections);
    await expect(
      codeOf(
        r.connections.approveConnection(newPendingId, {
          accounts: [addr0Sep],
          network: SEPOLIA,
        }),
      ),
    ).resolves.toBe(4100);
    await expect(codeOf(newPendingPromise)).resolves.toBe(4100);
    expect(r.readFence()).toBe(2);
    expect(r.backing.collections.get("connections")?.size).toBe(0);

    // Corrupt fence row fails closed on write and new admission.
    r.backing.collections
      .get(FENCE_COLLECTION)
      ?.set(FENCE_KEY, new TextEncoder().encode("{not-json"));
    const corruptEngine = r.makeController();
    await expect(corruptEngine.init()).rejects.toBeInstanceOf(ProviderError);

    // Restore valid fence for manual admission and live 90-day expiry checks.
    r.backing.collections
      .get(FENCE_COLLECTION)
      ?.set(FENCE_KEY, new TextEncoder().encode(JSON.stringify({ generation: 2 })));

    const manual = r.makeController(ConnectionAdmission.Manual);
    await manual.init();
    expect(manual.getState().ready).toBe(false);
    await manual.admit();
    expect(manual.getState().ready).toBe(true);
    const manualHandler = r.makeHandler(manual);

    const injected: string[] = [];
    const bridge = createBrowserBridge({
      providers: ["eip1193"],
      eip1193: manualHandler,
      connections: manual,
      inject: (script) => injected.push(script),
      now: r.now,
    });
    bridge.navigated(SITE);

    const manualConnect = manualHandler.handle(SITE, { method: "eth_requestAccounts" });
    await vi.waitFor(() => {
      expect(manual.pending()).toHaveLength(1);
    });
    const manualGrant = await manual.approveConnection(pendingId(manual), {
      accounts: [addr0],
      network: MAINNET,
    });
    await manualConnect;

    // Rejected call does not advance lastUsedAt.
    const t0 = manualGrant.lastUsedAt;
    r.advance(10_000);
    await expect(
      codeOf(manualHandler.handle(SITE, { method: "eth_sign", params: [addr0, "0x01"] })),
    ).resolves.toBe(4200);
    expect(manual.session(SITE)?.lastUsedAt).toBe(t0);

    // Successful authorized call extends lastUsedAt before replying.
    await expect(manualHandler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([
      addr0.toLowerCase(),
    ]);
    const t1 = lastUsedAtOf(manual, SITE);
    expect(t1).toBe(t0 + 10_000);

    // Advancing 89 days keeps session live; advancing to 90 days expires it live.
    r.advance(SESSION_TTL_MS - 1000);
    expect(manual.session(SITE)).toBeDefined();
    r.advance(1000);
    expect(manual.session(SITE)).toBeUndefined();
    r.fireTimers(SESSION_TTL_MS);
    await expect(codeOf(manual.touch(manualGrant))).resolves.toBe(4100);
    await vi.waitFor(() => {
      expect(r.backing.collections.get("connections")?.size).toBe(0);
    });

    // Withdraw drops bridge replies and clears ready state.
    await manual.withdraw();
    expect(manual.getState().ready).toBe(false);
    const beforeCount = injected.length;
    bridge.message(
      { origin: SITE, isMainFrame: true },
      JSON.stringify({ v: 1, id: 1, doc: "d1", provider: "eip1193", method: "eth_accounts" }),
    );
    expect(injected).toHaveLength(beforeCount);

    bridge.dispose();
    await engineB.destroy();
    await manual.destroy();
    await r.destroy();
  });

  // @spec WE-CONN-SCOPES
  it.each([
    ["solana", SOL_NET],
    ["bip122", BTC_NET],
    ["tron", TRON_NET],
  ] as const)(
    "keeps %s grants out of EVM accounts, events and reads",
    async (namespace, network) => {
      const r = await makeRig();
      const { connections, handler } = r;
      const events: Eip1193Event[] = [];
      const off = handler.subscribe((event) => events.push(event));
      const address = await r.addressAt(0, SEPOLIA);
      const connect = handler.handle(SITE, { method: "eth_requestAccounts" });
      await connections.approveConnection(pendingId(connections), {
        accounts: [address],
        network: SEPOLIA,
      });
      await connect;
      events.length = 0;
      await grantNamespace(connections, SITE, namespace, network);
      await grantNamespace(connections, OTHER_SITE, namespace, network);
      expect.soft(events).toStrictEqual([]);
      await expect
        .soft(handler.handle(SITE, { method: "eth_accounts" }))
        .resolves.toStrictEqual([address.toLowerCase()]);
      await expect
        .soft(handler.handle(OTHER_SITE, { method: "eth_accounts" }))
        .resolves.toStrictEqual([]);
      await expect.soft(handler.handle(SITE, { method: "eth_chainId" })).resolves.toBe("0xaa36a7");
      await expect.soft(handler.handle(OTHER_SITE, { method: "eth_chainId" })).resolves.toBe("0x1");
      await expect(handler.handle(SITE, { method: "eth_blockNumber" })).resolves.toBe("0x10");
      await expect(handler.handle(OTHER_SITE, { method: "eth_blockNumber" })).resolves.toBe("0x10");
      await connections.revoke(OTHER_SITE);
      expect(events).toStrictEqual([]);
      off();
      await r.destroy();
    },
  );

  // @spec WE-CONN-IDENTITY
  it.each([true, false])(
    "denies dormant grants even when selection notifications are %s",
    async (notify) => {
      const r = await makeRig();
      const { connections, handler } = r;
      const tron = new TronWalletHandler({
        connections,
        requests: r.requests,
        transactions: { submitDappTron: async () => Promise.reject(new Error("unused")) },
        tronNetworks: () => [TRON_NET],
        tronNetwork: () => TRON_NET,
        isTracked: () => false,
      });
      const webln = new WeblnHandler({
        connections,
        requests: r.requests,
        now: r.now,
        sleep: async () => Promise.resolve(),
        lightning: {
          network: "regtest",
          alias: "test",
          maxFee: () => 0,
          spark: {
            accountBalance: () => undefined,
            paymentStatus: async () => Promise.reject(new Error("unused")),
          },
        },
      });
      const enable = webln.handle(SITE, { method: "enable" });
      await connections.approveConnection(pendingId(connections), {
        accounts: [],
        network: "",
        lightning: { policy: { balance: true } },
      });
      await expect(enable).resolves.toBe(true);
      await grantNamespace(connections, SITE, "tron", TRON_NET);
      const evm = connections.request({ kind: "browser", origin: SITE }, { kind: "connect" });
      await connections.approveConnection(pendingId(connections), {
        accounts: [await r.addressAt(0)],
        network: MAINNET,
        networks: [MAINNET, SEPOLIA],
      });
      await evm;
      const before = connections.session(SITE);
      r.advance(1);
      r.select({ walletId: r.walletId, groupIndex: 1 }, notify);
      const switchMethod = "wallet_switchEthereumChain";
      const results = await Promise.all([
        codeOf(handler.handle(SITE, { method: switchMethod, params: [{ chainId: "0xaa36a7" }] })),
        codeOf(tron.handle(SITE, { method: switchMethod, params: [{ chainId: "0x2b6653dc" }] })),
        codeOf(handler.handle(SITE, { method: "wallet_showCallsStatus", params: ["bundle"] })),
        codeOf(handler.handle(SITE, { method: "wallet_getCallsStatus", params: ["bundle"] })),
      ]);
      // EIP-5792 hides an unauthorized bundle behind the same error as an unknown id.
      expect.soft(results).toStrictEqual([4100, 4100, 5730, 5730]);
      expect.soft(connections.lightningPolicy(SITE)).toBeUndefined();
      const retry = codeOf(webln.handle(SITE, { method: "enable" }));
      expect(connections.pending()).toMatchObject([{ namespace: "lightning" }]);
      connections.rejectConnection(pendingId(connections));
      await expect(retry).resolves.toBe(4001);
      expect(connections.session(SITE)).toBe(before);
      r.select({ walletId: r.walletId, groupIndex: 0 });
      expect(connections.lightningPolicy(SITE)).toStrictEqual({ balance: true });
      await r.destroy();
    },
  );

  // @spec WE-CONN-IDENTITY
  it("binds_grants_to_consenting_identity_and_group", async () => {
    const r = await makeRig();
    const rawAddr0 = await r.addressAt(0, MAINNET);
    const addr0 = rawAddr0.toLowerCase();
    const rawAddr1Sep = await r.addressAt(1, SEPOLIA);
    const addr1Sep = rawAddr1Sep.toLowerCase();
    const evmEvents: Eip1193Event[] = [];
    const solEvents: SolanaEvent[] = [];
    const btcEvents: BitcoinEvent[] = [];
    const tronEvents: TronEvent[] = [];
    r.handler.subscribe((e) => evmEvents.push(e));
    const solana = new SolanaWalletHandler({
      connections: r.connections,
      requests: r.requests,
      solanaAccount: async (group) =>
        Promise.resolve({
          address: `SoLaNaAdd${String(group.groupIndex)}`,
          publicKey: new Uint8Array(32).fill(2),
        }),
      solanaNetwork: () => SOL_NET,
    });
    solana.subscribe((e) => solEvents.push(e));
    const bitcoin = new BitcoinWalletHandler({
      connections: r.connections,
      requests: r.requests,
      bitcoinAccount: async (group, _net, purpose) =>
        Promise.resolve(bitcoinAccountStub(group, purpose)),
      bitcoinNetwork: () => BTC_NET,
    });
    bitcoin.subscribe((e) => btcEvents.push(e));
    const tron = new TronWalletHandler({
      connections: r.connections,
      requests: r.requests,
      transactions: { submitDappTron: async () => Promise.reject(new Error("unused")) },
      tronNetworks: () => [TRON_NET],
      tronNetwork: () => TRON_NET,
      isTracked: () => false,
    });
    tron.subscribe((e) => tronEvents.push(e));
    const nip07 = new Nip07Handler({
      connections: r.connections,
      requests: r.requests,
      signerFor: (ref) => nostr(r.wallet).signer(ref),
    });

    // Grant EVM, Solana, Bitcoin, TRON on group 0 and Nostr on identity 0.
    const connectEvm = r.handler.handle(SITE, { method: "eth_requestAccounts" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const session = await r.connections.approveConnection(pendingId(r.connections), {
      accounts: [addr0],
      network: MAINNET,
    });
    await connectEvm;
    await grantNamespace(r.connections, SITE, "solana", SOL_NET);
    await grantNamespace(r.connections, SITE, "bip122", BTC_NET);
    await grantNamespace(r.connections, SITE, "tron", TRON_NET);
    const id0 = { kind: "derived" as const, walletId: r.walletId, index: 0 };
    const id1 = { kind: "derived" as const, walletId: r.walletId, index: 1 };
    await r.connections.setActiveIdentity(id0);
    const nostrP = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "nostr" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    await r.connections.approveConnection(pendingId(r.connections), {
      accounts: [],
      network: MAINNET,
      nostr: { pubkey: NOSTR_PUBKEYS[0], policy: { signing: "ask", decrypt: false } },
    });
    await nostrP;

    // Pending EVM sign request is invalidated when switching to ungranted group 1.
    const signing = codeOf(
      r.handler.handle(SITE, {
        method: "personal_sign",
        params: [`0x${Buffer.from("hi").toString("hex")}`, addr0],
      }),
    );
    await vi.waitFor(() => {
      expect(Object.values(r.requests.getState().requests)).toHaveLength(1);
    });
    r.select({ walletId: r.walletId, groupIndex: 1 });
    await expect(signing).resolves.toBe(4001);

    // Stored grant remains bound to group 0; live access is empty and emits empty accounts.
    expect(r.connections.session(SITE)?.group).toStrictEqual({
      walletId: r.walletId,
      groupIndex: 0,
    });
    expect(r.storedSession(session.id)?.["group"]).toStrictEqual({
      walletId: r.walletId,
      groupIndex: 0,
    });
    expect(r.connections.sessionAccounts(SITE, MAINNET)).toBeUndefined();
    await expect(r.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([]);
    await expect(
      r.handler.handle(SITE, { method: "wallet_getPermissions" }),
    ).resolves.toStrictEqual([]);
    await expect(
      codeOf(
        r.handler.handle(SITE, {
          method: "personal_sign",
          params: [`0x${Buffer.from("hi").toString("hex")}`, addr0],
        }),
      ),
    ).resolves.toBe(4100);
    expect(evmEvents.at(-1)).toStrictEqual({ name: "accountsChanged", origin: SITE, accounts: [] });
    await vi.waitFor(() => {
      expect(solEvents.at(-1)?.accounts).toStrictEqual([]);
      expect(btcEvents.at(-1)?.accounts).toStrictEqual([]);
      expect(tronEvents.at(-1)?.state.address).toBe(false);
    });

    // Unobserved switch back and forth still fails closed.
    r.select({ walletId: r.walletId, groupIndex: 0 }, false);
    expect(r.connections.sessionAccounts(SITE, MAINNET)?.addresses).toStrictEqual([addr0]);
    r.select({ walletId: r.walletId, groupIndex: 1 }, false);
    expect(r.connections.sessionAccounts(SITE, MAINNET)).toBeUndefined();

    // Switching back to consenting group 0 restores live access and emits accounts.
    r.select({ walletId: r.walletId, groupIndex: 0 });
    await expect(r.handler.handle(SITE, { method: "eth_accounts" })).resolves.toStrictEqual([
      addr0,
    ]);
    expect(evmEvents.at(-1)).toStrictEqual({
      name: "accountsChanged",
      origin: SITE,
      accounts: [addr0],
    });

    // Switching to ungranted Nostr identity 1 revokes live NIP-07 access without deleting grant.
    await r.connections.setActiveIdentity(id1);
    expect(r.connections.nostrPolicy(SITE)).toBeUndefined();
    expect(r.connections.nostrIdentity(SITE)).toBeUndefined();
    expect(r.connections.session(SITE)?.identity).toStrictEqual(id0);
    expect(r.storedSession(session.id)?.["identity"]).toStrictEqual(id0);
    await expect(
      codeOf(
        nip07.handle(SITE, {
          method: "signEvent",
          params: { kind: 1, content: "hi", created_at: 1, tags: [] },
        }),
      ),
    ).resolves.toBe(4100);
    await r.connections.setActiveIdentity(undefined);
    expect(r.connections.nostrIdentity(SITE)).toBeUndefined();
    await r.connections.setActiveIdentity(id0);
    expect(r.connections.nostrIdentity(SITE)).toStrictEqual({ ref: id0, pubkey: NOSTR_PUBKEYS[0] });

    // Explicit new approval on group 1 replaces group scopes without silently repointing group 0 scopes.
    r.select({ walletId: r.walletId, groupIndex: 1 });
    const regrant = r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const updated = await r.connections.approveConnection(pendingId(r.connections), {
      accounts: [addr1Sep],
      network: SEPOLIA,
    });
    await regrant;
    expect(updated.group).toStrictEqual({ walletId: r.walletId, groupIndex: 1 });
    expect(updated.scopes[SEPOLIA]?.accounts).toStrictEqual([`${SEPOLIA}:${addr1Sep}`]);
    expect(updated.scopes[MAINNET]).toBeUndefined();
    expect(updated.scopes["nostr"]?.accounts).toStrictEqual([`nostr:${NOSTR_PUBKEYS[0]}`]);
    expect(updated.identity).toStrictEqual(id0);

    await r.destroy();
  });
});

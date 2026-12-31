import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { createBrowserBridge } from "../src/connect/bridge.ts";
import {
  ConnectionAdmission,
  ConnectionController,
  SESSION_TTL_MS,
} from "../src/connect/controller.ts";
import type { ConnectionControllerOptions } from "../src/connect/controller.ts";
import { Eip1193Handler } from "../src/connect/eip1193.ts";
import { ProviderError } from "../src/connect/errors.ts";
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
  const selected = { walletId, groupIndex: 0 };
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
  let connectionsRef: ConnectionController | undefined;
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
      connectionsRef?.session(origin);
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
    onSelectedGroup: () => () => undefined,
    invalidateAll: () => {
      requests.invalidateAll();
    },
    evmAddress: async (group, network) => addressAt(group.groupIndex, network),
    solanaAddress: async (group) => Promise.resolve(`SoLaNaAdd${String(group.groupIndex)}`),
    tronAddress: async () => Promise.resolve("TTronAddUnused123"),
    bitcoinAddress: async () => Promise.resolve("bc1qunused"),
    enabledNetworks: () => [MAINNET, SEPOLIA],
    nostrPubkey: async () => Promise.resolve("a".repeat(64)),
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
  connectionsRef = connections;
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
    const pendingA = r.connections.pending()[0];
    const sessionA = await r.connections.approveConnection(pendingA?.id ?? "", {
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

    await expect(
      codeOf(r.connections.setCurrentNetwork(SITE, SEPOLIA, sessionA)),
    ).resolves.toBe(4100);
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
    const newPending = r.connections.pending()[0];
    await expect(
      codeOf(
        r.connections.approveConnection(newPending?.id ?? "", {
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
    const manualGrant = await manual.approveConnection(manual.pending()[0]?.id ?? "", {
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
    const t1 = manual.session(SITE)?.lastUsedAt ?? 0;
    expect(t1).toBe(t0 + 10_000);

    // Advancing 89 days keeps session live; advancing to 90 days expires it live.
    r.advance(SESSION_TTL_MS - 1_000);
    expect(manual.session(SITE)).toBeDefined();
    r.advance(1_000);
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
    bridge.message(SITE, JSON.stringify({ v: 1, id: 1, doc: "d1", provider: "eip1193", method: "eth_accounts" }));
    expect(injected).toHaveLength(beforeCount);

    bridge.dispose();
    await engineB.destroy();
    await manual.destroy();
    await r.destroy();
  });
});

import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { BITCOIN_CHAIN_IDS, BitcoinWalletHandler } from "../src/connect/bitcoin.ts";
import { ConnectionController } from "../src/connect/controller.ts";
import type { AccountGroup } from "../src/connect/controller.ts";
import { ProviderError } from "../src/connect/errors.ts";
import { SOLANA_CHAIN_IDS } from "../src/connect/solana.ts";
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
const SITE = "https://scopes.example";
const MAINNET = "eip155:1";
const SEPOLIA = "eip155:11155111";
const DISABLED_EVM = "eip155:137";
const SOL_MAIN = SOLANA_CHAIN_IDS["solana:mainnet"] ?? "solana:mainnet";
const SOL_DEV = SOLANA_CHAIN_IDS["solana:devnet"] ?? "solana:devnet";
const BTC_MAIN = BITCOIN_CHAIN_IDS["bitcoin:mainnet"] ?? "bip122:main";
const BTC_TEST = BITCOIN_CHAIN_IDS["bitcoin:testnet"] ?? "bip122:test";
const logger = { warn: () => undefined };

const codeOf = async (run: Promise<unknown>): Promise<number | string> =>
  run
    .then(() => "resolved")
    .catch((error: unknown) => (error instanceof ProviderError ? error.code : String(error)));

async function makeRig() {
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
  const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  let selected: AccountGroup | undefined = { walletId, groupIndex: 0 };
  const selectionListeners = new Set<() => void>();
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
    now: () => 1_800_000_000_000,
    logger,
  });
  await transactions.init();
  const requests = new RequestController({
    phishing: { check: () => "clear" },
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
    now: () => 1_800_000_000_000,
    setTimer: () => () => undefined,
    logger,
  });
  await requests.init();
  const connections = new ConnectionController({
    phishing: { check: () => "clear" },
    setTimer: () => () => undefined,
    openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
    random,
    now: () => 1_800_000_000_000,
    logger,
    allowLocalhost: false,
    selectedGroup: () => selected,
    onSelectedGroup: (listener) => {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
    invalidateAll: () => requests.invalidateAll(),
    evmAddress: async (group, network) => addressAt(group.groupIndex, network),
    solanaAddress: async (group) => Promise.resolve(`SoLaNaAdd${String(group.groupIndex)}`),
    tronAddress: async () => Promise.resolve("TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL"),
    bitcoinAddress: async (group, _network, purpose) =>
      Promise.resolve(
        purpose === "payment"
          ? `bc1qpay${String(group.groupIndex)}`
          : `bc1pord${String(group.groupIndex)}`,
      ),
    enabledNetworks: () => [MAINNET, SEPOLIA, SOL_MAIN, SOL_DEV, BTC_MAIN, BTC_TEST],
    nostrPubkey: async () => Promise.resolve("a".repeat(64)),
    invalidate: (origin) => requests.invalidateOrigin(origin),
  });
  await connections.init();
  const bitcoin = new BitcoinWalletHandler({
    connections,
    requests,
    bitcoinAccount: async (group, _network, purpose) =>
      Promise.resolve({
        address:
          purpose === "payment"
            ? `bc1qpay${String(group.groupIndex)}`
            : `bc1pord${String(group.groupIndex)}`,
        publicKey: new Uint8Array(purpose === "payment" ? 33 : 32).fill(1),
      }),
    bitcoinNetwork: () => BTC_MAIN,
  });
  return {
    wallet,
    walletId,
    addressAt,
    backing,
    connections,
    bitcoin,
    select: (group: AccountGroup | undefined) => {
      selected = group;
      for (const listener of selectionListeners) {
        listener();
      }
    },
    destroy: async () => {
      await connections.destroy();
      requests.lock();
      transactions.lock();
      await wallet.destroy();
    },
  };
}

const firstPendingId = (connections: { pending: () => ReadonlyArray<{ id: string }> }): string => {
  const [entry] = connections.pending();
  if (entry === undefined) {
    throw new Error("no pending connection");
  }
  return entry.id;
};

const scopeAccounts = (
  scopes: Readonly<Record<string, { readonly availableAccounts: ReadonlyArray<string> }>>,
  network: string,
): ReadonlyArray<string> => scopes[network]?.availableAccounts ?? [];

const storedConnectionCount = (backing: {
  readonly collections: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
}): number => backing.collections.get("connections")?.size ?? 0;

const scopeSelected = (
  scopes: Readonly<Record<string, { readonly selectedAccounts: ReadonlyArray<string> }>>,
  network: string,
): ReadonlyArray<string> => scopes[network]?.selectedAccounts ?? [];

describe("CAIP-25 connection previews and exact scopes", () => {
  // @spec WE-CONN-SCOPES
  it.each(["toString", "constructor", "__proto__"])(
    "rejects inherited network key %s with a provider error",
    async (network) => {
      const r = await makeRig();
      const req = codeOf(
        r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" }),
      );
      const id = firstPendingId(r.connections);
      const accounts = [await r.addressAt(0)];
      await expect(
        codeOf(
          r.connections.approveConnection(id, {
            accounts: [],
            network: "",
            scopes: { [network]: accounts },
          }),
        ),
      ).resolves.toBe(-32_602);
      await expect(
        codeOf(
          r.connections.approveConnection(id, {
            accounts: [],
            network,
            scopes: { [MAINNET]: accounts },
          }),
        ),
      ).resolves.toBe(-32_602);
      expect(storedConnectionCount(r.backing)).toBe(0);
      r.connections.rejectConnection(id);
      await expect(req).resolves.toBe(4001);
      await r.destroy();
    },
  );

  // @spec WE-CONN-SCOPES
  it("requires every flat selection to match a selected network", async () => {
    const r = await makeRig();
    const req = r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" });
    const id = firstPendingId(r.connections);
    const addr = await r.addressAt(0);
    const networks = [MAINNET, SEPOLIA];
    const accounts = networks.map((net) => `${net}:${addr}`);
    const grant = { accounts, networks, network: MAINNET };
    await expect(
      codeOf(
        r.connections.approveConnection(id, {
          ...grant,
          accounts: [...accounts, await r.addressAt(1)],
        }),
      ),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.connections.approveConnection(id, {
          ...grant,
          network: DISABLED_EVM,
        }),
      ),
    ).resolves.toBe(-32_602);
    expect(storedConnectionCount(r.backing)).toBe(0);
    await r.connections.approveConnection(id, grant);
    const session = await req;
    for (const network of networks) {
      expect(session.scopes[network]?.accounts).toStrictEqual([`${network}:${addr.toLowerCase()}`]);
    }
    await r.destroy();
  });

  // @spec WE-CONN-SCOPES
  it("accepts the exact Lightning account returned by preview", async () => {
    const r = await makeRig();
    const req = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "lightning" },
    );
    const id = firstPendingId(r.connections);
    const preview = await r.connections.previewConnection(id);
    const lightning = scopeAccounts(preview.scopes, "lightning");
    await r.connections.approveConnection(id, {
      accounts: [],
      network: "",
      scopes: { lightning },
      lightning: { policy: { balance: false } },
    });
    const session = await req;
    expect(session.scopes["lightning"]?.accounts).toStrictEqual(lightning);
    await r.destroy();
  });

  // @spec WE-CONN-SCOPES
  it("grants_exact_caip25_account_scopes", async () => {
    const r = await makeRig();
    const rawAddr0 = await r.addressAt(0, MAINNET);
    const addr0 = rawAddr0.toLowerCase();
    const rawAddr0Sep = await r.addressAt(0, SEPOLIA);
    const addr0Sep = rawAddr0Sep.toLowerCase();

    // Pending EVM preview selects zero accounts and zero networks by default.
    const evmReq = r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const evmId = firstPendingId(r.connections);
    const evmPreview = await r.connections.previewConnection(evmId);
    expect(evmPreview.selectedAccounts).toStrictEqual([]);
    expect(evmPreview.selectedNetworks).toStrictEqual([]);
    expect(evmPreview.availableNetworks.toSorted()).toStrictEqual([MAINNET, SEPOLIA].toSorted());
    expect(scopeSelected(evmPreview.scopes, MAINNET)).toStrictEqual([]);
    expect(scopeAccounts(evmPreview.scopes, MAINNET)).toStrictEqual([`${MAINNET}:${addr0}`]);
    expect(scopeSelected(evmPreview.scopes, SEPOLIA)).toStrictEqual([]);
    expect(scopeAccounts(evmPreview.scopes, SEPOLIA)).toStrictEqual([`${SEPOLIA}:${addr0Sep}`]);

    // Failure cases reject with -32602 and leave zero persisted grant.
    await expect(
      codeOf(r.connections.approveConnection(evmId, { accounts: [], network: MAINNET })),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.connections.approveConnection(evmId, {
          accounts: [],
          network: MAINNET,
          scopes: {},
        }),
      ),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.connections.approveConnection(evmId, {
          accounts: [],
          network: MAINNET,
          scopes: { [MAINNET]: [] },
        }),
      ),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.connections.approveConnection(evmId, {
          accounts: [],
          network: MAINNET,
          scopes: { [MAINNET]: [`${MAINNET}:0x000000000000000000000000000000000000dead`] },
        }),
      ),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.connections.approveConnection(evmId, {
          accounts: [],
          network: DISABLED_EVM,
          scopes: { [DISABLED_EVM]: [`${DISABLED_EVM}:${addr0}`] },
        }),
      ),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.connections.approveConnection(evmId, {
          accounts: [],
          network: SOL_MAIN,
          scopes: { [SOL_MAIN]: [`${SOL_MAIN}:SoLaNaAdd0`] },
        }),
      ),
    ).resolves.toBe(-32_602);
    // Group changed between preview and commit rejects the previously previewed address.
    r.select({ walletId: r.walletId, groupIndex: 1 });
    await expect(
      codeOf(
        r.connections.approveConnection(evmId, {
          accounts: [],
          network: MAINNET,
          scopes: { [MAINNET]: [`${MAINNET}:${addr0}`] },
        }),
      ),
    ).resolves.toBe(-32_602);
    expect(storedConnectionCount(r.backing)).toBe(0);
    expect(r.connections.session(SITE)).toBeUndefined();

    // Commit exact multi-network CAIP-25 scope back on group 0.
    r.select({ walletId: r.walletId, groupIndex: 0 });
    const evmSession = await r.connections.approveConnection(evmId, {
      accounts: [],
      network: MAINNET,
      scopes: {
        [MAINNET]: [`${MAINNET}:${addr0}`],
        [SEPOLIA]: [`${SEPOLIA}:${addr0Sep}`],
      },
    });
    await evmReq;
    expect(Object.keys(evmSession.scopes).toSorted()).toStrictEqual([MAINNET, SEPOLIA].toSorted());
    await r.connections.revoke(SITE);

    // EVM single-network subset persists only the selected network.
    const singleReq = r.connections.request({ kind: "browser", origin: SITE }, { kind: "connect" });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const singleSession = await r.connections.approveConnection(firstPendingId(r.connections), {
      accounts: [addr0],
      network: MAINNET,
    });
    await singleReq;
    expect(Object.keys(singleSession.scopes)).toStrictEqual([MAINNET]);

    // Bitcoin partial account subset: payment only on mainnet.
    const btcReq = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "bip122" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const btcId = firstPendingId(r.connections);
    const btcPreview = await r.connections.previewConnection(btcId);
    expect(btcPreview.selectedAccounts).toStrictEqual([]);
    expect(scopeSelected(btcPreview.scopes, BTC_MAIN)).toStrictEqual([]);
    expect(scopeAccounts(btcPreview.scopes, BTC_MAIN)).toStrictEqual([
      `${BTC_MAIN}:bc1qpay0`,
      `${BTC_MAIN}:bc1pord0`,
    ]);
    await expect(
      codeOf(r.connections.approveConnection(btcId, { accounts: [], network: BTC_MAIN })),
    ).resolves.toBe(-32_602);
    const btcSession = await r.connections.approveConnection(btcId, {
      accounts: [],
      network: BTC_MAIN,
      scopes: { [BTC_MAIN]: [`${BTC_MAIN}:bc1qpay0`] },
    });
    await btcReq;
    expect(btcSession.scopes[BTC_MAIN]?.accounts).toStrictEqual([`${BTC_MAIN}:bc1qpay0`]);
    expect(btcSession.scopes[BTC_TEST]).toBeUndefined();
    await expect(
      codeOf(
        r.bitcoin.handle(SITE, {
          method: "bitcoin:signMessage",
          params: { account: "bc1pord0", message: new TextEncoder().encode("hi") },
        }),
      ),
    ).resolves.toBe(4100);
    const connectedBtc = (await r.bitcoin.handle(SITE, {
      method: "bitcoin:connect",
      params: { purposes: ["payment", "ordinals"] },
    })) as { accounts: Array<{ address: string }> };
    expect(connectedBtc.accounts.map((a) => a.address)).toStrictEqual(["bc1qpay0"]);

    // Solana subset persists only the selected network.
    const solReq = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "solana" },
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const solId = firstPendingId(r.connections);
    const solPreview = await r.connections.previewConnection(solId);
    expect(solPreview.selectedAccounts).toStrictEqual([]);
    expect(scopeSelected(solPreview.scopes, SOL_MAIN)).toStrictEqual([]);
    const solSession = await r.connections.approveConnection(solId, {
      accounts: [],
      network: SOL_MAIN,
      scopes: { [SOL_MAIN]: [`${SOL_MAIN}:SoLaNaAdd0`] },
    });
    await solReq;
    expect(solSession.scopes[SOL_MAIN]?.accounts).toStrictEqual([`${SOL_MAIN}:SoLaNaAdd0`]);
    expect(solSession.scopes[SOL_DEV]).toBeUndefined();

    await r.destroy();
  });
});

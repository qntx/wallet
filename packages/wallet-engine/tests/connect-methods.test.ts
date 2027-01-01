import { randomBytes } from "node:crypto";

import { decodeAbiParameters, encodeAbiParameters, getAddress, toFunctionSelector } from "viem";
import { describe, expect, it, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createNodeWallet, createSoftwarePasskey } from "@qntx/wallet-worker/node";
import { chains } from "@qntx/wallet/chains";

import { AssetsController } from "../src/assets/controller.ts";
import { CONNECTION_REQUEST_TTL_MS, ConnectionController } from "../src/connect/controller.ts";
import { Eip1193Handler } from "../src/connect/eip1193.ts";
import { ProviderError } from "../src/connect/errors.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { networkById } from "../src/networks/registry.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub } from "./send-helpers.ts";

const KERNEL_URL = new URL("../../wallet-worker/dist/kernel.node.js", import.meta.url);
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "correct horse battery staple";
const SITE = "https://methods.example";
const OTHER_SITE = "https://other.example";
const MAINNET = "eip155:1";
const SEPOLIA = "eip155:11155111";
const POLYGON = "eip155:137";
const ATTACKER_RPC = "https://attacker-rpc.example";
const logger = { warn: () => undefined };

const codeOf = async (run: Promise<unknown>): Promise<number | string> =>
  run
    .then(() => "resolved")
    .catch((error: unknown) => (error instanceof ProviderError ? error.code : String(error)));

const chainParam = (chainId: string, chainName = "Sepolia", rpcUrls = [ATTACKER_RPC]) => ({
  chainId,
  chainName,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls,
});

const SEL_SYMBOL = toFunctionSelector("symbol()");
const SEL_DECIMALS = toFunctionSelector("decimals()");
const SEL_BALANCE_OF = toFunctionSelector("balanceOf(address)");
const SEL_AGGREGATE3 = toFunctionSelector(
  "aggregate3((address target, bool allowFailure, bytes callData)[])",
);
const ABI_STR = [{ type: "string" }] as const;
const ABI_U8 = [{ type: "uint8" }] as const;
const ABI_U256 = [{ type: "uint256" }] as const;
const ABI_AGG3_IN = [
  {
    type: "tuple[]",
    components: [
      { name: "target", type: "address" },
      { name: "allowFailure", type: "bool" },
      { name: "callData", type: "bytes" },
    ],
  },
] as const;
const ABI_AGG3_OUT = [
  {
    type: "tuple[]",
    components: [
      { name: "success", type: "bool" },
      { name: "returnData", type: "bytes" },
    ],
  },
] as const;

type RpcTokenMock = { symbol?: string; decimals?: number };

async function makeRig(tokensByAddress: Record<string, RpcTokenMock> = {}) {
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
  const fetchedUrls: string[] = [];
  const answerCall = (to: string, data: string): string | undefined => {
    const token = tokensByAddress[to.toLowerCase()];
    if (token === undefined) {
      return undefined;
    }
    const sel = data.slice(0, 10).toLowerCase();
    if (sel === SEL_SYMBOL.toLowerCase()) {
      return token.symbol === undefined ? undefined : encodeAbiParameters(ABI_STR, [token.symbol]);
    }
    if (sel === SEL_DECIMALS.toLowerCase()) {
      return token.decimals === undefined
        ? undefined
        : encodeAbiParameters(ABI_U8, [token.decimals]);
    }
    if (sel === SEL_BALANCE_OF.toLowerCase()) {
      return encodeAbiParameters(ABI_U256, [0n]);
    }
    return undefined;
  };
  const rpcFetch: typeof globalThis.fetch = async (input, init) => {
    fetchedUrls.push(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const body = JSON.parse(String(init?.body)) as
      | { id: number; method: string; params?: unknown[] }
      | Array<{ id: number; method: string; params?: unknown[] }>;
    const handleOne = (req: { id: number; method: string; params?: unknown[] }) => {
      if (req.method === "eth_getBalance") {
        return { jsonrpc: "2.0", id: req.id, result: "0x0" };
      }
      if (req.method === "eth_call") {
        const call = req.params?.[0] as { to?: string; data?: string } | undefined;
        const to = (call?.to ?? "").toLowerCase();
        const data = call?.data ?? "";
        if (data.slice(0, 10).toLowerCase() === SEL_AGGREGATE3.toLowerCase()) {
          const [calls] = decodeAbiParameters(ABI_AGG3_IN, `0x${data.slice(10)}`);
          const results = calls.map((entry) => {
            const out =
              answerCall(entry.target, entry.callData) ?? encodeAbiParameters(ABI_U256, [0n]);
            return { success: true, returnData: out as `0x${string}` };
          });
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: encodeAbiParameters(ABI_AGG3_OUT, [results]),
          };
        }
        const out = answerCall(to, data);
        return out === undefined
          ? { jsonrpc: "2.0", id: req.id, error: { code: 3, message: "execution reverted" } }
          : { jsonrpc: "2.0", id: req.id, result: out };
      }
      return { jsonrpc: "2.0", id: req.id, result: "0x1" };
    };
    return Promise.resolve(
      Response.json(Array.isArray(body) ? body.map(handleOne) : handleOne(body)),
    );
  };
  const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  const openStore = async () => Promise.resolve(createMemoryEngineStore(backing));
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: rpcFetch,
    rpc: { [MAINNET]: ["https://rpc.example"], [SEPOLIA]: ["https://sepolia.example"] },
    openStore,
    logger,
  });
  await networks.init();
  const makeAssets = () =>
    new AssetsController({
      networks,
      chains: apis,
      ownBitcoinTxids: () => new Set(),
      openStore,
      setTimer: () => () => undefined,
      logger,
      gateway: undefined,
      fetch: rpcFetch,
      now: () => 1_800_000_000_000,
    });
  const assets = makeAssets();
  await assets.init();
  const transactions = new TransactionController({
    wallet,
    chains: apis,
    networks,
    openStore,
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
      metadata: async (network, address) => assets.tokenMetadata(network, address),
      add: async (network, address, provenance) => assets.addToken(network, address, provenance),
    },
    transactions,
    ...bookDeps(),
    spark: {} as SparkController,
    nostrSign: async () => Promise.reject(new Error("unused")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => Promise.reject(new Error("unused")),
    fetch: rpcFetch,
    random,
    now: () => 1_800_000_000_000,
    setTimer: () => () => undefined,
    logger,
  });
  await requests.init();
  let groupIndex = 0;
  let clock = 1_800_000_000_000;
  const makeConnections = () =>
    new ConnectionController({
      phishing: { check: () => "clear" },
      setTimer: () => () => undefined,
      openStore,
      random,
      now: () => clock,
      logger,
      allowLocalhost: false,
      selectedGroup: () => ({ walletId, groupIndex }),
      onSelectedGroup: () => () => undefined,
      invalidateAll: () => requests.invalidateAll(),
      evmAddress: async (group, network) => addressAt(group.groupIndex, network),
      solanaAddress: async () => Promise.resolve("SoLaNaAdd0"),
      tronAddress: async () => Promise.resolve("TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL"),
      bitcoinAddress: async () => Promise.resolve("bc1qpay0"),
      enabledNetworks: () => networks.enabled("evm"),
      canEnableNetwork: (network) =>
        networkById(network)?.family === "evm" && networks.endpoints(network).length > 0,
      enableNetwork: async (network) => networks.setEnabled(network, true),
      nostrPubkey: async () => Promise.resolve("a".repeat(64)),
      invalidate: (origin) => requests.invalidateOrigin(origin),
    });
  const connections = makeConnections();
  await connections.init();
  const handler = new Eip1193Handler({
    connections,
    requests,
    networks,
    defaultNetwork: () => MAINNET,
    isTracked: (network, address) => assets.isTracked(network, address),
    delegationState: async () => Promise.resolve({ supported: true, state: "none" }),
    batches: { record: async () => Promise.resolve(), get: () => undefined },
    txById: () => undefined,
    showCallsStatus: () => undefined,
    now: () => 1_800_000_000_000,
    random,
  });
  const connect = async (origin = SITE) => {
    const req = handler.handle(origin, { method: "eth_requestAccounts" });
    await vi.waitFor(() => {
      expect(connections.pending().some((p) => p.origin.origin === origin)).toBe(true);
    });
    const pending = connections.pending().find((p) => p.origin.origin === origin);
    await connections.approveConnection(pending?.id ?? "", {
      accounts: [await addressAt(0, MAINNET)],
      network: MAINNET,
    });
    return req;
  };
  return {
    addressAt,
    assets,
    makeAssets,
    backing,
    connections,
    handler,
    networks,
    requests,
    fetchedUrls,
    connect,
    makeConnections,
    rows: (name: string) => {
      const rows = backing.collections.get(name);
      if (rows === undefined) {
        throw new Error(`missing ${name}`);
      }
      return rows;
    },
    expire: () => {
      clock += CONNECTION_REQUEST_TTL_MS;
    },
    selectNext: () => {
      groupIndex += 1;
    },
    destroy: async () => {
      await connections.destroy();
      requests.lock();
      transactions.lock();
      await assets.destroy();
      networks.lock();
      await wallet.destroy();
    },
  };
}

const scopeAccounts = (
  scopes: Readonly<Record<string, { readonly availableAccounts: ReadonlyArray<string> }>>,
  network: string,
): ReadonlyArray<string> => scopes[network]?.availableAccounts ?? [];

const firstPending = (connections: ConnectionController) => {
  const [entry] = connections.pending();
  if (entry === undefined) {
    throw new Error("missing pending connection");
  }
  return entry;
};

const awaitingRequestId = (requests: RequestController): string => {
  const req = Object.values(requests.getState().requests).find(
    (x) => x.stage === "awaiting-approval",
  );
  if (req === undefined) {
    throw new Error("no awaiting request");
  }
  return req.id;
};

describe("connect methods", () => {
  // @spec WE-CONN-IDENTITY
  it("never opens an EVM network prompt for a dormant or lightning-only grant", async () => {
    const r = await makeRig();
    await r.networks.setEnabled(SEPOLIA, false);
    const denied = async () => {
      const add = codeOf(
        r.handler.handle(SITE, {
          method: "wallet_addEthereumChain",
          params: [chainParam("0xaa36a7")],
        }),
      );
      expect(r.connections.pending()).toHaveLength(0);
      await expect(add).resolves.toBe(4100);
      const change = codeOf(
        r.handler.handle(SITE, {
          method: "wallet_switchEthereumChain",
          params: [{ chainId: "0x1" }],
        }),
      );
      expect(r.connections.pending()).toHaveLength(0);
      await expect(change).resolves.toBe(4100);
    };
    const request = r.connections.request(
      { kind: "browser", origin: SITE },
      { kind: "connect", namespace: "lightning" },
    );
    await r.connections.approveConnection(firstPending(r.connections).id, {
      accounts: [],
      network: "",
      lightning: { policy: { balance: false } },
    });
    await request;
    await denied();
    await r.connections.revoke(SITE);
    await r.connect();
    r.selectNext();
    await denied();
    await r.destroy();
  });

  // @spec WE-CONN-ADD-CHAIN
  it.each([
    ["expired", 4001, 4001],
    ["expired during write", 4001, 4001],
    ["group changed during write", 4100, 4100],
    ["revoked", 4100, 4001],
    ["stale", 4100, 4100],
    ["failed write", -32603, -32603],
    ["failed fence read", -32603, -32603],
  ] as const)("never enables a network after %s approval", async (cause, expected, reply) => {
    const r = await makeRig();
    await r.networks.setEnabled(SEPOLIA, false);
    await r.connect();
    const result = codeOf(
      r.handler.handle(SITE, {
        method: "wallet_addEthereumChain",
        params: [chainParam("0xaa36a7")],
      }),
    );
    const { id } = firstPending(r.connections);
    const grant = { accounts: [await r.addressAt(0, SEPOLIA)], network: SEPOLIA };
    const other = r.makeConnections();
    const rows = r.rows("connections");
    const set = rows.set.bind(rows);
    const duringWrite = (effect: () => void) => {
      vi.spyOn(rows, "set").mockImplementationOnce((key, bytes) => {
        effect();
        return set(key, bytes);
      });
    };
    const approve = async () => codeOf(r.connections.approveConnection(id, grant));
    const schedules = {
      expired: async () => {
        r.expire();
        return approve();
      },
      stale: async () => {
        await other.init();
        return approve();
      },
      "expired during write": async () => {
        duringWrite(r.expire);
        return approve();
      },
      "group changed during write": async () => {
        duringWrite(r.selectNext);
        return approve();
      },
      "failed fence read": async () => {
        duringWrite(() => {
          vi.spyOn(r.rows("connections-fence"), "get").mockImplementationOnce(() => {
            throw new Error("storage unavailable");
          });
        });
        return approve();
      },
      "failed write": async () => {
        duringWrite(() => {
          throw new Error("storage unavailable");
        });
        return approve();
      },
      revoked: async () => {
        const approval = approve();
        await r.connections.revoke(SITE);
        return approval;
      },
    };
    await expect(schedules[cause]()).resolves.toBe(expected);
    expect(r.connections.pending()).toHaveLength(0);
    await expect(result).resolves.toBe(reply);
    expect(r.connections.session(SITE)?.scopes[SEPOLIA]).toBeUndefined();
    expect(r.networks.enabled("evm")).not.toContain(SEPOLIA);
    await other.destroy();
    const restarted = r.makeConnections();
    await restarted.init();
    expect(restarted.session(SITE)?.scopes[SEPOLIA]).toBeUndefined();
    await restarted.destroy();
    await r.destroy();
  });

  // @spec WE-CONN-ADD-CHAIN
  it("enables_builtin_chain_or_returns_4902", async () => {
    const r = await makeRig();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await r.networks.setEnabled(SEPOLIA, false);
    expect(r.networks.enabled("evm")).not.toContain(SEPOLIA);

    // Malformed params reject with -32602.
    await expect(
      codeOf(
        r.handler.handle(SITE, { method: "wallet_addEthereumChain", params: [{ chainId: "1" }] }),
      ),
    ).resolves.toBe(-32_602);

    // Unknown/custom chains and unconfigured built-in chains return 4902 without adding endpoints.
    await expect(
      Promise.all(
        ["0xdeadbeef", "0x539", "0x89"].map(async (badChainId) =>
          codeOf(
            r.handler.handle(SITE, {
              method: "wallet_addEthereumChain",
              params: [chainParam(badChainId, "Evil", [ATTACKER_RPC])],
            }),
          ),
        ),
      ),
    ).resolves.toStrictEqual([4902, 4902, 4902]);
    expect(r.connections.pending()).toHaveLength(0);
    expect(r.networks.getState().customRpc).toStrictEqual({});
    expect(r.networks.enabled("evm")).not.toContain(POLYGON);

    // Disabled built-in network without an active session rejects 4100 without enabling.
    await expect(
      codeOf(
        r.handler.handle(SITE, {
          method: "wallet_addEthereumChain",
          params: [chainParam("0xaa36a7")],
        }),
      ),
    ).resolves.toBe(4100);
    expect(r.networks.enabled("evm")).not.toContain(SEPOLIA);

    // Connect SITE and OTHER_SITE on MAINNET.
    await r.connect(SITE);
    await r.connect(OTHER_SITE);

    // Rejecting the addChain prompt leaves SEPOLIA disabled.
    const rejected = codeOf(
      r.handler.handle(SITE, {
        method: "wallet_addEthereumChain",
        params: [chainParam("0xaa36a7")],
      }),
    );
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    expect(r.networks.enabled("evm")).not.toContain(SEPOLIA);
    const rejEntry = firstPending(r.connections);
    expect(rejEntry).toMatchObject({ kind: "network", network: SEPOLIA, activate: false });
    r.connections.rejectConnection(rejEntry.id);
    await expect(rejected).resolves.toBe(4001);
    expect(r.networks.enabled("evm")).not.toContain(SEPOLIA);

    // Approving enables SEPOLIA for SITE only, keeps currentNetwork on MAINNET, ignores rpcUrls.
    const approved = r.handler.handle(SITE, {
      method: "wallet_addEthereumChain",
      params: [chainParam("0xaa36a7")],
    });
    await vi.waitFor(() => {
      expect(r.connections.pending()).toHaveLength(1);
    });
    const okEntry = firstPending(r.connections);
    const preview = await r.connections.previewConnection(okEntry.id);
    expect(preview.availableNetworks).toStrictEqual([SEPOLIA]);
    expect(preview.selectedAccounts).toStrictEqual([]);
    expect(r.networks.enabled("evm")).not.toContain(SEPOLIA);
    await r.connections.approveConnection(okEntry.id, {
      accounts: scopeAccounts(preview.scopes, SEPOLIA),
      network: SEPOLIA,
    });
    await expect(approved).resolves.toBeNull();

    expect(r.networks.enabled("evm")).toContain(SEPOLIA);
    expect(r.connections.session(SITE)?.currentNetwork).toBe(MAINNET);
    expect(r.connections.session(SITE)?.scopes[SEPOLIA]).toBeDefined();
    expect(r.connections.session(OTHER_SITE)?.scopes[SEPOLIA]).toBeUndefined();
    expect(r.networks.getState().customRpc).toStrictEqual({});
    expect(r.fetchedUrls.some((url) => url.includes("attacker-rpc.example"))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // SITE can now switch to Sepolia without another prompt.
    await expect(
      r.handler.handle(SITE, {
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0xaa36a7" }],
      }),
    ).resolves.toBeNull();
    expect(r.connections.session(SITE)?.currentNetwork).toBe(SEPOLIA);
    expect(r.connections.pending()).toHaveLength(0);

    fetchSpy.mockRestore();
    await r.destroy();
  });

  // @spec WE-CONN-WATCH-ASSET
  it("persists_website_provenance_for_watched_token", async () => {
    const token = getAddress("0x1111111111111111111111111111111111111111");
    const userToken = getAddress("0x2222222222222222222222222222222222222222");
    const noDecimals = getAddress("0x3333333333333333333333333333333333333333");
    const noSymbol = getAddress("0x4444444444444444444444444444444444444444");
    const r = await makeRig({
      [token.toLowerCase()]: { symbol: "TKN", decimals: 18 },
      [userToken.toLowerCase()]: { symbol: "USR", decimals: 6 },
      [noDecimals.toLowerCase()]: { symbol: "NODEC" },
      [noSymbol.toLowerCase()]: { decimals: 18 },
    });
    const owner = await r.addressAt(0, MAINNET);

    // Unauthorized origin rejects with 4100.
    await expect(
      codeOf(
        r.handler.handle(SITE, {
          method: "wallet_watchAsset",
          params: { type: "ERC20", options: { address: token } },
        }),
      ),
    ).resolves.toBe(4100);

    await r.connect(SITE);

    // Missing decimals, missing symbol, and mismatched page symbol reject -32602 without approval.
    await expect(
      codeOf(
        r.handler.handle(SITE, {
          method: "wallet_watchAsset",
          params: { type: "ERC20", options: { address: noDecimals } },
        }),
      ),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.handler.handle(SITE, {
          method: "wallet_watchAsset",
          params: { type: "ERC20", options: { address: noSymbol } },
        }),
      ),
    ).resolves.toBe(-32_602);
    await expect(
      codeOf(
        r.handler.handle(SITE, {
          method: "wallet_watchAsset",
          params: { type: "ERC20", options: { address: token, symbol: "USDC" } },
        }),
      ),
    ).resolves.toBe(-32_602);
    expect(Object.keys(r.requests.getState().requests)).toHaveLength(0);

    // User rejection returns 4001 and persists nothing.
    const rejected = codeOf(
      r.handler.handle(SITE, {
        method: "wallet_watchAsset",
        params: { type: "ERC20", options: { address: token, symbol: "TKN", decimals: 2 } },
      }),
    );
    await vi.waitFor(() => {
      expect(
        Object.values(r.requests.getState().requests).some((x) => x.stage === "awaiting-approval"),
      ).toBe(true);
    });
    const rejReq = Object.values(r.requests.getState().requests).find(
      (x) => x.stage === "awaiting-approval",
    );
    expect(rejReq?.display).toMatchObject({ kind: "token.watch", symbol: "TKN", decimals: 18 });
    r.requests.reject(awaitingRequestId(r.requests));
    await expect(rejected).resolves.toBe(4001);
    expect(r.assets.isTracked(MAINNET, token)).toBe(false);

    // Approval uses on-chain metadata and persists website origin provenance.
    const watching = r.handler.handle(SITE, {
      method: "wallet_watchAsset",
      params: {
        type: "ERC20",
        options: {
          address: token,
          symbol: "TKN",
          decimals: 2,
          image: "https://evil.example/i.png",
        },
      },
    });
    await vi.waitFor(() => {
      expect(
        Object.values(r.requests.getState().requests).some((x) => x.stage === "awaiting-approval"),
      ).toBe(true);
    });
    await r.requests.approve(awaitingRequestId(r.requests), "watch-asset");
    await expect(watching).resolves.toBe(true);

    // Provenance survives refreshes.
    const firstRefresh = await r.assets.refresh(owner, MAINNET);
    expect(
      firstRefresh.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase()),
    ).toMatchObject({
      symbol: "TKN",
      decimals: 18,
      addedBy: { kind: "website", origin: SITE },
    });
    const secondRefresh = await r.assets.refresh(owner, MAINNET);
    expect(
      secondRefresh.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase()),
    ).toMatchObject({
      addedBy: { kind: "website", origin: SITE },
    });

    // Provenance survives lock/restart; user-added token has no website provenance.
    await r.assets.destroy();
    const restarted = r.makeAssets();
    await restarted.init();
    await restarted.addToken(MAINNET, userToken);
    const afterRestart = await restarted.refresh(owner, MAINNET);
    expect(
      afterRestart.tokens.find((t) => t.address.toLowerCase() === token.toLowerCase()),
    ).toMatchObject({
      symbol: "TKN",
      decimals: 18,
      addedBy: { kind: "website", origin: SITE },
    });
    const userRow = afterRestart.tokens.find(
      (t) => t.address.toLowerCase() === userToken.toLowerCase(),
    );
    expect(userRow).toMatchObject({ symbol: "USR", decimals: 6 });
    expect(userRow?.addedBy).toBeUndefined();

    await restarted.destroy();
    await r.destroy();
  });
});

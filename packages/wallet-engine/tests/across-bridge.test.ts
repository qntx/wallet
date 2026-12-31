import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { SignRequest } from "@qntx/wallet-chains";
import {
  ACROSS_SPOKEPOOLS,
  ACROSS_WRAPPED_NATIVE,
  EVM_DELEGATOR,
  decodeAcross,
  decodeBatchExecute,
} from "@qntx/wallet-chains/evm";
import type { chains } from "@qntx/wallet/chains";

import { createMemoryPublicStore, createWalletEngine } from "../src/index.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { AcrossBridgeQuote } from "../src/swaps/bridge.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { approval } from "./approval.ts";
import { freshNodeWallet, VERIFY as UNLOCK } from "./apps-helpers.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub, tokensStub } from "./send-helpers.ts";

const DEL_CODE = readFileSync(
  new URL("fixtures/eip7702-stateless-delegator-1.3.0.hex", import.meta.url).pathname,
  "utf8",
).trim();
const POOL = ACROSS_SPOKEPOOLS[1]!;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const WETH_ARB = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1";
const RELAYER = "0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0";
const N1 = "eip155:1";
const N8453 = "eip155:8453";
const N42161 = "eip155:42161";
const ADDR = "0xcfae4ade5ae06d1730520809c8c3db9f6c7fe7e1";
const HOST = "https://host.test/evm";
const GW = "https://gw.test";
const ACCOUNT = {
  kind: "hd" as const,
  walletId: "0a".repeat(8),
  groupIndex: 0,
  template: "evm.bip44" as const,
};
const VERIFY = { kind: "password" as const, password: "pw" };
const logger = { warn: () => undefined };
const PRE = 10n ** 30n;

const word = (v: bigint | string): string =>
  `0x${(typeof v === "bigint" ? v.toString(16) : v).padStart(64, "0")}`;

const allowanceTerms = { network: N1, token: USDC, spender: POOL, required: 10000000n };
const quote = (overrides: Partial<AcrossBridgeQuote> = {}): AcrossBridgeQuote => ({
  provider: "across",
  approval: { ...allowanceTerms, kind: "sufficient" },
  networkFees: [{ network: N1, units: 0n }],
  fees: { relay: { token: USDC, amount: 1000n } },
  inputToken: USDC,
  outputToken: USDC_BASE,
  inputAmount: 10000000n,
  outputAmount: 9999000n,
  destinationNetwork: N8453,
  quoteTimestamp: 0,
  fillDeadline: 7200,
  expectedFillTimeSec: 120,
  exclusiveRelayer: RELAYER,
  exclusivityParameter: 160,
  spokePool: POOL,
  taker: ADDR,
  fetchedAt: 0,
  ...overrides,
});

const nativeQuote = (overrides: Partial<AcrossBridgeQuote> = {}): AcrossBridgeQuote =>
  quote({
    approval: { kind: "native", network: N1 },
    inputToken: WETH,
    outputToken: WETH_ARB,
    inputAmount: 10000000000000000n,
    outputAmount: 9980000000000000n,
    destinationNetwork: N42161,
    ...overrides,
  });

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const transferLog = (token: string, from: string, to: string, amount: bigint) => ({
  address: token,
  topics: [TRANSFER, `0x${from.slice(2).padStart(64, "0")}`, `0x${to.slice(2).padStart(64, "0")}`],
  data: `0x${amount.toString(16).padStart(64, "0")}`,
  blockNumber: "0x1",
  transactionHash: `0x${"11".repeat(32)}`,
  transactionIndex: "0x0",
  blockHash: `0x${"22".repeat(32)}`,
  logIndex: "0x0",
});

const waitForStarted = async (engine: ReturnType<typeof createWalletEngine>): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    const off = engine.status.subscribe(({ status }) => {
      if (status !== "starting") {
        off();
        if (status === "started") {
          resolve();
        } else {
          reject(new Error("engine failed to start"));
        }
      }
    });
  });
};

const createTestnetBridgeFetch = (opts: {
  readonly seenUrls: string[];
  readonly getQuoteReply: () => Record<string, unknown>;
  readonly networks: ReadonlyArray<string>;
  readonly chainHexByHost: Readonly<Record<string, string>>;
  readonly chainHexByNet: Readonly<Record<string, string>>;
  readonly txHash: string;
  readonly fillHash: string;
  readonly amount: bigint;
}): typeof globalThis.fetch => {
  const {
    seenUrls,
    getQuoteReply,
    networks,
    chainHexByHost,
    chainHexByNet,
    txHash,
    fillHash,
    amount,
  } = opts;
  return async (input, init) => {
    await Promise.resolve();
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    seenUrls.push(url.href);
    if (url.hostname === "app.across.to") {
      throw new Error(`unexpected production Across request: ${url.href}`);
    }
    if (url.origin === GW && url.pathname === "/v1/networks") {
      return Response.json({ networks, private: [] });
    }
    if (url.origin === GW && url.pathname === "/v1/quotes/bridge") {
      return Response.json(getQuoteReply());
    }
    if (
      url.origin === "https://testnet.across.to" &&
      url.pathname === "/api/deposit/status" &&
      url.searchParams.get("originChainId") === "11155111" &&
      url.searchParams.get("txHash") === txHash
    ) {
      return Response.json({ status: "filled", fillTx: fillHash });
    }
    const gwNet =
      url.origin === GW && url.pathname.startsWith("/v1/rpc/")
        ? url.pathname.slice("/v1/rpc/".length)
        : undefined;
    const chainHex = gwNet === undefined ? chainHexByHost[url.href] : chainHexByNet[gwNet];
    if (chainHex !== undefined) {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        method: string;
        params?: unknown[];
      };
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
      if (body.method === "eth_chainId") {
        return reply(chainHex);
      }
      if (body.method === "eth_blockNumber") {
        return reply("0x1");
      }
      if (body.method === "eth_getTransactionCount") {
        return reply("0x0");
      }
      if (body.method === "eth_estimateGas") {
        return reply("0x5208");
      }
      if (body.method === "eth_feeHistory") {
        return reply({ baseFeePerGas: ["0x64", "0x64"], reward: [["0x1", "0x2", "0x3"]] });
      }
      if (body.method === "eth_call") {
        const call = body.params?.[0] as { to?: string; data?: string } | undefined;
        if (
          call?.to?.toLowerCase() === "0x420000000000000000000000000000000000000f" &&
          call.data?.startsWith("0x49948e0e")
        ) {
          return reply(word(1000n));
        }
        return reply(word(PRE));
      }
      if (body.method === "eth_simulateV1") {
        return reply(simResult({ inputToken: WETH, inputAmount: amount })(body.params));
      }
      if (body.method === "eth_sendRawTransaction") {
        return reply(txHash);
      }
    }
    return Response.json({ error: "unexpected url" }, { status: 404 });
  };
};

/* `eth_simulateV1` for a deposit: the real call emits one Transfer of the input to the SpokePool
   (or the value for a native deposit); the probe blocks answer balanceOf/decimals/symbol. */
const simResult = (
  legs: { readonly inputToken: string; readonly inputAmount: bigint; readonly taker?: string },
  extra: ReadonlyArray<{ asset: string; amount: string }> = [],
  fail = false,
): ((params: unknown) => unknown) => {
  return (params: unknown) => {
    const blocks =
      (
        params as [{ blockStateCalls?: Array<{ calls?: Array<{ to?: string; data?: string }> }> }]
      )[0]?.blockStateCalls ?? [];
    return blocks.map((block, i) => {
      const calls = block.calls ?? [];
      return {
        number: `0x${(i + 1).toString(16)}`,
        hash: `0x${"00".repeat(32)}`,
        calls: calls.map((call) => {
          const data = call.data ?? "";
          if (data.startsWith("0xad5425c6")) {
            return {
              status: fail ? "0x0" : "0x1",
              returnData: "0x",
              gasUsed: "0x0",
              logs: [
                ...(legs.inputToken === WETH
                  ? []
                  : [transferLog(legs.inputToken, legs.taker ?? ADDR, POOL, legs.inputAmount)]),
                ...extra
                  .filter((c) => c.amount.startsWith("-"))
                  .map((c) =>
                    transferLog(c.asset, legs.taker ?? ADDR, POOL, BigInt(c.amount.slice(1))),
                  ),
              ],
            };
          }
          if (data.includes("70a08231") || data.includes("a9059cbb")) {
            const extraOut = extra.find(
              (c) =>
                c.amount.startsWith("-") &&
                data.toLowerCase().includes(c.asset.slice(2).toLowerCase()),
            );
            const post = data.toLowerCase().includes(legs.inputToken.slice(2).toLowerCase())
              ? PRE - legs.inputAmount
              : extraOut === undefined
                ? PRE
                : PRE - BigInt(extraOut.amount.slice(1));
            return {
              status: "0x1",
              returnData: `0x${post.toString(16).padStart(64, "0")}`,
              gasUsed: "0x0",
              logs: [],
            };
          }
          if (data.includes("313ce567")) {
            return {
              status: "0x1",
              returnData: `0x${(18).toString(16).padStart(64, "0")}`,
              gasUsed: "0x0",
              logs: [],
            };
          }
          if (data.includes("95d89b41")) {
            return {
              status: "0x1",
              returnData: `0x${"00".repeat(32)}${"00".repeat(31)}05${"544f4b454e".padEnd(64, "0")}`,
              gasUsed: "0x0",
              logs: [],
            };
          }
          return {
            status: "0x1",
            returnData: `0x${PRE.toString(16).padStart(64, "0")}`,
            gasUsed: "0x0",
            logs: [],
          };
        }),
      };
    });
  };
};

const world = (options: {
  readonly allowance?: bigint;
  readonly address?: string;
  readonly sim?: unknown;
  readonly code?: Readonly<Record<string, string>>;
  readonly chainIdHex?: string;
}) => {
  const net = "eip155:1";
  const calls: Array<{ url: string; method: string; params?: unknown }> = [];
  const signedRequests: SignRequest[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    await Promise.resolve();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${GW}/v1/networks`) {
      return Response.json({ networks: [net], private: [] });
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      method: string;
      params?: unknown[];
    };
    calls.push({ url, method: body.method, params: body.params });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
    if (body.method === "eth_getCode") {
      const p = body.params?.[0] as string;
      return reply(
        {
          [EVM_DELEGATOR.address.toLowerCase()]: DEL_CODE,
          ...options.code,
        }[p?.toLowerCase() ?? ""] ?? "0x",
      );
    }
    if (body.method === "eth_call") {
      const call = body.params?.[0] as { data?: string } | undefined;
      const data = call?.data ?? "";
      if (data.includes("70a08231") || data.includes("f8b2cb4f") || data.includes("d4fac45d")) {
        return reply(word(PRE));
      }
      if (data.startsWith("0xdd62ed3e")) {
        return reply(word(options.allowance ?? 0n));
      }
      return reply(word(0n));
    }
    if (body.method === "eth_simulateV1") {
      const sim = options.sim ?? simResult({ inputToken: USDC, inputAmount: 10000000n });
      return reply(typeof sim === "function" ? sim(body.params) : sim);
    }
    const base: Record<string, unknown> = {
      eth_chainId: options.chainIdHex ?? "0x1",
      eth_blockNumber: "0x1",
      eth_getTransactionCount: "0x0",
      eth_estimateGas: "0x5208",
      eth_feeHistory: { baseFeePerGas: ["0x64", "0x64"], reward: [["0x1", "0x2", "0x3"]] },
      eth_sendRawTransaction: `0x${"ab".repeat(32)}`,
      eth_getTransactionReceipt: {
        status: "0x1",
        blockNumber: "0x1",
        blockHash: `0x${"11".repeat(32)}`,
      },
      eth_getBlockByNumber: { number: "0x2" },
    };
    return body.method in base
      ? reply(base[body.method])
      : Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32601, message: `method not found: ${body.method}` },
        });
  };
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: fetchImpl,
    rpc: { [net]: [HOST] },
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    logger,
    gateway: {
      url: GW,
      clientIds: {
        evm: "a".repeat(32),
        solana: "a".repeat(32),
        bitcoin: "a".repeat(32),
        tron: "a".repeat(32),
        service: "a".repeat(32),
      },
    },
  });
  const apis = {
    account: async () =>
      Promise.resolve({
        template: "evm.bip44",
        network: net,
        address: options.address ?? ADDR,
      }),
    sign: async ({ request }: { request: SignRequest }) => {
      signedRequests.push(request);
      return Promise.resolve({ kind: "evm.transaction", signedTransaction: new Uint8Array(1) });
    },
  } as unknown as ReturnType<typeof chains>;
  const transactions = new TransactionController({
    wallet: {} as Wallet,
    networks,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: (n) => new Uint8Array(n).fill(3),
    setTimer: () => () => undefined,
    now: () => 0,
    logger,
    pollMs: 1,
    chains: apis,
  });
  const requests = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...bookDeps(),
    spark: {} as SparkController,
    nostrSign: async () => Promise.reject(new Error("unused")),
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => Promise.reject(new Error("unused")),
    fetch: fetchImpl,
    random: (n) => new Uint8Array(n).fill(4),
    now: () => 0,
    setTimer: () => () => undefined,
    logger,
  });
  const start = async () => {
    await networks.init();
    await transactions.init();
    await requests.init();
  };
  return { requests, transactions, calls, signedRequests, start };
};

const prepareBridge = async (w: ReturnType<typeof world>, q = quote()) =>
  w.requests.prepare({
    method: "evm-bridge",
    account: ACCOUNT,
    network: N1,
    quote: q,
    fee: "normal",
  });

const signTx = (r: SignRequest | undefined) =>
  (r as unknown as { tx: { type?: string; to: string; data: string; value?: string } }).tx;

describe("evm-bridge", () => {
  it("a fresh quote with enough allowance is one deposit to the SpokePool", async () => {
    const w = world({ allowance: 10000000n });
    await w.start();
    const request = await prepareBridge(w);
    await w.requests.approve(request.id, "evm-bridge", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.to.toLowerCase()).toBe(POOL.toLowerCase());
    expect(tx.data.startsWith("0xad5425c6")).toBe(true);
    expect(tx.value).toBe("0x0");
  });

  it("a native deposit forwards exactly its amount to the SpokePool", async () => {
    const w = world({
      address: ADDR,
      sim: simResult({ inputToken: WETH, inputAmount: 10000000000000000n }),
    });
    await w.start();
    const request = await prepareBridge(w, nativeQuote());
    await w.requests.approve(request.id, "evm-bridge", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.to.toLowerCase()).toBe(POOL.toLowerCase());
    expect(tx.value).toBe(`0x${10000000000000000n.toString(16)}`);
    expect(tx.data.startsWith("0xad5425c6")).toBe(true);
  });

  it("refuses a stale quote, a foreign taker and a spoofed SpokePool", async () => {
    const w = world({ allowance: 10000000n });
    await w.start();
    await expect(prepareBridge(w, quote({ fetchedAt: -61_000 }))).rejects.toThrow("stale");
    await expect(prepareBridge(w, quote({ taker: USDC }))).rejects.toThrow("for this account");
    await expect(prepareBridge(w, quote({ spokePool: USDC }))).rejects.toThrow("SpokePool");
  });

  it("refuses a destination without a SpokePool and out-of-range amounts", async () => {
    const w = world({ allowance: 10000000n });
    await w.start();
    await expect(prepareBridge(w, quote({ destinationNetwork: "eip155:5" }))).rejects.toThrow(
      "does not support Across",
    );
    await expect(prepareBridge(w, quote({ outputAmount: 0n }))).rejects.toThrow("output amount");
    await expect(prepareBridge(w, quote({ outputAmount: 20000000n }))).rejects.toThrow(
      "output amount",
    );
  });

  it("refuses a fill deadline that is past or beyond the protocol buffer", async () => {
    const w = world({ allowance: 10000000n });
    await w.start();
    await expect(prepareBridge(w, quote({ fillDeadline: -1 }))).rejects.toThrow("fill deadline");
    await expect(prepareBridge(w, quote({ fillDeadline: 7201 + 1 }))).rejects.toThrow(
      "fill deadline",
    );
  });

  it("batches an approve+deposit when the account is ours and the allowance is short", async () => {
    const w = world({
      allowance: 0n,
      code: {
        [ADDR.toLowerCase()]: `0xef0100${EVM_DELEGATOR.address.slice(2)}`,
        [EVM_DELEGATOR.address.toLowerCase()]: DEL_CODE,
      },
    });
    await w.start();
    const request = await prepareBridge(
      w,
      quote({ approval: { ...allowanceTerms, kind: "exact", execution: "combined" } }),
    );
    await w.requests.approve(request.id, "evm-bridge", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    /* The batch executes approve+deposit through the delegator on the account itself. */
    expect(tx.to.toLowerCase()).toBe(ADDR.toLowerCase());
    expect(tx.data).toContain(POOL.slice(2).toLowerCase());
  });

  it("approves the source pool twice and never AllowanceHolder", async () => {
    const w = world({
      allowance: 1n,
      code: { [ADDR]: `0xef0100${EVM_DELEGATOR.address.slice(2)}` },
    });
    await w.start();
    const request = await prepareBridge(
      w,
      quote({ approval: { ...allowanceTerms, kind: "reset-then-exact", execution: "combined" } }),
    );
    await w.requests.approve(request.id, "evm-bridge", approval(request, VERIFY));
    const tx = signTx(w.signedRequests[0]);
    expect(tx.to.toLowerCase()).toBe(ADDR);
    const calls = decodeBatchExecute(tx.data);
    expect(calls).toHaveLength(3);
    expect(calls?.slice(0, 2)).toStrictEqual(
      [0n, quote().inputAmount].map((amount) => ({
        to: USDC,
        value: 0n,
        data: `0x095ea7b3${POOL.slice(2).toLowerCase().padStart(64, "0")}${word(amount).slice(2)}`,
      })),
    );
    expect(decodeAcross(1, calls![2]!)).toMatchObject({
      outflows: [{ to: POOL, amount: { asset: USDC, amount: "10000000" } }],
      minimumReceived: [{ amount: { asset: USDC_BASE, amount: "9999000" } }],
      bridge: { destinationNetwork: N8453, fillDeadline: 7200 },
    });
  });

  it("refuses when the allowance is short and the account is not ours", async () => {
    const w = world({ allowance: 0n });
    await w.start();
    await expect(
      prepareBridge(
        w,
        quote({ approval: { ...allowanceTerms, kind: "exact", execution: "separate" } }),
      ),
    ).rejects.toThrow("approve the SpokePool");
  });

  it("refuses an unavailable simulation and a simulation with an extra outflow", async () => {
    const w = world({ allowance: 10000000n, sim: { status: "unavailable", error: "no tracer" } });
    await w.start();
    await expect(prepareBridge(w)).rejects.toThrow("simulation");
    const bad = world({
      allowance: 10000000n,
      sim: simResult({ inputToken: USDC, inputAmount: 10000000n }, [{ asset: WETH, amount: "-1" }]),
    });
    await bad.start();
    await expect(prepareBridge(bad)).rejects.toThrow("unrelated asset");
  });

  // @spec WE-SWAP-ACROSS-TESTNET
  it("bridges_between_verified_evm_testnets", async () => {
    const SEPOLIA = "eip155:11155111";
    const BASE_SEPOLIA = "eip155:84532";
    const SEPOLIA_POOL = "0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662";
    const BASE_SEPOLIA_POOL = "0x82B564983aE7274c86695917BBf8C99ECb6F0F8F";
    const SEPOLIA_WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
    const BASE_SEPOLIA_WETH = "0x4200000000000000000000000000000000000006";
    const FILL_HASH = `0x${"cd".repeat(32)}`;
    const TX_HASH = `0x${"ef".repeat(32)}`;
    const AMOUNT = 10_000_000_000_000_000n;
    const OUTPUT = 9_980_000_000_000_000n;

    // Production registry entries remain untouched.
    expect(ACROSS_SPOKEPOOLS[1]).toBe("0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5");
    expect(ACROSS_SPOKEPOOLS[10]).toBe("0x6f26Bf09B1C792e3228e5467807a900A503c0281");
    expect(ACROSS_SPOKEPOOLS[56]).toBe("0x4e8E101924eDE233C13e2D8622DC8aED2872d505");
    expect(ACROSS_SPOKEPOOLS[137]).toBe("0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096");
    expect(ACROSS_SPOKEPOOLS[999]).toBe("0x35E63eA3eb0fb7A3bc543C71FB66412e1F6B0E04");
    expect(ACROSS_SPOKEPOOLS[8453]).toBe("0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64");
    expect(ACROSS_SPOKEPOOLS[42161]).toBe("0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A");
    expect(ACROSS_SPOKEPOOLS[43114]).toBe("0xFE9D541c92E4e90437C7152A00244886dE37a658");
    expect(ACROSS_WRAPPED_NATIVE[1]).toBe(WETH);
    expect(ACROSS_WRAPPED_NATIVE[10]).toBe(BASE_SEPOLIA_WETH);
    expect(ACROSS_WRAPPED_NATIVE[56]).toBe("0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c");
    expect(ACROSS_WRAPPED_NATIVE[137]).toBe("0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270");
    expect(ACROSS_WRAPPED_NATIVE[999]).toBe("0x5555555555555555555555555555555555555555");
    expect(ACROSS_WRAPPED_NATIVE[8453]).toBe(BASE_SEPOLIA_WETH);
    expect(ACROSS_WRAPPED_NATIVE[42161]).toBe(WETH_ARB);
    expect(ACROSS_WRAPPED_NATIVE[43114]).toBe("0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7");

    const { wallet, walletId } = await freshNodeWallet();
    const account = {
      kind: "hd" as const,
      walletId,
      groupIndex: 0,
      template: "evm.bip44" as const,
    };
    const seenUrls: string[] = [];
    const hostSepolia = "https://ledger-sepolia.test/rpc";
    const hostBaseSepolia = "https://ledger-base-sepolia.test/rpc";
    const hostMainnet = "https://ledger-mainnet.test/rpc";
    const hostBase = "https://ledger-base.test/rpc";
    let quoteReply: Record<string, unknown> = {
      liquidity: true,
      provider: "across",
      inputToken: SEPOLIA_WETH,
      outputToken: BASE_SEPOLIA_WETH,
      inputAmount: AMOUNT.toString(10),
      outputAmount: OUTPUT.toString(10),
      destinationNetwork: BASE_SEPOLIA,
      quoteTimestamp: 0,
      fillDeadline: 7200,
      expectedFillTimeSec: 120,
      exclusiveRelayer: RELAYER,
      exclusivityParameter: 160,
      spokePool: SEPOLIA_POOL,
      limits: { minDeposit: "1", maxDeposit: (AMOUNT * 10n).toString(10) },
    };
    const chainHexByHost: Readonly<Record<string, string>> = {
      [hostSepolia]: "0xaa36a7",
      [hostBaseSepolia]: "0x14a34",
      [hostMainnet]: "0x1",
      [hostBase]: "0x2105",
    };
    const chainHexByNet: Readonly<Record<string, string>> = {
      [SEPOLIA]: "0xaa36a7",
      [BASE_SEPOLIA]: "0x14a34",
      [N1]: "0x1",
      [N8453]: "0x2105",
    };
    const engine = createWalletEngine({
      wallet,
      verifyEvent: () => true,
      gateway: { url: GW },
      rpc: {
        [SEPOLIA]: [hostSepolia],
        [BASE_SEPOLIA]: [hostBaseSepolia],
        [N1]: [hostMainnet],
        [N8453]: [hostBase],
      },
      fetch: createTestnetBridgeFetch({
        seenUrls,
        getQuoteReply: () => quoteReply,
        networks: [SEPOLIA, BASE_SEPOLIA, N1, N8453],
        chainHexByHost,
        chainHexByNet,
        txHash: TX_HASH,
        fillHash: FILL_HASH,
        amount: AMOUNT,
      }),
      publicStore: createMemoryPublicStore(),
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      random: (n) => new Uint8Array(n).fill(1),
      now: () => 0,
      logger,
      setTimer: () => () => undefined,
      showCallsStatus: () => undefined,
    });
    try {
      await waitForStarted(engine);
      const signSpy = vi.spyOn(engine.signers.apis, "sign");

      // 1. Sepolia -> Base Sepolia happy path: quote, prepare, sign, submit, correlate fill.
      const sepQuote = await engine.bridges.quote({
        account,
        network: SEPOLIA,
        destinationNetwork: BASE_SEPOLIA,
        inputToken: SEPOLIA_WETH,
        outputToken: BASE_SEPOLIA_WETH,
        amount: AMOUNT,
        maxFeeBps: 50,
      });
      expect(sepQuote).toMatchObject({
        provider: "across",
        spokePool: SEPOLIA_POOL,
        destinationNetwork: BASE_SEPOLIA,
        approval: { kind: "native", network: SEPOLIA },
      });
      const pending = await engine.requests.prepare({
        method: "evm-bridge",
        account,
        network: SEPOLIA,
        quote: sepQuote!,
        fee: "normal",
      });
      expect(pending.display).toMatchObject({
        summary: "bridge",
        bridge: { destinationNetwork: BASE_SEPOLIA, fillDeadline: 7200 },
      });
      const approved = await engine.requests.approve(
        pending.id,
        "evm-bridge",
        approval(pending, UNLOCK),
      );
      expect(approved.state).toBe("submitted");
      expect(signSpy).toHaveBeenCalledTimes(1);
      const signedReq = signSpy.mock.calls[0]?.[0].request as Extract<
        SignRequest,
        { kind: "evm.transaction" }
      >;
      expect(signedReq.tx.to?.toLowerCase()).toBe(SEPOLIA_POOL.toLowerCase());
      const { taker } = sepQuote!;
      expect(
        decodeAcross(11155111, {
          to: signedReq.tx.to!,
          data: signedReq.tx.data,
          value: BigInt(signedReq.tx.value),
        }),
      ).toMatchObject({
        outflows: [{ to: SEPOLIA_POOL, amount: { asset: "native", amount: AMOUNT.toString(10) } }],
        minimumReceived: [
          { to: taker, amount: { asset: BASE_SEPOLIA_WETH, amount: OUTPUT.toString(10) } },
        ],
        bridge: { destinationNetwork: BASE_SEPOLIA, fillDeadline: 7200, refundTo: taker },
      });
      await expect(
        engine.bridges.status({ network: SEPOLIA, txHash: TX_HASH }),
      ).resolves.toStrictEqual({
        status: "filled",
        fillTxHash: FILL_HASH,
      });
      expect(
        seenUrls.some((u) => u.startsWith("https://testnet.across.to/api/deposit/status")),
      ).toBe(true);
      expect(seenUrls.some((u) => u.includes("app.across.to"))).toBe(false);

      // 2. Base Sepolia -> Sepolia happy path: pinned SpokePool 0x82B5...0F8F and exact decode.
      quoteReply = {
        ...quoteReply,
        inputToken: BASE_SEPOLIA_WETH,
        outputToken: SEPOLIA_WETH,
        destinationNetwork: SEPOLIA,
        spokePool: BASE_SEPOLIA_POOL,
      };
      const baseQuote = await engine.bridges.quote({
        account,
        network: BASE_SEPOLIA,
        destinationNetwork: SEPOLIA,
        inputToken: BASE_SEPOLIA_WETH,
        outputToken: SEPOLIA_WETH,
        amount: AMOUNT,
        maxFeeBps: 50,
      });
      expect(baseQuote).toMatchObject({
        provider: "across",
        spokePool: BASE_SEPOLIA_POOL,
        destinationNetwork: SEPOLIA,
        approval: { kind: "native", network: BASE_SEPOLIA },
      });
      const basePending = await engine.requests.prepare({
        method: "evm-bridge",
        account,
        network: BASE_SEPOLIA,
        quote: baseQuote!,
        fee: "normal",
      });
      expect(basePending.display).toMatchObject({
        summary: "bridge",
        bridge: { destinationNetwork: SEPOLIA, fillDeadline: 7200, refundTo: taker },
        minimumReceived: [{ to: taker }],
      });

      // 3. Failure paths produce zero additional signatures.
      signSpy.mockClear();
      for (const [origin, dest, inTok, outTok, pool] of [
        [SEPOLIA, N8453, SEPOLIA_WETH, BASE_SEPOLIA_WETH, SEPOLIA_POOL],
        [N1, BASE_SEPOLIA, WETH, BASE_SEPOLIA_WETH, POOL],
        [SEPOLIA, N1, SEPOLIA_WETH, WETH, SEPOLIA_POOL],
      ] as const) {
        quoteReply = {
          ...quoteReply,
          inputToken: inTok,
          outputToken: outTok,
          destinationNetwork: dest,
          spokePool: pool,
        };
        // oxlint-disable-next-line eslint/no-await-in-loop -- isolated mixed-env refusal per pair
        await expect(
          engine.bridges.quote({
            account,
            network: origin,
            destinationNetwork: dest,
            inputToken: inTok,
            outputToken: outTok,
            amount: AMOUNT,
            maxFeeBps: 50,
          }),
        ).rejects.toMatchObject({ code: "invalid-request" });
        // oxlint-disable-next-line eslint/no-await-in-loop -- isolated mixed-env prepare refusal per pair
        await expect(
          engine.requests.prepare({
            method: "evm-bridge",
            account,
            network: origin,
            quote: {
              ...baseQuote!,
              inputToken: inTok,
              outputToken: outTok,
              destinationNetwork: dest,
              spokePool: pool,
              taker,
            },
            fee: "normal",
          }),
        ).rejects.toMatchObject({ code: "invalid-request" });
      }
      // Wrong SpokePool on Base Sepolia (mainnet Base pool).
      quoteReply = {
        ...quoteReply,
        inputToken: BASE_SEPOLIA_WETH,
        outputToken: SEPOLIA_WETH,
        destinationNetwork: SEPOLIA,
        spokePool: ACROSS_SPOKEPOOLS[8453]!,
      };
      await expect(
        engine.bridges.quote({
          account,
          network: BASE_SEPOLIA,
          destinationNetwork: SEPOLIA,
          inputToken: BASE_SEPOLIA_WETH,
          outputToken: SEPOLIA_WETH,
          amount: AMOUNT,
          maxFeeBps: 50,
        }),
      ).rejects.toMatchObject({ code: "invalid-request", reason: "unverified-spender" });
      // Unknown wrapped token on Sepolia.
      const unknownToken = "0x000000000000000000000000000000000000dEaD";
      await expect(
        engine.requests.prepare({
          method: "evm-bridge",
          account,
          network: SEPOLIA,
          quote: {
            ...sepQuote!,
            inputToken: unknownToken,
            outputToken: BASE_SEPOLIA_WETH,
            spokePool: SEPOLIA_POOL,
          },
          fee: "normal",
        }),
      ).rejects.toMatchObject({ code: "invalid-request" });
      expect(signSpy).not.toHaveBeenCalled();
    } finally {
      await engine.destroy();
      await wallet.destroy();
    }
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { base64 } from "@scure/base";
import { address, getAddressEncoder } from "@solana/kit";
import * as fc from "fast-check";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { WalletError } from "@qntx/wallet";
import type { Wallet } from "@qntx/wallet";
import { ChainError } from "@qntx/wallet-chains";
import type { SignRequest } from "@qntx/wallet-chains";
import {
  decodeSolana,
  PROGRAM_IDS,
  WSOL_MINT,
  namedTableAccounts,
  parseCompiledMessage,
  associatedTokenAddress,
} from "@qntx/wallet-chains/solana";
import { chains } from "@qntx/wallet/chains";

import { CLIENT_ID_HEADER } from "../src/gateway/contract/primitives.ts";
import type { SwapQuoteSolanaResponse } from "../src/gateway/contract/quotes.ts";
import { createGatewayFixture } from "../src/gateway/contract/testing/index.ts";
import {
  SolanaClusterBindingError,
  createMemoryEngineStore,
  createMemoryPublicStore,
  createWalletEngine,
} from "../src/index.ts";
import type { JupiterSwapQuote } from "../src/index.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { assertJupiterFee } from "../src/swaps/jupiter.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import type { AccountRef } from "../src/transactions/route.ts";
import { approval } from "./approval.ts";
import { freshNodeWallet, VERIFY as unlock } from "./apps-helpers.ts";
import { pairKeystone } from "./keystone-io.ts";
import { bookDeps, idleNetworkDeps, simulateSolanaStub, tokensStub } from "./send-helpers.ts";

const logger = { warn: () => undefined };

const SOL_NET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const PAYER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDC_ATA = "5N3f1tj9v1vc5TUZ8S7mCAnVmjVKrfnzXWhxLaxyZAgt";
const BLOCKHASH = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const HOST = "https://rpc.example/solana";
const GW = "https://gateway.example";
const VERIFY = { kind: "none" } as never;
const ACCOUNT: AccountRef = {
  kind: "hd",
  walletId: "w",
  groupIndex: 0,
  template: "solana.bip44-change",
};
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

type JupiterFixture = {
  build: {
    inputMint: string;
    outputMint: string;
    inAmount: string;
    outAmount: string;
    otherAmountThreshold: string;
    setupInstructions: ReadonlyArray<{
      programId: string;
      accounts: ReadonlyArray<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
      data: string;
    }>;
    swapInstruction: {
      programId: string;
      accounts: ReadonlyArray<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
      data: string;
    };
    cleanupInstruction: JupiterFixture["build"]["swapInstruction"];
    slippageBps: number;
    addressesByLookupTableAddress: Record<string, ReadonlyArray<string>>;
  };
  alts: Record<string, { value: { owner: string; data: [string, string]; lamports: number } }>;
};

const loadFixture = (name: string): JupiterFixture =>
  JSON.parse(readFileSync(resolve(import.meta.dirname, `fixtures/${name}`), "utf8")) as never;

const fixture = loadFixture("jupiter-build.json");
const fixtureFeeBuy = loadFixture("jupiter-build-fee-buy.json");
const fixtureFeeSell = loadFixture("jupiter-build-fee-sell.json");

/** The host fee configuration the fixtures were captured with: 50 bps to the owner's ATAs. */
const FEE_OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const FEE_CONFIG = { bps: 50, owner: FEE_OWNER };
const FEE_BUY_ACCOUNT = "FGETo8T8wMcN2wCjav8VK6eh3dLk63evNDPxzLSJra8B";
const FEE_SELL_ACCOUNT = "8LjUgMjzZuHj8VdyxzkmLLQVmW4C3gd56md1nLd76TNW";

const gatewayIx = (i: {
  programId: string;
  accounts: ReadonlyArray<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: string;
}) => ({
  programId: i.programId,
  accounts: i.accounts.map((a) => ({
    address: a.pubkey,
    signer: a.isSigner,
    writable: a.isWritable,
  })),
  data: i.data,
});

const wireIx = (i: Parameters<typeof gatewayIx>[0]) => ({
  ...gatewayIx(i),
  data: base64.decode(i.data),
});

const solQuoteFrom = (
  f: JupiterFixture,
  overrides: Partial<JupiterSwapQuote> = {},
): JupiterSwapQuote => ({
  provider: "jupiter",
  network: SOL_NET,
  taker: PAYER,
  networkFees: [{ network: SOL_NET, units: 5000n }],
  sell: "lamports",
  buy: USDC,
  sellAmount: BigInt(f.build.inAmount),
  buyAmount: BigInt(f.build.outAmount),
  minBuyAmount: BigInt(f.build.otherAmountThreshold),
  setup: f.build.setupInstructions.map(wireIx),
  swap: wireIx(f.build.swapInstruction),
  cleanup: wireIx(f.build.cleanupInstruction),
  lookupTables: Object.keys(f.build.addressesByLookupTableAddress),
  fees: { platform: undefined },
  fetchedAt: 0,
  ...overrides,
});

const solQuote = (overrides: Partial<JupiterSwapQuote> = {}): JupiterSwapQuote =>
  solQuoteFrom(fixture, overrides);

/** The fee terms a faithful quote of the fee fixtures carries — what `/build` charged. */
const buyFee = () => ({
  token: USDC,
  amount: (BigInt(fixtureFeeBuy.build.outAmount) * 50n) / 9950n,
  bps: 50,
  account: FEE_BUY_ACCOUNT,
});
const sellFee = () => ({
  token: "lamports",
  amount: (BigInt(fixtureFeeSell.build.inAmount) * 50n) / 10_000n,
  bps: 50,
  account: FEE_SELL_ACCOUNT,
});
const feeBuyQuote = (overrides: Partial<JupiterSwapQuote> = {}): JupiterSwapQuote =>
  solQuoteFrom(fixtureFeeBuy, { fees: { platform: buyFee() }, ...overrides });
const feeSellQuote = (overrides: Partial<JupiterSwapQuote> = {}): JupiterSwapQuote =>
  solQuoteFrom(fixtureFeeSell, { fees: { platform: sellFee() }, ...overrides });

/** SPL token account bytes: mint ‖ owner ‖ amount(u64le) ‖ padding — what tokenBalances parses. */
const tokenAccount = (mint: string, owner: string, amount: bigint): string => {
  const bytes = new Uint8Array(165);
  bytes.set(Uint8Array.from(addressDecoderOf(mint)), 0);
  bytes.set(Uint8Array.from(addressDecoderOf(owner)), 32);
  const dv = new DataView(bytes.buffer);
  dv.setBigUint64(64, amount, true);
  return base64.encode(bytes);
};

const addrDec = getAddressEncoder();
const addressDecoderOf = (a: string): Uint8Array => Uint8Array.from(addrDec.encode(address(a)));

type SwapWorld = {
  readonly tableOverrides?: Record<string, unknown>;
  readonly independentOverrides?: Record<string, unknown> | "fail";
  readonly units?: number;
  readonly sellDelta?: bigint;
  readonly buyDelta?: bigint;
  readonly simulation?: "success" | "reverted" | "error";
  readonly resimulation?: "success" | "violation";
};

const tableCalls = new Map<string, number>();

const rpcAnswer = (o: SwapWorld, f: JupiterFixture) => {
  const answer = (method: string, params: ReadonlyArray<unknown>): unknown => {
    const cfg = params[1] as Record<string, unknown> | undefined;
    switch (method) {
      case "getAccountInfo": {
        const table = params[0] as string;
        const alt = f.alts[table];
        if (alt === undefined) {
          return { value: null };
        }
        const seen = (tableCalls.get(table) ?? 0) + 1;
        tableCalls.set(table, seen);
        const override = seen === 1 ? o.tableOverrides : o.independentOverrides;
        if (override === "fail") {
          return new Error("alt read failed");
        }
        const patch = override?.[table] as Record<string, unknown> | undefined;
        if (patch !== undefined) {
          if (patch["value"] === null) {
            return { value: null };
          }
          return {
            value: {
              ...alt.value,
              ...(patch["owner"] === undefined ? {} : { owner: patch["owner"] }),
              ...(patch["data"] === undefined ? {} : { data: [patch["data"], "base64"] }),
            },
          };
        }
        return { value: alt.value };
      }
      case "getMultipleAccounts": {
        const addrs = (params[0] as ReadonlyArray<string>) ?? [];
        return {
          value: addrs.map((a) => {
            if (f.alts[a] !== undefined) {
              return f.alts[a].value;
            }
            return a === PAYER
              ? {
                  lamports: 50_000_000_000,
                  owner: "11111111111111111111111111111111",
                  data: ["", "base64"],
                }
              : null;
          }),
        };
      }
      case "getMinimumBalanceForRentExemption":
        return 2039280;
      case "getLatestBlockhash":
        return { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100_000 } };
      case "getGenesisHash":
        return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
      case "isBlockhashValid":
        return { context: { slot: 5000 }, value: true };
      case "simulateTransaction": {
        if (o.simulation === "error") {
          return new Error("simulation failed");
        }
        if (o.simulation === "reverted") {
          return { value: { err: { InstructionError: [0, "Custom"] }, logs: [] } };
        }
        const watch = (cfg?.["accounts"] as Record<string, unknown> | undefined)?.["addresses"] as
          | ReadonlyArray<string>
          | undefined;
        if (watch !== undefined) {
          simCount += 1;
        }
        const violation = o.resimulation === "violation" && watch !== undefined && simCount > 1;
        const accounts = watch?.map((a) => {
          if (a === PAYER) {
            return {
              lamports: 50_000_000_000 - Number(o.sellDelta ?? 100_001_000n),
              owner: "11111111111111111111111111111111",
              data: ["", "base64"],
            };
          }
          if (a === USDC_ATA) {
            return {
              lamports: 2_039_280,
              owner: TOKEN_PROGRAM,
              data: [
                tokenAccount(USDC, PAYER, violation ? 1n : (o.buyDelta ?? 8_950_000n)),
                "base64",
              ],
            };
          }
          return null;
        });
        return {
          value: {
            err: null,
            logs: [],
            unitsConsumed: o.units ?? 21_000,
            ...(watch === undefined ? {} : { accounts }),
          },
        };
      }
      case "getRecentPrioritizationFees":
        return [{ prioritizationFee: 0 }];
      case "sendTransaction":
        return `sig${"a".repeat(80)}`;
      case "getSignatureStatuses":
        return { value: [{ confirmationStatus: "finalized", err: null }] };
      case "getBlockHeight":
        return 1;
      default:
        return new Error(`unexpected rpc ${method}`);
    }
  };
  return answer;
};

let simCount = 0;

const world = (o: SwapWorld = {}, f: JupiterFixture = fixture, jupiterFee?: typeof FEE_CONFIG) => {
  simCount = 0;
  tableCalls.clear();
  const sent: Array<{ readonly url: string; readonly method: string }> = [];
  const fetchImpl = async (
    url: string | URL | Request,
    init?: { readonly method?: string; readonly body?: string },
  ): Promise<Response> => {
    const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (target === `${GW}/v1/networks`) {
      return Response.json({ networks: [SOL_NET], private: [] });
    }
    const body = JSON.parse(init?.body ?? "{}") as {
      method?: string;
      params?: ReadonlyArray<unknown>;
    };
    const method = body.method ?? "";
    sent.push({ url: target, method });
    /* The independent client re-uses the same hosts — distinguish by call count per table. */
    const result = await rpcAnswer(o, f)(method, body.params ?? []);
    if (result instanceof Error) {
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32_000, message: result.message },
      });
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  };
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: fetchImpl as typeof globalThis.fetch,
    rpc: { [SOL_NET]: [HOST] },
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
  const signed: SignRequest[] = [];
  const apis = {
    account: async () =>
      Promise.resolve({ template: "solana.bip44-change", network: SOL_NET, address: PAYER }),
    sign: async ({ request }: { request: SignRequest }) => {
      signed.push(request);
      return Promise.resolve({ kind: "solana.transaction", signature: new Uint8Array(64) });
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
    ...(jupiterFee === undefined ? {} : { jupiterFee }),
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
    fetch: fetchImpl as typeof globalThis.fetch,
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
  return { requests, transactions, sent, signed, start };
};

const gatewayBuild = ({ build }: JupiterFixture) => ({
  liquidity: true as const,
  provider: "jupiter" as const,
  inputMint: build.inputMint,
  outputMint: build.outputMint,
  inAmount: build.inAmount,
  outAmount: build.outAmount,
  otherAmountThreshold: build.otherAmountThreshold,
  slippageBps: build.slippageBps,
  setup: build.setupInstructions.map(gatewayIx),
  swap: gatewayIx(build.swapInstruction),
  cleanup: gatewayIx(build.cleanupInstruction),
  lookupTables: Object.keys(build.addressesByLookupTableAddress),
});

const full = gatewayBuild(fixture);
const bare = {
  ...full,
  setup: [],
  cleanup: null,
  lookupTables: [],
  swap: { ...full.swap, accounts: full.swap.accounts.slice(0, 10) },
};

type RpcCall = { method: string; params: ReadonlyArray<unknown> };

const quoteWorld = async (f = fixture, jupiterFee?: typeof FEE_CONFIG, mockAccount = true) => {
  const { wallet, walletId } = await freshNodeWallet();
  const params = {
    network: SOL_NET,
    account: { kind: "hd", walletId, groupIndex: 0, template: "solana.bip44-change" },
    sell: "lamports",
    buy: USDC,
    amount: BigInt(f.build.inAmount),
    slippageBps: 50,
  } as const;
  const calls: RpcCall[] = [];
  const gatewayCalls: string[] = [];
  const build: SwapQuoteSolanaResponse = gatewayBuild(f);
  const state: {
    now: number;
    units: number;
    prices: number[];
    host: number[];
    build: SwapQuoteSolanaResponse;
    rawQuote?: unknown;
    holdGateway?: (() => Promise<void>) | undefined;
  } = { now: 0, units: 181_818, prices: [10_000], host: [20_000], build };
  const overrides = new Map<string, (host: boolean) => unknown>();
  const answer = (call: RpcCall, host: boolean): unknown => {
    calls.push(call);
    const override = overrides.get(call.method);
    if (override !== undefined) {
      return override(host);
    }
    if (call.method === "getRecentPrioritizationFees") {
      return (host ? state.host : state.prices).map((prioritizationFee) => ({ prioritizationFee }));
    }
    if (call.method === "getMultipleAccounts" && jupiterFee !== undefined) {
      return { value: [{ owner: TOKEN_PROGRAM }, null, null, null] };
    }
    return rpcAnswer({ units: state.units }, f)(call.method, call.params);
  };
  const independent = createGatewayFixture({
    networks: { served: [SOL_NET] },
    rpc: (_, call) => answer(call, true),
  });
  const gateway = createGatewayFixture({
    networks: { served: [SOL_NET] },
    swapQuoteSolana: () => state.build,
    rpc: (_, call) => answer(call, false),
  });
  const engine = createWalletEngine({
    wallet,
    verifyEvent: () => true,
    gateway: { url: GW },
    rpc: { [SOL_NET]: [HOST] },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== HOST) {
        const { pathname } = new URL(request.url);
        gatewayCalls.push(pathname);
        if (pathname === "/v1/quotes/swap/solana" && state.holdGateway !== undefined) {
          await state.holdGateway();
        }
        if (pathname === "/v1/quotes/swap/solana" && "rawQuote" in state) {
          return Response.json(state.rawQuote);
        }
        return gateway(request);
      }
      const host = new Request(`${GW}/v1/rpc/${SOL_NET}`, init);
      host.headers.set(CLIENT_ID_HEADER, "a".repeat(32));
      return independent(host);
    },
    publicStore: createMemoryPublicStore(),
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: (n) => new Uint8Array(n).fill(1),
    now: () => state.now,
    logger,
    setTimer: () => () => undefined,
    showCallsStatus: () => undefined,
    ...(jupiterFee === undefined ? {} : { jupiterFee }),
  });
  const status = async (target: "started" | "stopped") =>
    new Promise<void>((resolve) => {
      const off = engine.status.subscribe(({ status: next }) => {
        if (next === target) {
          off();
          resolve();
        }
      });
    });
  await status("started");
  const account = mockAccount
    ? vi.spyOn(engine.signers.apis, "account").mockResolvedValue({
        template: "solana.bip44-change",
        network: SOL_NET,
        address: PAYER,
        confirmed: true,
      })
    : vi.spyOn(engine.signers.apis, "account");
  const close = async () => {
    await engine.destroy();
    await wallet.destroy();
  };
  return {
    engine,
    calls,
    gatewayCalls,
    state,
    params,
    wallet,
    account,
    overrides,
    status,
    close,
    quote: async () => engine.swaps.quote(params),
  };
};

const budgetOf = (calls: RpcCall[]) => {
  const simulations = calls.filter((c) => c.method === "simulateTransaction");
  for (const call of simulations) {
    expect(call.params[1]).toMatchObject({
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: "confirmed",
    });
  }
  const wire = base64.decode(String(simulations.at(-1)?.params[0]));
  expect(wire[0]).toBe(1);
  expect(wire.slice(1, 65)).toStrictEqual(new Uint8Array(64));
  const parsed = parseCompiledMessage(wire.slice(65));
  expect(parsed.staticAccounts[0]).toBe(PAYER);
  expect(parsed.lifetimeToken).toBe(BLOCKHASH);
  const ixs = parsed.instructions.map((ix) => ({
    programId: parsed.staticAccounts[ix.programAddressIndex],
    data: Uint8Array.from(ix.data),
  }));
  expect(ixs.slice(0, 2).map((ix) => ix.programId)).toStrictEqual([
    PROGRAM_IDS.computeBudget,
    PROGRAM_IDS.computeBudget,
  ]);
  const [limit, price] = ixs;
  if (limit?.data[0] !== 2 || price?.data[0] !== 3) {
    throw new Error("missing compute budget");
  }
  return {
    limit: new DataView(limit.data.buffer).getUint32(1, true),
    price: new DataView(price.data.buffer).getBigUint64(1, true),
    instructions: ixs.slice(2),
    tables: parsed.lookups.map((t) => t.address),
  };
};

it("estimates the bound Jupiter transaction in lamports without preparing", async () => {
  const { engine, calls, state, quote, params, overrides, close } = await quoteWorld();
  try {
    const prepareRequest = vi.spyOn(engine.requests, "prepare");
    const sign = vi.spyOn(engine.signers.apis, "sign");
    const priced = await quote();
    expect(priced).toMatchObject({
      provider: "jupiter",
      networkFees: [{ network: SOL_NET, units: 7000n }],
      fees: { platform: undefined },
    });
    const all = [...full.setup, full.swap, full.cleanup];
    const budget = budgetOf(calls);
    expect(budget).toMatchObject({ limit: 200_000, price: 10_000n });
    expect(budget.instructions).toStrictEqual(
      all.map((ix) => ({ programId: ix.programId, data: base64.decode(ix.data) })),
    );
    expect(budget.tables.toSorted()).toStrictEqual(full.lookupTables.toSorted());
    const writable = [
      ...new Set([
        PAYER,
        ...all.flatMap((ix) => ix.accounts.filter((a) => a.writable).map((a) => a.address)),
      ]),
    ];
    expect(
      calls.filter((c) => c.method === "getRecentPrioritizationFees").map((c) => c.params),
    ).toStrictEqual([[writable], [writable]]);
    expect(calls.map((c) => c.method)).not.toContain("getMinimumBalanceForRentExemption");
    state.host = [1];
    await expect(quote()).resolves.toMatchObject({
      networkFees: [{ network: SOL_NET, units: 5001n }],
    });
    state.build = bare;
    await expect(quote()).resolves.toMatchObject({
      networkFees: [{ network: SOL_NET, units: 5001n }],
    });
    expect(budgetOf(calls)).toMatchObject({
      limit: 200_000,
      price: 1n,
      tables: [],
      instructions: [{ programId: full.swap.programId }],
    });
    state.build = full;
    overrides.set("getAccountInfo", () => ({ value: null }));
    await expect(quote()).rejects.toMatchObject({ code: "invalid-request" });
    overrides.clear();
    state.build = {
      ...full,
      swap: {
        ...full.swap,
        accounts: [
          { address: FEE_OWNER, signer: true, writable: false },
          ...full.swap.accounts.slice(1),
        ],
      },
    };
    await expect(quote()).rejects.toMatchObject({ code: "invalid-request" });
    expect(prepareRequest).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(engine.requests.getState().requests).toStrictEqual({});
    expect(engine.transactions.getState().txs).toStrictEqual({});
    expect(calls.map((c) => c.method)).not.toContain("sendTransaction");
    assert(priced?.provider === "jupiter");
    const review = await engine.requests.prepare({
      method: "solana-swap",
      account: params.account,
      network: SOL_NET,
      fee: "normal",
      quote: priced,
    });
    expect(review.display).toMatchObject({ fee: { max: { amount: "5001" } } });
    expect(calls.filter((c) => c.method === "getLatestBlockhash")).toHaveLength(4);
  } finally {
    await close();
  }
});

type QuoteWorld = Awaited<ReturnType<typeof quoteWorld>>;

/** Hold only this call's independent price; another quote can finish first. */
const pauseQuote = async (w: QuoteWorld) => {
  let reached!: () => void;
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  w.overrides.set("getRecentPrioritizationFees", async (host) => {
    if (host) {
      reached();
      await resume;
    }
    return [{ prioritizationFee: 1 }];
  });
  const result = w.quote();
  await paused;
  w.overrides.clear();
  return async () => {
    release();
    return result;
  };
};

const events = ["quote", "switch", "settle"] as const;
type QuoteEvent = (typeof events)[number];

const runTrace = async (w: QuoteWorld, trace: ReadonlyArray<QuoteEvent>) => {
  const pending: Array<{ finish: Awaited<ReturnType<typeof pauseQuote>>; stale: boolean }> = [];
  const { walletId } = w.params.account;
  w.engine.accounts.select(walletId, 0);
  const settle = async () => {
    const call = pending.pop();
    if (call === undefined) {
      return;
    }
    return call.stale
      ? expect(call.finish()).rejects.toMatchObject({ code: "invalid-request" })
      : expect(call.finish()).resolves.toMatchObject({
          networkFees: [{ network: SOL_NET, units: 5001n }],
        });
  };
  for (const event of trace) {
    if (event === "switch") {
      w.engine.accounts.select(
        walletId,
        w.engine.accounts.getState().selected?.groupIndex === 0 ? 1 : 0,
      );
      for (const call of pending) {
        call.stale = true;
      }
    } else if (event === "quote") {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each event starts at the preceding event's barrier
      pending.push({ finish: await pauseQuote(w), stale: false });
    } else {
      // oxlint-disable-next-line eslint/no-await-in-loop -- settle only the newest outstanding call
      await settle();
    }
  }
  while (pending.length > 0) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- release the remaining replies in reverse order
    await settle();
  }
  w.calls.length = 0;
};

describe("Jupiter quote selection and overlapping retries", () => {
  let w: QuoteWorld;
  beforeAll(async () => {
    w = await quoteWorld();
    w.state.build = bare;
    w.engine.accounts.addGroup(w.params.account.walletId);
  });

  afterAll(async () => w.close());

  const traces: QuoteEvent[][] = [[]];
  for (const trace of traces) {
    if (trace.length < 4) {
      traces.push(...events.map((event) => [...trace, event]));
    }
  }

  it.each(traces.map((trace) => ({ trace })))(
    "only returns current quotes #%#: $trace",
    async ({ trace }) => {
      await runTrace(w, trace);
      expect(w.engine.requests.getState().requests).toStrictEqual({});
      expect(w.engine.transactions.getState().txs).toStrictEqual({});
    },
  );

  it("discards stale replies in longer sequences", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...events), { minLength: 5, maxLength: 12 }),
        async (trace) => runTrace(w, trace),
      ),
      { seed: 663, numRuns: 12 },
    );
    expect(w.engine.requests.getState().requests).toStrictEqual({});
    expect(w.engine.transactions.getState().txs).toStrictEqual({});
  });
});

/** Hold the gateway quote response in flight so interruptions race with `{ liquidity: false }`. */
const pauseGatewayQuote = async (w: QuoteWorld) => {
  let reached!: () => void;
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  w.state.holdGateway = async () => {
    reached();
    await resume;
  };
  const result = w.quote();
  await paused;
  w.state.holdGateway = undefined;
  return async () => {
    release();
    return result;
  };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
};

const selectionChanged = {
  code: "invalid-request",
  message: "the wallet selection changed — fetch a fresh quote",
};

describe("Jupiter network fee estimates", () => {
  it("propagates WalletError from real address resolution without mocking signers", async () => {
    const w = await quoteWorld(fixture, undefined, false);
    try {
      const hwId = await pairKeystone(w.wallet);
      for (const [account, code] of [
        [
          { kind: "hd", walletId: hwId, groupIndex: 1, template: "solana.bip44-change" },
          "device-required",
        ],
        [{ ...w.params.account, walletId: "0000000000000000" }, "not-found"],
        [{ ...w.params.account, groupIndex: -1 }, "integrity"],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential address checks against one wallet
        const error = await rejectionOf(w.engine.swaps.quote({ ...w.params, account }));
        expect(error).toBeInstanceOf(WalletError);
        expect(error).not.toBeInstanceOf(ChainError);
        expect(error).toMatchObject({ code });
      }
      await Promise.all([w.status("stopped"), w.wallet.vault.lock()]);
      const locked = await rejectionOf(w.quote());
      expect(locked).toBeInstanceOf(WalletError);
      expect(locked).not.toBeInstanceOf(ChainError);
      expect(locked).toMatchObject({ code: "locked" });
    } finally {
      await w.close();
    }
  });

  it("fences no-liquidity replies against switch, lock, restart and destroy", async () => {
    const w = await quoteWorld(fixture, FEE_CONFIG, false);
    try {
      w.engine.accounts.addGroup(w.params.account.walletId);
      w.state.build = { liquidity: false };
      await expect(w.quote()).resolves.toBeUndefined();

      const switched = await pauseGatewayQuote(w);
      w.engine.accounts.select(w.params.account.walletId, 1);
      await expect(switched()).rejects.toMatchObject(selectionChanged);

      const locked = await pauseGatewayQuote(w);
      const restarted = await pauseGatewayQuote(w);
      await Promise.all([w.status("stopped"), w.wallet.vault.lock()]);
      await expect(locked()).rejects.toMatchObject(selectionChanged);
      await Promise.all([w.status("started"), w.wallet.vault.unlock(unlock)]);
      await expect(restarted()).rejects.toMatchObject(selectionChanged);

      const closed = await pauseGatewayQuote(w);
      await w.engine.destroy();
      await expect(closed()).rejects.toMatchObject(selectionChanged);

      w.account.mockClear();
      w.calls.length = 0;
      w.gatewayCalls.length = 0;
      const destroyedError = await rejectionOf(w.quote());
      expect(destroyedError).toBeInstanceOf(ChainError);
      expect(destroyedError).toMatchObject(selectionChanged);
      expect(w.account).not.toHaveBeenCalled();
      expect(w.calls).toStrictEqual([]);
      expect(w.gatewayCalls).toStrictEqual([]);
    } finally {
      await w.close();
    }
  });

  it("rejects expired, locked, restarted and closed quotes without leaving a request", async () => {
    const w = await quoteWorld();
    try {
      w.state.build = bare;
      const invalid = { code: "invalid-request" };
      const stale = await pauseQuote(w);
      w.state.now += 60_001;
      await expect(stale()).rejects.toMatchObject(invalid);
      const changed = await pauseQuote(w);
      w.account.mockResolvedValueOnce({
        template: "solana.bip44-change",
        network: SOL_NET,
        address: FEE_OWNER,
        confirmed: true,
      });
      await expect(changed()).rejects.toMatchObject(invalid);
      const locked = await pauseQuote(w);
      const restarted = await pauseQuote(w);
      await Promise.all([w.status("stopped"), w.wallet.vault.lock()]);
      await expect(locked()).rejects.toMatchObject(invalid);
      await Promise.all([w.status("started"), w.wallet.vault.unlock(unlock)]);
      await expect(restarted()).rejects.toMatchObject(invalid);
      await expect(w.quote()).resolves.toMatchObject({
        networkFees: [{ network: SOL_NET, units: 7000n }],
      });
      expect(w.engine.transactions.getState().txs).toStrictEqual({});
      expect(w.engine.requests.getState().requests).toStrictEqual({});
      const closed = await pauseQuote(w);
      await w.engine.destroy();
      await expect(closed()).rejects.toMatchObject(invalid);
    } finally {
      await w.close();
    }
  });

  it("keeps platform fees separate and refuses an unconfigured fee", async () => {
    const configured = await quoteWorld(fixtureFeeBuy, FEE_CONFIG);
    try {
      await expect(configured.quote()).resolves.toMatchObject({
        fees: { platform: buyFee() },
        networkFees: [{ network: SOL_NET, units: 7000n }],
      });
    } finally {
      await configured.close();
    }
    const plain = await quoteWorld(fixtureFeeBuy);
    try {
      await expect(plain.quote()).rejects.toMatchObject({ code: "invalid-request" });
    } finally {
      await plain.close();
    }
  });

  it("refuses malformed tables, additional signers, mismatched terms and oversized builds", async () => {
    const { state, quote, overrides, engine, params, close } = await quoteWorld();
    try {
      const invalid = { code: "invalid-request" };
      state.build = { ...bare, lookupTables: full.lookupTables.slice(0, 1) };
      for (const data of [
        "invalid!",
        base64.encode(new Uint8Array(56)),
        base64.encode(new Uint8Array(8251)),
      ]) {
        overrides.set("getAccountInfo", () => ({
          value: { owner: "AddressLookupTab1e1111111111111111111111111", data: [data, "base64"] },
        }));
        // oxlint-disable-next-line eslint/no-await-in-loop -- one malformed RPC answer per quote
        await expect(quote()).rejects.toMatchObject(invalid);
      }
      overrides.clear();
      state.build = {
        ...full,
        cleanup: {
          ...full.cleanup,
          accounts: [
            ...full.cleanup.accounts,
            { address: FEE_OWNER, signer: true, writable: false },
          ],
        },
      };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = {
        ...full,
        otherAmountThreshold: String(BigInt(full.otherAmountThreshold) + 1n),
      };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = { ...full, slippageBps: 51 };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = { ...full, outAmount: "1".repeat(21) };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = { ...full, outAmount: String(BigInt(full.outAmount) - 1n) };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = { ...full, lookupTables: [] };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = {
        ...full,
        lookupTables: Array.from({ length: 100 }, () => full.lookupTables[0]!),
      };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = { ...full, setup: [{ ...full.setup[0]!, programId: USDC }] };
      await expect(quote()).rejects.toMatchObject(invalid);
      state.build = { liquidity: false };
      await expect(quote()).resolves.toBeUndefined();
      await expect(engine.swaps.quote({ ...params, amount: 2n ** 64n })).rejects.toMatchObject(
        invalid,
      );
      await expect(
        engine.swaps.quote({ ...params, network: "solana:devnet" }),
      ).rejects.toMatchObject({ code: "unsupported" });
    } finally {
      await close();
    }
  });

  it("fails closed on the probe, final simulation, cluster binding and missing or unsafe fees", async () => {
    const { quote, state, overrides, close } = await quoteWorld();
    try {
      state.build = bare;
      const invalid = { code: "invalid-request" };
      for (const value of [
        { unitsConsumed: 10 },
        { err: "failed", unitsConsumed: 10 },
        ...[undefined, 0, -1, 1.5, 1_400_001, "1"].map((unitsConsumed) => ({
          err: null,
          unitsConsumed,
        })),
      ]) {
        overrides.set("simulateTransaction", () => ({ value }));
        // oxlint-disable-next-line eslint/no-await-in-loop -- each answer is isolated to its own quote
        await expect(quote()).rejects.toMatchObject(invalid);
      }
      const results = [null, "failed"];
      overrides.set("simulateTransaction", () => ({
        value: { err: results.shift(), unitsConsumed: 100 },
      }));
      await expect(quote()).rejects.toMatchObject(invalid);
      overrides.set("simulateTransaction", () => {
        throw new Error("simulation failed");
      });
      await expect(quote()).rejects.toMatchObject(invalid);
      overrides.clear();
      overrides.set("isBlockhashValid", () => ({ value: false }));
      await expect(quote()).rejects.toMatchObject(invalid);
      overrides.clear();
      overrides.set("getGenesisHash", () => BLOCKHASH);
      await expect(quote()).rejects.toMatchObject(invalid);
      overrides.clear();
      overrides.set("getLatestBlockhash", () => ({
        value: { blockhash: "bad", lastValidBlockHeight: 10 },
      }));
      await expect(quote()).rejects.toMatchObject(invalid);
      overrides.clear();
      state.prices = Array.from({ length: 151 }, () => 1);
      await expect(quote()).rejects.toMatchObject(invalid);
      state.prices = [Number.MAX_SAFE_INTEGER + 1];
      await expect(quote()).rejects.toMatchObject(invalid);
      state.prices = [1, -1];
      await expect(quote()).rejects.toMatchObject(invalid);
      state.prices = [];
      await expect(quote()).rejects.toMatchObject({ code: "unsupported" });
      state.prices = [1];
      state.host = [];
      await expect(quote()).rejects.toMatchObject({ code: "unsupported" });
      overrides.set("getRecentPrioritizationFees", () => {
        throw new Error("offline");
      });
      await expect(quote()).rejects.toMatchObject({ code: "unsupported" });
    } finally {
      await close();
    }
  });

  it("prices the lower p75 at exact integer headroom up to the protocol cap", async () => {
    const { state, calls, quote, close } = await quoteWorld();
    try {
      state.build = bare;
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 1_400_000 }),
          fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
          async (units, price) => {
            state.units = units;
            state.prices = [price, 0, 0, 0, 0, 0, 0, Number.MAX_SAFE_INTEGER];
            state.host = [Number.MAX_SAFE_INTEGER];
            const limit = Math.min(1_400_000, units + Math.ceil(units / 10));
            const micro = BigInt(price) * BigInt(limit);
            const fee = 5000n + micro / 1_000_000n + BigInt(micro % 1_000_000n !== 0n);
            await expect(quote()).resolves.toMatchObject({
              networkFees: [{ network: SOL_NET, units: fee }],
            });
            expect(budgetOf(calls)).toMatchObject({ limit, price: BigInt(price) });
            calls.length = 0;
          },
        ),
        {
          seed: 663,
          numRuns: 20,
          examples: [
            [1_400_000, Number.MAX_SAFE_INTEGER],
            [110, 1_000_000],
            [181_818, 0],
          ],
        },
      );
    } finally {
      await close();
    }
  });

  it("rejects malformed sell or buy mints before reading fee accounts", async () => {
    const { engine, params, calls, gatewayCalls, close } = await quoteWorld(
      fixtureFeeBuy,
      FEE_CONFIG,
    );
    try {
      calls.length = 0;
      gatewayCalls.length = 0;
      await Promise.all([
        expect(engine.swaps.quote({ ...params, sell: "not-a-mint" })).rejects.toMatchObject({
          code: "invalid-request",
        }),
        expect(engine.swaps.quote({ ...params, buy: "0x1234" })).rejects.toMatchObject({
          code: "invalid-request",
        }),
        expect(engine.swaps.quote({ ...params, sell: "" })).rejects.toMatchObject({
          code: "invalid-request",
        }),
      ]);
      expect(calls).toStrictEqual([]);
      expect(gatewayCalls).toStrictEqual([]);
    } finally {
      await close();
    }
  });

  // @spec WE-SWAP-JUP-FEE
  it("quotes_jupiter_network_fees_read_only", async () => {
    const { engine, state, calls, quote, close } = await quoteWorld();
    try {
      const prepareRequest = vi.spyOn(engine.requests, "prepare");
      const sign = vi.spyOn(engine.signers.apis, "sign");
      const quoted = await quote();
      expect(quoted).toMatchObject({
        provider: "jupiter",
        network: SOL_NET,
        networkFees: [{ network: SOL_NET, units: 7000n }],
        fees: { platform: undefined },
      });
      expect(engine.requests.getState().requests).toStrictEqual({});
      expect(engine.transactions.getState().txs).toStrictEqual({});
      expect(calls.map((c) => c.method)).not.toContain("sendTransaction");
      expect(prepareRequest).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();

      // Malformed or negative fee/amount fields reject at schema parse before returning a quote.
      for (const patch of [
        { slippageBps: -1 },
        { slippageBps: 10_001 },
        { slippageBps: "bad" },
        { inAmount: "-1" },
        { outAmount: "-1" },
        { otherAmountThreshold: "-5" },
      ]) {
        state.rawQuote = { ...bare, ...patch };
        calls.length = 0;
        // oxlint-disable-next-line eslint/no-await-in-loop -- one malformed quote body per case
        await expect(quote()).rejects.toMatchObject({
          code: "invalid-request",
          message: "the quote service returned a malformed response",
        });
      }
      delete state.rawQuote;
      state.build = bare;
      for (const prices of [[1, -1], [Number.MAX_SAFE_INTEGER + 1]]) {
        state.prices = prices;
        // oxlint-disable-next-line eslint/no-await-in-loop -- one unsafe RPC fee array per case
        await expect(quote()).rejects.toMatchObject({ code: "invalid-request" });
      }
      expect(engine.requests.getState().requests).toStrictEqual({});
      expect(engine.transactions.getState().txs).toStrictEqual({});
      expect(prepareRequest).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });
});

const prepare = async (w: ReturnType<typeof world>, quote: JupiterSwapQuote) =>
  w.requests.prepare({
    method: "solana-swap",
    account: ACCOUNT,
    network: SOL_NET,
    quote,
    fee: "normal",
  });

describe("solana-swap through requests.prepare", () => {
  it("happy path: builds the v0 message, decodes the swap intent, and signs it", async () => {
    const w = world();
    await w.start();
    const pending = await prepare(w, solQuote());
    const display = pending.display as { summary?: string; minimumReceived?: unknown };
    expect(display.summary).toBe("swap");
    const approved = await w.requests.approve(pending.id, "solana-swap", approval(pending, VERIFY));
    expect(approved.state).toBe("submitted");
    const request = w.signed[0] as Extract<SignRequest, { kind: "solana.transaction" }>;
    expect(request.lookupTables?.length).toBe(4);
  });

  it("pins quote-named accounts static: the built message decodes without the table blind", async () => {
    const w = world();
    await w.start();
    const pending = await prepare(w, solQuote());
    await w.requests.approve(pending.id, "solana-swap", approval(pending, VERIFY));
    const request = w.signed[0] as Extract<SignRequest, { kind: "solana.transaction" }>;
    /* The fixture's mints and destination ATA are inside the declared tables — compression would
       load them, so the build must have pinned them back to static keys. */
    const parsed = parseCompiledMessage(request.message);
    expect(parsed.staticAccounts).toStrictEqual(expect.arrayContaining([USDC, USDC_ATA]));
    expect(namedTableAccounts(parsed, request.lookupTables)).toStrictEqual([]);
    const intent = decodeSolana(request, PAYER);
    expect(intent.blind).toBeUndefined();
    expect(intent.verifiability).toBe("partial");
    expect(intent.minimumReceived?.[0]?.to).toBe(PAYER);
  });

  it("refuses a stale quote", async () => {
    const w = world();
    await w.start();
    await expect(prepare(w, solQuote({ fetchedAt: -120_000 }))).rejects.toThrow(/stale/);
  });

  it("refuses a quote for a different taker", async () => {
    const w = world();
    await w.start();
    await expect(
      prepare(w, solQuote({ taker: "Ff4CgHQXyMBRktUtmCNPvL4YS1NBiS1d9QDrPqRMhLQ" })),
    ).rejects.toThrow(/taker/);
  });

  it("refuses a foreign-program instruction", async () => {
    const w = world();
    await w.start();
    const quote = solQuote();
    const badSetup = [{ ...quote.setup[0]!, programId: USDC }, ...quote.setup.slice(1)];
    const bad = { ...quote, setup: badSetup };
    await expect(prepare(w, bad)).rejects.toThrow(/foreign program/);
  });

  it("refuses a swap instruction not from Jupiter", async () => {
    const w = world();
    await w.start();
    const quote = solQuote();
    await expect(
      prepare(w, { ...quote, swap: { ...quote.swap, programId: USDC } }),
    ).rejects.toThrow(/foreign program|Jupiter/);
  });

  it("refuses when the endpoints disagree on a lookup table", async () => {
    const table = Object.keys(fixture.alts)[0]!;
    const other = fixture.alts[Object.keys(fixture.alts)[1]!]!;
    const w = world({ independentOverrides: { [table]: { data: other.value.data[0] } } });
    await w.start();
    await expect(prepare(w, solQuote())).rejects.toThrow(/disagree/);
  });

  it("refuses a table not owned by the lookup program", async () => {
    const table = Object.keys(fixture.alts)[0]!;
    const w = world({ tableOverrides: { [table]: { owner: USDC } } });
    await w.start();
    await expect(prepare(w, solQuote())).rejects.toThrow(/owned/);
  });

  it("refuses a missing lookup table", async () => {
    const table = Object.keys(fixture.alts)[0]!;
    const w = world({ tableOverrides: { [table]: { value: null } } });
    await w.start();
    await expect(prepare(w, solQuote())).rejects.toThrow(/not on chain/);
  });

  it("refuses a build that exceeds the wire size without tables", async () => {
    const w = world();
    await w.start();
    await expect(prepare(w, solQuote({ lookupTables: [] }))).rejects.toThrow(/size|bytes/);
  });

  it("refuses a decoded sell leg that does not match the quote", async () => {
    const w = world();
    await w.start();
    await expect(prepare(w, solQuote({ sellAmount: 1n }))).rejects.toThrow(/sell/);
  });

  it.each(["error", "reverted"] as const)("refuses a %s simulation", async (sim) => {
    const w = world({ simulation: sim });
    await w.start();
    await expect(prepare(w, solQuote())).rejects.toThrow(/simulation|unavailable/);
  });

  it("refuses when the simulation gains less than the minimum", async () => {
    const w = world({ buyDelta: 1n });
    await w.start();
    await expect(prepare(w, solQuote())).rejects.toThrow(/minimum/);
  });

  it("a resimulation that violates the quote refuses", async () => {
    const w = world({ resimulation: "violation" });
    await w.start();
    const prepared = await w.transactions.prepareSolanaSwap(
      {
        method: "solana-swap",
        account: ACCOUNT,
        network: SOL_NET,
        quote: solQuote(),
        fee: "normal",
      },
      "r1",
    );
    await expect(prepared.resimulate?.()).rejects.toThrow(/minimum/);
  });
});

describe("solana-swap platform fee through requests.prepare", () => {
  it("buy-side fee: the intent decodes the fee row and the quote's platform fee is exact", async () => {
    const w = world({}, fixtureFeeBuy, FEE_CONFIG);
    await w.start();
    const pending = await prepare(w, feeBuyQuote());
    const display = pending.display as {
      summary?: string;
      platformFees?: ReadonlyArray<{ bps: number; account: string }>;
    };
    expect(display.summary).toBe("swap");
    expect(display.platformFees).toStrictEqual([{ bps: 50, account: FEE_BUY_ACCOUNT }]);
    const approved = await w.requests.approve(pending.id, "solana-swap", approval(pending, VERIFY));
    expect(approved.state).toBe("submitted");
    const quote = feeBuyQuote();
    expect(quote.fees.platform?.token).toBe(USDC);
    expect(quote.fees.platform?.amount).toBe((BigInt(fixtureFeeBuy.build.outAmount) * 50n) / 9950n);
  });

  it("sell-side fee: the fee is in the sell asset at exactly bps of the in amount", async () => {
    const w = world({}, fixtureFeeSell, FEE_CONFIG);
    await w.start();
    const pending = await prepare(w, feeSellQuote());
    const display = pending.display as {
      platformFees?: ReadonlyArray<{ bps: number; account: string }>;
    };
    expect(display.platformFees).toStrictEqual([{ bps: 50, account: FEE_SELL_ACCOUNT }]);
    const quote = feeSellQuote();
    expect(quote.fees.platform?.token).toBe("lamports");
    expect(quote.fees.platform?.amount).toBe(500_000n);
    const approved = await w.requests.approve(pending.id, "solana-swap", approval(pending, VERIFY));
    expect(approved.state).toBe("submitted");
  });

  it("the fee account is pinned static: the signed message names it outside the tables", async () => {
    const w = world({}, fixtureFeeBuy, FEE_CONFIG);
    await w.start();
    const pending = await prepare(w, feeBuyQuote());
    await w.requests.approve(pending.id, "solana-swap", approval(pending, VERIFY));
    const request = w.signed[0] as Extract<SignRequest, { kind: "solana.transaction" }>;
    const parsed = parseCompiledMessage(request.message);
    expect(parsed.staticAccounts).toContain(FEE_BUY_ACCOUNT);
    expect(namedTableAccounts(parsed, request.lookupTables)).toStrictEqual([]);
    const intent = decodeSolana(request, PAYER);
    expect(intent.platformFees).toStrictEqual([{ bps: 50, account: FEE_BUY_ACCOUNT }]);
    expect(intent.blind).toBeUndefined();
  });

  it("refuses a quote whose fee account was tampered with", async () => {
    const w = world({}, fixtureFeeBuy, FEE_CONFIG);
    await w.start();
    const tampered = feeBuyQuote({
      fees: {
        platform: {
          ...buyFee(),
          account: "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR",
        },
      },
    });
    await expect(prepare(w, tampered)).rejects.toThrow(/platform fee/);
  });

  it("refuses a quote whose fee bps was tampered with", async () => {
    const w = world({}, fixtureFeeBuy, FEE_CONFIG);
    await w.start();
    const tampered = feeBuyQuote({ fees: { platform: { ...buyFee(), bps: 49 } } });
    await expect(prepare(w, tampered)).rejects.toThrow(/platform fee/);
  });

  it("refuses a fee-bearing quote when the engine has no jupiterFee configured", async () => {
    const w = world({}, fixtureFeeBuy);
    await w.start();
    await expect(prepare(w, feeBuyQuote())).rejects.toThrow(/platform fee|none is configured/);
  });

  it("refuses a quote whose fee drops out of the instruction", async () => {
    const w = world({}, fixture, FEE_CONFIG);
    await w.start();
    /* The no-fee fixture's instruction charges nothing, yet the quote claims a fee. */
    const quote = solQuote({ fees: { platform: { ...sellFee(), token: "lamports" } } });
    await expect(prepare(w, quote)).rejects.toThrow(/drops the quoted platform fee/);
  });

  it("refuses a no-fee quote over a fee-bearing instruction", async () => {
    const w = world({}, fixtureFeeBuy, FEE_CONFIG);
    await w.start();
    const quote = solQuoteFrom(fixtureFeeBuy, { fees: { platform: undefined } });
    await expect(prepare(w, quote)).rejects.toThrow(/platform fee none was quoted/);
  });

  it("refuses a quote fee whose bps disagree with the configuration", async () => {
    const w = world({}, fixtureFeeBuy, { bps: 60, owner: FEE_OWNER });
    await w.start();
    await expect(prepare(w, feeBuyQuote())).rejects.toThrow(/configured bps/);
  });

  it("refuses a quote fee when the configured owner does not control the account", async () => {
    const w = world({}, fixtureFeeBuy, {
      bps: 50,
      owner: "Ff4CgHQXyMBRktUtmCNPvL4YS1NBiS1d9QDrPqRMhLQ",
    });
    await w.start();
    await expect(prepare(w, feeBuyQuote())).rejects.toThrow(/owner's token account/);
  });

  it("refuses a fee account that is the owner's ATA of a third mint", async () => {
    const w = world({}, fixtureFeeBuy, FEE_CONFIG);
    await w.start();
    /* USDT is neither leg of the SOL→USDC swap — the owner's ATA of it is not a valid fee account. */
    const thirdMintAta = associatedTokenAddress(
      FEE_OWNER,
      "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
      TOKEN_PROGRAM,
    );
    const tampered = feeBuyQuote({
      fees: { platform: { ...buyFee(), account: thirdMintAta } },
    });
    await expect(prepare(w, tampered)).rejects.toThrow(/platform fee/);
  });

  it("refuses a quote whose fee token does not match the fee account's mint", async () => {
    const w = world({}, fixtureFeeBuy, FEE_CONFIG);
    await w.start();
    /* The account is the owner's USDC ATA but the quote claims the fee is paid in lamports. */
    const tampered = feeBuyQuote({
      fees: { platform: { ...buyFee(), token: "lamports" } },
    });
    await expect(prepare(w, tampered)).rejects.toThrow(/fee token/);
  });

  it.each([
    ["buy", fixtureFeeBuy, feeBuyQuote()],
    ["sell", fixtureFeeSell, feeSellQuote()],
  ] as const)("the simulation assertions hold for the %s-side fee", async (_side, f, q) => {
    const w = world({}, f, FEE_CONFIG);
    await w.start();
    const pending = await prepare(w, q);
    expect(pending.simulation?.status).toBe("success");
  });
});

describe("EngineOptions.jupiterFee validation", () => {
  /* Validation runs first; the stubs only keep the constructor's async starts quiet. */
  const minimal = (jupiterFee: unknown) =>
    ({
      jupiterFee,
      logger: { warn: () => undefined },
    }) as never;

  it.each([
    [{ bps: 0, owner: FEE_OWNER }, /bps/],
    [{ bps: 1001, owner: FEE_OWNER }, /bps/],
    [{ bps: 1.5, owner: FEE_OWNER }, /bps/],
    [{ bps: 50, owner: "not-an-address" }, /owner/],
    [{ bps: 50, owner: "0x4444444444444444444444444444444444444444" }, /owner/],
  ])("throws for %s", (fee, pattern) => {
    expect(() => createWalletEngine(minimal(fee))).toThrow(pattern);
  });

  it.each([[1], [1000]])("accepts the boundary bps %i", (bps) => {
    /* Validation passes — construction may fail later on the missing options, but never with a
       jupiterFee error. */
    let thrown: unknown;
    try {
      createWalletEngine(minimal({ bps, owner: FEE_OWNER }));
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).not.toMatch(/jupiterFee/);
  });
});

describe("assertJupiterFee clause isolation", () => {
  const owner = FEE_OWNER;
  const config = { bps: 50, owner };
  const usdcToken = associatedTokenAddress(owner, USDC, TOKEN_PROGRAM);
  const usdc2022 = associatedTokenAddress(
    owner,
    USDC,
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  );
  const base = {
    ...feeBuyQuote(),
    fees: { platform: { token: USDC, amount: 1n, bps: 50, account: usdcToken } },
  };
  const one = [{ bps: 50, account: usdcToken }];

  it("refuses two decoded fees even when one matches the quote", () => {
    expect(() => assertJupiterFee(base, [...one, { bps: 50, account: usdcToken }], config)).toThrow(
      /more than one/,
    );
  });

  it("refuses when the decoded account is a different owner ATA of the same mint and program family", () => {
    /* The quote names the classic ATA; the instruction charges the Token-2022 one — both are the
       owner's, both of the buy mint, the token matches: only the bps/account equality fires. */
    expect(() => assertJupiterFee(base, [{ bps: 50, account: usdc2022 }], config)).toThrow(
      /does not match the quote/,
    );
  });

  it("refuses when the decoded bps differ but the account is exact", () => {
    expect(() => assertJupiterFee(base, [{ bps: 49, account: usdcToken }], config)).toThrow(
      /does not match the quote/,
    );
  });

  it("accepts the exact match", () => {
    expect(() => assertJupiterFee(base, one, config)).not.toThrow();
  });
});

const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

const remapAccount = (map: Readonly<Record<string, string>>, a: string): string => map[a] ?? a;

const remapJupiterFixture = (f: JupiterFixture, taker: string): JupiterFixture => {
  const wsolOld = associatedTokenAddress(PAYER, WSOL_MINT, TOKEN_PROGRAM);
  const wsolNew = associatedTokenAddress(taker, WSOL_MINT, TOKEN_PROGRAM);
  const usdcNew = associatedTokenAddress(taker, USDC, TOKEN_PROGRAM);
  const map: Readonly<Record<string, string>> = {
    [PAYER]: taker,
    [USDC_ATA]: usdcNew,
    [wsolOld]: wsolNew,
  };
  const remapIx = <
    T extends {
      readonly accounts: ReadonlyArray<{
        readonly pubkey: string;
        readonly isSigner: boolean;
        readonly isWritable: boolean;
      }>;
    },
  >(
    ix: T,
  ): T => ({
    ...ix,
    accounts: ix.accounts.map((a) => ({ ...a, pubkey: remapAccount(map, a.pubkey) })),
  });
  return {
    ...f,
    build: {
      ...f.build,
      setupInstructions: f.build.setupInstructions.map(remapIx),
      swapInstruction: remapIx(f.build.swapInstruction),
      cleanupInstruction: remapIx(f.build.cleanupInstruction),
    },
  };
};

const devnetWaitStarted = async (engine: ReturnType<typeof createWalletEngine>): Promise<void> => {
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

const createDevnetRpc = (opts: {
  readonly devFixture: JupiterFixture;
  readonly taker: string;
  readonly takerUsdcAta: string;
  readonly sentWires: string[];
  readonly getGenesisHash: () => string;
}) => {
  const { devFixture, taker, takerUsdcAta, sentWires, getGenesisHash } = opts;
  return (method: string, params: ReadonlyArray<unknown>): unknown => {
    if (method === "getGenesisHash") {
      return getGenesisHash();
    }
    if (method === "getAccountInfo") {
      const table = params[0] as string;
      const alt = devFixture.alts[table];
      return alt === undefined ? { value: null } : { value: alt.value };
    }
    if (method === "getMultipleAccounts") {
      const addrs = (params[0] as ReadonlyArray<string>) ?? [];
      return {
        value: addrs.map((a) =>
          devFixture.alts[a] === undefined
            ? a === taker
              ? { lamports: 50_000_000_000, owner: PROGRAM_IDS.system, data: ["", "base64"] }
              : null
            : devFixture.alts[a].value,
        ),
      };
    }
    if (method === "getMinimumBalanceForRentExemption") {
      return 2_039_280;
    }
    if (method === "getLatestBlockhash") {
      return { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100_000 } };
    }
    if (method === "isBlockhashValid") {
      return { context: { slot: 42 }, value: true };
    }
    if (method === "getRecentPrioritizationFees") {
      return [{ prioritizationFee: 0 }];
    }
    if (method === "simulateTransaction") {
      const cfg = params[1] as Record<string, unknown> | undefined;
      const watch = (cfg?.["accounts"] as Record<string, unknown> | undefined)?.["addresses"] as
        | ReadonlyArray<string>
        | undefined;
      const accounts = watch?.map((a) => {
        if (a === taker) {
          return {
            lamports: 50_000_000_000 - 100_001_000,
            owner: PROGRAM_IDS.system,
            data: ["", "base64"],
          };
        }
        if (a === takerUsdcAta) {
          return {
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM,
            data: [tokenAccount(USDC, taker, 8_950_000n), "base64"],
          };
        }
        return null;
      });
      return {
        value: {
          err: null,
          logs: [],
          unitsConsumed: 21_000,
          ...(watch === undefined ? {} : { accounts }),
        },
      };
    }
    if (method === "sendTransaction") {
      sentWires.push(String(params[0]));
      return `sig${"a".repeat(80)}`;
    }
    if (method === "getSignatureStatuses") {
      return { value: [{ confirmationStatus: "finalized", err: null, slot: 42 }] };
    }
    if (method === "getBlockHeight") {
      return 1;
    }
    if (method === "getEpochInfo") {
      return { absoluteSlot: 42, blockHeight: 100 };
    }
    return new Error(`unexpected devnet rpc ${method}`);
  };
};

const createDevnetFetch =
  (gw: (req: Request) => Promise<Response>): typeof globalThis.fetch =>
  async (input, init) => {
    await Promise.resolve();
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === GW) {
      return gw(req);
    }
    const host = new Request(`${GW}/v1/rpc/${SOLANA_DEVNET}`, init);
    host.headers.set(CLIENT_ID_HEADER, "b".repeat(32));
    return gw(host);
  };

const flushUntilFinal = async (
  engine: ReturnType<typeof createWalletEngine>,
  timers: Array<() => unknown>,
): Promise<void> => {
  for (let i = 0; i < 4; i += 1) {
    const batch = timers.splice(0);
    // oxlint-disable-next-line eslint/no-await-in-loop -- flush poll timer ticks in order
    await Promise.all(batch.map((fn) => fn()));
    if (Object.values(engine.transactions.store.getState().txs)[0]?.final === true) {
      break;
    }
  }
};

const makeDevnetEngine = (opts: {
  readonly wallet: Wallet;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly capturedTimers: Array<() => unknown>;
  readonly allowNonProdJupiter?: boolean;
}) =>
  createWalletEngine({
    wallet: opts.wallet,
    verifyEvent: () => true,
    gateway: { url: GW },
    rpc: { [SOLANA_DEVNET]: [HOST] },
    ...(opts.allowNonProdJupiter === undefined
      ? {}
      : { allowNonProdJupiter: opts.allowNonProdJupiter }),
    fetch: opts.fetchImpl,
    publicStore: createMemoryPublicStore(),
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: (n) => new Uint8Array(n).fill(3),
    now: () => 0,
    logger,
    setTimer: (_ms, fn) => {
      opts.capturedTimers.push(fn);
      return () => undefined;
    },
    showCallsStatus: () => undefined,
  });

// @spec WE-SWAP-JUP-TESTNET
it("supports_verified_non_prod_jupiter_route", async () => {
  const { wallet, walletId } = await freshNodeWallet();
  const account: AccountRef = {
    kind: "hd",
    walletId,
    groupIndex: 0,
    template: "solana.bip44-change",
  };
  const derived = await chains(wallet).account({
    walletId,
    groupIndex: 0,
    template: "solana.bip44-change",
    network: SOLANA_DEVNET,
  });
  assert("address" in derived, "missing derived Solana address");
  const { address: taker } = derived;
  const takerUsdcAta = associatedTokenAddress(taker, USDC, TOKEN_PROGRAM);
  const devFixture = remapJupiterFixture(fixture, taker);
  const devBuild: SwapQuoteSolanaResponse = gatewayBuild(devFixture);
  const sentWires: string[] = [];
  let genesisHash = DEVNET_GENESIS;
  const capturedTimers: Array<() => unknown> = [];
  const devnetRpc = createDevnetRpc({
    devFixture,
    taker,
    takerUsdcAta,
    sentWires,
    getGenesisHash: () => genesisHash,
  });
  const gw = createGatewayFixture({
    networks: { served: [SOLANA_DEVNET] },
    swapQuoteSolana: () => devBuild,
    rpc: (_, call) => devnetRpc(call.method, call.params),
  });
  const fetchImpl = createDevnetFetch(gw);
  const devnetQuoteParams = {
    network: SOLANA_DEVNET,
    account,
    sell: "lamports",
    buy: USDC,
    amount: BigInt(devFixture.build.inAmount),
    slippageBps: 50,
  };

  // 1. Happy path: allowNonProdJupiter: true completes quote, review, sign, submit, finalized.
  const devEngine = makeDevnetEngine({
    wallet,
    fetchImpl,
    capturedTimers,
    allowNonProdJupiter: true,
  });
  let validDevQuote: JupiterSwapQuote | undefined;
  try {
    await devnetWaitStarted(devEngine);
    const signSpy = vi.spyOn(devEngine.signers.apis, "sign");
    validDevQuote = (await devEngine.swaps.quote(devnetQuoteParams)) as JupiterSwapQuote;
    expect(validDevQuote).toMatchObject({
      provider: "jupiter",
      network: SOLANA_DEVNET,
      taker,
      networkFees: [{ network: SOLANA_DEVNET, units: 5000n }],
    });
    const pending = await devEngine.requests.prepare({
      method: "solana-swap",
      account,
      network: SOLANA_DEVNET,
      quote: validDevQuote,
      fee: "normal",
    });
    expect(pending.display).toMatchObject({ summary: "swap" });
    const approved = await devEngine.requests.approve(
      pending.id,
      "solana-swap",
      approval(pending, unlock),
    );
    expect(approved.state).toBe("submitted");
    expect(signSpy).toHaveBeenCalledTimes(1);
    expect(sentWires).toHaveLength(1);
    expect(base64.decode(sentWires[0]!)[0]).toBe(1);

    await flushUntilFinal(devEngine, capturedTimers);
    const [tracked] = Object.values(devEngine.transactions.store.getState().txs);
    expect(tracked).toMatchObject({
      state: "confirmed",
      final: true,
      block: { height: 42 },
    });

    // 2. Failure paths with allowNonProdJupiter: true produce zero additional signatures.
    signSpy.mockClear();
    // Unapproved non-production Solana cluster.
    const TESTNET = "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z";
    await expect(devEngine.swaps.quote({ ...devnetQuoteParams, network: TESTNET })).rejects.toThrow(
      ChainError,
    );
    await expect(
      devEngine.requests.prepare({
        method: "solana-swap",
        account,
        network: TESTNET,
        quote: { ...validDevQuote, network: TESTNET },
        fee: "normal",
      }),
    ).rejects.toBeInstanceOf(WalletError);
    // Cross-cluster quote mismatch.
    await expect(
      devEngine.requests.prepare({
        method: "solana-swap",
        account,
        network: SOLANA_DEVNET,
        quote: { ...validDevQuote, network: SOL_NET },
        fee: "normal",
      }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    // Unapproved program ID in quote setup instructions.
    const foreignProgram = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
    await expect(
      devEngine.requests.prepare({
        method: "solana-swap",
        account,
        network: SOLANA_DEVNET,
        quote: {
          ...validDevQuote,
          setup: [{ programId: foreignProgram, accounts: [], data: new Uint8Array() }],
        },
        fee: "normal",
      }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    // Mismatched genesis hash on the Devnet ledger.
    genesisHash = MAINNET_GENESIS;
    await expect(
      devEngine.requests.prepare({
        method: "solana-swap",
        account,
        network: SOLANA_DEVNET,
        quote: validDevQuote,
        fee: "normal",
      }),
    ).rejects.toBeInstanceOf(SolanaClusterBindingError);
    expect(signSpy).not.toHaveBeenCalled();
  } finally {
    await devEngine.destroy();
  }

  // 3. Release mode (omitted and explicit false) refuses Devnet quotes and prepares with zero signs.
  for (const extra of [{}, { allowNonProdJupiter: false }] as const) {
    genesisHash = DEVNET_GENESIS;
    const relEngine = makeDevnetEngine({ wallet, fetchImpl, capturedTimers, ...extra });
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated engine lifecycle per flag
      await devnetWaitStarted(relEngine);
      const signSpy = vi.spyOn(relEngine.signers.apis, "sign");
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated release refusal check
      await expect(relEngine.swaps.quote(devnetQuoteParams)).rejects.toThrow(ChainError);
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated release refusal check
      await expect(
        relEngine.requests.prepare({
          method: "solana-swap",
          account,
          network: SOLANA_DEVNET,
          quote: validDevQuote,
          fee: "normal",
        }),
      ).rejects.toThrow(ChainError);
      expect(signSpy).not.toHaveBeenCalled();
    } finally {
      // oxlint-disable-next-line eslint/no-await-in-loop -- clean shutdown per engine
      await relEngine.destroy();
    }
  }
  await wallet.destroy();
});

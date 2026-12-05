import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { base64 } from "@scure/base";
import { address, getAddressEncoder } from "@solana/kit";
import { describe, expect, it } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { SignRequest } from "@qntx/wallet-chains";
import {
  decodeSolana,
  namedTableAccounts,
  parseCompiledMessage,
  associatedTokenAddress,
} from "@qntx/wallet-chains/solana";
import type { chains } from "@qntx/wallet/chains";

import { createWalletEngine } from "../src/engine.ts";
import { NetworkController } from "../src/networks/controller.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { JupiterSwapQuote } from "../src/swaps/index.ts";
import { assertJupiterFee } from "../src/swaps/jupiter.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import type { AccountRef } from "../src/transactions/route.ts";
import { approval } from "./approval.ts";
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
    cleanupInstruction: unknown;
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

const wireIx = (i: {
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
  data: Uint8Array.from(base64.decode(i.data)),
});

const solQuoteFrom = (
  f: JupiterFixture,
  overrides: Partial<JupiterSwapQuote> = {},
): JupiterSwapQuote => ({
  provider: "jupiter",
  network: SOL_NET,
  taker: PAYER,
  sell: "lamports",
  buy: USDC,
  sellAmount: BigInt(f.build.inAmount),
  buyAmount: BigInt(f.build.outAmount),
  minBuyAmount: BigInt(f.build.otherAmountThreshold),
  setup: f.build.setupInstructions.map(wireIx),
  swap: wireIx(f.build.swapInstruction),
  cleanup: wireIx(f.build.cleanupInstruction as Parameters<typeof wireIx>[0]),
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
        return [];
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

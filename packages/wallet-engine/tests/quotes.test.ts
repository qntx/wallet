/**
 * Gateway quotes are bound to the request: tokens, amounts, destination and the slippage /
 * relay-fee floor are checked before a quote is trusted.
 */
import { describe, expect, it } from "vite-plus/test";

import { ChainError } from "@qntx/wallet-chains";
import { EVM_NATIVE_ASSET } from "@qntx/wallet-chains/evm";
import { SOLANA_NATIVE_ASSET, WSOL_MINT, associatedTokenAddress } from "@qntx/wallet-chains/solana";

import { ZEROX_NATIVE_TOKEN } from "../src/gateway/contract/quotes.ts";
import { fetchBridgeQuote, fetchJupiterQuote, fetchSwapQuote } from "../src/swaps/quote.ts";
import type { AccountRef } from "../src/transactions/route.ts";

const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const FEE_OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
/* Filler accounts for the synthetic route — valid base58 keys that mean nothing. */
const FILLER = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";

/**
 * Route_v2 wire data: discriminator ‖ inAmount ‖ quotedOut ‖ slippage ‖ fee ‖ positiveSlippage ‖
 * empty plan.
 */
const routeV2Data = (terms: {
  readonly inAmount?: bigint;
  readonly quotedOut?: bigint;
  readonly slippageBps?: number;
  readonly platformFeeBps?: number;
  readonly positiveSlippageBps?: number;
}): string => {
  const data = new Uint8Array(34);
  data.set(Uint8Array.from([0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14]));
  const dv = new DataView(data.buffer);
  dv.setBigUint64(8, terms.inAmount ?? 1_000_000n, true);
  dv.setBigUint64(16, terms.quotedOut ?? 2_000_000n, true);
  dv.setUint16(24, terms.slippageBps ?? 50, true);
  dv.setUint16(26, terms.platformFeeBps ?? 0, true);
  dv.setUint16(28, terms.positiveSlippageBps ?? 0, true);
  dv.setUint32(30, 0, true);
  return Buffer.from(data).toString("base64");
};

/** The route_v2 account list: authority, filler, dest, sourceMint, destinationMint, programs… */
const routeV2Accounts = (inputMint: string, outputMint: string, feeAccount?: string) => {
  const meta = (address: string) => ({ address, signer: false, writable: false });
  const accounts = [
    { address: FILLER, signer: true, writable: true },
    meta(FILLER),
    meta(FILLER),
    meta(inputMint),
    meta(outputMint),
    meta(TOKEN_PROGRAM),
    meta(TOKEN_PROGRAM),
    meta(JUPITER_PROGRAM),
    meta(FILLER),
    meta(FILLER),
  ];
  if (feeAccount !== undefined) {
    accounts.push(meta(feeAccount));
  }
  return accounts;
};

const TAKER = "0x4444444444444444444444444444444444444444";
const SELL = "0xa0B86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const BUY = "0x19993B3Cf15c1055063468EB932F5e335A7526ea";
const WRONG = "0x1111111111111111111111111111111111111111";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT_OTHER = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const ACCOUNT: AccountRef = {
  kind: "hd",
  walletId: "w",
  groupIndex: 0,
  template: "evm.bip44",
};

const deps = (body: unknown, calls?: { n: number }) => ({
  fetch: (async () => {
    await Promise.resolve();
    if (calls !== undefined) {
      calls.n += 1;
    }
    return Response.json(body);
  }) as typeof globalThis.fetch,
  gateway: {
    url: "https://gw.test",
    clientIds: { evm: "i", solana: "i", bitcoin: "i", tron: "i", service: "i" },
  },
  address: async () => {
    await Promise.resolve();
    return TAKER;
  },
  now: () => 0,
  solanaRpc: {
    call: async () => {
      await Promise.resolve();
      return { value: [null, null, null, null] };
    },
  },
  jupiterFee: undefined,
});

const zeroXBody = (over: Record<string, unknown> = {}) => ({
  liquidity: true,
  provider: "0x",
  sellToken: SELL,
  buyToken: BUY,
  sellAmount: "1000000",
  buyAmount: "2000000",
  minBuyAmount: "1990000",
  allowanceTarget: null,
  transaction: { to: BUY, data: "0x", value: "0", gas: null },
  fees: { integrator: null, zeroEx: null },
  blockNumber: "1",
  ...over,
});

const swapParams = {
  account: ACCOUNT,
  network: "eip155:1",
  sell: SELL,
  buy: BUY,
  amount: 1_000_000n,
  slippageBps: 50,
};

const jupiterBody = (over: Record<string, unknown> = {}) => {
  const inputMint = typeof over["inputMint"] === "string" ? over["inputMint"] : MINT;
  const outputMint = typeof over["outputMint"] === "string" ? over["outputMint"] : MINT_OTHER;
  return {
    liquidity: true,
    provider: "jupiter",
    inputMint,
    outputMint,
    inAmount: "1000000",
    outAmount: "2000000",
    otherAmountThreshold: "1990000",
    slippageBps: 50,
    setup: [],
    swap: {
      programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
      accounts: routeV2Accounts(inputMint, outputMint),
      data: routeV2Data({}),
    },
    cleanup: null,
    lookupTables: [],
    ...over,
  };
};

const solParams = {
  account: ACCOUNT,
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  sell: MINT,
  buy: MINT_OTHER,
  amount: 1_000_000n,
  slippageBps: 50,
};

const bridgeBody = (over: Record<string, unknown> = {}) => ({
  liquidity: true,
  provider: "across",
  inputToken: SELL,
  outputToken: BUY,
  inputAmount: "1000000",
  outputAmount: "990000",
  destinationNetwork: "eip155:8453",
  quoteTimestamp: 1,
  fillDeadline: 2,
  exclusiveRelayer: TAKER,
  exclusivityParameter: 0,
  spokePool: BUY,
  limits: { minDeposit: "1", maxDeposit: "999999999" },
  ...over,
});

const bridgeParams = {
  account: ACCOUNT,
  network: "eip155:1",
  destinationNetwork: "eip155:8453",
  inputToken: SELL,
  outputToken: BUY,
  amount: 1_000_000n,
  maxFeeBps: 100,
};

describe("0x quote binding", () => {
  it("accepts a quote matching the request", async () => {
    const q = await fetchSwapQuote(deps(zeroXBody()), swapParams);
    expect(q?.provider).toBe("0x");
    expect(q?.sellAmount).toBe(1_000_000n);
    expect(q?.minBuyAmount).toBe(1_990_000n);
  });

  it.each([
    ["sell token", { sellToken: WRONG }],
    ["buy token", { buyToken: WRONG }],
    ["sell amount", { sellAmount: "1000001" }],
    ["minimum", { minBuyAmount: "1989999" }],
  ])("rejects a quote whose %s differs", async (_what, over) => {
    await expect(fetchSwapQuote(deps(zeroXBody(over)), swapParams)).rejects.toThrow(ChainError);
  });

  it("accepts a minimum exactly at the slippage floor", async () => {
    const q = await fetchSwapQuote(deps(zeroXBody({ minBuyAmount: "1990000" })), swapParams);
    expect(q).toBeDefined();
  });

  it("maps the native sentinel back to the native asset id", async () => {
    const q = await fetchSwapQuote(deps(zeroXBody({ sellToken: ZEROX_NATIVE_TOKEN })), {
      ...swapParams,
      sell: EVM_NATIVE_ASSET,
    });
    expect(q?.sell).toBe(EVM_NATIVE_ASSET);
  });

  it("returns undefined when the route has no liquidity", async () => {
    await expect(fetchSwapQuote(deps({ liquidity: false }), swapParams)).resolves.toBeUndefined();
  });
});

describe("jupiter quote binding", () => {
  it("accepts a quote matching the request", async () => {
    const q = await fetchJupiterQuote(deps(jupiterBody()), solParams);
    expect(q?.provider).toBe("jupiter");
    expect(q?.minBuyAmount).toBe(1_990_000n);
  });

  it.each([
    ["sell token", { inputMint: MINT_OTHER }, { sell: SELL }],
    ["sell amount", { inAmount: "1000001" }, {}],
    ["minimum", { otherAmountThreshold: "1989999" }, {}],
  ])("rejects a quote whose %s differs", async (_what, over, params) => {
    await expect(
      fetchJupiterQuote(deps(jupiterBody(over)), { ...solParams, ...params }),
    ).rejects.toThrow(ChainError);
  });

  it("maps the wrapped-SOL mint to the native asset id", async () => {
    const q = await fetchJupiterQuote(deps(jupiterBody({ inputMint: WSOL_MINT })), {
      ...solParams,
      sell: SOLANA_NATIVE_ASSET,
    });
    expect(q?.sell).toBe(SOLANA_NATIVE_ASSET);
  });

  it("returns undefined when the route has no liquidity", async () => {
    await expect(fetchJupiterQuote(deps({ liquidity: false }), solParams)).resolves.toBeUndefined();
  });
});

describe("jupiter platform fee", () => {
  const FEE_CONFIG = { bps: 50, owner: FEE_OWNER };
  const ataBuy = associatedTokenAddress(FEE_OWNER, MINT_OTHER, TOKEN_PROGRAM);
  const ataBuy2022 = associatedTokenAddress(FEE_OWNER, MINT_OTHER, TOKEN_2022_PROGRAM);
  const ataSell = associatedTokenAddress(FEE_OWNER, MINT, TOKEN_PROGRAM);
  const ataSell2022 = associatedTokenAddress(FEE_OWNER, MINT, TOKEN_2022_PROGRAM);
  /** Candidate order: buy×Token, buy×Token-2022, sell×Token, sell×Token-2022. */
  const candidates = [ataBuy, ataBuy2022, ataSell, ataSell2022];

  /** A SolanaRpc stub answering getMultipleAccounts from the owner map (null = missing). */
  const rpcStub = (owners: Readonly<Record<string, string>>) => ({
    call: async (method: string, params: unknown[]) => {
      await Promise.resolve();
      if (method !== "getMultipleAccounts") {
        throw new Error(`unexpected rpc ${method}`);
      }
      const addrs = params[0] as ReadonlyArray<string>;
      return {
        value: addrs.map((a) =>
          owners[a] === undefined
            ? null
            : { owner: owners[a], lamports: 2_039_280, data: ["", "base64"] },
        ),
      };
    },
  });

  const feeDeps = (
    body: unknown,
    owners: Readonly<Record<string, string>>,
    captured?: { url: string },
  ) => ({
    fetch: (async (input: string | Request | URL) => {
      await Promise.resolve();
      if (captured !== undefined) {
        captured.url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      }
      return Response.json(body);
    }) as typeof globalThis.fetch,
    gateway: {
      url: "https://gw.test",
      clientIds: { evm: "i", solana: "i", bitcoin: "i", tron: "i", service: "i" },
    },
    address: async () => {
      await Promise.resolve();
      return TAKER;
    },
    now: () => 0,
    solanaRpc: rpcStub(owners),
    jupiterFee: FEE_CONFIG,
  });

  /** A /build answer whose swap charges `bps` into `feeAccount` — or none when both are absent. */
  const feeBody = (terms: {
    readonly bps?: number;
    readonly feeAccount?: string;
    readonly positiveSlippageBps?: number;
  }): Record<string, unknown> => {
    const bps = terms.bps ?? 0;
    return jupiterBody({
      swap: {
        programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
        accounts: routeV2Accounts(MINT, MINT_OTHER, bps > 0 ? terms.feeAccount : undefined),
        data: routeV2Data({
          platformFeeBps: bps,
          ...(terms.positiveSlippageBps === undefined
            ? {}
            : { positiveSlippageBps: terms.positiveSlippageBps }),
        }),
      },
    });
  };

  it("quotes a buy-side fee: params sent, fees.platform carries the buy token amount", async () => {
    const captured = { url: "" };
    const q = await fetchJupiterQuote(
      feeDeps(feeBody({ bps: 50, feeAccount: ataBuy }), { [ataBuy]: TOKEN_PROGRAM }, captured),
      solParams,
    );
    const url = new URL(captured.url);
    expect(url.searchParams.get("platformFeeBps")).toBe("50");
    expect(url.searchParams.get("feeAccount")).toBe(ataBuy);
    expect(q?.fees.platform).toStrictEqual({
      token: MINT_OTHER,
      amount: (2_000_000n * 50n) / 9950n,
      bps: 50,
      account: ataBuy,
    });
  });

  it("falls back to a sell-side ATA when no buy-side one exists", async () => {
    const captured = { url: "" };
    const q = await fetchJupiterQuote(
      feeDeps(feeBody({ bps: 50, feeAccount: ataSell }), { [ataSell]: TOKEN_PROGRAM }, captured),
      solParams,
    );
    expect(new URL(captured.url).searchParams.get("feeAccount")).toBe(ataSell);
    expect(q?.fees.platform).toStrictEqual({
      token: MINT,
      amount: (1_000_000n * 50n) / 10_000n,
      bps: 50,
      account: ataSell,
    });
  });

  it("picks the Token-2022 candidate when only it exists", async () => {
    const captured = { url: "" };
    const q = await fetchJupiterQuote(
      feeDeps(
        feeBody({ bps: 50, feeAccount: ataBuy2022 }),
        { [ataBuy2022]: TOKEN_2022_PROGRAM },
        captured,
      ),
      solParams,
    );
    expect(new URL(captured.url).searchParams.get("feeAccount")).toBe(ataBuy2022);
    expect(q?.fees.platform?.account).toBe(ataBuy2022);
  });

  it("ignores an account owned by the wrong token program", async () => {
    const captured = { url: "" };
    /* The buy×Token ATA exists on paper but its owner is Token-2022 — not a valid candidate. */
    const q = await fetchJupiterQuote(
      feeDeps(
        feeBody({ bps: 50, feeAccount: ataSell }),
        { [ataBuy]: TOKEN_2022_PROGRAM, [ataSell]: TOKEN_PROGRAM },
        captured,
      ),
      solParams,
    );
    expect(new URL(captured.url).searchParams.get("feeAccount")).toBe(ataSell);
    expect(q?.fees.platform?.account).toBe(ataSell);
  });

  it("skips the fee when no candidate exists: no params sent, no platform fee", async () => {
    const captured = { url: "" };
    const q = await fetchJupiterQuote(feeDeps(feeBody({}), {}, captured), solParams);
    const url = new URL(captured.url);
    expect(url.searchParams.get("platformFeeBps")).toBeNull();
    expect(url.searchParams.get("feeAccount")).toBeNull();
    expect(q?.fees.platform).toBeUndefined();
  });

  it("without a configured jupiterFee no fee params are sent", async () => {
    const captured = { url: "" };
    const d = feeDeps(feeBody({}), { [ataBuy]: TOKEN_PROGRAM }, captured);
    const q = await fetchJupiterQuote({ ...d, jupiterFee: undefined }, solParams);
    expect(new URL(captured.url).searchParams.get("platformFeeBps")).toBeNull();
    expect(q?.fees.platform).toBeUndefined();
  });

  it("refuses a fee added when none was requested", async () => {
    await expect(
      fetchJupiterQuote(feeDeps(feeBody({ bps: 50, feeAccount: ataBuy }), {}), solParams),
    ).rejects.toThrow(/platform fee/);
  });

  it("refuses a fee added when the engine has no jupiterFee", async () => {
    const d = feeDeps(feeBody({ bps: 50, feeAccount: ataBuy }), { [ataBuy]: TOKEN_PROGRAM });
    await expect(fetchJupiterQuote({ ...d, jupiterFee: undefined }, solParams)).rejects.toThrow(
      /platform fee/,
    );
  });

  it("refuses a higher fee bps than requested", async () => {
    await expect(
      fetchJupiterQuote(
        feeDeps(feeBody({ bps: 51, feeAccount: ataBuy }), { [ataBuy]: TOKEN_PROGRAM }),
        solParams,
      ),
    ).rejects.toThrow(/platform fee/);
  });

  it("refuses the same bps paid into an attacker's account of the same mint", async () => {
    const attacker = associatedTokenAddress(FILLER, MINT_OTHER, TOKEN_PROGRAM);
    await expect(
      fetchJupiterQuote(
        feeDeps(feeBody({ bps: 50, feeAccount: attacker }), { [ataBuy]: TOKEN_PROGRAM }),
        solParams,
      ),
    ).rejects.toThrow(/platform fee/);
  });

  it("refuses a dropped fee when one was requested", async () => {
    await expect(
      fetchJupiterQuote(feeDeps(feeBody({}), { [ataBuy]: TOKEN_PROGRAM }), solParams),
    ).rejects.toThrow(/platform fee/);
  });

  it("refuses a swap with positive slippage set", async () => {
    await expect(
      fetchJupiterQuote(
        feeDeps(feeBody({ bps: 50, feeAccount: ataBuy, positiveSlippageBps: 1 }), {
          [ataBuy]: TOKEN_PROGRAM,
        }),
        solParams,
      ),
    ).rejects.toThrow(/not recognised/);
  });

  it("refuses an unrecognised swap instruction", async () => {
    await expect(
      fetchJupiterQuote(
        feeDeps(
          jupiterBody({
            swap: {
              programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
              accounts: routeV2Accounts(MINT, MINT_OTHER),
              data: "AA==",
            },
          }),
          {},
        ),
        solParams,
      ),
    ).rejects.toThrow(/not recognised/);
  });

  it("refuses decoded mints that differ from the request", async () => {
    await expect(
      fetchJupiterQuote(
        feeDeps(
          jupiterBody({
            swap: {
              programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
              accounts: routeV2Accounts(MINT_OTHER, MINT),
              data: routeV2Data({}),
            },
          }),
          {},
        ),
        solParams,
      ),
    ).rejects.toThrow(/mint/);
  });

  it("candidate derivation is the owner's ATA of each mint", () => {
    /* The candidates are exactly the four ATAs — a guard against a derivation drift. */
    for (const ata of candidates) {
      expect(ata).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    }
    expect(new Set(candidates).size).toBe(4);
  });
});

describe("across bridge quote binding", () => {
  it("accepts a quote matching the request", async () => {
    const q = await fetchBridgeQuote(deps(bridgeBody()), bridgeParams);
    expect(q?.provider).toBe("across");
    expect(q?.outputAmount).toBe(990_000n);
  });

  it.each([
    ["output token", { outputToken: WRONG }],
    ["input amount", { inputAmount: "1000001" }],
    ["destination network", { destinationNetwork: "eip155:137" }],
    ["output amount", { outputAmount: "989999" }],
  ])("rejects a quote whose %s differs", async (_what, over) => {
    await expect(fetchBridgeQuote(deps(bridgeBody(over)), bridgeParams)).rejects.toThrow(
      ChainError,
    );
  });

  it("accepts an output exactly at the fee floor", async () => {
    const q = await fetchBridgeQuote(deps(bridgeBody({ outputAmount: "990000" })), bridgeParams);
    expect(q).toBeDefined();
  });

  it.each([[-1], [10_001], [1.5]])("rejects maxFeeBps %s before any fetch", async (bps) => {
    const calls = { n: 0 };
    await expect(
      fetchBridgeQuote(deps(bridgeBody(), calls), { ...bridgeParams, maxFeeBps: bps }),
    ).rejects.toThrow(ChainError);
    expect(calls.n).toBe(0);
  });

  it("returns undefined when the route has no liquidity", async () => {
    await expect(
      fetchBridgeQuote(deps({ liquidity: false }), bridgeParams),
    ).resolves.toBeUndefined();
  });
});

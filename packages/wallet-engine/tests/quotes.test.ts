/**
 * Gateway quotes are bound to the request: tokens, amounts, destination and the slippage /
 * relay-fee floor are checked before a quote is trusted.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
} from "viem";
import { describe, expect, it } from "vite-plus/test";

import { ChainError } from "@qntx/wallet-chains";
import { EVM_NATIVE_ASSET } from "@qntx/wallet-chains/evm";
import { SOLANA_NATIVE_ASSET, WSOL_MINT, associatedTokenAddress } from "@qntx/wallet-chains/solana";

import { fetchBridgeQuote, fetchJupiterQuote, fetchSwapQuote } from "../src/swaps/quote.ts";
import type { AccountRef } from "../src/transactions/route.ts";

type ZeroExFixture = {
  readonly sellToken: string;
  readonly buyToken: string;
  readonly sellAmount: string;
  readonly buyAmount: string;
  readonly minBuyAmount: string;
  readonly transaction: { readonly to: string; readonly data: string; readonly value: string };
  readonly fees: {
    readonly integrator: { readonly token: string; readonly amount: string } | null;
    readonly zeroEx: { readonly token: string; readonly amount: string } | null;
  };
};

const loadFixture = (name: string): ZeroExFixture =>
  JSON.parse(readFileSync(resolve(import.meta.dirname, `fixtures/${name}`), "utf8")) as never;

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

const deps = (
  body: unknown,
  calls?: { n: number },
  zeroxFee?: { bps: number; recipient: string },
) => ({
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
  zeroxFee,
});

/* zerox-quote-collector.json — a gateway response reconstructed around the real calldata of
   vectors/chains/evm-zerox-fee.json's "0x fee only" vector: no integrator payout, so it exercises
   the plain binding with no fee configuration. */
const collectorFixture = loadFixture("zerox-quote-collector.json");
const sellFixture = loadFixture("zerox-quote-sell.json");
const buyFixture = loadFixture("zerox-quote-buy.json");
const nativeBuyFixture = loadFixture("zerox-quote-native-buy.json");

const zeroXBody = (over: Record<string, unknown> = {}) => ({
  ...structuredClone(collectorFixture),
  ...over,
});

const COLLECTOR_SELL = collectorFixture.sellToken;
const COLLECTOR_BUY = collectorFixture.buyToken;

const swapParams = {
  account: ACCOUNT,
  network: "eip155:1",
  sell: COLLECTOR_SELL,
  buy: COLLECTOR_BUY,
  amount: BigInt(collectorFixture.sellAmount),
  slippageBps: 100,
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
    expect(q?.sellAmount).toBe(BigInt(collectorFixture.sellAmount));
    expect(q?.minBuyAmount).toBe(BigInt(collectorFixture.minBuyAmount));
  });

  it.each([
    ["sell token", { sellToken: WRONG }],
    ["buy token", { buyToken: WRONG }],
    ["sell amount", { sellAmount: "107000000000000000001" }],
    ["minimum", { minBuyAmount: "1" }],
  ])("rejects a quote whose %s differs", async (_what, over) => {
    await expect(fetchSwapQuote(deps(zeroXBody(over)), swapParams)).rejects.toThrow(ChainError);
  });

  it("accepts a minimum exactly at the slippage floor", async () => {
    const buyAmount = BigInt(collectorFixture.buyAmount);
    const floor = (buyAmount * 9900n) / 10_000n;
    const q = await fetchSwapQuote(
      deps(zeroXBody({ minBuyAmount: floor.toString(10) })),
      swapParams,
    );
    expect(q).toBeDefined();
  });

  it("maps the native sentinel back to the native asset id", async () => {
    /* The buy fixture is a native sell: sellToken is the sentinel, value is the sell amount. */
    const q = await fetchSwapQuote(
      deps(structuredClone(buyFixture), undefined, {
        bps: 95,
        recipient: "0x5aafc1f252d544f744d17a4e734afd6efc47ede4",
      }),
      {
        ...swapParams,
        sell: EVM_NATIVE_ASSET,
        buy: buyFixture.buyToken,
        amount: BigInt(buyFixture.sellAmount),
      },
    );
    expect(q?.sell).toBe(EVM_NATIVE_ASSET);
  });

  it("returns undefined when the route has no liquidity", async () => {
    await expect(fetchSwapQuote(deps({ liquidity: false }), swapParams)).resolves.toBeUndefined();
  });
});

/* ---------------------------------------------------------------------------
 * 0x integrator fee: quote-time binding against real re-encoded calldata.
 * ------------------------------------------------------------------------ */

const EXEC_ABI = [
  {
    type: "function",
    name: "exec",
    stateMutability: "payable",
    inputs: [
      { name: "operator", type: "address" },
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "target", type: "address" },
      { name: "data", type: "bytes" },
    ],
    outputs: [],
  },
] as const;
const EXECUTE_ABI = [
  {
    type: "function",
    name: "execute",
    stateMutability: "payable",
    inputs: [
      {
        name: "slippage",
        type: "tuple",
        components: [
          { name: "recipient", type: "address" },
          { name: "buyToken", type: "address" },
          { name: "minAmountOut", type: "uint256" },
        ],
      },
      { name: "actions", type: "bytes[]" },
      { name: "zid", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;
const BASIC_PARAMS = [
  { type: "address" },
  { type: "uint256" },
  { type: "address" },
  { type: "uint256" },
  { type: "bytes" },
] as const;

// oxlint-disable vitest/no-conditional-in-test -- the hostile-calldata builders throw on a missing payout, an inherent narrowing guard

/** Disassembles a fixture's exec calldata into its parts for re-encoding (suffix preserved). */
const dissectExec = (data: string) => {
  const exec = decodeFunctionData({ abi: EXEC_ABI, data: data as `0x${string}` });
  const [operator, token, amount, target, inner] = exec.args as any;
  const execute = decodeFunctionData({ abi: EXECUTE_ABI, data: inner });
  const [slippage, actions, zid] = execute.args as any;
  const canonical = encodeFunctionData({
    abi: EXEC_ABI,
    args: [
      operator,
      token,
      amount,
      target,
      encodeFunctionData({ abi: EXECUTE_ABI, args: [slippage, actions, zid] }),
    ],
  });
  const suffix = data.toLowerCase().startsWith(canonical.toLowerCase())
    ? data.slice(canonical.length)
    : "";
  return { operator, token, amount, target, slippage, actions: [...actions], zid, suffix };
};

const assembleExec = (parts: ReturnType<typeof dissectExec>): string => {
  const inner = encodeFunctionData({
    abi: EXECUTE_ABI,
    args: [parts.slippage, parts.actions, parts.zid],
  });
  return `${encodeFunctionData({
    abi: EXEC_ABI,
    args: [parts.operator, parts.token, parts.amount, parts.target, inner],
  })}${parts.suffix}`;
};

/** The indices of the exact-shape ERC-20 payout actions (sellToken == pool, transfer calldata). */
const payoutIndices = (actions: ReadonlyArray<`0x${string}`>): number[] =>
  actions.flatMap((a, i) => {
    if (!a.toLowerCase().startsWith("0x38c9c147") && !a.toLowerCase().startsWith("0xa9354553")) {
      return [];
    }
    const [sellToken, , pool, , data] = decodeAbiParameters(
      BASIC_PARAMS as any,
      `0x${a.slice(10)}`,
    ) as any;
    return (sellToken as string).toLowerCase() === (pool as string).toLowerCase() &&
      (data as string).toLowerCase().startsWith("0xa9059cbb")
      ? [i]
      : [];
  });

const reencodeBasicAction = (
  action: `0x${string}`,
  mutate: (args: [string, bigint, string, bigint, `0x${string}`]) => void,
): `0x${string}` => {
  const args = decodeAbiParameters(BASIC_PARAMS as any, `0x${action.slice(10)}`) as any;
  mutate(args);
  return `${action.slice(0, 10)}${encodeAbiParameters(BASIC_PARAMS as any, args).slice(2)}` as `0x${string}`;
};

/** Rebuilds the fixture body with its transaction calldata re-encoded through `mutate`. */
const mutateCalldata = (
  fixture: ZeroExFixture,
  mutate: (parts: ReturnType<typeof dissectExec>) => void,
): ZeroExFixture => {
  const body = structuredClone(fixture) as any;
  const parts = dissectExec(body.transaction.data);
  mutate(parts);
  body.transaction.data = assembleExec(parts);
  return body;
};

/** A minimal exact-shape payout action (BASIC, token == pool, transfer data). */
const makePayoutAction = (token: string, recipient: string, ppm: bigint): `0x${string}` => {
  const transfer = `0xa9059cbb${recipient.slice(2).padStart(64, "0")}${"0".repeat(64)}`;
  return `0x38c9c147${encodeAbiParameters(BASIC_PARAMS as any, [
    token,
    ppm,
    token,
    36n,
    transfer,
  ]).slice(2)}` as `0x${string}`;
};

const wrapSelectAction = (actions: Array<`0x${string}`>, token: string): `0x${string}` =>
  `0x42032aef${encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "uint256[]" }, { type: "bytes[][]" }] as any,
    [100000n, token, [1n], [actions]],
  ).slice(2)}` as `0x${string}`;

const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const INTEGRATOR_SELL = "0xc2d921da88d3d5e718cf97aa9afb5b35d821918c";
const INTEGRATOR_SELL_CHECKSUMMED = "0xc2D921DA88D3D5E718CF97aA9aFB5B35D821918C";
const TAKER_SELL = "0x3f46f89b84049781afd353db4584ee4baec2ecbc";

const sellParams = {
  account: ACCOUNT,
  network: "eip155:1",
  sell: USDT,
  buy: EVM_NATIVE_ASSET,
  amount: BigInt(sellFixture.sellAmount),
  slippageBps: 100,
};
const sellConfig = { bps: 50, recipient: INTEGRATOR_SELL };

const sellDeps = (
  body: unknown,
  config: { bps: number; recipient: string } | undefined,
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
    return TAKER_SELL;
  },
  now: () => 0,
  solanaRpc: {
    call: async () => {
      await Promise.resolve();
      return { value: [] };
    },
  },
  jupiterFee: undefined,
  zeroxFee: config,
});

describe("0x integrator fee", () => {
  it("accepts the sell-side fee fixture: fees.integrator carries the decoded terms", async () => {
    const captured = { url: "" };
    const q = await fetchSwapQuote(
      sellDeps(structuredClone(sellFixture), sellConfig, captured),
      sellParams,
    );
    expect(q?.provider).toBe("0x");
    expect((q as { fees: { integrator?: unknown } } | undefined)?.fees.integrator).toStrictEqual({
      token: USDT,
      amount: 12500n,
      bps: 50,
      recipient: INTEGRATOR_SELL_CHECKSUMMED,
    });
    const url = new URL(captured.url);
    expect(url.searchParams.get("swapFeeBps")).toBe("50");
    expect(url.searchParams.get("swapFeeRecipient")).toBe(INTEGRATOR_SELL);
  });

  it("accepts the buy-side fee fixture (95 bps in the buy token)", async () => {
    const q = await fetchSwapQuote(
      sellDeps(structuredClone(buyFixture), {
        bps: 95,
        recipient: "0x5aafc1f252d544f744d17a4e734afd6efc47ede4",
      }),
      {
        ...sellParams,
        sell: EVM_NATIVE_ASSET,
        buy: buyFixture.buyToken,
        amount: BigInt(buyFixture.sellAmount),
      },
    );
    const qx = q as { fees: { integrator?: { bps: number; token: string } } } | undefined;
    expect(qx?.fees.integrator?.bps).toBe(95);
    expect(qx?.fees.integrator?.token).toBe(buyFixture.buyToken);
  });

  it("accepts the native buy-side fee fixture: the fee token is the native asset id", async () => {
    const q = await fetchSwapQuote(
      sellDeps(structuredClone(nativeBuyFixture), {
        bps: 85,
        recipient: "0x7d8eb200c45c273e3bef1bc55c09f76805158e96",
      }),
      {
        ...sellParams,
        sell: nativeBuyFixture.sellToken,
        buy: EVM_NATIVE_ASSET,
        amount: BigInt(nativeBuyFixture.sellAmount),
      },
    );
    const qn = q as { fees: { integrator?: { bps: number; token: string } } } | undefined;
    expect(qn?.fees.integrator?.token).toBe(EVM_NATIVE_ASSET);
    expect(qn?.fees.integrator?.bps).toBe(85);
  });

  it("accepts the 0x-fee-only fixture with no configuration: no integrator fee", async () => {
    const captured = { url: "" };
    const q = await fetchSwapQuote(
      sellDeps(structuredClone(collectorFixture), undefined, captured),
      {
        ...sellParams,
        sell: collectorFixture.sellToken,
        buy: collectorFixture.buyToken,
        amount: BigInt(collectorFixture.sellAmount),
      },
    );
    const qc = q as { fees: { integrator?: unknown; zeroEx?: unknown } } | undefined;
    expect(qc?.fees.integrator).toBeUndefined();
    expect(qc?.fees.zeroEx).toBeDefined();
    const url = new URL(captured.url);
    expect(url.searchParams.get("swapFeeBps")).toBeNull();
    expect(url.searchParams.get("swapFeeRecipient")).toBeNull();
  });

  it("refuses a payout to a recipient other than the configured one", async () => {
    const body = mutateCalldata(sellFixture, (parts) => {
      const [i] = payoutIndices(parts.actions);
      if (i === undefined) {
        throw new Error("no payout");
      }
      parts.actions[i] = reencodeBasicAction(parts.actions[i] as `0x${string}`, (args) => {
        args[4] = `0xa9059cbb${WRONG.slice(2).padStart(64, "0")}${"0".repeat(64)}` as `0x${string}`;
      });
    });
    await expect(fetchSwapQuote(sellDeps(body, sellConfig), sellParams)).rejects.toThrow(
      /not the configured one/,
    );
  });

  it("refuses a payout at a higher ppm than configured", async () => {
    const body = mutateCalldata(sellFixture, (parts) => {
      const [i] = payoutIndices(parts.actions);
      if (i === undefined) {
        throw new Error("no payout");
      }
      parts.actions[i] = reencodeBasicAction(parts.actions[i] as `0x${string}`, (args) => {
        args[1] = 5100n;
      });
    });
    await expect(fetchSwapQuote(sellDeps(body, sellConfig), sellParams)).rejects.toThrow(
      /not the configured one/,
    );
  });

  it("refuses a second integrator payout", async () => {
    const body = mutateCalldata(sellFixture, (parts) => {
      parts.actions.push(makePayoutAction(USDT, WRONG, 100n));
    });
    await expect(fetchSwapQuote(sellDeps(body, sellConfig), sellParams)).rejects.toThrow(
      /more than one integrator fee/,
    );
  });

  it("refuses the fee-free collector fixture when a fee is configured", async () => {
    await expect(
      fetchSwapQuote(sellDeps(structuredClone(collectorFixture), sellConfig), {
        ...sellParams,
        sell: collectorFixture.sellToken,
        buy: collectorFixture.buyToken,
        amount: BigInt(collectorFixture.sellAmount),
      }),
    ).rejects.toThrow(/drops the configured integrator fee/);
  });

  it("refuses a fee-bearing calldata when no fee is configured", async () => {
    await expect(
      fetchSwapQuote(sellDeps(structuredClone(sellFixture), undefined), sellParams),
    ).rejects.toThrow(/none is configured/);
  });

  it("refuses a response whose fees.integrator is null while the calldata charges one", async () => {
    const body = structuredClone(sellFixture) as any;
    body.fees.integrator = null;
    await expect(fetchSwapQuote(sellDeps(body, sellConfig), sellParams)).rejects.toThrow(
      /hides the integrator fee/,
    );
  });

  it("refuses a response whose fees.integrator is set while the calldata charges none", async () => {
    const body = structuredClone(collectorFixture) as any;
    body.fees.integrator = { token: collectorFixture.buyToken, amount: "1" };
    await expect(
      fetchSwapQuote(sellDeps(body, undefined), {
        ...sellParams,
        sell: collectorFixture.sellToken,
        buy: collectorFixture.buyToken,
        amount: BigInt(collectorFixture.sellAmount),
      }),
    ).rejects.toThrow(/does not charge/);
  });

  it("refuses a response whose integrator token differs from the calldata's payout token", async () => {
    const body = structuredClone(sellFixture) as any;
    body.fees.integrator = { token: sellFixture.buyToken, amount: "12500" };
    await expect(fetchSwapQuote(sellDeps(body, sellConfig), sellParams)).rejects.toThrow(
      /token does not match/,
    );
  });

  it("refuses a payout in a token that is neither swapped token", async () => {
    const thirdToken = "0x2222222222222222222222222222222222222222";
    const body = mutateCalldata(sellFixture, (parts) => {
      const [i] = payoutIndices(parts.actions);
      if (i === undefined) {
        throw new Error("no payout");
      }
      parts.actions[i] = reencodeBasicAction(parts.actions[i] as `0x${string}`, (args) => {
        args[0] = thirdToken;
        args[2] = thirdToken;
      });
    }) as any;
    body.fees.integrator = { token: thirdToken, amount: "12500" };
    await expect(fetchSwapQuote(sellDeps(body, sellConfig), sellParams)).rejects.toThrow(
      /neither swapped token/,
    );
  });

  it("refuses a payout moved inside a SELECT candidate", async () => {
    const body = mutateCalldata(sellFixture, (parts) => {
      const [i] = payoutIndices(parts.actions);
      if (i === undefined) {
        throw new Error("no payout");
      }
      const payout = parts.actions[i] as `0x${string}`;
      parts.actions = parts.actions.filter((_, j) => j !== i);
      parts.actions.push(wrapSelectAction([payout], USDT));
    });
    await expect(fetchSwapQuote(sellDeps(body, sellConfig), sellParams)).rejects.toThrow(
      /not a recognised 0x swap/,
    );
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

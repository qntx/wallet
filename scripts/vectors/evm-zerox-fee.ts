/// <reference types="node" />
/* oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-restricted-types -- RPC and trace payloads are untyped, and null-ness is part of the wire shape */
// oxlint-disable eslint/no-await-in-loop -- requests are sequential and throttled by design
/**
 * Regenerates vectors/chains/evm-zerox-fee.json: real landed mainnet/BSC 0x AllowanceHolder swaps
 * whose Settler actions carry fee payouts (the integrator's and 0x's own), as decoder fixtures for
 * `decodeZeroX`'s settlerFees terms.
 *
 * The oracle is the public keyless RPC (https://eth.drpc.org, https://bsc.drpc.org): each hash is
 * re-fetched with eth_getTransactionByHash and traced with debug_traceTransaction's callTracer.
 * `expected` is derived only from the chain data, never from the wallet's decoder: the actions are
 * decoded from the raw calldata with viem, the exact-shape payouts are read off the raw scalars,
 * and every payout must be confirmed by the trace — a call from the Settler to the token with
 * `transfer(recipient, amount > 0)`, or a value call from the Settler to the recipient — which also
 * records the executed amounts (`trace.fees`) and the amount the Settler delivered to the slippage
 * recipient (`trace.delivered`, for the engine fixtures). The script fails when any payout is
 * unconfirmed or the Settler's nonce is below the ppm floor.
 *
 * Run from the repo root: bun scripts/vectors/evm-zerox-fee.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { decodeAbiParameters, decodeFunctionData, getAddress, keccak256 } from "viem";

const CACHE = "vectors/.cache/evm-zerox-fee";
mkdirSync(CACHE, { recursive: true });

/**
 * Fetches with a disk cache: the chain data is immutable, so a re-run after a rate limit only
 * fetches what it is missing.
 */
const rpcCached = async (url: string, method: string, params: unknown): Promise<unknown> => {
  const key = `${CACHE}/${method}-${JSON.stringify(params)
    .replaceAll(/[^0-9a-zA-Z]/g, "")
    .slice(0, 80)}.json`;
  if (existsSync(key)) {
    return JSON.parse(readFileSync(key, "utf8")) as unknown;
  }
  let last: unknown;
  for (const one of url.split(" ")) {
    try {
      const result = await rpc(one, method, params);
      if (result !== undefined) {
        writeFileSync(key, JSON.stringify(result));
        return result;
      }
    } catch (error) {
      last = error;
    }
  }
  throw last instanceof Error ? last : new Error("every endpoint failed");
};

const OUT = "vectors/chains/evm-zerox-fee.json";

/* bsc.drpc.org answers the keyless BSC trace only intermittently ("transaction not found" on
 * most nodes); the NodeReal public endpoint serves it, so chain 56 tries both in order. */
const RPCS: Readonly<Record<number, ReadonlyArray<string>>> = {
  1: ["https://eth.drpc.org"],
  56: [
    "https://bsc.drpc.org",
    "https://bsc-mainnet.nodereal.io/v1/64a9df0874fb4a93b9d0a3849de012d3",
  ],
};

/**
 * The ppm floor per chain (see ZEROX_PPM_SETTLER_NONCE in wallet-chains; re-stated here so the
 * oracle does not depend on the decoder under test).
 */
const FLOOR: Readonly<Record<number, number>> = {
  1: 20,
  10: 20,
  56: 22,
  137: 19,
  8453: 21,
  999: 11,
  42161: 19,
  43114: 19,
  11155111: 19,
};

const NATIVE_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const TRANSFER_SELECTOR = "0xa9059cbb";
const BASIC_SELECTOR = "0x38c9c147";
const BASIC_PUSH_SELECTOR = "0xa9354553";

/** [name, chainId, hash] — the landed swaps this file carries. */
const FIXTURES: ReadonlyArray<readonly [string, number, string]> = [
  [
    "erc20 sell, sell-side integrator 5000ppm and 0x fee",
    1,
    "0x6c00b2b6e6d55d6f64abb9f3808090aacbe6c69acf42ff76d1c5098b22bc4dbe",
  ],
  [
    "native sell, sell-side 0x fee and buy-side integrator 9500ppm",
    1,
    "0x09b43bf7cd299e7a9d5e41c08e86ceeefa9222eea125921d83ff40f60ef4c700",
  ],
  [
    "erc20 sell, native buy-side integrator 8500ppm",
    1,
    "0xc7bff6ee6b1df8c8b81a53d6772c5f8247261f5ad241d3fa708f5b49239e6985",
  ],
  [
    "SELECT route, sell-side fees outside SELECT",
    1,
    "0xef34b874ff3e3509916310b06ff4bd1cba84803850dd9a847432559cb2454df6",
  ],
  [
    "native sell-side integrator and buy-side 0x fee",
    1,
    "0x7daca384ce179b61a16ac96f646657f018022e999604a0e7b33a284b153e080a",
  ],
  ["0x fee only", 1, "0x6f0a398ee666dbbfc194e5b1cb5c3abb2c19d2e9587c8654d86b9f11bcc7631f"],
  ["no payout", 1, "0x84710caabb8c53b0d672a62903bc1cd86be272203a0fde9684a21ffc5aa3aa73"],
  [
    "bsc three integrator fees 750/500/3750ppm",
    56,
    "0x808295b60d4ddee97aa2ff2c486ea42e09a3c4128683d98963f4318531c8898b",
  ],
];

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const rpc = async (url: string, method: string, params: unknown): Promise<unknown> => {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (r.status === 429) {
      await sleep(5000 * (i + 1));
      continue;
    }
    const j: unknown = await r.json();
    if (j !== null && typeof j === "object" && "error" in j && j.error !== undefined) {
      if (i < 5) {
        await sleep(4000);
        continue;
      }
      throw new Error(JSON.stringify(j.error));
    }
    return j !== null && typeof j === "object" && "result" in j ? j.result : undefined;
  }
  throw new Error("rate limited");
};

const hex32 = (value: bigint): string => `0x${value.toString(16).padStart(64, "0")}`;

/** The taker Settler's nonce, derived from scratch (CREATE2 shim + CREATE child, Deployer.sol). */
const settlerNonce = (chainId: number, address: string): number | undefined => {
  const want = address.toLowerCase();
  const deployer = "0x00000000000004533fe15556b1e086bb1a72ceae";
  const initHash = "0x3bf3f97f0be1e2c00023033eefeb4fc062ac552ff36778b17060d90b6764902f";
  for (let nonce = 1; nonce <= 256; nonce++) {
    const salt = hex32(2n * 2n ** 128n + BigInt(chainId) * 2n ** 64n + BigInt(nonce));
    const shim = `0x${keccak256(
      `0xff${deployer.slice(2)}${salt.slice(2)}${initHash.slice(2)}` as `0x${string}`,
    ).slice(-40)}`;
    /* CREATE: keccak256(rlp([sender, 1])) — nonce 1 encodes as the single byte 0x01. */
    const settler = `0x${keccak256(`0xd694${shim.slice(2)}01` as `0x${string}`).slice(-40)}`;
    if (settler === want) {
      return nonce;
    }
  }
  return undefined;
};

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

type Payout = {
  readonly token: string;
  readonly ppm: bigint;
  readonly recipient: string;
  readonly native: boolean;
};

/** The exact-shape payouts of the top-level actions, decoded with viem from the raw bytes. */
const payoutsOf = (actions: ReadonlyArray<`0x${string}`>): ReadonlyArray<Payout> => {
  const payouts: Payout[] = [];
  for (const action of actions) {
    const selector = action.slice(0, 10).toLowerCase();
    if (selector !== BASIC_SELECTOR && selector !== BASIC_PUSH_SELECTOR) {
      continue;
    }
    const [sellToken, ppm, pool, offset, data] = decodeAbiParameters(
      BASIC_PARAMS as unknown as ReadonlyArray<{ type: string }>,
      `0x${action.slice(10)}`,
    ) as unknown as [string, bigint, string, bigint, `0x${string}`];
    const lowerSell = sellToken.toLowerCase();
    const lowerData = data.toLowerCase();
    if (lowerSell === pool.toLowerCase() && lowerData.startsWith(TRANSFER_SELECTOR)) {
      if (
        offset !== 36n ||
        data.length !== 2 + 68 * 2 ||
        lowerData.slice(10, 34) !== "0".repeat(24) ||
        ppm < 1n ||
        ppm > 1_000_000n
      ) {
        throw new Error(`payout-class action is not in the exact shape: ${action.slice(0, 60)}`);
      }
      payouts.push({
        token: getAddress(sellToken),
        ppm,
        recipient: getAddress(`0x${lowerData.slice(34, 74)}`),
        native: false,
      });
    } else if (lowerSell === NATIVE_SENTINEL && data === "0x") {
      if (offset !== 0n || ppm < 1n || ppm > 1_000_000n) {
        throw new Error("native payout-class action is not in the exact shape");
      }
      payouts.push({ token: sellToken, ppm, recipient: getAddress(pool), native: true });
    }
  }
  return payouts;
};

type TraceCall = {
  readonly from?: string;
  readonly to?: string;
  readonly value?: string;
  readonly input?: string;
  readonly calls?: ReadonlyArray<TraceCall>;
};

const walk = (call: TraceCall, out: TraceCall[]): void => {
  out.push(call);
  for (const inner of call.calls ?? []) {
    walk(inner, out);
  }
};

const main = async (): Promise<void> => {
  const rows: unknown[] = [];
  for (const [name, chainId, hash] of FIXTURES) {
    const urls = RPCS[chainId];
    if (urls === undefined) {
      throw new Error(`no RPC for chain ${chainId}`);
    }
    const url = urls.join(" ");
    const tx = (await rpcCached(url, "eth_getTransactionByHash", [hash])) as {
      hash: string;
      from: string;
      to: string;
      input: string;
      value: string;
      blockNumber: string;
    } | null;
    if (tx === null) {
      throw new Error(`transaction not found: ${hash}`);
    }
    const trace = (await rpcCached(url, "debug_traceTransaction", [
      hash,
      { tracer: "callTracer" },
    ])) as TraceCall | null;
    if (trace === null) {
      throw new Error(`no trace for ${hash}`);
    }

    const exec = decodeFunctionData({ abi: EXEC_ABI, data: tx.input as `0x${string}` });
    const [operator, sellToken, sellAmount, target, inner] = exec.args as unknown as [
      string,
      string,
      bigint,
      string,
      `0x${string}`,
    ];
    if (operator.toLowerCase() !== target.toLowerCase()) {
      throw new Error(`${name}: operator != target`);
    }
    const nonce = settlerNonce(chainId, target);
    const floor = FLOOR[chainId];
    if (nonce === undefined || floor === undefined || nonce < floor) {
      throw new Error(`${name}: Settler nonce ${String(nonce)} below floor ${String(floor)}`);
    }
    const execute = decodeFunctionData({ abi: EXECUTE_ABI, data: inner });
    const [slippage, actions] = execute.args as unknown as [
      { recipient: string; buyToken: string; minAmountOut: bigint },
      ReadonlyArray<`0x${string}`>,
      string,
    ];
    const payouts = payoutsOf(actions);

    const calls: TraceCall[] = [];
    walk(trace, calls);
    const settler = target.toLowerCase();
    const fromSettler = calls.filter((c) => c.from?.toLowerCase() === settler);

    const used = new Set<number>();
    const feeAmounts: string[] = [];
    for (const payout of payouts) {
      const index = fromSettler.findIndex((c, i) => {
        if (used.has(i)) {
          return false;
        }
        if (payout.native) {
          return (
            c.to?.toLowerCase() === payout.recipient.toLowerCase() &&
            BigInt(c.value ?? "0x0") > 0n &&
            (c.input === "0x" || c.input === undefined || c.input === "")
          );
        }
        const input = c.input?.toLowerCase() ?? "";
        return (
          c.to?.toLowerCase() === payout.token.toLowerCase() &&
          input.startsWith(TRANSFER_SELECTOR) &&
          input.length === 2 + 68 * 2 &&
          `0x${input.slice(34, 74)}` === payout.recipient.toLowerCase() &&
          BigInt(`0x${input.slice(74, 138)}`) > 0n
        );
      });
      if (index === -1) {
        throw new Error(`${name}: payout to ${payout.recipient} unconfirmed by the trace`);
      }
      used.add(index);
      const c = fromSettler[index];
      feeAmounts.push(
        payout.native
          ? BigInt(c?.value ?? "0x0").toString(10)
          : BigInt(`0x${(c?.input ?? "").toLowerCase().slice(74, 138)}`).toString(10),
      );
    }

    /* The amount the Settler delivered to the slippage recipient: the last matching transfer or
       value call (POSITIVE_SLIPPAGE settles the whole balance at the end of the plan). */
    const buyNative = slippage.buyToken.toLowerCase() === NATIVE_SENTINEL;
    const deliveries = fromSettler.filter((c) => {
      if (buyNative) {
        return (
          c.to?.toLowerCase() === slippage.recipient.toLowerCase() && BigInt(c.value ?? "0x0") > 0n
        );
      }
      const input = c.input?.toLowerCase() ?? "";
      return (
        c.to?.toLowerCase() === slippage.buyToken.toLowerCase() &&
        input.startsWith(TRANSFER_SELECTOR) &&
        input.length === 2 + 68 * 2 &&
        `0x${input.slice(34, 74)}` === slippage.recipient.toLowerCase()
      );
    });
    const delivery = deliveries.at(-1);
    if (delivery === undefined) {
      throw new Error(`${name}: no delivery to the slippage recipient in the trace`);
    }
    const delivered = buyNative
      ? BigInt(delivery.value ?? "0x0").toString(10)
      : BigInt(`0x${(delivery.input ?? "").toLowerCase().slice(74, 138)}`).toString(10);

    rows.push({
      name,
      network: `eip155:${chainId}`,
      tx: {
        type: "eip1559",
        chainId,
        to: tx.to,
        value: tx.value,
        nonce: 0,
        gas: "0x5208",
        data: tx.input,
        accessList: [],
        maxFeePerGas: "0x0",
        maxPriorityFeePerGas: "0x0",
      },
      expected: {
        summary: "swap",
        verifiability: "partial",
        sellToken,
        sellAmount: sellAmount.toString(10),
        buyToken: slippage.buyToken,
        minAmountOut: slippage.minAmountOut.toString(10),
        recipient: slippage.recipient,
        payouts: payouts.map((p) => ({
          token: p.native ? "native" : p.token,
          ppm: Number(p.ppm),
          recipient: p.recipient,
        })),
      },
      trace: {
        blockNumber: BigInt(tx.blockNumber).toString(10),
        from: tx.from,
        hash,
        fees: feeAmounts,
        delivered,
      },
    });
    console.log(`${name}: ${payouts.length} payout(s) confirmed, delivered ${delivered}`);
    await sleep(500);
  }
  writeFileSync(OUT, `${JSON.stringify({ "zerox-fee": rows }, null, 2)}\n`);
  console.log(`wrote ${OUT}`);
};

await main();

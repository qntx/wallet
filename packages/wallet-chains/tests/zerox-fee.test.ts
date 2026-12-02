// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- per-case narrowing guards are inherent to the synthetic-negative matrix
/**
 * The Settler-fee decode: every vector of vectors/chains/evm-zerox-fee.json (real landed swaps,
 * oracle-derived expectations) decodes as a swap with exactly the expected `settlerFees`, and the
 * synthetic negatives — re-encoded real calldata — fall through to the generic contract-call:
 * payouts inside a SELECT candidate at any depth, a sub-floor Settler, non-exact payout shapes and
 * non-canonical action encodings.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
} from "viem";
import { describe, expect, it } from "vite-plus/test";

import { encodeBatchExecute } from "../src/evm/delegation.ts";
import { decodeEvm } from "../src/evm/index.ts";
import { evmTokenTable, lookupEvmToken } from "../src/evm/tokens.ts";
import { ALLOWANCE_HOLDER } from "../src/evm/zerox.ts";
import type { EvmTransaction } from "../src/index.ts";

const vectors = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../vectors/chains/evm-zerox-fee.json"), "utf8"),
) as {
  "zerox-fee": Array<{
    name: string;
    network: string;
    tx: EvmTransaction;
    expected: {
      summary: string;
      payouts: Array<{ token: string; ppm: number; recipient: string }>;
    };
    trace: { from: string };
  }>;
};

const txReq = (tx: EvmTransaction, network: string) => ({
  kind: "evm.transaction" as const,
  network,
  account: { kind: "hd" as const, walletId: "w", groupIndex: 0, template: "evm" },
  tx,
});

const vector = (index: number) => {
  const row = vectors["zerox-fee"][index];
  if (row === undefined) {
    throw new Error(`missing vector ${index}`);
  }
  return row;
};

describe("0x settler fee vectors", () => {
  it.each(vectors["zerox-fee"].map((v) => [v.name, v] as const))(
    "%s decodes as a swap with exactly the expected settlerFees",
    (_name, v) => {
      const chainId = Number(v.network.slice(7));
      const intent = decodeEvm(txReq(v.tx, v.network), v.trace.from);
      expect(intent.summary).toBe("swap");
      const expected = v.expected.payouts.map((p) => {
        if (p.token === "native") {
          /* Every native-payout vector is mainnet, whose native symbol is ETH. */
          return { asset: p.token, symbol: "ETH", ppm: p.ppm, recipient: p.recipient };
        }
        const known = lookupEvmToken(evmTokenTable, chainId, p.token);
        return {
          asset: p.token,
          ...(known === undefined ? {} : { symbol: known.symbol }),
          ppm: p.ppm,
          recipient: p.recipient,
        };
      });
      const actual = (intent.settlerFees ?? []).map((f) => ({
        asset: f.asset,
        ...(f.symbol === undefined ? {} : { symbol: f.symbol }),
        ppm: f.ppm,
        recipient: f.recipient,
      }));
      expect(actual).toStrictEqual(expected);
      for (const fee of intent.settlerFees ?? []) {
        expect(fee.recipient).toMatch(/^0x[0-9a-fA-F]{40}$/);
        if (fee.asset !== "native") {
          expect(fee.asset).toMatch(/^0x[0-9a-fA-F]{40}$/);
        }
      }
      if (v.expected.payouts.length === 0) {
        expect(intent.settlerFees).toBeUndefined();
      }
    },
  );
});

/* ---------------------------------------------------------------------------
 * Synthetic negatives: a real vector's calldata re-encoded with viem.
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

const TRANSFER = "0xa9059cbb";

type Parts = {
  operator: string;
  token: string;
  amount: bigint;
  target: string;
  slippage: { recipient: string; buyToken: string; minAmountOut: bigint };
  actions: Array<`0x${string}`>;
  zid: `0x${string}`;
  suffix: string;
};

/** The vector's exec disassembled into its parts for re-encoding. */
const dissect = (v: (typeof vectors)["zerox-fee"][number]): Parts => {
  const exec = decodeFunctionData({ abi: EXEC_ABI, data: v.tx.data as `0x${string}` });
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
    ] as never,
  });
  /* Real calldata can carry an inert trailing suffix beyond the canonical encoding. */
  const suffix = v.tx.data.toLowerCase().startsWith(canonical.toLowerCase())
    ? v.tx.data.slice(canonical.length)
    : "";
  return { operator, token, amount, target, slippage, actions: [...actions], zid, suffix };
};

/** Re-encodes the parts back into exec calldata — unchanged parts round-trip byte-exactly. */
const assemble = (parts: Parts): string => {
  const inner = encodeFunctionData({
    abi: EXECUTE_ABI,
    args: [parts.slippage, parts.actions, parts.zid] as never,
  });
  return `${encodeFunctionData({
    abi: EXEC_ABI,
    args: [parts.operator, parts.token, parts.amount, parts.target, inner] as never,
  })}${parts.suffix}`;
};

/** The first exact-shape ERC-20 payout action of the vector (the fee vectors all carry one). */
const payoutActionIndex = (parts: Parts): number => {
  const index = parts.actions.findIndex((a) => {
    if (!a.toLowerCase().startsWith("0x38c9c147") && !a.toLowerCase().startsWith("0xa9354553")) {
      return false;
    }
    const [sellToken, , pool, , data] = decodeAbiParameters(
      BASIC_PARAMS as any,
      `0x${a.slice(10)}`,
    ) as any;
    return (
      (sellToken as string).toLowerCase() === (pool as string).toLowerCase() &&
      (data as string).toLowerCase().startsWith(TRANSFER)
    );
  });
  if (index === -1) {
    throw new Error("the vector carries no ERC-20 payout action");
  }
  return index;
};

const reencodeBasic = (
  action: `0x${string}`,
  mutate: (args: [string, bigint, string, bigint, `0x${string}`]) => void,
): `0x${string}` => {
  const args = decodeAbiParameters(BASIC_PARAMS as any, `0x${action.slice(10)}`) as any;
  mutate(args);
  const selector = action.slice(0, 10);
  return `${selector}${encodeAbiParameters(BASIC_PARAMS as any, args).slice(2)}` as `0x${string}`;
};

const SELECTOR_SELECT = "0x42032aef";

/** Wraps actions in a one-candidate SELECT action. */
const wrapSelect = (actions: Array<`0x${string}`>, token: string): `0x${string}` => {
  const SELECT_PARAMS = [
    { type: "uint256" },
    { type: "address" },
    { type: "uint256[]" },
    { type: "bytes[][]" },
  ];
  return `${SELECTOR_SELECT}${encodeAbiParameters(SELECT_PARAMS as any, [
    100000n,
    token,
    [1n],
    [actions],
  ]).slice(2)}` as `0x${string}`;
};

const SWAP = 0; /* erc20 sell, sell-side integrator + 0x fee */

const summaryOf = (v: (typeof vectors)["zerox-fee"][number], data: string): string =>
  decodeEvm(txReq({ ...v.tx, data }, v.network), v.trace.from).summary;

describe("settler fee negatives", () => {
  it("the unmodified re-encode round-trips byte-exactly", () => {
    const v = vector(SWAP);
    expect(assemble(dissect(v)).toLowerCase()).toBe(v.tx.data.toLowerCase());
  });

  it("a payout inside a SELECT candidate is not a swap", () => {
    const v = vector(SWAP);
    const parts = dissect(v);
    const i = payoutActionIndex(parts);
    const payout = parts.actions[i];
    if (payout === undefined) {
      throw new Error("no payout");
    }
    const sellToken = decodeAbiParameters(
      BASIC_PARAMS as any,
      `0x${payout.slice(10)}`,
    )[0] as string;
    /* Move the exact-shape payout into a fresh SELECT's only candidate. */
    parts.actions = parts.actions.filter((_, j) => j !== i);
    parts.actions.push(wrapSelect([payout], sellToken));
    expect(summaryOf(v, assemble(parts))).toBe("contract-call");
  });

  it("a payout inside a nested SELECT candidate is not a swap", () => {
    const v = vector(SWAP);
    const parts = dissect(v);
    const i = payoutActionIndex(parts);
    const payout = parts.actions[i];
    if (payout === undefined) {
      throw new Error("no payout");
    }
    const sellToken = decodeAbiParameters(
      BASIC_PARAMS as any,
      `0x${payout.slice(10)}`,
    )[0] as string;
    parts.actions = parts.actions.filter((_, j) => j !== i);
    parts.actions.push(wrapSelect([wrapSelect([payout], sellToken)], sellToken));
    expect(summaryOf(v, assemble(parts))).toBe("contract-call");
  });

  it("a Settler below the chain's ppm floor is not a swap", () => {
    const v = vector(SWAP);
    const parts = dissect(v);
    /* The nonce-19 mainnet taker Settler — one below the floor of 20 (CREATE2 shim + CREATE). */
    const deployer = hexToBytes("00000000000004533fe15556b1e086bb1a72ceae");
    const initHash = hexToBytes("3bf3f97f0be1e2c00023033eefeb4fc062ac552ff36778b17060d90b6764902f");
    const salt = hexToBytes(
      (2n * 2n ** 128n + 1n * 2n ** 64n + 19n).toString(16).padStart(64, "0"),
    );
    const shim = keccak_256(new Uint8Array([0xff, ...deployer, ...salt, ...initHash])).subarray(12);
    const settler = `0x${bytesToHex(keccak_256(new Uint8Array([0xd6, 0x94, ...shim, 0x01])).subarray(12))}`;
    parts.target = settler;
    parts.operator = settler;
    expect(summaryOf(v, assemble(parts))).toBe("contract-call");
  });

  it.each([
    [
      "offset 4",
      (args: [string, bigint, string, bigint, `0x${string}`]) => {
        args[3] = 4n;
      },
    ],
    [
      "a 100-byte transfer",
      (args: [string, bigint, string, bigint, `0x${string}`]) => {
        args[4] = `${args[4]}${"0".repeat(64)}` as `0x${string}`;
      },
    ],
    [
      "a dirty address word",
      (args: [string, bigint, string, bigint, `0x${string}`]) => {
        args[4] = `0xa9059cbbff${args[4].slice(12)}` as `0x${string}`;
      },
    ],
    [
      "ppm 0",
      (args: [string, bigint, string, bigint, `0x${string}`]) => {
        args[1] = 0n;
      },
    ],
    [
      "ppm 1000001",
      (args: [string, bigint, string, bigint, `0x${string}`]) => {
        args[1] = 1_000_001n;
      },
    ],
  ])("a transfer payout with %s is not a swap", (_name, mutate) => {
    const v = vector(SWAP);
    const parts = dissect(v);
    const i = payoutActionIndex(parts);
    const action = parts.actions[i];
    if (action === undefined) {
      throw new Error("no payout");
    }
    parts.actions[i] = reencodeBasic(action, mutate);
    expect(summaryOf(v, assemble(parts))).toBe("contract-call");
  });

  it("a native payout with offset 4 is not a swap", () => {
    /* Vector 2's buy-side fee is native: sellToken is the 0xEeee… sentinel and the data empty. */
    const v = vector(2);
    const parts = dissect(v);
    const index = parts.actions.findIndex((a) => {
      if (!a.toLowerCase().startsWith("0x38c9c147") && !a.toLowerCase().startsWith("0xa9354553")) {
        return false;
      }
      const decoded = decodeAbiParameters(BASIC_PARAMS as any, `0x${a.slice(10)}`) as any;
      return (
        (decoded[0] as string).toLowerCase() === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" &&
        decoded[4] === "0x"
      );
    });
    const action = parts.actions[index];
    if (action === undefined) {
      throw new Error("no native payout");
    }
    parts.actions[index] = reencodeBasic(action, (args) => {
      args[3] = 4n;
    });
    expect(summaryOf(v, assemble(parts))).toBe("contract-call");
  });

  it("a non-canonical BASIC encoding is not a swap", () => {
    const v = vector(SWAP);
    const parts = dissect(v);
    const i = payoutActionIndex(parts);
    const action = parts.actions[i];
    if (action === undefined) {
      throw new Error("no payout");
    }
    /* Trailing zero word inside the action bytes: the Settler would read the same arguments, the
       canonical re-encoding does not reproduce them. */
    parts.actions[i] = `${action}${"0".repeat(64)}` as `0x${string}`;
    expect(summaryOf(v, assemble(parts))).toBe("contract-call");
  });

  it("a batch concatenates its calls' settlerFees", () => {
    const v = vector(SWAP);
    const batch = encodeBatchExecute([
      { to: ALLOWANCE_HOLDER, value: 0n, data: v.tx.data },
      { to: ALLOWANCE_HOLDER, value: 0n, data: v.tx.data },
    ]);
    const signer = v.trace.from;
    const intent = decodeEvm(
      txReq({ ...v.tx, to: signer, value: "0x0", data: batch }, v.network),
      signer,
    );
    expect(intent.summary).toBe("batch");
    const single = decodeEvm(txReq(v.tx, v.network), signer).settlerFees ?? [];
    expect(intent.settlerFees).toStrictEqual([...single, ...single]);
  });
});

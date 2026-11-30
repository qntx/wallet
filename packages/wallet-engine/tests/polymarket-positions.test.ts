/**
 * `positions.ts` unit tests over a stubbed typed chain and relay: system detection from balances
 * alone, the resolution gates, merge amount rules, the operator bracket, availability and builder
 * refusals, and the byte shape of the encoded ops.
 */
import { describe, expect, it } from "vite-plus/test";

import type { PolymarketChain } from "../src/apps/polymarket/chain.ts";
import {
  CONDITIONAL_TOKENS,
  CTF_COLLATERAL_ADAPTER,
  NEG_RISK_CTF_COLLATERAL_ADAPTER,
  POSITION_MANAGER,
  ROUTER,
} from "../src/apps/polymarket/constants.ts";
import { createPolymarketPositions } from "../src/apps/polymarket/positions.ts";
import type { RelayerCall } from "../src/apps/polymarket/relayer.ts";
import type { AppAvailability, AppGroup } from "../src/apps/spi.ts";

/** A value that must exist — throws a plain Error, failing the test. */
const required = <T>(value: T | undefined): T => {
  if (value === undefined) {
    throw new Error("required value is missing");
  }
  return value;
};

const GROUP: AppGroup = { walletId: "w", groupIndex: 0 };
const WALLET = "0xBc0fF067b7740Eff76C1ca93c875Ba6B890d6B50" as const;
const SIGNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const CID = `0x${"cd".repeat(32)}` as const;
/** A V2-shaped id: first byte 01 (binary module), last byte 00. */
const CID_V2 = `0x01${"ab".repeat(30)}00` as const;
const CID31_V2 = `0x01${"ab".repeat(30)}` as const;

type ChainScript = {
  stdBalances?: readonly [bigint, bigint];
  negBalances?: readonly [bigint, bigint];
  v2Balances?: readonly [bigint, bigint];
  denominator?: bigint;
  numerators?: readonly [bigint, bigint];
  v2Result?: ReadonlyArray<bigint>;
  v2Payout?: bigint;
  paused?: boolean;
  approvedForAll?: boolean;
};

const chainStub = (script: ChainScript): PolymarketChain => ({
  erc20Balance: async () => Promise.resolve(0n),
  allowance: async () => Promise.resolve(0n),
  paused: async () => Promise.resolve(script.paused ?? false),
  walletNonce: async () => Promise.resolve(7n),
  ctfPositionIds: async (collateral) => {
    await Promise.resolve();
    const seed = BigInt(collateral) % 1000n;
    return [seed + 1n, seed + 2n];
  },
  ctfBalances: async (_owner, ids) => {
    await Promise.resolve();
    /* The stub's ids are derived from the collateral — the low bit tells std from neg-risk the
       same way the script keys them. */
    void ids;
    return script.stdBalances ?? [0n, 0n];
  },
  ctfPayout: async () =>
    Promise.resolve({
      denominator: script.denominator ?? 0n,
      numerators: script.numerators ?? [0n, 0n],
    }),
  v2Balance: async (_ledger, _owner, positionId) => {
    await Promise.resolve();
    const balances = script.v2Balances ?? [0n, 0n];
    return positionId % 256n === 0n ? balances[0] : balances[1];
  },
  v2Result: async () => Promise.resolve(script.v2Result ?? []),
  v2Payout: async (_ledger, _positionId, amount) => Promise.resolve(script.v2Payout ?? amount),
  isApprovedForAll: async () => Promise.resolve(script.approvedForAll ?? false),
});

/* The std/neg split needs distinct answers per collateral — override ctfBalances with a two-pass
   shim keyed on which ids ctfPositionIds handed out. */
const chainSplit = (script: ChainScript): PolymarketChain => {
  const base = chainStub(script);
  return {
    ...base,
    ctfPositionIds: async (collateral) => {
      await Promise.resolve();
      return collateral.endsWith("6841".slice(0, 4)) || collateral.toLowerCase().includes("2791")
        ? [11n, 12n]
        : [21n, 22n];
    },
    ctfBalances: async (_owner, ids) => {
      await Promise.resolve();
      return ids[0] === 11n ? (script.stdBalances ?? [0n, 0n]) : (script.negBalances ?? [0n, 0n]);
    },
  };
};

type Run = { calls: ReadonlyArray<RelayerCall>; kind: string; metadata: string };
const rig = (
  script: ChainScript,
  opts: {
    availability?: AppAvailability | undefined;
    builder?: boolean;
  } = {},
) => {
  const runs: Run[] = [];
  const positions = createPolymarketPositions({
    account: {
      locate: async () =>
        Promise.resolve({
          signer: SIGNER,
          wallet: WALLET,
          deployed: true,
          kind: "deposit-wallet" as const,
        }),
    } as never,
    chain: chainSplit(script),
    relay: {
      reconcile: async () => Promise.resolve({ kind: "none" as const }),
      run: async (input: { kind: string; calls: ReadonlyArray<RelayerCall>; metadata: string }) => {
        await Promise.resolve();
        runs.push({ calls: input.calls, kind: input.kind, metadata: input.metadata });
        return { requestId: "req-1", outcome: Promise.resolve({ kind: "ok" as const }) };
      },
    },
    hasBuilder: opts.builder ?? true,
    availability: () => ("availability" in opts ? opts.availability : "available"),
  });
  return { positions, runs };
};

describe("polymarket positions", () => {
  it("redeem ctf standard: bracketed adapter call, chain payout preview", async () => {
    const { positions, runs } = rig({
      stdBalances: [3_000_000n, 5_000_000n],
      denominator: 1n,
      numerators: [1n, 0n],
    });
    const result = await positions.redeem(GROUP, { conditionId: CID });
    expect(result.preview.system).toBe("ctf");
    expect(result.preview.negRisk).toBe(false);
    expect(result.preview.payout).toBe(3_000_000n);
    expect(result.preview.shares).toStrictEqual([3_000_000n, 5_000_000n]);
    const [run] = runs;
    expect(run?.kind).toBe("redeem");
    expect(run?.metadata).toBe("Redeem positions");
    /* Bracket: setApprovalForAll(true) + redeemPositions + setApprovalForAll(false). */
    expect(run?.calls).toHaveLength(3);
    expect(run?.calls[0]?.target.toLowerCase()).toBe(CONDITIONAL_TOKENS.toLowerCase());
    expect(run?.calls[0]?.data.startsWith("0xa22cb465")).toBe(true);
    expect(run?.calls[1]?.target.toLowerCase()).toBe(CTF_COLLATERAL_ADAPTER.toLowerCase());
    expect(run?.calls[1]?.data.startsWith("0x01b7037c")).toBe(true);
    expect(run?.calls[2]?.data).toBe(`${run?.calls[0]?.data.slice(0, -1)}0`);
  });

  it("no bracket when the operator approval already stands", async () => {
    const { positions, runs } = rig({
      stdBalances: [0n, 5_000_000n],
      denominator: 1n,
      numerators: [0n, 1n],
      approvedForAll: true,
    });
    await positions.redeem(GROUP, { conditionId: CID });
    expect(runs[0]?.calls).toHaveLength(1);
  });

  it("neg-risk balances route to the neg-risk adapter", async () => {
    const { positions, runs } = rig({
      negBalances: [4_000_000n, 0n],
      denominator: 2n,
      numerators: [2n, 0n],
    });
    const result = await positions.redeem(GROUP, { conditionId: CID });
    expect(result.preview.negRisk).toBe(true);
    expect(result.preview.payout).toBe(4_000_000n);
    expect(runs[0]?.calls[1]?.target.toLowerCase()).toBe(
      NEG_RISK_CTF_COLLATERAL_ADAPTER.toLowerCase(),
    );
  });

  it("redeem v2: one Router.redeem per non-zero outcome in order", async () => {
    const { positions, runs } = rig({ v2Balances: [3_000_000n, 5_000_000n], v2Result: [1n, 0n] });
    const result = await positions.redeem(GROUP, { conditionId: CID_V2 });
    expect(result.preview.system).toBe("v2");
    expect(result.preview.payout).toBe(8_000_000n);
    const ops = required(runs[0]?.calls);
    /* bracketed: 1 + 2 + 1 */
    expect(ops).toHaveLength(4);
    expect(ops[1]?.target.toLowerCase()).toBe(ROUTER.toLowerCase());
    expect(ops[1]?.data.startsWith("0xd217a3cc")).toBe(true);
    expect(ops[2]?.data.startsWith("0xd217a3cc")).toBe(true);
    expect(ops[0]?.target.toLowerCase()).toBe(POSITION_MANAGER.toLowerCase());
  });

  it("merge ctf: exact amount ops, payout is the amount", async () => {
    const { positions, runs } = rig({
      stdBalances: [4_000_000n, 6_000_000n],
      approvedForAll: true,
    });
    const result = await positions.merge(GROUP, { conditionId: CID });
    expect(result.preview.payout).toBe(4_000_000n);
    expect(result.preview.shares).toStrictEqual([4_000_000n, 4_000_000n]);
    expect(runs[0]?.calls).toHaveLength(1);
    expect(runs[0]?.calls[0]?.data.startsWith("0x9e7212ad")).toBe(true);
  });

  it("merge v2 routes to the Router with the bytes31 id", async () => {
    const { positions, runs } = rig({ v2Balances: [2_000_000n, 3_000_000n], approvedForAll: true });
    const result = await positions.merge(GROUP, { conditionId: CID_V2, amount: 1_000_000n });
    expect(result.preview.payout).toBe(1_000_000n);
    const call = runs[0]?.calls[0];
    expect(call?.target.toLowerCase()).toBe(ROUTER.toLowerCase());
    expect(call?.data.startsWith("0x5b63685e")).toBe(true);
    expect(call?.data.slice(10, 74)).toBe(CID31_V2.slice(2).padEnd(64, "0"));
  });

  it("nothing held is invalid-input", async () => {
    const { positions } = rig({});
    await expect(positions.redeem(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "invalid-input",
    });
  });

  it("positions in two systems are unavailable — never guessed", async () => {
    const { positions } = rig({ stdBalances: [1n, 0n], negBalances: [0n, 1n] });
    await expect(positions.redeem(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "unavailable",
    });
  });

  it("an unresolved condition is invalid-input (ctf denominator 0 / v2 no result)", async () => {
    const { positions } = rig({ stdBalances: [1n, 0n], denominator: 0n });
    await expect(positions.redeem(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "invalid-input",
    });
    const v2 = rig({ v2Balances: [1n, 0n], v2Result: [] });
    await expect(v2.positions.redeem(GROUP, { conditionId: CID_V2 })).rejects.toMatchObject({
      category: "invalid-input",
    });
  });

  it("merge rules: a zero side, and amount above the min, are invalid-input", async () => {
    const zero = rig({ stdBalances: [0n, 5n] });
    await expect(zero.positions.merge(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "invalid-input",
    });
    const over = rig({ stdBalances: [4n, 6n] });
    await expect(
      over.positions.merge(GROUP, { conditionId: CID, amount: 5n }),
    ).rejects.toMatchObject({ category: "invalid-input" });
  });

  it("close-only availability allows redeem; blocked and unknown refuse before any read", async () => {
    const close = rig(
      { stdBalances: [1n, 0n], denominator: 1n, numerators: [1n, 0n] },
      { availability: "close-only" },
    );
    await expect(close.positions.redeem(GROUP, { conditionId: CID })).resolves.toBeDefined();
    const blocked = rig({ stdBalances: [1n, 0n] }, { availability: "blocked" });
    await expect(blocked.positions.redeem(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "blocked",
    });
    const unknown = rig({ stdBalances: [1n, 0n] }, { availability: undefined });
    await expect(unknown.positions.redeem(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "blocked",
    });
  });

  it("a missing builder refuses before any read", async () => {
    const { positions, runs } = rig({ stdBalances: [1n, 0n] }, { builder: false });
    await expect(positions.merge(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "builder-required",
    });
    expect(runs).toHaveLength(0);
  });

  it("a paused adapter is unavailable", async () => {
    const { positions } = rig({ stdBalances: [1n, 0n], paused: true });
    await expect(positions.redeem(GROUP, { conditionId: CID })).rejects.toMatchObject({
      category: "unavailable",
    });
  });

  it("a malformed condition id is invalid-input", async () => {
    const { positions } = rig({});
    await expect(positions.redeem(GROUP, { conditionId: "0xcd" })).rejects.toMatchObject({
      category: "invalid-input",
    });
  });
});

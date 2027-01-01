// oxlint-disable vitest/no-conditional-in-test -- the chain fake's calldata dispatch is inherent
// to scripting chain answers.

/**
 * Byte binding (the bytes the user approves are the bytes the vectors pin): `fund.withdraw`
 * (pUSD/USDC.e), `trade.redeem` (CTF standard bracketed, CTF neg-risk unbracketed, V2 bracketed
 * both outcomes) and `trade.merge` (CTF, V2 neg-risk) are driven through the real `chain.ts`,
 * `relay.ts`, `funding.ts` and `positions.ts` with chain fakes chosen to reproduce each
 * `vectors/chains/polymarket-calls.json` batch — owner/wallet from the file, chain `nonce()` 7,
 * `now` so the deadline lands on the vector's 1796004529 — and the typed-data string handed to
 * `requests.prepare` must equal the vector document byte-for-byte. The deposit paths bind the wrap
 * transaction's `to`/`data` and the approval's token/spender/amount.
 */
import { readFileSync } from "node:fs";

import { decodeFunctionData, parseAbi } from "viem";
import { describe, expect, it } from "vite-plus/test";

import { createPolymarketChain } from "../src/apps/polymarket/chain.ts";
import { COLLATERAL_ONRAMP, USDC_E } from "../src/apps/polymarket/constants.ts";
import { createPolymarketFunding } from "../src/apps/polymarket/funding.ts";
import { createPolymarketPositions } from "../src/apps/polymarket/positions.ts";
import { createPolymarketRelay } from "../src/apps/polymarket/relay.ts";
import type { AppGroup } from "../src/apps/spi.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";

const ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function paused(address asset) view returns (bool)",
  "function nonce() view returns (uint256)",
  "function getCollectionId(bytes32 parentCollectionId, bytes32 conditionId, uint256 indexSet) view returns (bytes32)",
  "function getPositionId(address collateralToken, bytes32 collectionId) view returns (uint256)",
  "function balanceOfBatch(address[] owners, uint256[] ids) view returns (uint256[])",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function payoutNumerators(bytes32 conditionId, uint256 index) view returns (uint256)",
  "function getResult(bytes31 conditionId) view returns (uint256[])",
  "function getPayout(uint256 positionId, uint256 amount) view returns (uint256)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
]);

const vectors = JSON.parse(
  readFileSync(new URL("../../../vectors/chains/polymarket-calls.json", import.meta.url), "utf8"),
) as {
  readonly owner: `0x${string}`;
  readonly wallet: `0x${string}`;
  readonly batches: ReadonlyArray<{ readonly name: string; readonly typedData: unknown }>;
  readonly transactions: ReadonlyArray<{
    readonly name: string;
    readonly request: { readonly tx: { readonly to: string; readonly data: string } };
  }>;
};

const OWNER = vectors.owner;
const WALLET = vectors.wallet;
const GROUP: AppGroup = { walletId: "w", groupIndex: 0 };
/** `floor(now/1000) + 600 = 1796004529` — the vector deadline. */
const NOW = (1796004529 - 600) * 1000;

/** The vector batch document as the exact string the pipeline must be handed. */
const batchDocument = (name: string): string => {
  const entry = vectors.batches.find((b) => b.name === name);
  if (entry === undefined) {
    throw new Error(`no vector batch ${name}`);
  }
  return JSON.stringify(entry.typedData);
};

const hex = (v: bigint): string => v.toString(16).padStart(64, "0");
const uint256 = (v: bigint): `0x${string}` => `0x${hex(v)}`;
const boolean = (v: boolean): `0x${string}` => `0x${hex(v ? 1n : 0n)}`;
/** A dynamic uint256[] — head offset, length, elements. */
const uints = (vs: ReadonlyArray<bigint>): `0x${string}` =>
  `0x${hex(32n)}${hex(BigInt(vs.length))}${vs.map(hex).join("")}`;

type ChainScript = {
  /** PUSD balance of the deposit wallet (withdraw). */
  readonly pusdBalance?: bigint;
  /** USDC.e allowance of the owner for the onramp (deposit). */
  readonly allowance?: bigint;
  readonly ctfStd?: readonly [bigint, bigint];
  readonly ctfNeg?: readonly [bigint, bigint];
  readonly v2?: readonly [bigint, bigint];
  readonly denominator?: bigint;
  readonly numerators?: readonly [bigint, bigint];
  readonly v2Result?: ReadonlyArray<bigint>;
  readonly approvedForAll?: boolean;
};

/**
 * The chain fake: decode every `eth_call` against the same ABI the production reads use and answer
 * from the script. Position ids are derived exactly as the chain would — the std pair keys on ids
 * 101/102, the neg-risk pair on 201/202 — so `balanceOfBatch` can tell them apart.
 */
const chainFake = (script: ChainScript) => {
  const client = {
    transport: {
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        await Promise.resolve();
        if (method !== "eth_call") {
          throw new Error(`unstubbed rpc ${method}`);
        }
        const [call] = params as ReadonlyArray<{ data?: `0x${string}` }>;
        const decoded = decodeFunctionData({ abi: ABI, data: call?.data ?? "0x" });
        const args = decoded.args as ReadonlyArray<unknown>;
        switch (decoded.functionName as string) {
          case "nonce":
            return uint256(7n);
          case "balanceOf": {
            if (args.length === 1) {
              return uint256(script.pusdBalance ?? 0n);
            }
            /* V2 PositionManager balance: the low byte of the id is the outcome index. */
            const id = args[1] as bigint;
            const outcome = Number(id % 256n);
            return uint256((script.v2 ?? [0n, 0n])[outcome] ?? 0n);
          }
          case "allowance":
            return uint256(script.allowance ?? 0n);
          case "paused":
            return boolean(false);
          case "getCollectionId": {
            const indexSet = args[2] as bigint;
            return `0x${"00".repeat(31)}0${indexSet === 1n ? "1" : "2"}`;
          }
          case "getPositionId": {
            const collateral = String(args[0]).toLowerCase();
            const collection = String(args[1]);
            const indexSet = collection.endsWith("1") ? 1n : 2n;
            const base = collateral === USDC_E.toLowerCase() ? 100n : 200n;
            return uint256(base + indexSet);
          }
          case "balanceOfBatch": {
            const ids = args[1] as ReadonlyArray<bigint>;
            const balances = ids[0] === 101n ? script.ctfStd : script.ctfNeg;
            return uints(balances ?? [0n, 0n]);
          }
          case "payoutDenominator":
            return uint256(script.denominator ?? 0n);
          case "payoutNumerators": {
            const index = Number(args[1]);
            return uint256((script.numerators ?? [0n, 0n])[index] ?? 0n);
          }
          case "getResult":
            return uints(script.v2Result ?? []);
          case "getPayout":
            return uint256(args[1] as bigint);
          case "isApprovedForAll":
            return boolean(script.approvedForAll ?? false);
          default:
            /* Unknown or reshaped calldata — the fake only serves the scripted reads. */
            throw new Error("unscripted call");
        }
      },
    },
  };
  return createPolymarketChain({
    client: () => client as never,
    independentClient: () => ({ kind: "not-needed" }),
  } as never);
};

type Prepared = {
  readonly method: string;
  readonly request?: { readonly typedData?: string; readonly tx?: { to?: string; data?: string } };
  readonly token?: string;
  readonly spender?: string;
  readonly amount?: bigint;
};

/** The real modules wired together; `prepared` captures every request the flow prepares. */
const rig = (script: ChainScript) => {
  const prepared: Prepared[] = [];
  const chain = chainFake(script);
  const requests = {
    prepare: async (input: Prepared) => {
      await Promise.resolve();
      prepared.push(input);
      return { id: `req-${prepared.length}` };
    },
    outcome: async () => {
      await Promise.resolve();
      return { kind: "evm.typed-data" as const, signature: new Uint8Array(65).fill(1) };
    },
  };
  const relayer = {
    deploy: async () => {
      await Promise.resolve();
    },
    submitBatch: async () => {
      await Promise.resolve();
    },
  };
  const backing = createMemoryEngineStore();
  const relay = createPolymarketRelay({
    random: (n) => new Uint8Array(n),
    chain,
    relayer,
    storage: createAppStorage("polymarket", () => backing),
    requests: requests as never,
    logger: { warn: () => undefined },
    now: () => NOW,
  });
  const account = {
    locate: async () =>
      Promise.resolve({
        signer: OWNER,
        wallet: WALLET,
        deployed: true,
        kind: "deposit-wallet" as const,
      }),
  };
  const funding = createPolymarketFunding({
    account: account as never,
    chain,
    relay,
    hasBuilder: true,
    requests: requests as never,
  });
  const positions = createPolymarketPositions({
    account: account as never,
    chain,
    relay,
    hasBuilder: true,
  });
  return { funding, positions, prepared };
};

/** Drain the pending outcome so no dangling promise outlives the test. */
const drain = (outcome: Promise<unknown>): void => {
  void outcome.catch(() => undefined);
};

describe("polymarket byte binding", () => {
  it("withdraw-pusd: one pUSD.transfer(owner, 25_000_000) byte-for-byte", async () => {
    const r = rig({ pusdBalance: 100_000_000n });
    const pending = await r.funding.withdraw(GROUP, { amount: 25_000_000n });
    drain(pending.outcome);
    expect(r.prepared).toHaveLength(1);
    expect(r.prepared[0]?.request?.typedData).toBe(batchDocument("withdraw-pusd"));
  });

  it("withdraw-usdce: approve + unwrap byte-for-byte", async () => {
    const r = rig({ pusdBalance: 100_000_000n });
    const pending = await r.funding.withdraw(GROUP, { amount: 25_000_000n, asset: "USDC.e" });
    drain(pending.outcome);
    expect(r.prepared[0]?.request?.typedData).toBe(batchDocument("withdraw-usdce"));
  });

  it("redeem-ctf-standard-bracketed: bracket + redeemPositions byte-for-byte", async () => {
    const r = rig({
      ctfStd: [3_000_000n, 5_000_000n],
      denominator: 1n,
      numerators: [1n, 0n],
    });
    const result = await r.positions.redeem(GROUP, {
      conditionId: "0x0cd0bd801eeff10e3f329874b298e4b4d277a843eee3a5c8512185534eece2a0",
    });
    drain(result.outcome);
    expect(r.prepared[0]?.request?.typedData).toBe(batchDocument("redeem-ctf-standard-bracketed"));
    expect(result.preview.system).toBe("ctf");
    expect(result.preview.negRisk).toBe(false);
  });

  it("redeem-ctf-negrisk: unbracketed adapter call byte-for-byte", async () => {
    const r = rig({
      ctfNeg: [4_000_000n, 2_000_000n],
      denominator: 1n,
      numerators: [1n, 1n],
      approvedForAll: true,
    });
    const result = await r.positions.redeem(GROUP, {
      conditionId: "0x8eb19c67278157b771052c79531c6f8a4665b35abd368016799a4f43d21d74ec",
    });
    drain(result.outcome);
    expect(r.prepared[0]?.request?.typedData).toBe(batchDocument("redeem-ctf-negrisk"));
    expect(result.preview.negRisk).toBe(true);
  });

  it("redeem-v2-bracketed: bracket + two Router.redeem byte-for-byte", async () => {
    const r = rig({
      v2: [3_000_000n, 5_000_000n],
      v2Result: [1n, 0n],
    });
    const result = await r.positions.redeem(GROUP, {
      conditionId: `0x01b8af8b3df85c502497390fac122c2aca${"00".repeat(15)}`,
    });
    drain(result.outcome);
    expect(r.prepared[0]?.request?.typedData).toBe(batchDocument("redeem-v2-bracketed"));
    expect(result.preview.system).toBe("v2");
  });

  it("merge-ctf: mergePositions byte-for-byte", async () => {
    const r = rig({ ctfStd: [4_000_000n, 6_000_000n], approvedForAll: true });
    const result = await r.positions.merge(GROUP, {
      conditionId: "0x0cd0bd801eeff10e3f329874b298e4b4d277a843eee3a5c8512185534eece2a0",
    });
    drain(result.outcome);
    expect(r.prepared[0]?.request?.typedData).toBe(batchDocument("merge-ctf"));
  });

  it("merge-v2-negrisk: Router.merge byte-for-byte", async () => {
    const r = rig({ v2: [2_000_000n, 3_000_000n], approvedForAll: true });
    const result = await r.positions.merge(GROUP, {
      conditionId: `0x02${"aa".repeat(30)}00`,
    });
    drain(result.outcome);
    expect(r.prepared[0]?.request?.typedData).toBe(batchDocument("merge-v2-negrisk"));
    expect(result.preview.negRisk).toBe(true);
  });

  it("deposit wrap: the evm.transaction to/data match the vector byte-for-byte", async () => {
    const r = rig({ allowance: 25_000_000n });
    const deposited = await r.funding.deposit(GROUP, {
      amount: 25_000_000n,
      fee: "normal",
      asset: "USDC.e",
    });
    if (deposited.kind !== "deposit") {
      throw new Error("expected a direct deposit");
    }
    drain(deposited.deposit.outcome);
    const vector = vectors.transactions.find((t) => t.name === "deposit-wrap-eoa");
    const tx = r.prepared[0]?.request?.tx;
    expect(tx?.to?.toLowerCase()).toBe(COLLATERAL_ONRAMP.toLowerCase());
    expect(tx?.to).toBe(vector?.request.tx.to);
    expect(tx?.data).toBe(vector?.request.tx.data);
  });

  it("deposit approval-required: token/spender/amount pin the approve byte-for-byte", async () => {
    const r = rig({ allowance: 0n });
    const deposited = await r.funding.deposit(GROUP, {
      amount: 25_000_000n,
      fee: "normal",
      asset: "USDC.e",
    });
    if (deposited.kind !== "approval-required") {
      throw new Error("expected the approval path");
    }
    drain(deposited.approval.outcome);
    const vector = vectors.transactions.find((t) => t.name === "deposit-approve-usdce");
    /* The pipeline encodes approve(spender, amount) on the token — together these pin the bytes
       of the vector transaction (`to` = token, calldata = approve encoding). */
    expect(r.prepared[0]?.token).toBe(vector?.request.tx.to);
    expect(r.prepared[0]?.spender?.toLowerCase()).toBe(COLLATERAL_ONRAMP.toLowerCase());
    expect(r.prepared[0]?.amount).toBe(25_000_000n);
  });
});

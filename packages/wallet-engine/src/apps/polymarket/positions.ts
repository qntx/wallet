/**
 * Redeem and merge (design §3): close out resolved binary positions, or merge matched outcome pairs
 * back into pUSD, through the deposit wallet's relayer batch. Every fact is a chain read (invariant 4)
 * — even the position system and the neg-risk flag come from balances alone, never from
 * Gamma/CLOB:
 *
 * - CTF standard: position ids keyed on USDC.e collateral; CTF neg-risk: on WRAPPED_COLLATERAL —
 *   balances read on the CTF ledger.
 * - V2 only when the id is V2-shaped (last byte 0x00, first byte 0x01 binary / 0x02 neg-risk):
 *   `positionId = cid31 << 8 | outcome`, balances on the PositionManager.
 *
 * Exactly one system may hold a non-zero balance — none is `invalid-input` (nothing held), more
 * than one is `unavailable` (refuse rather than guess). Redeem needs the on-chain resolution (CTF
 * denominator > 0; V2 a binary `getResult`); merge needs `min(b0, b1) > 0` and the amount within
 * it. ERC-1155 operator approvals are bracketed in the same batch — but only when the chain shows
 * no standing approval (invariant 3). Jurisdiction fails closed (invariant 6): redeem/merge run
 * when availability is `available` or `close-only`, everything else refuses `blocked` before any
 * read — stricter than SELL.
 *
 * The signature does not bind the redeem payout: the CTF adapter takes the whole balance at the
 * oracle's resolution; the kernel prompt says so, and the returned `preview` carries the
 * chain-computed figures the host shows beside it.
 */
import type { AppAvailability, AppGroup } from "../spi.ts";
import {
  mergePositionsData,
  mergeV2Data,
  redeemPositionsData,
  redeemV2Data,
  setApprovalForAllData,
} from "./abi.ts";
import type { PolymarketAccountReads } from "./account.ts";
import type { PolymarketChain } from "./chain.ts";
import {
  BINARY_MODULE,
  CONDITIONAL_TOKENS,
  CTF_COLLATERAL_ADAPTER,
  NEG_RISK_CTF_COLLATERAL_ADAPTER,
  NEG_RISK_MODULE,
  POSITION_MANAGER,
  PUSD,
  ROUTER,
  USDC_E,
  WRAPPED_COLLATERAL,
} from "./constants.ts";
import { PolymarketError } from "./errors.ts";
import type { PolymarketPendingAction } from "./funding.ts";
import type { PolymarketRelay } from "./relay.ts";
import type { RelayerCall } from "./relayer.ts";
import { requireDepositWallet } from "./wallets.ts";

export type PolymarketPositionPreview = {
  readonly system: "ctf" | "v2";
  readonly negRisk: boolean;
  readonly conditionId: string;
  /** Outcome-0/1 balances the batch acts on — for a merge, `[amount, amount]`. */
  readonly shares: readonly [bigint, bigint];
  /** The chain-computed pUSD the operation pays at the current resolution (merge: the amount). */
  readonly payout: bigint;
};

export type PolymarketPositions = {
  readonly redeem: (
    group: AppGroup,
    params: { readonly conditionId: string },
  ) => Promise<PolymarketPendingAction & { readonly preview: PolymarketPositionPreview }>;
  readonly merge: (
    group: AppGroup,
    params: { readonly conditionId: string; readonly amount?: bigint },
  ) => Promise<PolymarketPendingAction & { readonly preview: PolymarketPositionPreview }>;
};

const isBytes32 = (value: string): value is `0x${string}` => /^0x[0-9a-fA-F]{64}$/.test(value);
const ZERO32: `0x${string}` = `0x${"0".repeat(64)}`;

type Held = {
  readonly system: "ctf" | "v2";
  readonly negRisk: boolean;
  /** Bytes32 for CTF, bytes31 for V2 — the id the ops encode. */
  readonly conditionId: `0x${string}`;
  readonly balances: readonly [bigint, bigint];
  /** V2 only: the module `getResult` is read on and the two position ids. */
  readonly module?: `0x${string}`;
  readonly positionIds?: readonly [bigint, bigint];
};

type Plan = {
  readonly ops: ReadonlyArray<RelayerCall>;
  readonly shares: readonly [bigint, bigint];
  readonly payout: bigint;
};

/* V2-shaped: the trailing byte is zero and the first byte is the module id 1 (binary) or 2
   (neg-risk); the bytes31 id is the first 31 bytes. */
const v2Shape = (conditionId: string): { cid31: `0x${string}`; negRisk: boolean } | undefined => {
  const hex = conditionId.slice(2);
  if (hex.slice(62) !== "00") {
    return undefined;
  }
  const first = hex.slice(0, 2);
  if (first !== "01" && first !== "02") {
    return undefined;
  }
  return { cid31: `0x${hex.slice(0, 62)}`, negRisk: first === "02" };
};

const adapterOf = (negRisk: boolean): `0x${string}` =>
  negRisk ? NEG_RISK_CTF_COLLATERAL_ADAPTER : CTF_COLLATERAL_ADAPTER;

/**
 * The position system from chain balances alone (design §3 step 2 — never Gamma/CLOB): CTF standard
 * keyed on USDC.e, CTF neg-risk on WRAPPED_COLLATERAL, V2 only when the id is V2-shaped. Exactly
 * one system may hold anything — none is `invalid-input`, more than one is `unavailable`.
 */
const heldPosition = async (
  chain: PolymarketChain,
  wallet: `0x${string}`,
  conditionId: `0x${string}`,
): Promise<Held> => {
  const [stdIds, negIds] = await Promise.all([
    chain.ctfPositionIds(USDC_E, conditionId),
    chain.ctfPositionIds(WRAPPED_COLLATERAL, conditionId),
  ]);
  const shaped = v2Shape(conditionId);
  const positionIds =
    shaped === undefined
      ? undefined
      : ([BigInt(shaped.cid31) * 256n, BigInt(shaped.cid31) * 256n + 1n] as const);
  const [stdBalances, negBalances, v2Balances] = await Promise.all([
    chain.ctfBalances(wallet, stdIds),
    chain.ctfBalances(wallet, negIds),
    shaped === undefined || positionIds === undefined
      ? Promise.resolve(undefined)
      : Promise.all([
          chain.v2Balance(POSITION_MANAGER, wallet, positionIds[0]),
          chain.v2Balance(POSITION_MANAGER, wallet, positionIds[1]),
        ]).then(([b0, b1]) => [b0 ?? 0n, b1 ?? 0n] as const),
  ]);
  const candidates: Array<Held | undefined> = [
    stdBalances[0] > 0n || stdBalances[1] > 0n
      ? { system: "ctf", negRisk: false, conditionId, balances: stdBalances }
      : undefined,
    negBalances[0] > 0n || negBalances[1] > 0n
      ? { system: "ctf", negRisk: true, conditionId, balances: negBalances }
      : undefined,
    shaped !== undefined &&
    positionIds !== undefined &&
    v2Balances !== undefined &&
    (v2Balances[0] > 0n || v2Balances[1] > 0n)
      ? {
          system: "v2",
          negRisk: shaped.negRisk,
          conditionId: shaped.cid31,
          balances: v2Balances,
          module: shaped.negRisk ? NEG_RISK_MODULE : BINARY_MODULE,
          positionIds,
        }
      : undefined,
  ];
  const held = candidates.filter((candidate) => candidate !== undefined);
  const [position, ...rest] = held;
  if (position === undefined) {
    throw new PolymarketError("invalid-input", "nothing held under this condition id");
  }
  if (rest.length > 0) {
    throw new PolymarketError(
      "unavailable",
      "positions in more than one system — refusing to guess",
    );
  }
  return position;
};

/** Redeem (design §3): resolved on chain, whole balances, one op per non-zero outcome for V2. */
const redeemPlan = async (chain: PolymarketChain, position: Held): Promise<Plan> => {
  if (position.system === "ctf") {
    const resolution = await chain.ctfPayout(position.conditionId);
    if (resolution.denominator === 0n) {
      throw new PolymarketError("invalid-input", "the condition is not resolved on chain");
    }
    /* Per-position integer division — the CTF's own payout rounding. */
    const payout =
      (position.balances[0] * resolution.numerators[0]) / resolution.denominator +
      (position.balances[1] * resolution.numerators[1]) / resolution.denominator;
    return {
      ops: [
        {
          target: adapterOf(position.negRisk),
          value: "0",
          data: redeemPositionsData(PUSD, ZERO32, position.conditionId),
        },
      ],
      shares: position.balances,
      payout,
    };
  }
  const { module, positionIds } = position;
  if (module === undefined || positionIds === undefined) {
    throw new PolymarketError("unavailable", "the position is missing its module");
  }
  const result = await chain.v2Result(module, position.conditionId);
  if (result.length !== 2) {
    throw new PolymarketError("invalid-input", "the condition is not resolved on chain");
  }
  const payouts = await Promise.all(
    ([0, 1] as const).map(async (i) =>
      position.balances[i] === 0n
        ? Promise.resolve(0n)
        : chain.v2Payout(POSITION_MANAGER, positionIds[i] ?? 0n, position.balances[i]),
    ),
  );
  return {
    /* One Router.redeem per non-zero balance, outcome 0 before outcome 1. */
    ops: ([0, 1] as const)
      .filter((i) => position.balances[i] > 0n)
      .map((i) => ({
        target: ROUTER,
        value: "0" as const,
        data: redeemV2Data(position.conditionId, BigInt(i), position.balances[i]),
      })),
    shares: position.balances,
    payout: (payouts[0] ?? 0n) + (payouts[1] ?? 0n),
  };
};

/** Merge (design §3): a matched pair, the amount within the smaller side, payout is the amount. */
const mergePlan = (position: Held, input: bigint | undefined): Plan => {
  const min =
    position.balances[0] < position.balances[1] ? position.balances[0] : position.balances[1];
  if (min === 0n) {
    throw new PolymarketError("invalid-input", "no matched pair — one outcome's balance is zero");
  }
  const amount = input ?? min;
  if (amount <= 0n || amount > min) {
    throw new PolymarketError(
      "invalid-input",
      `the merge amount must be between 1 and ${min.toString(10)}`,
    );
  }
  const op: RelayerCall =
    position.system === "ctf"
      ? {
          target: adapterOf(position.negRisk),
          value: "0",
          data: mergePositionsData(PUSD, ZERO32, position.conditionId, amount),
        }
      : {
          target: ROUTER,
          value: "0",
          data: mergeV2Data(position.conditionId, amount),
        };
  return { ops: [op], shares: [amount, amount], payout: amount };
};

/**
 * The operator bracket (invariant 3): ledger CTF/PositionManager `setApprovalForAll(operator,
 * true)` before the ops and `false` after — but only when the chain shows no standing approval.
 */
const bracketed = async (
  chain: PolymarketChain,
  wallet: `0x${string}`,
  position: Held,
  ops: ReadonlyArray<RelayerCall>,
): Promise<ReadonlyArray<RelayerCall>> => {
  const ledger = position.system === "ctf" ? CONDITIONAL_TOKENS : POSITION_MANAGER;
  const operator = position.system === "ctf" ? adapterOf(position.negRisk) : ROUTER;
  if (await chain.isApprovedForAll(ledger, wallet, operator)) {
    return ops;
  }
  const approval = (approved: boolean): RelayerCall => ({
    target: ledger,
    value: "0",
    data: setApprovalForAllData(operator, approved),
  });
  return [approval(true), ...ops, approval(false)];
};

export function createPolymarketPositions(options: {
  readonly account: PolymarketAccountReads;
  readonly chain: PolymarketChain;
  readonly relay: PolymarketRelay;
  readonly hasBuilder: boolean;
  readonly availability: () => AppAvailability | undefined;
}): PolymarketPositions {
  const run = async (
    group: AppGroup,
    kind: "redeem" | "merge",
    params: { readonly conditionId: string; readonly amount?: bigint },
  ): Promise<PolymarketPendingAction & { preview: PolymarketPositionPreview }> => {
    /* Jurisdiction first — before any read (invariant 6). */
    const availability = options.availability();
    if (availability !== "available" && availability !== "close-only") {
      throw new PolymarketError("blocked", "eligibility is blocked or unknown");
    }
    if (!options.hasBuilder) {
      throw new PolymarketError(
        "builder-required",
        "position operations submit through the relayer, which needs the host's builder signer",
      );
    }
    if (!isBytes32(params.conditionId)) {
      throw new PolymarketError("invalid-input", "the condition id must be 32 bytes hex");
    }
    const located = requireDepositWallet(await options.account.locate(group));
    const conditionId = params.conditionId.toLowerCase();
    if (!isBytes32(conditionId)) {
      throw new PolymarketError("invalid-input", "the condition id must be 32 bytes hex");
    }

    const position = await heldPosition(options.chain, located.wallet, conditionId);
    if (
      position.system === "ctf" &&
      (await options.chain.paused(adapterOf(position.negRisk), USDC_E))
    ) {
      throw new PolymarketError("unavailable", "the collateral adapter is paused — try later");
    }
    const plan =
      kind === "redeem"
        ? await redeemPlan(options.chain, position)
        : mergePlan(position, params.amount);
    const calls = await bracketed(options.chain, located.wallet, position, plan.ops);
    const pending = await options.relay.run({
      group,
      located,
      kind,
      calls,
      metadata: kind === "redeem" ? "Redeem positions" : "Merge positions",
    });
    return {
      ...pending,
      preview: {
        system: position.system,
        negRisk: position.negRisk,
        conditionId: position.conditionId,
        shares: plan.shares,
        payout: plan.payout,
      },
    };
  };

  return {
    redeem: async (group, params) => run(group, "redeem", params),
    merge: async (group, params) => run(group, "merge", params),
  };
}

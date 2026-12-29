/**
 * Typed Polygon `eth_call` reads for the collateral/position flows (design invariant 4 — chain, not
 * API). Every read goes to the primary `networks.client("eip155:137")`; when the host serves an
 * independent endpoint both must answer identical bytes — a disagreement, or a corroborator that
 * cannot answer at all, is `unavailable` (the same discipline as `wallets.ts`). Nothing here is
 * display-only: every value is built into a call or shown as the payout preview. The calldata is
 * hand-encoded in `abi.ts`.
 */
import type { PublicClient } from "viem";

import type { AppNetworks } from "../spi.ts";
import {
  allowanceData,
  balanceOf1155Data,
  balanceOfBatchData,
  balanceOfData,
  collectionIdData,
  decodeBool,
  decodeUint,
  decodeUintArray,
  decodeWord,
  isApprovedForAllData,
  NONCE_DATA,
  pausedData,
  payoutData,
  payoutDenominatorData,
  payoutNumeratorData,
  positionIdData,
  resultData,
} from "./abi.ts";
import { CONDITIONAL_TOKENS } from "./constants.ts";
import { PolymarketError } from "./errors.ts";

const NETWORK = "eip155:137";
const ZERO32: `0x${string}` = `0x${"0".repeat(64)}`;

export type PolymarketChain = {
  /** ERC-20 `balanceOf`. */
  readonly erc20Balance: (token: `0x${string}`, owner: `0x${string}`) => Promise<bigint>;
  /** ERC-20 `allowance`. */
  readonly allowance: (
    token: `0x${string}`,
    owner: `0x${string}`,
    spender: `0x${string}`,
  ) => Promise<bigint>;
  /** The per-asset pause flag the ramps and the collateral adapters expose. */
  readonly paused: (contract: `0x${string}`, asset: `0x${string}`) => Promise<boolean>;
  /** The deposit wallet's batch nonce — the idempotency key of every relayer batch. */
  readonly walletNonce: (wallet: `0x${string}`) => Promise<bigint>;
  /**
   * The two outcome position ids of a binary CTF condition under `collateral` — indexSet 1 is
   * outcome 0, indexSet 2 outcome 1.
   */
  readonly ctfPositionIds: (
    collateral: `0x${string}`,
    conditionId: `0x${string}`,
  ) => Promise<readonly [bigint, bigint]>;
  /** CTF `balanceOfBatch` for `[owner, owner]` × the two ids. */
  readonly ctfBalances: (
    owner: `0x${string}`,
    ids: readonly [bigint, bigint],
  ) => Promise<readonly [bigint, bigint]>;
  /** The resolution of a CTF condition: `denominator` 0 means unresolved. */
  readonly ctfPayout: (
    conditionId: `0x${string}`,
  ) => Promise<{ readonly denominator: bigint; readonly numerators: readonly [bigint, bigint] }>;
  /** PositionManager `balanceOf` of a V2 position id. */
  readonly v2Balance: (
    ledger: `0x${string}`,
    owner: `0x${string}`,
    positionId: bigint,
  ) => Promise<bigint>;
  /** The module's `getResult` — anything but two numerators means unresolved. */
  readonly v2Result: (
    module: `0x${string}`,
    conditionId31: `0x${string}`,
  ) => Promise<ReadonlyArray<bigint>>;
  /** PositionManager `getPayout(positionId, amount)` — the pUSD a redeem of `amount` pays. */
  readonly v2Payout: (ledger: `0x${string}`, positionId: bigint, amount: bigint) => Promise<bigint>;
  /** ERC-1155 `isApprovedForAll`. */
  readonly isApprovedForAll: (
    ledger: `0x${string}`,
    owner: `0x${string}`,
    operator: `0x${string}`,
  ) => Promise<boolean>;
};

const isHexData = (value: string): value is `0x${string}` => value.startsWith("0x");

const rpcString = async (
  client: PublicClient,
  method: string,
  params: ReadonlyArray<unknown>,
): Promise<`0x${string}`> => {
  const result: unknown = await client.transport.request({ method, params });
  if (typeof result !== "string" || !isHexData(result)) {
    throw new PolymarketError("malformed", `${method} answered a non-hex result`);
  }
  return result;
};

/**
 * The one corroborated chain read every fact in this app goes through: the primary client answers
 * first; when the host serves an independent endpoint both must answer identical bytes — a
 * disagreement is `mismatch`, a corroborator that cannot answer fails closed `unavailable`: a
 * missing cross-check is not permission to trust the primary alone.
 */
export const corroboratedRpc = async (
  networks: AppNetworks,
  method: string,
  params: ReadonlyArray<unknown>,
  mismatch: "unavailable" | "deployment-mismatch",
): Promise<`0x${string}`> => {
  let primary;
  try {
    primary = await rpcString(networks.client(NETWORK), method, params);
  } catch (error) {
    if (error instanceof PolymarketError) {
      throw error;
    }
    throw new PolymarketError("unavailable", "the Polygon endpoint could not answer a chain read");
  }
  const independent = networks.independentClient(NETWORK);
  if (independent.kind === "available") {
    const secondary = await rpcString(independent.client, method, params).catch(
      (error: unknown) => {
        throw new PolymarketError(
          "unavailable",
          "the host endpoint could not answer a chain read",
          {
            cause: error,
          },
        );
      },
    );
    if (primary.toLowerCase() !== secondary.toLowerCase()) {
      throw new PolymarketError(
        mismatch,
        "the chain RPC and the host endpoint disagree on a read result",
      );
    }
  }
  return primary;
};

export function createPolymarketChain(networks: AppNetworks): PolymarketChain {
  const read = async (to: `0x${string}`, data: `0x${string}`): Promise<`0x${string}`> =>
    corroboratedRpc(networks, "eth_call", [{ to, data }, "latest"], "unavailable");

  const uint = async (to: `0x${string}`, data: `0x${string}`, what: string): Promise<bigint> =>
    decodeUint(await read(to, data), what);

  return {
    erc20Balance: async (token, owner) => uint(token, balanceOfData(owner), "the balanceOf read"),
    allowance: async (token, owner, spender) =>
      uint(token, allowanceData(owner, spender), "the allowance read"),
    paused: async (contract, asset) =>
      decodeBool(await read(contract, pausedData(asset)), "the paused read"),
    walletNonce: async (wallet) => uint(wallet, NONCE_DATA, "the nonce read"),
    ctfPositionIds: async (collateral, conditionId) => {
      const collections = await Promise.all(
        [1n, 2n].map(async (indexSet) =>
          decodeWord(
            await read(CONDITIONAL_TOKENS, collectionIdData(ZERO32, conditionId, indexSet)),
            "the getCollectionId read",
          ),
        ),
      );
      const ids = await Promise.all(
        collections.map(async (collection) =>
          uint(
            CONDITIONAL_TOKENS,
            positionIdData(collateral, collection),
            "the getPositionId read",
          ),
        ),
      );
      return [ids[0] ?? 0n, ids[1] ?? 0n];
    },
    ctfBalances: async (owner, ids) => {
      const values = decodeUintArray(
        await read(CONDITIONAL_TOKENS, balanceOfBatchData([owner, owner], ids)),
        "the balanceOfBatch read",
      );
      if (values.length !== 2) {
        throw new PolymarketError(
          "malformed",
          "the balanceOfBatch read did not answer two balances",
        );
      }
      return [values[0] ?? 0n, values[1] ?? 0n];
    },
    ctfPayout: async (conditionId) => {
      const [denominator, n0, n1] = await Promise.all([
        uint(CONDITIONAL_TOKENS, payoutDenominatorData(conditionId), "the payoutDenominator read"),
        uint(CONDITIONAL_TOKENS, payoutNumeratorData(conditionId, 0n), "the payoutNumerators read"),
        uint(CONDITIONAL_TOKENS, payoutNumeratorData(conditionId, 1n), "the payoutNumerators read"),
      ]);
      return { denominator, numerators: [n0, n1] };
    },
    v2Balance: async (ledger, owner, positionId) =>
      uint(ledger, balanceOf1155Data(owner, positionId), "the balanceOf read"),
    v2Result: async (module, conditionId31) =>
      decodeUintArray(await read(module, resultData(conditionId31)), "the getResult read"),
    v2Payout: async (ledger, positionId, amount) =>
      uint(ledger, payoutData(positionId, amount), "the getPayout read"),
    isApprovedForAll: async (ledger, owner, operator) =>
      decodeBool(await read(ledger, isApprovedForAllData(owner, operator)), "the operator read"),
  };
}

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
import { PUSD } from "./constants.ts";
import { PolymarketError } from "./errors.ts";
import { polygonBlock } from "./schemas.ts";
import { assertVenueRpc, PRODUCTION_VENUE } from "./venue.ts";
import type { PolymarketVenue } from "./venue.ts";

const ZERO32: `0x${string}` = `0x${"0".repeat(64)}`;
const verifiedTestClients = new WeakSet<PublicClient>();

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

const isHexData = (value: string): value is `0x${string}` => /^0x[0-9a-fA-F]*$/.test(value);

const rpcString = async (
  client: PublicClient,
  method: string,
  params: ReadonlyArray<unknown>,
): Promise<`0x${string}`> => {
  const result: unknown = await client.transport.request({ method, params }, { retryCount: 0 });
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
const verifyTestChainId = async (client: PublicClient, venue: PolymarketVenue): Promise<void> => {
  if (!venue.isTest || verifiedTestClients.has(client)) {
    return;
  }
  const actual = await rpcString(client, "eth_chainId", []);
  if (actual.toLowerCase() !== venue.chainIdHex) {
    throw new PolymarketError("invalid-input", "test route RPC answered wrong chainId");
  }
  verifiedTestClients.add(client);
};

export const corroboratedRpc = async (
  networks: AppNetworks,
  method: string,
  params: ReadonlyArray<unknown>,
  mismatch: "unavailable" | "deployment-mismatch",
  venue: PolymarketVenue = PRODUCTION_VENUE,
): Promise<`0x${string}`> => {
  assertVenueRpc(networks, venue);
  return corroborate(
    networks,
    venue,
    async (client) => {
      await verifyTestChainId(client, venue);
      return rpcString(client, method, params);
    },
    mismatch,
  );
};

const corroborate = async <T extends string>(
  networks: AppNetworks,
  venue: PolymarketVenue,
  read: (client: PublicClient) => Promise<T>,
  mismatch: "unavailable" | "deployment-mismatch",
): Promise<T> => {
  const primary = await read(networks.client(venue.network)).catch((error: unknown) => {
    throw error instanceof PolymarketError
      ? error
      : new PolymarketError("unavailable", "Polygon RPC unavailable", { cause: error });
  });
  const independent = networks.independentClient(venue.network);
  if (independent.kind === "available") {
    const secondary = await read(independent.client).catch((error: unknown) => {
      throw error instanceof PolymarketError
        ? error
        : new PolymarketError("unavailable", "Polygon RPC unavailable", { cause: error });
    });
    if (primary.toLowerCase() !== secondary.toLowerCase()) {
      throw new PolymarketError(
        mismatch,
        "the chain RPC and the host endpoint disagree on a read result",
      );
    }
  }
  return primary;
};

const blockAt = async (client: PublicClient, tag: string) => {
  const result: unknown = await client.transport.request(
    {
      method: "eth_getBlockByNumber",
      params: [tag, false],
    },
    { retryCount: 0 },
  );
  const block = polygonBlock.safeParse(result);
  if (!block.success || (tag !== "latest" && block.data.number !== tag)) {
    throw new PolymarketError("unavailable", "missing canonical Polygon block");
  }
  return block.data;
};

/** EIP-1898 binds the initial balance to the hash, even if the head moves during pagination. */
export async function pinCollateral(
  networks: AppNetworks,
  wallet: `0x${string}`,
  venue: PolymarketVenue = PRODUCTION_VENUE,
): Promise<{
  readonly hash: string;
  readonly total: bigint;
  readonly verify: () => Promise<void>;
}> {
  assertVenueRpc(networks, venue);
  const primary = networks.client(venue.network);
  const independent = networks.independentClient(venue.network);
  if (independent.kind === "unavailable") {
    throw new PolymarketError("unavailable", "cannot corroborate the collateral RPC");
  }
  const rpc: AppNetworks = { client: () => primary, independentClient: () => independent };
  if ((await corroboratedRpc(rpc, "eth_chainId", [], "unavailable", venue)) !== venue.chainIdHex) {
    throw new PolymarketError("unavailable", "collateral RPC is not Polygon");
  }
  const { number, hash } = await blockAt(primary, "latest");
  const call = { to: PUSD, data: balanceOfData(wallet) };
  const pinned = { blockHash: hash, requireCanonical: true };
  const balance = async (block: typeof pinned | "latest") =>
    decodeUint(
      await corroboratedRpc(rpc, "eth_call", [call, block], "unavailable", venue),
      "pUSD balanceOf",
    );
  const total = await balance(pinned);
  return {
    hash,
    total,
    verify: async () => {
      const canonical = await corroborate(
        rpc,
        venue,
        async (client) => {
          const block = await blockAt(client, number);
          return block.hash;
        },
        "unavailable",
      );
      if (canonical !== hash || (await balance("latest")) !== total) {
        throw new PolymarketError("unavailable", "Polygon collateral changed during the read");
      }
    },
  };
}

export function createPolymarketChain(
  networks: AppNetworks,
  venue: PolymarketVenue = PRODUCTION_VENUE,
): PolymarketChain {
  const ctf = venue.contracts.conditionalTokens;
  const read = async (to: `0x${string}`, data: `0x${string}`): Promise<`0x${string}`> =>
    corroboratedRpc(networks, "eth_call", [{ to, data }, "latest"], "unavailable", venue);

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
            await read(ctf, collectionIdData(ZERO32, conditionId, indexSet)),
            "the getCollectionId read",
          ),
        ),
      );
      const ids = await Promise.all(
        collections.map(async (collection) =>
          uint(
            ctf,
            positionIdData(collateral, collection),
            "the getPositionId read",
          ),
        ),
      );
      return [ids[0] ?? 0n, ids[1] ?? 0n];
    },
    ctfBalances: async (owner, ids) => {
      const values = decodeUintArray(
        await read(ctf, balanceOfBatchData([owner, owner], ids)),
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
        uint(ctf, payoutDenominatorData(conditionId), "the payoutDenominator read"),
        uint(ctf, payoutNumeratorData(conditionId, 0n), "the payoutNumerators read"),
        uint(ctf, payoutNumeratorData(conditionId, 1n), "the payoutNumerators read"),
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

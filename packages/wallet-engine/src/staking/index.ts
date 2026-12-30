/** Solana staking reads — display-only; nothing here influences a signed transaction. */
import { address, createAddressWithSeed } from "@solana/kit";

import { ChainError } from "@qntx/wallet-chains";
import { isSolanaAddress, PROGRAM_IDS } from "@qntx/wallet-chains/solana";

import type { SolanaRpc } from "../networks/controller.ts";
import type { DisplayYield } from "../yields/index.ts";

const U64_MAX = 18446744073709551615n;
const DECIMAL_UINT = /^(?:0|[1-9][0-9]*)$/;

const parseU64 = (v: unknown): bigint | undefined => {
  if (typeof v === "bigint") {
    return v >= 0n && v <= U64_MAX ? v : undefined;
  }
  if (typeof v === "number") {
    return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : undefined;
  }
  if (typeof v === "string" && DECIMAL_UINT.test(v)) {
    const parsed = BigInt(v);
    return parsed <= U64_MAX ? parsed : undefined;
  }
  return undefined;
};

export const STAKE_SEED_PREFIX = "stake:";
export const STAKE_SEED_BATCH = 10;
export const STAKE_SEED_LIMIT = 100;

export type ParsedStakeAccount = {
  readonly type: string;
  readonly staker: string | undefined;
  readonly withdrawer: string | undefined;
  readonly delegation:
    | {
        readonly voter: string;
        readonly activationEpoch: bigint;
        readonly deactivationEpoch: bigint;
      }
    | undefined;
};

/** A `getAccountInfo`/`getMultipleAccounts` (jsonParsed) value decoded for the Stake program. */
export const parseStakeAccount = (value: unknown): ParsedStakeAccount | undefined => {
  const parsed = obj(obj(obj(value)?.["data"])?.["parsed"]);
  const info = obj(parsed?.["info"]);
  const meta = obj(info?.["meta"]);
  const authorized = obj(meta?.["authorized"]);
  const type = parsed?.["type"];
  if (typeof type !== "string" || info === undefined) {
    return undefined;
  }
  const rawStake = info["stake"];
  let delegation: ParsedStakeAccount["delegation"];
  if (rawStake !== undefined && rawStake !== null) {
    const stakeObj = obj(rawStake);
    if (stakeObj === undefined) {
      return undefined;
    }
    const rawDelegation = stakeObj["delegation"];
    if (rawDelegation !== undefined && rawDelegation !== null) {
      const delegationObj = obj(rawDelegation);
      const activationEpoch = parseU64(delegationObj?.["activationEpoch"]);
      const deactivationEpoch = parseU64(delegationObj?.["deactivationEpoch"]);
      const voter = delegationObj?.["voter"];
      if (
        delegationObj === undefined ||
        activationEpoch === undefined ||
        deactivationEpoch === undefined ||
        typeof voter !== "string"
      ) {
        return undefined;
      }
      delegation = { voter, activationEpoch, deactivationEpoch };
    }
  }
  return {
    type,
    staker: typeof authorized?.["staker"] === "string" ? authorized["staker"] : undefined,
    withdrawer:
      typeof authorized?.["withdrawer"] === "string" ? authorized["withdrawer"] : undefined,
    delegation,
  };
};

export type StakePosition = {
  readonly address: string;
  readonly seed: string;
  readonly lamports: bigint;
  /**
   * Display approximation of the activation state — warmup and cooldown are rate-limited, so an
   * "active" account can still be partially activating and a "deactivating" one partly liquid.
   */
  readonly state: "initialized" | "activating" | "active" | "deactivating" | "inactive";
  /** Stake/withdraw authorities — absent when the account's parse carried none. */
  readonly staker?: string;
  readonly withdrawer?: string;
  readonly validator?: string;
  readonly activationEpoch?: bigint;
  readonly deactivationEpoch?: bigint;
};

export type StakeValidator = {
  readonly vote: string;
  readonly node: string;
  readonly commission: number;
  readonly activatedStake: bigint;
  readonly commissionBps: number;
  readonly apy?: DisplayYield;
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Record<string, unknown> | undefined => (isObject(v) ? v : undefined);

const epochOf = async (rpc: SolanaRpc): Promise<bigint> => {
  const epoch = parseU64(
    obj(await rpc.call("getEpochInfo", [{ commitment: "confirmed" }]))?.["epoch"],
  );
  if (epoch === undefined) {
    throw new ChainError("invalid-request", "getEpochInfo: malformed epoch");
  }
  return epoch;
};

/**
 * The account's stake accounts: every creatable `stake:<n>` seed (`0..STAKE_SEED_LIMIT - 1`)
 * derived under the Stake program, scanned in fixed batches of `STAKE_SEED_BATCH`. Activation state
 * is derived from the parsed delegation and the current epoch (Agave 3.x dropped
 * `getStakeActivation`).
 */
export const stakePositions = async (
  rpc: SolanaRpc,
  owner: string,
): Promise<ReadonlyArray<StakePosition>> => {
  const epoch = await epochOf(rpc);
  const positions: StakePosition[] = [];
  for (let start = 0; start < STAKE_SEED_LIMIT; start += STAKE_SEED_BATCH) {
    const seeds = Array.from(
      { length: STAKE_SEED_BATCH },
      (_, i) => STAKE_SEED_PREFIX + (start + i),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- seed batches are sequential by design
    const derived = await Promise.all(
      seeds.map(async (seed) =>
        createAddressWithSeed({
          baseAddress: address(owner),
          programAddress: address(PROGRAM_IDS.stake),
          seed,
        }),
      ),
    );
    const result = obj(
      // oxlint-disable-next-line eslint/no-await-in-loop -- batch reads are sequential by design
      await rpc.call("getMultipleAccounts", [
        derived.map(String),
        { encoding: "jsonParsed", commitment: "confirmed" },
      ]),
    );
    const list = result?.["value"];
    if (!Array.isArray(list) || list.length !== derived.length) {
      throw new ChainError("invalid-request", "getMultipleAccounts: malformed value");
    }
    for (const [i, stakeAddress] of derived.entries()) {
      const value: unknown = list[i];
      if (value === null) {
        continue;
      }
      const account = obj(value);
      if (account === undefined) {
        throw new ChainError("invalid-request", "getMultipleAccounts: malformed value");
      }
      if (account["owner"] !== PROGRAM_IDS.stake || obj(account["data"])?.["program"] !== "stake") {
        throw new ChainError("invalid-request", "getMultipleAccounts: unexpected stake account");
      }
      const parsed = parseStakeAccount(account);
      if (parsed === undefined) {
        throw new ChainError("invalid-request", "getMultipleAccounts: malformed stake account");
      }
      const lamports = parseU64(account["lamports"]);
      if (lamports === undefined) {
        throw new ChainError("invalid-request", "getMultipleAccounts: malformed lamports");
      }
      const { delegation } = parsed;
      const base = {
        address: String(stakeAddress),
        seed: STAKE_SEED_PREFIX + (start + i),
        lamports,
        ...(parsed.staker === undefined ? {} : { staker: parsed.staker }),
        ...(parsed.withdrawer === undefined ? {} : { withdrawer: parsed.withdrawer }),
      };
      if (delegation === undefined) {
        positions.push({ ...base, state: "initialized" });
        continue;
      }
      const { activationEpoch, deactivationEpoch, voter } = delegation;
      const state =
        deactivationEpoch === U64_MAX
          ? activationEpoch >= epoch
            ? "activating"
            : "active"
          : deactivationEpoch < epoch
            ? "inactive"
            : "deactivating";
      positions.push({
        ...base,
        state,
        validator: voter,
        activationEpoch,
        deactivationEpoch,
      });
    }
  }
  return positions;
};

const parseVoteStake = (v: unknown): bigint | undefined => {
  // JSON numbers above 2^53 arrive already rounded by JSON.parse; exact values need a string.
  if (typeof v === "number") {
    if (!Number.isInteger(v) || v < 0) {
      return undefined;
    }
    const parsed = BigInt(v);
    return parsed <= U64_MAX ? parsed : undefined;
  }
  return parseU64(v);
};

const parseVoteEntry = (raw: unknown): StakeValidator => {
  const entry = obj(raw);
  if (entry === undefined) {
    throw new ChainError("invalid-request", "getVoteAccounts: malformed value");
  }
  const vote = entry["votePubkey"];
  if (typeof vote !== "string" || !isSolanaAddress(vote)) {
    throw new ChainError("invalid-request", "getVoteAccounts: malformed votePubkey");
  }
  const node = entry["nodePubkey"];
  if (typeof node !== "string" || !isSolanaAddress(node)) {
    throw new ChainError("invalid-request", "getVoteAccounts: malformed nodePubkey");
  }
  const activatedStake = parseVoteStake(entry["activatedStake"]);
  if (activatedStake === undefined) {
    throw new ChainError("invalid-request", "getVoteAccounts: malformed activatedStake");
  }
  const { commission } = entry;
  if (
    typeof commission !== "number" ||
    !Number.isInteger(commission) ||
    commission < 0 ||
    commission > 100
  ) {
    throw new ChainError("invalid-request", "getVoteAccounts: malformed commission");
  }
  const bps = entry["inflationRewardsCommissionBps"];
  let commissionBps: number;
  if (bps === undefined) {
    commissionBps = commission * 100;
  } else if (typeof bps === "number" && Number.isInteger(bps) && bps >= 0 && bps <= 10000) {
    commissionBps = bps;
  } else {
    throw new ChainError(
      "invalid-request",
      "getVoteAccounts: malformed inflationRewardsCommissionBps",
    );
  }
  return {
    vote,
    node,
    commission,
    commissionBps,
    activatedStake,
  };
};

/**
 * Current (not delinquent) vote accounts, most activated stake first, plus all activated stake.
 * Display only.
 */
export const stakeValidators = async (
  rpc: SolanaRpc,
): Promise<{ readonly validators: ReadonlyArray<StakeValidator>; readonly totalStake: bigint }> => {
  const result = obj(await rpc.call("getVoteAccounts", [{ commitment: "confirmed" }]));
  const rawCurrent = result?.["current"];
  const rawDelinquent = result?.["delinquent"];
  if (!Array.isArray(rawCurrent) || !Array.isArray(rawDelinquent)) {
    throw new ChainError("invalid-request", "getVoteAccounts: malformed value");
  }
  const current: StakeValidator[] = [];
  let totalStake = 0n;
  for (const raw of rawCurrent) {
    const parsed = parseVoteEntry(raw);
    current.push(parsed);
    totalStake += parsed.activatedStake;
  }
  for (const raw of rawDelinquent) {
    totalStake += parseVoteEntry(raw).activatedStake;
  }
  const validators = current.sort((a, b) =>
    b.activatedStake > a.activatedStake ? 1 : b.activatedStake < a.activatedStake ? -1 : 0,
  );
  return { validators, totalStake };
};

import { yieldPercent, accepts } from "../gateway/contract/index.ts";
import type { SolanaRpc } from "../networks/controller.ts";
import type { DisplayYield } from "./types.ts";

export type SolanaInflationInputs = {
  readonly epoch: number;
  readonly validatorRate: number;
  readonly slotsInEpoch: number;
  readonly supplyTotal: number;
  readonly at: number;
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Record<string, unknown> | undefined => (isObject(v) ? v : undefined);

/** Reads the consensus inputs of the inflation yield; `undefined` on any failure or guard. */
export const readSolanaInflation = async (
  rpc: SolanaRpc,
  now: () => number,
): Promise<SolanaInflationInputs | undefined> => {
  try {
    const [inflationRaw, epochRaw, supplyRaw] = await Promise.all([
      rpc.call("getInflationRate", []),
      rpc.call("getEpochInfo", [{ commitment: "confirmed" }]),
      rpc.call("getSupply", [{ commitment: "confirmed", excludeNonCirculatingAccountsList: true }]),
    ]);
    const inflation = obj(inflationRaw);
    const epoch = obj(epochRaw);
    const supplyValue = obj(obj(supplyRaw)?.["value"]);
    const epochNumber = epoch?.["epoch"];
    const validator = inflation?.["validator"];
    const slotsInEpoch = epoch?.["slotsInEpoch"];
    const total = supplyValue?.["total"];
    if (
      typeof epochNumber !== "number" ||
      inflation?.["epoch"] !== epochNumber ||
      typeof validator !== "number" ||
      !Number.isFinite(validator) ||
      validator < 0 ||
      validator >= 1 ||
      typeof slotsInEpoch !== "number" ||
      !Number.isSafeInteger(slotsInEpoch) ||
      slotsInEpoch <= 0 ||
      typeof total !== "number" ||
      !(total > 0)
    ) {
      return undefined;
    }
    return {
      epoch: epochNumber,
      validatorRate: validator,
      slotsInEpoch,
      supplyTotal: total,
      at: now(),
    };
  } catch {
    return undefined;
  }
};

const SLOTS_PER_YEAR = 365.242199 * 24 * 60 * 60 * 2.5;

/**
 * One validator's delegator APY: the inflation yield net of commission, excluding validator
 * performance, MEV/Jito tips and block fees. Vote credits are not used: since Alpenglow (mainnet
 * 2026-10-21) `epochCredits` records reward lamports with the leader share split off, and SIMD-0701
 * renames the field — its semantics are in flux.
 */
export const solanaValidatorApy = (
  inputs: SolanaInflationInputs,
  totalStake: number,
  commissionBps: number,
): DisplayYield | undefined => {
  if (!(totalStake > 0) || totalStake > inputs.supplyTotal) {
    return undefined;
  }
  const epochYears = inputs.slotsInEpoch / SLOTS_PER_YEAR;
  const epochRate = (inputs.validatorRate * inputs.supplyTotal * epochYears) / totalStake;
  const r = epochRate * (1 - commissionBps / 10000);
  const percent = ((1 + r) ** (1 / epochYears) - 1) * 100;
  const text = percent.toFixed(2);
  return Number.isFinite(percent) && accepts(yieldPercent, text)
    ? { percent: text, at: inputs.at }
    : undefined;
};

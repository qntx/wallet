import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import { stakeValidators } from "../src/staking/index.ts";
import { readSolanaInflation, solanaValidatorApy } from "../src/yields/index.ts";

const vector = JSON.parse(readFileSync("../../vectors/yields/mainnet.json", "utf8"));
const NOW = 1796004564000;
const rpc = (over: Record<string, unknown> = {}, fail?: string) => ({
  call: async (method: string) => {
    await Promise.resolve();
    if (method === fail) {
      throw new Error("down");
    }
    if (method in over) {
      return over[method];
    }
    return vector.solana.rpc[method];
  },
});

describe("solana yield vector", () => {
  it("reproduces every oracle row", async () => {
    const reader = rpc();
    const [stakes, inputs] = await Promise.all([
      stakeValidators(reader),
      readSolanaInflation(reader, () => NOW),
    ]);
    expect(inputs).toBeDefined();
    const rows = new Map(
      stakes.validators.map((v) => [
        v.vote,
        {
          commissionBps: v.commissionBps,
          apy: solanaValidatorApy(inputs!, Number(stakes.totalStake), v.commissionBps),
        },
      ]),
    );
    for (const expected of vector.solana.expected.validators) {
      const row = rows.get(expected.vote);
      expect(row?.commissionBps).toBe(expected.commissionBps);
      expect(row?.apy?.percent).toBe(expected.apy);
      expect(row?.apy?.at).toBe(NOW);
    }
    expect(
      Math.abs(Number(stakes.totalStake) / vector.solana.expected.totalStake - 1),
    ).toBeLessThan(1e-6);
  });

  it.each([
    ["epoch mismatch", { getInflationRate: { ...vector.solana.rpc.getInflationRate, epoch: 1 } }],
    [
      "rate NaN",
      { getInflationRate: { ...vector.solana.rpc.getInflationRate, validator: Number.NaN } },
    ],
    [
      "rate negative",
      { getInflationRate: { ...vector.solana.rpc.getInflationRate, validator: -0.01 } },
    ],
    ["rate one", { getInflationRate: { ...vector.solana.rpc.getInflationRate, validator: 1 } }],
    ["supply zero", { getSupply: { value: { total: 0 } } }],
  ])("guards %s", async (_name, over) => {
    await expect(readSolanaInflation(rpc(over), () => NOW)).resolves.toBeUndefined();
  });

  it("a failed input read yields no inputs", async () => {
    await expect(readSolanaInflation(rpc({}, "getSupply"), () => NOW)).resolves.toBeUndefined();
  });

  it("guards total stake and percent bounds", () => {
    const inputs = {
      epoch: 1,
      validatorRate: 0.05,
      slotsInEpoch: 432000,
      supplyTotal: 100,
      at: NOW,
    };
    expect(solanaValidatorApy(inputs, 0, 0)).toBeUndefined();
    expect(solanaValidatorApy(inputs, 101, 0)).toBeUndefined();
    expect(solanaValidatorApy(inputs, 100, 10000)?.percent).toBe("0.00");
  });
});

// oxlint-disable vitest/expect-expect -- asserts through expectPrepareRefusal and rateOf
import { describe, expect, it } from "vite-plus/test";

import { ChainError } from "@qntx/wallet-chains";

import type { TrackedTransaction } from "../src/transactions/route.ts";
import { expectPrepareRefusal } from "./prepare-refusal.ts";
import type { Booted } from "./support/btc-world.ts";
import { ACCOUNT, NET, RECIP, VERIFY, world } from "./support/btc-world.ts";

const btcOf = (tx: TrackedTransaction): NonNullable<TrackedTransaction["btc"]> => {
  if (tx.btc === undefined) {
    throw new Error("the transaction carries no build record");
  }
  return tx.btc;
};

/** The prepared send's effective rate — fee over the record's vsize, within the selector's rounding. */
const rateOf = (tx: TrackedTransaction): number => {
  const btc = btcOf(tx);
  return btc.fee / btc.vsize;
};

const TIERS = [
  { tier: "slow", rate: 10 },
  { tier: "normal", rate: 20 },
  { tier: "fast", rate: 30 },
] as const;

const sendAtTier = async (
  booted: Booted,
  fee: "slow" | "normal" | "fast",
): Promise<TrackedTransaction> => {
  const prepared = await booted.ctl.prepareSend(
    { account: ACCOUNT, network: NET, to: RECIP, amount: 10_000n, fee },
    `req-${fee}`,
  );
  return prepared.submit(VERIFY, () => undefined);
};

describe("bitcoinFeeRates", () => {
  it("returns the cross-checked tier rates a send then builds at", async () => {
    const w = world({ independent: true });
    w.setFeeEstimates({ "1": 30, "3": 20, "6": 10, "144": 5 });
    w.setIndependentFeeEstimates({ "1": 30, "3": 20, "6": 10, "144": 5 });
    const booted = await w.boot();
    const rates = await booted.ctl.bitcoinFeeRates(NET);
    expect(rates).toStrictEqual([
      { tier: "slow", satPerVbyte: 10 },
      { tier: "normal", satPerVbyte: 20 },
      { tier: "fast", satPerVbyte: 30 },
    ]);
    for (const { tier, rate } of TIERS) {
      w.fund(rate, 100_000);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each send reserves change the next must see free
      const tx = await sendAtTier(booted, tier);
      expect(Math.abs(rateOf(tx) - rate)).toBeLessThan(1);
    }
  });

  it("a disagreeing independent lowers the rate and the send flags fee-mismatch", async () => {
    const w = world({ independent: true });
    w.setFeeEstimates({ "1": 50, "3": 20, "6": 10, "144": 5 });
    w.setIndependentFeeEstimates({ "1": 20, "3": 20, "6": 10, "144": 5 });
    const booted = await w.boot();
    const rates = await booted.ctl.bitcoinFeeRates(NET);
    expect(rates.find((r) => r.tier === "fast")?.satPerVbyte).toBe(20);
    w.fund(1, 100_000);
    const prepared = await booted.ctl.prepareSend(
      { account: ACCOUNT, network: NET, to: RECIP, amount: 10_000n, fee: "fast" },
      "req-1",
    );
    expect(prepared.checks).toContain("fee-mismatch");
    const tx = await prepared.submit(VERIFY, () => undefined);
    expect(Math.abs(rateOf(tx) - 20)).toBeLessThan(1);
  });

  it("an unreadable independent keeps the primary rates", async () => {
    const w = world({ independent: true });
    w.setFeeEstimates({ "1": 30, "3": 20, "6": 10, "144": 5 });
    w.setIndependentFeeEstimates(new TypeError("fetch failed"));
    const booted = await w.boot();
    const rates = await booted.ctl.bitcoinFeeRates(NET);
    expect(rates).toStrictEqual([
      { tier: "slow", satPerVbyte: 10 },
      { tier: "normal", satPerVbyte: 20 },
      { tier: "fast", satPerVbyte: 30 },
    ]);
    w.fund(1, 100_000);
    const prepared = await booted.ctl.prepareSend(
      { account: ACCOUNT, network: NET, to: RECIP, amount: 10_000n, fee: "fast" },
      "req-1",
    );
    expect(prepared.checks).toContain("reads-unverified");
    prepared.release();
  });

  it("a non-numeric primary estimate refuses no-fee-quote on both surfaces", async () => {
    const w = world();
    w.setFeeEstimates({ "1": 30, "3": "not-a-number", "6": 10, "144": 5 });
    const booted = await w.boot();
    await expectPrepareRefusal(booted.ctl.bitcoinFeeRates(NET), "no-fee-quote");
    w.fund(1, 100_000);
    await expectPrepareRefusal(
      booted.ctl.prepareSend(
        { account: ACCOUNT, network: NET, to: RECIP, amount: 10_000n, fee: "normal" },
        "req-1",
      ),
      "no-fee-quote",
    );
  });

  it("a non-bitcoin network is refused invalid-request", async () => {
    const w = world();
    const booted = await w.boot();
    const refused = booted.ctl.bitcoinFeeRates("eip155:1");
    await expect(refused).rejects.toBeInstanceOf(ChainError);
    await expect(refused).rejects.toMatchObject({ code: "invalid-request" });
  });
});

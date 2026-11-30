// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { describe, expect, it } from "vite-plus/test";

import type { SparkAccountRef } from "@qntx/wallet/protocol";

import { preparePay } from "../src/payments/pay.ts";
import type { PayContext } from "../src/payments/pay.ts";
import type { SparkController } from "../src/spark/controller.ts";

const REF: SparkAccountRef = { walletId: "w", groupIndex: 0, network: "regtest" };
const SPARK_ADDR = "spark1pgssxqz4z8aeym5n7h2d0t4x9a4k5wd0hll4kh3w4c9wzmt9gnyrsvgj2ajxhh";
const BTC_ADDR = "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz";
const REGTEST_L1 = "bip122:0f9188f13cb7b2c71f2a335e3a4fc328";
const TOKEN = "btknrt1qqq0x8k7v4";

function rig(opts: { balance?: number; token?: bigint; exitFee?: number } = {}) {
  const state = {
    balance: opts.balance ?? 100_000,
    token: opts.token ?? 0n,
    holdsSats: false,
    holdsToken: false,
    exitFee: opts.exitFee ?? 100,
  };
  const spark = {
    availableSats: async () => Promise.resolve(state.balance),
    tokenAmount: async () => Promise.resolve(state.token),
    holdsOpenSats: () => state.holdsSats,
    holdsOpenToken: () => state.holdsToken,
    quoteExit: async (_ref: unknown, params: { amountSats: number }) =>
      Promise.resolve({ feeSats: state.exitFee, exitSats: params.amountSats + state.exitFee }),
  } as unknown as SparkController;
  const ctx: PayContext = {
    fetch: globalThis.fetch,
    now: () => 1_800_000_000_000,
    requestId: "req-1",
    spark,
  };
  return { ctx, spark, state };
}

describe("spark max payments", () => {
  it("the spark option resolves max to the fresh balance and tracks it", async () => {
    const f = rig({ balance: 42_000 });
    const action = await preparePay(f.ctx, {
      account: REF,
      option: { kind: "spark", address: SPARK_ADDR },
      amountSats: "max",
    });
    expect(action.display).toMatchObject({ kind: "transfer", amountSats: 42_000 });
    await expect(action.maxChanged?.()).resolves.toBe(false);
    f.state.balance = 41_000;
    await expect(action.maxChanged?.()).resolves.toBe(true);
  });

  it("a zero balance is refused", async () => {
    const f = rig({ balance: 0 });
    await expect(
      preparePay(f.ctx, {
        account: REF,
        option: { kind: "spark", address: SPARK_ADDR },
        amountSats: "max",
      }),
    ).rejects.toThrow("the balance is zero — nothing to send");
  });

  it("an open payment refuses the max and trips maxChanged when it appears", async () => {
    const f = rig();
    f.state.holdsSats = true;
    await expect(
      preparePay(f.ctx, {
        account: REF,
        option: { kind: "spark", address: SPARK_ADDR },
        amountSats: "max",
      }),
    ).rejects.toThrow("an earlier payment is still open");
    f.state.holdsSats = false;
    const action = await preparePay(f.ctx, {
      account: REF,
      option: { kind: "spark", address: SPARK_ADDR },
      amountSats: "max",
    });
    f.state.holdsSats = true;
    await expect(action.maxChanged?.()).resolves.toBe(true);
  });

  it("the token max resolves the fresh token balance", async () => {
    const f = rig({ token: 9999n });
    const action = await preparePay(f.ctx, {
      account: REF,
      option: { kind: "spark", address: SPARK_ADDR },
      token: { identifier: TOKEN, amount: "max" },
    });
    expect(action.display).toMatchObject({ kind: "token", amount: "9999" });
    await expect(action.maxChanged?.()).resolves.toBe(false);
    f.state.token = 9000n;
    await expect(action.maxChanged?.()).resolves.toBe(true);
  });

  it("a zero token balance is refused", async () => {
    const f = rig({ token: 0n });
    await expect(
      preparePay(f.ctx, {
        account: REF,
        option: { kind: "spark", address: SPARK_ADDR },
        token: { identifier: TOKEN, amount: "max" },
      }),
    ).rejects.toThrow("the token balance is zero — nothing to send");
  });

  it("an open token payment refuses the token max", async () => {
    const f = rig({ token: 100n });
    f.state.holdsToken = true;
    await expect(
      preparePay(f.ctx, {
        account: REF,
        option: { kind: "spark", address: SPARK_ADDR },
        token: { identifier: TOKEN, amount: "max" },
      }),
    ).rejects.toThrow("an earlier payment of this token is still open");
  });

  it("the bitcoin exit max is the balance minus the converged fee, capped by maxFeeSats", async () => {
    const f = rig({ balance: 50_000, exitFee: 300 });
    const action = await preparePay(f.ctx, {
      account: REF,
      option: { kind: "bitcoin", address: BTC_ADDR, network: REGTEST_L1 },
      amountSats: "max",
      maxFeeSats: 500,
    });
    expect(action.display).toMatchObject({ kind: "exit", amountSats: 49_700, feeSats: 300 });
    await expect(action.maxChanged?.()).resolves.toBe(false);
    f.state.balance = 49_000;
    await expect(action.maxChanged?.()).resolves.toBe(true);
  });

  it("an exit max whose fee exceeds maxFeeSats is refused", async () => {
    const f = rig({ balance: 50_000, exitFee: 600 });
    await expect(
      preparePay(f.ctx, {
        account: REF,
        option: { kind: "bitcoin", address: BTC_ADDR, network: REGTEST_L1 },
        amountSats: "max",
        maxFeeSats: 500,
      }),
    ).rejects.toThrow("quoted exit fee exceeds maxFeeSats");
  });

  it("an exit max the fee consumes entirely is refused", async () => {
    const f = rig({ balance: 100, exitFee: 100 });
    await expect(
      preparePay(f.ctx, {
        account: REF,
        option: { kind: "bitcoin", address: BTC_ADDR, network: REGTEST_L1 },
        amountSats: "max",
        maxFeeSats: 500,
      }),
    ).rejects.toThrow("the balance does not cover the exit fee — nothing is left to send");
  });

  it.each(["lightning", "lnurl-pay", "spark-invoice"] as const)(
    "the %s option refuses max",
    async (kind) => {
      const f = rig();
      const option =
        kind === "spark-invoice"
          ? { kind, invoice: "spk1stub", amountSats: 100 }
          : kind === "lightning"
            ? {
                kind,
                invoice: "lnbcrt210n1pjstub",
                amountSats: 21,
                expiresAt: 1_800_000_100_000,
              }
            : {
                kind,
                request: {
                  minSendableMsat: 1,
                  maxSendableMsat: 100_000_000,
                  commentAllowed: 0,
                  callback: "https://x.test/cb",
                  metadata: "[]",
                  description: "",
                },
              };
      await expect(
        preparePay(f.ctx, {
          account: REF,
          option: option as never,
          amountSats: "max",
          maxFeeSats: 10,
        }),
      ).rejects.toThrow(/"max" is a spark or bitcoin payment/);
    },
  );
});

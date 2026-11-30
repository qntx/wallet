import { describe, expect, it } from "vite-plus/test";

import type { RouteContext } from "../src/transactions/route.ts";
import { finishPrepared } from "../src/transactions/solana.ts";
import { prepareTron } from "../src/transactions/tron.ts";

/** A context whose every member throws when touched — the refusal must precede any use of it. */
const explodingCtx = (): RouteContext =>
  new Proxy(
    {},
    {
      get: () => {
        throw new Error("the refusal happened after a network read");
      },
    },
  ) as RouteContext;

describe("custom fees are EVM and Bitcoin only", () => {
  it("solana refuses a custom fee object before any read", async () => {
    await expect(
      finishPrepared(explodingCtx(), {
        account: { kind: "hd", walletId: "w", groupIndex: 0, template: "solana.bip44-change" },
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        from: "11111111111111111111111111111111",
        fee: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n },
        unsigned: {} as never,
        rpc: {} as never,
        independent: { kind: "not-needed" },
        apis: {} as never,
        intentOf: () => {
          throw new Error("unreachable");
        },
      }),
    ).rejects.toThrow("custom fees are EVM and Bitcoin only");
  });

  it("solana refuses a bitcoin-shaped custom fee too", async () => {
    await expect(
      finishPrepared(explodingCtx(), {
        account: { kind: "hd", walletId: "w", groupIndex: 0, template: "solana.bip44-change" },
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        from: "11111111111111111111111111111111",
        fee: { satPerVbyte: 5 },
        unsigned: {} as never,
        rpc: {} as never,
        independent: { kind: "not-needed" },
        apis: {} as never,
        intentOf: () => {
          throw new Error("unreachable");
        },
      }),
    ).rejects.toThrow("custom fees are EVM and Bitcoin only");
  });

  it("tron refuses a custom fee object before any read", async () => {
    await expect(
      prepareTron(explodingCtx(), {
        account: { kind: "hd", walletId: "w", groupIndex: 0, template: "tron.bip44" },
        network: "tron:728126428",
        to: "TJRyWwFs9wTFGZg3JbrVriFbNfCug5tDeC",
        amount: 1n,
        fee: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n },
      }),
    ).rejects.toThrow("custom fees are EVM and Bitcoin only");
  });
});

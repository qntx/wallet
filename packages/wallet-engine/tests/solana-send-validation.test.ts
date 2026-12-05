// oxlint-disable vitest/expect-expect -- asserts through expectPrepareRefusal
/**
 * `TransactionController.prepareSend` input validation for Solana sends: the memo rules run before
 * any I/O, and a reference duplicating the signer, the recipient or the mint is invalid input — the
 * compiler would merge it into that account's role.
 */
import { describe, expect, it } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { chains } from "@qntx/wallet/chains";

import { NetworkController } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import { expectPrepareRefusal } from "./prepare-refusal.ts";
import { idleNetworkDeps } from "./send-helpers.ts";

const NET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const PAYER = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const RECIPIENT = "82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const REF = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const ACCOUNT = {
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template: "solana.bip44-change" as const,
};

const apis = {
  account: async () =>
    Promise.resolve({ template: "solana.bip44-change", network: NET, address: PAYER }),
  sign: async (): Promise<never> => Promise.reject(new Error("not implemented")),
  exportAccount: async (): Promise<never> => Promise.reject(new Error("not implemented")),
} as unknown as ReturnType<typeof chains>;

const boot = async (): Promise<TransactionController> => {
  const ctl = new TransactionController({
    wallet: {} as Wallet,
    networks: new NetworkController({
      ...idleNetworkDeps,
      fetch: async () => Promise.reject(new Error("no network in this test")),
      rpc: { [NET]: ["http://fake.local"] },
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      logger: { warn: () => {} },
    }),
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: (n) => new Uint8Array(n).fill(1),
    setTimer: () => () => undefined,
    now: () => 0,
    logger: { warn: () => {} },
    chains: apis,
  });
  await ctl.init();
  return ctl;
};

const SEND = {
  method: "send" as const,
  account: ACCOUNT,
  network: NET,
  to: RECIPIENT,
  amount: 1n,
  fee: "normal" as const,
};

describe("prepareSend solana input validation", () => {
  it("refuses a memo with a line break before any I/O", async () => {
    const ctl = await boot();
    await expectPrepareRefusal(
      ctl.prepareSend({ ...SEND, memo: "two\nlines" }, "r1"),
      "memo-invalid",
    );
  });

  it("accepts a valid memo shape at validation time (fails later only on the missing network)", async () => {
    const ctl = await boot();
    await expect(ctl.prepareSend({ ...SEND, memo: "order 1" }, "r1")).rejects.not.toMatchObject({
      code: "invalid-request",
    });
  });

  it("refuses a reference equal to the signer", async () => {
    const ctl = await boot();
    await expect(ctl.prepareSend({ ...SEND, references: [PAYER] }, "r1")).rejects.toMatchObject({
      code: "invalid-request",
    });
  });

  it("refuses a reference equal to the recipient", async () => {
    const ctl = await boot();
    await expect(ctl.prepareSend({ ...SEND, references: [RECIPIENT] }, "r1")).rejects.toMatchObject(
      { code: "invalid-request" },
    );
  });

  it("refuses a reference equal to the mint on an SPL send", async () => {
    const ctl = await boot();
    await expect(
      ctl.prepareSend({ ...SEND, token: MINT, decimals: 6, references: [MINT] }, "r1"),
    ).rejects.toMatchObject({ code: "invalid-request" });
  });

  it("a clean reference set passes validation (fails later only on the missing network)", async () => {
    const ctl = await boot();
    await expect(ctl.prepareSend({ ...SEND, references: [REF] }, "r1")).rejects.not.toMatchObject({
      code: "invalid-request",
    });
  });
});

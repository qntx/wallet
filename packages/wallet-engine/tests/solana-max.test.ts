// oxlint-disable vitest/expect-expect -- asserts through expectPrepareRefusal
// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58, base64 } from "@scure/base";
import { describe, expect, it } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { chains } from "@qntx/wallet/chains";

import type { Independent, NetworkController, SolanaRpc } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import type {
  AccountRef,
  PrepareParams,
  RouteContext,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { prepareSolana } from "../src/transactions/solana.ts";
import { approval } from "./approval.ts";
import { expectPrepareRefusal } from "./prepare-refusal.ts";
import { requestsWithBacking, snapshotBacking } from "./send-helpers.ts";

const NET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const FROM = base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(0x11)));
const TO = base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(0x22)));
const MINT = base58.encode(ed25519.getPublicKey(new Uint8Array(32).fill(0x33)));
const BLOCKHASH = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const ACCOUNT: AccountRef = {
  kind: "hd",
  walletId: "w",
  groupIndex: 0,
  template: "solana.bip44-change",
};
const RENT = 890_880;

const tokenAccountData = (amount: bigint): string => {
  const bytes = new Uint8Array(165);
  new DataView(bytes.buffer).setBigUint64(64, amount, true);
  return base64.encode(bytes);
};

type World = {
  balance: number;
  tokenAmount: bigint;
  /** When true the sender owns a token account; when false the recipient exists on chain. */
  ownsToken: boolean;
  recipientExists: boolean;
  independent: Independent<SolanaRpc>;
  txs: Readonly<Record<string, TrackedTransaction>>;
  /** `getRecentPrioritizationFees` answers — empty means every tier prices at zero priority. */
  prioFees: number[];
};

const answerRpc = (w: World) => {
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    await Promise.resolve();
    switch (method) {
      case "getLatestBlockhash":
        return { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100_000 } };
      case "getGenesisHash":
        return GENESIS;
      case "isBlockhashValid":
        return { context: { slot: 5000 }, value: true };
      case "getRecentPrioritizationFees":
        return w.prioFees.map((prioritizationFee) => ({ prioritizationFee }));
      case "getBalance":
        return { value: w.balance };
      case "getMinimumBalanceForRentExemption":
        return RENT;
      case "getTokenAccountsByOwner":
        return { value: w.ownsToken ? [{ pubkey: "x", account: {} }] : [] };
      case "getAccountInfo": {
        const target = String(params[0]);
        if (target === TO) {
          return { value: w.recipientExists ? { lamports: RENT, data: ["", "base64"] } : null };
        }
        if (target === MINT) {
          return {
            value: {
              lamports: RENT,
              owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
              data: [base64.encode(new Uint8Array(82)), "base64"],
            },
          };
        }
        // The source token account — data carries the amount at offset 64.
        return {
          value: {
            lamports: RENT,
            owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            data: [tokenAccountData(w.tokenAmount), "base64"],
          },
        };
      }
      case "getMultipleAccounts": {
        const watch = Array.isArray(params[0]) ? params[0] : [];
        return { value: watch.map(() => null) };
      }
      case "simulateTransaction": {
        const cfg = params[1] as Record<string, unknown> | undefined;
        const watch = (cfg?.["accounts"] as Record<string, unknown> | undefined)?.["addresses"];
        return {
          value: {
            err: null,
            logs: [],
            unitsConsumed: 6000,
            accounts: Array.isArray(watch) ? watch.map(() => null) : undefined,
          },
        };
      }
      case "getBlockHeight":
        return 99_000;
      case "getEpochInfo":
        return { absoluteSlot: 5000, blockHeight: 99_000, epoch: 200 };
      case "sendTransaction": {
        const wire = String(params[0]);
        return base58.encode(base64.decode(wire).slice(1, 65));
      }
      default:
        throw new Error(`unmocked ${method}`);
    }
  };
  return call;
};

const world = (over: Partial<World> = {}) => {
  const w: World = {
    balance: 1_000_000,
    tokenAmount: 0n,
    ownsToken: false,
    recipientExists: true,
    independent: { kind: "not-needed" },
    txs: {},
    prioFees: [],
    ...over,
  };
  return Object.assign(w, { api: { call: answerRpc(w) } });
};

const DEVNET = { id: NET, genesisHash: GENESIS, testnet: false } as const;

const ctx = (w: ReturnType<typeof world>): RouteContext => ({
  options: {
    networks: {
      solanaRpc: () => w.api,
      independentSolanaRpc: () => w.independent,
      info: () => DEVNET,
    } as never,
    wallet: {} as never,
    openStore: async () => Promise.resolve({} as never),
    random: (n: number) => new Uint8Array(n).fill(0x55),
    setTimer: () => () => {},
    now: () => 1_000_000,
    logger: { warn: () => {} },
    chains: {
      account: async () =>
        Promise.resolve({ template: "solana.bip44-change", network: NET, address: FROM }),
      sign: async () =>
        Promise.resolve({
          kind: "solana.transaction" as const,
          signature: new Uint8Array(64).fill(7),
        }),
    } as never,
  },
  transition: async (tx: TrackedTransaction, next: Partial<TrackedTransaction>) =>
    Promise.resolve({ ...tx, ...next }),
  track: () => {},
  txs: () => w.txs,
  newId: () => "tx-test",
});

const params = (over: Partial<PrepareParams> = {}): PrepareParams => ({
  account: ACCOUNT,
  network: NET,
  to: TO,
  amount: "max",
  fee: "normal",
  ...over,
});

const outflowOf = (prepared: {
  intent: { outflows: ReadonlyArray<{ amount: { amount: string } }> };
}): bigint => BigInt(prepared.intent.outflows[0]?.amount.amount ?? "0");

describe("solana max sends", () => {
  it("drains SOL to exactly zero when the sender holds no token or stake account", async () => {
    const w = world({ balance: 1_000_000 });
    // fee = 5000 (zero priority fees) — amount = balance − 5000, reserve 0.
    const prepared = await prepareSolana(ctx(w), params());
    expect(outflowOf(prepared)).toBe(995_000n);
    prepared.release();
  });

  it("keeps the rent-exempt reserve plus one signature fee when a token account exists", async () => {
    const w = world({ balance: 2_000_000, ownsToken: true });
    const prepared = await prepareSolana(ctx(w), params());
    expect(outflowOf(prepared)).toBe(BigInt(2_000_000 - 5000 - RENT - 5000));
    prepared.release();
  });

  it("refuses when the balance does not cover the fee", async () => {
    const w = world({ balance: 4000 });
    await expectPrepareRefusal(prepareSolana(ctx(w), params()), "insufficient-funds");
  });

  it("refuses a nonexistent recipient below the rent-exempt minimum", async () => {
    // balance − 5000 = 100_000 < RENT — the transfer would fail on rent.
    const w = world({ balance: 105_000, recipientExists: false });
    await expectPrepareRefusal(prepareSolana(ctx(w), params()), "insufficient-funds");
  });

  it("a nonexistent recipient at or above the rent minimum is fine", async () => {
    const w = world({ recipientExists: false });
    w.balance = RENT + 10_000;
    const prepared = await prepareSolana(ctx(w), params());
    expect(outflowOf(prepared)).toBe(BigInt(RENT + 10_000 - 5000));
    prepared.release();
  });

  it("refuses while a transaction from this account is in flight", async () => {
    const tx: TrackedTransaction = {
      id: "tx-open",
      family: "solana",
      network: NET,
      account: "w",
      hash: "h",
      state: "submitted",
      intent: undefined,
      nonce: 0,
      submittedAt: 0,
      error: undefined,
    };
    const w = world({ txs: { "tx-open": tx } });
    await expect(prepareSolana(ctx(w), params())).rejects.toThrow(
      "an earlier transaction from this account is still pending — send the maximum after it confirms",
    );
  });

  it("an SPL max sends the source token account's whole amount", async () => {
    const w = world({ tokenAmount: 777_777n });
    const prepared = await prepareSolana(ctx(w), params({ token: MINT }));
    expect(outflowOf(prepared)).toBe(777_777n);
    prepared.release();
  });

  it("an SPL max with a zero balance is refused", async () => {
    const w = world({ tokenAmount: 0n });
    await expectPrepareRefusal(
      prepareSolana(ctx(w), params({ token: MINT })),
      "insufficient-token-balance",
    );
  });

  it("a failing independent endpoint flags reads-unverified and resolves on the primary", async () => {
    const w = world({ balance: 1_000_000 });
    const healthy = w.api.call;
    const down: SolanaRpc = {
      call: async (method, params) =>
        method === "getBalance"
          ? Promise.reject(new Error("endpoint down"))
          : healthy(method, params),
    };
    w.independent = { kind: "available", source: "host", client: down };
    const prepared = await prepareSolana(ctx(w), params());
    expect(prepared.checks).toContain("reads-unverified");
    expect(outflowOf(prepared)).toBe(995_000n);
    prepared.release();
  });

  it("flags fee-exceeds-amount when the fee reaches the resolved maximum", async () => {
    // resolved = 6000 − 5000 = 1000 — the 5000-lamport fee reaches it.
    const w = world({ balance: 6000 });
    const prepared = await prepareSolana(ctx(w), params());
    expect(outflowOf(prepared)).toBe(1000n);
    expect(prepared.checks).toContain("fee-exceeds-amount");
    prepared.release();
  });

  it("maxChanged tracks the balance for SOL and the amount for SPL", async () => {
    const w = world({ balance: 1_000_000 });
    const prepared = await prepareSolana(ctx(w), params());
    await expect(prepared.maxChanged?.()).resolves.toBe(false);
    w.balance = 900_000;
    await expect(prepared.maxChanged?.()).resolves.toBe(true);
    prepared.release();

    const wt = world({ tokenAmount: 500n });
    const spl = await prepareSolana(ctx(wt), params({ token: MINT }));
    await expect(spl.maxChanged?.()).resolves.toBe(false);
    wt.tokenAmount = 400n;
    await expect(spl.maxChanged?.()).resolves.toBe(true);
    spl.release();
  });
});

describe("quoteMaxSend on solana", () => {
  /* A real TransactionController over the same fake rpc, its networks surface stubbed down to
     what the solana route reads — btc-world.ts does the same for bitcoin. */
  const boot = async (w: ReturnType<typeof world>) => {
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const ctl = new TransactionController({
      wallet: {} as Wallet,
      networks: {
        info: () => ({ id: NET, family: "solana", genesisHash: GENESIS, testnet: false }),
        enabled: () => [],
        solanaRpc: () => w.api,
        independentSolanaRpc: () => w.independent,
      } as unknown as NetworkController,
      openStore: async () => Promise.resolve(createMemoryEngineStore(backing)),
      random: (n) => new Uint8Array(n).fill(0x55),
      setTimer: () => () => undefined,
      now: () => 1_000_000,
      logger: { warn: () => {} },
      chains: {
        account: async () =>
          Promise.resolve({ template: "solana.bip44-change", network: NET, address: FROM }),
        sign: async () =>
          Promise.resolve({
            kind: "solana.transaction" as const,
            signature: new Uint8Array(64).fill(7),
          }),
      } as unknown as ReturnType<typeof chains>,
    });
    await ctl.init();
    return { ctl, backing };
  };

  const VERIFY_PW = { kind: "password" as const, password: "pw" };

  const quoteParams = (fee: "slow" | "normal" | "fast" = "normal", token?: string) => {
    const { amount: _amount, ...rest } = params({
      fee,
      ...(token === undefined ? {} : { token, decimals: 6 }),
    });
    return rest;
  };

  const outflow = (display: unknown): bigint => {
    if (typeof display !== "object" || display === null || !("outflows" in display)) {
      throw new Error("not a chain intent");
    }
    const { outflows } = display as {
      outflows: ReadonlyArray<{ amount: { amount: string } }>;
    };
    return BigInt(outflows[0]?.amount.amount ?? "0");
  };

  const feeOf = (display: unknown): unknown => {
    if (typeof display !== "object" || display === null || !("fee" in display)) {
      throw new Error("not a chain intent");
    }
    return display.fee;
  };

  it("quotes what a max prepare resolves, at two fee inputs", async () => {
    // A varied prioritization-fee sample prices slow and fast apart.
    const w = world({
      balance: 1_000_000,
      prioFees: Array.from({ length: 100 }, (_, i) => (i + 1) * 1000),
    });
    const { ctl } = await boot(w);
    const { requests } = await requestsWithBacking(ctl);
    const slow = await requests.quoteMaxSend(quoteParams("slow"));
    const fast = await requests.quoteMaxSend(quoteParams("fast"));
    expect(slow.amount).not.toBe(fast.amount);

    const request = await requests.prepare({
      method: "send",
      ...quoteParams("slow"),
      amount: "max",
    });
    expect(slow.amount).toBe(outflow(request.display));
    expect(slow.fee).toStrictEqual(feeOf(request.display));
    // The fake answers simulateTransaction successfully, so the checks are exactly equal.
    expect(slow.checks).toStrictEqual(request.checks);
    requests.reject(request.id);
  });

  it("a quote reserves and persists nothing", async () => {
    const w = world({ balance: 1_000_000 });
    const { ctl, backing } = await boot(w);
    const { requests, backing: requestsBacking } = await requestsWithBacking(ctl);
    const requestsStoreBefore = snapshotBacking(requestsBacking);
    const transactionsStoreBefore = snapshotBacking(backing);
    const stateBefore = ctl.getState();
    await requests.quoteMaxSend(quoteParams("normal"));
    await requests.quoteMaxSend(quoteParams("fast"));
    await requests.quoteMaxSend(quoteParams("slow"));
    expect(requests.getState().requests).toStrictEqual({});
    expect(snapshotBacking(requestsBacking)).toBe(requestsStoreBefore);
    expect(snapshotBacking(backing)).toBe(transactionsStoreBefore);
    expect(ctl.getState()).toBe(stateBefore);
  });

  it("an SPL max quotes the whole token balance", async () => {
    const w = world({ tokenAmount: 777_777n });
    const { ctl } = await boot(w);
    const { requests } = await requestsWithBacking(ctl);
    const quote = await requests.quoteMaxSend(quoteParams("normal", MINT));
    expect(quote.amount).toBe(777_777n);
  });

  it("refuses a below-fee balance and a rent-short recipient exactly like prepare", async () => {
    const poor = world({ balance: 4000 });
    const { ctl } = await boot(poor);
    const { requests } = await requestsWithBacking(ctl);
    await expectPrepareRefusal(requests.quoteMaxSend(quoteParams()), "insufficient-funds");
    await expectPrepareRefusal(
      requests.prepare({ method: "send", ...quoteParams(), amount: "max" }),
      "insufficient-funds",
    );

    const rent = world({ balance: 105_000, recipientExists: false });
    const { ctl: ctl2 } = await boot(rent);
    const { requests: requests2 } = await requestsWithBacking(ctl2);
    await expectPrepareRefusal(requests2.quoteMaxSend(quoteParams()), "insufficient-funds");
    await expectPrepareRefusal(
      requests2.prepare({ method: "send", ...quoteParams(), amount: "max" }),
      "insufficient-funds",
    );
  });

  it("refuses while a transaction is in flight, exactly like prepare", async () => {
    const w = world({ balance: 1_000_000 });
    const { ctl } = await boot(w);
    const { requests } = await requestsWithBacking(ctl);
    // A fixed-amount send approved and broadcast leaves a submitted transaction in the tracker.
    const fixed = await requests.prepare({
      method: "send",
      account: ACCOUNT,
      network: NET,
      to: TO,
      amount: 1000n,
      fee: "normal",
    });
    await requests.approve(fixed.id, "send", approval(fixed, VERIFY_PW));
    const message =
      "an earlier transaction from this account is still pending — send the maximum after it confirms";
    await expect(requests.quoteMaxSend(quoteParams())).rejects.toThrow(message);
    await expect(
      requests.prepare({ method: "send", ...quoteParams(), amount: "max" }),
    ).rejects.toThrow(message);
  });

  it("a changed balance changes the next quote", async () => {
    const w = world({ balance: 1_000_000 });
    const { ctl } = await boot(w);
    const { requests } = await requestsWithBacking(ctl);
    const first = await requests.quoteMaxSend(quoteParams());
    w.balance = 500_000;
    const second = await requests.quoteMaxSend(quoteParams());
    expect(second.amount).toBeLessThan(first.amount);
  });

  it("a locked vault refuses the quote like prepare", async () => {
    const w = world({ balance: 1_000_000 });
    const { ctl } = await boot(w);
    const { requests } = await requestsWithBacking(ctl);
    requests.lock();
    await expect(requests.quoteMaxSend(quoteParams())).rejects.toThrow(
      "requests require an unlocked vault",
    );
    await expect(
      requests.prepare({ method: "send", ...quoteParams(), amount: "max" }),
    ).rejects.toThrow("requests require an unlocked vault");
  });
});

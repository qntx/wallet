import { secp256k1 } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vite-plus/test";

import type { Event } from "@qntx/nostr";
import { encodeSparkAddress } from "@qntx/spark";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import { RequestController } from "../src/requests/controller.ts";
import type { RequestInput } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { SPARK_L1_NETWORK } from "../src/spark/l1.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import type {
  AccountRef,
  PrepareParams,
  PreparedRequest,
  SparkDepositTag,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { approval } from "./approval.ts";
import { bookDeps, simulateSolanaStub, tokensStub, realTimer } from "./send-helpers.ts";

const MAINNET_L1 = "bip122:000000000019d6689c085ae165831e93";
const REGTEST_L1 = "bip122:0f9188f13cb7b2c71f2a335e3a4fc328";
const SPARK: SparkAccountRef = { walletId: "w", groupIndex: 1, network: "mainnet" };
const FROM: AccountRef = { kind: "hd", walletId: "w", groupIndex: 1, template: "btc.bip84" };
const DEPOSIT_ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const RECEIVE_ADDRESS = "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3";
const VERIFY = { kind: "password", password: "pw" } as const;
const SPARK_ADDRESS = encodeSparkAddress({
  network: "mainnet",
  identityPublicKey: secp256k1.getPublicKey(new Uint8Array(32).fill(9), true),
});

const intentOf = (to: string) =>
  ({
    family: "bitcoin",
    network: MAINNET_L1,
    summary: "transfer",
    outflows: [{ to, amount: { asset: "btc", amount: "1000", decimals: 8 }, verified: true }],
    approvals: [],
    fee: undefined,
    warnings: [],
    verifiability: "full",
  }) as unknown as PreparedRequest["intent"];

function rig() {
  const sends: Array<{ params: PrepareParams; tag: SparkDepositTag | undefined }> = [];
  const calls: string[] = [];
  const transactions = {
    getState: () => ({ txs: {} }),
    prepareSend: async (
      params: PrepareParams,
      requestId: string,
      tag?: SparkDepositTag,
    ): Promise<PreparedRequest> => {
      sends.push({ params, tag });
      return Promise.resolve({
        txId: `tx-${requestId}`,
        account: params.account,
        network: params.network,
        intent: intentOf(params.to),
        checks: [],
        staleReason: () => undefined,
        submit: async () =>
          Promise.resolve({
            id: `tx-${requestId}`,
            family: "bitcoin",
            network: params.network,
            account: "w",
            hash: "ab".repeat(32),
            state: "submitted",
            intent: undefined,
            nonce: 0,
            ...(tag === undefined ? {} : { sparkDeposit: tag }),
            submittedAt: 0,
            error: undefined,
          } satisfies TrackedTransaction),
        release: () => {
          calls.push(`release ${requestId}`);
        },
      });
    },
    nextReceiveAddress: async (walletId: string, groupIndex: number, network: string) => {
      calls.push(`receive ${walletId}/${groupIndex}/${network}`);
      return Promise.resolve({ address: RECEIVE_ADDRESS, confirmed: true });
    },
  } as unknown as TransactionController;
  const exitQuote = { feeSats: 1 };
  const spark = {
    depositAddress: async (ref: SparkAccountRef) => {
      calls.push(`deposit-address ${ref.groupIndex}`);
      return Promise.resolve(DEPOSIT_ADDRESS);
    },
    quoteExit: async (_ref: SparkAccountRef, params: { amountSats: number }) => {
      calls.push(`quote-exit ${params.amountSats}`);
      return Promise.resolve({
        feeSats: exitQuote.feeSats,
        exitSats: params.amountSats + exitQuote.feeSats,
      });
    },
    withdraw: async (_ref: SparkAccountRef, params: { address: string }) => {
      calls.push(`withdraw ${params.address}`);
      return Promise.resolve({ id: "exit-1" });
    },
  } as unknown as SparkController;
  let counter = 0;
  const requests = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...bookDeps(),
    spark,
    nostrSign: async (_ref, _event): Promise<Event> => {
      await Promise.resolve();
      throw new Error("nostr-sign is not wired in this test");
    },
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => {
      await Promise.resolve();
      throw new Error("solana-sign is not wired in this test");
    },
    fetch: globalThis.fetch,
    random: (n) => {
      counter += 1;
      return new Uint8Array(n).fill(counter);
    },
    now: () => 1000,
    setTimer: realTimer,
    logger: { warn: () => undefined },
  });
  return { requests, sends, calls, exitQuote };
}

const deposit = (over: Partial<Extract<RequestInput, { method: "spark-deposit" }>> = {}) =>
  ({
    method: "spark-deposit",
    account: SPARK,
    from: FROM,
    amountSats: 50_000,
    fee: "normal",
    ...over,
  }) as const;

describe("spark deposit request", () => {
  it("sends to the static deposit address and the transaction carries the display tag", async () => {
    const r = rig();
    await r.requests.init();
    const request = await r.requests.prepare(deposit());
    expect(request.method).toBe("spark-deposit");
    expect(request.target).toBeUndefined();
    expect(request.network).toBe(MAINNET_L1);
    expect(r.sends).toStrictEqual([
      {
        params: {
          account: FROM,
          network: MAINNET_L1,
          to: DEPOSIT_ADDRESS,
          amount: 50_000n,
          fee: "normal",
        },
        tag: { walletId: "w", groupIndex: 1, network: "mainnet" },
      },
    ]);
    const tx = await r.requests.approve(request.id, "spark-deposit", approval(request, VERIFY));
    expect(tx.sparkDeposit).toStrictEqual({ walletId: "w", groupIndex: 1, network: "mainnet" });
  });

  it("passes explicitly named bitcoin inputs through to the send", async () => {
    const r = rig();
    await r.requests.init();
    const request = await r.requests.prepare(deposit({ inputs: [`${"ab".repeat(32)}:0`] }));
    expect(r.sends[0]?.params.inputs).toStrictEqual([`${"ab".repeat(32)}:0`]);
    expect(request.method).toBe("spark-deposit");
  });

  it("is not assessed for recipient risk", async () => {
    const r = rig();
    await r.requests.init();
    const request = await r.requests.prepare(deposit());
    expect(request.risk).toStrictEqual([]);
  });

  it("rejects a Spark network with no bitcoin counterpart", async () => {
    const r = rig();
    await r.requests.init();
    await expect(
      r.requests.prepare(deposit({ account: { ...SPARK, network: "testnet" as never } })),
    ).rejects.toThrow("unknown Spark network");
    expect(r.sends).toHaveLength(0);
  });

  it("rejects a bitcoin account from another wallet", async () => {
    const r = rig();
    await r.requests.init();
    await expect(
      r.requests.prepare(deposit({ from: { ...FROM, walletId: "other" } })),
    ).rejects.toThrow("same wallet");
    expect(r.sends).toHaveLength(0);
  });
});

describe("spark exit request", () => {
  const exit = (over: Partial<Extract<RequestInput, { method: "spark-exit" }>> = {}) =>
    ({
      method: "spark-exit",
      account: SPARK,
      amountSats: 100_000,
      maxFeeSats: 500,
      ...over,
    }) as const;

  it("exits to the group's next unused receive address and shows an exit", async () => {
    const r = rig();
    await r.requests.init();
    const request = await r.requests.prepare(exit());
    expect(r.calls).toContain(`receive w/1/${MAINNET_L1}`);
    expect(request.display).toMatchObject({
      family: "spark",
      kind: "exit",
      amountSats: 100_000,
      feeSats: 1,
      maxFeeSats: 500,
      receiver: RECEIVE_ADDRESS,
    });
    expect(request.risk).toStrictEqual([]);
    expect(request.checks).toStrictEqual([]);
    await r.requests.approve(request.id, "spark-exit", approval(request, VERIFY));
    expect(r.calls).toContain(`withdraw ${RECEIVE_ADDRESS}`);
  });

  it("refuses a quoted exit fee above the cap before any approval", async () => {
    const r = rig();
    r.exitQuote.feeSats = 600;
    await r.requests.init();
    await expect(r.requests.prepare(exit())).rejects.toMatchObject({
      category: "rejected",
    });
    expect(r.calls.filter((c) => c.startsWith("withdraw"))).toHaveLength(0);
  });

  it("records fee-exceeds-amount when the fee ceiling reaches the amount", async () => {
    const r = rig();
    await r.requests.init();
    const request = await r.requests.prepare(exit({ amountSats: 1000, maxFeeSats: 1000 }));
    expect(request.checks).toStrictEqual(["fee-exceeds-amount"]);
  });

  it("an unrelated Spark transfer still gets the recipient check", async () => {
    const r = rig();
    await r.requests.init();
    const request = await r.requests.prepare({
      method: "pay",
      account: SPARK,
      option: { kind: "spark", address: SPARK_ADDRESS },
      amountSats: 5,
    });
    expect(request.risk).toStrictEqual([{ code: "first-recipient", level: "warning" }]);
  });
});

describe("network table", () => {
  it("maps each Spark network to its bitcoin network", () => {
    expect(SPARK_L1_NETWORK).toStrictEqual({ mainnet: MAINNET_L1, regtest: REGTEST_L1 });
  });
});

describe("deposit persistence", () => {
  it("keeps the display tag across a restart", async () => {
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const open = () => {
      const store = createMemoryEngineStore(backing);
      return new TransactionController({
        wallet: {} as never,
        chains: {} as never,
        networks: {} as never,
        openStore: async () => Promise.resolve(store),
        random: (n) => new Uint8Array(n),
        setTimer: realTimer,
        now: () => 0,
        logger: { warn: () => undefined },
      });
    };
    const tx: TrackedTransaction = {
      id: "t1",
      family: "bitcoin",
      network: MAINNET_L1,
      account: "w",
      hash: "cd".repeat(32),
      state: "confirmed",
      intent: undefined,
      nonce: 0,
      sparkDeposit: { walletId: "w", groupIndex: 1, network: "mainnet" },
      submittedAt: 0,
      error: undefined,
    };
    backing.collections.set(
      "transactions",
      new Map([[tx.id, new TextEncoder().encode(JSON.stringify(tx))]]),
    );
    const first = open();
    await first.init();
    expect(first.getState().txs["t1"]?.sparkDeposit).toStrictEqual(tx.sparkDeposit);
    first.lock();
    const second = open();
    await second.init();
    expect(second.getState().txs["t1"]?.sparkDeposit).toStrictEqual(tx.sparkDeposit);
    second.lock();
  });
});

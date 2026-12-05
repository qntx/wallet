import { hex } from "@scure/base";
import { Address, NETWORK, OutScript, Transaction } from "@scure/btc-signer";
import { describe, expect, it } from "vite-plus/test";

import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import type { TransactionController } from "../src/transactions/controller.ts";
import type {
  BitcoinBuildSummary,
  PrepareParams,
  PreparedRequest,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { simulateSolanaStub, tokensStub, bookDeps, requestsFor } from "./send-helpers.ts";
import { ACCOUNT, CHANGE_ADDR, NET, RECIP, VERIFY, hashOf, world } from "./support/btc-world.ts";

const SEND = (amount: bigint | "max", fee: "slow" | "normal" | "fast" = "normal") => ({
  account: ACCOUNT,
  network: NET,
  to: RECIP,
  amount,
  fee,
});

const btcOf = (tx: TrackedTransaction): NonNullable<TrackedTransaction["btc"]> => {
  if (tx.btc === undefined) {
    throw new Error("the transaction carries no build record");
  }
  return tx.btc;
};

const psbtInputValue = (tx: Transaction, index: number): number => {
  const amount = tx.getInput(index).witnessUtxo?.amount;
  if (amount === undefined) {
    throw new Error("the fixture only builds segwit inputs");
  }
  return Number(amount);
};

const psbtOutputValue = (tx: Transaction, index: number): number => {
  const { amount } = tx.getOutput(index);
  if (amount === undefined) {
    throw new Error("a psbt output carries no amount");
  }
  return Number(amount);
};

const psbtOutputTotal = (tx: Transaction): number => {
  let total = 0;
  for (let i = 0; i < tx.outputsLength; i += 1) {
    total += psbtOutputValue(tx, i);
  }
  return total;
};

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) {
    throw new Error(what);
  }
  return value;
};

const inputsTotal = (summary: BitcoinBuildSummary): number =>
  summary.inputs.reduce((a, input) => a + input.value, 0);

const feeRateError = (summary: BitcoinBuildSummary, psbt: Transaction): number => {
  const fee = inputsTotal(summary) - psbtOutputTotal(psbt);
  return Math.abs(summary.feeRate * summary.vsize - fee) / fee;
};

const allFromParentOrOwn = (summary: BitcoinBuildSummary, parentHash: string): boolean =>
  summary.inputs.every((input) => input.outpoint.startsWith(`${parentHash}:`) || input.own);

const someFromParent = (summary: BitcoinBuildSummary, parentHash: string): boolean =>
  summary.inputs.some((input) => input.outpoint.startsWith(`${parentHash}:`));

const psbtChangeValue = (tx: Transaction): number => {
  for (let i = 0; i < tx.outputsLength; i += 1) {
    if (outputAddress(tx.getOutput(i)) === CHANGE_ADDR) {
      return psbtOutputValue(tx, i);
    }
  }
  throw new Error("the psbt carries no change output");
};

const withoutSummary = (seed: PreparedRequest): PreparedRequest => {
  const { bitcoin: _bitcoin, ...stripped } = seed;
  return stripped;
};

const stubbedPrepareSend = (
  inner: TransactionController,
  prepared: PreparedRequest,
): TransactionController =>
  new Proxy(inner, {
    get: (target, prop, receiver) => {
      if (prop === "prepareSend") {
        return async (_params: PrepareParams, _requestId: string) => Promise.resolve(prepared);
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });

/** The PSBT the fixture's signer was handed — the exact bytes the build summary describes. */
const signedPsbt = (
  w: { signedCalls: Array<{ request: unknown }> },
  index: number,
): Transaction => {
  const request = w.signedCalls[index]?.request;
  if (typeof request !== "object" || request === null || !("psbt" in request)) {
    throw new Error("the sign call carries no psbt");
  }
  return Transaction.fromPSBT(request.psbt as Uint8Array);
};

const inputOutpoints = (tx: Transaction): string[] => {
  const out: string[] = [];
  for (let i = 0; i < tx.inputsLength; i += 1) {
    const input = tx.getInput(i);
    out.push(`${hex.encode(input.txid ?? new Uint8Array())}:${String(input.index ?? -1)}`);
  }
  return out;
};

const outputAddress = (output: unknown): string | undefined => {
  if (typeof output !== "object" || output === null || !("script" in output)) {
    return undefined;
  }
  const { script } = output;
  return script instanceof Uint8Array && script.length > 0
    ? Address(NETWORK).encode(OutScript.decode(script))
    : undefined;
};

describe("bitcoin build summary", () => {
  it("a send with change: inputs, change and the fee rate all read off the PSBT", async () => {
    const w = world();
    w.fund(1, 100_000);
    const booted = await w.boot();
    const prepared = await booted.ctl.prepareSend(SEND(10_000n), "req-1");
    const summary = prepared.bitcoin;
    expect(summary).toBeDefined();
    const tx = await prepared.submit(VERIFY, () => undefined);

    const psbt = signedPsbt(w, 0);
    expect(summary?.inputs.map((i) => i.outpoint)).toStrictEqual(inputOutpoints(psbt));
    expect(summary?.inputs.every((i) => i.own)).toBe(true);
    for (let i = 0; i < psbt.inputsLength; i += 1) {
      expect(summary?.inputs[i]?.value).toBe(psbtInputValue(psbt, i));
    }

    expect(summary?.change).toHaveLength(1);
    expect(summary?.change[0]?.address).toBe(CHANGE_ADDR);
    expect(summary?.change[0]?.value).toBe(psbtChangeValue(psbt));

    expect(feeRateError(need(summary, "the build carries no summary"), psbt)).toBeLessThan(1e-9);
    expect(summary?.vsize).toBe(btcOf(tx).vsize);
  });

  it("a sweep has no change", async () => {
    const w = world();
    w.fund(1, 100_000);
    const booted = await w.boot();
    const prepared = await booted.ctl.prepareSend(SEND("max"), "req-1");
    expect(prepared.bitcoin?.change).toStrictEqual([]);
    expect(prepared.bitcoin?.inputs.every((i) => i.own)).toBe(true);
    prepared.release();
  });

  it("speed-up and cancel replacements carry the build of their own PSBT", async () => {
    const w = world();
    w.fund(1, 100_000);
    const booted = await w.boot();
    const prepared = await booted.ctl.prepareSend(SEND(10_000n), "req-1");
    const original = await prepared.submit(VERIFY, () => undefined);

    const speedUp = await booted.ctl.prepareReplacement(
      { method: "speed-up", txId: original.id },
      "req-2",
    );
    expect(speedUp.bitcoin).toBeDefined();
    await speedUp.submit(VERIFY, () => undefined);
    const speedPsbt = signedPsbt(w, 1);
    expect(speedUp.bitcoin?.inputs.map((i) => i.outpoint)).toStrictEqual(inputOutpoints(speedPsbt));

    const cancel = await booted.ctl.prepareReplacement(
      { method: "cancel", txId: original.id },
      "req-3",
    );
    expect(cancel.bitcoin).toBeDefined();
    await cancel.submit(VERIFY, () => undefined);
    const cancelPsbt = signedPsbt(w, 2);
    expect(cancelPsbt.outputsLength).toBe(1);
    expect(cancel.bitcoin?.change).toHaveLength(1);
    expect(cancel.bitcoin?.change[0]?.address).toBe(outputAddress(cancelPsbt.getOutput(0)));
    expect(cancel.bitcoin?.change[0]?.value).toBe(psbtOutputValue(cancelPsbt, 0));
  });

  it("a CPFP child's inputs are the parent's own outputs", async () => {
    const w = world();
    w.fund(1, 100_000);
    const booted = await w.boot();
    const prepared = await booted.ctl.prepareSend(SEND(10_000n), "req-1");
    const parent = await prepared.submit(VERIFY, () => undefined);

    w.expose(parent);
    const child = await booted.ctl.prepareCpfp(
      {
        method: "cpfp",
        account: ACCOUNT,
        network: NET,
        txid: hashOf(parent),
        fee: { satPerVbyte: 50 },
      },
      "req-2",
    );
    expect(child.bitcoin).toBeDefined();
    const parentHash = hashOf(parent);
    expect(child.bitcoin?.inputs.length).toBeGreaterThan(0);
    const childSummary = need(child.bitcoin, "the child carries no summary");
    expect(allFromParentOrOwn(childSummary, parentHash)).toBe(true);
    expect(someFromParent(childSummary, parentHash)).toBe(true);
    child.release();
  });

  it("a cpfp of an incoming unconfirmed payment: no target, no parentId, summary present", async () => {
    const w = world();
    const incoming = w.fund(1, 50_000, false);
    w.setStatus(incoming.txid, { confirmed: false });
    w.setTxMeta(incoming.txid, { fee: 560, weight: 560 });
    const booted = await w.boot();
    const requests = await requestsFor(booted.ctl);
    const request = await requests.prepare({
      method: "cpfp",
      account: ACCOUNT,
      network: NET,
      txid: incoming.txid,
      fee: { satPerVbyte: 20 },
    });
    expect(request.target).toBeUndefined();
    expect(request.bitcoin).toBeDefined();
    expect(request.bitcoin?.inputs).toHaveLength(1);
    expect(request.bitcoin?.inputs[0]?.outpoint).toBe(`${incoming.txid}:0`);
    const child = await requests.approve(request.id, "cpfp", {
      verify: VERIFY,
      acknowledged: { risk: [], checks: [] },
    });
    expect(child.parentId).toBeUndefined();
  });

  it("requests.prepare plumbs the same summary onto the PendingRequest", async () => {
    const w = world();
    w.fund(1, 100_000);
    const booted = await w.boot();
    let counter = 0;
    const requests = new RequestController({
      phishing: { check: () => "clear" as const },
      blindSigning: () => false,
      simulateSolana: simulateSolanaStub,
      tokens: tokensStub,
      transactions: booted.ctl,
      ...bookDeps(),
      spark: {} as unknown as SparkController,
      nostrSign: async () => Promise.reject(new Error("unused")),
      bitcoinPrepare: async () => Promise.reject(new Error("unused")),
      bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
      bitcoinSign: async () => Promise.reject(new Error("unused")),
      solanaSign: async () => Promise.reject(new Error("unused")),
      fetch: globalThis.fetch,
      random: (n) => {
        counter += 1;
        return new Uint8Array(n).fill(counter % 251);
      },
      now: () => 1000,
      setTimer: () => () => undefined,
      logger: { warn: () => undefined },
    });
    await requests.init();
    const request = await requests.prepare({
      method: "send",
      account: ACCOUNT,
      network: NET,
      to: RECIP,
      amount: 10_000n,
      fee: "normal",
    });
    expect(request.bitcoin).toBeDefined();
    expect(request.bitcoin?.inputs.length).toBeGreaterThan(0);
    expect(request.bitcoin?.change).toHaveLength(1);
    expect(request.bitcoin?.vsize).toBeGreaterThan(0);
  });

  it("a build without a bitcoin summary surfaces none on the PendingRequest", async () => {
    const w = world();
    w.fund(1, 100_000);
    const booted = await w.boot();
    const seed = await booted.ctl.prepareSend(SEND(10_000n), "req-seed");
    seed.release();
    const stubbed = stubbedPrepareSend(booted.ctl, withoutSummary(seed));
    let counter = 0;
    const requests = new RequestController({
      phishing: { check: () => "clear" as const },
      blindSigning: () => false,
      simulateSolana: simulateSolanaStub,
      tokens: tokensStub,
      transactions: stubbed,
      ...bookDeps(),
      spark: {} as unknown as SparkController,
      nostrSign: async () => Promise.reject(new Error("unused")),
      bitcoinPrepare: async () => Promise.reject(new Error("unused")),
      bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
      bitcoinSign: async () => Promise.reject(new Error("unused")),
      solanaSign: async () => Promise.reject(new Error("unused")),
      fetch: globalThis.fetch,
      random: (n) => {
        counter += 1;
        return new Uint8Array(n).fill(counter % 251);
      },
      now: () => 1000,
      setTimer: () => () => undefined,
      logger: { warn: () => undefined },
    });
    await requests.init();
    const request = await requests.prepare({
      method: "send",
      account: ACCOUNT,
      network: NET,
      to: RECIP,
      amount: 10_000n,
      fee: "normal",
    });
    expect(request.bitcoin).toBeUndefined();
  });
});

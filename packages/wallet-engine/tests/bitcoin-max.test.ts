// oxlint-disable vitest/expect-expect -- asserts through expectPrepareRefusal
// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { HDKey } from "@scure/bip32";
import { NETWORK, p2wpkh, Transaction } from "@scure/btc-signer";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { scripthash } from "../src/chains/bitcoin-scan.ts";
import { createBitcoinRoute } from "../src/transactions/bitcoin.ts";
import type { RouteContext, SignParams, TrackedTransaction } from "../src/transactions/route.ts";
import { expectPrepareRefusal } from "./prepare-refusal.ts";
import { requestsWithBacking, routeReplace, routeSend, snapshotBacking } from "./send-helpers.ts";
import {
  ACCOUNT as BTC_ACCOUNT,
  flush,
  NET as BTC_NET,
  RECIP as BTC_RECIP,
  VERIFY as BTC_VERIFY,
  world as btcWorld,
} from "./support/btc-world.ts";

const HD = HDKey.fromMasterSeed(new Uint8Array(64).fill(1)).derive("m/84'/0'/0'");
const PUB = HD.deriveChild(0).deriveChild(0);
const TO_ADDR = p2wpkh(PUB.publicKey!, NETWORK).address;
const TXID = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

const { script } = p2wpkh(PUB.publicKey!, NETWORK);

const OUR_HASH = scripthash(TO_ADDR, NETWORK);
const PREVS = new Map<string, Uint8Array>();
const funding = (seed: number, value: number): { txid: string; raw: Uint8Array } => {
  const prev = new Transaction({ version: 2 });
  prev.addInput({ txid: TXID(seed), index: 0, sequence: 0xffffffff });
  prev.addOutput({ script, amount: BigInt(value) });
  const raw = prev.toBytes(true, false);
  PREVS.set(prev.id, raw);
  return { txid: prev.id, raw };
};
const DEFAULT_UTXOS = [
  { txid: funding(1, 50_000).txid, vout: 0, value: 50_000 },
  { txid: funding(2, 30_000).txid, vout: 0, value: 30_000 },
];
let utxoList = [...DEFAULT_UTXOS];
const setUtxos = (list: ReadonlyArray<{ txid: string; vout: number; value: number }>): void => {
  utxoList = [...list];
};

/** The esplora `/fee-estimates` answer — mutable per test. Keys are confirmation targets. */
let feeEstimates: Record<string, number> = { "1": 20, "3": 10, "6": 5, "144": 1 };
let independentEstimates: Record<string, number> | undefined;

const get = (url: string): unknown => {
  const sh = /^\/scripthash\/([0-9a-f]{64})\/(txs|utxo)$/.exec(url);
  if (sh !== null) {
    if (sh[1] !== OUR_HASH) {
      return [];
    }
    return sh[2] === "txs"
      ? utxoList.map((u) => ({ txid: u.txid }))
      : utxoList.map((u) => ({ ...u, status: { confirmed: true, block_height: 1 } }));
  }
  if (url === "/fee-estimates") {
    return feeEstimates;
  }
  const hm = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(url);
  if (hm !== null) {
    return Buffer.from(PREVS.get(hm[1] ?? "") ?? new Uint8Array()).toString("hex");
  }
  const m = /^\/tx\/([0-9a-f]{64})$/.exec(url);
  if (m !== null) {
    const u = utxoList.find((x) => x.txid === m[1]);
    return {
      vin: [{}],
      vout: [
        {
          scriptpubkey: Buffer.from(script).toString("hex"),
          scriptpubkey_address: TO_ADDR,
          value: u?.value ?? 0,
        },
      ],
      status: { confirmed: true, block_height: 1 },
    };
  }
  return { confirmed: false };
};
const esploraStub = {
  get: async (u: string) => Promise.resolve(get(u)),
  post: async (_u: string, body: string) => {
    const raw = new Uint8Array(Buffer.from(body, "hex"));
    const { id } = Transaction.fromRaw(raw, { allowUnknownInputs: true });
    PREVS.set(id, raw);
    return Promise.resolve(id);
  },
};
const independentStub = {
  get: async (u: string) => {
    if (u === "/fee-estimates" && independentEstimates !== undefined) {
      return Promise.resolve(independentEstimates);
    }
    return Promise.resolve(get(u));
  },
  post: esploraStub.post,
};

const signedCalls: SignParams[] = [];
let route = createBitcoinRoute();
let independentMode:
  | { kind: "not-needed" }
  | { kind: "unavailable" }
  | { kind: "available"; source: "host"; client: typeof independentStub } = { kind: "not-needed" };
let id = 0;
const nextId = (): string => {
  id += 1;
  return `tx-${id}`;
};
const btcOf = (tx: TrackedTransaction): NonNullable<TrackedTransaction["btc"]> => {
  if (tx.btc === undefined) {
    throw new Error("no btc record");
  }
  return tx.btc;
};
const ctx = (transitions: TrackedTransaction[] = []): RouteContext => ({
  options: {
    networks: {
      esplora: () => esploraStub,
      independentEsplora: () => independentMode,
    } as never,
    wallet: {} as never,
    openStore: async () => Promise.resolve({} as never),
    random: (n: number) => new Uint8Array(n).fill(0xaa),
    setTimer: () => () => {},
    now: () => 0,
    logger: { warn: () => {} },
    chains: {
      account: async (p: { groupIndex: number }) =>
        Promise.resolve({
          template: "btc.bip84",
          network: "bip122:000000000019d6689c085ae165831e93",
          groupIndex: p.groupIndex,
          xpub: HD.publicExtendedKey,
          fingerprint: "00000000",
          path: "m/84'/0'/0'",
          changeMark: 0,
          confirmed: true,
        }),
      sign: async (p: SignParams) => {
        signedCalls.push(p);
        const req = p.request;
        if (req.kind !== "bitcoin.psbt") {
          return Promise.reject(new Error("wrong kind"));
        }
        const tx = Transaction.fromPSBT(req.psbt);
        for (let i = 0; i < tx.inputsLength; i += 1) {
          const input = tx.getInput(i);
          const deriv =
            input.bip32Derivation?.[0]?.[1].path ?? input.tapBip32Derivation?.[0]?.[1].der.path;
          const path = deriv ?? [0, 0];
          const key = HD.deriveChild(path.at(-2) ?? 0).deriveChild(path.at(-1) ?? 0);
          tx.signIdx(key.privateKey!, i);
        }
        return { kind: "bitcoin.psbt", signedPsbt: tx.toPSBT() };
      },
    } as never,
  },
  transition: async (tx, next) => {
    const out = { ...tx, ...next };
    transitions.push(out);
    return Promise.resolve(out);
  },
  track: () => {},
  txs: () => ({}),
  newId: nextId,
});

const VERIFY = { kind: "password" as const, password: "pw" };
const SEND_TO = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

describe("bitcoin max sweep", () => {
  beforeEach(() => {
    independentMode = { kind: "not-needed" };
    feeEstimates = { "1": 20, "3": 10, "6": 5, "144": 1 };
    independentEstimates = undefined;
    route = createBitcoinRoute();
    signedCalls.length = 0;
    setUtxos(DEFAULT_UTXOS);
  });

  const sendMax = async (
    c: RouteContext,
    fee: "slow" | "fast" | { satPerVbyte: number } = "slow",
    inputs?: ReadonlyArray<string>,
  ): Promise<TrackedTransaction> =>
    routeSend(route, c, {
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
      network: "bip122:000000000019d6689c085ae165831e93",
      to: SEND_TO,
      amount: "max",
      fee,
      verify: VERIFY,
      ...(inputs === undefined ? {} : { inputs }),
    });

  const prepareMax = async (
    c: RouteContext,
    fee: "slow" | "fast" | { satPerVbyte: number } = "slow",
    requestId = "req-max-1",
    inputs?: ReadonlyArray<string>,
  ) =>
    route.prepare(
      c,
      {
        account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
        network: "bip122:000000000019d6689c085ae165831e93",
        to: SEND_TO,
        amount: "max",
        fee,
        ...(inputs === undefined ? {} : { inputs }),
      },
      requestId,
    );

  it("sweeps every spendable output into a single payee output with no change", async () => {
    const c = ctx();
    const tx = await sendMax(c);
    const btc = btcOf(tx);
    expect(btc.sweep).toBe(true);
    expect(btc.inputs).toHaveLength(2);
    expect(btc.outputs).toHaveLength(1);
    const inTotal = btc.inputs.reduce((a, i) => a + i.value, 0);
    expect(inTotal).toBe(80_000);
    const [out] = btc.outputs;
    if (out === undefined) {
      throw new Error("no payee output");
    }
    expect(out.address).toBe(SEND_TO);
    expect(out.value).toBe(inTotal - btc.fee);
    expect(btc.fee).toBe(inTotal - out.value);
    // slow is 5 sat/vB — the fee prices the sweep vsize with no change output.
    expect(btc.fee).toBeGreaterThanOrEqual(Math.ceil(5 * btc.vsize) - 1);
  });

  it("a tiered fee and a custom rate both price the sweep", async () => {
    const c = ctx();
    const tiered = await sendMax(c, "fast");
    expect(btcOf(tiered).tier).toBe("fast");
    // A broadcast sweep holds its inputs — the custom-priced sweep runs on a fresh route.
    route = createBitcoinRoute();
    const c2 = ctx();
    const custom = await sendMax(c2, { satPerVbyte: 7 });
    expect(btcOf(custom).tier).toBe("custom");
    expect(btcOf(custom).sweep).toBe(true);
  });

  it("named inputs sweep only those coins", async () => {
    const c = ctx();
    const tx = await sendMax(c, "slow", [`${DEFAULT_UTXOS[0]?.txid ?? ""}:0`]);
    const btc = btcOf(tx);
    expect(btc.inputs).toHaveLength(1);
    expect(btc.inputs.reduce((a, i) => a + i.value, 0)).toBe(50_000);
    expect(btc.outputs).toHaveLength(1);
  });

  it("refuses when the inputs do not cover the fee and the dust limit", async () => {
    // 21 000 sats is above the inscription-protection bound, but a 200 sat/vB fee eats it all.
    setUtxos([{ txid: funding(9, 21_000).txid, vout: 0, value: 21_000 }]);
    const c = ctx();
    await expect(prepareMax(c, { satPerVbyte: 200 })).rejects.toThrow(
      "the inputs do not cover the fee and the recipient dust limit",
    );
  });

  it("refuses when nothing spendable is free", async () => {
    setUtxos([]);
    const c = ctx();
    await expect(prepareMax(c)).rejects.toThrow("no spendable output can be swept");
  });

  it("a sweep speed-up lowers the single payee output and adds nothing", async () => {
    const c = ctx();
    const original = await sendMax(c);
    const bumped = await routeReplace(route, c, original, "speed-up", VERIFY);
    const before = btcOf(original);
    const after = btcOf(bumped);
    expect(after.inputs).toHaveLength(before.inputs.length);
    expect(after.outputs).toHaveLength(1);
    expect(after.fee).toBeGreaterThan(before.fee);
    const inTotal = after.inputs.reduce((a, i) => a + i.value, 0);
    expect(after.outputs[0]?.value).toBe(inTotal - after.fee);
    expect(after.outputs[0]?.value).toBeLessThan(before.outputs[0]?.value ?? 0);
  });

  it("maxChanged is false while the spendable set is unchanged and true once it moves", async () => {
    const c = ctx();
    const prepared = await prepareMax(c);
    if (prepared.maxChanged === undefined) {
      throw new Error("a sweep build must carry maxChanged");
    }
    await expect(prepared.maxChanged()).resolves.toBe(false);
    setUtxos([...DEFAULT_UTXOS, { txid: funding(11, 21_000).txid, vout: 0, value: 21_000 }]);
    await expect(prepared.maxChanged()).resolves.toBe(true);
    prepared.release();
  });

  it("maxChanged treats this request's own reservation as free", async () => {
    const c = ctx();
    const prepared = await prepareMax(c, "slow", "req-own-reservation");
    // The build holds both outputs under req-own-reservation — the set is unchanged.
    await expect(prepared.maxChanged?.()).resolves.toBe(false);
    prepared.release();
  });

  it("a second sweep cannot take the first sweep's reserved inputs", async () => {
    const c = ctx();
    const first = await prepareMax(c, "slow", "req-first");
    await expect(prepareMax(c, "slow", "req-second")).rejects.toThrow(/spendable|select|inputs/);
    first.release();
    const second = await prepareMax(c, "slow", "req-second");
    second.release();
  });
});

describe("the sweep record through the controller store", () => {
  it("a sweep record survives the store round-trip with sweep intact", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    const booted = await w.boot();
    const prepared = await booted.ctl.prepareSend(
      {
        account: BTC_ACCOUNT,
        network: BTC_NET,
        to: BTC_RECIP,
        amount: "max",
        fee: "slow",
      },
      "req-sweep-store",
    );
    const tx = await prepared.submit(BTC_VERIFY, () => undefined);
    expect(tx.btc?.sweep).toBe(true);
    await flush();
    const second = await w.boot(booted.backing);
    expect(second.ctl.getState().txs[tx.id]?.btc?.sweep).toBe(true);
  });
});

describe("quoteMaxSend on bitcoin", () => {
  const SEND_FEE = "slow" as const;
  const quoteParams = (fee: "slow" | "fast" = SEND_FEE, inputs?: ReadonlyArray<string>) => ({
    account: BTC_ACCOUNT,
    network: BTC_NET,
    to: BTC_RECIP,
    fee,
    ...(inputs === undefined ? {} : { inputs }),
  });

  const outflowOf = (display: unknown): bigint => {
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

  const prepareMax = async (
    requests: Awaited<ReturnType<typeof requestsWithBacking>>["requests"],
    fee: "slow" | "fast" = SEND_FEE,
    inputs?: ReadonlyArray<string>,
  ) => requests.prepare({ method: "send", ...quoteParams(fee, inputs), amount: "max" });

  it("quotes what a max prepare resolves, at two fee inputs", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    w.fund(2, 30_000);
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    const slow = await requests.quoteMaxSend(quoteParams("slow"));
    const fast = await requests.quoteMaxSend(quoteParams("fast"));
    expect(slow.amount).not.toBe(fast.amount);

    const request = await prepareMax(requests, "slow");
    expect(slow.amount).toBe(outflowOf(request.display));
    expect(slow.fee).toStrictEqual(feeOf(request.display));
    expect(slow.checks).toStrictEqual(request.checks);
    requests.reject(request.id);
  });

  it("a quote reserves and persists nothing", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    w.fund(2, 30_000);
    const booted = await w.boot();
    const { requests, backing } = await requestsWithBacking(booted.ctl);
    const requestsStoreBefore = snapshotBacking(backing);
    const transactionsStoreBefore = snapshotBacking(booted.backing);
    const stateBefore = booted.ctl.getState();
    await requests.quoteMaxSend(quoteParams("slow"));
    await requests.quoteMaxSend(quoteParams("fast"));
    await requests.quoteMaxSend(quoteParams("slow"));
    expect(requests.getState().requests).toStrictEqual({});
    expect(snapshotBacking(backing)).toBe(requestsStoreBefore);
    expect(snapshotBacking(booted.backing)).toBe(transactionsStoreBefore);
    expect(booted.ctl.getState()).toBe(stateBefore);
    expect(w.signedCalls).toHaveLength(0);
    // Nothing is held: a sweep prepare right after takes every output.
    const request = await prepareMax(requests);
    expect(request.bitcoin?.inputs).toHaveLength(2);
    requests.reject(request.id);
  });

  it("refuses exactly like prepare when nothing can be swept or the fee eats it all", async () => {
    const w = btcWorld();
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    await expectPrepareRefusal(
      requests.quoteMaxSend(quoteParams()),
      "insufficient-funds",
      "no spendable output can be swept",
    );
    await expectPrepareRefusal(prepareMax(requests), "insufficient-funds");

    w.fund(9, 21_000);
    const dusty = { ...quoteParams(), fee: { satPerVbyte: 200 } };
    await expectPrepareRefusal(
      requests.quoteMaxSend(dusty),
      "insufficient-funds",
      "the inputs do not cover the fee and the recipient dust limit",
    );
    await expectPrepareRefusal(
      requests.prepare({ method: "send", ...dusty, amount: "max" }),
      "insufficient-funds",
    );
  });

  it("a new output or fee input changes the next quote", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    const first = await requests.quoteMaxSend(quoteParams("slow"));
    w.fund(2, 30_000);
    const second = await requests.quoteMaxSend(quoteParams("slow"));
    expect(second.amount).toBeGreaterThan(first.amount);
    const fast = await requests.quoteMaxSend(quoteParams("fast"));
    expect(fast.amount).not.toBe(second.amount);
  });

  it("a locked vault refuses the quote like prepare", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    requests.lock();
    await expect(requests.quoteMaxSend(quoteParams())).rejects.toThrow(
      "requests require an unlocked vault",
    );
    await expect(prepareMax(requests)).rejects.toThrow("requests require an unlocked vault");
  });

  it("a paused quote holds nothing — a concurrent sweep matches the baseline", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    w.fund(2, 30_000);
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    const baseline = await prepareMax(requests);
    requests.reject(baseline.id);

    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // The prevtx hex fetch is the first await after the point a prepare reserves — the quote
    // pauses there; a real sweep then runs to completion.
    w.gateGet(gate, "hex");
    const quoting = requests.quoteMaxSend(quoteParams());
    await flush();
    await flush();
    const real = await prepareMax(requests);
    expect(real.bitcoin?.inputs).toStrictEqual(baseline.bitcoin?.inputs);
    expect(outflowOf(real.display)).toBe(outflowOf(baseline.display));
    requests.reject(real.id);
    open();
    const quote = await quoting;
    expect(quote.amount).toBe(outflowOf(baseline.display));
  });

  it("a quote during a paused sweep sees its held outputs and refuses like a prepare", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    w.fund(2, 30_000);
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    const baseline = await prepareMax(requests);
    requests.reject(baseline.id);

    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    w.gateGet(gate, "hex");
    const preparing = prepareMax(requests);
    await flush();
    await flush();
    // Both outputs are held by the paused sweep — the quote refuses exactly like a prepare would.
    await expectPrepareRefusal(
      requests.quoteMaxSend(quoteParams()),
      "insufficient-funds",
      "no spendable output can be swept",
    );
    await expectPrepareRefusal(prepareMax(requests), "insufficient-funds");
    open();
    const real = await preparing;
    expect(real.bitcoin?.inputs).toStrictEqual(baseline.bitcoin?.inputs);
    expect(outflowOf(real.display)).toBe(outflowOf(baseline.display));
    requests.reject(real.id);
  });

  it("a live request's outputs stay out of the quote, and release frees them", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    w.fund(2, 30_000);
    // 25 000 sats — above the 20 000 inscription-protection bound, so automatic selection takes it.
    w.fund(3, 25_000);
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    const fixed = await requests.prepare({
      method: "send",
      account: BTC_ACCOUNT,
      network: BTC_NET,
      to: BTC_RECIP,
      amount: 10_000n,
      fee: "slow",
    });

    // The quote sweeps exactly what a concurrent real max prepare gets — the unheld remainder.
    const quote = await requests.quoteMaxSend(quoteParams());
    const concurrent = await prepareMax(requests);
    expect(quote.amount).toBe(outflowOf(concurrent.display));
    requests.reject(concurrent.id);

    requests.reject(fixed.id);
    // After the release everything is swept again — no leaked hold from either build.
    const after = await requests.quoteMaxSend(quoteParams());
    const full = await prepareMax(requests);
    expect(after.amount).toBe(outflowOf(full.display));
    expect(full.bitcoin?.inputs).toHaveLength(3);
    expect(after.amount).toBeGreaterThan(quote.amount);
    requests.reject(full.id);
  });

  it("named inputs are honoured by the quote", async () => {
    const w = btcWorld();
    const one = w.fund(1, 50_000);
    w.fund(2, 30_000);
    const booted = await w.boot();
    const { requests } = await requestsWithBacking(booted.ctl);
    const named = [`${one.txid}:0`];
    const quote = await requests.quoteMaxSend(quoteParams("slow", named));
    const request = await prepareMax(requests, "slow", named);
    expect(quote.amount).toBe(outflowOf(request.display));
    expect(request.bitcoin?.inputs).toHaveLength(1);
    requests.reject(request.id);
  });
});

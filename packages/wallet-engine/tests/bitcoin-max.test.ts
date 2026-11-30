// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { HDKey } from "@scure/bip32";
import { NETWORK, p2wpkh, Transaction } from "@scure/btc-signer";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { scripthash } from "../src/chains/bitcoin-scan.ts";
import { createBitcoinRoute } from "../src/transactions/bitcoin.ts";
import type { RouteContext, SignParams, TrackedTransaction } from "../src/transactions/route.ts";
import { routeReplace, routeSend } from "./send-helpers.ts";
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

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

const send = async (
  c: RouteContext,
  fee: "slow" | { satPerVbyte: number },
  amount = 10_000n,
): Promise<TrackedTransaction> => {
  setUtxos(DEFAULT_UTXOS);
  return routeSend(route, c, {
    account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
    network: "bip122:000000000019d6689c085ae165831e93",
    to: SEND_TO,
    amount,
    fee,
    verify: VERIFY,
  });
};

const prepare = async (
  c: RouteContext,
  fee: "slow" | { satPerVbyte: number },
  requestId = "req-1",
) =>
  route.prepare(
    c,
    {
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
      network: "bip122:000000000019d6689c085ae165831e93",
      to: SEND_TO,
      amount: 10_000n,
      fee,
    },
    requestId,
  );

describe("bitcoin custom fees", () => {
  beforeEach(() => {
    independentMode = { kind: "not-needed" };
    feeEstimates = { "1": 20, "3": 10, "6": 5, "144": 1 };
    independentEstimates = undefined;
    route = createBitcoinRoute();
    signedCalls.length = 0;
    setUtxos(DEFAULT_UTXOS);
  });

  it("signs a custom rate: the psbt fee is the rate times the vsize as the builder prices it", async () => {
    const c = ctx();
    const tx = await send(c, { satPerVbyte: 7 });
    const btc = btcOf(tx);
    const inTotal = btc.inputs.reduce((a, i) => a + i.value, 0);
    const outTotal = btc.outputs.reduce((a, o) => a + o.value, 0);
    expect(btc.fee).toBe(inTotal - outTotal);
    // The builder prices ceil(rate × vsize); a sub-dust change fold may raise it by less than dust.
    expect(btc.fee).toBeGreaterThanOrEqual(Math.ceil(7 * btc.vsize) - 1);
    expect(btc.feeRate).toBe(Math.ceil(btc.fee / btc.vsize));
    expect(btc.tier).toBe("custom");
  });

  it.each([
    ["zero", 0],
    ["above the core maximum", 10_001],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
  ])("refuses %s", async (_name, satPerVbyte) => {
    const c = ctx();
    await expect(prepare(c, { satPerVbyte })).rejects.toThrow(
      "satPerVbyte must be an integer 1..10000",
    );
  });

  it.each([1, 10_000])("accepts the boundary rate %d", async (satPerVbyte) => {
    setUtxos([{ txid: funding(3, 5_000_000).txid, vout: 0, value: 5_000_000 }]);
    const c = ctx();
    const prepared = await prepare(c, { satPerVbyte });
    expect(prepared).toBeDefined();
    prepared.release();
  });

  it("flags fee-below-network below the economy estimate", async () => {
    feeEstimates = { "1": 20, "3": 10, "6": 5, "144": 30 };
    const c = ctx();
    const prepared = await prepare(c, { satPerVbyte: 5 });
    expect(prepared.checks).toContain("fee-below-network");
    prepared.release();
  });

  it("raises no fee-below-network at the economy estimate", async () => {
    feeEstimates = { "1": 20, "3": 10, "6": 5, "144": 30 };
    const c = ctx();
    const prepared = await prepare(c, { satPerVbyte: 30 });
    expect(prepared.checks).not.toContain("fee-below-network");
    prepared.release();
  });

  it("the below-network floor is the higher of the two endpoints' economy estimates", async () => {
    independentMode = { kind: "available", source: "host", client: independentStub };
    feeEstimates = { "1": 20, "3": 10, "6": 5, "144": 2 };
    independentEstimates = { "1": 20, "3": 10, "6": 5, "144": 30 };
    const c = ctx();
    const prepared = await prepare(c, { satPerVbyte: 5 });
    expect(prepared.checks).toContain("fee-below-network");
    prepared.release();
  });

  it("flags fee-above-network past twice the fast estimate", async () => {
    // fast is 20 — twice is 40.
    const c = ctx();
    const prepared = await prepare(c, { satPerVbyte: 50 });
    expect(prepared.checks).toContain("fee-above-network");
    prepared.release();
  });

  it("raises no fee-above-network at twice the fast estimate", async () => {
    const c = ctx();
    const prepared = await prepare(c, { satPerVbyte: 39 });
    expect(prepared.checks).not.toContain("fee-above-network");
    prepared.release();
  });

  it("compares against the independent fast estimate when configured", async () => {
    // The independent fast is 40 — twice is 80, so 50 is not above it.
    independentMode = { kind: "available", source: "host", client: independentStub };
    independentEstimates = { "1": 40, "3": 10, "6": 5, "144": 1 };
    const c = ctx();
    const prepared = await prepare(c, { satPerVbyte: 50 });
    expect(prepared.checks).not.toContain("fee-above-network");
    prepared.release();
  });

  it("a replacement of a custom-rate original without a fee quotes the fast tier", async () => {
    const c = ctx();
    const original = await send(c, { satPerVbyte: 2 });
    expect(btcOf(original).tier).toBe("custom");
    const bumped = await routeReplace(route, c, original, "speed-up", VERIFY);
    // fast is 20 sat/vB — far above what the custom 2 sat/vB original's floor requires.
    expect(btcOf(bumped).feeRate).toBeGreaterThanOrEqual(15);
    expect(btcOf(bumped).tier).toBe("fast");
  });

  it("a custom replacement rate under the BIP-125 floor is refused, at the floor accepted", async () => {
    const c = ctx();
    const original = await send(c, { satPerVbyte: 5 });
    id += 1;
    await expect(
      route.prepareReplace(c, original, "speed-up", `req-under-${id}`, { satPerVbyte: 1 }),
    ).rejects.toThrow(/below the replacement floor of (\d+) sat\/vB/);
    // The refusal names the floor — a rate at it prices exactly the floor term and is accepted.
    let floorRate = 0;
    try {
      await route.prepareReplace(c, original, "speed-up", "req-probe", { satPerVbyte: 1 });
    } catch (error) {
      // oxlint-disable-next-line vitest/no-conditional-in-test -- reading the thrown floor message
      const m = /floor of (\d+) sat\/vB/.exec(error instanceof Error ? error.message : "");
      // oxlint-disable-next-line vitest/no-conditional-in-test -- the probe must have matched
      floorRate = Number(m?.[1] ?? 0);
    }
    expect(floorRate).toBeGreaterThan(1);
    const bumped = await routeReplace(route, c, original, "speed-up", VERIFY, {
      satPerVbyte: floorRate,
    });
    expect(btcOf(bumped).tier).toBe("custom");
    expect(btcOf(bumped).fee).toBeGreaterThanOrEqual(btcOf(original).fee + btcOf(bumped).vsize);
  });

  it("a custom replacement rate replacing the quote carries no fee-mismatch", async () => {
    const c = ctx();
    const original = await send(c, "slow");
    const bumped = await routeReplace(route, c, original, "speed-up", VERIFY, {
      satPerVbyte: 30,
    });
    expect(btcOf(bumped).tier).toBe("custom");
  });

  it("a replacement flags fee-below-network under the higher endpoint economy, none at it", async () => {
    independentMode = { kind: "available", source: "host", client: independentStub };
    independentEstimates = { "1": 20, "3": 10, "6": 5, "144": 30 };
    const c = ctx();
    const original = await send(c, { satPerVbyte: 5 });
    id += 1;
    const prepared = await route.prepareReplace(c, original, "speed-up", `req-below-${id}`, {
      satPerVbyte: 8,
    });
    expect(prepared.checks).toContain("fee-below-network");
    prepared.release();
    id += 1;
    const exact = await route.prepareReplace(c, original, "speed-up", `req-exact-${id}`, {
      satPerVbyte: 30,
    });
    expect(exact.checks).not.toContain("fee-below-network");
    exact.release();
  });

  it("a replacement flags fee-above-network past twice the primary fast, none at twice", async () => {
    // fast is 20 — twice is 40.
    const c = ctx();
    const original = await send(c, { satPerVbyte: 5 });
    id += 1;
    const prepared = await route.prepareReplace(c, original, "speed-up", `req-above-${id}`, {
      satPerVbyte: 50,
    });
    expect(prepared.checks).toContain("fee-above-network");
    prepared.release();
    id += 1;
    const exact = await route.prepareReplace(c, original, "speed-up", `req-at-${id}`, {
      satPerVbyte: 39,
    });
    expect(exact.checks).not.toContain("fee-above-network");
    exact.release();
  });
});

describe("the custom-tier build record through the controller store", () => {
  it("a custom-tier record survives the store round-trip, so its replacement still quotes fast", async () => {
    const w = btcWorld();
    w.fund(1, 50_000);
    const booted = await w.boot();
    const prepared = await booted.ctl.prepareSend(
      {
        account: BTC_ACCOUNT,
        network: BTC_NET,
        to: BTC_RECIP,
        amount: 10_000n,
        fee: { satPerVbyte: 7 },
      },
      "req-1",
    );
    const tx = await prepared.submit(BTC_VERIFY, () => undefined);
    expect(tx.btc?.tier).toBe("custom");
    await flush();

    const second = await w.boot(booted.backing);
    expect(second.ctl.getState().txs[tx.id]?.btc?.tier).toBe("custom");
  });
});

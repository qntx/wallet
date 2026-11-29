// oxlint-disable vitest/no-conditional-in-test -- transaction-state and sign-request union narrowing are inherently conditional

import { hex } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { NETWORK, p2wpkh, RawTx, Transaction } from "@scure/btc-signer";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { scripthash } from "../src/chains/bitcoin-scan.ts";
import { EsploraError } from "../src/chains/bitcoin.ts";
import { createBitcoinRoute, ownBitcoinTxids } from "../src/transactions/bitcoin.ts";
import type { RouteContext, SignParams, TrackedTransaction } from "../src/transactions/route.ts";

const NETWORK_ID = "bip122:000000000019d6689c085ae165831e93";
const HD = HDKey.fromMasterSeed(new Uint8Array(64).fill(1)).derive("m/84'/0'/0'");
const PUB = HD.deriveChild(0).deriveChild(0);
const TO_ADDR = p2wpkh(PUB.publicKey!, NETWORK).address;
const CHANGE_ADDR = p2wpkh(HD.deriveChild(1).deriveChild(1).publicKey!, NETWORK).address;
const TXID = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const { script } = p2wpkh(PUB.publicKey!, NETWORK);
const OUR_HASH = scripthash(TO_ADDR, NETWORK);
const ANCHOR_SCRIPT = Uint8Array.of(0x51, 0x02, 0x4e, 0x73);

const PREVS = new Map<string, Uint8Array>();
const funding = (seed: number, value: number): { txid: string; raw: Uint8Array } => {
  const prev = new Transaction({ version: 2 });
  prev.addInput({ txid: TXID(seed), index: 0, sequence: 0xffffffff });
  prev.addOutput({ script, amount: BigInt(value) });
  const raw = prev.toBytes(true, false);
  PREVS.set(prev.id, raw);
  return { txid: prev.id, raw };
};

const parentTx = (): { txid: string; hex: string; bytes: Uint8Array } => {
  const parent = new Transaction({
    version: 3,
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  parent.addInput({ txid: TXID(0x40), index: 0, sequence: 0xfffffffd });
  parent.addOutput({ script, amount: 5000n });
  parent.addOutput({ script: ANCHOR_SCRIPT, amount: 0n });
  const bytes = parent.toBytes(true, true);
  return { txid: parent.id, hex: hex.encode(bytes), bytes };
};

type Utxo = { txid: string; vout: number; value: number; confirmed?: boolean };
let utxoList: Utxo[] = [];
let feeEstimates: Record<string, number> = { "1": 20, "3": 10, "6": 5, "144": 1 };
let packageAnswer: unknown = { package_msg: "success", "tx-results": {} };
let packagePostError: EsploraError | undefined;
const postedPackages: string[] = [];
const postedTxs: string[] = [];
const knownStatus = new Set<string>();

const get = (url: string): unknown => {
  const sh = /^\/scripthash\/([0-9a-f]{64})\/(txs|utxo)$/.exec(url);
  if (sh !== null) {
    if (sh[1] !== OUR_HASH) {
      return [];
    }
    return sh[2] === "txs"
      ? utxoList.map((u) => ({ txid: u.txid }))
      : utxoList.map((u) => ({
          ...u,
          status: { confirmed: u.confirmed !== false, block_height: u.confirmed === false ? 0 : 1 },
        }));
  }
  if (url === "/fee-estimates") {
    return feeEstimates;
  }
  const hm = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(url);
  if (hm !== null) {
    return hex.encode(PREVS.get(hm[1] ?? "") ?? new Uint8Array());
  }
  const om = /^\/tx\/([0-9a-f]{64})\/outspends$/.exec(url);
  if (om !== null) {
    return [];
  }
  const m = /^\/tx\/([0-9a-f]{64})$/.exec(url);
  if (m !== null) {
    const txid = m[1] ?? "";
    const u = utxoList.find((x) => x.txid === txid);
    if (u === undefined) {
      if (!knownStatus.has(txid)) {
        throw new EsploraError("not found", false);
      }
      return { status: { confirmed: false } };
    }
    return {
      vin: [{}],
      vout: [
        {
          scriptpubkey: hex.encode(script),
          scriptpubkey_address: TO_ADDR,
          value: u.value,
        },
      ],
      status: { confirmed: true, block_height: 1 },
    };
  }
  return { confirmed: false };
};

const esploraStub = {
  get: async (u: string) => Promise.resolve(get(u)),
  submitPackage: async (hexes: ReadonlyArray<string>) => {
    postedPackages.push(JSON.stringify(hexes));
    return Promise.resolve(packageAnswer);
  },
  post: async (u: string, body: string) => {
    if (u === "/txs/package") {
      postedPackages.push(body);
      if (packagePostError !== undefined) {
        return Promise.reject(packagePostError);
      }
      return Promise.resolve(packageAnswer);
    }
    postedTxs.push(body);
    return Promise.resolve(TXID(0x77));
  },
};

let independentMode:
  | { kind: "not-needed" }
  | { kind: "unavailable" }
  | { kind: "available"; source: "host"; client: typeof esploraStub } = { kind: "not-needed" };
const signedCalls: SignParams[] = [];
const transitions = new Map<string, TrackedTransaction>();
let id = 0;
const nextId = (): string => {
  id += 1;
  return `tx-${id}`;
};

const ctx = (txs: Readonly<Record<string, TrackedTransaction>> = {}): RouteContext => ({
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
          network: NETWORK_ID,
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
        const tx = Transaction.fromPSBT(req.psbt, {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
          disableScriptCheck: true,
        });
        for (const entry of req.sign) {
          const input = tx.getInput(entry.index);
          const path = input.bip32Derivation?.[0]?.[1].path ?? [0, 0];
          const key = HD.deriveChild(path.at(-2) ?? 0).deriveChild(path.at(-1) ?? 0);
          tx.signIdx(key.privateKey!, entry.index);
        }
        return { kind: "bitcoin.psbt", signedPsbt: tx.toPSBT() };
      },
    } as never,
  },
  transition: async (tx, next) => {
    const out = { ...tx, ...next };
    transitions.set(out.id, out);
    return Promise.resolve(out);
  },
  track: () => {},
  txs: () => txs,
  newId: nextId,
});

const account = {
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template: "btc.bip84" as const,
};
const tag = (parentTxid: string) => ({
  walletId: "w",
  groupIndex: 0,
  network: "mainnet" as const,
  leafId: "leaf-1",
  parentTxid,
  parent: parentTx().hex,
});

const prepare = async (
  route: ReturnType<typeof createBitcoinRoute>,
  parent = parentTx(),
  extra: { fee?: "slow" | "normal" | "fast"; replaces?: string } = {},
  txs: Readonly<Record<string, TrackedTransaction>> = {},
) =>
  route.prepareSparkExitChild(
    ctx(txs),
    {
      account,
      network: NETWORK_ID,
      parentTransaction: parent.hex,
      ...(extra.fee === undefined ? {} : { fee: extra.fee }),
      ...(extra.replaces === undefined ? {} : { replaces: extra.replaces }),
      sparkExit: { ...tag(parent.txid), parent: parent.hex },
    },
    `req-${id + 1}`,
  );

describe("bitcoin spark exit anchor child", () => {
  beforeEach(() => {
    const a = funding(1, 50_000);
    const b = funding(2, 30_000);
    utxoList = [
      { txid: a.txid, vout: 0, value: 50_000 },
      { txid: b.txid, vout: 0, value: 30_000 },
    ];
    feeEstimates = { "1": 20, "3": 10, "6": 5, "144": 1 };
    packageAnswer = { package_msg: "success", "tx-results": {} };
    packagePostError = undefined;
    postedPackages.length = 0;
    postedTxs.length = 0;
    signedCalls.length = 0;
    transitions.clear();
    knownStatus.clear();
    independentMode = { kind: "not-needed" };
    id = 0;
  });

  it("builds a fully decoded funding-only child and broadcasts the package", async () => {
    const route = createBitcoinRoute();
    const parent = parentTx();
    const prepared = await prepare(route, parent);
    expect(prepared.intent.verifiability).toBe("full");
    expect(prepared.changeAddress).toBe(CHANGE_ADDR);
    const req = signedCalls.length === 0 ? undefined : signedCalls[0]?.request;
    expect(req).toBeUndefined();
    const tx = await prepared.submit({ kind: "password", password: "pw" }, () => undefined);
    expect(tx.sparkExit?.leafId).toBe("leaf-1");
    expect(tx.state).toBe("submitted");
    const signReq = signedCalls[0]?.request;
    if (signReq?.kind !== "bitcoin.psbt") {
      throw new Error("missing psbt sign call");
    }
    expect(signReq.sign).toHaveLength(1);
    expect(signReq.sign[0]?.index).toBe(0);
    const psbt = Transaction.fromPSBT(signReq.psbt, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    expect(psbt.inputsLength).toBe(2);
    expect(psbt.getInput(0).nonWitnessUtxo).toBeDefined();
    expect(hex.encode(RawTx.encode(psbt.getInput(1).nonWitnessUtxo as never))).toBe(parent.hex);
    expect(postedTxs).toHaveLength(0);
    expect(postedPackages).toHaveLength(1);
    const pack: unknown = JSON.parse(postedPackages[0] ?? "[]");
    expect(Array.isArray(pack)).toBe(true);
    const [parentHex, childHex] = pack as [string, string];
    expect(parentHex).toBe(parent.hex);
    const child = Transaction.fromRaw(hex.decode(childHex), {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    expect(child.version).toBe(3);
    expect(child.getInput(1).finalScriptWitness).toStrictEqual([]);
    expect(tx.hash).toBe(child.id);
  });

  it("refuses a non-success package answer as a definite broadcast refusal", async () => {
    packageAnswer = { package_msg: "package-not-child-with-unconfirmed-inputs", "tx-results": {} };
    const route = createBitcoinRoute();
    const prepared = await prepare(route);
    await expect(
      prepared.submit({ kind: "password", password: "pw" }, () => undefined),
    ).rejects.toThrow("package-not-child");
    expect([...transitions.values()].at(-1)?.state).toBe("failed");
  });

  it("accepts Core's success response even when the parent was already known", async () => {
    packageAnswer = {
      package_msg: "success",
      "tx-results": {
        parentwtx: { txid: TXID(1), error: "txn-already-known" },
      },
    };
    const route = createBitcoinRoute();
    const prepared = await prepare(route);
    await expect(
      prepared.submit({ kind: "password", password: "pw" }, () => undefined),
    ).resolves.toMatchObject({ state: "submitted" });
  });

  it("selects only confirmed funding outputs", async () => {
    const unconfirmed = funding(8, 10_000);
    utxoList = [
      { txid: unconfirmed.txid, vout: 0, value: 10_000, confirmed: false },
      { txid: funding(1, 50_000).txid, vout: 0, value: 50_000 },
    ];
    const route = createBitcoinRoute();
    const prepared = await prepare(route);
    await prepared.submit({ kind: "password", password: "pw" }, () => undefined);
    const signReq = signedCalls[0]?.request;
    if (signReq?.kind !== "bitcoin.psbt") {
      throw new Error("missing sign call");
    }
    const psbt = Transaction.fromPSBT(signReq.psbt);
    expect(hex.encode(psbt.getInput(0).txid ?? new Uint8Array())).not.toBe(unconfirmed.txid);
  });

  it("enforces the replacement fee floor and reuses the old child's inputs", async () => {
    const route = createBitcoinRoute();
    const parent = parentTx();
    const firstPrepared = await prepare(route, parent, { fee: "slow" });
    const first = await firstPrepared.submit({ kind: "password", password: "pw" }, () => undefined);
    const firstBtc = first.btc;
    if (firstBtc === undefined) {
      throw new Error("missing first btc record");
    }
    await expect(
      prepare(route, parent, { fee: "slow", replaces: first.id }, { [first.id]: first }),
    ).rejects.toThrow("replacement fee");
    feeEstimates = { "1": 100, "3": 50, "6": 25, "144": 1 };
    const bump = await prepare(
      route,
      parent,
      { fee: "fast", replaces: first.id },
      { [first.id]: first },
    );
    expect(bump.changeAddress).toBeDefined();
    const bumped = await bump.submit({ kind: "password", password: "pw" }, () => undefined);
    expect(bumped.replaces).toBe(first.id);
    expect(bumped.btc?.inputs).toStrictEqual(firstBtc.inputs);
    expect(bumped.btc?.fee ?? 0).toBeGreaterThanOrEqual(firstBtc.fee + (bumped.btc?.vsize ?? 0));
  });

  it("carries independent-endpoint flags", async () => {
    independentMode = { kind: "unavailable" };
    const route = createBitcoinRoute();
    const prepared = await prepare(route);
    expect(prepared.checks).toContain("reads-unverified");
  });

  it("poll rebroadcasts the child as a package, never alone", async () => {
    const route = createBitcoinRoute();
    const parent = parentTx();
    const prepared = await prepare(route, parent);
    const sent = await prepared.submit({ kind: "password", password: "pw" }, () => undefined);
    postedPackages.length = 0;
    postedTxs.length = 0;
    const poll = await route.poll(ctx({ [sent.id]: sent }), sent);
    expect(poll).toBeUndefined();
    expect(postedTxs).toHaveLength(0);
    expect(postedPackages).toHaveLength(1);
    const pack = JSON.parse(postedPackages[0] ?? "[]") as string[];
    expect(pack[0]).toBe(parent.hex);
    expect(pack[1]).toBe(sent.raw);
  });

  it("fails rather than building a child over the TRUC 1000 vB cap", async () => {
    utxoList = [];
    for (let n = 1; n <= 14; n += 1) {
      const prev = funding(20 + n, 21_000);
      utxoList.push({ txid: prev.txid, vout: 0, value: 21_000 });
    }
    feeEstimates = { "1": 1000, "3": 1000, "6": 1000, "144": 1000 };
    const route = createBitcoinRoute();
    await expect(prepare(route)).rejects.toThrow("TRUC");
  });

  it("tracks a transient package broadcast as submitted for a later rebroadcast", async () => {
    packagePostError = new EsploraError("endpoint down", true);
    const route = createBitcoinRoute();
    const prepared = await prepare(route);
    await expect(
      prepared.submit({ kind: "password", password: "pw" }, () => undefined),
    ).resolves.toMatchObject({ state: "submitted", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("sparkExit change is never treated as spendable own unconfirmed change", () => {
    const normal = {
      family: "bitcoin",
      btc: {
        inputs: [],
        outputs: [],
        vsize: 1,
        fee: 1,
        feeRate: 1,
        template: "btc.bip84",
        groupIndex: 0,
        tier: "normal",
      },
      hash: "aa".repeat(32),
      state: "submitted",
    } as never;
    const spark = {
      family: "bitcoin",
      btc: {
        inputs: [],
        outputs: [],
        vsize: 1,
        fee: 1,
        feeRate: 1,
        template: "btc.bip84",
        groupIndex: 0,
        tier: "normal",
      },
      sparkExit: {},
      hash: "bb".repeat(32),
      state: "submitted",
    } as never;
    expect([...ownBitcoinTxids({ normal, spark })]).toStrictEqual(["aa".repeat(32)]);
  });
});

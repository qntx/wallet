// oxlint-disable vitest/expect-expect -- asserts through expectPrepareRefusal
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { NETWORK, p2wpkh, Transaction } from "@scure/btc-signer";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { scripthash } from "../src/chains/bitcoin-scan.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { createBitcoinRoute } from "../src/transactions/bitcoin.ts";
import type {
  ChainRequestInput,
  RouteContext,
  SignParams,
  TrackedTransaction,
  TxState,
} from "../src/transactions/route.ts";
import { expectPrepareRefusal } from "./prepare-refusal.ts";
import { routeCpfp, routeReplace, routeSend } from "./send-helpers.ts";

const HD = HDKey.fromMasterSeed(new Uint8Array(64).fill(1)).derive("m/84'/0'/0'");
const PUB = HD.deriveChild(0).deriveChild(0);
const TO_ADDR = p2wpkh(PUB.publicKey!, NETWORK).address;
/** The first change index the wallet picks: mark 0 hands out /1/1 — index 0 is never used. */
const CHANGE_ADDR = p2wpkh(HD.deriveChild(1).deriveChild(1).publicKey!, NETWORK).address;
const CHANGE_ADDR_2 = p2wpkh(HD.deriveChild(1).deriveChild(2).publicKey!, NETWORK).address;
const TXID = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

const { script } = p2wpkh(PUB.publicKey!, NETWORK);

const OUR_HASH = scripthash(TO_ADDR, NETWORK);
/** A real funding tx paying `script` — its txid survives the engine's prevout checks. */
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
type RigUtxo = { txid: string; vout: number; value: number; confirmed?: boolean };
let utxoList: RigUtxo[] = [...DEFAULT_UTXOS];
const setUtxos = (list: ReadonlyArray<RigUtxo>): void => {
  utxoList = [...list];
};
const hexCalls: string[] = [];
/** Output-script scripthash → unconfirmed outputs of broadcast transactions, as the scan sees them. */
const pool = new Map<string, Array<{ txid: string; vout: number; value: number }>>();
const hashOfScript = (script: Uint8Array): string =>
  [...sha256(script)].map((b) => b.toString(16).padStart(2, "0")).join("");
const poolTxs: Array<{ txid: string; weight: number; fee: number; confirmed: boolean }> = [];
const get = (url: string): unknown => {
  const sh = /^\/scripthash\/([0-9a-f]{64})\/(txs|utxo)$/.exec(url);
  if (sh !== null) {
    const inPool = pool.get(sh[1] ?? "") ?? [];
    if (sh[1] !== OUR_HASH) {
      return sh[2] === "txs"
        ? inPool.map((u) => ({ txid: u.txid }))
        : inPool.map((u) => ({ ...u, status: { confirmed: false } }));
    }
    return sh[2] === "txs"
      ? [...utxoList, ...inPool].map((u) => ({ txid: u.txid }))
      : [
          ...utxoList.map((u) => ({
            ...u,
            status:
              u.confirmed === false ? { confirmed: false } : { confirmed: true, block_height: 1 },
          })),
          ...inPool.map((u) => ({ ...u, status: { confirmed: false } })),
        ];
  }
  if (url === "/fee-estimates") {
    return { "1": 20, "3": 10, "6": 5, "144": 1 };
  }
  const hm = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(url);
  if (hm !== null) {
    hexCalls.push(hm[1] ?? "");
    return Buffer.from(PREVS.get(hm[1] ?? "") ?? new Uint8Array()).toString("hex");
  }
  const m = /^\/tx\/([0-9a-f]{64})$/.exec(url);
  if (m !== null) {
    const meta = poolTxs.find((t) => t.txid === m[1]);
    if (meta !== undefined) {
      return {
        fee: meta.fee,
        weight: meta.weight,
        status: meta.confirmed ? { confirmed: true, block_height: 1 } : { confirmed: false },
      };
    }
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
const posted: string[] = [];
const esploraStub = {
  get: async (u: string) => Promise.resolve(get(u)),
  post: async (_u: string, body: string) => {
    posted.push(body);
    const raw = new Uint8Array(Buffer.from(body, "hex"));
    const tx = Transaction.fromRaw(raw, { allowUnknownInputs: true });
    const { id } = tx;
    PREVS.set(id, raw);
    for (let vout = 0; vout < tx.outputsLength; vout += 1) {
      const output = tx.getOutput(vout);
      if (output.script === undefined || output.amount === undefined) {
        continue;
      }
      const key = hashOfScript(output.script);
      const list = pool.get(key) ?? [];
      list.push({ txid: id, vout, value: Number(output.amount) });
      pool.set(key, list);
    }
    return Promise.resolve(id);
  },
};

const signedCalls: SignParams[] = [];
/** What the account mock reports as `confirmed` — a device entry never confirmed reports false. */
let accountConfirmed = true;
let route = createBitcoinRoute();
let independentMode:
  | { kind: "not-needed" }
  | { kind: "unavailable" }
  | { kind: "available"; source: "host"; client: typeof esploraStub } = { kind: "not-needed" };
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
const valueOf = (o: { readonly value: number } | undefined): number => {
  if (o === undefined) {
    throw new Error("missing output");
  }
  return o.value;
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
          confirmed: accountConfirmed,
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

const signedPsbt = (n: number): Transaction => {
  const req = signedCalls[n]?.request;
  if (req === undefined || req.kind !== "bitcoin.psbt") {
    throw new Error("expected a bitcoin.psbt sign call");
  }
  return Transaction.fromPSBT(req.psbt);
};

const inputTxids = (tx: Transaction): ReadonlyArray<string> =>
  Array.from({ length: tx.inputsLength }, (_, i) =>
    hex.encode(tx.getInput(i).txid ?? new Uint8Array()),
  );

const signGroupIndex = (n: number): number | undefined => {
  const req = signedCalls[n]?.request;
  return req !== undefined && req.account.kind === "hd" ? req.account.groupIndex : undefined;
};

/** A tracked send whose output sits at `address` — what `changeTaken` reads for `state`. */
const ownRow = (id: string, state: TxState, address: string, own = true): TrackedTransaction => ({
  id,
  family: "bitcoin",
  network: "bip122:000000000019d6689c085ae165831e93",
  account: "w",
  hash: TXID(0x99),
  state,
  intent: undefined,
  nonce: 0,
  btc: {
    inputs: [],
    outputs: [{ address, value: 1000, own }],
    vsize: 1,
    fee: 1,
    feeRate: 1,
    template: "btc.bip84",
    groupIndex: 0,
    tier: "slow",
  },
  submittedAt: 0,
  error: undefined,
});

/** The bound change index of a signed PSBT — the output derivation with `change === 1`. */
const boundChangeIndex = (tx: Transaction): number | undefined => {
  for (let i = 0; i < tx.outputsLength; i++) {
    for (const [, v] of tx.getOutput(i).bip32Derivation ?? []) {
      if (v.path[3] === 1) {
        return v.path[4];
      }
    }
  }
  return undefined;
};

const send = async (c: RouteContext, amount = 10_000n): Promise<TrackedTransaction> => {
  setUtxos(DEFAULT_UTXOS);
  return routeSend(route, c, {
    account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
    network: "bip122:000000000019d6689c085ae165831e93",
    to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    amount,
    fee: "slow",
    verify: { kind: "password", password: "pw" },
  });
};

/** The cpfp input bumping `parent` — the account the rig scans, the parent's hash, a custom rate. */
const cpfpOf = (
  parent: TrackedTransaction,
  satPerVbyte: number,
  groupIndex = 0,
): Omit<Extract<ChainRequestInput, { method: "cpfp" }>, "method"> => ({
  account: { kind: "hd", walletId: "w", groupIndex, template: "btc.bip84" },
  network: "bip122:000000000019d6689c085ae165831e93",
  txid: parent.hash ?? "",
  fee: { satPerVbyte },
});

describe("bitcoin rbf", () => {
  beforeEach(() => {
    independentMode = { kind: "not-needed" };
    accountConfirmed = true;
    pool.clear();
    poolTxs.length = 0;
    route = createBitcoinRoute();
  });

  it("a Spark deposit tag lands on the tracked transaction", async () => {
    setUtxos(DEFAULT_UTXOS);
    const tag = { walletId: "w", groupIndex: 0, network: "mainnet" as const };
    const prepared = await route.prepare(
      ctx(),
      {
        account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
        network: "bip122:000000000019d6689c085ae165831e93",
        to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        amount: 10_000n,
        fee: "slow",
      },
      "req-deposit",
      tag,
    );
    const tx = await prepared.submit({ kind: "password", password: "pw" }, () => undefined);
    expect(tx.sparkDeposit).toStrictEqual(tag);
    const plain = await send(ctx());
    expect(plain).not.toHaveProperty("sparkDeposit");
  });

  it("nextReceiveAddress is the first unused bip84 receive address", async () => {
    setUtxos(DEFAULT_UTXOS);
    const next = await route.nextReceiveAddress(
      ctx(),
      "w",
      0,
      "bip122:000000000019d6689c085ae165831e93",
    );
    expect(next).toStrictEqual({
      address: p2wpkh(HD.deriveChild(0).deriveChild(1).publicKey!, NETWORK).address,
      confirmed: true,
    });
  });

  it("cancel sends all inputs to the next change address", async () => {
    const c = ctx();
    const original = await send(c);
    const cancelled = await routeReplace(route, c, original, "cancel", {
      kind: "password",
      password: "pw",
    });
    const out = btcOf(cancelled).outputs;
    expect(out).toHaveLength(1);
    const [change] = out;
    expect(change?.address).toBe(CHANGE_ADDR);
    expect(change?.own).toBe(true);
    expect(cancelled.replaces).toBe(original.id);
    expect(btcOf(cancelled).fee).toBeGreaterThan(btcOf(original).fee);
  });

  it.each([
    // `draft` and `rejected` rows never signed — the kernel sealed the mark past their pick
    // before the first signature, so their own output stays free for the next send.
    ["draft", 1],
    ["rejected", 1],
    ["signed", 2],
    ["submitted", 2],
    ["pending", 2],
    ["confirmed", 2],
    ["failed", 2],
    ["dropped", 2],
    ["replaced", 2],
  ] as const)(
    "a `%s` row's own output counts only once its bytes exist — the next send takes /1/%d",
    async (state, index) => {
      const earlier = ownRow("earlier", state, CHANGE_ADDR);
      const c = { ...ctx(), txs: () => ({ earlier }) };
      const tx = await send(c);
      expect(tx.state).not.toBe("failed");
      expect(btcOf(tx).outputs.find((o) => o.own)?.address).toBe(
        p2wpkh(HD.deriveChild(1).deriveChild(index).publicKey!, NETWORK).address,
      );
    },
  );

  it("a confirmed row's payee output is taken too — an address the chain paid is never re-picked", async () => {
    /* `own: false` marks the payee side, but an outflow that landed on /1/1 paid that address on
       chain all the same — the next send must not hand it out as fresh change. */
    const earlier = ownRow("earlier", "confirmed", CHANGE_ADDR, false);
    const c = { ...ctx(), txs: () => ({ earlier }) };
    const tx = await send(c);
    expect(tx.state).not.toBe("failed");
    expect(btcOf(tx).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR_2);
  });

  it("a speed-up and a cancel of a change-paying parent reuse the parent's own output", async () => {
    /* /1/1 is burned by an older confirmed send, so the parent's change sits at /1/2 — and every
       replacement pays /1/2 back, never a fresh pick. The store the replacement reads holds the
       parent's row too, so a fresh pick would skip both taken addresses and hand out /1/3 —
       the reuse of /1/2 is the point, not an accident of an empty store. The PSBT binds the
       parent's own path, so the kernel classifies the output as change. */
    const earlier = ownRow("earlier", "confirmed", CHANGE_ADDR);
    const rows: Record<string, TrackedTransaction> = { earlier };
    const c = { ...ctx(), txs: () => rows };
    const parent = await send(c);
    rows[parent.id] = parent;
    expect(btcOf(parent).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR_2);

    const verify = { kind: "password" as const, password: "pw" };
    const bumped = await routeReplace(route, c, parent, "speed-up", verify);
    expect(btcOf(bumped).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR_2);
    expect(boundChangeIndex(signedPsbt(signedCalls.length - 1))).toBe(2);

    const cancelled = await routeReplace(route, c, parent, "cancel", verify);
    expect(btcOf(cancelled).outputs.map((o) => o.address)).toStrictEqual([CHANGE_ADDR_2]);
    expect(boundChangeIndex(signedPsbt(signedCalls.length - 1))).toBe(2);
  });

  it("speed-up bumps the fee (BIP-125 rule 4: fee + vsize) and keeps payee outputs", async () => {
    const c = ctx();
    const original = await send(c);
    const bumped = await routeReplace(route, c, original, "speed-up", {
      kind: "password",
      password: "pw",
    });
    expect(bumped.replaces).toBe(original.id);
    const payees = btcOf(bumped).outputs.filter((o) => !o.own);
    expect(payees.length).toBeGreaterThan(0);
    const before = btcOf(original);
    expect(btcOf(bumped).fee).toBeGreaterThanOrEqual(before.fee + before.vsize);
  });

  it("a speed-up and a CPFP from an unconfirmed entry acknowledge the danger on sign", async () => {
    /* The replacement's own change sits on a serving entry the device never confirmed — the
       intent decodes it as a plain send with the danger warning and the sign call carries the
       acknowledgement the kernel demands. */
    accountConfirmed = false;
    const c = ctx();
    const original = await send(c);
    const bumped = await routeReplace(route, c, original, "speed-up", {
      kind: "password",
      password: "pw",
    });
    expect(signedCalls.at(-1)?.acknowledgeUnconfirmed).toBe(true);
    expect(bumped.intent?.warnings.some((w) => w.kind === "unconfirmed-signer-output")).toBe(true);
    expect(bumped.intent?.outflows.every((o) => o.ownPath === undefined)).toBe(true);

    const child = await routeCpfp(route, c, cpfpOf(original, 10), original, {
      kind: "password",
      password: "pw",
    });
    expect(signedCalls.at(-1)?.acknowledgeUnconfirmed).toBe(true);
    expect(child.intent?.warnings.some((w) => w.kind === "unconfirmed-signer-output")).toBe(true);
  });

  it("bumpChild builds a CPFP child spending our own outputs", async () => {
    const c = ctx();
    const parent = await send(c);
    const child = await routeCpfp(route, c, cpfpOf(parent, 10), parent, {
      kind: "password",
      password: "pw",
    });
    expect(child.parentId).toBe(parent.id);
    const childBtc = btcOf(child);
    const parentBtc = btcOf(parent);
    expect(childBtc.outputs[0]?.own).toBe(true);
    expect(childBtc.fee).toBeGreaterThanOrEqual(childBtc.vsize);
    const packageFee = childBtc.fee + parentBtc.fee;
    const packageVsize = childBtc.vsize + parentBtc.vsize;
    expect(packageFee).toBeGreaterThanOrEqual(Math.ceil(10 * packageVsize) - 1);
  });

  it("shrinks only the change output when the bump fits", async () => {
    const c = ctx();
    const original = await send(c);
    const bumped = await routeReplace(route, c, original, "speed-up", {
      kind: "password",
      password: "pw",
    });
    expect(btcOf(bumped).inputs).toHaveLength(btcOf(original).inputs.length);
    const oldChange = btcOf(original).outputs.find((o) => o.own);
    const newChange = btcOf(bumped).outputs.find((o) => o.own);
    expect(newChange).toBeDefined();
    expect(valueOf(newChange)).toBeLessThan(valueOf(oldChange));
  });

  it("adds confirmed inputs when the change cannot absorb the bump", async () => {
    setUtxos([
      { txid: funding(1, 50_000).txid, vout: 0, value: 50_000 },
      { txid: funding(2, 30_000).txid, vout: 0, value: 30_000 },
    ]);
    const c = ctx();
    const original = await send(c, 49_400n);
    const bumped = await routeReplace(route, c, original, "speed-up", {
      kind: "password",
      password: "pw",
    });
    expect(btcOf(bumped).inputs.length).toBeGreaterThan(btcOf(original).inputs.length);
  });

  it("fails before signing when the bump is unfundable", async () => {
    setUtxos([{ txid: funding(1, 21_000).txid, vout: 0, value: 21_000 }]);
    const c = ctx();
    const original = await routeSend(route, c, {
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "btc.bip84" },
      network: "bip122:000000000019d6689c085ae165831e93",
      to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      amount: 20_200n,
      fee: "slow",
      verify: { kind: "password", password: "pw" },
    });
    const before = signedCalls.length;
    await expect(
      routeReplace(route, c, original, "speed-up", { kind: "password", password: "pw" }),
    ).rejects.toThrow("insufficient");
    expect(signedCalls).toHaveLength(before);
  });

  describe("utxo reservation", () => {
    const params = {
      account: {
        kind: "hd" as const,
        walletId: "w",
        groupIndex: 0,
        template: "btc.bip84" as const,
      },
      network: "bip122:000000000019d6689c085ae165831e93",
      to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      amount: 10_000n,
      fee: "slow" as const,
    };
    const verify = { kind: "password" as const, password: "pw" };

    it("prepare locks the selected outputs under the request id; release frees them", async () => {
      setUtxos([{ txid: funding(1, 50_000).txid, vout: 0, value: 50_000 }]);
      const c = ctx();
      const first = await route.prepare(c, params, "req-1");
      await expect(route.prepare(c, params, "req-2")).rejects.toThrow("insufficient");
      first.release();
      await expect(route.prepare(c, params, "req-3")).resolves.toBeDefined();
    });

    it("a reservation is memory only: after a lock and a fresh unlock the outputs are selectable again", async () => {
      const store = createMemoryEngineStore();
      setUtxos([{ txid: funding(1, 50_000).txid, vout: 0, value: 50_000 }]);
      const c = ctx();
      await route.unlock(store, { warn: () => {} });
      await route.prepare(c, params, "req-1");
      route.lock();

      route = createBitcoinRoute();
      await route.unlock(store, { warn: () => {} });
      await expect(route.prepare(c, params, "req-2")).resolves.toBeDefined();
      await expect(store.collection("btc-utxos").get("state")).resolves.toBeUndefined();
    });

    it("a broadcast persists the lock under the transaction id", async () => {
      const store = createMemoryEngineStore();
      setUtxos([{ txid: funding(1, 50_000).txid, vout: 0, value: 50_000 }]);
      const c = ctx();
      await route.unlock(store, { warn: () => {} });
      const prepared = await route.prepare(c, params, "req-1");
      const tx = await prepared.submit(verify, () => undefined);
      await new Promise((resolve) => {
        setTimeout(resolve);
      });
      const raw = await store.collection("btc-utxos").get("state");
      const saved = JSON.parse(new TextDecoder().decode(raw)) as Record<
        string,
        { status: string; txId: string }
      >;
      expect(Object.values(saved).map((u) => [u.status, u.txId])).toStrictEqual([
        ["locked", tx.id],
      ]);

      route.lock();
      route = createBitcoinRoute();
      await route.unlock(store, { warn: () => {} });
      await expect(route.prepare(c, params, "req-2")).rejects.toThrow("insufficient");
    });

    it("concurrent prepares never select the same output", async () => {
      setUtxos([
        { txid: funding(1, 50_000).txid, vout: 0, value: 50_000 },
        { txid: funding(2, 50_000).txid, vout: 0, value: 50_000 },
      ]);
      const c = ctx();
      const [a, b] = await Promise.all([
        route.prepare(c, params, "req-1"),
        route.prepare(c, params, "req-2"),
      ]);
      await expect(route.prepare(c, params, "req-3")).rejects.toThrow("insufficient");
      a.release();
      b.release();
      const again = await route.prepare(c, params, "req-4");
      again.release();

      setUtxos([{ txid: funding(1, 50_000).txid, vout: 0, value: 50_000 }]);
      const results = await Promise.allSettled([
        route.prepare(c, params, "req-5"),
        route.prepare(c, params, "req-6"),
      ]);
      expect(results.map((r) => r.status).toSorted()).toStrictEqual(["fulfilled", "rejected"]);
    });

    it("a broadcast moves the lock to the transaction: the outputs stay reserved", async () => {
      setUtxos([{ txid: funding(1, 50_000).txid, vout: 0, value: 50_000 }]);
      const c = ctx();
      const prepared = await route.prepare(c, params, "req-1");
      const tx = await prepared.submit(verify, () => undefined);
      expect(tx.state).toBe("submitted");
      prepared.release();
      await expect(route.prepare(c, params, "req-2")).rejects.toThrow("insufficient");
    });

    it("a throwing commit broadcasts nothing and the released outputs are selectable again", async () => {
      setUtxos([{ txid: funding(1, 50_000).txid, vout: 0, value: 50_000 }]);
      const c = ctx();
      const prepared = await route.prepare(c, params, "req-1");
      const before = posted.length;
      await expect(
        prepared.submit(verify, () => {
          throw new Error("invalidated");
        }),
      ).rejects.toThrow("invalidated");
      expect(posted).toHaveLength(before);
      prepared.release();
      await expect(route.prepare(c, params, "req-2")).resolves.toBeDefined();
    });

    it("a failed replacement frees the extra input and the change index it reserved", async () => {
      /* The parent pays everything out — no own change — so the bump reserves a fresh change
         index plus a spare input, then dies inside the extra's raw-transaction read (the
         endpoint has no bytes for the txid). Both reservations must come back: a later send
         selects the same outpoint (the fetch error, not "insufficient") and hands out the same
         change index. */
      const stale = TXID(99);
      setUtxos([{ txid: funding(1, 50_000).txid, vout: 0, value: 50_000 }]);
      const c = ctx();
      const original = await send(c, 49_400n);
      expect(btcOf(original).outputs.every((o) => !o.own)).toBe(true);
      setUtxos([{ txid: stale, vout: 0, value: 30_000 }]);
      await expect(route.prepareReplace(c, original, "speed-up", "req-rbf")).rejects.toThrow(
        "Unexpected end of buffer",
      );

      hexCalls.length = 0;
      await expect(route.prepare(c, params, "req-next")).rejects.toThrow(
        "Unexpected end of buffer",
      );
      // The fetch was attempted — a still-reserved outpoint would have been skipped outright.
      expect(hexCalls).toContain(stale);

      setUtxos([{ txid: funding(2, 50_000).txid, vout: 0, value: 50_000 }]);
      const prepared = await route.prepare(c, params, "req-good");
      const tx = await prepared.submit(verify, () => undefined);
      expect(btcOf(tx).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR);
    });
  });

  describe("request-time checks and reservations", () => {
    const params = {
      account: {
        kind: "hd" as const,
        walletId: "w",
        groupIndex: 0,
        template: "btc.bip84" as const,
      },
      network: "bip122:000000000019d6689c085ae165831e93",
      to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      amount: 10_000n,
      fee: "slow" as const,
    };
    const verify = { kind: "password" as const, password: "pw" };
    const independentFees = (fast: number) => ({
      get: async (u: string) =>
        Promise.resolve(
          u === "/fee-estimates" ? { "1": fast, "3": fast, "6": fast, "144": 1 } : [],
        ),
      post: async () => Promise.resolve(TXID(9)),
    });

    it("cpfp records fee-above-network past 2x the independent fastest estimate", async () => {
      const c = ctx();
      const parent = await send(c);
      independentMode = { kind: "available", source: "host", client: independentFees(5) };
      const high = await route.prepareCpfp(
        c,
        { method: "cpfp", ...cpfpOf(parent, 11) },
        parent,
        "req-high",
      );
      expect(high.checks).toContain("fee-above-network");
      high.release();
      const ok = await route.prepareCpfp(
        c,
        { method: "cpfp", ...cpfpOf(parent, 10) },
        parent,
        "req-ok",
      );
      expect(ok.checks).not.toContain("fee-above-network");
      expect(ok.target).toBe(parent.id);
    });

    it("cpfp without an independent endpoint records reads-unverified", async () => {
      const c = ctx();
      const parent = await send(c);
      independentMode = { kind: "unavailable" };
      const prepared = await route.prepareCpfp(
        c,
        { method: "cpfp", ...cpfpOf(parent, 10) },
        parent,
        "req-1",
      );
      expect(prepared.checks).toStrictEqual(["reads-unverified"]);
    });

    it("cpfp reserves the parent's outputs until released; a lock clears the reservation", async () => {
      const c = ctx();
      const parent = await send(c);
      const first = await route.prepareCpfp(
        c,
        { method: "cpfp", ...cpfpOf(parent, 10) },
        parent,
        "req-1",
      );
      await expect(
        route.prepareCpfp(c, { method: "cpfp", ...cpfpOf(parent, 10) }, parent, "req-2"),
      ).rejects.toThrow("already reserved");
      first.release();
      await route.prepareCpfp(c, { method: "cpfp", ...cpfpOf(parent, 10) }, parent, "req-3");
      route.lock();
      await expect(
        route.prepareCpfp(c, { method: "cpfp", ...cpfpOf(parent, 10) }, parent, "req-4"),
      ).resolves.toBeDefined();
    });

    it("a replacement reserves its extra inputs in memory; release frees them", async () => {
      setUtxos([
        { txid: funding(1, 50_000).txid, vout: 0, value: 50_000 },
        { txid: funding(2, 30_000).txid, vout: 0, value: 30_000 },
      ]);
      const c = ctx();
      const original = await send(c, 49_400n);
      const first = await route.prepareReplace(c, original, "speed-up", "req-1");
      const second = await route
        .prepareReplace(c, original, "speed-up", "req-2")
        .catch((error: unknown) => error);
      expect(second).toBeInstanceOf(Error);
      first.release();
      const third = await route.prepareReplace(c, original, "speed-up", "req-3");
      expect(third.target).toBe(original.id);
    });

    it("a replacement's fee floor applies after the independent merge", async () => {
      const c = ctx();
      const original = await send(c);
      independentMode = { kind: "available", source: "host", client: independentFees(1) };
      const prepared = await route.prepareReplace(c, original, "speed-up", "req-1");
      expect(prepared.checks).toContain("fee-mismatch");
      const bumped = await prepared.submit(verify, () => undefined);
      const old = btcOf(original);
      expect(btcOf(bumped).fee).toBeGreaterThanOrEqual(old.fee + old.vsize);
    });

    it("a replacement's fresh change pick stays reserved while the prepare lives", async () => {
      /* The parent pays everything out — no own change — so the bump takes a fresh change index.
         While that pick is held a send must step over it; releasing the bump hands the index
         back out. */
      const c = ctx();
      const original = await send(c, 49_400n);
      expect(btcOf(original).outputs.every((o) => !o.own)).toBe(true);
      const bump = await route.prepareReplace(c, original, "speed-up", "req-rbf");
      setUtxos([{ txid: funding(3, 50_000).txid, vout: 0, value: 50_000 }]);
      const held = await route.prepare(c, params, "req-held");
      const sent = await held.submit(verify, () => undefined);
      expect(btcOf(sent).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR_2);
      bump.release();
      setUtxos([{ txid: funding(4, 50_000).txid, vout: 0, value: 50_000 }]);
      const freed = await route.prepare(c, params, "req-freed");
      const sent2 = await freed.submit(verify, () => undefined);
      expect(btcOf(sent2).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR);
    });

    it("a CPFP child's fresh change pick stays reserved while the prepare lives", async () => {
      /* A send that runs while the child's pick is held must step over it; releasing the child
         hands the index back out. */
      const c = ctx();
      const parent = await send(c);
      const child = await route.prepareCpfp(
        c,
        { method: "cpfp", ...cpfpOf(parent, 10) },
        parent,
        "req-cpfp",
      );
      setUtxos([{ txid: funding(3, 50_000).txid, vout: 0, value: 50_000 }]);
      const held = await route.prepare(c, params, "req-held");
      const sent = await held.submit(verify, () => undefined);
      expect(btcOf(sent).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR_2);
      child.release();
      setUtxos([{ txid: funding(4, 50_000).txid, vout: 0, value: 50_000 }]);
      const freed = await route.prepare(c, params, "req-freed");
      const sent2 = await freed.submit(verify, () => undefined);
      expect(btcOf(sent2).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR);
    });

    it("a failed CPFP build frees the change index it reserved", async () => {
      /* A target rate the child's inputs cannot pay makes the exact build throw inside the try,
         after the change pick is already reserved — the pick must come back for the next send. */
      const c = ctx();
      const parent = await send(c);
      await expectPrepareRefusal(
        route.prepareCpfp(c, { method: "cpfp", ...cpfpOf(parent, 10_000) }, parent, "req-cpfp"),
        "insufficient-funds",
      );
      const prepared = await route.prepare(c, params, "req-send");
      const sent = await prepared.submit(verify, () => undefined);
      expect(btcOf(sent).outputs.find((o) => o.own)?.address).toBe(CHANGE_ADDR);
    });
  });

  describe("cpfp of an incoming unconfirmed payment", () => {
    const verify = { kind: "password" as const, password: "pw" };
    /** An unconfirmed transaction paying the account `value` per output — untracked by the wallet. */
    const incoming = (
      seed: number,
      values: ReadonlyArray<number>,
      meta: { fee: number; weight: number },
    ): string => {
      const prev = new Transaction({ version: 2 });
      prev.addInput({ txid: TXID(seed), index: 0, sequence: 0xffffffff });
      for (const value of values) {
        prev.addOutput({ script, amount: BigInt(value) });
      }
      PREVS.set(prev.id, prev.toBytes(true, false));
      poolTxs.push({ txid: prev.id, fee: meta.fee, weight: meta.weight, confirmed: false });
      setUtxos(values.map((value, vout) => ({ txid: prev.id, vout, value, confirmed: false })));
      return prev.id;
    };
    const inputOf = (txid: string, satPerVbyte: number) => ({
      method: "cpfp" as const,
      account: {
        kind: "hd" as const,
        walletId: "w",
        groupIndex: 0,
        template: "btc.bip84" as const,
      },
      network: "bip122:000000000019d6689c085ae165831e93",
      txid,
      fee: { satPerVbyte },
    });
    const independentCpfp = (
      hash: string,
      tx: { fee: number; weight: number; status: { confirmed: boolean } } | "fail",
    ) => ({
      get: async (u: string) => {
        if (u === "/fee-estimates") {
          return Promise.resolve({ "1": 20, "3": 10, "6": 5, "144": 1 });
        }
        if (u === `/tx/${hash}`) {
          return tx === "fail"
            ? Promise.reject(new TypeError("fetch failed"))
            : Promise.resolve(tx);
        }
        return Promise.resolve([]);
      },
      post: async () => Promise.resolve(TXID(9)),
    });
    const confirmPoolTx = (hash: string): void => {
      const meta = poolTxs.find((t) => t.txid === hash);
      if (meta !== undefined) {
        meta.confirmed = true;
      }
    };

    it("builds a child over one own output — no parentId, no target, a build summary", async () => {
      const c = ctx();
      const txid = incoming(7, [50_000], { fee: 560, weight: 560 });
      const prepared = await route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-in");
      expect(prepared.target).toBeUndefined();
      expect(prepared.bitcoin).toBeDefined();
      expect(prepared.bitcoin?.inputs).toHaveLength(1);
      const child = await prepared.submit(verify, () => undefined);
      expect(child.parentId).toBeUndefined();
      expect(btcOf(child).inputs).toHaveLength(1);
      expect(btcOf(child).inputs[0]?.txid).toBe(txid);
    });

    it("the child spends every own output of the parent", async () => {
      const c = ctx();
      const txid = incoming(8, [30_000, 20_000], { fee: 560, weight: 560 });
      const prepared = await route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-in2");
      expect(prepared.bitcoin?.inputs).toHaveLength(2);
      const child = await prepared.submit(verify, () => undefined);
      expect(
        btcOf(child)
          .inputs.map((i) => i.vout)
          .toSorted((a, b) => a - b),
      ).toStrictEqual([0, 1]);
    });

    it("the child fee reaches the target package rate over the esplora fee and weight", async () => {
      const c = ctx();
      const weight = 560;
      const parentFee = 1400;
      const txid = incoming(9, [100_000], { fee: parentFee, weight });
      const prepared = await route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-rate");
      const child = await prepared.submit(verify, () => undefined);
      const record = btcOf(child);
      const parentVsize = Math.ceil(weight / 4);
      expect(record.fee).toBe(Math.ceil(20 * (parentVsize + record.vsize)) - parentFee);
    });

    it("the child fee reaches the target package rate over a tracked parent's record", async () => {
      const c = ctx();
      const parent = await send(c);
      const prepared = await route.prepareCpfp(
        c,
        { method: "cpfp", ...cpfpOf(parent, 10) },
        parent,
        "req-rate2",
      );
      const child = await prepared.submit(verify, () => undefined);
      const record = btcOf(child);
      const before = btcOf(parent);
      expect(record.fee).toBe(Math.ceil(10 * (before.vsize + record.vsize)) - before.fee);
    });

    it("a disagreement on the parent fee is refused as invalid-request", async () => {
      const c = ctx();
      const txid = incoming(10, [50_000], { fee: 560, weight: 560 });
      independentMode = {
        kind: "available",
        source: "host",
        client: independentCpfp(txid, { fee: 999, weight: 560, status: { confirmed: false } }),
      };
      await expect(route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-dis")).rejects.toThrow(
        "the endpoints disagree on the parent transaction's fee or weight",
      );
    });

    it("an unavailable independent endpoint records reads-unverified", async () => {
      const c = ctx();
      const txid = incoming(11, [50_000], { fee: 560, weight: 560 });
      independentMode = { kind: "unavailable" };
      const prepared = await route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-unav");
      expect(prepared.checks).toContain("reads-unverified");
    });

    it("a failing independent read records reads-unverified and builds anyway", async () => {
      const c = ctx();
      const txid = incoming(12, [50_000], { fee: 560, weight: 560 });
      independentMode = {
        kind: "available",
        source: "host",
        client: independentCpfp(txid, "fail"),
      };
      const prepared = await route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-fail");
      expect(prepared.checks).toContain("reads-unverified");
    });

    it("a confirmed scan output refuses as invalid-request", async () => {
      const c = ctx();
      const { txid } = funding(13, 50_000);
      setUtxos([{ txid, vout: 0, value: 50_000 }]);
      await expect(route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-conf")).rejects.toThrow(
        "the parent transaction is confirmed",
      );
    });

    it("an untracked parent the endpoint reports confirmed refuses as invalid-request", async () => {
      const c = ctx();
      const txid = incoming(14, [50_000], { fee: 560, weight: 560 });
      confirmPoolTx(txid);
      await expect(route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-conf2")).rejects.toThrow(
        "the parent transaction is confirmed",
      );
    });

    it("no own output of the parent refuses input-unknown", async () => {
      const c = ctx();
      setUtxos(DEFAULT_UTXOS);
      await expectPrepareRefusal(
        route.prepareCpfp(c, inputOf(TXID(42), 20), undefined, "req-unknown"),
        "input-unknown",
      );
    });

    it("a concurrent child of the same parent refuses input-held", async () => {
      const c = ctx();
      const txid = incoming(15, [50_000], { fee: 560, weight: 560 });
      const first = await route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-h1");
      await expectPrepareRefusal(
        route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-h2"),
        "input-held",
      );
      first.release();
      const again = await route.prepareCpfp(c, inputOf(txid, 20), undefined, "req-h3");
      again.release();
    });

    it("a malformed txid is invalid-request before any network read", async () => {
      const c = ctx();
      await expect(
        route.prepareCpfp(c, inputOf("not-a-txid", 20), undefined, "req-bad"),
      ).rejects.toThrow(/txid/);
    });
  });

  it("every segwit-v0 PSBT input carries its previous transaction, fetched for spent inputs only", async () => {
    setUtxos(DEFAULT_UTXOS);
    const c = ctx();
    signedCalls.length = 0;
    hexCalls.length = 0;
    const original = await send(c);
    const sendPsbt = signedPsbt(0);
    expect(sendPsbt.inputsLength).toBe(1);
    expect(sendPsbt.getInput(0).nonWitnessUtxo).toBeDefined();
    // Raws are fetched only for what a PSBT spends: the send selected one of the two utxos.
    expect(hexCalls).toStrictEqual([DEFAULT_UTXOS[0]!.txid]);
    hexCalls.length = 0;
    const child = await route.prepareCpfp(
      c,
      { method: "cpfp", ...cpfpOf(original, 10) },
      original,
      "req-c",
    );
    expect(hexCalls).toStrictEqual([original.hash]);
    await child.submit({ kind: "password", password: "pw" }, () => undefined);
    expect(signedPsbt(1).getInput(0).nonWitnessUtxo).toBeDefined();
    hexCalls.length = 0;
    const bumped = await route.prepareReplace(c, original, "speed-up", "req-r");
    // The record persists txid/vout/value/address only — the prevouts are re-fetched for the
    // rebuild, exactly once per spent input.
    expect(hexCalls).toStrictEqual([DEFAULT_UTXOS[0]!.txid]);
    await bumped.submit({ kind: "password", password: "pw" }, () => undefined);
    const bumpPsbt = signedPsbt(2);
    for (let i = 0; i < bumpPsbt.inputsLength; i++) {
      expect(bumpPsbt.getInput(i).nonWitnessUtxo).toBeDefined();
    }
  });

  it("a replacement spends only the original's inputs — never unselected utxos", async () => {
    signedCalls.length = 0;
    setUtxos([
      { txid: funding(1, 50_000).txid, vout: 0, value: 50_000 },
      { txid: funding(2, 30_000).txid, vout: 0, value: 30_000 },
      { txid: funding(3, 40_000).txid, vout: 0, value: 40_000 },
    ]);
    const c = ctx();
    const original = await send(c);
    const originalInputs = signedPsbt(0).inputsLength;
    expect(originalInputs).toBe(1);
    const speedUp = await route.prepareReplace(c, original, "speed-up", "req-speed-up");
    await speedUp.submit({ kind: "password", password: "pw" }, () => undefined);
    const cancel = await route.prepareReplace(c, original, "cancel", "req-cancel");
    await cancel.submit({ kind: "password", password: "pw" }, () => undefined);
    for (const n of [1, 2] as const) {
      const tx = signedPsbt(n);
      const txids = new Set(inputTxids(tx));
      // Exactly the original's inputs, each once — unselected utxos and duplicates are bugs.
      expect(tx.inputsLength).toBe(originalInputs);
      expect(txids.size).toBe(tx.inputsLength);
    }
  });

  it("fee bumps keep the original account's groupIndex", async () => {
    signedCalls.length = 0;
    setUtxos(DEFAULT_UTXOS);
    const c = ctx();
    const original = await routeSend(route, c, {
      account: { kind: "hd", walletId: "w", groupIndex: 1, template: "btc.bip84" },
      network: "bip122:000000000019d6689c085ae165831e93",
      to: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      amount: 10_000n,
      fee: "slow",
      verify: { kind: "password", password: "pw" },
    });
    expect(signGroupIndex(0)).toBe(1);
    const bumped = await route.prepareReplace(c, original, "speed-up", "req-r");
    await bumped.submit({ kind: "password", password: "pw" }, () => undefined);
    expect(signGroupIndex(1)).toBe(1);
    const child = await route.prepareCpfp(
      c,
      { method: "cpfp", ...cpfpOf(original, 10, 1) },
      original,
      "req-c",
    );
    await child.submit({ kind: "password", password: "pw" }, () => undefined);
    expect(signGroupIndex(2)).toBe(1);
  });
});

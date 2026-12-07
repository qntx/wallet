/**
 * Shared fake-Esplora + TransactionController rig for bitcoin tests. Modelled on
 * tests/bitcoin-rbf.test.ts but wired to a real TransactionController (the tests there drive the
 * route directly and therefore cannot reach controller-level behaviour such as the `replaced`
 * sibling transition or restart-time decode). Polling runs on `manualTimers` — faithful one-shot
 * `setTimeout` semantics — so a loop that forgets to re-arm stops, exactly as in production.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { HDKey } from "@scure/bip32";
import { NETWORK, p2wpkh, Transaction } from "@scure/btc-signer";

import type { Wallet } from "@qntx/wallet";
import type { BitcoinAccountTemplate } from "@qntx/wallet-chains/bitcoin";
import { bitcoinAddressFromXpub } from "@qntx/wallet-chains/bitcoin";
import type { chains } from "@qntx/wallet/chains";

import { scripthash, scriptPubKey } from "../../src/chains/bitcoin-scan.ts";
import { EsploraError } from "../../src/chains/bitcoin.ts";
import type { Esplora } from "../../src/chains/bitcoin.ts";
import type { NetworkController } from "../../src/networks/controller.ts";
import { createMemoryEngineStore } from "../../src/store/memory.ts";
import { TransactionController } from "../../src/transactions/controller.ts";
import type { SignParams, TrackedTransaction, TxState } from "../../src/transactions/route.ts";
import { bombedStore } from "../send-helpers.ts";
import { manualTimers } from "./timers.ts";
import type { ManualTimers } from "./timers.ts";

/** The rig's poll interval; `Booted.polls` fires it once per poll. */
export const POLL_MS = 4000;

/** Type-narrowing stubs, like tests/send-helpers.ts's `noSpark` — no `as` casts needed. */
const isWallet = (_v: unknown): _v is Wallet => true;
const isNetworks = (_v: unknown): _v is NetworkController => true;
const isChainsApis = (_v: unknown): _v is ReturnType<typeof chains> => true;

const stub = <T>(v: unknown, guard: (v: unknown) => v is T): T => {
  if (guard(v)) {
    return v;
  }
  throw new Error("unreachable");
};

const pubkey = (key: HDKey): Uint8Array => {
  const p = key.publicKey;
  if (p === undefined || p === null) {
    throw new Error("hd key has no public key");
  }
  return p;
};

const privkey = (key: HDKey): Uint8Array => {
  const p = key.privateKey;
  if (p === undefined || p === null) {
    throw new Error("hd key has no private key");
  }
  return p;
};

/** Reads a PSBT input's bip32/taproot derivation path without trusting scure's `any` types. */
const numberArray = (v: unknown): ReadonlyArray<number> | undefined =>
  Array.isArray(v) && v.every((n) => typeof n === "number") ? v : undefined;

const pairMeta = (v: unknown): unknown => {
  if (!Array.isArray(v) || !Array.isArray(v[0]) || v[0].length < 2) {
    return undefined;
  }
  const meta: unknown = v[0][1];
  return meta;
};

const bip32Path = (input: { bip32Derivation?: unknown }): ReadonlyArray<number> | undefined => {
  const meta = pairMeta(input.bip32Derivation);
  if (typeof meta !== "object" || meta === null || !("path" in meta)) {
    return undefined;
  }
  return numberArray(meta.path);
};

const tapPath = (input: { tapBip32Derivation?: unknown }): ReadonlyArray<number> | undefined => {
  const meta = pairMeta(input.tapBip32Derivation);
  if (typeof meta !== "object" || meta === null || !("der" in meta)) {
    return undefined;
  }
  const { der } = meta;
  if (typeof der !== "object" || der === null || !("path" in der)) {
    return undefined;
  }
  return numberArray(der.path);
};

const inputPath = (input: {
  bip32Derivation?: unknown;
  tapBip32Derivation?: unknown;
}): ReadonlyArray<number> => bip32Path(input) ?? tapPath(input) ?? [0, 0];

const SEED = new Uint8Array(64).fill(1);
const PURPOSE: Record<string, number> = {
  "btc.bip44": 44,
  "btc.bip49": 49,
  "btc.bip84": 84,
  "btc.bip86": 86,
};
/** The account root for a template — each legacy template gets its honest purpose path. */
const rootOf = (template: string): HDKey =>
  HDKey.fromMasterSeed(SEED).derive(`m/${PURPOSE[template] ?? 84}'/0'/0'`);

export const HD = HDKey.fromMasterSeed(SEED).derive("m/84'/0'/0'");
export const PUB = HD.deriveChild(0).deriveChild(0);
export const OUR_ADDR = p2wpkh(pubkey(PUB), NETWORK).address;
/** The first change index the wallet ever picks: mark 0 hands out /1/1 — index 0 is never used. */
export const CHANGE_ADDR = p2wpkh(pubkey(HD.deriveChild(1).deriveChild(1)), NETWORK).address;
export const RECIP = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
export const NET = "bip122:000000000019d6689c085ae165831e93";
export const ACCOUNT = {
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template: "btc.bip84" as const,
};
export const VERIFY = { kind: "password" as const, password: "pw" };

const SEED_TXID = (n: number): string => n.toString(16).padStart(2, "0").repeat(32);

/** Esplora scripthash of a raw output script — sha256 hex, as `scripthash` computes per address. */
const hexOf = (script: Uint8Array): string =>
  [...sha256(script)].map((b) => b.toString(16).padStart(2, "0")).join("");

export type FakeUtxo = {
  readonly txid: string;
  readonly vout: number;
  readonly value: number;
  readonly confirmed: boolean;
};

export type Backing = { collections: Map<string, Map<string, Uint8Array>> };
export type Booted = {
  readonly ctl: TransactionController;
  readonly timers: ManualTimers;
  readonly backing: Backing;
  /** `n` sequential status polls — one `fire(POLL_MS)` each, the loop re-arming between them. */
  readonly polls: (n?: number) => Promise<void>;
};

export type PostMode =
  | { readonly kind: "ok" }
  /** The node keeps the transaction but the answer is lost (5xx, timeout). */
  | { readonly kind: "accept-then-throw"; readonly error: unknown }
  /** The answer says nothing reliable — a transport failure or a node refusal. */
  | { readonly kind: "throw"; readonly error: unknown };

export type BtcWorld = {
  readonly boot: (backing?: Backing) => Promise<Booted>;
  readonly send: (booted: Booted, amount: bigint, requestId: string) => Promise<TrackedTransaction>;
  readonly fund: (seed: number, value: number, confirmed?: boolean) => FakeUtxo;
  /** Funds receive-address 0 with one transaction carrying one output per value. */
  readonly fundMany: (seed: number, values: ReadonlyArray<number>, confirmed?: boolean) => string;
  /** Funds the account's change-chain address at `index` — a deep own-change coin. */
  readonly fundChange: (
    chainIndex: number,
    seed: number,
    value: number,
    confirmed?: boolean,
  ) => FakeUtxo;
  readonly spend: (txid: string, vout: number) => void;
  /** Exposes a broadcast transaction's outputs to the scan as unconfirmed outputs. */
  readonly expose: (tx: TrackedTransaction) => void;
  readonly markUsed: (hash: string, txid: string) => void;
  readonly setStatus: (txid: string, s: unknown) => void;
  readonly setIndependentStatus: (txid: string, s: unknown) => void;
  /** The fee/weight pair `/tx/:txid` serves for an untracked parent read, on both endpoints. */
  readonly setTxMeta: (txid: string, meta: { fee: number; weight: number } | undefined) => void;
  /** The independent endpoint's `/tx/:txid/hex` — hex string, or an Error for a failed read. */
  readonly setIndependentHex: (txid: string, s: string | Error) => void;
  /** The primary's raw bytes for `txid`, hex-encoded — what an honest second endpoint serves. */
  readonly rawHexOf: (txid: string) => string | undefined;
  /** Every get path the independent endpoint was asked, in order. */
  readonly independentRequests: string[];
  /** While on, every `/tx/:txid` read fails like a dropped connection. */
  readonly failLookups: (on: boolean) => void;
  /** The chain tip `/blocks/tip/height` serves — 200 puts a height-100 block well past final. */
  readonly setTip: (height: number) => void;
  /** Scripts an error `/blocks/tip/height` throws — a failing finality read. */
  readonly failTip: (error: Error) => void;
  /**
   * The next Esplora `get` waits on the promise — a slow endpoint. `match` restricts the gate to
   * the first path containing it.
   */
  readonly gateGet: (p: Promise<void>, match?: string) => void;
  /** The next Esplora `post` waits on the promise — a broadcast held in flight. */
  readonly gatePost: (p: Promise<void>) => void;
  /** Every POST /tx body the endpoint was asked for, gated ones included — attempts, not receipts. */
  readonly postAttempts: string[];
  /** The block hash `/block-height/:height` serves; unset heights answer 404 like electrs. */
  readonly setBlockHash: (height: number, hash: string) => void;
  /** Scripts the `/tx/:prevTxid/outspends` answer — any value, or an Error to make the read fail. */
  readonly setOutspends: (txid: string, answer: unknown) => void;
  /** Marks `prevTxid:vout` spent by `spenderTxid` in the outspends index. */
  readonly spendBy: (
    prevTxid: string,
    vout: number,
    spenderTxid: string,
    confirmed: boolean,
  ) => void;
  readonly setPost: (mode: PostMode) => void;
  /** Overrides the primary endpoint's `/fee-estimates` answer — an Error throws the read. */
  readonly setFeeEstimates: (estimates: unknown) => void;
  /** Overrides the independent endpoint's `/fee-estimates` answer — an Error throws the read. */
  readonly setIndependentFeeEstimates: (estimates: unknown) => void;
  /** When set, matching engine-store `put`s throw — a test-only persistence bomb. */
  readonly bomb: {
    fail: ((collection: string, key: string, bytes: Uint8Array) => boolean) | undefined;
  };
  readonly utxos: Map<string, FakeUtxo[]>;
  readonly statuses: Map<string, unknown>;
  readonly broadcasts: string[];
  /** Every POST /tx body the endpoint was asked about, in order — accepted or not. */
  readonly posts: string[];
  /** Every esplora `get` path, in order — filter to count a particular endpoint's calls. */
  readonly requests: string[];
  readonly signedCalls: SignParams[];
  /** Every message the engine's logger warned about, in order. */
  readonly warnings: string[];
  readonly clock: { t: number };
  /** The same chains api and endpoint the controller was wired with — for the dApp paths. */
  readonly apis: ReturnType<typeof chains>;
  readonly es: Esplora;
  readonly persistedUtxos: (
    backing: Backing,
  ) => Promise<Record<string, { status?: string; txId?: string }>>;
  readonly persistedTx: (
    backing: Backing,
    id: string,
  ) => Promise<Record<string, unknown> | undefined>;
  readonly OUR_HASH: string;
};

export const stateOf = (ctl: TransactionController, tx: TrackedTransaction): TxState | undefined =>
  ctl.getState().txs[tx.id]?.state;

/** `tx.hash` with the undefined case collapsed — the tracked flows always set it. */
export const hashOf = (tx: TrackedTransaction): string => tx.hash ?? "";

export const rawOf = (tx: TrackedTransaction): string => tx.raw ?? "";

/** The tracked tx's recorded btc input txids. */
export const inputTxidsOf = (tx: TrackedTransaction): ReadonlyArray<string> =>
  (tx.btc?.inputs ?? []).map((i) => i.txid);

/** Serialized snapshot writes (BtcUtxoStore.persist) need one macrotask to drain. */
export const flush = async (): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve);
  });
};

const readJson = (raw: Uint8Array | undefined): unknown => {
  if (raw === undefined) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
  return parsed;
};

const isStringRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asUtxoMap = (v: unknown): Record<string, { status?: string; txId?: string }> => {
  const out: Record<string, { status?: string; txId?: string }> = {};
  if (!isStringRecord(v)) {
    return out;
  }
  for (const [k, entry] of Object.entries(v)) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const e: { status?: string; txId?: string } = {};
    if ("status" in entry && typeof entry.status === "string") {
      e.status = entry.status;
    }
    if ("txId" in entry && typeof entry.txId === "string") {
      e.txId = entry.txId;
    }
    out[k] = e;
  }
  return out;
};

const asRecord = (v: unknown): Record<string, unknown> | undefined => {
  if (!isStringRecord(v)) {
    return undefined;
  }
  return { ...v };
};

export const send = async (
  booted: Booted,
  amount: bigint,
  requestId: string,
): Promise<TrackedTransaction> => {
  const prepared = await booted.ctl.prepareSend(
    { account: ACCOUNT, network: NET, to: RECIP, amount, fee: "slow" },
    requestId,
  );
  return prepared.submit(VERIFY, () => undefined);
};

export const persistedUtxos = async (
  backing: Backing,
): Promise<Record<string, { status?: string; txId?: string }>> => {
  const raw = await createMemoryEngineStore(backing).collection("btc-utxos").get("state");
  return asUtxoMap(readJson(raw));
};

export const persistedTx = async (
  backing: Backing,
  id: string,
): Promise<Record<string, unknown> | undefined> => {
  const raw = await createMemoryEngineStore(backing).collection("transactions").get(id);
  return asRecord(readJson(raw));
};

export const world = (
  options: {
    readonly independent?: boolean | (() => "available" | "unavailable");
    readonly template?: BitcoinAccountTemplate;
    /** The flag `chains.account` reports — a device entry never confirmed shows `false`. */
    readonly confirmed?: boolean;
    /** The sealed change mark `chains.account` reports — 0 when the wallet proved nothing. */
    readonly changeMark?: number;
  } = {},
): BtcWorld => {
  /** The world's own account template — bip84 unless the test asks for a legacy one. */
  const template: BitcoinAccountTemplate = options.template ?? "btc.bip84";
  const ownAddr = bitcoinAddressFromXpub(rootOf(template).publicExtendedKey, template, NET, 0, 0);
  const ownHash = scripthash(ownAddr, NETWORK);
  /** Txid → raw transaction bytes (funding txs and everything the wallet broadcasts). */
  const raws = new Map<string, Uint8Array>();
  /** Scripthash → currently-unspent outputs (the test moves coins by hand). */
  const utxos = new Map<string, FakeUtxo[]>();
  /** Scripthash → every txid it ever touched, so /txs marks the address `used`. */
  const history = new Map<string, Set<string>>();
  /**
   * Txid → the embedded transaction status payload; "404" makes the esplora get throw like electrs
   * does.
   */
  const statuses = new Map<string, unknown>();
  /** A second endpoint's statuses, when `options.independent` asks for one. */
  const independentStatuses = new Map<string, unknown>();
  /** Txid → the fee/weight `/tx/:txid` answers with; undefined-meta entries serve neither field. */
  const txMetas = new Map<string, { fee: number; weight: number } | undefined>();
  /** The second endpoint's `/tx/:txid/hex` answers — hex or an Error; absent means a 404. */
  const independentHexes = new Map<string, string | Error>();
  /** Txid → scripted `/outspends` answer; unset falls back to "no output spent". */
  const outspends = new Map<string, unknown>();
  /** The chain tip `/blocks/tip/height` serves — an Error makes the read throw. */
  const tip: { h: number | Error } = { h: 200 };
  /** Height → the block hash `/block-height/:height` serves; unset heights 404 like electrs. */
  const blockHashes = new Map<number, string>();
  const broadcasts: string[] = [];
  /** When set, the next Esplora `get` (matching `match`, when given) waits on it. */
  let getGate: { readonly promise: Promise<void>; readonly match?: string } | undefined;
  /** When set, the next Esplora `post` waits on it. */
  let postGate: Promise<void> | undefined;
  const postAttempts: string[] = [];
  const posts: string[] = [];
  const requests: string[] = [];
  const signedCalls: SignParams[] = [];
  const warnings: string[] = [];
  let postMode: PostMode = { kind: "ok" };
  /** The primary endpoint's `/fee-estimates` answer — mutable per test. */
  let feeEstimates: unknown = { "1": 20, "3": 10, "6": 5, "144": 1 };
  /** The independent endpoint's `/fee-estimates` answer — an Error throws the read. */
  let independentEstimates: unknown = { "1": 20, "3": 10, "6": 5, "144": 1 };
  /** When set, every `/tx/:txid` read throws like a dropped connection. */
  let statusFail = false;

  const markUsed = (hash: string, txid: string): void => {
    const set = history.get(hash) ?? new Set<string>();
    set.add(txid);
    history.set(hash, set);
  };

  /** A real transaction paying one own address — its txid survives the prevout checks. */
  const fundAt = (address: string, seed: number, value: number, confirmed: boolean): FakeUtxo => {
    const prev = new Transaction({ version: 2 });
    prev.addInput({ txid: SEED_TXID(seed), index: 0, sequence: 0xffffffff });
    prev.addOutput({ script: scriptPubKey(address, NETWORK), amount: BigInt(value) });
    raws.set(prev.id, prev.toBytes(true, false));
    const hash = scripthash(address, NETWORK);
    const utxo: FakeUtxo = { txid: prev.id, vout: 0, value, confirmed };
    const list = utxos.get(hash) ?? [];
    list.push(utxo);
    utxos.set(hash, list);
    markUsed(hash, prev.id);
    return utxo;
  };

  /** A real transaction paying receive-address 0 — its txid survives the prevout checks. */
  const fund = (seed: number, value: number, confirmed = true): FakeUtxo =>
    fundAt(ownAddr, seed, value, confirmed);

  /** One real transaction paying receive-address 0 once per value. */
  const fundMany = (seed: number, values: ReadonlyArray<number>, confirmed = true): string => {
    const prev = new Transaction({ version: 2 });
    prev.addInput({ txid: SEED_TXID(seed), index: 0, sequence: 0xffffffff });
    for (const value of values) {
      prev.addOutput({ script: scriptPubKey(ownAddr, NETWORK), amount: BigInt(value) });
    }
    raws.set(prev.id, prev.toBytes(true, false));
    const list = utxos.get(ownHash) ?? [];
    for (const [vout, value] of values.entries()) {
      list.push({ txid: prev.id, vout, value, confirmed });
    }
    utxos.set(ownHash, list);
    markUsed(ownHash, prev.id);
    return prev.id;
  };

  /** A real transaction paying the change-chain address at `index`. */
  const fundChange = (
    chainIndex: number,
    seed: number,
    value: number,
    confirmed = true,
  ): FakeUtxo =>
    fundAt(
      bitcoinAddressFromXpub(rootOf(template).publicExtendedKey, template, NET, 1, chainIndex),
      seed,
      value,
      confirmed,
    );

  /**
   * A broadcast transaction's outputs join the scan as unconfirmed, exactly as production's scan
   * sees them — the CPFP path draws the parent's own outputs from here.
   */
  const expose = (tx: TrackedTransaction): void => {
    if (tx.raw === undefined) {
      throw new Error("tracked transaction carries no raw bytes");
    }
    const parsed = Transaction.fromRaw(Uint8Array.from(Buffer.from(tx.raw, "hex")), {
      allowUnknownInputs: true,
    });
    for (let vout = 0; vout < parsed.outputsLength; vout += 1) {
      const output = parsed.getOutput(vout);
      if (output.script === undefined || output.amount === undefined) {
        continue;
      }
      const key = hexOf(output.script);
      const list = utxos.get(key) ?? [];
      list.push({ txid: parsed.id, vout, value: Number(output.amount), confirmed: false });
      utxos.set(key, list);
      markUsed(key, parsed.id);
    }
  };

  /** Removes an outpoint from the unspent set — what confirmation of its spender does. */
  const spend = (txid: string, vout: number): void => {
    utxos.set(
      ownHash,
      (utxos.get(ownHash) ?? []).filter((u) => !(u.txid === txid && u.vout === vout)),
    );
  };

  /** Every get path the independent endpoint was asked, in order. */
  const independentRequests: string[] = [];

  const get = (url: string): unknown => {
    requests.push(url);
    const sh = /^\/scripthash\/([0-9a-f]{64})\/(txs|utxo)$/.exec(url);
    if (sh !== null) {
      const h = sh[1] ?? "";
      if (sh[2] === "txs") {
        return [...(history.get(h) ?? [])].map((txid) => ({ txid }));
      }
      return (utxos.get(h) ?? []).map((u) => ({
        txid: u.txid,
        vout: u.vout,
        value: u.value,
        status: u.confirmed ? { confirmed: true, block_height: 100 } : { confirmed: false },
      }));
    }
    if (url === "/fee-estimates") {
      if (feeEstimates instanceof Error) {
        throw feeEstimates;
      }
      return feeEstimates;
    }
    if (url === "/blocks/tip/height") {
      if (tip.h instanceof Error) {
        throw tip.h;
      }
      return tip.h;
    }
    const bh = /^\/block-height\/(\d+)$/.exec(url);
    if (bh !== null) {
      const h = blockHashes.get(Number(bh[1]));
      if (h === undefined) {
        throw new EsploraError(`esplora ${url}: 404`, false);
      }
      return h;
    }
    const hm = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(url);
    if (hm !== null) {
      return Buffer.from(raws.get(hm[1] ?? "") ?? new Uint8Array()).toString("hex");
    }
    const om = /^\/tx\/([0-9a-f]{64})\/outspends$/.exec(url);
    if (om !== null) {
      const answer = outspends.get(om[1] ?? "");
      if (answer instanceof Error) {
        throw answer;
      }
      if (answer !== undefined) {
        return answer;
      }
      const raw = raws.get(om[1] ?? "");
      if (raw === undefined) {
        throw new EsploraError(`esplora ${url}: 404`, false);
      }
      const tx = Transaction.fromRaw(raw, { allowUnknownInputs: true });
      return Array.from({ length: tx.outputsLength }, () => ({ spent: false }));
    }
    const sm = /^\/tx\/([0-9a-f]{64})$/.exec(url);
    if (sm !== null) {
      if (statusFail) {
        throw new TypeError("fetch failed");
      }
      const s = statuses.get(sm[1] ?? "");
      // A scripted Error answers the read with that failure — a 503, a timeout, a 4xx.
      if (s instanceof Error) {
        throw s;
      }
      // A real Esplora answers 404 for an unknown/evicted txid — the client throws.
      if (s === undefined || s === "404") {
        throw new EsploraError(`esplora ${url}: 404`, false);
      }
      return { status: s, ...txMetas.get(sm[1] ?? "") };
    }
    throw new Error(`unmocked esplora get ${url}`);
  };

  const esploraStub = {
    get: async (u: string) => {
      await Promise.resolve();
      const gate = getGate;
      if (gate !== undefined && (gate.match === undefined || u.includes(gate.match))) {
        getGate = undefined;
        await gate.promise;
      }
      return get(u);
    },
    post: async (_u: string, body: string) => {
      await Promise.resolve();
      postAttempts.push(body);
      const gate = postGate;
      if (gate !== undefined) {
        postGate = undefined;
        await gate;
      }
      posts.push(body);
      if (postMode.kind === "throw") {
        throw postMode.error;
      }
      const raw = new Uint8Array(Buffer.from(body, "hex"));
      const tx = Transaction.fromRaw(raw, { allowUnknownInputs: true });
      raws.set(tx.id, raw);
      broadcasts.push(tx.id);
      if (postMode.kind === "accept-then-throw") {
        throw postMode.error;
      }
      return tx.id;
    },
  };

  /** The independent endpoint: /status and /hex are the reads cross-checks ask of it. */
  const independentStub = {
    get: async (u: string) => {
      await Promise.resolve();
      independentRequests.push(u);
      const hm = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(u);
      if (hm !== null) {
        const s = independentHexes.get(hm[1] ?? "");
        if (s instanceof Error) {
          throw s;
        }
        if (s === undefined) {
          throw new EsploraError(`esplora ${u}: 404`, false);
        }
        return s;
      }
      const sm = /^\/tx\/([0-9a-f]{64})$/.exec(u);
      if (sm !== null) {
        const s = independentStatuses.get(sm[1] ?? "");
        if (s instanceof Error) {
          throw s;
        }
        if (s === undefined) {
          throw new EsploraError(`esplora ${u}: 404`, false);
        }
        return { status: s, ...txMetas.get(sm[1] ?? "") };
      }
      if (u === "/fee-estimates") {
        if (independentEstimates instanceof Error) {
          throw independentEstimates;
        }
        return independentEstimates;
      }
      throw new Error(`unmocked independent esplora get ${u}`);
    },
    post: async () => {
      await Promise.resolve();
      throw new Error("unmocked independent esplora post");
    },
  };

  const apis = stub(
    {
      account: async (p: { groupIndex: number; template?: BitcoinAccountTemplate }) => {
        await Promise.resolve();
        const t = p.template ?? "btc.bip84";
        const root = rootOf(t);
        return {
          template: t,
          network: NET,
          groupIndex: p.groupIndex,
          xpub: root.publicExtendedKey,
          fingerprint: "00000000",
          path: `m/${PURPOSE[t] ?? 84}'/0'/0'`,
          changeMark: options.changeMark ?? 0,
          confirmed: options.confirmed ?? true,
        };
      },
      sign: async (p: SignParams) => {
        await Promise.resolve();
        signedCalls.push(p);
        const req = p.request;
        if (req.kind !== "bitcoin.psbt") {
          throw new Error("wrong kind");
        }
        const root = rootOf(req.sign[0]?.template ?? template);
        const tx = Transaction.fromPSBT(req.psbt);
        for (let i = 0; i < tx.inputsLength; i += 1) {
          const path = inputPath(tx.getInput(i));
          const key = root.deriveChild(path.at(-2) ?? 0).deriveChild(path.at(-1) ?? 0);
          tx.signIdx(privkey(key), i);
        }
        return { kind: "bitcoin.psbt", signedPsbt: tx.toPSBT() };
      },
    },
    isChainsApis,
  );

  const clock = { t: 1_000_000 };
  let tag = 0;
  const bomb: BtcWorld["bomb"] = { fail: undefined };

  const boot = async (backing?: Backing): Promise<Booted> => {
    const timers = manualTimers();
    const store = backing ?? { collections: new Map<string, Map<string, Uint8Array>>() };
    const ctl = new TransactionController({
      wallet: stub({}, isWallet),
      networks: stub(
        {
          info: (network: string) => ({
            family: network.startsWith("eip155") ? "evm" : "bitcoin",
          }),
          enabled: (family: string) => (family === "bitcoin" ? [NET] : []),
          esplora: () => esploraStub,
          independentEsplora: () =>
            typeof options.independent === "function"
              ? options.independent() === "available"
                ? { kind: "available", source: "host", client: independentStub }
                : { kind: "unavailable" }
              : options.independent === true
                ? { kind: "available", source: "host", client: independentStub }
                : { kind: "not-needed" },
        },
        isNetworks,
      ),
      openStore: async () => {
        await Promise.resolve();
        return bombedStore(createMemoryEngineStore(store), bomb);
      },
      random: (n) => {
        tag += 1;
        return new Uint8Array(n).fill(tag % 256);
      },
      setTimer: timers.setTimer,
      now: () => clock.t,
      logger: {
        warn: (msg) => {
          warnings.push(msg);
        },
      },
      pollMs: POLL_MS,
      chains: apis,
    });
    await ctl.init();
    const polls = async (n = 1): Promise<void> => {
      for (let i = 0; i < n; i += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each poll re-arms the next
        await timers.fire(POLL_MS);
      }
    };
    return { ctl, timers, backing: store, polls };
  };

  return {
    boot,
    send: async (booted, amount, requestId) => {
      const prepared = await booted.ctl.prepareSend(
        { account: { ...ACCOUNT, template }, network: NET, to: RECIP, amount, fee: "slow" },
        requestId,
      );
      return prepared.submit(VERIFY, () => undefined);
    },
    fund,
    fundMany,
    fundChange,
    spend,
    expose,
    markUsed,
    setStatus: (txid: string, s: unknown) => {
      statuses.set(txid, s);
    },
    setIndependentStatus: (txid: string, s: unknown) => {
      independentStatuses.set(txid, s);
    },
    setTxMeta: (txid, meta) => {
      txMetas.set(txid, meta);
    },
    setIndependentHex: (txid: string, s: string | Error) => {
      independentHexes.set(txid, s);
    },
    /** The primary's raw bytes for `txid`, hex-encoded — what an honest second endpoint serves. */
    rawHexOf: (txid: string): string | undefined => {
      const raw = raws.get(txid);
      return raw === undefined ? undefined : Buffer.from(raw).toString("hex");
    },
    failLookups: (on: boolean) => {
      statusFail = on;
    },
    setTip: (height: number) => {
      tip.h = height;
    },
    failTip: (error: Error) => {
      tip.h = error;
    },
    gateGet: (p: Promise<void>, match?: string) => {
      getGate = { promise: p, ...(match === undefined ? {} : { match }) };
    },
    gatePost: (p: Promise<void>) => {
      postGate = p;
    },
    setBlockHash: (height: number, hash: string) => {
      blockHashes.set(height, hash);
    },
    setOutspends: (txid: string, answer: unknown) => {
      outspends.set(txid, answer);
    },
    spendBy: (prevTxid: string, vout: number, spenderTxid: string, confirmed: boolean) => {
      const cur = outspends.get(prevTxid);
      const list: unknown[] = Array.isArray(cur) ? [...(cur as ReadonlyArray<unknown>)] : [];
      while (list.length <= vout) {
        list.push({ spent: false });
      }
      list[vout] = {
        spent: true,
        txid: spenderTxid,
        vin: 0,
        status: { confirmed, ...(confirmed ? { block_height: 100 } : {}) },
      };
      outspends.set(prevTxid, list);
    },
    setPost: (mode: PostMode) => {
      postMode = mode;
    },
    setFeeEstimates: (estimates: unknown) => {
      feeEstimates = estimates;
    },
    setIndependentFeeEstimates: (estimates: unknown) => {
      independentEstimates = estimates;
    },
    bomb,
    statuses,
    utxos,
    broadcasts,
    posts,
    postAttempts,
    requests,
    independentRequests,
    signedCalls,
    warnings,
    clock,
    apis,
    es: esploraStub,
    persistedUtxos,
    persistedTx,
    OUR_HASH: ownHash,
  };
};

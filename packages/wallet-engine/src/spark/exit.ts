/** Unilateral Spark exit records, chain-derived status, planning and the per-account runner. */
import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";

import { exitTransactions } from "@qntx/spark";
import type { SparkExitChain, SparkNetwork } from "@qntx/spark";

import { EsploraError } from "../chains/bitcoin.ts";
import type { Esplora } from "../chains/bitcoin.ts";
import type { EngineLogger } from "../events.ts";
import type { EngineCollection, EngineStore } from "../store/port.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EXIT_POLL_MS = 60_000;
const DIRECT_TIMELOCK_OFFSET = 50;

/* @qntx/spark 0.5.2's `relativeTimelock` reports 65533 for disabled sequences (split nodes carry
   0xfffffffd), so the engine reads input 0's sequence itself. Never use `relativeTimelock`. */
export const bip68Blocks = (sequence: number): number => {
  if (sequence >= 0x80000000) {
    return 0;
  }
  if (Math.floor(sequence / 0x400000) % 2 === 1) {
    throw new Error("time-based relative timelocks are unsupported");
  }
  return sequence % 0x10000;
};

const parseTx = (bytes: Uint8Array): Transaction =>
  Transaction.fromRaw(bytes, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });

const txHex = (bytes: Uint8Array): string => hex.encode(bytes);
const outpoint0 = (bytes: Uint8Array): { txid: string; vout: number; sequence: number } => {
  const input = parseTx(bytes).getInput(0);
  if (!(input.txid instanceof Uint8Array) || input.index === undefined) {
    throw new Error("unilateral exit transaction has no input 0 outpoint");
  }
  return {
    txid: hex.encode(input.txid),
    vout: input.index,
    sequence: input.sequence ?? 0xffffffff,
  };
};

export type SparkExitTransactionRecord = {
  readonly nodeId: string;
  readonly kind: "node" | "refund";
  readonly txid: string;
  readonly parentTxid: string;
  readonly parentVout: number;
  readonly timelock: number;
  readonly hex: string;
};

export type SparkExitSweepRecord = {
  readonly state: "signing" | "signed" | "broadcast" | "confirmed" | "failed";
  readonly address: string;
  readonly feeRateSatPerVbyte: number;
  readonly feeSats: number;
  readonly amountSats: number;
  readonly refundTxid: string;
  readonly hex?: string;
  readonly txid?: string;
  readonly error?: string;
};

export type SparkExitRecord = {
  readonly leafId: string;
  readonly amountSats: number;
  readonly createdAt: number;
  readonly transactions: ReadonlyArray<SparkExitTransactionRecord>;
  readonly directNodes: ReadonlyArray<{ readonly nodeId: string; readonly txid: string }>;
  readonly refundVariants: ReadonlyArray<{ readonly txid: string; readonly hex: string }>;
  readonly sweep?: SparkExitSweepRecord;
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const uint = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const hexId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
const evenHex = (v: unknown): v is string =>
  typeof v === "string" && v.length % 2 === 0 && /^[0-9a-f]*$/i.test(v);

const validSweep = (v: unknown): SparkExitSweepRecord | undefined => {
  if (!isObject(v)) {
    return undefined;
  }
  const { state } = v;
  if (
    (state !== "signing" &&
      state !== "signed" &&
      state !== "broadcast" &&
      state !== "confirmed" &&
      state !== "failed") ||
    typeof v["address"] !== "string" ||
    !uint(v["feeRateSatPerVbyte"]) ||
    !uint(v["feeSats"]) ||
    !uint(v["amountSats"]) ||
    !hexId(v["refundTxid"]) ||
    (v["hex"] !== undefined && !evenHex(v["hex"])) ||
    (v["txid"] !== undefined && !hexId(v["txid"])) ||
    (v["error"] !== undefined && typeof v["error"] !== "string")
  ) {
    return undefined;
  }
  return {
    state,
    address: v["address"],
    feeRateSatPerVbyte: v["feeRateSatPerVbyte"],
    feeSats: v["feeSats"],
    amountSats: v["amountSats"],
    refundTxid: v["refundTxid"],
    ...(typeof v["hex"] === "string" ? { hex: v["hex"] } : {}),
    ...(typeof v["txid"] === "string" ? { txid: v["txid"] } : {}),
    ...(typeof v["error"] === "string" ? { error: v["error"] } : {}),
  };
};

export const validateExitRecord = (v: unknown): SparkExitRecord | undefined => {
  if (
    !isObject(v) ||
    typeof v["leafId"] !== "string" ||
    !uint(v["amountSats"]) ||
    !uint(v["createdAt"]) ||
    !Array.isArray(v["transactions"]) ||
    !Array.isArray(v["directNodes"]) ||
    !Array.isArray(v["refundVariants"])
  ) {
    return undefined;
  }
  const transactions: SparkExitTransactionRecord[] = [];
  for (const raw of v["transactions"]) {
    if (!isObject(raw)) {
      return undefined;
    }
    const { kind } = raw;
    if (
      typeof raw["nodeId"] !== "string" ||
      (kind !== "node" && kind !== "refund") ||
      !hexId(raw["txid"]) ||
      !hexId(raw["parentTxid"]) ||
      !uint(raw["parentVout"]) ||
      !uint(raw["timelock"]) ||
      !evenHex(raw["hex"])
    ) {
      return undefined;
    }
    transactions.push({
      nodeId: raw["nodeId"],
      kind,
      txid: raw["txid"],
      parentTxid: raw["parentTxid"],
      parentVout: raw["parentVout"],
      timelock: raw["timelock"],
      hex: raw["hex"],
    });
  }
  const directNodes: Array<{ nodeId: string; txid: string }> = [];
  for (const raw of v["directNodes"]) {
    if (!isObject(raw) || typeof raw["nodeId"] !== "string" || !hexId(raw["txid"])) {
      return undefined;
    }
    directNodes.push({ nodeId: raw["nodeId"], txid: raw["txid"] });
  }
  const refundVariants: Array<{ txid: string; hex: string }> = [];
  for (const raw of v["refundVariants"]) {
    if (!isObject(raw) || !hexId(raw["txid"]) || !evenHex(raw["hex"])) {
      return undefined;
    }
    refundVariants.push({ txid: raw["txid"], hex: raw["hex"] });
  }
  const sweep = v["sweep"] === undefined ? undefined : validSweep(v["sweep"]);
  if (v["sweep"] !== undefined && sweep === undefined) {
    return undefined;
  }
  return {
    leafId: v["leafId"],
    amountSats: v["amountSats"],
    createdAt: v["createdAt"],
    transactions,
    directNodes,
    refundVariants,
    ...(sweep === undefined ? {} : { sweep }),
  };
};

/** Freeze a stored chain into the exact package record this wallet will broadcast. */
export const buildExitRecord = (chain: SparkExitChain, createdAt: number): SparkExitRecord => {
  const flat = exitTransactions([chain]);
  const transactions = flat.map((tx) => {
    const input = outpoint0(tx.transaction);
    return {
      nodeId: tx.nodeId,
      kind: tx.kind,
      txid: tx.txid,
      parentTxid: input.txid,
      parentVout: input.vout,
      timelock: bip68Blocks(input.sequence),
      hex: txHex(tx.transaction),
    };
  });
  const refundAmount = parseTx(chain.refundTx).getOutput(0).amount;
  if (refundAmount === undefined) {
    throw new Error("stored refund transaction has no output 0 amount");
  }
  const refundVariants = [chain.refundTx, chain.directRefundTx, chain.directFromCpfpRefundTx]
    .filter((tx): tx is Uint8Array => tx !== undefined)
    .map((tx) => ({ txid: parseTx(tx).id, hex: txHex(tx) }));
  return {
    leafId: chain.leafId,
    amountSats: Number(refundAmount),
    createdAt,
    transactions,
    directNodes: chain.nodes.flatMap((node) =>
      node.directTx === undefined ? [] : [{ nodeId: node.nodeId, txid: parseTx(node.directTx).id }],
    ),
    refundVariants,
  };
};

export type SparkExitStatus =
  | {
      readonly phase: "waiting-confirmation";
      readonly index: number;
      readonly txid: string;
      readonly deadlineHeight?: number;
    }
  | {
      readonly phase: "waiting-timelock";
      readonly index: number;
      readonly txid: string;
      readonly blocks: number;
      readonly readyHeight: number;
    }
  | {
      readonly phase: "ready";
      readonly index: number;
      readonly txid: string;
      readonly deadlineHeight?: number;
    }
  | { readonly phase: "watchtower"; readonly txid: string }
  | { readonly phase: "sweep-ready"; readonly refundTxid: string }
  | { readonly phase: "sweeping"; readonly txid: string }
  | { readonly phase: "done"; readonly txid: string }
  | { readonly phase: "blocked"; readonly reason: string };

export type SparkExitState = {
  readonly leafId: string;
  readonly amountSats: number;
  readonly count: number;
  readonly confirmed: number;
  readonly status: SparkExitStatus;
};

type TxStatus = { known: boolean; confirmed: boolean; height?: number };
export type ExitObservation = {
  readonly tip: number;
  readonly statuses: ReadonlyMap<string, TxStatus>;
  /** `${txid}:${vout}` → spending txid. */
  readonly spends: ReadonlyMap<string, string>;
  /** Outpoints proven spent whose spender is not one of this record's candidates. */
  readonly unidentifiedSpends?: ReadonlySet<string>;
  /** Outpoints whose spend state the endpoint could not answer on this tick. */
  readonly unknownSpends?: ReadonlySet<string>;
};

const spendKey = (txid: string, vout: number): string => `${txid}:${String(vout)}`;
const deadline = (height: number | undefined, timelock: number): number | undefined =>
  height !== undefined && timelock > 0 ? height + timelock + DIRECT_TIMELOCK_OFFSET : undefined;

/** The exact status state machine; every input is a chain fact, so restart derives the same answer. */
export const deriveExitStatus = (
  record: SparkExitRecord,
  observation: ExitObservation,
  previous?: SparkExitState,
): SparkExitState => {
  const count = record.transactions.length;
  const base = { leafId: record.leafId, amountSats: record.amountSats, count };
  const { sweep } = record;
  if (sweep !== undefined && sweep.state !== "failed") {
    if (sweep.state === "confirmed") {
      return { ...base, confirmed: count, status: { phase: "done", txid: sweep.txid ?? "" } };
    }
    if (sweep.txid !== undefined) {
      const seen = observation.statuses.get(sweep.txid);
      if (seen?.confirmed === true) {
        return { ...base, confirmed: count, status: { phase: "done", txid: sweep.txid } };
      }
      return { ...base, confirmed: count, status: { phase: "sweeping", txid: sweep.txid } };
    }
  }

  let confirmedCount = 0;
  for (const [index, tx] of record.transactions.entries()) {
    const own = observation.statuses.get(tx.txid);
    if (own?.confirmed === true) {
      confirmedCount += 1;
      continue;
    }
    const parentTxid = index === 0 ? tx.parentTxid : record.transactions[index - 1]?.txid;
    const parent = parentTxid === undefined ? undefined : observation.statuses.get(parentTxid);
    const parentHeight = parent?.height;
    const dl = deadline(parentHeight, tx.timelock);
    const timed = dl === undefined ? {} : { deadlineHeight: dl };
    if (parent?.confirmed !== true) {
      return {
        ...base,
        confirmed: confirmedCount,
        status: {
          phase: "waiting-confirmation",
          index: Math.max(0, index - 1),
          txid: parentTxid ?? tx.parentTxid,
        },
      };
    }

    const key = spendKey(tx.parentTxid, tx.parentVout);
    if (observation.unidentifiedSpends?.has(key) === true) {
      return {
        ...base,
        confirmed: confirmedCount,
        status: { phase: "blocked", reason: "conflict (unidentified spender)" },
      };
    }
    const spentBy = observation.spends.get(key);
    if (spentBy !== undefined) {
      if (spentBy === tx.txid) {
        return {
          ...base,
          confirmed: confirmedCount,
          status: { phase: "waiting-confirmation", index, txid: tx.txid, ...timed },
        };
      }
      const variant = record.refundVariants.find((v) => v.txid === spentBy);
      if (variant !== undefined) {
        if (observation.statuses.get(variant.txid)?.confirmed === true) {
          return {
            ...base,
            confirmed: confirmedCount,
            status: { phase: "sweep-ready", refundTxid: variant.txid },
          };
        }
        return {
          ...base,
          confirmed: confirmedCount,
          status: { phase: "waiting-confirmation", index, txid: variant.txid },
        };
      }
      const direct = record.directNodes.find((node) => node.txid === spentBy);
      if (direct !== undefined) {
        const confirmedVariant = record.refundVariants.find(
          (v) => observation.statuses.get(v.txid)?.confirmed === true,
        );
        if (confirmedVariant !== undefined) {
          return {
            ...base,
            confirmed: confirmedCount,
            status: { phase: "sweep-ready", refundTxid: confirmedVariant.txid },
          };
        }
        const leafNode = record.transactions.at(-2);
        if (leafNode !== undefined && direct.nodeId === leafNode.nodeId) {
          for (const refundVariant of record.refundVariants) {
            let input: { txid: string; vout: number };
            try {
              input = outpoint0(hex.decode(refundVariant.hex));
            } catch {
              continue;
            }
            if (input.txid !== direct.txid) {
              continue;
            }
            const variantStatus = observation.statuses.get(refundVariant.txid);
            const spendsDirect =
              observation.spends.get(spendKey(input.txid, input.vout)) === refundVariant.txid;
            if (variantStatus?.confirmed === true) {
              return {
                ...base,
                confirmed: confirmedCount,
                status: { phase: "sweep-ready", refundTxid: refundVariant.txid },
              };
            }
            if (spendsDirect || variantStatus?.known === true) {
              return {
                ...base,
                confirmed: confirmedCount,
                status: { phase: "waiting-confirmation", index, txid: refundVariant.txid },
              };
            }
          }
          return {
            ...base,
            confirmed: confirmedCount,
            status: { phase: "watchtower", txid: direct.txid },
          };
        }
        return {
          ...base,
          confirmed: confirmedCount,
          status: {
            phase: "blocked",
            reason: "watchtower exit: the operators must recover this leaf",
          },
        };
      }
      return {
        ...base,
        confirmed: confirmedCount,
        status: { phase: "blocked", reason: `conflict ${spentBy}` },
      };
    }

    if (own?.known === true) {
      return {
        ...base,
        confirmed: confirmedCount,
        status: { phase: "waiting-confirmation", index, txid: tx.txid, ...timed },
      };
    }
    if (observation.unknownSpends?.has(key) === true) {
      if (previous !== undefined) {
        return previous;
      }
      return {
        ...base,
        confirmed: confirmedCount,
        status: { phase: "blocked", reason: "spend status unavailable" },
      };
    }
    const readyHeight = (parentHeight ?? 0) + tx.timelock;
    if (observation.tip + 1 < readyHeight) {
      return {
        ...base,
        confirmed: confirmedCount,
        status: {
          phase: "waiting-timelock",
          index,
          txid: tx.txid,
          blocks: readyHeight - (observation.tip + 1),
          readyHeight,
        },
      };
    }
    return {
      ...base,
      confirmed: confirmedCount,
      status: { phase: "ready", index, txid: tx.txid, ...timed },
    };
  }
  const refund = record.transactions.at(-1);
  if (refund !== undefined) {
    return {
      ...base,
      confirmed: confirmedCount,
      status: { phase: "sweep-ready", refundTxid: refund.txid },
    };
  }
  return {
    ...base,
    confirmed: confirmedCount,
    status: { phase: "blocked", reason: "empty exit record" },
  };
};

const readStatus = async (es: Esplora, txid: string): Promise<TxStatus> => {
  try {
    // `/tx/<id>/status` answers `{confirmed:false}` even for an unknown txid on the
    // blockstream/esplora regtest image; the full transaction read is the only one that
    // distinguishes absence with a 404.
    const answer: unknown = await es.get(`/tx/${txid}`);
    const status = isObject(answer) ? answer["status"] : undefined;
    if (!isObject(status)) {
      throw new TypeError("malformed transaction status");
    }
    if (status["confirmed"] !== true) {
      return { known: true, confirmed: false };
    }
    return typeof status["block_height"] === "number"
      ? { known: true, confirmed: true, height: status["block_height"] }
      : { known: true, confirmed: false };
  } catch (error) {
    if (isObject(error) && error["transient"] !== true) {
      return { known: false, confirmed: false };
    }
    throw error;
  }
};

const spenderCandidates = (
  record: SparkExitRecord,
  txid: string,
  vout: number,
): ReadonlySet<string> => {
  const candidates = new Set<string>();
  for (const tx of record.transactions) {
    if (tx.parentTxid !== txid || tx.parentVout !== vout) {
      continue;
    }
    candidates.add(tx.txid);
    const direct = record.directNodes.find((node) => node.nodeId === tx.nodeId);
    if (direct !== undefined) {
      candidates.add(direct.txid);
    }
  }
  for (const variant of record.refundVariants) {
    try {
      const input = outpoint0(hex.decode(variant.hex));
      if (input.txid === txid && input.vout === vout) {
        candidates.add(variant.txid);
      }
    } catch {
      // A malformed persisted variant cannot be a sweep input.
    }
  }
  return candidates;
};

/** Reads every status and exact outspend the state machine needs. */
export const observeExit = async (
  es: Esplora,
  record: SparkExitRecord,
): Promise<ExitObservation> => {
  const tip: unknown = await es.get("/blocks/tip/height");
  if (!uint(tip)) {
    throw new TypeError("malformed tip height");
  }
  const ids = new Set<string>();
  for (const tx of record.transactions) {
    ids.add(tx.txid);
    ids.add(tx.parentTxid);
  }
  for (const node of record.directNodes) {
    ids.add(node.txid);
  }
  for (const variant of record.refundVariants) {
    ids.add(variant.txid);
  }
  if (record.sweep?.txid !== undefined) {
    ids.add(record.sweep.txid);
  }
  const statuses = new Map(
    await Promise.all([...ids].map(async (id) => [id, await readStatus(es, id)] as const)),
  );
  const spends = new Map<string, string>();
  const unidentifiedSpends = new Set<string>();
  const unknownSpends = new Set<string>();
  const outpoints = new Map<string, Set<number>>();
  const addOutpoint = (txid: string, vout: number): void => {
    const existing = outpoints.get(txid) ?? new Set<number>();
    existing.add(vout);
    outpoints.set(txid, existing);
  };
  for (const tx of record.transactions) {
    addOutpoint(tx.parentTxid, tx.parentVout);
  }
  for (const variant of record.refundVariants) {
    try {
      const input = outpoint0(hex.decode(variant.hex));
      addOutpoint(input.txid, input.vout);
    } catch {
      // A malformed persisted variant cannot be a sweep input; record validation bounds only its hex shape.
    }
  }
  const identifySpender = (txid: string, vout: number): string | undefined => {
    const known = [...spenderCandidates(record, txid, vout)].filter(
      (candidate) => statuses.get(candidate)?.known === true,
    );
    return known.length === 1 ? known[0] : undefined;
  };
  await Promise.all(
    [...outpoints].map(async ([txid, vouts]) => {
      let rows: unknown;
      let unavailable = false;
      try {
        rows = await es.get(`/tx/${txid}/outspends`);
      } catch (error) {
        if (!(isObject(error) && error["transient"] !== true)) {
          throw error;
        }
        unavailable = true;
      }
      if (!unavailable && !Array.isArray(rows)) {
        throw new TypeError("malformed transaction outspends");
      }
      for (const vout of vouts) {
        const key = spendKey(txid, vout);
        if (unavailable) {
          const inferred = identifySpender(txid, vout);
          if (inferred === undefined) {
            unknownSpends.add(key);
          } else {
            spends.set(key, inferred);
          }
          continue;
        }
        const row: unknown = Array.isArray(rows) ? (rows[vout] as unknown) : undefined;
        if (!isObject(row)) {
          unknownSpends.add(key);
          continue;
        }
        if (row["spent"] !== true) {
          if (row["spent"] !== false) {
            unknownSpends.add(key);
          }
          continue;
        }
        if (hexId(row["txid"])) {
          spends.set(key, row["txid"]);
          continue;
        }
        const inferred = identifySpender(txid, vout);
        if (inferred === undefined) {
          unidentifiedSpends.add(key);
        } else {
          spends.set(key, inferred);
        }
      }
    }),
  );
  return { tip, statuses, spends, unidentifiedSpends, unknownSpends };
};

export const sparkExitCollection = (store: EngineStore, accountKey: string): EngineCollection =>
  store.collection(`spark-unilateral-exits:${accountKey}`);

export const loadExitRecords = async (
  collection: EngineCollection,
  logger: EngineLogger,
): Promise<Map<string, SparkExitRecord>> => {
  const out = new Map<string, SparkExitRecord>();
  const keys = await collection.list();
  const rows = await Promise.all(
    keys.map(async (key) => [key, await collection.get(key)] as const),
  );
  for (const [key, bytes] of rows) {
    if (bytes === undefined) {
      continue;
    }
    try {
      const record = validateExitRecord(JSON.parse(decoder.decode(bytes)));
      if (record === undefined || record.leafId !== key) {
        logger.warn(`malformed spark unilateral exit record ${key}; skipped`);
        continue;
      }
      out.set(key, record);
    } catch {
      logger.warn(`malformed spark unilateral exit record ${key}; skipped`);
    }
  }
  return out;
};

export const putExitRecord = async (
  collection: EngineCollection,
  record: SparkExitRecord,
): Promise<void> => {
  await collection.put(record.leafId, encoder.encode(JSON.stringify(record)));
};

export type SparkExitPlan = {
  readonly leafId: string;
  readonly amountSats: number;
  readonly transactions: ReadonlyArray<{
    readonly txid: string;
    readonly kind: "node" | "refund";
    readonly nodeId: string;
    readonly timelock: number;
    readonly status:
      | { readonly state: "confirmed"; readonly height: number }
      | { readonly state: "mempool" }
      | { readonly state: "unbroadcast" };
  }>;
  readonly blocksRemaining: number;
  readonly estimatedFeeSats: number;
  readonly economical: boolean;
};

const vsizeOf = (bytes: Uint8Array): number => {
  const tx = parseTx(bytes);
  const total = tx.toBytes(true, true).length;
  const base = tx.toBytes(true, false).length;
  return Math.ceil((base * 3 + total) / 4);
};

/** Read-only plan for the host; the fee estimate uses the fixed one-input child shape. */
export const planExitRecord = async (
  record: SparkExitRecord,
  es: Esplora,
  feeRate: number,
): Promise<SparkExitPlan> => {
  const reads = await Promise.all(record.transactions.map(async (tx) => readStatus(es, tx.txid)));
  const statuses: Array<SparkExitPlan["transactions"][number]["status"]> = reads.map((read) =>
    read.confirmed && read.height !== undefined
      ? { state: "confirmed", height: read.height }
      : read.known
        ? { state: "mempool" }
        : { state: "unbroadcast" },
  );
  const unconfirmed = record.transactions.filter((_, i) => statuses[i]?.state !== "confirmed");
  const blocksRemaining =
    unconfirmed.reduce((sum, tx) => sum + tx.timelock, 0) + unconfirmed.length;
  const estimatedFeeSats =
    unconfirmed.reduce(
      (sum, tx) => sum + Math.ceil(feeRate * (vsizeOf(hex.decode(tx.hex)) + 151)),
      0,
    ) + Math.ceil(feeRate * 100);
  return {
    leafId: record.leafId,
    amountSats: record.amountSats,
    transactions: record.transactions.map((tx, i) => ({
      txid: tx.txid,
      kind: tx.kind,
      nodeId: tx.nodeId,
      timelock: tx.timelock,
      status: statuses[i] ?? { state: "unbroadcast" },
    })),
    blocksRemaining,
    estimatedFeeSats,
    economical: record.amountSats > estimatedFeeSats + 294,
  };
};

/** Per-account ticker: records only, operator-independent, chain-derived on every pass. */
export class SparkUnilateralExits {
  private readonly options: {
    readonly network: SparkNetwork;
    readonly l1: (network: SparkNetwork) => Esplora;
    readonly logger: EngineLogger;
    readonly onChange: (exits: Readonly<Record<string, SparkExitState>>) => void;
  };
  private readonly collection: EngineCollection;
  private readonly setTimer: (ms: number, fn: () => void) => () => void;
  private stopTimer: (() => void) | undefined;
  private active = false;
  private readonly lastStates = new Map<string, SparkExitState>();

  constructor(
    options: {
      readonly network: SparkNetwork;
      readonly l1: (network: SparkNetwork) => Esplora;
      readonly logger: EngineLogger;
      readonly onChange: (exits: Readonly<Record<string, SparkExitState>>) => void;
    },
    collection: EngineCollection,
    setTimer: (ms: number, fn: () => void) => () => void,
  ) {
    this.options = options;
    this.collection = collection;
    this.setTimer = setTimer;
  }

  start(): void {
    this.stop();
    void this.tick();
  }

  private schedule(): void {
    if (this.stopTimer !== undefined) {
      return;
    }
    this.stopTimer = this.setTimer(EXIT_POLL_MS, () => {
      this.stopTimer = undefined;
      void this.tick();
    });
  }

  stop(): void {
    this.stopTimer?.();
    this.stopTimer = undefined;
  }

  async tick(): Promise<Readonly<Record<string, SparkExitState>>> {
    if (this.active) {
      return {};
    }
    this.active = true;
    try {
      const records = await loadExitRecords(this.collection, this.options.logger);
      const out: Record<string, SparkExitState> = {};
      if (records.size === 0) {
        this.lastStates.clear();
        this.options.onChange(out);
        return out;
      }
      const es = this.options.l1(this.options.network);
      /* oxlint-disable eslint/no-await-in-loop -- each record reconciliation is persisted before the next one starts */
      for (const stored of records.values()) {
        try {
          let record = stored;
          const { sweep } = record;
          if (sweep?.state === "signed" && sweep.hex !== undefined) {
            const sweepTxid = sweep.txid ?? parseTx(hex.decode(sweep.hex)).id;
            let accepted = false;
            let refusal: string | undefined;
            try {
              await es.post("/tx", sweep.hex);
              accepted = true;
            } catch (error) {
              if (error instanceof EsploraError && !error.transient) {
                try {
                  const seen = await readStatus(es, sweepTxid);
                  accepted = seen.known;
                  if (!accepted) {
                    refusal = error.message;
                  }
                } catch (statusError) {
                  if (!(statusError instanceof EsploraError) || statusError.transient) {
                    throw statusError;
                  }
                  refusal = error.message;
                }
              } else if (!(error instanceof EsploraError) || error.transient) {
                // A transient rebroadcast failure leaves the signed record for the next tick.
              }
            }
            if (accepted) {
              record = {
                ...record,
                sweep: { ...sweep, state: "broadcast", txid: sweepTxid },
              };
              await putExitRecord(this.collection, record);
            } else if (refusal !== undefined) {
              record = {
                ...record,
                sweep: { ...sweep, state: "failed", txid: sweepTxid, error: refusal },
              };
              await putExitRecord(this.collection, record);
            }
          }
          const observation = await observeExit(es, record);
          const currentSweep = record.sweep;
          if (
            currentSweep !== undefined &&
            currentSweep.state === "broadcast" &&
            currentSweep.txid !== undefined &&
            observation.statuses.get(currentSweep.txid)?.confirmed === true
          ) {
            record = { ...record, sweep: { ...currentSweep, state: "confirmed" } };
            await putExitRecord(this.collection, record);
          }
          const derived = deriveExitStatus(record, observation, this.lastStates.get(record.leafId));
          this.lastStates.set(record.leafId, derived);
          out[record.leafId] = derived;
        } catch (error) {
          this.options.logger.warn(
            `spark unilateral exit ${stored.leafId}: status read failed`,
            error,
          );
        }
      }
      /* oxlint-enable eslint/no-await-in-loop */
      this.options.onChange(out);
      this.schedule();
      return out;
    } finally {
      this.active = false;
    }
  }
}

/** Bitcoin route: scan → coin-select → PSBT → sign → broadcast, plus esplora status poll. */
import { hex } from "@scure/base";
import { Address, OutScript, Transaction } from "@scure/btc-signer";
import { RawTx } from "@scure/btc-signer/script.js";
import { inputBeforeSign } from "@scure/btc-signer/transaction.js";

import { buildCpfpChild } from "@qntx/spark";
import { ChainError } from "@qntx/wallet-chains";
import {
  changeScanReach,
  decodeBitcoinPsbt,
  bitcoinNetwork,
  bitcoinPubkeyFromXpub,
} from "@qntx/wallet-chains/bitcoin";
import type { BitcoinAccountTemplate, BitcoinOwn } from "@qntx/wallet-chains/bitcoin";

import {
  BitcoinScanStore,
  BtcFrozenStore,
  BtcUtxoStore,
  scanChain,
  scanUtxos,
  scriptPubKey,
} from "../chains/bitcoin-scan.ts";
import type { ScanAddress, ScanUtxo } from "../chains/bitcoin-scan.ts";
import {
  BitcoinChainAdapter,
  EsploraError,
  estimateVsize,
  dustLimit,
  feeTiers,
  esploraTransactionStatus,
  INPUT_VBYTES,
  selectableUtxos,
} from "../chains/bitcoin.ts";
import type { BtcUtxo, Esplora } from "../chains/bitcoin.ts";
import { PrepareRefusedError } from "../errors.ts";
import type { EngineLogger } from "../events.ts";
import { isCustomFeeInput, validateBitcoinCustomFee } from "../fees.ts";
import type { BitcoinCustomFee, EvmCustomFee } from "../fees.ts";
import type { Independent, NetworkController } from "../networks/controller.ts";
import {
  collectChecks,
  exceedsNetworkCap,
  feeReachesAmount,
  mergeSatPerByte,
} from "../requests/checks.ts";
import type { RequestCheckCode } from "../requests/checks.ts";
import type { PreparedBitcoinPsbt } from "../requests/types.ts";
import type { EngineStore } from "../store/port.ts";
import {
  RESUBMIT_BASE_MS,
  RESUBMIT_MAX_MS,
  STUCK_AFTER_MS,
  STUCK_NOTE,
  submitSigned,
} from "./broadcast.ts";
import type { BroadcastVerdict, SignedBroadcast } from "./broadcast.ts";
import { failTx, includedPoll, newId, replacementStaleReason } from "./route.ts";
import type {
  BitcoinBuildSummary,
  ChainRequestInput,
  PrepareParams,
  SparkExitTag,
  PreparedRequest,
  RouteContext,
  SendParams,
  AccountRef,
  SignResult,
  SparkDepositTag,
  TrackedTransaction,
  TxBlock,
  TxPoll,
  TxState,
} from "./route.ts";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/**
 * The states whose transaction bytes exist or did: a `signed` row signed, everything past it
 * broadcast, and a `failed`/`dropped`/`replaced` transaction may still surface. A `draft` or
 * `rejected` row's sign call failed either before the factor verified — no signature exists — or
 * after it, when the kernel had already sealed the mark past the picked index; either way its own
 * output stays free for the change pick.
 */
const SIGNED_STATES: ReadonlySet<TxState> = new Set([
  "signed",
  "submitted",
  "pending",
  "confirmed",
  "failed",
  "dropped",
  "replaced",
]);

/**
 * What a send, replacement or child build needs beyond the persisted record — derived from the
 * account and a fresh scan every time, so nothing of it has to survive a restart in memory.
 */
type SpendContext = {
  readonly template: BitcoinAccountTemplate;
  readonly groupIndex: number;
  readonly network: string;
  readonly fp: number;
  /** The sealed change mark the account reported — the bound the kernel will recompute. */
  readonly mark: number;
  /** Whether the serving entry was ever matched by an on-device verify-address. */
  readonly confirmed: boolean;
  /** The template's own change chain scan — the pool the change pick draws from. */
  readonly changeChain: ReadonlyArray<ScanAddress>;
  /**
   * Every unspent output the scan found on the account's addresses, any height — unconfirmed
   * outputs paid by others included. What a CPFP child draws from.
   */
  readonly unspent: ReadonlyArray<BtcUtxo>;
  /** `unspent` filtered to the spendable rule: confirmed, or the wallet's own unconfirmed change. */
  readonly candidates: ReadonlyArray<BtcUtxo>;
  /** `candidates` minus user-frozen and inscription-protected outpoints — the automatic picks. */
  readonly spendable: ReadonlyArray<BtcUtxo>;
  readonly pathOf: (u: { readonly address: string }) => number[];
  readonly pubkeyOf: (u: { readonly address: string }) => Uint8Array;
  readonly scriptOf: (u: { readonly address: string }) => Uint8Array;
};

/** The finalized network transaction of a signed PSBT: its hex and its txid. */
const extractSigned = (result: SignResult): { readonly raw: string; readonly txid: string } => {
  if (result.kind !== "bitcoin.psbt" || !(result.signedPsbt instanceof Uint8Array)) {
    throw new Error("unexpected bitcoin sign result");
  }
  const signed = Transaction.fromPSBT(result.signedPsbt);
  signed.finalize();
  return { raw: hex.encode(signed.extract()), txid: signed.id };
};

/**
 * What a failed `POST /tx` says about the bytes: Esplora answers a node rejection
 * (`sendrawtransaction` error) with a 4xx; a 5xx, timeout or network failure says nothing.
 */
export const esploraBroadcastVerdict = (error: unknown): BroadcastVerdict =>
  error instanceof EsploraError && !error.transient ? "refused" : undefined;

const esploraBroadcast = (
  es: Esplora,
  signed: ReturnType<typeof extractSigned>,
  held: { readonly hold: () => void; readonly release: () => void },
): SignedBroadcast => ({
  id: signed.txid,
  raw: signed.raw,
  ...held,
  send: async () => String(await es.post("/tx", signed.raw)),
  verdict: esploraBroadcastVerdict,
  known: async () => esploraKnows(es, signed.txid),
});

/** True when the endpoint knows `txid`; a 4xx is "not known", anything else is rethrown. */
const esploraKnows = async (es: Esplora, txid: string): Promise<boolean> =>
  (await esploraTransactionStatus(es, txid)) !== undefined;

/** Bitcoin Core `submitpackage` accepts a package only when its top-level message is success. */
export const sparkPackageError = (answer: unknown): string | undefined => {
  if (!isObject(answer)) {
    return "malformed submitpackage response";
  }
  if (answer["package_msg"] !== "success") {
    const detail = JSON.stringify(answer).slice(0, 300);
    return `submitpackage failed: ${detail}`;
  }
  return undefined;
};

/**
 * Whether somebody else's transaction spent one of `tx`'s inputs, told by the prevouts'
 * `/outspends`: a confirmed foreign spend settles the tracker as `replaced`; an unconfirmed one
 * means the bytes can never land — pointless to rebroadcast, but the drop clock keeps running.
 * Unreadable answers are a missed check, not a poll failure.
 */
const foreignSpend = async (
  es: Esplora,
  tx: TrackedTransaction,
): Promise<"confirmed" | "unconfirmed" | undefined> => {
  if (tx.raw === undefined || tx.hash === undefined) {
    return undefined;
  }
  let inputs: ReadonlyArray<{ txid?: Uint8Array; index?: number }>;
  try {
    const parsed = Transaction.fromRaw(hex.decode(tx.raw), { allowUnknownInputs: true });
    inputs = Array.from({ length: parsed.inputsLength }, (_, i) => parsed.getInput(i));
  } catch {
    return undefined;
  }
  const prevs = [
    ...new Set(inputs.flatMap((i) => (i.txid instanceof Uint8Array ? [hex.encode(i.txid)] : []))),
  ];
  const outspends = new Map<string, ReadonlyArray<unknown>>();
  await Promise.all(
    prevs.map(async (txid) => {
      try {
        const answer: unknown = await es.get(`/tx/${txid}/outspends`);
        if (Array.isArray(answer)) {
          outspends.set(txid, answer);
        }
      } catch {
        // tolerated — the drop/rebroadcast rules below still apply
      }
    }),
  );
  let unconfirmed = false;
  for (const input of inputs) {
    if (!(input.txid instanceof Uint8Array) || input.index === undefined) {
      continue;
    }
    const entry = outspends.get(hex.encode(input.txid))?.[input.index];
    if (!isObject(entry) || entry["spent"] !== true || entry["txid"] === tx.hash) {
      continue;
    }
    const { status } = entry;
    if (isObject(status) && status["confirmed"] === true) {
      return "confirmed";
    }
    unconfirmed = true;
  }
  return unconfirmed ? "unconfirmed" : undefined;
};

export const fetchRawTxes = async (
  es: { readonly get: (path: string) => Promise<unknown> },
  utxos: ReadonlyArray<{ readonly txid: string }>,
): Promise<Map<string, Uint8Array>> => {
  const out = new Map<string, Uint8Array>();
  await Promise.all(
    utxos.map(async (u) => {
      const raw = await es.get(`/tx/${u.txid}/hex`);
      if (typeof raw !== "string") {
        throw new TypeError(`esplora /tx/${u.txid}/hex: not a string`);
      }
      const bytes = hex.decode(raw);
      if (Transaction.fromRaw(bytes, { allowUnknownInputs: true }).id !== u.txid) {
        throw new Error(`esplora /tx/${u.txid}/hex: txid mismatch`);
      }
      out.set(u.txid, bytes);
    }),
  );
  return out;
};

/** The account-relative full path `purpose'/coin'/group'/change/index` for a PSBT entry. */
export const accountPath = (accountPath: string): ReadonlyArray<number> =>
  accountPath
    .replace(/^m\//, "")
    .split("/")
    .map((p) => {
      const hardened = p.endsWith("'");
      const n = Number(hardened ? p.slice(0, -1) : p);
      return hardened ? n + 0x80000000 : n;
    });

const nextReceiveAddress = async (
  ctx: RouteContext,
  walletId: string,
  groupIndex: number,
  network: string,
): Promise<{ address: string; confirmed: boolean }> => {
  const apis = ctx.options.chains;
  const account = await apis.account({ walletId, groupIndex, template: "btc.bip84", network });
  if (!("xpub" in account) || account.xpub === undefined) {
    throw new Error("bitcoin account carries no xpub");
  }
  const receive = await scanChain(
    ctx.options.networks.esplora(network),
    account.xpub,
    "btc.bip84",
    network,
    bitcoinNetwork(network).params,
    0,
    -1,
  );
  const next = new BitcoinScanStore().nextUnused(
    { addresses: receive, utxos: [], scannedAt: ctx.options.now() },
    0,
  );
  if (next === undefined) {
    throw new Error("no unused receive address");
  }
  return { address: next.address, confirmed: account.confirmed };
};

/**
 * The txids of the bitcoin transactions this wallet built and still tracks — the outputs of those
 * transactions are the only unconfirmed funds the balance and spend paths may treat as own change.
 */
export const ownBitcoinTxids = (
  txs: Readonly<Record<string, TrackedTransaction>>,
): ReadonlySet<string> =>
  new Set(
    Object.values(txs).flatMap((t) =>
      t.family === "bitcoin" &&
      t.btc !== undefined &&
      t.sparkExit === undefined &&
      t.hash !== undefined &&
      (t.state === "submitted" || t.state === "pending" || t.state === "confirmed")
        ? [t.hash]
        : [],
    ),
  );

/**
 * The account context every build shares: derivation data, both chains scanned, a fresh UTXO scan
 * filtered to spendable outpoints, and the change addresses. Called at send, replacement and CPFP
 * prepare alike, so a restart costs a rescan, never a capability.
 */
const accountContext = async (
  ctx: RouteContext,
  account: { walletId: string; groupIndex: number; template: BitcoinAccountTemplate },
  network: string,
  frozen: ReadonlySet<string>,
): Promise<SpendContext> => {
  const apis = ctx.options.chains;
  const es = ctx.options.networks.esplora(network);
  const net = bitcoinNetwork(network);
  const { template } = account;
  const btcAccount = await apis.account({
    walletId: account.walletId,
    groupIndex: account.groupIndex,
    template,
    network,
  });
  if (!("xpub" in btcAccount) || btcAccount.xpub === undefined) {
    throw new Error("bitcoin account carries no xpub");
  }
  const { xpub, fingerprint, path, changeMark, confirmed } = btcAccount as {
    xpub: string;
    fingerprint: string;
    path: string;
    changeMark: number;
    confirmed: boolean;
  };
  const fp = Number.parseInt(fingerprint, 16);
  const receive = await scanChain(es, xpub, template, network, net.params, 0, -1);
  const change = await scanChain(
    es,
    xpub,
    template,
    network,
    net.params,
    1,
    changeScanReach(changeMark),
  );
  const addresses: ScanAddress[] = [...receive, ...change];
  const scannedUtxos: ReadonlyArray<ScanUtxo> = await scanUtxos(es, addresses, net.params);
  // A height-0 output pays through an unconfirmed transaction its sender can still revoke or
  // replace — spendable only when this wallet built that transaction (own unconfirmed change).
  const ownTxids = ownBitcoinTxids(ctx.txs());
  const unspent: BtcUtxo[] = scannedUtxos.map((u) => ({
    txid: u.txid,
    vout: u.vout,
    value: u.value,
    address: u.address,
    status: u.height > 0 ? "confirmed" : "unconfirmed",
    height: u.height,
  }));
  const utxos = unspent.filter((u) => u.height > 0 || ownTxids.has(u.txid));
  const byAddr = new Map(addresses.map((a) => [a.address, a]));
  const base = accountPath(path);
  return {
    template,
    groupIndex: account.groupIndex,
    network,
    fp,
    mark: changeMark,
    confirmed,
    changeChain: change,
    unspent,
    candidates: utxos,
    spendable: selectableUtxos(utxos, net.params, frozen),
    pathOf: (u) => {
      const a = byAddr.get(u.address);
      return a === undefined ? [] : [...base, a.chain, a.index];
    },
    pubkeyOf: (u) => {
      const a = byAddr.get(u.address);
      if (a === undefined) {
        throw new Error(`utxo on an unknown address ${u.address}`);
      }
      return bitcoinPubkeyFromXpub(xpub, template, network, a.chain, a.index);
    },
    scriptOf: (u) => scriptPubKey(u.address, net.params),
  };
};

/**
 * The change address of a build: the first entry of the scanned change chain inside the window the
 * kernel's sealed mark opens — `mark < index <= changeScanReach(mark)` — whose address this wallet
 * has not already used for change (`taken`). The pick never reads the endpoint's "used" answers: a
 * lying endpoint can then move the sealed mark by at most one index per real signed send — every
 * step a user approved — and a burned index (signed, never confirmed) is never handed out again. An
 * exhausted window reuses the entry at the window's end: spending change there again only links
 * payments, while refusing to pick would lock the funds, and the address stays discoverable —
 * `isDiscoverableChange` accepts the window's end, so the kernel still classifies it as change.
 */
export const changeAddressOf = (
  changeChain: ReadonlyArray<ScanAddress>,
  mark: number,
  taken: ReadonlySet<string>,
): ScanAddress => {
  const reach = changeScanReach(mark);
  const found = changeChain.find(
    (a) => a.index > mark && a.index <= reach && !taken.has(a.address),
  );
  if (found !== undefined) {
    return found;
  }
  const last = changeChain.find((a) => a.index === reach);
  if (last === undefined) {
    // Unreachable: scanChainWithHistory always covers [0, reach].
    throw new Error("change chain does not reach the scan window");
  }
  return last;
};

/**
 * Bind the change output's derivation so the kernel verifies it as this account's and classifies it
 * by the same rule the index pick already satisfies — a no-op when the address does not resolve on
 * this account's chains.
 */
const bindChange = (psbt: Uint8Array, built: SpendContext, address: string): Uint8Array => {
  const path = built.pathOf({ address });
  if (path.length !== 5) {
    return psbt;
  }
  const tx = Transaction.fromPSBT(psbt);
  const script = hex.encode(built.scriptOf({ address }));
  const pub = built.pubkeyOf({ address });
  for (let i = 0; i < tx.outputsLength; i++) {
    const output = tx.getOutput(i);
    if (output.script === undefined || hex.encode(output.script) !== script) {
      continue;
    }
    tx.updateOutput(
      i,
      built.template === "btc.bip86"
        ? {
            tapBip32Derivation: [[pub, { hashes: [], der: { fingerprint: built.fp, path } }]],
          }
        : { bip32Derivation: [[pub, { fingerprint: built.fp, path }]] },
    );
  }
  return tx.toPSBT(0);
};

/** A confirmed transaction is final once this many blocks sit on top of its own. */
const BITCOIN_FINAL_CONFIRMATIONS = 6;

/**
 * Esplora `/tx/:txid` embedded status → the inclusion block, `undefined` when the status carries no
 * well-formed `block_hash`/`block_height` (unconfirmed or a degraded answer).
 */
const statusBlock = (status: unknown): TxBlock | undefined => {
  if (!isObject(status) || status["confirmed"] !== true) {
    return undefined;
  }
  const { block_hash: hash, block_height: height } = status;
  return typeof hash === "string" &&
    /^[0-9a-f]{64}$/i.test(hash) &&
    typeof height === "number" &&
    Number.isSafeInteger(height) &&
    height >= 0
    ? { hash, height }
    : undefined;
};

/** `/blocks/tip/height` → the chain tip; a malformed answer is a `TypeError`. */
const tipHeight = async (es: Esplora): Promise<number> => {
  const tip = await es.get("/blocks/tip/height");
  if (typeof tip !== "number" || !Number.isSafeInteger(tip) || tip < 0) {
    throw new TypeError("malformed tip height");
  }
  return tip;
};

/**
 * Confirmed at `height` is final once the tip leaves {@link BITCOIN_FINAL_CONFIRMATIONS} blocks on
 * top of it.
 */
const tipFinal = async (es: Esplora, height: number): Promise<boolean> =>
  (await tipHeight(es)) - height + 1 >= BITCOIN_FINAL_CONFIRMATIONS;

/**
 * The finality recheck for a transaction already in `tx.block`: a status still carrying a block
 * compares against the persisted one; a status without it (unconfirmed or 404) asks
 * `/block-height/:height` whether that height still holds our hash — a different answer is the
 * reorg, while an equal hash or a height past the endpoint's tip (non-transient error) proves
 * nothing. Transient errors propagate and the poll is retried.
 */
const recheck = async (
  tx: TrackedTransaction,
  hash: string,
  block: TxBlock,
  es: Esplora,
): Promise<TxPoll | undefined> => {
  let status: unknown;
  try {
    status = await esploraTransactionStatus(es, hash);
  } catch (error) {
    if (!(error instanceof EsploraError) || error.transient) {
      throw error;
    }
    status = undefined;
  }
  const found = statusBlock(status);
  if (found !== undefined) {
    return includedPoll(tx, "confirmed", found, await tipFinal(es, found.height));
  }
  let atHeight: unknown;
  try {
    atHeight = await es.get(`/block-height/${String(block.height)}`);
  } catch (error) {
    if (error instanceof EsploraError && !error.transient) {
      return undefined; // past the endpoint's tip — nothing proven
    }
    throw error;
  }
  return typeof atHeight === "string" &&
    block.hash !== undefined &&
    atHeight.toLowerCase() !== block.hash.toLowerCase()
    ? { kind: "reorged" }
    : undefined;
};

export type BitcoinFeeTier = "slow" | "normal" | "fast";

export type BitcoinFeeRate = {
  readonly tier: BitcoinFeeTier;
  readonly satPerVbyte: number;
};

type CrossCheckedRate = {
  readonly satPerVbyte: number;
  readonly independent: number | undefined;
  readonly checks: ReadonlyArray<RequestCheckCode | undefined>;
};

/**
 * The per-tier rates a send or replacement prepare builds at, cross-checked against the independent
 * endpoint exactly as the prepare does it: the primary quote missing or non-finite refuses with
 * `no-fee-quote`; an agreeing independent read merges into the lower rate, a disagreement is
 * `fee-mismatch`, an unreadable or incomplete one is `reads-unverified` and keeps the primary rate.
 * `independent` is the independent tier rate itself — what the `fee-above-network` cap compares
 * against.
 */
const crossCheckedTiers = async (
  es: Esplora,
  independent: Independent<Esplora>,
): Promise<Readonly<Record<BitcoinFeeTier, CrossCheckedRate>>> => {
  const quotes = await feeTiers(es);
  let others: Awaited<ReturnType<typeof feeTiers>> | undefined;
  if (independent.kind === "available") {
    try {
      others = await feeTiers(independent.client);
    } catch {
      others = undefined;
    }
  }
  const rateFor = (tier: BitcoinFeeTier): CrossCheckedRate => {
    const quote = quotes.find((q) => q.tier === tier);
    if (quote === undefined || !Number.isFinite(quote.satPerByte)) {
      throw new PrepareRefusedError("no-fee-quote", "no fee quote");
    }
    let rate = quote.satPerByte;
    let independentRate: number | undefined;
    const checks: Array<RequestCheckCode | undefined> = [];
    if (independent.kind === "available") {
      if (others === undefined) {
        checks.push("reads-unverified");
      } else {
        independentRate = others.find((q) => q.tier === tier)?.satPerByte;
        if (independentRate === undefined) {
          checks.push("reads-unverified");
        } else {
          const merged = mergeSatPerByte(rate, independentRate);
          ({ rate } = merged);
          checks.push(merged.mismatch ? "fee-mismatch" : undefined);
        }
      }
    }
    return { satPerVbyte: rate, independent: independentRate, checks };
  };
  return { slow: rateFor("slow"), normal: rateFor("normal"), fast: rateFor("fast") };
};

/**
 * What the built PSBT spends and returns: every input in PSBT order (the amount its witnessUtxo
 * carries, or the nonWitnessUtxo output it spends), the change outputs (the PSBT outputs paying an
 * own address of the build record) and the effective fee rate — the PSBT's input-minus-output total
 * over the record's estimated vsize.
 */
const buildSummary = (
  psbt: Uint8Array,
  record: NonNullable<TrackedTransaction["btc"]>,
  params: ReturnType<typeof bitcoinNetwork>["params"],
): BitcoinBuildSummary => {
  const tx = Transaction.fromPSBT(psbt);
  const ownKeys = new Set(record.inputs.map((i) => `${i.txid}:${String(i.vout)}`));
  const changeAddresses = new Set(record.outputs.filter((o) => o.own).map((o) => o.address));
  const inputs: Array<{
    readonly outpoint: string;
    readonly value: number;
    readonly own: boolean;
  }> = [];
  let inTotal = 0n;
  for (let i = 0; i < tx.inputsLength; i += 1) {
    const input = tx.getInput(i);
    if (input.txid === undefined || input.index === undefined) {
      throw new Error("psbt input carries no outpoint");
    }
    const prevOut =
      input.witnessUtxo === undefined
        ? input.nonWitnessUtxo?.outputs[input.index]
        : { amount: input.witnessUtxo.amount };
    if (prevOut === undefined) {
      throw new Error("psbt input carries no previous output");
    }
    inTotal += prevOut.amount;
    const outpoint = `${hex.encode(input.txid)}:${String(input.index)}`;
    inputs.push({ outpoint, value: Number(prevOut.amount), own: ownKeys.has(outpoint) });
  }
  let outTotal = 0n;
  const change: Array<{ readonly address: string; readonly value: number }> = [];
  for (let i = 0; i < tx.outputsLength; i += 1) {
    const output = tx.getOutput(i);
    outTotal += output.amount ?? 0n;
    const script =
      "script" in output && output.script instanceof Uint8Array ? output.script : undefined;
    if (script === undefined) {
      continue;
    }
    const address = Address(params).encode(OutScript.decode(script));
    if (changeAddresses.has(address)) {
      change.push({ address, value: Number(output.amount ?? 0n) });
    }
  }
  const fee = inTotal - outTotal;
  return {
    feeRate: Number(fee) / record.vsize,
    vsize: record.vsize,
    inputs,
    change,
  };
};

/** Per-controller route — the UTXO store is engine state. */
/**
 * The custom-rate references: `fee-below-network` against the higher economy estimate of the
 * endpoints, and the independent `fast` estimate (the primary's when none) for the cap above.
 */
const customRateReferences = async (
  independent: Independent<Esplora>,
  tiers: ReadonlyArray<{ readonly tier: string; readonly satPerByte: number }>,
  rate: number,
  flags: Array<RequestCheckCode | undefined>,
): Promise<number | undefined> => {
  let economy = tiers.find((q) => q.tier === "economy")?.satPerByte ?? 1;
  let independentFast: number | undefined;
  if (independent.kind === "available") {
    try {
      const others = await feeTiers(independent.client);
      const otherEconomy = others.find((q) => q.tier === "economy")?.satPerByte;
      if (otherEconomy === undefined) {
        flags.push("reads-unverified");
      } else {
        economy = Math.max(economy, otherEconomy);
      }
      independentFast = others.find((q) => q.tier === "fast")?.satPerByte;
      if (independentFast === undefined) {
        flags.push("reads-unverified");
      }
    } catch {
      flags.push("reads-unverified");
    }
  }
  if (rate < economy) {
    flags.push("fee-below-network");
  }
  return independentFast ?? tiers.find((q) => q.tier === "fast")?.satPerByte;
};

/**
 * The rate a build prices with. Without a custom fee the tier's cross-checked quote: the primary
 * quote missing or non-finite refuses with `no-fee-quote`, an agreeing independent read merges into
 * the lower rate, a disagreement is `fee-mismatch`, an unreadable or incomplete one is
 * `reads-unverified`. A custom rate is signed exactly as given: no merge, no fee-mismatch — the
 * references are the higher of the endpoints' economy estimates below and the independent `fast`
 * estimate (the primary's when none) above. `independentRate` is what the `fee-above-network` cap
 * compares against.
 */
const quotedRate = async (
  es: Esplora,
  independent: Independent<Esplora>,
  tier: BitcoinFeeTier,
  custom: { readonly satPerVbyte: number } | undefined,
  flags: Array<RequestCheckCode | undefined>,
): Promise<{ readonly rate: number; readonly independentRate: number | undefined }> => {
  if (custom === undefined) {
    const tiers = await crossCheckedTiers(es, independent);
    const picked = tiers[tier];
    flags.push(...picked.checks);
    return { rate: picked.satPerVbyte, independentRate: picked.independent };
  }
  const quotes = await feeTiers(es);
  return {
    rate: custom.satPerVbyte,
    independentRate: await customRateReferences(independent, quotes, custom.satPerVbyte, flags),
  };
};

export const createBitcoinRoute = (): BitcoinRoute => {
  const bitcoin = new BitcoinChainAdapter();
  const bitcoinUtxos = new BtcUtxoStore();
  const bitcoinFrozen = new BtcFrozenStore();
  /**
   * Outputs held by a request that has not been broadcast yet ("txid:vout" → request id). Memory
   * only: the request queue is not persisted, so a crash must not leave anything locked. The
   * persistent lock (keyed by tx id) is written only once a broadcast succeeds.
   */
  const reserved = new Map<string, string>();
  /**
   * Change addresses picked by a request that has not been broadcast yet (request id → address).
   * Same lifetime and memory-only rule as `reserved`: the pick is exclusive until the request
   * releases or its broadcast holds.
   */
  const reservedChange = new Map<string, string>();
  const isHeld = (key: string): boolean => {
    const [txid = "", vout = "0"] = key.split(":");
    return reserved.has(key) || bitcoinUtxos.isLocked({ txid, vout: Number(vout) });
  };
  /**
   * Named inputs are the exact coins a build spends — each must be among the candidates, unfrozen
   * and unheld. Naming an inscription-protected coin is the explicit opt-in that automatic
   * selection never grants.
   */
  const namedUtxos = <U extends { readonly txid: string; readonly vout: number }>(
    named: ReadonlyArray<string>,
    candidates: ReadonlyArray<U>,
    frozen: ReadonlySet<string>,
    unknown: string,
  ): U[] =>
    named.map((outpoint) => {
      const utxo = candidates.find((u) => `${u.txid}:${String(u.vout)}` === outpoint);
      if (utxo === undefined) {
        throw new PrepareRefusedError("input-unknown", `${outpoint} is not ${unknown}`);
      }
      if (frozen.has(outpoint)) {
        throw new PrepareRefusedError("input-frozen", `${outpoint} is frozen`);
      }
      if (isHeld(outpoint)) {
        throw new PrepareRefusedError("input-held", `${outpoint} is held by another transaction`);
      }
      return utxo;
    });
  const releaseReservation = (requestId: string): void => {
    reservedChange.delete(requestId);
    for (const [key, holder] of reserved) {
      if (holder === requestId) {
        reserved.delete(key);
      }
    }
  };
  /**
   * The change addresses this wallet itself already used — every in-flight pick plus every output
   * address a tracked transaction carries whose bytes exist (a payee on one of the wallet's own
   * change addresses was paid on chain all the same, so counting it is strictly more conservative):
   * a `signed` row signed, everything past it broadcast, and `failed`/`dropped`/`replaced` may
   * still surface. A `draft`/`rejected` row's sign call failed either before the factor verified —
   * no signature exists, so its address may be handed out again — or after it, when the kernel had
   * already sealed the mark past that index, so the window no longer contains it. The endpoint's
   * "used" answers never feed this set.
   */
  const changeTaken = (ctx: RouteContext): Set<string> => {
    const taken = new Set<string>(reservedChange.values());
    for (const tx of Object.values(ctx.txs())) {
      if (!SIGNED_STATES.has(tx.state)) {
        continue;
      }
      for (const output of tx.btc?.outputs ?? []) {
        taken.add(output.address);
      }
    }
    return taken;
  };
  /** Transactions the primary endpoint does not know: since when, and the next rebroadcast. */
  const unseen = new Map<string, { since: number; attempt: number; next: number }>();

  /**
   * Esplora `/tx/:txid` embedded status → `included` on a confirmed status (final once six blocks
   * sit on top), `waiting` while a note changes — `stuck` once neither endpoint has known it for
   * {@link STUCK_AFTER_MS}, never terminal — or `undefined` to keep polling. While the endpoint
   * does not know the transaction (and no live replacement explains why) its persisted bytes are
   * rebroadcast with backoff. A confirmed transaction whose block left the chain answers
   * `reorged`.
   */
  const poll = async (ctx: RouteContext, tx: TrackedTransaction): Promise<TxPoll | undefined> => {
    if (tx.hash === undefined) {
      return { kind: "ended", state: "failed" };
    }
    const { networks } = ctx.options;
    const es = networks.esplora(tx.network);
    if (tx.block !== undefined) {
      return recheck(tx, tx.hash, tx.block, es);
    }
    const status = await esploraTransactionStatus(es, tx.hash);
    if (status === undefined) {
      return pollUnseen(ctx, tx, tx.hash, es);
    }
    unseen.delete(tx.id);
    const block = statusBlock(status);
    if (block === undefined) {
      // Known again: a stuck mark or note from an unseen spell clears.
      return tx.stuck === true || tx.error !== undefined
        ? { kind: "waiting", error: undefined }
        : undefined;
    }
    return {
      kind: "included",
      state: "confirmed",
      block,
      // The status settles inclusion; a failing tip read is rechecked at the next poll.
      final: await tipFinal(es, block.height).catch(() => false),
    };
  };

  const pollUnseen = async (
    ctx: RouteContext,
    tx: TrackedTransaction,
    txid: string,
    es: Esplora,
  ): Promise<TxPoll | undefined> => {
    // A live replacement evicts the original from the pool: it is expected to be unknown then —
    // and a stuck mark from an earlier unseen spell clears.
    const replaced = Object.values(ctx.txs()).some(
      (t) => t.replaces === tx.id && (t.state === "submitted" || t.state === "pending"),
    );
    if (replaced) {
      unseen.delete(tx.id);
      return tx.stuck === true || tx.error !== undefined
        ? { kind: "waiting", error: undefined }
        : undefined;
    }
    // A foreign spend of any input explains the disappearance better than eviction does: mined
    // it settles the tracker; unconfirmed it only proves the bytes can never land.
    const conflict = await foreignSpend(es, tx);
    if (conflict === "confirmed") {
      unseen.delete(tx.id);
      return { kind: "ended", state: "replaced" };
    }
    const now = ctx.options.now();
    // A row persisted stuck resumes already inside the window — restarting never un-marks it.
    const watch = unseen.get(tx.id) ?? {
      since: tx.stuck === true ? now - STUCK_AFTER_MS : now,
      attempt: 0,
      next: now,
    };
    unseen.set(tx.id, watch);
    let stuck = false;
    if (now - watch.since >= STUCK_AFTER_MS) {
      /* `stuck` needs every endpoint that can answer to not know the transaction: a copy on the
         independent endpoint — or its read failing — is not "the network never saw it". */
      const independent = ctx.options.networks.independentEsplora(tx.network);
      const elsewhere =
        independent.kind === "available" &&
        (await esploraKnows(independent.client, txid).catch(() => true));
      stuck = !elsewhere;
    }
    if (
      tx.raw !== undefined &&
      tx.rebroadcast !== false &&
      now >= watch.next &&
      conflict !== "unconfirmed"
    ) {
      const [path, body] =
        tx.sparkExit === undefined
          ? ["/tx", tx.raw]
          : ["/txs/package", JSON.stringify([tx.sparkExit.parent, tx.raw])];
      await es.post(path, body).catch(() => undefined);
      watch.next = now + Math.min(RESUBMIT_BASE_MS * 2 ** watch.attempt, RESUBMIT_MAX_MS);
      watch.attempt += 1;
    }
    const error = stuck ? STUCK_NOTE : undefined;
    return tx.error === error && (tx.stuck === true) === stuck
      ? undefined
      : { kind: "waiting", error, ...(stuck ? { stuck } : {}) };
  };

  const build = async (
    ctx: RouteContext,
    params: PrepareParams,
    requestId: string | undefined,
    sparkDeposit?: SparkDepositTag,
  ): Promise<PreparedRequest> => {
    /* `undefined` is a quote: nothing is reserved, so nothing is released. */
    const hold = (key: string): void => {
      if (requestId !== undefined) {
        reserved.set(key, requestId);
      }
    };
    const unhold = (): void => {
      if (requestId !== undefined) {
        releaseReservation(requestId);
      }
    };
    const { account, network, to, amount, fee, inputs: named } = params;
    if (account.kind !== "hd") {
      throw new ChainError("unsupported", "imported keys cannot sign bitcoin transactions");
    }
    /* A custom fee rate is validated before any network read. */
    const custom = isCustomFeeInput(fee) ? validateBitcoinCustomFee(fee) : undefined;
    const es = ctx.options.networks.esplora(network);
    const independent = ctx.options.networks.independentEsplora(network);
    const apis = ctx.options.chains;
    const template =
      (["btc.bip44", "btc.bip49", "btc.bip84", "btc.bip86"] as const).find(
        (x) => x === account.template,
      ) ?? "btc.bip84";
    const accountKey = `${account.walletId}:${String(account.groupIndex)}:${network}`;
    const frozen = new Set(bitcoinFrozen.frozenOf(accountKey));
    const built = await accountContext(
      ctx,
      { walletId: account.walletId, groupIndex: account.groupIndex, template },
      network,
      frozen,
    );
    const source =
      named === undefined
        ? built.spendable
        : namedUtxos(
            [...new Set(named)],
            built.candidates,
            frozen,
            "a spendable output of this account",
          );
    const net = bitcoinNetwork(network);
    const rawTxes =
      template === "btc.bip44" ? await fetchRawTxes(es, source) : new Map<string, Uint8Array>();
    const rawTxOf = (u: { readonly txid: string }): Uint8Array | undefined => rawTxes.get(u.txid);
    const inputs = bitcoin.toInputs(
      source,
      built.fp,
      built.pathOf,
      built.pubkeyOf,
      built.scriptOf,
      template,
      template === "btc.bip44" ? rawTxOf : undefined,
    );
    const flags: Array<RequestCheckCode | undefined> = [
      independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ];
    const tierName = fee === "fast" ? "fast" : fee === "slow" ? "slow" : "normal";
    const { rate, independentRate } = await quotedRate(es, independent, tierName, custom, flags);
    // The change pick, the selection and both reservations run with no await between them, so
    // concurrent prepares can take neither the same output nor the same change index. The change
    // index does not depend on the selected inputs, so the psbt builds once with it. A failure
    // anywhere below hands the reservations back before the error propagates.
    const free = inputs.filter((i) => !isHeld(`${String(i.txid ?? "")}:${String(i.index ?? 0)}`));
    const utxoPolicy = named === undefined ? "default" : "all";
    const chosen = changeAddressOf(built.changeChain, built.mark, changeTaken(ctx));
    const sweep = amount === "max";
    /* A sweep takes no change pick: nothing comes back. */
    if (!sweep && requestId !== undefined) {
      reservedChange.set(requestId, chosen.address);
    }
    try {
      let unsigned: Uint8Array;
      let selectedUtxos: BtcUtxo[];
      let spentInputs: Array<{ nonWitnessUtxo?: unknown }> = [];
      let sweepAmount = 0;
      if (sweep) {
        /* Every free spendable output (or the named coins) in, nothing back: the amount is what
           the fixed fee leaves. Held outputs stay out — an in-flight spend already owns them. */
        const swept = source.filter((u) => !isHeld(`${u.txid}:${u.vout}`));
        if (swept.length === 0) {
          throw new PrepareRefusedError("insufficient-funds", "no spendable output can be swept");
        }
        const sweepInputs = bitcoin.toInputs(
          swept,
          built.fp,
          built.pathOf,
          built.pubkeyOf,
          built.scriptOf,
          template,
          template === "btc.bip44" ? rawTxOf : undefined,
        );
        const sweepVsize = estimateVsize(
          swept.map(() => template),
          [to],
          net.params,
        );
        const inTotal0 = swept.reduce((a, u) => a + u.value, 0);
        const sweepFee = Math.ceil(rate * sweepVsize);
        sweepAmount = inTotal0 - sweepFee;
        if (sweepAmount < dustLimit(scriptPubKey(to, net.params))) {
          throw new PrepareRefusedError(
            "insufficient-funds",
            "the inputs do not cover the fee and the recipient dust limit",
          );
        }
        ({ psbt: unsigned } = bitcoin.buildExactPsbt(
          sweepInputs,
          [{ address: to, amount: BigInt(sweepAmount) }],
          net.params,
          template,
        ));
        spentInputs = [...sweepInputs];
        selectedUtxos = swept;
        for (const u of swept) {
          hold(`${u.txid}:${u.vout}`);
        }
      } else {
        const built0 = bitcoin.buildPsbt(
          free,
          to,
          amount,
          BigInt(rate),
          chosen.address,
          net.params,
          utxoPolicy,
        );
        unsigned = built0.psbt;
        spentInputs = [...built0.inputs];
        const selectedKeys = new Set(
          built0.inputs.map((i) => `${String(i.txid ?? "")}:${String(i.index ?? 0)}`),
        );
        selectedUtxos = source.filter((u) => selectedKeys.has(`${u.txid}:${u.vout}`));
        for (const key of selectedKeys) {
          hold(key);
        }
      }
      // Segwit v0 inputs prove their amounts through the full previous transaction (bip44 carried
      // it already for selection). Fetch it only for the inputs actually spent and attach it.
      let psbt = unsigned;
      if (template === "btc.bip49" || template === "btc.bip84") {
        const prevTxs = await fetchRawTxes(es, selectedUtxos);
        const parsed = Transaction.fromPSBT(unsigned);
        for (let i = 0; i < parsed.inputsLength; i++) {
          const { txid } = parsed.getInput(i);
          const raw = txid === undefined ? undefined : prevTxs.get(hex.encode(txid));
          if (raw === undefined) {
            throw new Error(`no raw transaction for input ${String(i)}`);
          }
          parsed.updateInput(i, { nonWitnessUtxo: raw });
          const spent = spentInputs[i];
          if (spent !== undefined) {
            spent.nonWitnessUtxo = raw;
          }
        }
        psbt = parsed.toPSBT(0);
      }
      if (!sweep) {
        psbt = bindChange(psbt, built, chosen.address);
      }
      const txP = Transaction.fromPSBT(psbt);
      /* A change address a never-confirmed entry serves is not own: it decodes as a plain send
         with the danger warning instead of hiding, and signing demands the acknowledgement. A
         sweep has no change output at all. */
      const changeScript = hex.encode(scriptPubKey(chosen.address, net.params));
      const own: BitcoinOwn = sweep
        ? {
            change: new Set<string>(),
            unusual: new Map<string, string>(),
            unconfirmed: new Set<string>(),
          }
        : {
            change: new Set(built.confirmed ? [changeScript] : []),
            unusual: new Map<string, string>(),
            unconfirmed: new Set(built.confirmed ? [] : [changeScript]),
          };
      const request = {
        kind: "bitcoin.psbt" as const,
        network,
        account: {
          kind: "hd" as const,
          walletId: account.walletId,
          groupIndex: account.groupIndex,
        },
        origin: "internal" as const,
        psbt,
        sign: Array.from({ length: txP.inputsLength }, (_, i) => ({ index: i, template })),
      };
      const intent = decodeBitcoinPsbt(request, own);
      const outValues = Array.from({ length: txP.outputsLength }, (_, i) => {
        const o = txP.getOutput(i);
        const scriptHex =
          "script" in o && o.script instanceof Uint8Array ? o.script : new Uint8Array();
        const address =
          scriptHex.length > 0 ? Address(net.params).encode(OutScript.decode(scriptHex)) : "";
        return { address, value: Number(o.amount ?? 0n), own: false };
      });
      for (const o of outValues) {
        if (o.address === chosen.address) {
          (o as { own: boolean }).own = true;
        }
      }
      const vsize = estimateVsize(
        Array.from({ length: txP.inputsLength }, () => template),
        outValues.map((o) => o.address),
        net.params,
      );
      const inTotal = selectedUtxos.reduce((a, u) => a + u.value, 0);
      const outTotal = outValues.reduce((a, o) => a + o.value, 0);
      const id0 = newId(ctx.options.random);
      const tier: "fast" | "normal" | "slow" | "custom" =
        custom === undefined
          ? fee === "fast"
            ? "fast"
            : fee === "slow"
              ? "slow"
              : "normal"
          : "custom";
      const record = {
        inputs: selectedUtxos.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          value: u.value,
          address: u.address,
        })),
        outputs: outValues,
        vsize,
        fee: inTotal - outTotal,
        feeRate: Math.ceil((inTotal - outTotal) / vsize),
        template,
        groupIndex: account.groupIndex,
        tier,
        ...(sweep ? { sweep: true as const } : {}),
      };
      if (independentRate !== undefined) {
        flags.push(
          exceedsNetworkCap(BigInt(record.feeRate), BigInt(Math.ceil(independentRate)))
            ? "fee-above-network"
            : undefined,
        );
      }
      flags.push(
        feeReachesAmount(BigInt(record.fee), sweep ? BigInt(sweepAmount) : amount)
          ? "fee-exceeds-amount"
          : undefined,
      );

      const submit = async (
        verify: SendParams["verify"],
        commit: () => void,
      ): Promise<TrackedTransaction> => {
        let tx: TrackedTransaction = {
          id: id0,
          family: "bitcoin",
          network,
          account: account.walletId,
          hash: undefined,
          state: "draft",
          intent,
          nonce: 0,
          btc: record,
          ...(sparkDeposit === undefined ? {} : { sparkDeposit }),
          submittedAt: ctx.options.now(),
          error: undefined,
        };
        tx = await ctx.transition(tx, {});
        let signed: ReturnType<typeof extractSigned>;
        try {
          const result = await apis.sign({
            request,
            verify,
            ...(own.unconfirmed.size > 0 ? { acknowledgeUnconfirmed: true } : {}),
          });
          tx = await ctx.transition(tx, { state: "signed" });
          signed = extractSigned(result);
          commit();
        } catch (error) {
          await failTx(ctx, tx, error);
          throw error;
        }
        return submitSigned(
          ctx,
          tx,
          esploraBroadcast(es, signed, {
            hold: () => {
              bitcoinUtxos.lock(selectedUtxos, id0);
              unhold();
            },
            release: () => {
              bitcoinUtxos.endTx(id0, "failed");
            },
          }),
        );
      };

      return {
        txId: id0,
        account,
        network,
        intent,
        checks: collectChecks(flags),
        bitcoin: buildSummary(psbt, record, net.params),
        staleReason: () => undefined,
        ...(sweep
          ? {
              maxAmount: BigInt(sweepAmount),
              maxChanged: async (): Promise<boolean> => {
                /* The sweep's amount is fixed by its input set and the fixed rate — what can move
                   is the set itself: a new output reaching the account, one spent or frozen since,
                   or a named input no longer available. Outputs this request itself holds count
                   as free — they are the swept ones. */
                const fresh = await accountContext(
                  ctx,
                  { walletId: account.walletId, groupIndex: account.groupIndex, template },
                  network,
                  new Set(bitcoinFrozen.frozenOf(accountKey)),
                );
                // oxlint-disable-next-line unicorn/consistent-function-scoping -- it closes over the build's reservations and request id
                const freeNow = (u: { readonly txid: string; readonly vout: number }): boolean => {
                  const key = `${u.txid}:${u.vout}`;
                  const holder = reserved.get(key);
                  if (holder === requestId) {
                    return true;
                  }
                  return !isHeld(key);
                };
                if (named !== undefined) {
                  return source.some(
                    (u) =>
                      !fresh.candidates.some((c) => c.txid === u.txid && c.vout === u.vout) ||
                      !freeNow(u),
                  );
                }
                const now = fresh.spendable
                  .filter(freeNow)
                  .map((u) => `${u.txid}:${u.vout}`)
                  .sort();
                const then = selectedUtxos.map((u) => `${u.txid}:${u.vout}`).sort();
                return now.length !== then.length || now.some((key, i) => key !== then[i]);
              },
            }
          : {}),
        submit,
        release: unhold,
      };
    } catch (error) {
      unhold();
      throw error;
    }
  };

  /**
   * The same build `prepare` runs, reserving nothing: no output and no change address is held. The
   * closures it returns are never signed or released — callers keep only the read fields.
   */
  const quote = async (ctx: RouteContext, params: PrepareParams): Promise<PreparedRequest> =>
    build(ctx, params, undefined);

  /** Esplora `/tx/:txid` embedded status → terminal state or `undefined` to keep polling. */

  /**
   * Builds the approval-ready request for a replacement or CPFP child. `held` are the extra outputs
   * it spends beyond the original's own inputs; they are reserved in memory here and only locked
   * persistently, under the new transaction id, once the broadcast succeeds.
   */
  const prepareFinish = (
    ctx: RouteContext,
    built: SpendContext,
    es: ReturnType<NetworkController["esplora"]>,
    account: AccountRef,
    psbt: Uint8Array,
    record: NonNullable<TrackedTransaction["btc"]>,
    link: { readonly replaces?: TrackedTransaction; readonly parentId?: string },
    requestId: string,
    held: ReadonlyArray<string>,
    flags: ReadonlyArray<RequestCheckCode | undefined>,
  ): PreparedRequest => {
    const apis = ctx.options.chains;
    const txP = Transaction.fromPSBT(psbt);
    if (account.kind !== "hd") {
      throw new ChainError("unsupported", "imported keys cannot sign bitcoin transactions");
    }
    const request = {
      kind: "bitcoin.psbt" as const,
      network: built.network,
      account: { kind: "hd" as const, walletId: account.walletId, groupIndex: account.groupIndex },
      origin: "internal" as const,
      psbt,
      sign: Array.from({ length: txP.inputsLength }, (_, i) => ({
        index: i,
        template: built.template,
      })),
    };
    const net = bitcoinNetwork(built.network);
    /* A change address a never-confirmed entry serves is not own: it decodes as a plain send
       with the danger warning instead of hiding, and signing demands the acknowledgement. */
    const ownScripts = new Set(
      record.outputs
        .filter((o) => o.own)
        .map((o) => hex.encode(scriptPubKey(o.address, net.params))),
    );
    const own: BitcoinOwn = built.confirmed
      ? { change: ownScripts, unusual: new Map<string, string>(), unconfirmed: new Set() }
      : { change: new Set(), unusual: new Map<string, string>(), unconfirmed: ownScripts };
    const intent = decodeBitcoinPsbt(request, own);
    const txId = newId(ctx.options.random);
    for (const key of held) {
      reserved.set(key, requestId);
    }

    const submit = async (
      verify: SendParams["verify"],
      commit: () => void,
    ): Promise<TrackedTransaction> => {
      let tx: TrackedTransaction = {
        id: txId,
        family: "bitcoin",
        network: built.network,
        account: account.walletId,
        hash: undefined,
        state: "draft",
        intent,
        nonce: 0,
        btc: record,
        submittedAt: ctx.options.now(),
        error: undefined,
        ...(link.replaces === undefined ? {} : { replaces: link.replaces.id }),
        ...(link.parentId === undefined ? {} : { parentId: link.parentId }),
      };
      tx = await ctx.transition(tx, {});
      let signed: ReturnType<typeof extractSigned>;
      try {
        const result = await apis.sign({
          request,
          verify,
          ...(own.unconfirmed.size > 0 ? { acknowledgeUnconfirmed: true } : {}),
        });
        tx = await ctx.transition(tx, { state: "signed" });
        signed = extractSigned(result);
        commit();
      } catch (error) {
        await failTx(ctx, tx, error);
        throw error;
      }
      const asLocked = (inputs: ReadonlyArray<(typeof record.inputs)[number]>) =>
        inputs.map((i) => ({ ...i, status: "confirmed" as const, height: 0 }));
      return submitSigned(
        ctx,
        tx,
        esploraBroadcast(es, signed, {
          // A replacement spends every input of the original, so its lock moves them all over.
          hold: () => {
            bitcoinUtxos.lock(asLocked(record.inputs), txId);
            releaseReservation(requestId);
          },
          // Refused: the original still spends its inputs and keeps them.
          release: () => {
            bitcoinUtxos.endTx(txId, "failed");
            if (link.replaces?.btc !== undefined) {
              bitcoinUtxos.lock(asLocked(link.replaces.btc.inputs), link.replaces.id);
            }
          },
        }),
      );
    };

    const target = link.replaces?.id ?? link.parentId;
    return {
      txId,
      account,
      network: built.network,
      ...(target === undefined ? {} : { target }),
      intent,
      checks: collectChecks(flags),
      bitcoin: buildSummary(psbt, record, net.params),
      staleReason: () =>
        link.replaces === undefined ? undefined : replacementStaleReason(ctx, link.replaces.id),
      submit,
      release: () => {
        releaseReservation(requestId);
      },
    };
  };

  const prepareReplace = async (
    ctx: RouteContext,
    old: TrackedTransaction,
    mode: "speed-up" | "cancel",
    requestId: string,
    fee?: BitcoinCustomFee | EvmCustomFee,
  ): Promise<PreparedRequest> => {
    const { btc } = old;
    if (btc === undefined) {
      throw new Error("this transaction carries no build record");
    }
    /* A custom replacement rate is validated before any network read. */
    const custom = isCustomFeeInput(fee) ? validateBitcoinCustomFee(fee) : undefined;
    const es = ctx.options.networks.esplora(old.network);
    const independent = ctx.options.networks.independentEsplora(old.network);
    const account = {
      kind: "hd" as const,
      walletId: old.account,
      groupIndex: btc.groupIndex,
      template: btc.template,
    };
    const frozen = new Set(
      bitcoinFrozen.frozenOf(`${old.account}:${String(btc.groupIndex)}:${old.network}`),
    );
    const built = await accountContext(ctx, account, old.network, frozen);
    const flags: Array<RequestCheckCode | undefined> = [
      independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ];
    // A custom-fee original carries no tier: its replacement without a fee quotes `fast`.
    const tierName = btc.tier === "custom" ? "fast" : btc.tier;
    const { rate, independentRate } = await quotedRate(es, independent, tierName, custom, flags);
    const net = bitcoinNetwork(old.network);
    // BIP-125 rule 4 prices the replacement's own estimated size — every extra input raises the
    // floor — applied after the quote merge so a low quote cannot push the replacement under it.
    // A custom rate under the floor is refused instead of silently raised.
    const feeFor = (
      numInputs: number,
      outs: ReadonlyArray<{ readonly address: string }>,
    ): number => {
      const vsize = estimateVsize(
        Array.from({ length: numInputs }, () => btc.template),
        outs.map((o) => o.address),
        net.params,
      );
      const floor = btc.fee + vsize;
      const priced = Math.ceil(vsize * rate);
      if (custom !== undefined && floor > priced) {
        throw new ChainError(
          "invalid-request",
          `the custom rate is below the replacement floor of ${String(Math.ceil(floor / vsize))} sat/vB`,
        );
      }
      return Math.max(floor, priced);
    };
    // The replacement pays its change back to the parent's own output, or — a parent with none —
    // to a fresh pick under the change rule, held for the request's life like the extra inputs it
    // may join; the parent's own address needs no reservation — reusing it is the point.
    const parentChange = btc.outputs.find((o) => o.own)?.address;
    const changeAddr =
      parentChange ?? changeAddressOf(built.changeChain, built.mark, changeTaken(ctx)).address;
    if (parentChange === undefined) {
      reservedChange.set(requestId, changeAddr);
    }
    const inTotal = btc.inputs.reduce((a, i) => a + i.value, 0);
    const dust = 546;
    const payee = btc.outputs
      .filter((o) => !o.own)
      .map((o) => ({ address: o.address, amount: BigInt(o.value) }));
    const payeeSum = payee.reduce((a, o) => a + Number(o.amount), 0);
    const usedKeys = new Set(btc.inputs.map((i) => `${i.txid}:${i.vout}`));
    // Confirmed extras only: BIP-125 rule 2 forbids a replacement adding new unconfirmed inputs.
    // Freezes on the original's own inputs are ignored — they are already spent by it — and
    // `spendable` already excludes the account's frozen outpoints.
    const spare = built.spendable.filter(
      (u) => u.height > 0 && !usedKeys.has(`${u.txid}:${u.vout}`) && !isHeld(`${u.txid}:${u.vout}`),
    );
    const extraInputs: ReturnType<typeof bitcoin.toInputs> = [];
    const extraUtxos: typeof spare = [];
    try {
      let outputs: ReadonlyArray<{ readonly address: string; readonly amount: bigint }>;
      let newFee: number;
      if (mode === "cancel") {
        newFee = feeFor(btc.inputs.length, [{ address: changeAddr }]);
        // A cancel sweeps the inputs back to us; refuse rather than emit a negative or
        // sub-dust change output.
        if (inTotal - newFee < dust) {
          throw new PrepareRefusedError(
            "replacement-unfundable",
            "the inputs cannot pay the cancel fee",
          );
        }
        outputs = [{ address: changeAddr, amount: BigInt(inTotal - newFee) }];
      } else if (btc.sweep === true) {
        /* A sweep speed-up cannot add inputs or a change output — it has neither — so the single
           payee output absorbs the fee rise: what the inputs leave after the new fee, refused
           when that drops below dust. */
        const [target] = payee;
        if (target === undefined) {
          throw new Error("a sweep carries exactly one payee output");
        }
        newFee = feeFor(btc.inputs.length, [target]);
        const payeeValue = inTotal - newFee;
        if (payeeValue < dust) {
          throw new PrepareRefusedError(
            "replacement-unfundable",
            "the speed-up fee leaves the payee output below dust",
          );
        }
        outputs = [{ address: target.address, amount: BigInt(payeeValue) }];
      } else {
        for (;;) {
          const numInputs = btc.inputs.length + extraUtxos.length;
          const inSum = inTotal + extraUtxos.reduce((a, u) => a + u.value, 0);
          // Prefer the shape with a change output; a sub-dust remainder folds into the fee.
          const leftover =
            inSum - payeeSum - feeFor(numInputs, [...payee, { address: changeAddr }]);
          if (leftover >= dust) {
            outputs = [...payee, { address: changeAddr, amount: BigInt(leftover) }];
            newFee = inSum - payeeSum - leftover;
            break;
          }
          const noChangeFee = feeFor(numInputs, payee);
          if (inSum - payeeSum - noChangeFee >= 0) {
            outputs = payee;
            newFee = inSum - payeeSum;
            break;
          }
          const next = spare[extraUtxos.length];
          if (next === undefined) {
            throw new PrepareRefusedError(
              "replacement-unfundable",
              "insufficient confirmed utxo to fund the replacement fee",
            );
          }
          const key = `${next.txid}:${next.vout}`;
          extraUtxos.push(next);
          reserved.set(key, requestId);
          try {
            const raws =
              btc.template === "btc.bip86"
                ? new Map<string, Uint8Array>()
                : // oxlint-disable-next-line eslint/no-await-in-loop -- extras join one at a time.
                  await fetchRawTxes(es, [next]);
            extraInputs.push(
              ...bitcoin.toInputs(
                [{ ...next, status: "confirmed" as const }],
                built.fp,
                built.pathOf,
                built.pubkeyOf,
                built.scriptOf,
                btc.template,
                (u) => raws.get(u.txid),
              ),
            );
          } catch (error) {
            extraUtxos.pop();
            throw error;
          }
        }
      }
      // The replacement spends exactly the original's inputs plus any extras. The scan does not
      // list them — the unconfirmed original spends them already — so they are rebuilt from the
      // record, with their previous transactions attached for segwit v0.
      const prevRaws =
        btc.template === "btc.bip86"
          ? new Map<string, Uint8Array>()
          : await fetchRawTxes(es, btc.inputs);
      const oldInputs = bitcoin.toInputs(
        btc.inputs.map((i) => ({ ...i, status: "confirmed" as const, height: 1 })),
        built.fp,
        built.pathOf,
        built.pubkeyOf,
        built.scriptOf,
        btc.template,
        (u) => prevRaws.get(u.txid),
      );
      const allInputs = [...oldInputs, ...extraInputs];
      const { psbt: exact, vsize } = bitcoin.buildExactPsbt(
        allInputs,
        outputs,
        net.params,
        btc.template,
      );
      const psbt = bindChange(exact, built, changeAddr);
      const recordTier: NonNullable<TrackedTransaction["btc"]>["tier"] =
        custom === undefined ? (btc.tier === "custom" ? "fast" : btc.tier) : "custom";
      const record = {
        inputs: [
          ...btc.inputs,
          ...extraUtxos.map((u) => ({
            txid: u.txid,
            vout: u.vout,
            value: u.value,
            address: u.address,
          })),
        ],
        outputs: outputs.map((o) => ({
          address: o.address,
          value: Number(o.amount),
          own: o.address === changeAddr,
        })),
        vsize,
        fee: newFee,
        feeRate: Math.ceil(newFee / vsize),
        template: btc.template,
        groupIndex: btc.groupIndex,
        tier: recordTier,
      };
      if (independentRate !== undefined) {
        flags.push(
          exceedsNetworkCap(BigInt(record.feeRate), BigInt(Math.ceil(independentRate)))
            ? "fee-above-network"
            : undefined,
        );
      }
      return prepareFinish(
        ctx,
        built,
        es,
        account,
        psbt,
        record,
        { replaces: old },
        requestId,
        extraUtxos.map((u) => `${u.txid}:${u.vout}`),
        flags,
      );
    } catch (error) {
      releaseReservation(requestId);
      throw error;
    }
  };

  const prepareCpfp = async (
    ctx: RouteContext,
    input: Extract<ChainRequestInput, { method: "cpfp" }>,
    parent: TrackedTransaction | undefined,
    requestId: string,
  ): Promise<PreparedRequest> => {
    const { account, network, txid, fee, inputs: named } = input;
    if (account.kind !== "hd") {
      throw new ChainError("unsupported", "imported keys cannot sign bitcoin transactions");
    }
    /* A custom fee rate is validated before any network read. */
    const custom = isCustomFeeInput(fee) ? validateBitcoinCustomFee(fee) : undefined;
    if (!/^[0-9a-f]{64}$/.test(txid)) {
      throw new ChainError("invalid-request", "the parent txid is not a lowercase transaction id");
    }
    if (named !== undefined && (named.length === 0 || new Set(named).size !== named.length)) {
      throw new ChainError(
        "invalid-request",
        "the cpfp inputs must be a non-empty list of distinct outpoints",
      );
    }
    const net = bitcoinNetwork(network);
    const template =
      (["btc.bip44", "btc.bip49", "btc.bip84", "btc.bip86"] as const).find(
        (x) => x === account.template,
      ) ?? "btc.bip84";
    const es = ctx.options.networks.esplora(network);
    const independent = ctx.options.networks.independentEsplora(network);
    const frozen = new Set(
      bitcoinFrozen.frozenOf(`${account.walletId}:${String(account.groupIndex)}:${network}`),
    );
    const built = await accountContext(
      ctx,
      { walletId: account.walletId, groupIndex: account.groupIndex, template },
      network,
      frozen,
    );
    const flags: Array<RequestCheckCode | undefined> = [
      independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ];
    // The child spends the parent's unconfirmed outputs the account owns — that is what CPFP is
    // for; a confirmed parent needs no push and an output the scan never saw is not ours.
    const ofParent = built.unspent.filter((u) => u.txid === txid);
    if (ofParent.some((u) => u.height > 0)) {
      throw new ChainError("invalid-request", "the parent transaction is confirmed");
    }
    if (ofParent.length === 0) {
      throw new PrepareRefusedError("input-unknown", `the account owns no output of ${txid}`);
    }
    let spendable: ReadonlyArray<BtcUtxo>;
    if (named === undefined) {
      const unfrozen = ofParent.filter((u) => !frozen.has(`${u.txid}:${u.vout}`));
      if (unfrozen.length === 0) {
        throw new PrepareRefusedError("input-frozen", "the parent's own outputs are frozen");
      }
      const eligible =
        parent?.btc === undefined ? selectableUtxos(unfrozen, net.params, frozen) : unfrozen;
      if (eligible.length === 0) {
        throw new PrepareRefusedError(
          "input-frozen",
          "the parent's own outputs may carry an inscription; name them in inputs to spend them",
        );
      }
      spendable = eligible.filter((u) => !isHeld(`${u.txid}:${u.vout}`));
      if (spendable.length === 0) {
        throw new PrepareRefusedError(
          "input-held",
          "the parent's outputs are already reserved by another request",
        );
      }
    } else {
      spendable = namedUtxos(named, ofParent, frozen, `an output of ${txid} this account owns`);
    }
    /* The spent keys and the change pick are reserved with no await between the checks above and
       the reservations, so two concurrent children of one parent cannot both pass; a failure
       anywhere below hands the reservations back before the error propagates. */
    const spentKeys = spendable.map((u) => `${u.txid}:${u.vout}`);
    const changeAddr = changeAddressOf(built.changeChain, built.mark, changeTaken(ctx)).address;
    for (const key of spentKeys) {
      reserved.set(key, requestId);
    }
    reservedChange.set(requestId, changeAddr);
    try {
      // The parent's fee and vsize price the package: a tracked parent carries its build record;
      // an untracked one is read off both endpoints, which must agree exactly — the child fee
      // pays for what the parent actually is.
      let parentFee: number;
      let parentVsize: number;
      if (parent?.btc === undefined) {
        const readParent = async (
          client: Esplora,
        ): Promise<{
          readonly fee: number;
          readonly weight: number;
          readonly confirmed: boolean;
        }> => {
          const answer: unknown = await client.get(`/tx/${txid}`);
          if (!isObject(answer)) {
            throw new TypeError(`esplora /tx/${txid}: not an object`);
          }
          const { fee: parentFeeAnswer, weight, status } = answer;
          if (
            typeof parentFeeAnswer !== "number" ||
            !Number.isSafeInteger(parentFeeAnswer) ||
            parentFeeAnswer < 0 ||
            typeof weight !== "number" ||
            !Number.isSafeInteger(weight) ||
            weight < 0
          ) {
            throw new TypeError(`esplora /tx/${txid}: malformed fee or weight`);
          }
          return {
            fee: parentFeeAnswer,
            weight,
            confirmed: isObject(status) && status["confirmed"] === true,
          };
        };
        const primary = await readParent(es);
        if (primary.confirmed) {
          throw new ChainError("invalid-request", "the parent transaction is confirmed");
        }
        if (independent.kind === "available") {
          try {
            const other = await readParent(independent.client);
            if (other.confirmed) {
              throw new ChainError("invalid-request", "the parent transaction is confirmed");
            }
            if (other.fee !== primary.fee || other.weight !== primary.weight) {
              throw new ChainError(
                "invalid-request",
                "the endpoints disagree on the parent transaction's fee or weight",
              );
            }
          } catch (error) {
            if (error instanceof ChainError) {
              throw error;
            }
            flags.push("reads-unverified");
          }
        }
        parentFee = primary.fee;
        parentVsize = Math.ceil(primary.weight / 4);
      } else {
        parentFee = parent.btc.fee;
        parentVsize = parent.btc.vsize;
      }
      const tierName = typeof fee === "string" ? fee : "normal";
      const { rate, independentRate } = await quotedRate(es, independent, tierName, custom, flags);
      // The cap prices the target package rate, not the child's own — a child's own rate is
      // legitimately far above the network's.
      if (independentRate !== undefined) {
        flags.push(
          exceedsNetworkCap(BigInt(Math.ceil(rate)), BigInt(Math.ceil(independentRate)))
            ? "fee-above-network"
            : undefined,
        );
      }
      const parentRaws =
        template === "btc.bip86"
          ? new Map<string, Uint8Array>()
          : await fetchRawTxes(es, [{ txid }]);
      const childInputs = bitcoin.toInputs(
        spendable,
        built.fp,
        built.pathOf,
        built.pubkeyOf,
        built.scriptOf,
        template,
        (u) => parentRaws.get(u.txid),
      );
      const inTotal = spendable.reduce((a, u) => a + u.value, 0);
      const probe = bitcoin.buildExactPsbt(
        childInputs,
        [{ address: changeAddr, amount: BigInt(inTotal) }],
        net.params,
        template,
      );
      const childFee = Math.max(
        Math.ceil(rate * (parentVsize + probe.vsize)) - parentFee,
        probe.vsize,
      );
      if (inTotal - childFee < dustLimit(scriptPubKey(changeAddr, net.params))) {
        throw new PrepareRefusedError(
          "insufficient-funds",
          "the inputs do not cover the child fee and the change output dust limit",
        );
      }
      const { psbt: exact, vsize } = bitcoin.buildExactPsbt(
        childInputs,
        [{ address: changeAddr, amount: BigInt(inTotal - childFee) }],
        net.params,
        template,
      );
      const psbt = bindChange(exact, built, changeAddr);
      const record = {
        inputs: spendable.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          value: u.value,
          address: u.address,
        })),
        outputs: [{ address: changeAddr, value: inTotal - childFee, own: true }],
        vsize,
        fee: childFee,
        feeRate: Math.ceil(childFee / vsize),
        template,
        groupIndex: account.groupIndex,
        tier: typeof fee === "string" ? fee : ("custom" as const),
      };
      return prepareFinish(
        ctx,
        built,
        es,
        account,
        psbt,
        record,
        parent === undefined ? {} : { parentId: parent.id },
        requestId,
        spentKeys,
        flags,
      );
    } catch (error) {
      releaseReservation(requestId);
      throw error;
    }
  };

  /**
   * Builds the fee-paying v3 child for one pre-signed zero-fee Spark exit transaction. Funding is
   * restricted to confirmed spendable account UTXOs; the parent's zero-value P2A anchor is the
   * child's last input and is never in the sign list. The child is broadcast with its parent as a
   * package, never alone.
   */
  const prepareSparkExitChild = async (
    ctx: RouteContext,
    params: {
      readonly account: AccountRef;
      readonly network: string;
      readonly parentTransaction: string;
      readonly fee?: "slow" | "normal" | "fast";
      readonly replaces?: string;
      readonly sparkExit: SparkExitTag;
    },
    requestId: string,
  ): Promise<PreparedRequest> => {
    const { account, network } = params;
    if (account.kind !== "hd") {
      throw new ChainError("unsupported", "imported keys cannot sign bitcoin transactions");
    }
    const template =
      (["btc.bip44", "btc.bip49", "btc.bip84", "btc.bip86"] as const).find(
        (x) => x === account.template,
      ) ?? "btc.bip84";
    if (template !== "btc.bip84" && template !== "btc.bip86") {
      throw new Error("spark unilateral exits require a segwit account");
    }
    const es = ctx.options.networks.esplora(network);
    const frozen = new Set(
      bitcoinFrozen.frozenOf(`${account.walletId}:${String(account.groupIndex)}:${network}`),
    );
    const built = await accountContext(
      ctx,
      { walletId: account.walletId, groupIndex: account.groupIndex, template },
      network,
      frozen,
    );
    const parentBytes = hex.decode(params.parentTransaction);
    const parent = Transaction.fromRaw(parentBytes, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    if (parent.id !== params.sparkExit.parentTxid) {
      throw new Error("the spark exit transaction bytes do not match their txid");
    }
    const feeTier = params.fee ?? "normal";
    const quotes = await feeTiers(es);
    const quote = quotes.find((q) => q.tier === feeTier) ?? quotes[1];
    if (quote === undefined) {
      throw new Error("no fee quote");
    }
    const rate = quote.satPerByte;
    const independent = ctx.options.networks.independentEsplora(network);
    const flags: Array<RequestCheckCode | undefined> = [
      independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ];
    if (independent.kind === "available") {
      try {
        const others = await feeTiers(independent.client);
        const fastest = others.find((q) => q.tier === "fast");
        flags.push(
          fastest === undefined
            ? "reads-unverified"
            : exceedsNetworkCap(BigInt(Math.ceil(rate)), BigInt(Math.ceil(fastest.satPerByte)))
              ? "fee-above-network"
              : undefined,
        );
      } catch {
        flags.push("reads-unverified");
      }
    }
    const replacement = params.replaces === undefined ? undefined : ctx.txs()[params.replaces];
    if (
      params.replaces !== undefined &&
      (replacement === undefined ||
        (replacement.state !== "submitted" && replacement.state !== "pending") ||
        replacement.btc === undefined ||
        replacement.sparkExit?.leafId !== params.sparkExit.leafId ||
        replacement.sparkExit.parentTxid !== params.sparkExit.parentTxid)
    ) {
      throw new Error("the transaction being bumped is not this exit's live child");
    }
    const candidates = built.spendable
      .filter((u) => u.height > 0 && !isHeld(`${u.txid}:${u.vout}`))
      .sort((a, b) => a.value - b.value);
    if (replacement === undefined && candidates.length === 0) {
      throw new Error("insufficient confirmed utxo to fee-bump the exit transaction");
    }
    const change = changeAddressOf(built.changeChain, built.mark, changeTaken(ctx));
    const net = bitcoinNetwork(network);
    const changeScript = scriptPubKey(change.address, net.params);
    reservedChange.set(requestId, change.address);
    let picked: ReadonlyArray<BtcUtxo> = [];
    let child:
      | { readonly psbt: Uint8Array; readonly feeSats: number; readonly vsize: number }
      | undefined;
    const buildChild = (fundingUtxos: ReadonlyArray<BtcUtxo>) =>
      buildCpfpChild({
        parent: parentBytes,
        funding: fundingUtxos.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          script: built.scriptOf(u),
          amountSats: u.value,
          signedInputVbytes: INPUT_VBYTES[template],
        })),
        changeScript,
        feeRateSatPerVbyte: rate,
      });
    const replacementBtc = replacement?.btc;
    try {
      if (replacement !== undefined && replacementBtc !== undefined) {
        picked = replacementBtc.inputs.map((u) => ({
          ...u,
          status: "confirmed" as const,
          height: 1,
        }));
        child = buildChild(picked);
      } else {
        let lastError: unknown;
        for (const utxo of candidates) {
          picked = [...picked, utxo];
          try {
            child = buildChild(picked);
            break;
          } catch (error) {
            child = undefined;
            lastError = error;
          }
        }
        if (child === undefined && lastError !== undefined) {
          if (lastError instanceof Error) {
            throw lastError;
          }
          throw new Error("cpfp child build failed");
        }
      }
      if (child === undefined) {
        throw new Error("insufficient confirmed utxo to fee-bump the exit transaction");
      }
      if (replacementBtc !== undefined && child.feeSats < replacementBtc.fee + child.vsize) {
        throw new Error(
          `replacement fee ${child.feeSats} must be at least ${replacementBtc.fee + child.vsize} sats`,
        );
      }
      const keys = picked.map((u) => `${u.txid}:${u.vout}`);
      for (const key of keys) {
        reserved.set(key, requestId);
      }

      const txP = Transaction.fromPSBT(child.psbt, {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
        disableScriptCheck: true,
      });
      const fundingInputs = bitcoin.toInputs(
        picked,
        built.fp,
        built.pathOf,
        built.pubkeyOf,
        built.scriptOf,
        template,
      );
      if (txP.inputsLength !== fundingInputs.length + 1) {
        throw new Error("spark cpfp child input count mismatch");
      }
      const fundingRaws =
        template === "btc.bip84" ? await fetchRawTxes(es, picked) : new Map<string, Uint8Array>();
      for (const [index, input] of fundingInputs.entries()) {
        const utxo = picked[index];
        const raw = utxo === undefined ? undefined : fundingRaws.get(utxo.txid);
        txP.updateInput(index, raw === undefined ? input : { ...input, nonWitnessUtxo: raw });
      }
      // The anchor must prove its zero-value prevout through the parent's full transaction: the
      // kernel's anchor-aware decoder otherwise correctly treats it as an opaque external input.
      txP.updateInput(txP.inputsLength - 1, { nonWitnessUtxo: parentBytes });
      const psbt = bindChange(txP.toPSBT(0), built, change.address);
      const signedCount = fundingInputs.length;
      const request = {
        kind: "bitcoin.psbt" as const,
        network,
        account: {
          kind: "hd" as const,
          walletId: account.walletId,
          groupIndex: account.groupIndex,
        },
        origin: "internal" as const,
        psbt,
        sign: Array.from({ length: signedCount }, (_, index) => ({ index, template })),
      };
      const changeScriptHex = hex.encode(changeScript);
      const own: BitcoinOwn = {
        change: new Set(built.confirmed ? [changeScriptHex] : []),
        unusual: new Map<string, string>(),
        unconfirmed: new Set(built.confirmed ? [] : [changeScriptHex]),
      };
      const intent = decodeBitcoinPsbt(request, own);
      const inTotal = picked.reduce((a, u) => a + u.value, 0);
      const changeValue = inTotal - child.feeSats;
      const txId = newId(ctx.options.random);
      const record = {
        inputs: picked.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          value: u.value,
          address: u.address,
        })),
        outputs: [{ address: change.address, value: changeValue, own: true }],
        vsize: child.vsize,
        fee: child.feeSats,
        feeRate: Math.ceil(child.feeSats / child.vsize),
        template,
        groupIndex: account.groupIndex,
        tier: feeTier,
      };

      const extractAnchorChild = (result: SignResult): { raw: string; txid: string } => {
        if (result.kind !== "bitcoin.psbt" || !(result.signedPsbt instanceof Uint8Array)) {
          throw new Error("unexpected bitcoin sign result");
        }
        const signed = Transaction.fromPSBT(result.signedPsbt, {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
          disableScriptCheck: true,
        });
        for (let index = 0; index < signedCount; index += 1) {
          signed.finalizeIdx(index);
        }
        const inputs = Array.from({ length: signed.inputsLength }, (_, index) =>
          inputBeforeSign(signed.getInput(index)),
        );
        const witnesses = Array.from({ length: signed.inputsLength }, (_, index) => {
          if (index === signedCount) {
            return [];
          }
          const witness = signed.getInput(index).finalScriptWitness;
          if (witness === undefined) {
            throw new Error(`spark cpfp child funding input ${String(index)} is not finalized`);
          }
          return witness;
        });
        const outputs = Array.from({ length: signed.outputsLength }, (_, index) => {
          const output = signed.getOutput(index);
          if (output.script === undefined || output.amount === undefined) {
            throw new Error("spark cpfp child output misses script or amount");
          }
          return { script: output.script, amount: output.amount };
        });
        // P2A is anyone-can-spend with an empty witness. btc-signer cannot express that final
        // witness in a PSBT, so assemble the network transaction explicitly with RawTx.
        const rawBytes = RawTx.encode({
          version: signed.version,
          segwitFlag: true,
          inputs,
          outputs,
          witnesses,
          lockTime: signed.lockTime,
        });
        const rawTx = Transaction.fromRaw(rawBytes, {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
          disableScriptCheck: true,
        });
        const unsignedTxid = Transaction.fromRaw(signed.unsignedTx, {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
          disableScriptCheck: true,
        }).id;
        const anchor = rawTx.getInput(signedCount).finalScriptWitness;
        if (
          rawTx.version !== 3 ||
          rawTx.id !== unsignedTxid ||
          anchor === undefined ||
          anchor.length > 0
        ) {
          throw new Error("spark cpfp child finalized without the expected empty anchor witness");
        }
        return { raw: hex.encode(rawBytes), txid: rawTx.id };
      };

      const submit = async (
        verify: SendParams["verify"],
        commit: () => void,
      ): Promise<TrackedTransaction> => {
        let tx: TrackedTransaction = {
          id: txId,
          family: "bitcoin",
          network,
          account: account.walletId,
          hash: undefined,
          state: "draft",
          intent,
          nonce: 0,
          btc: record,
          sparkExit: params.sparkExit,
          ...(replacement === undefined ? {} : { replaces: replacement.id }),
          submittedAt: ctx.options.now(),
          error: undefined,
        };
        tx = await ctx.transition(tx, {});
        let signedChild: { raw: string; txid: string };
        try {
          const result = await ctx.options.chains.sign({
            request,
            verify,
            ...(own.unconfirmed.size > 0 ? { acknowledgeUnconfirmed: true } : {}),
          });
          tx = await ctx.transition(tx, { state: "signed" });
          signedChild = extractAnchorChild(result);
          commit();
        } catch (error) {
          await failTx(ctx, tx, error);
          throw error;
        }
        const parentHex = params.parentTransaction;
        return submitSigned(ctx, tx, {
          id: signedChild.txid,
          raw: signedChild.raw,
          send: async () => {
            const answer: unknown = await es.post(
              "/txs/package",
              JSON.stringify([parentHex, signedChild.raw]),
            );
            const packageError = sparkPackageError(answer);
            if (packageError !== undefined) {
              throw new EsploraError(packageError, false);
            }
            return signedChild.txid;
          },
          verdict: esploraBroadcastVerdict,
          known: async () => esploraKnows(es, signedChild.txid),
          hold: () => {
            bitcoinUtxos.lock(picked, txId);
            releaseReservation(requestId);
          },
          release: () => {
            bitcoinUtxos.endTx(txId, "failed");
          },
        });
      };

      return {
        txId,
        account,
        network,
        intent,
        changeAddress: change.address,
        checks: collectChecks(flags),
        staleReason: () =>
          replacement === undefined ? undefined : replacementStaleReason(ctx, replacement.id),
        submit,
        release: () => {
          releaseReservation(requestId);
        },
      };
    } catch (error) {
      releaseReservation(requestId);
      throw error;
    }
  };

  /**
   * A dApp-signed PSBT joins tracking like a wallet send: its signed bytes and locally computed
   * txid are persisted before anything leaves, its signed inputs are held under the tracked id, and
   * a definite node refusal fails it and frees them. It carries no `btc` record — it was not
   * wallet-built — so speed-up/CPFP refuse it and its outputs are nobody's own change.
   */
  const submitDapp = async (
    ctx: RouteContext,
    params: {
      readonly network: string;
      readonly walletId: string;
      readonly prepared: PreparedBitcoinPsbt;
      readonly result: SignResult;
    },
  ): Promise<string> => {
    const { network, walletId, prepared, result } = params;
    const es = ctx.options.networks.esplora(network);
    const signed = extractSigned(result);
    const net = bitcoinNetwork(network);
    const txP = Transaction.fromPSBT(prepared.request.psbt);
    const inputs = prepared.inputs.map(({ index }) => {
      const input = txP.getInput(index);
      const prev = input.witnessUtxo;
      if (input.txid === undefined || input.index === undefined || prev === undefined) {
        throw new Error(`signed input ${String(index)} carries no prevout`);
      }
      return {
        txid: hex.encode(input.txid),
        vout: input.index,
        value: Number(prev.amount),
        address: Address(net.params).encode(OutScript.decode(prev.script)),
        status: "confirmed" as const,
        height: 0,
      };
    });
    let tx: TrackedTransaction = {
      id: ctx.newId(),
      family: "bitcoin",
      network,
      account: walletId,
      hash: undefined,
      state: "signed",
      intent: decodeBitcoinPsbt(prepared.request, prepared.own),
      nonce: 0,
      submittedAt: ctx.options.now(),
      error: undefined,
    };
    tx = await ctx.transition(tx, {});
    await submitSigned(
      ctx,
      tx,
      esploraBroadcast(es, signed, {
        hold: () => {
          bitcoinUtxos.lock(inputs, tx.id);
        },
        release: () => {
          bitcoinUtxos.endTx(tx.id, "failed");
        },
      }),
    );
    return signed.txid;
  };

  return {
    prepare: build,
    quote,
    nextReceiveAddress,
    poll,
    reopen: (tx) => {
      unseen.delete(tx.id);
      if (tx.btc !== undefined) {
        // The send's inputs are held again so a new send never double-spends them while it retries.
        bitcoinUtxos.lock(
          tx.btc.inputs.map((i) => ({ ...i, status: "confirmed" as const, height: 0 })),
          tx.id,
        );
      }
    },
    resume: (tx) => {
      if (tx.btc !== undefined) {
        // A persisted snapshot write can be lost before shutdown; the tx record's inputs are the
        // durable source, so a resumed live send re-locks only what the snapshot lost.
        bitcoinUtxos.restoreLocks(
          tx.id,
          tx.btc.inputs.map((i) => ({ ...i, status: "confirmed" as const, height: 0 })),
        );
      }
    },
    settle: (id, state) => {
      bitcoinUtxos.endTx(id, state === "confirmed" ? "confirmed" : "dropped");
    },
    prepareReplace,
    prepareCpfp,
    prepareSparkExitChild,
    submitDapp,
    setUtxosFrozen: async (accountKey, outpoints, frozen) =>
      bitcoinFrozen.setFrozen(accountKey, outpoints, frozen),
    frozenUtxos: (accountKey) => bitcoinFrozen.frozenOf(accountKey),
    bitcoinFeeRates: async (ctx, network) => {
      const tiers = await crossCheckedTiers(
        ctx.options.networks.esplora(network),
        ctx.options.networks.independentEsplora(network),
      );
      return (["slow", "normal", "fast"] as const).map((tier) => ({
        tier,
        satPerVbyte: tiers[tier].satPerVbyte,
      }));
    },
    unlock: async (store, logger) => {
      await bitcoinUtxos.unlock(store, logger);
      await bitcoinFrozen.unlock(store);
    },
    lock: () => {
      reserved.clear();
      reservedChange.clear();
      bitcoinUtxos.lockStore();
      bitcoinFrozen.lockStore();
    },
  };
};

export type BitcoinRoute = {
  readonly prepare: (
    ctx: RouteContext,
    params: PrepareParams,
    requestId: string,
    sparkDeposit?: SparkDepositTag,
  ) => Promise<PreparedRequest>;
  /**
   * The same build `prepare` runs, reserving nothing — no output or change address is held, nothing
   * is persisted or signed. The returned closures are never used; callers keep only the read
   * fields.
   */
  readonly quote: (ctx: RouteContext, params: PrepareParams) => Promise<PreparedRequest>;
  /** The group's next unused `btc.bip84` receive address and its device confirmation. */
  readonly nextReceiveAddress: (
    ctx: RouteContext,
    walletId: string,
    groupIndex: number,
    network: string,
  ) => Promise<{ address: string; confirmed: boolean }>;
  readonly poll: (ctx: RouteContext, tx: TrackedTransaction) => Promise<TxPoll | undefined>;
  /**
   * A reorg returned the transaction to the pool: its inputs are locked under it again so a new
   * send never double-spends them while it retries. A dApp transaction carries no `btc` record —
   * the wallet never learned its inputs — so there is nothing to re-lock; if the node does not
   * re-admit it, a later send could pick the same UTXOs (residual, accepted).
   */
  readonly reopen: (tx: TrackedTransaction) => void;
  /**
   * A live transaction restored at boot re-locks the inputs its `btc` record carries — the record
   * outlives a lost snapshot write, so a restart cannot leave a spent output selectable.
   */
  readonly resume: (tx: TrackedTransaction) => void;
  /**
   * A transaction that settled frees the outputs it locked; a confirmed one's inputs are spent and
   * leave the lock table.
   */
  readonly settle: (id: string, state: TxState) => void;
  readonly prepareReplace: (
    ctx: RouteContext,
    old: TrackedTransaction,
    mode: "speed-up" | "cancel",
    requestId: string,
    fee?: BitcoinCustomFee | EvmCustomFee,
  ) => Promise<PreparedRequest>;
  readonly unlock: (store: EngineStore, logger: EngineLogger) => Promise<void>;
  readonly lock: () => void;
  readonly prepareCpfp: (
    ctx: RouteContext,
    input: Extract<ChainRequestInput, { method: "cpfp" }>,
    parent: TrackedTransaction | undefined,
    requestId: string,
  ) => Promise<PreparedRequest>;
  /** Builds, signs and package-broadcasts the anchor child of a Spark unilateral-exit transaction. */
  readonly prepareSparkExitChild: (
    ctx: RouteContext,
    params: {
      readonly account: AccountRef;
      readonly network: string;
      readonly parentTransaction: string;
      readonly fee?: "slow" | "normal" | "fast";
      readonly replaces?: string;
      readonly sparkExit: SparkExitTag;
    },
    requestId: string,
  ) => Promise<PreparedRequest>;
  /** Tracks and broadcasts a dApp-signed PSBT like a wallet send; resolves its local txid. */
  readonly submitDapp: (
    ctx: RouteContext,
    params: {
      readonly network: string;
      readonly walletId: string;
      readonly prepared: PreparedBitcoinPsbt;
      readonly result: SignResult;
    },
  ) => Promise<string>;
  /**
   * Freeze or unfreeze outpoints (`txid:vout`) for the account key `walletId:groupIndex:network`. A
   * freeze is intent, not utxo state — the outpoint need not exist — and it never lifts the derived
   * inscription protection.
   */
  readonly setUtxosFrozen: (
    accountKey: string,
    outpoints: ReadonlyArray<string>,
    frozen: boolean,
  ) => Promise<void>;
  /** The outpoints the account froze. */
  readonly frozenUtxos: (accountKey: string) => ReadonlyArray<string>;
  /** The ordered per-tier rates a send prepare builds at — `slow`, `normal`, `fast`. */
  readonly bitcoinFeeRates: (
    ctx: RouteContext,
    network: string,
  ) => Promise<ReadonlyArray<BitcoinFeeRate>>;
};

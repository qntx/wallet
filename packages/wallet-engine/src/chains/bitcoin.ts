import { hex } from "@scure/base";
import { Address, Transaction } from "@scure/btc-signer";
import type { NETWORK as BTC_MAINNET } from "@scure/btc-signer";
import { p2wpkh } from "@scure/btc-signer/payment.js";
/**
 * Bitcoin chain adapter — Esplora client, gap-20 address scanning, PSBT construction with
 *
 * @scure/btc-signer selectUTXO (bip69), fee tiers from /fee-estimates (targets 1/3/6/144), dust
 * floors per output type, ord-postage UTXO protection, and POST /tx broadcasting. Custom endpoints
 * are validated by the genesis block hash via /block-height/0. RBF/CPFP are out of scope for this
 * layer.
 */
import type { TransactionInputUpdate } from "@scure/btc-signer/psbt.js";
import { selectUTXO } from "@scure/btc-signer/utxo.js";

import type { BitcoinAccountTemplate } from "@qntx/wallet-chains/bitcoin";

import { PrepareRefusedError } from "../errors.ts";
import { timeoutSignal } from "../timer.ts";
import type { SetTimer } from "../timer.ts";

export { BITCOIN_GAP_LIMIT as GAP_LIMIT } from "@qntx/wallet-chains/bitcoin";
const DUST: Record<string, number> = { p2wpkh: 294, p2tr: 330, p2pkh: 546 };

const witnessProgram = (script: Uint8Array): boolean => {
  const [first, programLength] = script;
  return (
    script.length >= 4 &&
    script.length <= 42 &&
    (first === 0x00 || (first !== undefined && first >= 0x51 && first <= 0x60)) &&
    programLength !== undefined &&
    programLength >= 2 &&
    script.length === 2 + programLength
  );
};

/** Bitcoin Core's dust rule at 3 sat/vB, same as @qntx/spark core/bitcoin/cpfp.ts dustLimit. */
export const dustLimit = (script: Uint8Array): number =>
  3 * (8 + 1 + script.length + (witnessProgram(script) ? 67 : 148));

export type BtcNetworkId = `bip122:${string}`;

export type BtcUtxo = {
  readonly txid: string;
  readonly vout: number;
  readonly value: number;
  readonly address: string;
  readonly status: "unconfirmed" | "confirmed" | "locked";
  readonly height: number;
};

export type BtcAddress = {
  readonly chain: 0 | 1;
  readonly index: number;
  readonly address: string;
  readonly used: boolean;
};

export type Esplora = {
  readonly get: (path: string) => Promise<unknown>;
  readonly post: (path: string, body: string) => Promise<unknown>;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export type EsploraResponse = {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get: (name: string) => string | undefined };
  readonly json: () => Promise<unknown>;
  readonly text: () => Promise<string>;
};
export type EsploraFetch = (
  url: string,
  init?: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    cache?: "no-store";
  },
) => Promise<EsploraResponse>;

export class EsploraError extends Error {
  /** True for request timeout/abort, network failure, 429-after-retries and 5xx — safe to retry. */
  readonly transient: boolean;
  /** Bounded response-body detail when the endpoint answered a refusal with one. */
  readonly detail: string | undefined;
  constructor(message: string, transient: boolean, detail?: string) {
    super(detail === undefined ? message : `${message}: ${detail}`);
    this.name = "EsploraError";
    this.transient = transient;
    this.detail = detail;
  }
}

/** A per-endpoint 429 retry budget already spent — pass retries must not multiply it. */
class EsploraThrottledError extends EsploraError {
  constructor(message: string, transient: boolean) {
    super(message, transient);
    this.name = "EsploraThrottledError";
  }
}

/**
 * Reads a transaction's existence and inclusion from `/tx/<txid>`. `/tx/<txid>/status` must never
 * answer existence: blockstream.info, mempool.space and the hosted mempool all answer it with
 * `{confirmed:false}` for unknown txids, while `/tx/<txid>` is a definitive 404.
 */
export const esploraTransactionStatus = async (es: Esplora, txid: string): Promise<unknown> => {
  try {
    const tx: unknown = await es.get(`/tx/${txid}`);
    const status = isObject(tx) ? tx["status"] : undefined;
    if (!isObject(status)) {
      throw new TypeError("malformed transaction status");
    }
    return status;
  } catch (error) {
    if (error instanceof EsploraError && !error.transient) {
      return undefined;
    }
    throw error;
  }
};

/** What the Esplora client needs from its host: timers and randomness are injected. */
export type EsploraDeps = {
  readonly setTimer: SetTimer;
  readonly random: (length: number) => Uint8Array;
};

const MAX_IN_FLIGHT = 4;
const MAX_RETRIES = 3;
const MAX_BACKOFF_MS = 2000;
const THROTTLE_BACKOFF_MS = 1000;
const MAX_THROTTLE_BACKOFF_MS = 8000;
const TRANSIENT_BACKOFF_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Bounded-concurrency + 429-aware ordered failover over the endpoint list. A 429 pauses the whole
 * client behind one shared cooldown — Retry-After when sent, otherwise a 1–8 s exponential backoff
 * — so queued requests cannot keep hitting the limiter while one request waits. GETs retry a wholly
 * failed pass over transient failures with bounded backoff; POSTs never do because a broadcast may
 * already be committed — callers own rebroadcast and status checks.
 */
export const esplora = (
  endpoints: ReadonlyArray<string>,
  fetchFn: EsploraFetch,
  deps: EsploraDeps,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Esplora => {
  const { setTimer, random } = deps;
  const sleep = async (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      setTimer(ms, resolve);
    });
  let inFlight = 0;
  let cooldown: Promise<void> | undefined;
  const waiters: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    for (;;) {
      const active = cooldown;
      if (active !== undefined) {
        // oxlint-disable-next-line no-await-in-loop -- a cooldown can be armed while waiting
        await active;
      } else if (inFlight < MAX_IN_FLIGHT) {
        inFlight += 1;
        return;
      } else {
        // oxlint-disable-next-line no-await-in-loop -- slots become free one at a time
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
    }
  };
  const release = (): void => {
    inFlight -= 1;
    const next = waiters.shift();
    next?.();
  };
  const armCooldown = (headers: EsploraResponse["headers"], retry: number): void => {
    if (cooldown !== undefined) {
      return;
    }
    const ra = headers.get("retry-after");
    const retryAfterMs =
      ra !== null && ra !== "" && !Number.isNaN(Number(ra)) ? Number(ra) * 1000 : undefined;
    const jitter = (random(1)[0] ?? 0) % 100;
    const ms =
      retryAfterMs ?? Math.min(THROTTLE_BACKOFF_MS * 2 ** retry + jitter, MAX_THROTTLE_BACKOFF_MS);
    const arm = async (): Promise<void> => {
      await sleep(ms);
      cooldown = undefined;
    };
    cooldown = arm();
  };
  const backoff = async (headers: EsploraResponse["headers"], retry: number): Promise<void> => {
    armCooldown(headers, retry);
    await cooldown;
  };
  // One request inside a concurrency slot. A 429 releases the slot before anyone backs off:
  // retrying while holding it deadlocks once every slot is throttled at the same time, while the
  // shared cooldown keeps every queued request behind the same limiter pause.
  const request = async (
    base: string,
    path: string,
    body: string | undefined,
    retry: number,
  ): Promise<{ readonly value: unknown } | { readonly throttled: EsploraResponse["headers"] }> => {
    await acquire();
    const bound = timeoutSignal(timeoutMs, setTimer);
    try {
      let res: EsploraResponse;
      try {
        // An unbounded request can hang the whole scan — bound it so a stalled
        // electrs surfaces as a failure the caller can retry rather than a hang.
        res = await fetchFn(`${base.replace(/\/$/, "")}${path}`, {
          ...(body === undefined
            ? { method: "GET" }
            : { method: "POST", headers: { "content-type": "text/plain" }, body }),
          signal: bound.signal,
          // Esplora answers dynamic routes with `cache-control: public, max-age=…`; a browser
          // would serve the tracker, the scan and send building a stale chain state.
          cache: "no-store",
        });
      } catch (error) {
        throw new EsploraError(
          `esplora ${base}${path}: request failed (${error instanceof Error ? error.name : "unknown"})`,
          true,
        );
      }
      if (res.status === 429) {
        // Arm before the slot release wakes a queued request: that waiter must see the cooldown.
        armCooldown(res.headers, retry);
        return { throttled: res.headers };
      }
      let text: string;
      try {
        // The timeout still bounds the body read: a stalled stream aborts the same signal —
        // surface it as transient like the fetch failure above, not as a raw AbortError.
        text = await res.text();
      } catch (error) {
        throw new EsploraError(
          `esplora ${base}${path}: body read failed (${error instanceof Error ? error.name : "unknown"})`,
          true,
        );
      }
      if (!res.ok) {
        const detail = text.replaceAll(/\s+/g, " ").trim().slice(0, 240);
        throw new EsploraError(
          `esplora ${base}${path}: ${res.status}`,
          res.status >= 500,
          detail === "" ? undefined : detail,
        );
      }
      try {
        return { value: JSON.parse(text) as unknown };
      } catch {
        return { value: text };
      }
    } finally {
      bound.cancel();
      release();
    }
  };
  const call = async (
    base: string,
    path: string,
    body: string | undefined,
    retry: number,
  ): Promise<unknown> => {
    const outcome = await request(base, path, body, retry);
    if ("value" in outcome) {
      return outcome.value;
    }
    if (retry >= MAX_RETRIES) {
      throw new EsploraThrottledError(
        `esplora ${base}${path}: 429 after ${MAX_RETRIES} retries`,
        true,
      );
    }
    await backoff(outcome.throttled, retry);
    return call(base, path, body, retry + 1);
  };
  const attempt = async (
    rest: ReadonlyArray<string>,
    path: string,
    body: string | undefined,
    last: unknown,
  ): Promise<unknown> => {
    const [base, ...next] = rest;
    if (base === undefined) {
      throw last instanceof Error ? last : new Error("all esplora endpoints failed");
    }
    try {
      return await call(base, path, body, 0);
    } catch (error) {
      return attempt(next, path, body, error);
    }
  };
  return {
    get: async (path) => {
      for (let round = 0; ; round += 1) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- each pass is ordered and serial
          return await attempt(endpoints, path, undefined, undefined);
        } catch (error) {
          if (
            error instanceof EsploraThrottledError ||
            !(error instanceof EsploraError) ||
            !error.transient ||
            round >= MAX_RETRIES
          ) {
            throw error;
          }
          const jitter = (random(1)[0] ?? 0) % 100;
          // oxlint-disable-next-line no-await-in-loop -- backoff is the retry schedule
          await sleep(Math.min(TRANSIENT_BACKOFF_MS * 2 ** round + jitter, MAX_BACKOFF_MS));
        }
      }
    },
    post: async (path, body) => attempt(endpoints, path, body, undefined),
  };
};

export const validateEndpoint = async (es: Esplora, genesisHash: string): Promise<void> => {
  const got = await es.get("/block-height/0");
  if (got !== genesisHash) {
    throw new Error(`endpoint genesis ${String(got)} ≠ ${genesisHash}`);
  }
};

export const feeTiers = async (
  es: Esplora,
): Promise<ReadonlyArray<{ tier: "fast" | "normal" | "slow" | "economy"; satPerByte: number }>> => {
  const res = await es.get("/fee-estimates");
  const estimates = isObject(res) ? res : {};
  const pick = (target: string): number => Math.max(1, Math.ceil(Number(estimates[target] ?? 1)));
  return [
    { tier: "fast", satPerByte: pick("1") },
    { tier: "normal", satPerByte: pick("3") },
    { tier: "slow", satPerByte: pick("6") },
    { tier: "economy", satPerByte: pick("144") },
  ];
};

export const dustFor = (scriptType: string): number => DUST[scriptType] ?? 546;

/**
 * Ord builds inscription and rune outputs at TARGET_POSTAGE (10_000 sat) and never leaves more than
 * MAX_POSTAGE (20_000 sat) in one (ordinals/ord@1c2c8de: src/lib.rs:156,
 * src/wallet/transaction_builder.rs:17,138).
 */
export const ORD_MAX_POSTAGE = 20_000;

/**
 * Whether a UTXO may carry an inscription or rune the wallet cannot see without an indexer, so it
 * is protected by default: every taproot output (the `ordinals` account; ord's own wallet is a
 * bip86 descriptor over /0/* and /1/*, docs/src/guides/wallet.md) and any output within ord's
 * postage.
 */
export const mayCarryInscription = (taproot: boolean, value: number): boolean =>
  taproot || value <= ORD_MAX_POSTAGE;

/** Whether `address` decodes to a taproot (P2TR) output on `network`. */
export const isTaprootAddress = (address: string, network: typeof BTC_MAINNET): boolean =>
  Address(network).decode(address).type === "tr";

/**
 * The spendable subset of `utxos` an automatic selection may pick: every output except the
 * user-frozen ones and those that may carry an inscription (taproot or at most 20 000 sats).
 * Inscription protection is a derived property, separate from freezing — unfreezing never
 * unprotects; a protected output is spendable only by naming it in `PrepareParams.inputs`.
 */
export const selectableUtxos = <
  U extends { txid: string; vout: number; value: number; address: string },
>(
  utxos: ReadonlyArray<U>,
  network: typeof BTC_MAINNET,
  frozen: ReadonlySet<string>,
): U[] => {
  return utxos.filter(
    (u) =>
      !frozen.has(`${u.txid}:${String(u.vout)}`) &&
      !mayCarryInscription(isTaprootAddress(u.address, network), u.value),
  );
};

export type BtcInput = TransactionInputUpdate;

/** Estimated signed size of one input, vbytes — BIP-141 worst case per template. */
export const INPUT_VBYTES: Record<BitcoinAccountTemplate, number> = {
  "btc.bip44": 148,
  "btc.bip49": 91,
  "btc.bip84": 68,
  "btc.bip86": 57.5,
};

/** Estimated output size, vbytes, by script type — everything else costs at most a p2wsh. */
const OUTPUT_VBYTES: Record<string, number> = {
  pkh: 34,
  sh: 32,
  wpkh: 31,
  wsh: 43,
  tr: 43,
};

/** Version, segwit marker/flag, the two vector lengths and locktime, weighted. */
const TX_VBYTES_OVERHEAD = 10.5;

/**
 * The one vsize estimate every build path shares — sends, exact replacements and CPFP children
 * alike — so the fee a transaction reports is the fee its own size demands.
 */
export const estimateVsize = (
  inputs: ReadonlyArray<BitcoinAccountTemplate>,
  outputs: ReadonlyArray<string>,
  network: typeof BTC_MAINNET,
): number =>
  Math.ceil(
    TX_VBYTES_OVERHEAD +
      inputs.reduce((a, t) => a + INPUT_VBYTES[t], 0) +
      outputs.reduce(
        (a, address) => a + (OUTPUT_VBYTES[Address(network).decode(address).type] ?? 43),
        0,
      ),
  );

export class BitcoinChainAdapter {
  /** Inputs for selectUTXO — the same TransactionInputUpdate objects added to the PSBT. */
  toInputs(
    utxos: ReadonlyArray<BtcUtxo>,
    fingerprint: number,
    pathOf: (utxo: BtcUtxo) => number[],
    pubkeyOf: (utxo: BtcUtxo) => Uint8Array,
    scriptOf: (utxo: BtcUtxo) => Uint8Array,
    template: string,
    rawTxOf?: (utxo: BtcUtxo) => Uint8Array | undefined,
  ): BtcInput[] {
    // Spendability is the caller's — confirmed outputs, its own unconfirmed change, or a CPFP
    // parent's outputs are all legitimate; inscription protection likewise. Only a locked
    // outpoint can never become an input.
    return utxos
      .filter((u) => u.status !== "locked")
      .map((u) => {
        const pub = pubkeyOf(u);
        // Taproot carries only witnessUtxo: the BIP-341 sighash commits to every input amount.
        // Every other template also carries the full previous transaction, from which the signer
        // proves its amounts. bip44 needs it already for selection (its prevout lives nowhere
        // else); for bip49/bip84 the caller attaches it once the selected inputs are known.
        // bip49 additionally carries the P2SH redeemScript.
        const entry: TransactionInputUpdate = {
          txid: u.txid,
          index: u.vout,
          sequence: 0xfffffffd,
        };
        if (template !== "btc.bip44") {
          entry.witnessUtxo = { amount: BigInt(u.value), script: scriptOf(u) };
        }
        if (template === "btc.bip86") {
          // `pubkeyOf` already returns the x-only internal key for bip86.
          entry.tapInternalKey = pub;
          entry.tapBip32Derivation = [[pub, { hashes: [], der: { fingerprint, path: pathOf(u) } }]];
          return entry;
        }
        const raw = rawTxOf === undefined ? undefined : rawTxOf(u);
        if (raw === undefined && template === "btc.bip44") {
          throw new Error(`no raw transaction for bip44 input ${u.txid}`);
        }
        if (raw !== undefined) {
          entry.nonWitnessUtxo = raw;
        }
        entry.bip32Derivation = [[pub, { fingerprint, path: pathOf(u) }]];
        if (template === "btc.bip49") {
          entry.redeemScript = p2wpkh(pub).script;
        }
        return entry;
      });
  }

  buildPsbt(
    inputs: ReadonlyArray<BtcInput>,
    to: string,
    amount: bigint,
    feePerByte: bigint,
    changeAddress: string,
    network: typeof BTC_MAINNET,
    strategy: "default" | "all" = "default",
  ): { readonly psbt: Uint8Array; readonly inputs: ReadonlyArray<BtcInput> } {
    const selection = selectUTXO([...inputs], [{ address: to, amount }], strategy, {
      feePerByte,
      changeAddress,
      bip69: true,
      dust: BigInt(dustFor("p2wpkh")),
      network,
      createTx: true,
    });
    if (selection === undefined || selection.tx === undefined) {
      throw new PrepareRefusedError(
        "insufficient-funds",
        "insufficient confirmed utxo for the amount + fee",
      );
    }
    const wanted = new Set(
      (selection.inputs ?? []).flatMap((sel) => {
        const raw = sel.txid;
        if (!(raw instanceof Uint8Array)) {
          return [];
        }
        const forward = hex.encode(raw);
        const reverse = hex.encode(Uint8Array.from(raw).reverse());
        return [`${forward}:${String(sel.index ?? -1)}`, `${reverse}:${String(sel.index ?? -1)}`];
      }),
    );
    const chosen = inputs.filter((i) => wanted.has(`${String(i.txid)}:${String(i.index)}`));
    return { psbt: selection.tx.toPSBT(), inputs: chosen };
  }

  /** Fixed-input/output PSBT — the RBF/CPFP path, which chooses nothing itself. */
  buildExactPsbt(
    inputs: ReadonlyArray<BtcInput>,
    outputs: ReadonlyArray<{ readonly address: string; readonly amount: bigint }>,
    network: typeof BTC_MAINNET,
    template: BitcoinAccountTemplate,
  ): { readonly psbt: Uint8Array; readonly vsize: number } {
    const tx = new Transaction();
    for (const input of inputs) {
      tx.addInput(input);
    }
    for (const out of outputs) {
      tx.addOutputAddress(out.address, out.amount, network);
    }
    const vsize = estimateVsize(
      inputs.map(() => template),
      outputs.map((o) => o.address),
      network,
    );
    return { psbt: tx.toPSBT(), vsize };
  }
}

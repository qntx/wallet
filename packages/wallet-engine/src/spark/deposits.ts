import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { Transaction } from "@scure/btc-signer";
import * as z from "zod/mini";

import { bitcoinAddressScript } from "@qntx/spark";
import type {
  SparkClient,
  StaticDepositClaimResult,
  StaticDepositUtxo,
  SparkNetwork,
} from "@qntx/spark";

import { feeTiers, EsploraError } from "../chains/bitcoin.ts";
import type { Esplora } from "../chains/bitcoin.ts";
import type { EngineLogger } from "../events.ts";
import { feeCap, validFeeCap } from "../fee-cap.ts";
import { readJson } from "../store/json.ts";
import type { EngineCollection } from "../store/port.ts";
import { repeat } from "../timer.ts";
import type { SetTimer } from "../timer.ts";
import { categorize, SparkControllerError } from "./errors.ts";

export type SparkDepositRefundState = "signing" | "signed" | "broadcast" | "confirmed" | "failed";

export type SparkDepositRefundRecord = {
  readonly txid: string;
  readonly vout: number;
  readonly address: string;
  readonly feeRateSatPerVbyte: number;
  readonly feeSats: number;
  readonly amountSats: number;
  readonly state: SparkDepositRefundState;
  readonly transaction?: string;
  readonly refundTxid?: string;
  readonly error?: string;
};

export type SparkDeposit = {
  readonly txid: string;
  readonly vout: number;
  /** From the deposit transaction; absent until its raw transaction was read. */
  readonly amountSats?: number;
  /** `categorize` of the last failed claim attempt; absent while untried or after success. */
  readonly errorCategory?: string;
  readonly refund?: {
    readonly state: SparkDepositRefundState;
    readonly address: string;
    readonly amountSats: number;
    readonly feeSats: number;
    readonly txid?: string;
  };
};

export const DEPOSIT_SCAN_MS = 60_000;
/**
 * The library's estimateVbytes(1, 1) for the refund at @qntx/spark 0.5.2; the kernel's onchain
 * approval fails closed if it ever differs.
 */
export const STATIC_REFUND_VBYTES = 194;

export type SparkDepositsOptions = {
  readonly client: SparkClient;
  readonly collection: EngineCollection;
  readonly l1: () => Esplora;
  readonly network: SparkNetwork;
  readonly maxFee: (amountSats: number) => number;
  readonly setTimer: SetTimer;
  readonly logger: EngineLogger;
  readonly onChange: (deposits: ReadonlyArray<SparkDeposit>) => void;
  readonly onClaimed: () => void;
};

const keyOf = (outpoint: { readonly txid: string; readonly vout: number }): string =>
  `${outpoint.txid}:${outpoint.vout}`;

const safeInt = z.number().check(z.int(), z.nonnegative());

const refundSchema = z.object({
  txid: z.string(),
  vout: safeInt,
  address: z.string(),
  feeRateSatPerVbyte: z.number().check(z.positive()),
  feeSats: safeInt,
  amountSats: safeInt,
  state: z.enum(["signing", "signed", "broadcast", "confirmed", "failed"]),
  transaction: z.optional(z.string()),
  refundTxid: z.optional(z.string()),
  error: z.optional(z.string()),
});

export const encodeRefundRecord = (record: SparkDepositRefundRecord): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(record));

export const decodeRefundRecord = (
  key: string,
  bytes: Uint8Array,
): SparkDepositRefundRecord | undefined => {
  const parsed = refundSchema.safeParse(readJson(bytes));
  if (!parsed.success || keyOf(parsed.data) !== key) {
    return undefined;
  }
  if (
    !Number.isSafeInteger(parsed.data.vout) ||
    !Number.isSafeInteger(parsed.data.feeSats) ||
    !Number.isSafeInteger(parsed.data.amountSats)
  ) {
    return undefined;
  }
  const { transaction, refundTxid, error, ...fields } = parsed.data;
  return {
    ...fields,
    ...(transaction === undefined ? {} : { transaction }),
    ...(refundTxid === undefined ? {} : { refundTxid }),
    ...(error === undefined ? {} : { error }),
  };
};

/** The output value of the deposit transaction, checked against the outpoint it claims. */
export function outputAmount(rawTx: Uint8Array, txid: string, vout: number): number {
  const parsed = Transaction.fromRaw(rawTx, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  if (parsed.id.toLowerCase() !== txid.toLowerCase()) {
    throw new Error("the deposit transaction does not match its txid");
  }
  if (!Number.isSafeInteger(vout) || vout < 0 || vout >= parsed.outputsLength) {
    throw new Error("the deposit output is missing");
  }
  const { amount } = parsed.getOutput(vout);
  if (amount === undefined || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("the deposit output amount is not a safe integer");
  }
  return Number(amount);
}

const isWitnessProgram = (script: Uint8Array): boolean => {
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
export const staticRefundDustLimit = (script: Uint8Array): number =>
  3 * (8 + 1 + script.length + (isWitnessProgram(script) ? 67 : 148));

const destinationScript = (address: string, network: SparkNetwork): Uint8Array => {
  try {
    return bitcoinAddressScript(address, network);
  } catch {
    throw new SparkControllerError("rejected", "refund address is not on this network");
  }
};

const inputOutpoint = (input: {
  readonly txid?: unknown;
  readonly index?: unknown;
}): string | undefined => {
  if (!(input.txid instanceof Uint8Array) || typeof input.index !== "number") {
    return undefined;
  }
  return `${bytesToHex(input.txid)}:${input.index}`;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * One account's static deposits: claims and refunds of the operator's unclaimed-UTXO listing. The
 * listing is the source of truth; a refund record is durable exactly because signing may be
 * interrupted after approval, and scan reconciliation owns every post-sign broadcast verdict.
 */
export class SparkDeposits {
  private readonly options: SparkDepositsOptions;
  private deposits = new Map<string, SparkDeposit>();
  private readonly records = new Map<string, SparkDepositRefundRecord>();
  private readonly rawTxs = new Map<string, Uint8Array>();
  private readonly inFlight = new Map<string, Promise<StaticDepositClaimResult>>();
  private readonly refundsInFlight = new Set<string>();
  private running: Promise<void> | undefined;
  private loading: Promise<void> = Promise.resolve();
  private stopTimer: (() => void) | undefined;
  private stopped = false;

  constructor(options: SparkDepositsOptions) {
    this.options = options;
  }

  async load(): Promise<void> {
    this.loading = (async () => {
      try {
        const keys = await this.options.collection.list();
        const rows = await Promise.all(
          keys.map(async (key) => ({ key, bytes: await this.options.collection.get(key) })),
        );
        for (const { key, bytes } of rows) {
          const record = bytes === undefined ? undefined : decodeRefundRecord(key, bytes);
          if (record === undefined) {
            this.options.logger.warn(`malformed spark deposit refund record ${key}; skipped`);
          } else {
            this.records.set(key, record);
          }
        }
      } catch (error) {
        this.options.logger.warn("spark deposit refund records failed to load", error);
      }
    })();
    await this.loading;
  }

  start(): void {
    if (this.stopped || this.stopTimer !== undefined) {
      return;
    }
    this.stopTimer = repeat(
      this.options.setTimer,
      DEPOSIT_SCAN_MS,
      async () => this.scan(),
      (error) => {
        this.options.logger.warn("spark static deposit scan failed", error);
      },
    );
  }

  stop(): void {
    this.stopped = true;
    this.stopTimer?.();
    this.stopTimer = undefined;
  }

  /** Concurrent callers share the running pass. */
  // oxlint-disable-next-line typescript/promise-function-async -- the shared pass must be identical
  scan(): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    this.running ??= (async () => {
      try {
        await this.loading;
        await this.scanOnce();
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async rawTransaction(txid: string): Promise<Uint8Array> {
    const raw = await this.options.l1().get(`/tx/${txid}/hex`);
    if (typeof raw !== "string") {
      throw new TypeError("esplora returned a malformed transaction");
    }
    return hexToBytes(raw.trim());
  }

  private async rawFor(
    outpoint: { txid: string; vout: number },
    listed?: Uint8Array,
  ): Promise<Uint8Array> {
    const key = keyOf(outpoint);
    const raw = listed ?? this.rawTxs.get(key) ?? (await this.rawTransaction(outpoint.txid));
    outputAmount(raw, outpoint.txid, outpoint.vout);
    this.rawTxs.set(key, raw);
    return raw;
  }

  private refundView(record: SparkDepositRefundRecord): NonNullable<SparkDeposit["refund"]> {
    return {
      state: record.state,
      address: record.address,
      amountSats: record.amountSats,
      feeSats: record.feeSats,
      ...(record.refundTxid === undefined ? {} : { txid: record.refundTxid }),
    };
  }

  private refundBlocks(key: string): boolean {
    const record = this.records.get(key);
    return this.refundsInFlight.has(key) || (record !== undefined && record.state !== "failed");
  }

  private async save(record: SparkDepositRefundRecord): Promise<SparkDepositRefundRecord> {
    await this.options.collection.put(keyOf(record), encodeRefundRecord(record));
    this.records.set(keyOf(record), record);
    this.patchRefund(keyOf(record));
    return record;
  }

  private patchRefund(key: string): void {
    const current = this.deposits.get(key);
    if (current === undefined || this.stopped) {
      return;
    }
    const record = this.records.get(key);
    this.deposits.set(key, {
      ...current,
      ...(record === undefined ? {} : { refund: this.refundView(record) }),
    });
    this.publish();
  }

  /** User-consented claim under a higher cap; never duplicated per outpoint. */
  async claim(
    outpoint: { readonly txid: string; readonly vout: number },
    maxFeeSats: number,
  ): Promise<StaticDepositClaimResult> {
    const key = keyOf(outpoint);
    await this.loading;
    if (this.inFlight.has(key)) {
      throw new SparkControllerError("rejected", "a claim of this deposit is already in flight");
    }
    if (this.refundBlocks(key)) {
      throw new SparkControllerError("rejected", "a refund of this deposit is unresolved");
    }
    return this.attempt(outpoint, maxFeeSats);
  }

  /** Quotes a refund against a fresh operator listing and the current fee tier. */
  async quoteRefund(params: {
    readonly txid: string;
    readonly vout: number;
    readonly address: string;
    readonly fee?: "slow" | "normal" | "fast";
  }): Promise<{
    readonly utxoSats: number;
    readonly amountSats: number;
    readonly feeSats: number;
    readonly feeRateSatPerVbyte: number;
  }> {
    const key = keyOf(params);
    await this.loading;
    const utxos = await this.options.client.deposits.staticUtxos();
    const utxo = utxos.find((entry) => keyOf(entry) === key);
    if (utxo === undefined) {
      throw new SparkControllerError("rejected", "not listed by the operator");
    }
    const rawTx = await this.rawFor(params, utxo.rawTx);
    const utxoSats = outputAmount(rawTx, params.txid, params.vout);
    const record = this.records.get(key);
    if (
      record !== undefined &&
      (record.state === "signed" || record.state === "broadcast" || record.state === "confirmed")
    ) {
      throw new SparkControllerError("duplicate", "a refund of this deposit is already unresolved");
    }
    if (record?.state === "signing") {
      if (params.address !== record.address) {
        throw new SparkControllerError(
          "rejected",
          `a refund of this deposit to ${record.address} is unresolved`,
        );
      }
      return {
        utxoSats,
        amountSats: record.amountSats,
        feeSats: record.feeSats,
        feeRateSatPerVbyte: record.feeRateSatPerVbyte,
      };
    }
    const script = destinationScript(params.address, this.options.network);
    const tier = params.fee ?? "normal";
    const tiers = await feeTiers(this.options.l1());
    const rate = tiers.find((entry) => entry.tier === tier)?.satPerByte;
    if (rate === undefined) {
      throw new SparkControllerError("internal", `missing ${tier} fee tier`);
    }
    const feeSats = rate * STATIC_REFUND_VBYTES;
    const amountSats = utxoSats - feeSats;
    const dust = staticRefundDustLimit(script);
    if (amountSats < dust) {
      throw new SparkControllerError(
        "insufficient-funds",
        `refund output ${amountSats} sats is below the ${dust} sat dust limit`,
      );
    }
    return { utxoSats, amountSats, feeSats, feeRateSatPerVbyte: rate };
  }

  private validateRefundTransaction(
    transaction: Uint8Array,
    refundTxid: string,
    params: {
      readonly txid: string;
      readonly vout: number;
      readonly address: string;
      readonly amountSats: number;
    },
  ): void {
    const parsed = Transaction.fromRaw(transaction, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
    });
    const script = destinationScript(params.address, this.options.network);
    const valid =
      parsed.id === refundTxid &&
      parsed.inputsLength === 1 &&
      parsed.outputsLength === 1 &&
      inputOutpoint(parsed.getInput(0)) === keyOf(params) &&
      parsed.getOutput(0).amount === BigInt(params.amountSats) &&
      bytesToHex(Uint8Array.from(parsed.getOutput(0).script ?? [])) === bytesToHex(script);
    if (!valid) {
      throw new SparkControllerError(
        "internal",
        "the operator returned a mismatched refund transaction",
      );
    }
  }

  /**
   * Signs and broadcasts one refund. `approve` runs first; the `signing` row is persisted before
   * `commit`, so a crash there resumes with the same deterministic unsigned transaction.
   */
  async refund(
    params: {
      readonly txid: string;
      readonly vout: number;
      readonly address: string;
      readonly feeRateSatPerVbyte: number;
      readonly amountSats: number;
      readonly feeSats: number;
      readonly commit: () => void;
    },
    approve: () => Promise<unknown>,
  ): Promise<{ readonly txid: string }> {
    const key = keyOf(params);
    await this.loading;
    const existing = this.records.get(key);
    if (
      existing !== undefined &&
      (existing.state === "signed" ||
        existing.state === "broadcast" ||
        existing.state === "confirmed")
    ) {
      throw new SparkControllerError("duplicate", "a refund of this deposit is already unresolved");
    }
    if (
      existing?.state === "signing" &&
      (params.address !== existing.address ||
        params.feeRateSatPerVbyte !== existing.feeRateSatPerVbyte ||
        params.amountSats !== existing.amountSats ||
        params.feeSats !== existing.feeSats)
    ) {
      throw new SparkControllerError(
        "rejected",
        `a refund of this deposit to ${existing.address} is unresolved`,
      );
    }
    if (this.inFlight.has(key)) {
      throw new SparkControllerError("rejected", "a claim of this deposit is already in flight");
    }
    if (this.refundsInFlight.has(key)) {
      throw new SparkControllerError("rejected", "a refund of this deposit is already in flight");
    }
    this.refundsInFlight.add(key);
    let record: SparkDepositRefundRecord = {
      txid: params.txid,
      vout: params.vout,
      address: params.address,
      feeRateSatPerVbyte: params.feeRateSatPerVbyte,
      feeSats: params.feeSats,
      amountSats: params.amountSats,
      state: "signing",
    };
    try {
      await approve();
      record = await this.save(record);
      params.commit();
      const rawTx = await this.rawFor(params);
      const signed = await this.options.client.deposits.refundStatic({
        txid: params.txid,
        vout: params.vout,
        destinationAddress: params.address,
        feeRateSatPerVbyte: params.feeRateSatPerVbyte,
        rawTx,
      });
      try {
        this.validateRefundTransaction(signed.transaction, signed.txid, params);
      } catch (error) {
        record = await this.save({
          ...record,
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      const transaction = bytesToHex(signed.transaction);
      record = await this.save({
        ...record,
        state: "signed",
        transaction,
        refundTxid: signed.txid,
      });
      record = await this.broadcast(record);
      if (record.state === "failed") {
        throw new SparkControllerError("rejected", record.error ?? "refund broadcast failed");
      }
      return { txid: signed.txid };
    } finally {
      this.refundsInFlight.delete(key);
    }
  }

  /** Broadcasts a signed record and folds Esplora's verdict into its durable state. */
  private async broadcast(record: SparkDepositRefundRecord): Promise<SparkDepositRefundRecord> {
    if (record.transaction === undefined || record.refundTxid === undefined) {
      return this.save({
        ...record,
        state: "failed",
        error: "refund record is missing its transaction",
      });
    }
    try {
      await this.options.l1().post("/tx", record.transaction);
      return await this.save({ ...record, state: "broadcast" });
    } catch (error) {
      if (!(error instanceof EsploraError)) {
        throw new SparkControllerError("internal", "refund broadcast failed", error);
      }
      if (error.transient) {
        return record;
      }
      let known = false;
      try {
        await this.options.l1().get(`/tx/${record.refundTxid}/status`);
        known = true;
      } catch (statusError) {
        if (statusError instanceof EsploraError && statusError.transient) {
          return record;
        }
      }
      if (known) {
        return this.save({ ...record, state: "broadcast" });
      }
      return this.save({ ...record, state: "failed", error: error.message });
    }
  }

  private async checkConfirmed(record: SparkDepositRefundRecord): Promise<void> {
    if (record.refundTxid === undefined) {
      await this.save({ ...record, state: "failed", error: "refund record is missing its txid" });
      return;
    }
    const status = await this.options.l1().get(`/tx/${record.refundTxid}/status`);
    if (isObject(status) && status["confirmed"] === true) {
      await this.save({ ...record, state: "confirmed" });
    }
  }

  private async scanOnce(): Promise<void> {
    let utxos: ReadonlyArray<StaticDepositUtxo>;
    try {
      utxos = await this.options.client.deposits.staticUtxos();
    } catch (error) {
      this.options.logger.warn("spark static deposit listing failed", error);
      return;
    }
    if (this.stopped) {
      return;
    }
    const listed = new Map<string, SparkDeposit>();
    for (const utxo of utxos) {
      const key = keyOf(utxo);
      const previous = this.deposits.get(key);
      const record = this.records.get(key);
      listed.set(key, {
        txid: utxo.txid,
        vout: utxo.vout,
        ...(previous?.amountSats === undefined ? {} : { amountSats: previous.amountSats }),
        ...(previous?.errorCategory === undefined ? {} : { errorCategory: previous.errorCategory }),
        ...(record === undefined ? {} : { refund: this.refundView(record) }),
      });
      if (utxo.rawTx !== undefined) {
        this.rawTxs.set(key, utxo.rawTx);
      }
    }
    const staleKeys = [...this.records.keys()].filter((key) => !listed.has(key));
    await Promise.all(
      staleKeys.map(async (key) => {
        try {
          await this.options.collection.delete(key);
          this.records.delete(key);
        } catch (error) {
          this.options.logger.warn(`spark deposit refund record ${key} failed to delete`, error);
        }
      }),
    );
    for (const key of this.rawTxs.keys()) {
      if (!listed.has(key)) {
        this.rawTxs.delete(key);
      }
    }
    this.deposits = listed;
    this.publish();
    await Promise.all(
      [...this.records.values()].map(async (record) => {
        if (!listed.has(keyOf(record))) {
          return;
        }
        try {
          if (record.state === "signed") {
            await this.broadcast(record);
          } else if (record.state === "broadcast") {
            await this.checkConfirmed(record);
          }
        } catch (error) {
          this.options.logger.warn(
            `spark deposit refund reconcile failed for ${keyOf(record)}`,
            error,
          );
        }
      }),
    );
    const attempts = utxos
      .filter((utxo) => !this.inFlight.has(keyOf(utxo)) && !this.refundBlocks(keyOf(utxo)))
      .map(async (utxo) => {
        try {
          await this.attempt(utxo, undefined, utxo.rawTx);
        } catch {
          // The attempt recorded and logged its failure; one outpoint never blocks another.
        }
      });
    await Promise.all(attempts);
  }

  private async attempt(
    outpoint: { readonly txid: string; readonly vout: number },
    maxFeeSats: number | undefined,
    listedRawTx?: Uint8Array,
  ): Promise<StaticDepositClaimResult> {
    const key = keyOf(outpoint);
    const promise = (async () => {
      try {
        return await this.perform(outpoint, maxFeeSats, listedRawTx);
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, promise);
    return promise;
  }

  private async perform(
    outpoint: { readonly txid: string; readonly vout: number },
    manualMaxFeeSats: number | undefined,
    listedRawTx?: Uint8Array,
  ): Promise<StaticDepositClaimResult> {
    const key = keyOf(outpoint);
    let amountSats: number | undefined;
    try {
      const rawTx = await this.rawFor(outpoint, listedRawTx);
      const outputAmountSats = outputAmount(rawTx, outpoint.txid, outpoint.vout);
      amountSats = outputAmountSats;
      const maxFeeSats = manualMaxFeeSats ?? feeCap(this.options.maxFee, amountSats);
      if (!validFeeCap(maxFeeSats)) {
        throw new Error("invalid deposit fee cap");
      }
      this.record(key, { amountSats });
      const result = await this.options.client.deposits.claimStatic({
        txid: outpoint.txid,
        vout: outpoint.vout,
        maxFeeSats,
        rawTx,
      });
      if (!this.stopped) {
        this.deposits.delete(key);
        this.rawTxs.delete(key);
        this.publish();
        this.options.onClaimed();
      }
      return result;
    } catch (error) {
      if (!this.stopped) {
        this.record(key, {
          ...(amountSats === undefined ? {} : { amountSats }),
          errorCategory: categorize(error),
        });
        this.options.logger.warn(`spark static deposit claim failed (${categorize(error)})`, error);
      }
      throw error;
    }
  }

  private record(
    key: string,
    patch: { readonly amountSats?: number; readonly errorCategory?: string },
  ): void {
    if (this.stopped) {
      return;
    }
    const current = this.deposits.get(key);
    if (current === undefined) {
      return;
    }
    this.deposits.set(key, {
      ...current,
      ...(patch.amountSats === undefined ? {} : { amountSats: patch.amountSats }),
      ...(patch.errorCategory === undefined ? {} : { errorCategory: patch.errorCategory }),
    });
    this.publish();
  }

  private publish(): void {
    if (!this.stopped) {
      this.options.onChange([...this.deposits.values()]);
    }
  }
}

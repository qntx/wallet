import { Transaction } from "@scure/btc-signer";

import type { SparkClient, StaticDepositClaimResult, StaticDepositUtxo } from "@qntx/spark";

import type { EngineLogger } from "../events.ts";
import { feeCap, validFeeCap } from "../fee-cap.ts";
import { repeat } from "../timer.ts";
import type { SetTimer } from "../timer.ts";
import { categorize, SparkControllerError } from "./errors.ts";

export type SparkDeposit = {
  readonly txid: string;
  readonly vout: number;
  /** From the deposit transaction; absent until its raw transaction was read. */
  readonly amountSats?: number;
  /** `categorize` of the last failed claim attempt; absent while untried or after success. */
  readonly errorCategory?: string;
};

export const DEPOSIT_SCAN_MS = 60_000;

export type SparkDepositClaimerOptions = {
  readonly client: SparkClient;
  readonly rawTransaction: (txid: string) => Promise<Uint8Array>;
  readonly maxFee: (amountSats: number) => number;
  readonly setTimer: SetTimer;
  readonly logger: EngineLogger;
  readonly onChange: (deposits: ReadonlyArray<SparkDeposit>) => void;
  readonly onClaimed: () => void;
};

const keyOf = (outpoint: { readonly txid: string; readonly vout: number }): string =>
  `${outpoint.txid}:${outpoint.vout}`;

/** The output value of the deposit transaction, checked against the outpoint it claims. */
function outputAmount(rawTx: Uint8Array, txid: string, vout: number): number {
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

/**
 * One account's static-deposit claims. The operator's unclaimed-UTXO listing is the source of
 * truth: a restart loses nothing, every scan re-lists it, and each outpoint is claimed
 * independently under the host's fee cap. `stop` is final — an in-flight attempt may finish at the
 * SSP, but it reports nothing after stop.
 */
export class SparkDepositClaimer {
  private readonly options: SparkDepositClaimerOptions;
  private deposits = new Map<string, SparkDeposit>();
  private readonly rawTxs = new Map<string, Uint8Array>();
  private readonly inFlight = new Map<string, Promise<StaticDepositClaimResult>>();
  private running: Promise<void> | undefined;
  private stopTimer: (() => void) | undefined;
  private stopped = false;

  constructor(options: SparkDepositClaimerOptions) {
    this.options = options;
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
        await this.scanOnce();
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /**
   * User-consented claim under a higher cap. An automatic or manual attempt already running for the
   * same outpoint is never duplicated.
   */
  async claim(
    outpoint: { readonly txid: string; readonly vout: number },
    maxFeeSats: number,
  ): Promise<StaticDepositClaimResult> {
    if (this.inFlight.has(keyOf(outpoint))) {
      throw new SparkControllerError("rejected", "a claim of this deposit is already in flight");
    }
    return this.attempt(outpoint, maxFeeSats);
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
      const amountSats = previous?.amountSats;
      listed.set(key, {
        txid: utxo.txid,
        vout: utxo.vout,
        ...(amountSats === undefined ? {} : { amountSats }),
        ...(previous?.errorCategory === undefined ? {} : { errorCategory: previous.errorCategory }),
      });
      if (utxo.rawTx !== undefined) {
        this.rawTxs.set(key, utxo.rawTx);
      }
    }
    for (const key of this.rawTxs.keys()) {
      if (!listed.has(key)) {
        this.rawTxs.delete(key);
      }
    }
    this.deposits = listed;
    this.publish();
    const attempts = utxos
      .filter((utxo) => !this.inFlight.has(keyOf(utxo)))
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
      const rawTx =
        listedRawTx ?? this.rawTxs.get(key) ?? (await this.options.rawTransaction(outpoint.txid));
      const outputAmountSats = outputAmount(rawTx, outpoint.txid, outpoint.vout);
      this.rawTxs.set(key, rawTx);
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

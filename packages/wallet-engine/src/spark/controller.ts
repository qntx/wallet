import { bytesToHex } from "@noble/hashes/utils.js";
import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer";

import {
  bitcoinAddressScript,
  decodeBolt11,
  decodeSparkAddress,
  decodeTokenIdentifier,
  encodeSparkAddress,
  parseSparkInvoice,
  SparkInputError,
  SparkRequestError,
  SparkTokenBroadcastError,
} from "@qntx/spark";
import type {
  CooperativeExitResult,
  LightningInvoice,
  LightningPayment,
  LightningSendStatus,
  SparkClient,
  SparkPayment,
  SparkTransfer,
} from "@qntx/spark";
import { registerLightningAddress, unregisterLightningAddress } from "@qntx/spark/lnurl";
import type { VerifyFactor } from "@qntx/wallet";
import type { SparkAccountRef, SparkApproveIntent, SparkNetwork } from "@qntx/wallet/protocol";
import type { SparkSigner } from "@qntx/wallet/spark";

import { dustLimit, esploraTransactionStatus, EsploraError, feeTiers } from "../chains/bitcoin.ts";
import type { Esplora } from "../chains/bitcoin.ts";
import { Controller } from "../controller.ts";
import type { EngineLogger } from "../events.ts";
import type { EngineStore, EngineCollection } from "../store/port.ts";
import { SparkDeposits } from "./deposits.ts";
import type { SparkDeposit } from "./deposits.ts";
import { categorize, SparkControllerError } from "./errors.ts";
import {
  SparkUnilateralExits,
  buildExitRecord,
  deriveExitStatus,
  loadExitRecords,
  observeExit,
  planExitRecord,
  putExitRecord,
} from "./exit.ts";
import type { SparkExitPlan, SparkExitRecord, SparkExitState } from "./exit.ts";
import { sparkAccountKey } from "./keys.ts";
import { encodePaymentNote, parsePaymentNote } from "./notes.ts";
import type { PaymentNote, SparkActivity } from "./notes.ts";
import { SparkPaymentLedger } from "./payments.ts";
import type { SparkPaymentDraft, SparkPaymentRecord } from "./payments.ts";
import { sparkStore } from "./store.ts";

export type SparkAccountState = {
  readonly status: "locked" | "connecting" | "ready" | "error";
  readonly balanceSats?: number;
  readonly identityPublicKey?: string;
  readonly sparkAddress?: string;
  readonly errorCategory?: string;
  /** First history page (20 entries, newest first), refreshed alongside the balance. */
  readonly recent?: ReadonlyArray<SparkActivity>;
  /** Token balances in base units, refreshed alongside `recent`; absent until the first read. */
  readonly tokens?: ReadonlyArray<SparkTokenBalance>;
  /** UTXOs paying the static address the operator lists as unclaimed. */
  readonly deposits?: ReadonlyArray<SparkDeposit>;
  /** Persisted unilateral exits, keyed by leaf id. */
  readonly exits?: Readonly<Record<string, SparkExitState>>;
  /**
   * This session's payment records by id — every open one, plus those that settled or failed since
   * unlock; absent until the account has one.
   */
  readonly payments?: Readonly<Record<string, SparkPaymentRecord>>;
};

export type SparkTokenBalance = {
  readonly tokenIdentifier: string;
  readonly amount: string;
  readonly outputCount: number;
};

export type SparkControllerState = {
  readonly accounts: Readonly<Record<string, SparkAccountState>>;
};

type SparkApis = {
  readonly signer: (ref: SparkAccountRef) => SparkSigner;
  readonly approve: (params: {
    account: SparkAccountRef;
    intent: SparkApproveIntent;
    verify: VerifyFactor;
  }) => Promise<unknown>;
};

export type SparkClientFactory = (options: {
  readonly ref: SparkAccountRef;
  readonly store: ReturnType<typeof sparkStore>;
  readonly signer: SparkSigner;
  readonly fetch: typeof globalThis.fetch;
}) => SparkClient;

export type SparkControllerOptions = {
  readonly spark: SparkApis;
  readonly fetch: typeof globalThis.fetch;
  readonly now: () => number;
  readonly logger: EngineLogger;
  readonly setTimer: (ms: number, fn: () => void) => () => void;
  readonly createClient: SparkClientFactory;
  readonly l1: (network: SparkNetwork) => Esplora;
  readonly depositMaxFee: (amountSats: number) => number;
};

const key = sparkAccountKey;

/** A commit whose outcome the retries could not settle; `recorded` reports it as unknown. */
class UnknownOutcomeError extends Error {
  readonly inputOutputIds: ReadonlyArray<string> | undefined;

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "UnknownOutcomeError";
    this.inputOutputIds =
      cause instanceof SparkTokenBroadcastError ? cause.inputOutputIds : undefined;
  }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** An exit may only pay an address on the account's own L1 network. */
const assertExitAddress = (address: string, network: SparkNetwork): void => {
  try {
    bitcoinAddressScript(address, network);
  } catch {
    throw new SparkControllerError("rejected", "withdrawal address is not on this network");
  }
};

/** Catch-up sync: claim every pending transfer, then read balance and identity. */
async function resync(
  client: SparkClient,
  log: (transferId: string, error: unknown) => void,
): Promise<{ balance: number; identity: Uint8Array; claimFailures: number }> {
  const { failures } = await client.transfers.claimPending();
  for (const failure of failures) {
    log(failure.transferId, failure.error);
  }
  const [balance, identity] = await Promise.all([client.balance(), client.identityPublicKey()]);
  return { balance, identity, claimFailures: failures.length };
}

export const SPARK_CATCH_UP_INTERVAL_MS = 60_000;

/** Capped exponential backoff shared by stream resubscription and catch-up retries. */
export const backoffMs = (failures: number): number => Math.min(2 ** failures, 30) * 1000;

/** Abortable backoff — resolves early when the signal aborts; removes its listener. */
export async function eventsBackoff(
  failures: number,
  signal: AbortSignal,
  setTimer: (ms: number, fn: () => void) => () => void,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const cancel = setTimer(backoffMs(failures), () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    const onAbort = (): void => {
      cancel();
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class SparkController extends Controller<SparkControllerState> {
  private readonly options: SparkControllerOptions;
  private engineStore: EngineStore | undefined;
  private readonly accounts = new Map<string, SparkAccountRef>();
  private readonly clients = new Map<string, SparkClient>();
  private readonly ledgers = new Map<string, SparkPaymentLedger>();
  private readonly depositServices = new Map<string, SparkDeposits>();
  private readonly exitServices = new Map<string, SparkUnilateralExits>();
  private readonly exitCollections = new Map<string, EngineCollection>();
  private readonly chainCollections = new Map<string, EngineCollection>();
  private readonly recentSeq = new Map<string, number>();
  private readonly tokensSeq = new Map<string, number>();
  private readonly aborts = new Map<string, AbortController>();

  constructor(options: SparkControllerOptions) {
    super({ name: "spark", defaultState: () => ({ accounts: {} }) });
    this.options = options;
  }

  /** Engine calls this with the open store on unlock; `undefined` on lock. */
  setStore(store: EngineStore | undefined): void {
    this.engineStore = store;
  }

  /**
   * Declarative account set: refs not yet tracked are patched `locked` and started when the store
   * is open; tracked refs no longer listed are stopped and dropped; running refs stay untouched.
   */
  setAccounts(refs: ReadonlyArray<SparkAccountRef>): void {
    const wanted = new Map(refs.map((ref) => [key(ref), ref]));
    for (const k of this.accounts.keys()) {
      if (!wanted.has(k)) {
        this.accounts.delete(k);
        this.stopAccount(k);
      }
    }
    for (const [k, ref] of wanted) {
      if (!this.accounts.has(k)) {
        this.accounts.set(k, ref);
        this.patch(k, { status: "locked" });
      }
      if (this.engineStore !== undefined && !this.clients.has(k)) {
        this.startAccount(ref);
      }
    }
  }

  async init(): Promise<void> {
    for (const ref of this.accounts.values()) {
      this.startAccount(ref);
    }
    await Promise.resolve();
  }

  async destroy(): Promise<void> {
    await this.lockAll();
  }

  private stopAccount(k: string): void {
    this.aborts.get(k)?.abort();
    this.aborts.delete(k);
    this.clients.get(k)?.close();
    this.clients.delete(k);
    this.ledgers.get(k)?.stop();
    this.ledgers.delete(k);
    this.depositServices.get(k)?.stop();
    this.depositServices.delete(k);
    this.exitServices.get(k)?.stop();
    this.exitServices.delete(k);
    this.exitCollections.delete(k);
    this.chainCollections.delete(k);
    this.update((s) => {
      if (!(k in s.accounts)) {
        return s;
      }
      const { [k]: _dropped, ...rest } = s.accounts;
      void _dropped;
      return { ...s, accounts: rest };
    });
  }

  /** Lock: abort every event loop, close every client, reset state. */
  async lockAll(): Promise<void> {
    for (const [k, client] of this.clients) {
      this.aborts.get(k)?.abort();
      client.close();
    }
    for (const ledger of this.ledgers.values()) {
      ledger.stop();
    }
    for (const deposits of this.depositServices.values()) {
      deposits.stop();
    }
    for (const exits of this.exitServices.values()) {
      exits.stop();
    }
    this.aborts.clear();
    this.clients.clear();
    this.ledgers.clear();
    this.depositServices.clear();
    this.exitServices.clear();
    this.exitCollections.clear();
    this.chainCollections.clear();
    this.engineStore = undefined;
    await Promise.resolve();
    this.update((s) =>
      Object.keys(s.accounts).length === 0
        ? s
        : {
            ...s,
            accounts: Object.fromEntries(
              Object.keys(s.accounts).map((k) => [k, { status: "locked" as const }]),
            ),
          },
    );
  }

  private startAccount(ref: SparkAccountRef): void {
    const k = key(ref);
    if (this.engineStore === undefined || this.clients.has(k)) {
      return;
    }
    this.patch(k, { status: "connecting" });
    try {
      const col = this.engineStore.collection(`spark-exit-chains:${k}`);
      this.chainCollections.set(k, col);
      const client = this.options.createClient({
        ref,
        store: sparkStore(col),
        signer: this.options.spark.signer(ref),
        fetch: this.options.fetch,
      });
      this.clients.set(k, client);
      const ledger = new SparkPaymentLedger({
        collection: this.engineStore.collection(`spark-payments:${k}`),
        client,
        now: this.options.now,
        setTimer: this.options.setTimer,
        logger: this.options.logger,
        onChange: (payments) => {
          this.patch(k, { payments });
        },
      });
      this.ledgers.set(k, ledger);
      void ledger.load();
      const deposits = new SparkDeposits({
        client,
        collection: this.engineStore.collection(`spark-deposit-refunds:${k}`),
        l1: () => this.options.l1(ref.network),
        network: ref.network,
        maxFee: this.options.depositMaxFee,
        setTimer: this.options.setTimer,
        logger: this.options.logger,
        onChange: (deposits) => {
          this.patch(k, { deposits });
        },
        onClaimed: () => {
          void (async () => {
            try {
              const balance = await client.balance();
              if (this.clients.get(k) === client) {
                this.patch(k, { balanceSats: balance });
              }
            } catch (error) {
              this.options.logger.warn(`spark balance refresh failed for ${k}`, error);
            }
          })();
          void this.refreshRecent(k, client);
        },
      });
      this.depositServices.set(k, deposits);
      void deposits.load();
      deposits.start();
      const exitCollection = this.engineStore.collection(`spark-unilateral-exits:${k}`);
      this.exitCollections.set(k, exitCollection);
      const exits = new SparkUnilateralExits(
        {
          network: ref.network,
          l1: this.options.l1,
          logger: this.options.logger,
          onChange: (views) => {
            this.patch(k, { exits: views });
          },
        },
        exitCollection,
        this.options.setTimer,
      );
      this.exitServices.set(k, exits);
      exits.start();
      const abort = new AbortController();
      this.aborts.set(k, abort);
      // The initial sync lives in the event loop's catch-up pass: a transient failure at
      // account start retries through the loop's backoff instead of leaving the account dead
      // in "error".
      this.runEvents(k, client, abort.signal, ref.network);
    } catch (error) {
      this.patch(k, { status: "error", errorCategory: categorize(error) });
      this.options.logger.warn("spark account failed to start", error);
    }
  }

  private runEvents(
    k: string,
    client: SparkClient,
    signal: AbortSignal,
    network: SparkAccountRef["network"],
  ): void {
    // Every pass resyncs before streaming, then again whenever the SDK reports a (re)connection:
    // its internal resubscribe can span the gap in which a transfer became claimable. A healthy
    // stream re-reads the balance every minute on the heartbeat cadence, and a catch-up whose
    // per-transfer claims failed retries with capped backoff. Any throw or a clean stream end
    // backs off (exponential, abortable) and starts a new pass.
    const loop = async (): Promise<void> => {
      let failures = 0;
      while (!signal.aborted) {
        try {
          let retries = 0;
          const catchUp = async (): Promise<number> => {
            // Per-transfer failures are logged, not fatal — one poisoned transfer must not fail
            // the pass, and the retry is due on the stream cadence instead.
            const { balance, identity, claimFailures } = await resync(
              client,
              (transferId, error) => {
                this.options.logger.warn(
                  `spark catch-up claim failed for ${transferId} (${categorize(error)})`,
                );
              },
            );
            if (signal.aborted) {
              return this.options.now() + SPARK_CATCH_UP_INTERVAL_MS;
            }
            this.patch(k, {
              balanceSats: balance,
              status: "ready",
              identityPublicKey: [...identity].map((b) => b.toString(16).padStart(2, "0")).join(""),
              sparkAddress: encodeSparkAddress({
                network,
                identityPublicKey: identity,
              }),
            });
            void this.refreshRecent(k, client);
            void this.refreshTokens(k, client);
            // Every catch-up also asks the operator about open payments and unclaimed deposits.
            void this.ledgers.get(k)?.reconcile();
            void this.depositServices.get(k)?.scan();
            if (claimFailures > 0) {
              retries += 1;
              return this.options.now() + backoffMs(retries);
            }
            retries = 0;
            return this.options.now() + SPARK_CATCH_UP_INTERVAL_MS;
          };
          // oxlint-disable-next-line no-await-in-loop -- catch-up sync must precede streaming
          let due = await catchUp();
          if (signal.aborted) {
            return;
          }
          const iterator = client.events(signal)[Symbol.asyncIterator]();
          let open = true;
          while (open) {
            // oxlint-disable-next-line no-await-in-loop -- events arrive in stream order
            const item = await iterator.next();
            if (item.done === true) {
              open = false;
            } else {
              const event = item.value;
              if (event.type === "transfer") {
                try {
                  // oxlint-disable-next-line no-await-in-loop -- claims are ordered per event
                  await this.handleTransfer(client, event, signal, k);
                  failures = 0;
                } catch (error) {
                  // A terminal status (expired, returned…) is not a stream failure — log the
                  // transfer and keep consuming the stream.
                  if (!(error instanceof SparkInputError)) {
                    throw error;
                  }
                  this.options.logger.warn(
                    `spark claim of ${event.transferId} rejected (${categorize(error)})`,
                  );
                  failures = 0;
                }
              }
              if (event.type === "connected" || this.options.now() >= due) {
                // oxlint-disable-next-line no-await-in-loop -- catch-up is serial with claims
                due = await catchUp();
              }
            }
          }
          // A clean end is abnormal for a permanent stream — back off like a failure.
          failures += 1;
          this.options.logger.warn("spark event stream ended — resubscribing");
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          failures += 1;
          if (failures === 1) {
            this.patch(k, { status: "error", errorCategory: categorize(error) });
          }
          this.options.logger.warn("spark event stream failed — resubscribing", error);
        }
        // oxlint-disable-next-line no-await-in-loop -- the backoff bounds resubscribe pace
        await eventsBackoff(failures, signal, this.options.setTimer);
      }
    };
    void loop();
  }

  private async handleTransfer(
    client: SparkClient,
    event: { readonly direction: "incoming" | "outgoing"; readonly transferId: string },
    signal: AbortSignal,
    k: string,
  ): Promise<void> {
    if (event.direction === "incoming") {
      // claim(id) re-queries until the transfer turns claimable — it owns the protocol-level
      // wait for the SSP's claimable window, so no extra delay or pending-list scan here.
      await client.transfers.claim(event.transferId, { signal });
    }
    this.patch(k, { balanceSats: await client.balance() });
    void this.refreshRecent(k, client);
    void this.refreshTokens(k, client);
  }

  private notesCollection(k: string): EngineCollection | undefined {
    return this.engineStore?.collection(`spark-notes:${k}`);
  }

  /** Attach locally written notes to a history page; malformed records warn and drop. */
  private async withNotes(
    k: string,
    payments: ReadonlyArray<SparkPayment>,
  ): Promise<ReadonlyArray<SparkActivity>> {
    const col = this.notesCollection(k);
    if (col === undefined) {
      return payments;
    }
    return Promise.all(
      payments.map(async (payment): Promise<SparkActivity> => {
        const bytes = await col.get(payment.id);
        if (bytes === undefined) {
          return payment;
        }
        let note: PaymentNote | undefined;
        try {
          note = parsePaymentNote(JSON.parse(new TextDecoder().decode(bytes)));
        } catch {
          note = undefined;
        }
        if (note === undefined) {
          // A stored note that fails to parse is store corruption — surface it, but the payment
          // id and the note bytes stay out of the log.
          this.options.logger.warn("spark note record ignored: malformed");
          return payment;
        }
        return { ...payment, note };
      }),
    );
  }

  /**
   * Refill `recent` from the first history page. A failure keeps the previous page — it never
   * touches `status`/`errorCategory`. A per-account sequence keeps a slower older refresh from
   * overwriting a newer one.
   */
  private async refreshRecent(k: string, client: SparkClient): Promise<void> {
    const seq = (this.recentSeq.get(k) ?? 0) + 1;
    this.recentSeq.set(k, seq);
    try {
      const { payments } = await client.transfers.history({ limit: 20 });
      const items = await this.withNotes(k, payments);
      // A stale seq or a closed client (lockAll cleared the map) must not write.
      if (this.recentSeq.get(k) === seq && this.clients.get(k) === client) {
        this.patch(k, { recent: items });
        this.ledgers.get(k)?.observe(payments);
      }
    } catch (error) {
      this.options.logger.warn(`spark recent refresh failed for ${k}`, error);
    }
  }

  /**
   * Refill `tokens` from the client's balance list. Like `refreshRecent`: a failure warns and keeps
   * the previous list — it never touches `status`/`errorCategory` — and the sequence + client
   * identity guard keeps a stale read from overwriting a newer one.
   */
  private async refreshTokens(k: string, client: SparkClient): Promise<void> {
    const seq = (this.tokensSeq.get(k) ?? 0) + 1;
    this.tokensSeq.set(k, seq);
    try {
      const balances = await client.tokens.balances();
      if (this.tokensSeq.get(k) === seq && this.clients.get(k) === client) {
        this.patch(k, {
          tokens: balances.map((b) => ({
            tokenIdentifier: b.tokenIdentifier,
            amount: b.amount.toString(),
            outputCount: b.outputCount,
          })),
        });
      }
    } catch (error) {
      this.options.logger.warn(`spark tokens refresh failed for ${k}`, error);
    }
  }

  private patch(k: string, delta: Partial<SparkAccountState>): void {
    this.update((s) => ({
      ...s,
      accounts: { ...s.accounts, [k]: { status: "locked" as const, ...s.accounts[k], ...delta } },
    }));
  }

  private clientFor(ref: SparkAccountRef): SparkClient {
    return this.connection(ref).client;
  }

  /** A running account's client and payment ledger — they start and stop together. */
  private connection(ref: SparkAccountRef): {
    readonly client: SparkClient;
    readonly ledger: SparkPaymentLedger;
    readonly deposits: SparkDeposits;
  } {
    const client = this.clients.get(key(ref));
    const ledger = this.ledgers.get(key(ref));
    const deposits = this.depositServices.get(key(ref));
    if (client === undefined || ledger === undefined || deposits === undefined) {
      throw new SparkControllerError("internal", "account is not connected");
    }
    return { client, ledger, deposits };
  }

  /**
   * Runs a committing call under a payment record persisted first — a failed write throws before
   * anything is sent. An unknown outcome leaves the record open and throws `unknown` carrying it; a
   * definite error fails it; a call that returns keeps it `submitted` until the operator's history
   * settles it, unless `settled` reads the final state from the result itself.
   */
  private async recorded<T>(
    ledger: SparkPaymentLedger,
    draft: SparkPaymentDraft,
    call: () => Promise<T>,
    settled?: (result: T) => Pick<SparkPaymentRecord, "transactionHash">,
  ): Promise<T> {
    /* A retry under a new id of a payment still open as unknown would double-pay: only the same
       id (an idempotent resume) or a settled/failed earlier record may proceed. */
    const earlier = ledger.duplicateOf(draft);
    if (earlier !== undefined) {
      throw new SparkControllerError(
        "duplicate",
        `payment ${earlier.id} to this receiver is still unresolved`,
        undefined,
        earlier,
      );
    }
    const record = await ledger.begin(draft);
    let result: T;
    try {
      result = await call();
    } catch (error) {
      /* A sats commit error is not itself a verdict — the library throws the same classes before
         and after the commit request, so only the operator's own listing decides. `check` folds a
         listed final status into the record; anything else stays open as unknown. */
      if (record.kind !== "token") {
        await ledger.check(record);
      }
      if (error instanceof UnknownOutcomeError) {
        const payment = ledger.resolve(record, {
          state: "unknown",
          error: errorText(error.cause),
          ...(error.inputOutputIds === undefined ? {} : { inputOutputIds: error.inputOutputIds }),
        });
        if (payment.state === "failed") {
          throw error;
        }
        throw new SparkControllerError("unknown", error.message, error.cause, payment);
      }
      if (record.kind === "token") {
        /* The library's contract makes first-attempt failures definite: output selection and the
           ownership/metadata checks precede the broadcast, and `broadcastPartialTokenTransaction`
           converts its own uncertain failures to `SparkTokenBroadcastError`. */
        if (
          error instanceof SparkInputError ||
          (error instanceof SparkRequestError && !(error instanceof SparkTokenBroadcastError))
        ) {
          ledger.resolve(record, { state: "failed", error: errorText(error) });
          throw error;
        }
        /* Anything else — e.g. a `SparkError` after the commit response — may have committed; a
           token record without its spent input ids cannot be reconciled, so it stays open as
           unknown. */
        const payment = ledger.resolve(record, { state: "unknown", error: errorText(error) });
        throw new SparkControllerError("unknown", "token transfer outcome unknown", error, payment);
      }
      const payment = ledger.resolve(record, { state: "unknown", error: errorText(error) });
      if (payment.state === "failed") {
        throw error;
      }
      throw new SparkControllerError("unknown", "payment outcome unknown", error, payment);
    }
    if (settled !== undefined) {
      ledger.resolve(record, { state: "settled", ...settled(result) });
    }
    return result;
  }

  /**
   * A definite pre-commit refusal for sats payments: the operator's balance answers before any
   * record exists — an unreadable balance is `network` (nothing is committed), a shortfall is
   * `insufficient-funds`.
   */
  private async requireSats(client: SparkClient, sats: number): Promise<void> {
    let balance: number;
    try {
      balance = await client.balance();
    } catch (error) {
      throw new SparkControllerError("network", "the account balance could not be read", error);
    }
    if (balance < sats) {
      throw new SparkControllerError(
        "insufficient-funds",
        `the balance ${balance} sats does not cover ${sats} sats`,
      );
    }
  }

  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof SparkControllerError) {
        throw error;
      }
      throw new SparkControllerError(categorize(error), "spark action failed", error);
    }
  }

  /**
   * Runs a committing client call with up to three idempotent retries (1 s, 2 s, 4 s backoff):
   * `retryable` decides which error means the outcome is unknown and the same call may repeat,
   * `call` receives the previous attempt's error so a retry can carry the handle it reported. A
   * definite error on the first attempt propagates; after an uncertain attempt nothing is definite
   * any more — the earlier attempt may have committed — so exhaustion and any later error throw
   * {@link UnknownOutcomeError} with `message`.
   */
  private async committing<T>(
    retryable: (error: unknown) => boolean,
    call: (lastError: unknown) => Promise<T>,
    message: string,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= 3; attempt += 1) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- idempotent retries stay sequential
        return await call(lastError);
      } catch (error) {
        if (!retryable(error)) {
          throw attempt === 0 ? error : new UnknownOutcomeError(message, lastError);
        }
        lastError = error;
        if (attempt < 3) {
          // oxlint-disable-next-line no-await-in-loop -- backoff between idempotent retries
          await new Promise<void>((resolve) => {
            this.options.setTimer(2 ** attempt * 1000, resolve);
          });
        }
      }
    }
    throw new UnknownOutcomeError(message, lastError);
  }

  /**
   * A sats payment commits under its transfer id: a network failure leaves the outcome unknown, so
   * the same call retries under the same id — the SO/SSP deduplicates it.
   */
  private async committed<T>(call: () => Promise<T>): Promise<T> {
    return this.committing(
      (error) => categorize(error) === "network",
      async () => call(),
      "payment outcome unknown",
    );
  }

  /**
   * A token transfer commits under its spent output ids: only `SparkTokenBroadcastError` means the
   * broadcast's outcome is uncertain — a plain network error happened before it — so the retry
   * carries `error.inputOutputIds` and the same terms, per the library's contract.
   */
  private async committedToken<T>(
    call: (inputOutputIds: ReadonlyArray<string> | undefined) => Promise<T>,
  ): Promise<T> {
    return this.committing(
      (error) => error instanceof SparkTokenBroadcastError,
      async (lastError) =>
        call(lastError instanceof SparkTokenBroadcastError ? lastError.inputOutputIds : undefined),
      "token transfer outcome unknown",
    );
  }

  /**
   * One-off balance + activity probe for an account that may not be running: builds a temporary
   * client through the same factory on the account's own exit-chain collection (nothing diverges —
   * `balance()`/`transfers.history` never write it), reads, and closes it in `finally`.
   */
  async inspect(ref: SparkAccountRef): Promise<{ balanceSats: number; used: boolean }> {
    return this.guarded(async () => {
      if (this.engineStore === undefined) {
        throw new SparkControllerError("internal", "engine store is not open");
      }
      const k = key(ref);
      const running = this.clients.get(k);
      if (running !== undefined) {
        const [balance, page] = await Promise.all([
          running.balance(),
          running.transfers.history({ limit: 1 }),
        ]);
        return { balanceSats: balance, used: balance > 0 || page.payments.length > 0 };
      }
      const client = this.options.createClient({
        ref,
        store: sparkStore(this.engineStore.collection(`spark-exit-chains:${k}`)),
        signer: this.options.spark.signer(ref),
        fetch: this.options.fetch,
      });
      try {
        const [balance, page] = await Promise.all([
          client.balance(),
          client.transfers.history({ limit: 1 }),
        ]);
        return { balanceSats: balance, used: balance > 0 || page.payments.length > 0 };
      } finally {
        client.close();
      }
    });
  }

  /** History for one account: a client page merged with locally written notes by id. */
  async history(
    ref: SparkAccountRef,
    options?: {
      readonly limit?: number;
      readonly offset?: number;
    },
  ): Promise<{
    readonly items: ReadonlyArray<SparkActivity>;
    readonly nextOffset: number | undefined;
  }> {
    return this.guarded(async () => {
      const client = this.clientFor(ref);
      const { payments, nextOffset } = await client.transfers.history({
        ...(options?.limit === undefined ? {} : { limit: options.limit }),
        ...(options?.offset === undefined ? {} : { offset: options.offset }),
      });
      return { items: await this.withNotes(key(ref), payments), nextOffset };
    });
  }

  async send(
    ref: SparkAccountRef,
    params: {
      receiver: string;
      amountSats: number;
      /** The request's idempotent transfer id — a retry resumes, never double-pays. */
      transferId: string;
      verify: VerifyFactor;
      /** Called immediately before the send; a throw there means nothing may be sent. */
      commit: () => void;
    },
  ): Promise<SparkTransfer> {
    return this.guarded(async () => {
      const { client, ledger } = this.connection(ref);
      const receiver = decodeSparkAddress(params.receiver);
      if (receiver.network !== ref.network) {
        throw new SparkControllerError("rejected", "receiver address is on a different network");
      }
      const identity = receiver.identityPublicKey;
      await this.options.spark.approve({
        account: ref,
        intent: {
          kind: "transfer",
          receivers: [{ identityPublicKey: identity, amountSats: params.amountSats }],
        },
        verify: params.verify,
      });
      await this.requireSats(client, params.amountSats);
      params.commit();
      const transfer = await this.recorded(
        ledger,
        {
          id: params.transferId,
          kind: "transfer",
          receiver: params.receiver,
          amount: String(params.amountSats),
        },
        async () =>
          this.committed(async () =>
            client.transfers.send({
              receiver: params.receiver,
              amountSats: params.amountSats,
              transferId: params.transferId,
            }),
          ),
      );
      void this.refreshRecent(key(ref), client);
      return transfer;
    });
  }

  /**
   * Sends a token amount to a Spark address. The approval intent is the kernel's `token` shape —
   * the raw 32-byte identifier and the receiver's identity key with a canonical decimal amount —
   * and the commit retries only on `SparkTokenBroadcastError`, under the spent output ids it
   * reports; everything else propagates (a plain network failure happened before broadcast).
   */
  async sendToken(
    ref: SparkAccountRef,
    params: {
      /** Spark address of the receiver. */
      receiver: string;
      /** Bech32m token identifier (`btkn`/`btknrt`). */
      tokenIdentifier: string;
      /** Base units, 1…2^128−1. */
      amount: bigint;
      /** The request's idempotent transfer id — keys the payment record. */
      transferId: string;
      verify: VerifyFactor;
      /** Called immediately before the transfer; a throw there means nothing may be sent. */
      commit: () => void;
    },
  ): Promise<string> {
    return this.guarded(async () => {
      const { client, ledger } = this.connection(ref);
      const receiver = decodeSparkAddress(params.receiver);
      if (receiver.network !== ref.network) {
        throw new SparkControllerError("rejected", "receiver address is on a different network");
      }
      let identifier: Uint8Array;
      try {
        const decoded = decodeTokenIdentifier(params.tokenIdentifier);
        if (decoded.network !== ref.network) {
          throw new SparkControllerError("rejected", "token identifier is on a different network");
        }
        identifier = decoded.tokenIdentifier;
      } catch (error) {
        if (error instanceof SparkControllerError) {
          throw error;
        }
        throw new SparkControllerError("rejected", "token identifier is not valid bech32m", error);
      }
      const U128_MAX = 340282366920938463463374607431768211455n;
      if (params.amount <= 0n || params.amount > U128_MAX) {
        throw new SparkControllerError("rejected", "token amount must be 1…2^128−1 base units");
      }
      // Until an uncertain send of this token resolves, its inputs must not be spent by another:
      // "inputs no longer owned" is how that send is recognized as settled.
      if (ledger.holdsToken(params.tokenIdentifier)) {
        throw new SparkControllerError(
          "rejected",
          "an earlier transfer of this token is still unresolved",
        );
      }
      await this.options.spark.approve({
        account: ref,
        intent: {
          kind: "token",
          tokenIdentifier: identifier,
          receivers: [
            { ownerPublicKey: receiver.identityPublicKey, amount: params.amount.toString() },
          ],
        },
        verify: params.verify,
      });
      params.commit();
      const transactionHash = await this.recorded(
        ledger,
        {
          id: params.transferId,
          kind: "token",
          receiver: params.receiver,
          amount: params.amount.toString(),
          tokenIdentifier: params.tokenIdentifier,
        },
        async () =>
          this.committedToken(async (inputOutputIds) =>
            client.tokens.transfer({
              tokenIdentifier: params.tokenIdentifier,
              amount: params.amount,
              receiver: params.receiver,
              ...(inputOutputIds === undefined ? {} : { inputOutputIds }),
            }),
          ),
        (hash) => ({ transactionHash: hash }),
      );
      void this.refreshTokens(key(ref), client);
      void this.refreshRecent(key(ref), client);
      return transactionHash;
    });
  }

  async registerLightningAddress(
    ref: SparkAccountRef,
    params: { serverUrl: string; domain: string; username: string; description: string },
  ): Promise<{ lnurl: string; lightningAddress: string }> {
    const signer = this.options.spark.signer(ref);
    try {
      return await registerLightningAddress({ ...params, fetch: this.options.fetch, signer });
    } catch (error) {
      if (error instanceof SparkControllerError) {
        throw error;
      }
      // A request error (lnurl_error / http_*) is a network failure — the engine surfaces the
      // category and keeps the upstream error as cause instead of flattening it to internal.
      throw new SparkControllerError(
        error instanceof SparkRequestError ? "network" : "internal",
        "registration failed",
        error,
      );
    }
  }

  async unregisterLightningAddress(
    ref: SparkAccountRef,
    params: { serverUrl: string; domain: string; username: string },
  ): Promise<void> {
    const signer = this.options.spark.signer(ref);
    try {
      await unregisterLightningAddress({ ...params, fetch: this.options.fetch, signer });
    } catch (error) {
      if (error instanceof SparkControllerError) {
        throw error;
      }
      throw new SparkControllerError(
        error instanceof SparkRequestError ? "network" : "internal",
        "unregistration failed",
        error,
      );
    }
  }

  async payInvoice(
    ref: SparkAccountRef,
    params: {
      invoice: string;
      amountSats?: number;
      maxFeeSats: number;
      /** The request's idempotent transfer id — a retry resumes, never double-pays. */
      transferId: string;
      verify: VerifyFactor;
      /** Called immediately before the send; a throw there means nothing may be sent. */
      commit: () => void;
      /** Local annotation written under the payment's transfer id after it succeeds. */
      note?: PaymentNote;
    },
  ): Promise<LightningPayment> {
    return this.guarded(async () => {
      const { client, ledger } = this.connection(ref);
      const decoded = decodeBolt11(params.invoice);
      const amountSats =
        params.amountSats ??
        (decoded.amountMsat === undefined
          ? undefined
          : Math.ceil(Number(decoded.amountMsat) / 1000));
      if (amountSats === undefined) {
        throw new SparkControllerError("rejected", "amountless invoice requires amountSats");
      }
      await this.options.spark.approve({
        account: ref,
        intent: {
          kind: "lightning",
          invoice: params.invoice,
          ...(params.amountSats === undefined ? {} : { amountSats: params.amountSats }),
          maxFeeSats: params.maxFeeSats,
        },
        verify: params.verify,
      });
      await this.requireSats(client, amountSats + params.maxFeeSats);
      params.commit();
      const payment = await this.recorded(
        ledger,
        {
          id: params.transferId,
          kind: "lightning",
          receiver: bytesToHex(decoded.payee),
          amount: String(amountSats),
        },
        async () =>
          this.committed(async () =>
            client.lightning.pay({
              invoice: params.invoice,
              maxFeeSats: params.maxFeeSats,
              ...(params.amountSats === undefined ? {} : { amountSats: params.amountSats }),
              transferId: params.transferId,
            }),
          ),
      );
      if (params.note !== undefined) {
        try {
          await this.notesCollection(key(ref))?.put(
            payment.transferId,
            encodePaymentNote(params.note),
          );
        } catch (error) {
          // The payment already succeeded — a lost annotation is a warning, not a failure.
          this.options.logger.warn("spark note write failed", error);
        }
      }
      void this.refreshRecent(key(ref), client);
      return payment;
    });
  }

  /**
   * Pays a Spark invoice address. The approval intent mirrors `send`: receiver identity and amount
   * come from the parsed invoice (the supplied `amountSats` fills an open invoice). Then
   * `client.invoices.pay` executes it.
   */
  async paySparkInvoice(
    ref: SparkAccountRef,
    params: {
      invoice: string;
      amountSats?: number;
      /** The request's idempotent transfer id — a retry resumes, never double-pays. */
      transferId: string;
      verify: VerifyFactor;
      /** Called immediately before the send; a throw there means nothing may be sent. */
      commit: () => void;
    },
  ): Promise<SparkTransfer> {
    return this.guarded(async () => {
      const { client, ledger } = this.connection(ref);
      const parsed = parseSparkInvoice(params.invoice, {
        network: ref.network,
        now: this.options.now(),
      });
      const invoicePayment = parsed.fields.payment;
      if (invoicePayment !== undefined && invoicePayment.type !== "sats") {
        throw new SparkControllerError(
          "rejected",
          "spark invoice: only sats invoices are supported",
        );
      }
      if (
        invoicePayment?.type === "sats" &&
        invoicePayment.amount !== undefined &&
        params.amountSats !== undefined &&
        params.amountSats !== invoicePayment.amount
      ) {
        throw new SparkControllerError(
          "rejected",
          "spark invoice: amountSats conflicts with the invoice amount",
        );
      }
      const amountSats =
        invoicePayment?.type === "sats" && invoicePayment.amount !== undefined
          ? invoicePayment.amount
          : params.amountSats;
      if (amountSats === undefined) {
        throw new SparkControllerError(
          "rejected",
          "spark invoice: amountless invoice requires amountSats",
        );
      }
      await this.options.spark.approve({
        account: ref,
        intent: {
          kind: "transfer",
          receivers: [{ identityPublicKey: parsed.receiverIdentityPublicKey, amountSats }],
        },
        verify: params.verify,
      });
      await this.requireSats(client, amountSats);
      params.commit();
      const result = await this.recorded(
        ledger,
        {
          id: params.transferId,
          kind: "transfer",
          receiver: encodeSparkAddress({
            network: ref.network,
            identityPublicKey: parsed.receiverIdentityPublicKey,
          }),
          amount: String(amountSats),
        },
        async () =>
          this.committed(async () =>
            client.invoices.pay(params.invoice, {
              amount: amountSats,
              transferId: params.transferId,
            }),
          ),
      );
      void this.refreshRecent(key(ref), client);
      // invoices.pay returns a string for token invoices — unreachable after the pre-approval
      // sats check above, kept as the internal guard.
      if (typeof result === "string") {
        throw new SparkControllerError("internal", "unexpected token invoice result");
      }
      return result;
    });
  }

  async createInvoice(
    ref: SparkAccountRef,
    params: { amountSats: number; memo?: string },
  ): Promise<LightningInvoice> {
    return this.guarded(async () =>
      this.clientFor(ref).lightning.createInvoice({
        amountSats: params.amountSats,
        ...(params.memo === undefined ? {} : { memo: params.memo }),
      }),
    );
  }

  /** The account's reusable static deposit address. */
  async depositAddress(ref: SparkAccountRef): Promise<string> {
    return this.guarded(async () => this.clientFor(ref).deposits.staticAddress());
  }

  /** Claims a static deposit UTXO under the caller-consented fee cap. */
  async claimDeposit(
    ref: SparkAccountRef,
    params: { readonly txid: string; readonly vout: number; readonly maxFeeSats: number },
  ): Promise<void> {
    await this.guarded(async () => {
      await this.connection(ref).deposits.claim(
        { txid: params.txid, vout: params.vout },
        params.maxFeeSats,
      );
    });
  }

  /** Quotes a static-deposit refund against the operator's fresh unclaimed-UTXO listing. */
  async quoteDepositRefund(
    ref: SparkAccountRef,
    params: {
      readonly txid: string;
      readonly vout: number;
      readonly address: string;
      readonly fee?: "slow" | "normal" | "fast";
    },
  ): Promise<{
    readonly utxoSats: number;
    readonly amountSats: number;
    readonly feeSats: number;
    readonly feeRateSatPerVbyte: number;
  }> {
    return this.guarded(async () => this.connection(ref).deposits.quoteRefund(params));
  }

  /** Signs a static-deposit refund through an onchain approval, then broadcasts it on L1. */
  async refundDeposit(
    ref: SparkAccountRef,
    params: {
      readonly txid: string;
      readonly vout: number;
      readonly address: string;
      readonly feeRateSatPerVbyte: number;
      readonly amountSats: number;
      readonly feeSats: number;
      readonly verify: VerifyFactor;
      readonly commit: () => void;
    },
  ): Promise<{ readonly txid: string }> {
    return this.guarded(async () =>
      this.connection(ref).deposits.refund(params, async () =>
        this.options.spark.approve({
          account: ref,
          intent: {
            kind: "onchain",
            address: params.address,
            amountSats: params.amountSats,
            maxFeeSats: params.feeSats,
          },
          verify: params.verify,
        }),
      ),
    );
  }

  /**
   * Archives an open payment record the operator can never answer for — a token send whose
   * broadcast failed before its spent outputs were known. The archived outcome stays genuinely
   * unknown forever: it stops blocking re-sends and `holdsToken`, and history flags it
   * `unresolved`. The host must obtain the user's confirmation first.
   */
  archivePayment(ref: SparkAccountRef, id: string): void {
    const { ledger } = this.connection(ref);
    if (ledger.archive(id) === undefined) {
      throw new SparkControllerError(
        "rejected",
        `payment ${id} cannot be archived: it is missing, reconcilable, or already final`,
      );
    }
  }

  /** The account's last-synced balance — a cached snapshot, not a fresh query. */
  accountBalance(ref: SparkAccountRef): number | undefined {
    return this.getState().accounts[key(ref)]?.balanceSats;
  }

  /** A payment's settle status — `payInvoice` resolves the send; `sendStatus` reports its preimage. */
  async paymentStatus(
    ref: SparkAccountRef,
    request: { readonly requestId: string; readonly paymentHash: Uint8Array },
  ): Promise<LightningSendStatus> {
    return this.guarded(async () => this.clientFor(ref).lightning.sendStatus(request));
  }

  async receiveAddress(ref: SparkAccountRef): Promise<string | undefined> {
    const state = this.getState().accounts[key(ref)];
    await Promise.resolve();
    return state?.sparkAddress;
  }

  /** The operator's fresh balance — a max resolves against this, never the cached snapshot. */
  async availableSats(ref: SparkAccountRef): Promise<number> {
    return this.guarded(async () => this.clientFor(ref).balance());
  }

  /** The fresh token balance in base units; a token the wallet does not hold reads as 0. */
  async tokenAmount(ref: SparkAccountRef, tokenIdentifier: string): Promise<bigint> {
    return this.guarded(async () => {
      const balances = await this.clientFor(ref).tokens.balances();
      const row = balances.find((b) => b.tokenIdentifier === tokenIdentifier);
      return row === undefined ? 0n : row.amount;
    });
  }

  /** An open reconcilable sats payment blocks a `"max"` resolution of the same asset. */
  holdsOpenSats(ref: SparkAccountRef): boolean {
    return this.connection(ref).ledger.holdsSats();
  }

  /** An open reconcilable payment of this token blocks a `"max"` resolution of it. */
  holdsOpenToken(ref: SparkAccountRef, tokenIdentifier: string): boolean {
    return this.connection(ref).ledger.holdsToken(tokenIdentifier);
  }

  /**
   * The SSP's converged cooperative-exit quote for paying `amountSats` to an L1 address: the fee
   * depends on the gross amount, so the quote is re-taken on `amountSats + fee` until it settles.
   */
  async quoteExit(
    ref: SparkAccountRef,
    params: {
      address: string;
      /** Sats that arrive at the address — the exit debits amountSats + fee. */
      amountSats: number;
      speed: "FAST" | "MEDIUM" | "SLOW";
    },
  ): Promise<{ readonly feeSats: number; readonly exitSats: number }> {
    return this.guarded(async () => {
      const client = this.clientFor(ref);
      assertExitAddress(params.address, ref.network);
      return this.settleExitFee(client, params);
    });
  }

  /**
   * Cooperative exit to an L1 address: `amountSats` arrives at the address and the exit debits
   * `amountSats + fee` of leaves, where `fee` is the SSP's converged quote for the speed —
   * re-quoted here and bounded by `maxFeeSats` before any approval. The intent carries the payout
   * (`amountSats`) and the fee (`maxFeeSats: fee`); the kernel matches the exit output against it.
   */
  async withdraw(
    ref: SparkAccountRef,
    params: {
      address: string;
      /** Sats that arrive at the address — the exit debits amountSats + the quoted fee. */
      amountSats: number;
      speed: "FAST" | "MEDIUM" | "SLOW";
      /** Caller cap on the converged exit fee, in sats. */
      maxFeeSats: number;
      /** The request's idempotent transfer id — a retry resumes, never double-pays. */
      transferId: string;
      verify: VerifyFactor;
      /** Called immediately before the send; a throw there means nothing may be sent. */
      commit: () => void;
    },
  ): Promise<CooperativeExitResult> {
    return this.guarded(async () => {
      const { client, ledger } = this.connection(ref);
      assertExitAddress(params.address, ref.network);
      const { feeSats, exitSats } = await this.settleExitFee(client, params);
      if (feeSats > params.maxFeeSats) {
        throw new SparkControllerError("rejected", "quoted exit fee exceeds maxFeeSats");
      }
      if (feeSats >= params.amountSats) {
        throw new SparkControllerError(
          "insufficient-funds",
          "exit fee meets or exceeds the amount",
        );
      }
      await this.options.spark.approve({
        account: ref,
        intent: {
          kind: "exit",
          address: params.address,
          amountSats: params.amountSats,
          maxFeeSats: feeSats,
        },
        verify: params.verify,
      });
      await this.requireSats(client, exitSats);
      params.commit();
      const exit = await this.recorded(
        ledger,
        {
          id: params.transferId,
          kind: "exit",
          receiver: params.address,
          amount: String(params.amountSats),
        },
        async () =>
          this.committed(async () =>
            client.withdrawals.cooperativeExit({
              address: params.address,
              speed: params.speed,
              maxFeeSats: feeSats,
              amountSats: exitSats,
              transferId: params.transferId,
            }),
          ),
      );
      void this.refreshRecent(key(ref), client);
      return exit;
    });
  }

  private async exitRecordFor(
    ref: SparkAccountRef,
    leafId: string,
  ): Promise<{ readonly record: SparkExitRecord; readonly persisted: boolean }> {
    const k = key(ref);
    const collection = this.exitCollections.get(k);
    const chainCollection = this.chainCollections.get(k);
    if (collection === undefined || chainCollection === undefined) {
      throw new SparkControllerError("rejected", "spark account is not running");
    }
    const records = await loadExitRecords(collection, this.options.logger);
    const persisted = records.get(leafId);
    if (persisted !== undefined) {
      return { record: persisted, persisted: true };
    }
    const storedChains = await sparkStore(chainCollection).exitChains();
    const chain = storedChains.find((c) => c.leafId === leafId);
    if (chain === undefined) {
      throw new SparkControllerError("rejected", `no stored exit chain for leaf ${leafId}`);
    }
    return { record: buildExitRecord(chain, this.options.now()), persisted: false };
  }

  /** The account's L1 fee tier used by unilateral-exit package and sweep builds. */
  async unilateralExitFeeRate(
    ref: SparkAccountRef,
    fee: "slow" | "normal" | "fast" = "normal",
  ): Promise<number> {
    return this.guarded(async () => {
      const tiers = await feeTiers(this.options.l1(ref.network));
      const tier = tiers.find((q) => q.tier === fee) ?? tiers[1];
      if (tier === undefined) {
        throw new SparkControllerError("internal", "no fee quote");
      }
      return tier.satPerByte;
    });
  }

  /** Re-derives this account's persisted unilateral exits after an action. */
  async tickUnilateralExits(ref: SparkAccountRef): Promise<void> {
    await this.exitServices.get(key(ref))?.tick();
  }

  /** Persists a leaf's frozen exit record when its first approved step is about to be built. */
  async ensureUnilateralExitRecord(ref: SparkAccountRef, leafId: string): Promise<void> {
    return this.guarded(async () => {
      const k = key(ref);
      const collection = this.exitCollections.get(k);
      if (collection === undefined) {
        throw new SparkControllerError("rejected", "spark account is not running");
      }
      const { record, persisted } = await this.exitRecordFor(ref, leafId);
      if (!persisted) {
        await putExitRecord(collection, record);
      }
    });
  }

  /** Read-only unilateral-exit plans for every stored chain, or for `leafIds` when given. */
  async planUnilateralExit(
    ref: SparkAccountRef,
    params?: {
      readonly leafIds?: ReadonlyArray<string>;
      readonly fee?: "slow" | "normal" | "fast";
    },
  ): Promise<ReadonlyArray<SparkExitPlan>> {
    return this.guarded(async () => {
      const k = key(ref);
      const chainCollection = this.chainCollections.get(k);
      if (chainCollection === undefined) {
        throw new SparkControllerError("rejected", "spark account is not running");
      }
      const wanted = params?.leafIds === undefined ? undefined : new Set(params.leafIds);
      const storedChains = await sparkStore(chainCollection).exitChains();
      const chains = storedChains.filter(
        (chain) => wanted === undefined || wanted.has(chain.leafId),
      );
      const missing = [...(wanted ?? [])].filter(
        (leafId) => !chains.some((chain) => chain.leafId === leafId),
      );
      if (missing.length > 0) {
        throw new SparkControllerError(
          "rejected",
          `no stored exit chain for leaf ${missing[0] ?? ""}`,
        );
      }
      const baseEs = this.options.l1(ref.network);
      const reads = new Map<string, Promise<unknown>>();
      const es = {
        async get(path: string): Promise<unknown> {
          let read = reads.get(path);
          if (read === undefined) {
            read = baseEs.get(path);
            reads.set(path, read);
          }
          return read;
        },
        post: async (path: string, body: string): Promise<unknown> => baseEs.post(path, body),
      };
      const tiers = await feeTiers(es);
      const tier = tiers.find((q) => q.tier === (params?.fee ?? "normal")) ?? tiers[1];
      if (tier === undefined) {
        throw new SparkControllerError("internal", "no fee quote");
      }
      return Promise.all(
        chains.map(async (chain) =>
          planExitRecord(buildExitRecord(chain, this.options.now()), es, tier.satPerByte),
        ),
      );
    });
  }

  /** The next user-actionable unilateral-exit step for `leafId`, freshly derived from L1. */
  async unilateralExitStep(
    ref: SparkAccountRef,
    leafId: string,
  ): Promise<
    | {
        readonly kind: "broadcast";
        readonly index: number;
        readonly txid: string;
        readonly parent: Uint8Array;
      }
    | {
        readonly kind: "sweep";
        readonly refundTxid: string;
        readonly refundHex: Uint8Array;
        readonly valueSats: number;
      }
  > {
    return this.guarded(async () => {
      const { record } = await this.exitRecordFor(ref, leafId);
      const state = deriveExitStatus(
        record,
        await observeExit(this.options.l1(ref.network), record),
      );
      const { status } = state;
      if (status.phase === "ready" || status.phase === "waiting-confirmation") {
        const tx = record.transactions[status.index];
        if (tx === undefined) {
          throw new SparkControllerError("internal", "exit record index out of range");
        }
        if (status.phase === "waiting-confirmation" && status.txid !== tx.txid) {
          throw new SparkControllerError(
            "rejected",
            "the exit is waiting for its parent transaction to confirm",
          );
        }
        return {
          kind: "broadcast",
          index: status.index,
          txid: tx.txid,
          parent: hex.decode(tx.hex),
        };
      }
      if (status.phase === "sweep-ready") {
        const variant = record.refundVariants.find((v) => v.txid === status.refundTxid);
        if (variant === undefined) {
          throw new SparkControllerError("internal", "exit record misses its refund variant");
        }
        const refundOutput = Transaction.fromRaw(hex.decode(variant.hex), {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
          disableScriptCheck: true,
        }).getOutput(0).amount;
        if (refundOutput === undefined) {
          throw new SparkControllerError("internal", "exit refund variant has no output amount");
        }
        return {
          kind: "sweep",
          refundTxid: variant.txid,
          refundHex: hex.decode(variant.hex),
          valueSats: Number(refundOutput),
        };
      }
      const reason =
        status.phase === "waiting-timelock"
          ? `wait ${status.blocks} blocks for the timelock`
          : status.phase === "sweeping"
            ? "the sweep is already in flight"
            : status.phase === "done"
              ? "the exit is done"
              : status.phase === "blocked"
                ? status.reason
                : "the exit is waiting for the watchtower refund";
      throw new SparkControllerError("rejected", reason);
    });
  }

  /** Quotes the final sweep, applying a signing record's forced address and rate when present. */
  async quoteExitSweep(
    ref: SparkAccountRef,
    leafId: string,
    params: {
      readonly address: string;
      readonly fee?: "slow" | "normal" | "fast";
    },
  ): Promise<{
    readonly address: string;
    readonly feeRateSatPerVbyte: number;
    readonly feeSats: number;
    readonly amountSats: number;
    readonly valueSats: number;
    readonly refundTxid: string;
    readonly refundHex: Uint8Array;
  }> {
    return this.guarded(async () => {
      const step = await this.unilateralExitStep(ref, leafId);
      if (step.kind !== "sweep") {
        throw new SparkControllerError("internal", "unilateral exit step is not a sweep");
      }
      const { record } = await this.exitRecordFor(ref, leafId);
      const forced = record.sweep?.state === "signing" ? record.sweep : undefined;
      const address = forced?.address ?? params.address;
      assertExitAddress(address, ref.network);
      const feeRateSatPerVbyte =
        forced?.feeRateSatPerVbyte ??
        (await this.unilateralExitFeeRate(ref, params.fee ?? "normal"));
      const destinationScript = bitcoinAddressScript(address, ref.network);
      const vsize = Math.ceil(10.5 + 58 + 9 + destinationScript.length);
      const feeSats = Math.ceil(feeRateSatPerVbyte * vsize);
      const amountSats = step.valueSats - feeSats;
      const dust = dustLimit(destinationScript);
      if (amountSats < dust) {
        throw new SparkControllerError(
          "insufficient-funds",
          "refund output cannot pay the sweep fee",
        );
      }
      return {
        address,
        feeRateSatPerVbyte,
        feeSats,
        amountSats,
        valueSats: step.valueSats,
        refundTxid: step.refundTxid,
        refundHex: step.refundHex,
      };
    });
  }

  /** Builds, signs, persists and broadcasts the final key-path sweep of a confirmed refund output. */
  async sweepExit(
    ref: SparkAccountRef,
    params: {
      readonly leafId: string;
      readonly refundTxid: string;
      readonly refundHex: Uint8Array;
      readonly valueSats: number;
      readonly address: string;
      readonly feeRateSatPerVbyte: number;
      readonly verify: VerifyFactor;
      readonly commit: () => void;
    },
  ): Promise<{ readonly txid: string; readonly amountSats: number; readonly feeSats: number }> {
    return this.guarded(async () => {
      const k = key(ref);
      const collection = this.exitCollections.get(k);
      if (collection === undefined) {
        throw new SparkControllerError("rejected", "spark account is not running");
      }
      const { record } = await this.exitRecordFor(ref, params.leafId);
      assertExitAddress(params.address, ref.network);
      const destinationScript = bitcoinAddressScript(params.address, ref.network);
      const vsize = Math.ceil(10.5 + 58 + 9 + destinationScript.length);
      const feeSats = Math.ceil(params.feeRateSatPerVbyte * vsize);
      const amountSats = params.valueSats - feeSats;
      const dust = dustLimit(destinationScript);
      if (amountSats < dust) {
        throw new SparkControllerError(
          "insufficient-funds",
          "refund output cannot pay the sweep fee",
        );
      }
      const prior = record.sweep;
      if (prior !== undefined && prior.state !== "signing" && prior.state !== "failed") {
        if (prior.txid !== undefined) {
          return { txid: prior.txid, amountSats: prior.amountSats, feeSats: prior.feeSats };
        }
        throw new SparkControllerError("duplicate", "a sweep of this refund already exists");
      }
      if (
        prior?.state === "signing" &&
        (prior.address !== params.address || prior.feeRateSatPerVbyte !== params.feeRateSatPerVbyte)
      ) {
        throw new SparkControllerError(
          "rejected",
          `a sweep of this exit to ${prior.address} is unresolved`,
        );
      }
      const putRecord = async (next: SparkExitRecord): Promise<void> =>
        putExitRecord(collection, next);
      await this.options.spark.approve({
        account: ref,
        intent: {
          kind: "onchain",
          address: params.address,
          amountSats,
          maxFeeSats: feeSats,
        },
        verify: params.verify,
      });
      const signing: SparkExitRecord = {
        ...record,
        sweep: {
          state: "signing",
          address: params.address,
          feeRateSatPerVbyte: params.feeRateSatPerVbyte,
          feeSats,
          amountSats,
          refundTxid: params.refundTxid,
        },
      };
      await putRecord(signing);
      params.commit();
      const client = this.clientFor(ref);
      const swept = await client.withdrawals.sweepRefund({
        leafId: params.leafId,
        refundTx: params.refundHex,
        destinationScript,
        feeRateSatPerVbyte: params.feeRateSatPerVbyte,
      });
      const parsed = Transaction.fromRaw(swept, {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
        disableScriptCheck: true,
      });
      const input = parsed.getInput(0);
      if (
        parsed.inputsLength !== 1 ||
        !(input.txid instanceof Uint8Array) ||
        hex.encode(input.txid) !== params.refundTxid ||
        input.index !== 0 ||
        parsed.outputsLength !== 1 ||
        parsed.getOutput(0).amount !== BigInt(amountSats) ||
        hex.encode(parsed.getOutput(0).script ?? new Uint8Array()) !== hex.encode(destinationScript)
      ) {
        throw new SparkControllerError("internal", "sweep transaction does not match its approval");
      }
      const sweepHex = hex.encode(swept);
      const signingSweep = signing.sweep;
      if (signingSweep === undefined) {
        throw new SparkControllerError("internal", "sweep signing record is missing");
      }
      const signed: SparkExitRecord = {
        ...signing,
        sweep: { ...signingSweep, state: "signed", hex: sweepHex, txid: parsed.id },
      };
      await putRecord(signed);
      const es = this.options.l1(ref.network);
      try {
        await es.post("/tx", sweepHex);
      } catch (error) {
        if (error instanceof EsploraError && !error.transient) {
          const known = (await esploraTransactionStatus(es, parsed.id)) !== undefined;
          if (!known) {
            const failedSweep = signed.sweep;
            if (failedSweep !== undefined) {
              await putRecord({
                ...signed,
                sweep: { ...failedSweep, state: "failed", error: error.message },
              });
            }
            throw error;
          }
        } else {
          throw error;
        }
      }
      const signedSweep = signed.sweep;
      if (signedSweep === undefined) {
        throw new SparkControllerError("internal", "signed sweep record is missing");
      }
      await putRecord({
        ...signed,
        sweep: { ...signedSweep, state: "broadcast" },
      });
      void this.exitServices.get(k)?.tick();
      return { txid: parsed.id, amountSats, feeSats };
    });
  }

  /**
   * Converges the SSP exit fee for a payout: the fee is quoted on the gross amount, so re-quote on
   * `amountSats + fee` until the fee stops growing (three re-quotes at most).
   */
  private async settleExitFee(
    client: SparkClient,
    params: { address: string; amountSats: number; speed: "FAST" | "MEDIUM" | "SLOW" },
  ): Promise<{ readonly feeSats: number; readonly exitSats: number }> {
    const quote = async (amountSats: number): Promise<number> => {
      const quoted = await client.withdrawals.quoteCooperativeExit({
        address: params.address,
        amountSats,
      });
      return quoted.fees[
        params.speed === "FAST" ? "fast" : params.speed === "MEDIUM" ? "medium" : "slow"
      ];
    };
    let fee = await quote(params.amountSats);
    for (let round = 0; round < 3; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each requote depends on the previous fee
      const next = await quote(params.amountSats + fee);
      if (next <= fee) {
        return { feeSats: fee, exitSats: params.amountSats + fee };
      }
      fee = next;
    }
    throw new SparkControllerError("rejected", "exit fee did not settle");
  }
}

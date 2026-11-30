import { describe, expect, it } from "vite-plus/test";

/**
 * Hosted regtest recovery coverage — opt-in (ENGINE_E2E_SPARK=1, SPARK_REGTEST_MNEMONIC). A
 * payment's commit response is dropped after it reaches the coordinator, the engine is replaced
 * over the same store backing, concurrent duplicate approvals race, and the vault locks while a
 * Lightning payment is in flight. Every branch checks the operator-visible balance and settlement
 * proof rather than local state alone. The nightly spark-regtest.yml workflow spends from the
 * dedicated seed and runs serialized.
 */
import { createMemorySparkStore, createSparkClient, encodeSparkAddress } from "@qntx/spark";
import type { SparkAccountRef } from "@qntx/wallet/protocol";
import { spark } from "@qntx/wallet/spark";

import { SparkControllerError } from "../src/spark/errors.ts";
import type { SparkPaymentRecord } from "../src/spark/payments.ts";
import { approval } from "./approval.ts";
import {
  HOSTED,
  VERIFY,
  createHostedEngine,
  createHostedWallet,
  returnSpark,
  esploraTraffic,
  bestEffort,
  createReopenableMemoryEngineStore,
  funderClient,
  hostedFetch,
  memoryBacking,
  regtestSeed,
  sparkKey,
  sparkRef,
  until,
  waitForTreeReady,
} from "./spark-hosted-support.ts";

const DEADLINE_MS = 8 * 60_000;

type Engine = ReturnType<typeof createHostedEngine>;
type Client = ReturnType<typeof createSparkClient>;

function balanceOf(engine: Engine, key: string): number {
  return engine.spark.getState().accounts[key]?.balanceSats ?? 0;
}

function paymentOf(engine: Engine, key: string, id: string): SparkPaymentRecord | undefined {
  return engine.spark.getState().accounts[key]?.payments?.[id];
}

function paymentStateOf(engine: Engine, key: string, id: string): string | undefined {
  return paymentOf(engine, key, id)?.state;
}

async function duplicateProbe(
  engine: Engine,
  ref: SparkAccountRef,
  receiver: string,
): Promise<string> {
  const retry = await engine.requests.prepare({
    method: "pay",
    account: ref,
    option: { kind: "spark", address: receiver },
    amountSats: 1000,
  });
  const error = await engine.requests.approve(retry.id, "pay", approval(retry, VERIFY)).then(
    () => undefined,
    (error_: unknown) => error_,
  );
  return duplicateCategory(error) ?? "uncategorized";
}

function duplicateCategory(error: unknown): string | undefined {
  return error instanceof SparkControllerError ? error.category : undefined;
}

function exactlyOneFulfilled(results: ReadonlyArray<PromiseSettledResult<unknown>>): boolean {
  return (
    results.filter((result) => result.status === "fulfilled").length === 1 &&
    results.filter((result) => result.status === "rejected").length === 1
  );
}

function lockOutcomeConsistent(
  state: string | undefined,
  debit: number,
  invoicePaid: boolean,
): boolean {
  return (
    (state === "failed" && debit === 0 && !invoicePaid) ||
    (state === "settled" && debit >= 500 && debit <= 600 && invoicePaid)
  );
}

function sparkAddressOf(identity: Uint8Array): string {
  return encodeSparkAddress({ network: "regtest", identityPublicKey: identity });
}

async function proxyClient(wallet: Parameters<typeof spark>[0], ref: never): Promise<Client> {
  const client = createSparkClient({
    network: "regtest",
    signer: spark(wallet).signer(ref),
    fetch: hostedFetch(),
    store: createMemorySparkStore(),
  });
  await client.transfers.claimPending();
  return client;
}

function lightningOption(invoice: string, engine: Engine) {
  const parsed = engine.payments.parse(invoice, "regtest");
  if (parsed.kind !== "request") {
    throw new Error("invoice did not parse as a request");
  }
  const option = parsed.request.options.find((candidate) => candidate.kind === "lightning");
  if (option === undefined) {
    throw new Error("invoice has no lightning option");
  }
  return option;
}

function commitDroppingFetch(
  inner: typeof globalThis.fetch,
  armed: () => boolean,
  outage: () => boolean,
  onDrop: () => void,
  onFailedQuery: () => void,
) {
  return async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (outage() && /spark\.SparkService\/(query_transfers_by_id|query_all_transfers)/i.test(url)) {
      onFailedQuery();
      throw new TypeError("fetch failed");
    }
    const response = await inner(input, init);
    if (armed() && /spark\.SparkService\/start_transfer_v[23]/i.test(url)) {
      onDrop();
      throw new TypeError("fetch failed");
    }
    return response;
  };
}

function preimageCommitObservingFetch(
  inner: typeof globalThis.fetch,
  onCommit: () => void,
): typeof globalThis.fetch {
  return async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const response = await inner(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/spark.SparkService/initiate_preimage_swap_v3")) {
      void response
        .clone()
        .arrayBuffer()
        .then(onCommit)
        .catch(() => undefined);
    }
    return response;
  };
}

function rejectionReason(results: ReadonlyArray<PromiseSettledResult<unknown>>): unknown {
  const rejection = results.find((result) => result.status === "rejected");
  return rejection?.status === "rejected" ? rejection.reason : undefined;
}

function lightningPayment(engine: Engine, key: string): SparkPaymentRecord | undefined {
  return Object.values(engine.spark.getState().accounts[key]?.payments ?? {}).find(
    (payment) => payment.kind === "lightning" && payment.amount === "500",
  );
}

function lightningPaymentId(engine: Engine, key: string): string {
  const open = lightningPayment(engine, key);
  if (open === undefined) {
    throw new Error("lightning payment record missing");
  }
  return open.id;
}

function terminalPayment(engine: Engine, key: string, id: string): boolean {
  const state = paymentStateOf(engine, key, id);
  return state === "settled" || state === "failed";
}

function rejectionText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isReceivedTransfer(
  payment: { readonly id: string; readonly direction: string; readonly amountSats: number },
  id: string,
): boolean {
  return payment.id === id && payment.direction === "receive" && payment.amountSats === 1000;
}

function directLockPaymentState(
  outcome: PromiseSettledResult<unknown>,
): "settled" | "failed" | undefined {
  if (outcome.status === "fulfilled") {
    return undefined;
  }
  if (outcome.reason instanceof SparkControllerError) {
    const state = outcome.reason.payment?.state;
    return state === "settled" || state === "failed" ? state : undefined;
  }
  return undefined;
}

async function lockConsistencyObserved(
  client: Client,
  funder: Client,
  invoice: { readonly id: string; readonly paymentHash: Uint8Array },
  state: string,
  before: number,
  deadline: number,
): Promise<{
  readonly debit: number;
  readonly invoicePaid: boolean;
  readonly consistent: boolean;
}> {
  const read = async () => {
    const after = await client.balance();
    const received = await funder.lightning.receiveStatus({
      requestId: invoice.id,
      paymentHash: invoice.paymentHash,
    });
    const invoicePaid = received.preimage !== undefined;
    return {
      debit: before - after,
      invoicePaid,
      consistent: lockOutcomeConsistent(state, before - after, invoicePaid),
    };
  };
  let latest = await read();
  await until(async () => {
    latest = await read();
    return latest.consistent;
  }, deadline);
  return latest;
}

async function resolveLockFinalState(
  engine: Engine,
  key: string,
  id: string,
  outcome: PromiseSettledResult<unknown>,
  deadline: number,
): Promise<string> {
  const direct = directLockPaymentState(outcome);
  if (direct !== undefined) {
    return direct;
  }
  const finished = await until(() => terminalPayment(engine, key, id), deadline);
  if (!finished) {
    throw new Error("lightning payment never reached a final state");
  }
  return paymentStateOf(engine, key, id) ?? "missing";
}

describe.skipIf(!HOSTED)("hosted spark recovery", () => {
  it(
    "reconciles a lost commit response, refuses duplicates and survives a lock in flight",
    async () => {
      const { client: funder, identity: funderIdentity } = await funderClient(regtestSeed(), 0);
      const { wallet, walletId } = await createHostedWallet();
      const ref = sparkRef(walletId, 0);
      const key = sparkKey(walletId, 0);
      const backing = memoryBacking();
      const inner = hostedFetch();
      let dropCommits = false;
      let outage = false;
      let droppedCommits = 0;
      let failedQueries = 0;
      let lightningCommitted = false;
      const testFetch = commitDroppingFetch(
        inner,
        () => dropCommits,
        () => outage,
        () => {
          droppedCommits += 1;
        },
        () => {
          failedQueries += 1;
        },
      );
      const client = await proxyClient(wallet, ref as never);
      let recordId = "";
      let engine1: Engine | undefined;
      let engine2: Engine | undefined;

      try {
        await funder.transfers.send({
          receiver: sparkAddressOf(await spark(wallet).signer(ref).identityPublicKey()),
          amountSats: 10_000,
        });
        await expect(
          until(async () => {
            await client.transfers.claimPending();
            return (await client.balance()) >= 10_000;
          }, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        await client.optimizeLeaves({ multiplicity: 2 });
        engine1 = createHostedEngine(wallet, {
          fetch: testFetch,
          openStore: async () => Promise.resolve(createReopenableMemoryEngineStore(backing)),
        });
        const engine = engine1;
        await waitForTreeReady(engine, Date.now() + 30_000);
        await expect(
          until(() => balanceOf(engine, key) >= 10_000, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);

        dropCommits = true;
        const first = await engine.requests.prepare({
          method: "pay",
          account: ref,
          option: { kind: "spark", address: sparkAddressOf(funderIdentity) },
          amountSats: 1000,
        });
        const recoveredResult = await engine.requests
          .approve(first.id, "pay", approval(first, VERIFY))
          .finally(() => {
            dropCommits = false;
          });
        expect(recoveredResult.kind).toBe("spark");
        expect(droppedCommits).toBeGreaterThan(0);
        console.log("lost commit branch:", {
          case: "a",
          resultKind: recoveredResult.kind,
          dropped: droppedCommits,
        });
        const recoveredTransfer = (
          recoveredResult as { readonly kind: "spark"; readonly transfer: { readonly id: string } }
        ).transfer;
        await expect(client.balance()).resolves.toBe(9000);
        const recoveredHistory = await funder.transfers.history({ limit: 20 });
        expect(
          recoveredHistory.payments.filter((payment) =>
            isReceivedTransfer(payment, recoveredTransfer.id),
          ),
        ).toHaveLength(1);

        dropCommits = true;
        outage = true;
        const dropsBeforeOutage = droppedCommits;
        const second = await engine.requests.prepare({
          method: "pay",
          account: ref,
          option: { kind: "spark", address: sparkAddressOf(funderIdentity) },
          amountSats: 1000,
        });
        const lostResult = await engine.requests.approve(
          second.id,
          "pay",
          approval(second, VERIFY),
        );
        expect(lostResult.kind).toBe("pending");
        const lost = (
          lostResult as { readonly kind: "pending"; readonly payment: SparkPaymentRecord }
        ).payment;
        recordId = lost.id;
        expect(lost.state).toBe("unknown");
        const duplicateProbeResult = await duplicateProbe(
          engine,
          ref,
          sparkAddressOf(funderIdentity),
        );
        expect(duplicateProbeResult).toBe("duplicate");
        expect(droppedCommits).toBeGreaterThan(dropsBeforeOutage);
        expect(failedQueries).toBeGreaterThan(0);
        dropCommits = false;
        outage = false;
        console.log("lost commit branch:", {
          case: "b",
          resultKind: lostResult.kind,
          recordState: lost.state,
          duplicateProbe: duplicateProbeResult,
          dropped: droppedCommits - dropsBeforeOutage,
          failedQueries,
        });

        await wallet.vault.lock();
        await expect(
          until(
            () => engine.spark.getState().accounts[key] === undefined,
            Date.now() + 30_000,
            250,
          ),
        ).resolves.toBe(true);
        engine.unsubscribe();
        await wallet.vault.unlock(VERIFY);
        engine2 = createHostedEngine(wallet, {
          fetch: preimageCommitObservingFetch(inner, () => {
            lightningCommitted = true;
          }),
          openStore: async () => Promise.resolve(createReopenableMemoryEngineStore(backing)),
        });
        await waitForTreeReady(engine2, Date.now() + 30_000);
        await expect(
          until(
            () => paymentStateOf(engine2!, key, recordId) === "settled",
            Date.now() + DEADLINE_MS,
          ),
        ).resolves.toBe(true);
        await expect(
          until(async () => (await client.balance()) === 8000, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);
        const funderHistory = await funder.transfers.history({ limit: 20 });
        const receivedOnce = funderHistory.payments.filter((payment) =>
          isReceivedTransfer(payment, recordId),
        );
        expect(receivedOnce).toHaveLength(1);

        const duplicateRequest = await engine2.requests.prepare({
          method: "pay",
          account: ref,
          option: { kind: "spark", address: sparkAddressOf(funderIdentity) },
          amountSats: 500,
        });
        const raced = await Promise.allSettled([
          engine2.requests.approve(duplicateRequest.id, "pay", approval(duplicateRequest, VERIFY)),
          engine2.requests.approve(duplicateRequest.id, "pay", approval(duplicateRequest, VERIFY)),
        ]);
        expect(exactlyOneFulfilled(raced)).toBe(true);
        expect(rejectionText(rejectionReason(raced))).toContain("not awaiting approval");
        await expect(
          until(async () => (await client.balance()) === 7500, Date.now() + DEADLINE_MS),
        ).resolves.toBe(true);

        const invoice = await funder.lightning.createInvoice({ amountSats: 500, memo: "lock" });
        const before = await client.balance();
        const lockedPay = await engine2.requests.prepare({
          method: "pay",
          account: ref,
          option: lightningOption(invoice.invoice, engine2),
          maxFeeSats: 100,
        });
        const approvePromise = engine2.requests.approve(
          lockedPay.id,
          "pay",
          approval(lockedPay, VERIFY),
        );
        await expect(
          until(() => lightningPayment(engine2!, key) !== undefined, Date.now() + 30_000, 250),
        ).resolves.toBe(true);
        const lightningId = lightningPaymentId(engine2, key);
        await expect(until(() => lightningCommitted, Date.now() + 60_000, 250)).resolves.toBe(true);
        await wallet.vault.lock();
        const [approveOutcome] = await Promise.allSettled([approvePromise]);
        await wallet.vault.unlock(VERIFY);
        await waitForTreeReady(engine2, Date.now() + 30_000);
        const finalState = await resolveLockFinalState(
          engine2,
          key,
          lightningId,
          approveOutcome,
          Date.now() + DEADLINE_MS,
        );
        const consistency = await lockConsistencyObserved(
          client,
          funder,
          invoice,
          finalState,
          before,
          Date.now() + DEADLINE_MS,
        );
        console.log("lock outcome:", {
          state: finalState,
          debit: consistency.debit,
          invoicePaid: consistency.invoicePaid,
        });
        expect(consistency.consistent).toBe(true);
      } finally {
        await bestEffort("wallet unlock", async () => wallet.vault.unlock(VERIFY));
        await bestEffort("return spark", async () => returnSpark(wallet, ref, funderIdentity));
        console.log("esplora traffic:", esploraTraffic());
        await bestEffort("engine1 unsubscribe", () => engine1?.unsubscribe());
        await bestEffort("engine2 unsubscribe", () => engine2?.unsubscribe());
        await bestEffort("client close", () => client.close());
        await bestEffort("funder close", () => funder.close());
        await bestEffort("wallet destroy", async () => wallet.destroy());
      }
    },
    25 * 60_000,
  );
});

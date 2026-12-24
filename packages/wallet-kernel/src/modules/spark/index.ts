import { equalBytes } from "@noble/ciphers/utils.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { SparkCrypto } from "@qntx/spark/crypto";
import type { SparkOutflow, SparkSigner } from "@qntx/spark/signer";
import type {
  FrostSignJob,
  MethodName,
  SparkAccountRef,
  SparkApprovalSummary,
  SparkApproveIntent,
  SparkLeafKey,
  SPARK_METHODS,
} from "@qntx/wallet/protocol";

import { promptText } from "../../commands/context.ts";
import type { Consent, Handler, KernelContext, VaultHooks } from "../../commands/context.ts";
import { withWalletSeed } from "../../commands/vault.ts";
import { KernelError } from "../../errors.ts";
import { PROMPT_BOUNDS, promptLocale } from "../../prompts.ts";
import type { Secret } from "../../secret/secret.ts";
import { wipe } from "../../secret/secret.ts";
import { BLIND_SIGNING, policyEnabled } from "../../vault/policy.ts";
import type { StoredRecord, VaultImage } from "../../vault/store.ts";
import type { OpenedRecord } from "../../vault/vault.ts";
import { findSeedWallet, verifyFactor } from "../../vault/vault.ts";
/**
 * The spark module: the SparkSigner pool and every spark.* command. Signers are derived lazily per
 * walletId/groupIndex/network from the wallet's entropy record and live only while unlocked. The
 * SparkCrypto backend is injected by the host (backends.spark) and loaded on first use only, so a
 * nostr-only session never touches wasm; a WasmPoisonedError drops the instance and every signer
 * built on it, and the next call reloads.
 *
 * The module also owns the WD-085 evidence layer (`./evidence.ts`): a durable `spark-leaf` record
 * per signing public key holds the largest prevout any issued share claimed and whether a signed
 * transfer package consumed the leaf. `spark.prepareTransfer` remembers each transfer's leaf set
 * for the unlock session (the signer's own prepare records live exactly as long, so a kernel-side
 * gap cannot arise); `spark.signFrost` refuses any claim above the bound recorded for a consumed
 * leaf and persists every issued share's claimed prevout; `spark.signIdentity` gates a transfer
 * package on the kernel's own leaf set and totals before forwarding, then marks the leaves
 * consumed. Both gates re-run inside the commit's CAS retry against the reloaded image, so a
 * concurrent kernel instance cannot slip a share or consumption past them. The signer-reported
 * outflow is therefore never the amount source for the swap budget.
 */
import { boundPrompt, rowsOf } from "../chains/prompt.ts";
import {
  consumedViolation,
  consumeLeaves,
  leafEvidence,
  leafSetTotal,
  parseSparkLeafBody,
  parseSparkLeafHeader,
  recordIssuedShares,
  SPARK_LEAF_KIND,
} from "./evidence.ts";
import { sparkPrompt } from "./prompt.ts";
import { loadSparkRuntime } from "./runtime.ts";
import type { SparkRuntime } from "./runtime.ts";

export type SparkModule = {
  readonly vault: VaultHooks;
  readonly handlers: { [M in keyof typeof SPARK_METHODS & MethodName]: Handler<M> };
};

const poolKey = (account: SparkAccountRef): string =>
  `${account.walletId}/${account.groupIndex}/${account.network}`;

/** Cross-realm error-name check: Spark error classes are not kernel classes. */
const approvalRequired = (): KernelError =>
  new KernelError("approval-required", "this outflow needs a matching approval");

/**
 * An approval must bind the destination to the account's own network, so decode under `network`'s
 * parameters only: `bitcoinAddressScript` rejects an address that decodes under the other network
 * rather than retargeting it.
 */
const addressScriptFor = (
  rt: SparkRuntime,
  network: SparkAccountRef["network"],
  address: string,
): Uint8Array => {
  try {
    return rt.bitcoinAddressScript(address, network);
  } catch (error) {
    if (error instanceof KernelError) {
      throw error;
    }
    throw new KernelError("invalid-input", "address: not a decodable Bitcoin address");
  }
};

function isNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

/** Approvals live as long as the unlock: 60 s each, max 8 live per account, gone on lock. */
const APPROVAL_TTL_MS = 60_000;
const APPROVAL_MAX_PER_ACCOUNT = 8;

/**
 * Containment ceiling for SSP-destined transfer packages (WD-085). A swap whose kernel-computed
 * input total — Σ max-ever-recorded prevout over the package's persisted leaf set — is at most this
 * passes without a new approval. Within one vault's lifetime this is a real bound: every issued
 * share's claimed prevout is persisted under `spark-leaf` records (garbage claims can only raise
 * the table), a consumed leaf cannot be re-signed above this ceiling, and a share valid enough to
 * execute must carry the leaf's real value. Residuals: shares minted on another device or before a
 * vault reset are invisible to the table. 20 000 sats is the small-value ceiling documented for the
 * Spark mainnet trial (`docs/spark-mainnet-trial.md`).
 */
export const SPARK_SWAP_UNAPPROVED_MAX_SATS = 20_000;

type DecodedIntent = {
  readonly paymentHash?: Uint8Array;
  readonly invoiceAmountSats?: number;
  readonly addressScript?: Uint8Array;
};

type Approval = {
  readonly intent: SparkApproveIntent;
  readonly deadline: number;
  readonly decoded: DecodedIntent;
  readonly summary: SparkApprovalSummary;
  /** Consumed single-use approvals and cumulative budgets deduped by leaf public key. */
  spentLeaves: Map<string, number>;
  /** A static-deposit refund approval armed for exactly its one co-signing outflow. */
  cosign?: { readonly script: Uint8Array; readonly inputSats: number };
};

/**
 * Kernel-decodes an approve intent into the returned summary plus the matching material.
 * `bitcoinAddressScript` and `decodeBolt11` both reject malformed input — mapped to
 * `invalid-input`.
 */
const decodeIntent = (
  rt: SparkRuntime,
  account: SparkAccountRef,
  intent: SparkApproveIntent,
): { summary: SparkApprovalSummary; decoded: DecodedIntent } => {
  let result: { summary: SparkApprovalSummary; decoded: DecodedIntent };
  switch (intent.kind) {
    case "transfer":
      result = {
        summary: {
          kind: "transfer",
          receivers: intent.receivers.map((receiver) => ({
            identityPublicKey: Uint8Array.from(receiver.identityPublicKey),
            amountSats: receiver.amountSats,
          })),
        },
        decoded: {},
      };
      break;
    case "lightning": {
      const invoice = rt.decodeBolt11(intent.invoice);
      if (invoice.amountMsat === undefined) {
        if (intent.amountSats === undefined) {
          throw new KernelError("invalid-input", "zero-amount invoice requires amountSats");
        }
        result = {
          summary: {
            kind: "lightning",
            paymentHash: Uint8Array.from(invoice.paymentHash),
            invoiceAmountSats: intent.amountSats,
            maxFeeSats: intent.maxFeeSats,
          },
          decoded: { paymentHash: invoice.paymentHash, invoiceAmountSats: intent.amountSats },
        };
      } else {
        if (intent.amountSats !== undefined) {
          throw new KernelError("invalid-input", "amount invoice must not carry amountSats");
        }
        const invoiceAmountSats = Math.ceil(Number(invoice.amountMsat) / 1000);
        result = {
          summary: {
            kind: "lightning",
            paymentHash: Uint8Array.from(invoice.paymentHash),
            invoiceAmountSats,
            maxFeeSats: intent.maxFeeSats,
          },
          decoded: { paymentHash: invoice.paymentHash, invoiceAmountSats },
        };
      }
      break;
    }
    case "exit":
      result = {
        summary: {
          kind: "exit",
          address: intent.address,
          amountSats: intent.amountSats,
          maxFeeSats: intent.maxFeeSats,
        },
        decoded: { addressScript: addressScriptFor(rt, account.network, intent.address) },
      };
      break;
    case "onchain":
      result = {
        summary: {
          kind: "onchain",
          address: intent.address,
          amountSats: intent.amountSats,
          maxFeeSats: intent.maxFeeSats,
        },
        decoded: { addressScript: addressScriptFor(rt, account.network, intent.address) },
      };
      break;
    case "token":
      result = {
        summary: {
          kind: "token",
          tokenIdentifier: Uint8Array.from(intent.tokenIdentifier),
          receivers: intent.receivers.map((receiver) => ({
            ownerPublicKey: Uint8Array.from(receiver.ownerPublicKey),
            amount: receiver.amount,
          })),
        },
        decoded: {},
      };
      break;
  }
  return result;
};

type SparkState = {
  signers: Map<string, SparkSigner>;
  approvals: Map<string, Approval[]>;
  /**
   * TransferId → leaf public key hex → receiver identity key hex, recorded at
   * `spark.prepareTransfer` — the kernel's own copy of the leaf set a later `transfer-package`
   * signature commits to. Session-scoped like the signer's own prepare records: both die on lock.
   */
  prepared: Map<string, Map<string, Map<string, string>>>;
  backendPromise: Promise<SparkCrypto> | undefined;
  runtimePromise: Promise<SparkRuntime> | undefined;
};

/** The memoized runtime chunk; a failed load is not cached, so the next spark call retries. */
const sparkRuntime = async (state: SparkState): Promise<SparkRuntime> => {
  state.runtimePromise ??= (async () => {
    try {
      return await loadSparkRuntime();
    } catch (error) {
      state.runtimePromise = undefined;
      throw error instanceof KernelError
        ? error
        : new KernelError("unavailable", "spark runtime failed to load");
    }
  })();
  return state.runtimePromise;
};

const liveApprovals = (state: SparkState, ctx: KernelContext, key: string): Approval[] => {
  const now = ctx.platform.elapsed();
  const live = (state.approvals.get(key) ?? []).filter((approval) => approval.deadline > now);
  if (live.length === 0) {
    state.approvals.delete(key);
  } else {
    state.approvals.set(key, live);
  }
  return live;
};

/** The memoized backend promise; host KernelErrors (e.g. wasm integrity) pass through. */
const backend = async (state: SparkState, ctx: KernelContext): Promise<SparkCrypto> => {
  state.backendPromise ??= (async () => {
    try {
      return await ctx.platform.backends.spark();
    } catch (error) {
      state.backendPromise = undefined;
      throw error instanceof KernelError
        ? error
        : new KernelError("unavailable", "spark backend failed to load");
    }
  })();
  return state.backendPromise;
};

const disposeAll = (state: SparkState): void => {
  for (const signer of state.signers.values()) {
    signer.dispose();
  }
  state.signers.clear();
  state.approvals.clear();
  state.prepared.clear();
};

const disposeWallet = (state: SparkState, walletId: string): void => {
  for (const [key, signer] of state.signers) {
    if (key.startsWith(`${walletId}/`)) {
      signer.dispose();
      state.signers.delete(key);
    }
  }
  for (const key of state.approvals.keys()) {
    if (key.startsWith(`${walletId}/`)) {
      state.approvals.delete(key);
    }
  }
  for (const key of state.prepared.keys()) {
    if (key.startsWith(`${walletId}/`)) {
      state.prepared.delete(key);
    }
  }
};

/** Unsigned prepared transfers remembered per account — FIFO beyond the cap, fail closed at sign. */
const MAX_PREPARED_TRANSFERS = 256;

/**
 * The poisoned-backend path: the instance is dropped (the host promise is re-requested next call)
 * and every signer is disposed — nonce state held against a corrupted instance cannot be trusted.
 * The call itself reports `unavailable`.
 */
const poison = (state: SparkState): KernelError => {
  state.backendPromise = undefined;
  disposeAll(state);
  return new KernelError("unavailable", "spark backend was disposed after a wasm fault");
};

/** Signer-call error mapping: never include request bytes in the message. */
const mapError = (state: SparkState, error: unknown): KernelError => {
  if (error instanceof KernelError) {
    return error;
  }
  if (isNamed(error, "WasmPoisonedError")) {
    return poison(state);
  }
  if (isNamed(error, "SparkInputError")) {
    return new KernelError("invalid-input", "spark signer rejected the request");
  }
  return new KernelError("integrity", "spark signer call failed");
};

/**
 * The pooled signer for an account, created on first use. The wallet's entropy record must still
 * exist — a deleted wallet's signers are disposed and the call reports `not-found`. Seed and
 * accountKey copies are wiped on every path; `openKeys` slices the account key into its own buffers
 * (verified), so the kernel's copy is safe to wipe once `createSparkSigner` returns.
 */
const signerFor = async (
  state: SparkState,
  ctx: KernelContext,
  account: SparkAccountRef,
  requestSession: string | undefined,
): Promise<SparkSigner> => {
  const { dek } = ctx.session.require(requestSession);
  let record: StoredRecord;
  try {
    record = findSeedWallet(ctx.image, account.walletId);
  } catch (error) {
    if (error instanceof KernelError && error.code === "not-found") {
      disposeWallet(state, account.walletId);
    }
    throw error;
  }
  const existing = state.signers.get(poolKey(account));
  if (existing !== undefined) {
    return existing;
  }
  let accountKey: Uint8Array;
  const rt = await sparkRuntime(state);
  try {
    accountKey = await withWalletSeed(ctx.platform.pbkdf2, dek, record, (seed) =>
      // Upstream defaults: mainnet accounts start at 1, regtest at 0.
      rt.sparkAccountKey(
        seed,
        account.network,
        account.network === "mainnet" ? account.groupIndex + 1 : account.groupIndex,
      ),
    );
  } catch (error) {
    throw mapError(state, error);
  }
  const crypto = await backend(state, ctx);
  try {
    const signer = rt.createSparkSigner({
      crypto,
      accountKey,
      network: account.network,
      random: ctx.platform.random,
      authorize: async (outflow) => authorizeWithCtx(state, ctx, account, outflow),
    });
    state.signers.set(poolKey(account), signer);
    return signer;
  } catch (error) {
    throw mapError(state, error);
  } finally {
    wipe(accountKey);
  }
};

/**
 * The per-signer `authorize`: a `swap` is gated on the kernel's own leaf set and persisted leaf
 * maxima — service-approval pairing, the unapproved ceiling, then an SSP transfer approval for the
 * kernel total. Every other outflow needs a live approval matching it exactly per the E1-b table —
 * single-use kinds consume, lightning/exit spend a cumulative budget deduped by leaf public key.
 */
export const transferCovered = (
  outflow: Extract<SparkOutflow, { kind: "transfer" }>,
  intent: Extract<SparkApproveIntent, { kind: "transfer" }>,
): boolean =>
  outflow.receivers.length > 0 &&
  outflow.receivers.every((receiver) =>
    intent.receivers.some(
      (wanted) =>
        equalBytes(wanted.identityPublicKey, receiver.identityPublicKey) &&
        receiver.amountSats <= wanted.amountSats,
    ),
  );

/** A swap over the unapproved ceiling is covered only by an explicit transfer approval to the SSP. */
export const swapCovered = (
  totalSats: number,
  intent: Extract<SparkApproveIntent, { kind: "transfer" }>,
  sspIdentityPublicKey: Uint8Array,
): boolean =>
  intent.receivers.some(
    (receiver) =>
      equalBytes(receiver.identityPublicKey, sspIdentityPublicKey) &&
      totalSats <= receiver.amountSats,
  );

/**
 * The leaf set a `swap` outflow's package commits to — the kernel's own record keyed by transferId.
 * `undefined` means the kernel never saw the prepare; a swap it cannot see the leaf set of has no
 * bound and fails closed.
 */
const swapLeafSet = (
  state: SparkState,
  key: string,
  transferId: string,
): ReadonlyMap<string, string> | undefined => state.prepared.get(key)?.get(transferId);

/**
 * The budget a lightning or exit approval already charged: invoice (or exit) amount plus the
 * declared max fee — the ceiling the user verified for consuming the approval's spent leaves.
 */
const serviceBudget = (approval: Approval): number | undefined => {
  if (approval.intent.kind === "lightning") {
    const invoice = approval.decoded.invoiceAmountSats;
    return invoice === undefined ? undefined : invoice + approval.intent.maxFeeSats;
  }
  if (approval.intent.kind === "exit") {
    return approval.intent.amountSats + approval.intent.maxFeeSats;
  }
  return undefined;
};

/**
 * The recorded value charged to a service approval: Σ over `spentLeaves` of the larger of the
 * persisted `max` and the claim recorded at charge time. Because leaf records only grow, a leaf
 * charged on a caller-claimed low prevout re-prices the moment a real share raises its record —
 * which any executable package needs — so this is the cumulative bound on what the approval can
 * route, not a per-package figure.
 */
const chargedTotal = (image: VaultImage, dek: Secret, key: string, approval: Approval): number => {
  let total = 0;
  for (const [pubkeyHex, claimed] of approval.spentLeaves) {
    total += Math.max(leafEvidence(image, dek, key, pubkeyHex)?.max ?? 0, claimed);
  }
  return total;
};

/**
 * Service-approval pairing (post-#129 second `swap` event): a swap whose whole prepared leaf set
 * sits inside a live lightning/exit approval's spent-leaf set is covered by that approval when the
 * cumulative recorded value charged to it still fits its budget. The leaf set is fixed by the
 * key-tweak package and the leaf values by the persisted records, so an attacker can at most route
 * value the user already approved spending: charging is cumulative on claims, pairing is cumulative
 * on recorded maxima, and splitting the outflow across packages cannot multiply the budget.
 */
const servicePair = (
  ctx: KernelContext,
  dek: Secret,
  key: string,
  leafSet: ReadonlyMap<string, string>,
  live: ReadonlyArray<Approval>,
): Approval | undefined =>
  live.find((approval) => {
    const budget = serviceBudget(approval);
    return (
      budget !== undefined &&
      [...leafSet.keys()].every((pubkeyHex) => approval.spentLeaves.has(pubkeyHex)) &&
      chargedTotal(ctx.image, dek, key, approval) <= budget
    );
  });

/**
 * The outcome of the kernel-side swap gate; `approvable` names the live approval that covers it.
 * `limit` is the Σ recorded max the verdict authorizes the package to move — the paired approval's
 * budget, the unapproved ceiling, or the SSP-approved amount.
 */
type SwapVerdict =
  | { readonly verdict: "in-bound"; readonly limit: number }
  | {
      readonly verdict: "paired" | "approvable";
      readonly approval: Approval;
      readonly limit: number;
    }
  | { readonly verdict: "blocked" };

/**
 * The WD-085 swap rule computed entirely from kernel records: pairing against live service
 * approvals first, then the unapproved ceiling, then a transfer approval to the bound SSP identity
 * covering the kernel total. `outflow.totalSats` is never consulted.
 */
const gateSwap = (
  ctx: KernelContext,
  rt: SparkRuntime,
  account: SparkAccountRef,
  dek: Secret,
  leafSet: ReadonlyMap<string, string>,
  live: ReadonlyArray<Approval>,
): SwapVerdict => {
  const key = poolKey(account);
  const total = leafSetTotal(ctx.image, dek, key, [...leafSet.keys()]);
  const paired = servicePair(ctx, dek, key, leafSet, live);
  if (paired !== undefined) {
    return { verdict: "paired", approval: paired, limit: serviceBudget(paired) ?? 0 };
  }
  if (total <= SPARK_SWAP_UNAPPROVED_MAX_SATS) {
    return { verdict: "in-bound", limit: SPARK_SWAP_UNAPPROVED_MAX_SATS };
  }
  const sspIdentityPublicKey = rt.sparkNetworkConfig(account.network).ssp.identityPublicKey;
  const approval = live.find(
    (candidate) =>
      candidate.intent.kind === "transfer" &&
      swapCovered(total, candidate.intent, sspIdentityPublicKey),
  );
  if (approval === undefined || approval.intent.kind !== "transfer") {
    return { verdict: "blocked" };
  }
  const limit = approval.intent.receivers.find((receiver) =>
    equalBytes(receiver.identityPublicKey, sspIdentityPublicKey),
  )?.amountSats;
  return { verdict: "approvable", approval, limit: limit ?? 0 };
};

/**
 * The pre-forwarding gate for a `transfer-package` signature. An all-SSP leaf set runs the swap
 * rule — which also catches the pinned 0.5.2 suppression case, where the signer emits no outflow at
 * all; any other leaf set must be covered by one live transfer approval whose per-receiver amounts
 * bound the kernel's Σ max-prevout for that receiver's leaves. Checks only — the signer's own
 * `authorize` still runs and consumes the approval; the swap verdict is returned so the caller can
 * retire the approval itself when the signer suppressed the event (0.5.2) and never consumed it.
 */
const gateTransferPackage = (
  state: SparkState,
  ctx: KernelContext,
  rt: SparkRuntime,
  account: SparkAccountRef,
  dek: Secret,
  leafSet: ReadonlyMap<string, string>,
): { bound: ReadonlyMap<string, number>; verdict?: SwapVerdict | undefined } => {
  const key = poolKey(account);
  const sspHex = bytesToHex(rt.sparkNetworkConfig(account.network).ssp.identityPublicKey);
  const live = liveApprovals(state, ctx, key);
  if ([...leafSet.values()].every((receiver) => receiver === sspHex)) {
    const verdict = gateSwap(ctx, rt, account, dek, leafSet, live);
    if (verdict.verdict === "blocked") {
      throw approvalRequired();
    }
    return { bound: new Map([[sspHex, verdict.limit]]), verdict };
  }
  const totals = new Map<string, number>();
  for (const [pubkeyHex, receiverHex] of leafSet) {
    const max = leafEvidence(ctx.image, dek, key, pubkeyHex)?.max ?? 0;
    totals.set(receiverHex, (totals.get(receiverHex) ?? 0) + max);
  }
  const covered = live.find((approval) => {
    if (approval.intent.kind !== "transfer") {
      return false;
    }
    const { receivers } = approval.intent;
    return [...totals].every(([receiverHex, total]) =>
      receivers.some(
        (receiver) =>
          bytesToHex(receiver.identityPublicKey) === receiverHex && total <= receiver.amountSats,
      ),
    );
  });
  if (covered === undefined || covered.intent.kind !== "transfer") {
    throw approvalRequired();
  }
  const bound = new Map<string, number>();
  for (const receiverHex of totals.keys()) {
    const receiver = covered.intent.receivers.find(
      (candidate) => bytesToHex(candidate.identityPublicKey) === receiverHex,
    );
    bound.set(receiverHex, receiver?.amountSats ?? 0);
  }
  return { bound };
};

/**
 * Re-checks, on the image of a CAS retry, that the leaf maxima the package was authorized against
 * still hold: a share another kernel instance minted in between can only have raised the records,
 * so a receiver total that now exceeds its bound means the signature would commit to more than the
 * approval covered — withhold it.
 */
const packageTotalsWithin = (
  ctx: KernelContext,
  dek: Secret,
  key: string,
  leafSet: ReadonlyMap<string, string>,
  bound: ReadonlyMap<string, number>,
): void => {
  const totals = new Map<string, number>();
  for (const [pubkeyHex, receiverHex] of leafSet) {
    const max = leafEvidence(ctx.image, dek, key, pubkeyHex)?.max ?? 0;
    totals.set(receiverHex, (totals.get(receiverHex) ?? 0) + max);
  }
  for (const [receiverHex, total] of totals) {
    if (total > (bound.get(receiverHex) ?? 0)) {
      throw approvalRequired();
    }
  }
};

const lightningCovered = async (
  state: SparkState,
  rt: SparkRuntime,
  key: string,
  network: SparkAccountRef["network"],
  outflow: Extract<SparkOutflow, { kind: "lightning" }>,
  approval: Approval,
  intent: Extract<SparkApproveIntent, { kind: "lightning" }>,
): Promise<boolean> => {
  const signer = state.signers.get(key);
  const { paymentHash } = approval.decoded;
  const budget = approval.decoded.invoiceAmountSats;
  if (signer === undefined || paymentHash === undefined || budget === undefined) {
    return false;
  }
  const expected = rt.lightningSendHtlcScript({
    paymentHash,
    sspIdentityPublicKey: rt.sparkNetworkConfig(network).ssp.identityPublicKey,
    identityPublicKey: await signer.identityPublicKey(),
  });
  if (!equalBytes(expected, outflow.htlcOutputScript)) {
    return false;
  }
  const fresh = outflow.leaves.filter(
    (leaf) => !approval.spentLeaves.has(bytesToHex(leaf.publicKey)),
  );
  const total =
    fresh.reduce((sum, leaf) => sum + leaf.amountSats, 0) +
    [...approval.spentLeaves.values()].reduce((sum, v) => sum + v, 0);
  if (total > budget + intent.maxFeeSats) {
    return false;
  }
  for (const leaf of fresh) {
    approval.spentLeaves.set(bytesToHex(leaf.publicKey), leaf.amountSats);
  }
  return true;
};

const exitCovered = (
  outflow: Extract<SparkOutflow, { kind: "exit" }>,
  approval: Approval,
  intent: Extract<SparkApproveIntent, { kind: "exit" }>,
): boolean => {
  const { addressScript } = approval.decoded;
  if (addressScript === undefined) {
    return false;
  }
  const pays = outflow.exitOutputs.some(
    (output) => equalBytes(output.script, addressScript) && output.amountSats >= intent.amountSats,
  );
  if (!pays) {
    return false;
  }
  const fresh = outflow.leaves.filter(
    (leaf) => !approval.spentLeaves.has(bytesToHex(leaf.publicKey)),
  );
  const total =
    fresh.reduce((sum, leaf) => sum + leaf.amountSats, 0) +
    [...approval.spentLeaves.values()].reduce((sum, v) => sum + v, 0);
  if (total > intent.amountSats + intent.maxFeeSats) {
    return false;
  }
  for (const leaf of fresh) {
    approval.spentLeaves.set(bytesToHex(leaf.publicKey), leaf.amountSats);
  }
  return true;
};

const onchainCovered = (
  rt: SparkRuntime,
  outflow: Extract<SparkOutflow, { kind: "onchain" }>,
  approval: Approval,
  intent: Extract<SparkApproveIntent, { kind: "onchain" }>,
): boolean => {
  const { addressScript } = approval.decoded;
  if (addressScript === undefined || approval.cosign !== undefined) {
    return false;
  }
  let paidSats = 0;
  const every = outflow.outputs.every((output) => {
    if (equalBytes(output.script, rt.EPHEMERAL_ANCHOR_SCRIPT)) {
      return true;
    }
    if (!equalBytes(output.script, addressScript)) {
      return false;
    }
    paidSats += output.amountSats;
    return true;
  });
  if (!every || paidSats < intent.amountSats) {
    return false;
  }
  const fee = outflow.inputSats - outflow.totalSats;
  return fee <= intent.maxFeeSats;
};

/**
 * Token outflows are compared per receiver: non-self outputs are summed by owner and each sum must
 * stay within that owner's summed approval, so one approval never covers several outputs.
 */
export const tokenOutputsCovered = (
  outputs: Extract<SparkOutflow, { kind: "token" }>["outputs"],
  identity: Uint8Array,
  intent: Extract<SparkApproveIntent, { kind: "token" }>,
): boolean => {
  if (outputs.length === 0) {
    return false;
  }
  const approved = new Map<string, bigint>();
  for (const receiver of intent.receivers) {
    const owner = bytesToHex(receiver.ownerPublicKey);
    approved.set(owner, (approved.get(owner) ?? 0n) + BigInt(receiver.amount));
  }
  const spent = new Map<string, bigint>();
  for (const output of outputs) {
    if (equalBytes(output.ownerPublicKey, identity)) {
      continue;
    }
    if (!equalBytes(output.tokenIdentifier, intent.tokenIdentifier)) {
      return false;
    }
    const owner = bytesToHex(output.ownerPublicKey);
    spent.set(owner, (spent.get(owner) ?? 0n) + output.amount);
  }
  return [...spent].every(([owner, amount]) => amount <= (approved.get(owner) ?? -1n));
};

const tokenCovered = async (
  state: SparkState,
  key: string,
  outflow: Extract<SparkOutflow, { kind: "token" }>,
  intent: Extract<SparkApproveIntent, { kind: "token" }>,
): Promise<boolean> => {
  const signer = state.signers.get(key);
  return (
    signer !== undefined &&
    tokenOutputsCovered(outflow.outputs, await signer.identityPublicKey(), intent)
  );
};

const armedCosignCovered = async (
  state: SparkState,
  key: string,
  outflow: Extract<SparkOutflow, { kind: "lightning" }>,
  approval: Approval,
): Promise<boolean> => {
  const { cosign } = approval;
  const signer = state.signers.get(key);
  if (cosign === undefined || signer === undefined || outflow.leaves.length !== 1) {
    return false;
  }
  const [leaf] = outflow.leaves;
  const [staticDepositKey] = await signer.publicKeys([{ type: "static-deposit", index: 0 }]);
  return (
    leaf !== undefined &&
    staticDepositKey !== undefined &&
    equalBytes(leaf.publicKey, staticDepositKey) &&
    leaf.amountSats === cosign.inputSats &&
    equalBytes(outflow.htlcOutputScript, cosign.script)
  );
};

const authorizeWithCtx = async (
  state: SparkState,
  ctx: KernelContext,
  account: SparkAccountRef,
  outflow: SparkOutflow,
): Promise<void> => {
  const rt = await sparkRuntime(state);
  const key = poolKey(account);
  const live = liveApprovals(state, ctx, key);
  if (outflow.kind === "swap") {
    /* The bound comes from the kernel's own leaf set and persisted per-leaf maxima — the
       signer-reported `totalSats` is advisory and never consulted. */
    const leafSet = swapLeafSet(state, key, outflow.transferId);
    if (leafSet === undefined) {
      throw approvalRequired();
    }
    const verdict = gateSwap(ctx, rt, account, ctx.session.current().dek, leafSet, live);
    if (verdict.verdict === "blocked") {
      throw approvalRequired();
    }
    if (verdict.verdict === "approvable") {
      live.splice(live.indexOf(verdict.approval), 1);
    }
    return;
  }
  if (outflow.kind === "lightning") {
    for (const approval of live) {
      if (approval.cosign === undefined) {
        continue;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- candidates short-circuit in order
      if (await armedCosignCovered(state, key, outflow, approval)) {
        live.splice(live.indexOf(approval), 1);
        return;
      }
    }
  }
  for (const approval of live) {
    const { intent } = approval;
    const covered =
      outflow.kind === "transfer" && intent.kind === "transfer"
        ? transferCovered(outflow, intent)
        : outflow.kind === "lightning" && intent.kind === "lightning"
          ? // oxlint-disable-next-line eslint/no-await-in-loop -- candidates short-circuit in order
            await lightningCovered(state, rt, key, account.network, outflow, approval, intent)
          : outflow.kind === "exit" && intent.kind === "exit"
            ? exitCovered(outflow, approval, intent)
            : outflow.kind === "onchain" && intent.kind === "onchain"
              ? onchainCovered(rt, outflow, approval, intent)
              : outflow.kind === "token" && intent.kind === "token"
                ? // oxlint-disable-next-line eslint/no-await-in-loop -- candidates short-circuit in order
                  await tokenCovered(state, key, outflow, intent)
                : false;
    if (covered) {
      if (outflow.kind === "onchain" && outflow.source === "static-deposit-refund") {
        const script = approval.decoded.addressScript;
        if (script === undefined) {
          throw new KernelError("integrity", "covered onchain approval has no address script");
        }
        approval.cosign = { script: Uint8Array.from(script), inputSats: outflow.inputSats };
        return;
      }
      // A lightning or exit approval is a budget the send may spend over several signing calls
      // (spentLeaves) until it expires; every other approval covers exactly one outflow.
      if (intent.kind !== "lightning" && intent.kind !== "exit") {
        live.splice(live.indexOf(approval), 1);
      }
      return;
    }
  }
  throw approvalRequired();
};

const call = async <T>(
  state: SparkState,
  ctx: KernelContext,
  account: SparkAccountRef,
  requestSession: string | undefined,
  run: (signer: SparkSigner) => Promise<T>,
): Promise<T> => {
  const signer = await signerFor(state, ctx, account, requestSession);
  try {
    return await run(signer);
  } catch (error) {
    throw mapError(state, error);
  }
};

/** Every job's key resolved to its compressed signing public key, in job order. */
const jobPublicKeys = async (
  signer: SparkSigner,
  jobs: ReadonlyArray<FrostSignJob>,
): Promise<ReadonlyArray<Uint8Array>> => {
  const leaf: Array<{ index: number; key: SparkLeafKey }> = [];
  const received: Array<{ index: number; ciphertext: Uint8Array }> = [];
  for (const [index, job] of jobs.entries()) {
    if (job.key.type === "received") {
      received.push({ index, ciphertext: job.key.ciphertext });
    } else {
      leaf.push({ index, key: job.key });
    }
  }
  const resolved = new Map<number, Uint8Array>();
  const leafKeys = await signer.publicKeys(leaf.map((entry) => entry.key));
  for (const [i, pubkey] of leafKeys.entries()) {
    resolved.set(leaf[i]?.index ?? -1, pubkey);
  }
  const receivedKeys = await signer.receivedPublicKeys(received.map((entry) => entry.ciphertext));
  for (const [i, pubkey] of receivedKeys.entries()) {
    resolved.set(received[i]?.index ?? -1, pubkey);
  }
  return jobs.map((_, index) => {
    const pubkey = resolved.get(index);
    if (pubkey === undefined) {
      throw new KernelError("integrity", "spark signer returned fewer public keys than requested");
    }
    return pubkey;
  });
};

const sparkApprove = async (
  state: SparkState,
  ctx: KernelContext,
  params: Parameters<Handler<"spark.approve">>[1],
  session: string | undefined,
  consent?: Consent,
) => {
  const { dek } = ctx.session.require(session);
  findSeedWallet(ctx.image, params.account.walletId);
  const key = poolKey(params.account);
  if (liveApprovals(state, ctx, key).length >= APPROVAL_MAX_PER_ACCOUNT) {
    throw new KernelError("invalid-input", "approval cap reached for this account");
  }
  // Decode first: the verification prompt shows the kernel's own reading of the intent. The
  // factor gates registration — a wrong verify registers nothing.
  const { summary, decoded } = decodeIntent(
    await sparkRuntime(state),
    params.account,
    params.intent,
  );
  /* A keystore host shows this prompt, so it is rendered and bounded before the factor check: an
     approval with enough receivers to overflow the dialog counts as blind. Hosts without a
     keystore show no kernel text and keep the lazy render. */
  const { keystore } = ctx.platform;
  const shown =
    keystore === undefined
      ? undefined
      : boundPrompt(
          promptLocale(keystore.locale),
          rowsOf(sparkPrompt(promptLocale(keystore.locale), summary)),
          PROMPT_BOUNDS[keystore.platform],
        );
  if (shown?.oversize === true && !policyEnabled(ctx.image, dek, BLIND_SIGNING)) {
    throw new KernelError("blind-signing-disabled", "blind signing is turned off for this vault");
  }
  const locale = promptLocale(ctx.platform.keystore?.locale ?? "en");
  if (consent !== undefined) {
    await consent.ask({
      method: "spark.approve",
      network: params.account.network,
      walletId: params.account.walletId,
      ...promptText(sparkPrompt(promptLocale(consent.locale), summary)),
    });
  }
  await verifyFactor(ctx, params.verify, dek, () =>
    shown === undefined ? sparkPrompt(locale, summary) : shown.prompt,
  );
  consent?.check();
  // Re-check after the prompt: the session may have ended and approvals may have expired or
  // been added meanwhile.
  ctx.session.require(session);
  const live = liveApprovals(state, ctx, key);
  if (live.length >= APPROVAL_MAX_PER_ACCOUNT) {
    throw new KernelError("invalid-input", "approval cap reached for this account");
  }
  live.push({
    intent: params.intent,
    deadline: ctx.platform.elapsed() + APPROVAL_TTL_MS,
    decoded,
    summary,
    spentLeaves: new Map(),
  });
  state.approvals.set(key, live);
  return summary;
};

export function createSparkModule(): SparkModule {
  const state: SparkState = {
    signers: new Map(),
    approvals: new Map(),
    prepared: new Map(),
    backendPromise: undefined,
    runtimePromise: undefined,
  };

  const vault: VaultHooks = {
    ownsRecord: (kind) => kind === SPARK_LEAF_KIND,
    claimUnlocked: (records) => {
      const unclaimed: OpenedRecord[] = [];
      for (const record of records) {
        if (record.kind !== SPARK_LEAF_KIND) {
          unclaimed.push(record);
          continue;
        }
        try {
          parseSparkLeafBody(record.plaintext);
        } finally {
          wipe(record.plaintext);
        }
      }
      return unclaimed;
    },
    forget: () => undefined,
    lock: () => {
      disposeAll(state);
    },
    walletDeleteOps: (image, walletId, cause) => {
      // The entropy record's removal is committed by the core; the live signers die here. A later
      // call would catch the missing record anyway — this keeps no secret state past the delete.
      disposeWallet(state, walletId);
      // A card import keeps the same walletId: the leaf evidence stays valid and survives.
      if (cause === "card-import") {
        return [];
      }
      return image.records
        .filter((record) => record.kind === SPARK_LEAF_KIND && record.id.startsWith(`${walletId}/`))
        .map((record) => ({ op: "delete-record", kind: record.kind, id: record.id }) as const);
    },
    parseHeader: (record) => {
      parseSparkLeafHeader(record);
    },
  };

  const handlers: { [M in keyof typeof SPARK_METHODS & MethodName]: Handler<M> } = {
    "spark.identityPublicKey": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) => signer.identityPublicKey()),
    "spark.publicKeys": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) => signer.publicKeys(params.keys)),
    "spark.receivedPublicKeys": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.receivedPublicKeys(params.ciphertexts),
      ),
    "spark.newCommitments": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.newCommitments(params.count),
      ),
    "spark.signFrost": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) => {
        const { dek } = ctx.session.require(session);
        const account = poolKey(params.account);
        const pubkeys = await jobPublicKeys(signer, params.jobs);
        const claims = new Map<string, number | undefined>();
        for (const [index, job] of params.jobs.entries()) {
          const pubkey = pubkeys[index];
          if (pubkey === undefined) {
            throw new KernelError("integrity", "spark signer returned fewer keys than jobs");
          }
          const pubkeyHex = bytesToHex(pubkey);
          const claimed = job.target.prevouts[job.target.inputIndex]?.amount;
          /* A consumed leaf's share may claim at most the max recorded when the consuming
             package signed: that recorded max is what the package's authorization accounted for,
             and a valid share carries the leaf's real value, so a higher claim is always the
             re-pairing path. An honest resend or renewal re-signs the same prevout and passes.
             The same check re-runs on the committed image inside recordIssuedShares — a
             concurrent consumption from another kernel instance surfaces there as a conflict. */
          if (consumedViolation(leafEvidence(ctx.image, dek, account, pubkeyHex), claimed)) {
            throw approvalRequired();
          }
          claims.set(
            pubkeyHex,
            claimed === undefined
              ? claims.get(pubkeyHex)
              : Math.max(claims.get(pubkeyHex) ?? 0, claimed),
          );
        }
        const shares = await signer.signFrost(params.jobs);
        await recordIssuedShares(ctx, dek, account, claims);
        return shares;
      }),
    "spark.aggregateFrost": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.aggregateFrost(params.jobs),
      ),
    "spark.signIdentity": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) => {
        const { statement } = params;
        if (statement.kind !== "transfer-package") {
          return signer.signIdentity(statement);
        }
        const key = poolKey(params.account);
        const leafSet = swapLeafSet(state, key, statement.transferId);
        if (leafSet === undefined) {
          throw new KernelError("integrity", "transfer package has no recorded leaf set");
        }
        const { dek } = ctx.session.require(session);
        const gate = gateTransferPackage(
          state,
          ctx,
          await sparkRuntime(state),
          params.account,
          dek,
          leafSet,
        );
        const signature = await signer.signIdentity(statement);
        /* A swap the signer suppressed (0.5.2) reached no `authorize`, so the approval it was
           matched against is still live — retire it here; when the signer did emit the event its
           authorize already spliced the same approval and this is a no-op. */
        if (gate.verdict?.verdict === "approvable") {
          const live = liveApprovals(state, ctx, key);
          const index = live.indexOf(gate.verdict.approval);
          if (index !== -1) {
            live.splice(index, 1);
          }
        }
        /* Re-checking the bound inside the CAS build closes the cross-instance window: a share
           another kernel minted between the gate above and this commit can only have raised the
           recorded maxima, and a total that no longer fits withholds the signature. A paired
           package additionally re-checks the approval's cumulative charged total — a foreign
           share raising a sibling leaf past the budget revokes the pairing. */
        await consumeLeaves(ctx, dek, key, [...leafSet.keys()], () => {
          packageTotalsWithin(ctx, dek, key, leafSet, gate.bound);
          const { verdict } = gate;
          if (
            verdict?.verdict === "paired" &&
            chargedTotal(ctx.image, dek, key, verdict.approval) >
              (serviceBudget(verdict.approval) ?? 0)
          ) {
            throw approvalRequired();
          }
        });
        state.prepared.get(key)?.delete(statement.transferId);
        return signature;
      }),
    "spark.signKeySpend": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.signKeySpend(params.key, params.target),
      ),
    "spark.signHtlcTimeout": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.signHtlcTimeout(params.request),
      ),
    "spark.prepareTransfer": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) => {
        /* A re-prepare under the same transferId drops its stale leaf set up front — a failed
           prepare then fails closed at sign instead of pairing the old set with a new package. */
        const account = poolKey(params.account);
        state.prepared.get(account)?.delete(params.request.transferId);
        const prepared = await signer.prepareTransfer(params.request);
        const pubkeys = await signer.publicKeys(params.request.leaves.map((leaf) => leaf.key));
        const leafSet = new Map(
          params.request.leaves.map((leaf, index) => {
            const pubkey = pubkeys[index];
            if (pubkey === undefined) {
              throw new KernelError("integrity", "spark signer returned fewer keys than leaves");
            }
            return [bytesToHex(pubkey), bytesToHex(leaf.receiverIdentityPublicKey)] as const;
          }),
        );
        /* The kernel's leaf set is keyed by signing pubkey while the package is keyed by leaf:
           two entries resolving to one key would total once here and twice at the SO — fail
           closed instead of counting silently. */
        if (leafSet.size !== params.request.leaves.length) {
          throw new KernelError(
            "invalid-input",
            "transfer package lists the same signing key twice",
          );
        }
        let pending = state.prepared.get(account);
        if (pending === undefined) {
          pending = new Map();
          state.prepared.set(account, pending);
        }
        pending.set(params.request.transferId, leafSet);
        if (pending.size > MAX_PREPARED_TRANSFERS) {
          pending.delete(pending.keys().next().value ?? "");
        }
        return prepared;
      }),
    "spark.prepareClaim": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.prepareClaim(params.request),
      ),
    "spark.prepareLightningReceive": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) => signer.prepareLightningReceive()),
    "spark.claimStaticDeposit": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.claimStaticDeposit(params.request),
      ),
    "spark.approve": async (ctx, params, session, consent) =>
      sparkApprove(state, ctx, params, session, consent),
  };

  return { vault, handlers };
}

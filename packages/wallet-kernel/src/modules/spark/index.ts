import { equalBytes } from "@noble/ciphers/utils.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { SparkCrypto } from "@qntx/spark/crypto";
import type { SparkOutflow, SparkSigner } from "@qntx/spark/signer";
import type {
  MethodName,
  SparkAccountRef,
  SparkApprovalSummary,
  SparkApproveIntent,
  SPARK_METHODS,
} from "@qntx/wallet/protocol";

import type { Handler, KernelContext, VaultHooks } from "../../commands/context.ts";
import { withWalletSeed } from "../../commands/vault.ts";
import { KernelError } from "../../errors.ts";
import { PROMPT_BOUNDS, promptLocale } from "../../prompts.ts";
import { wipe } from "../../secret/secret.ts";
import { BLIND_SIGNING, policyEnabled } from "../../vault/policy.ts";
import type { StoredRecord } from "../../vault/store.ts";
import { findSeedWallet, verifyFactor } from "../../vault/vault.ts";
/**
 * The spark module: the SparkSigner pool and every spark.* command. The module keeps no records —
 * signers are derived lazily per walletId/groupIndex/network from the wallet's entropy record and
 * live only while unlocked. The SparkCrypto backend is injected by the host (backends.spark) and
 * loaded on first use only, so a nostr-only session never touches wasm; a WasmPoisonedError drops
 * the instance and every signer built on it, and the next call reloads.
 */
import { boundPrompt, rowsOf } from "../chains/prompt.ts";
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
 * Containment ceiling for signer-classified `swap` outflows (WD-085). A swap whose signer-reported
 * input total is at most this passes without a new approval. This is a budget control, not an
 * executable-amount bound: `totalSats` derives from refund shares recorded before signing, the V2
 * package signature does not bind the refund jobs, and under `@qntx/spark` 0.5.2 all-SSP packages
 * of service-authorized leaves emit no outflow at all. 20 000 sats is the small-value ceiling
 * documented for the Spark mainnet trial (`docs/spark-mainnet-trial.md`).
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
};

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
 * The per-signer `authorize`: an in-bound `swap` is the documented SSP containment exception; an
 * over-bound swap needs a normal transfer approval to the bound SSP identity for its whole reported
 * input total. Every other outflow needs a live approval matching it exactly per the E1-b table —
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
  outflow: Extract<SparkOutflow, { kind: "swap" }>,
  intent: Extract<SparkApproveIntent, { kind: "transfer" }>,
  sspIdentityPublicKey: Uint8Array,
): boolean =>
  intent.receivers.some(
    (receiver) =>
      equalBytes(receiver.identityPublicKey, sspIdentityPublicKey) &&
      outflow.totalSats <= receiver.amountSats,
  );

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
    if (outflow.totalSats <= SPARK_SWAP_UNAPPROVED_MAX_SATS) {
      return;
    }
    const sspIdentityPublicKey = rt.sparkNetworkConfig(account.network).ssp.identityPublicKey;
    for (const approval of live) {
      if (
        approval.intent.kind === "transfer" &&
        swapCovered(outflow, approval.intent, sspIdentityPublicKey)
      ) {
        live.splice(live.indexOf(approval), 1);
        return;
      }
    }
    throw approvalRequired();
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

const sparkApprove = async (
  state: SparkState,
  ctx: KernelContext,
  params: Parameters<Handler<"spark.approve">>[1],
  session: string | undefined,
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
  await verifyFactor(ctx, params.verify, dek, () =>
    shown === undefined ? sparkPrompt(locale, summary) : shown.prompt,
  );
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
    backendPromise: undefined,
    runtimePromise: undefined,
  };

  const vault: VaultHooks = {
    ownsRecord: () => false,
    claimUnlocked: (records) => records,
    forget: () => undefined,
    lock: () => {
      disposeAll(state);
    },
    walletDeleteOps: (_image, walletId) => {
      // The entropy record's removal is committed by the core; the live signers die here. A later
      // call would catch the missing record anyway — this keeps no secret state past the delete.
      disposeWallet(state, walletId);
      return [];
    },
    parseHeader: () => undefined,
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
      call(state, ctx, params.account, session, async (signer) => signer.signFrost(params.jobs)),
    "spark.aggregateFrost": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.aggregateFrost(params.jobs),
      ),
    "spark.signIdentity": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.signIdentity(params.statement),
      ),
    "spark.signKeySpend": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.signKeySpend(params.key, params.target),
      ),
    "spark.signHtlcTimeout": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.signHtlcTimeout(params.request),
      ),
    "spark.prepareTransfer": async (ctx, params, session) =>
      call(state, ctx, params.account, session, async (signer) =>
        signer.prepareTransfer(params.request),
      ),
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
    "spark.approve": async (ctx, params, session) => sparkApprove(state, ctx, params, session),
  };

  return { vault, handlers };
}

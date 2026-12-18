import { secp256k1 } from "@noble/curves/secp256k1.js";
/**
 * Spark approval binding, driven through the real kernel handlers: `spark.approve` registers a
 * verified intent, then the pooled signer must find a matching live approval before
 * `spark.signFrost`/`spark.signKeySpend` produce anything. The budget (invoice amount + max fee),
 * the destination (the HTLC refund script's payment hash and SSP, the coop-exit payout, the onchain
 * outputs and fee) and the 60 s approval TTL on the monotonic clock are kernel-side checks. The
 * injected SparkCrypto is a stub with the right abiVersion and fabricated FROST material, so
 * everything between the wire validator and the backend — outflow derivation, approval matching —
 * is the real code path. The BOLT11 fixtures are signature-valid regtest invoices produced by
 * encodeTestBolt11 (packages/wallet-engine/tests/support/bolt11.ts); decodeBolt11 verifies their
 * signatures.
 */
import { concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { p2tr, p2wpkh } from "@scure/btc-signer/payment.js";
import { Transaction } from "@scure/btc-signer/transaction.js";
import { describe, expect, it } from "vite-plus/test";

import { nobleBackend } from "@qntx/nostr";
import type { SparkCrypto } from "@qntx/spark/crypto";
import {
  decodeBolt11,
  EPHEMERAL_ANCHOR_SCRIPT,
  lightningSendHtlcScript,
  sparkNetworkConfig,
} from "@qntx/spark/signer";
import type { ProtocolValue } from "@qntx/wallet/protocol";

import { KernelError } from "../src/errors.ts";
import { SPARK_SWAP_UNAPPROVED_MAX_SATS } from "../src/modules/spark/index.ts";
import type { KeystorePrompt } from "../src/platform.ts";
import { codePoints, PROMPT_BOUNDS, PROMPT_TABLES } from "../src/prompts.ts";
import { createMemoryStore } from "../src/vault/memory.ts";
import type { RecordStore } from "../src/vault/store.ts";
import { createHarness } from "./harness.ts";
import type { Harness, KernelResponse } from "./harness.ts";
import { fakeKeystore } from "./keystore.ts";
import type { FakeKeystore, KeystoreCall } from "./keystore.ts";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const DEVICE = { kind: "device" } as const;
const HARDWARE = { kind: "hardware" } as const;
const REGTEST = { bech32: "bcrt", pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef } as const;

const pubkey = (fill: number): Uint8Array =>
  secp256k1.getPublicKey(new Uint8Array(32).fill(fill), true);
const xonly = (fill: number): Uint8Array => pubkey(fill).slice(1);

/**
 * A P2TR script to stand in for a leaf/connector prevout — contents are irrelevant to outflow
 * matching.
 */
const LEAF_SCRIPT = p2tr(xonly(0x21)).script;
const FOREIGN_SCRIPT = p2tr(xonly(0x22)).script;

const destination = (fill: number): { address: string; script: Uint8Array } => {
  const payment = p2wpkh(pubkey(fill), REGTEST);
  if (payment.address === undefined) {
    throw new Error("p2wpkh produced no address");
  }
  return { address: payment.address, script: payment.script };
};
const APPROVED = destination(0x31);
const OTHER = destination(0x32);

/** 5000 sat regtest invoice, payment hash 32×0x0b (encodeTestBolt11, secretKey 32×00‖07, ts 1.7e9). */
const INVOICE =
  "lnbcrt50000000p1pj48ugqpp5pv9skzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skzctpv9ssp5qgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqdqzwvnp4qfwtmurydewmf64rnrektuh20g8r6svm0cpnpcuuay4ammw2cnumczz82a77n2yre89s5n42rhk9ptl5etcrjqrqz3xcvwlq0t04c4szxvuvvwqc70exd4h7s6x42p77wnjljfncfd4nhz2vxmdnk386rc7qprzg0tw";
/** Zero-amount regtest invoice, payment hash 32×0x0c (same generator and key). */
const ZERO_INVOICE =
  "lnbcrt1pj48ugqpp5psxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqsp5qgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqdqzwvnp4qfwtmurydewmf64rnrektuh20g8r6svm0cpnpcuuay4ammw2cnumcxazknz2cuz74swc6vsttfhhp9m5z6k66u3y3pm2f4up3jx9aasz33v4q2kx7r69dv9egwxgedqhplzv6n649a2t9jh0phzgak9qpafqpz8anf9";
/** 30 000 sat regtest invoice, payment hash 32×0x0e (same generator and key) — above the ceiling. */
const BIG_INVOICE =
  "lnbcrt300000000p1pj48ugqpp5pc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qsp5qgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqdq8w3jhxaqnp4qfwtmurydewmf64rnrektuh20g8r6svm0cpnpcuuay4ammw2cnumcudrkhggwuvcysexwd5emsshl3enfjaqtmrppydhpfa2pknk7du398zqvrsa7jjttwzfw26d2v493elqedf969gsdx4pdv57ktgnhrdgq7ekr0e";

const PAYMENT_HASH = decodeBolt11(INVOICE).paymentHash;
const BIG_PAYMENT_HASH = decodeBolt11(BIG_INVOICE).paymentHash;
const OTHER_HASH = new Uint8Array(32).fill(0x0d);
const SSP = sparkNetworkConfig("regtest").ssp.identityPublicKey;

const FROST_ITEM = 130; // nonce(64) ‖ hiding(33) ‖ binding(33) per commitment

/** One `ffi.FrostSignResponse` share per entry: field 1 (repeated bytes), tag 0x0a, len 0x20. */
const frostSignResponse = (count: number): Uint8Array => {
  const out = new Uint8Array(count * 34);
  for (let i = 0; i < count; i++) {
    out[i * 34] = 0x0a;
    out[i * 34 + 1] = 0x20;
    out.fill(7, i * 34 + 2, i * 34 + 34);
  }
  return out;
};

const notImplemented = (): never => {
  throw new Error("stub crypto: operation not implemented");
};

const VSS_PROOF = 33;
const VSS_SHARE = 32;

/**
 * The `t`×33 ‖ `n`×32 layout `splitSecretWithProofs` returns: proof items need only their count,
 * but each share becomes a share public key (`share·G`), so shares are small nonzero scalars.
 */
const fakeSplit = (threshold: number, shares: number): Uint8Array => {
  const out = new Uint8Array(threshold * VSS_PROOF + shares * VSS_SHARE);
  for (let i = 0; i < threshold; i++) {
    out[i * VSS_PROOF] = 0x02;
  }
  for (let i = 0; i < shares; i++) {
    out[threshold * VSS_PROOF + i * VSS_SHARE + VSS_SHARE - 1] = i + 1;
  }
  return out;
};

/**
 * Minimal SparkCrypto: `abiVersion: 1` is the only field the signer inspects up front; FROST
 * nonces, commitments and signature shares are fabricated in the wire shapes the signer stores,
 * echoes back and decodes. `prepareTransfer` needs a VSS-shaped split and an ECIES ciphertext the
 * receiver alone would decrypt — echoing the plaintext keeps the package deterministic and
 * byte-identical between `prepareTransfer`'s reply and the signed `transfer-package` statement.
 * FROST/VSS/ECIES correctness belongs to the real backend, not this test.
 */
const stubCrypto = (): SparkCrypto => ({
  abiVersion: 1,
  frostCommit: (_hedge: Uint8Array, random: Uint8Array) => {
    const items = new Uint8Array((random.length / 32) * FROST_ITEM);
    for (let i = 0; i < random.length / 32; i++) {
      const item = items.subarray(i * FROST_ITEM, (i + 1) * FROST_ITEM);
      item.set(random.subarray(i * 32, (i + 1) * 32));
      item[64] = 0x02;
      item[97] = 0x02;
    }
    return items;
  },
  frostSign: () => frostSignResponse(1),
  frostAggregate: notImplemented,
  eciesEncrypt: (_publicKey: Uint8Array, plaintext: Uint8Array) => Uint8Array.from(plaintext),
  eciesDecrypt: notImplemented,
  splitSecretWithProofs: (_secret: Uint8Array, threshold: number, shares: number) =>
    fakeSplit(threshold, shares),
});

const ok = (response: KernelResponse): ProtocolValue => {
  if ("err" in response) {
    throw new Error(`expected ok, got ${JSON.stringify(response.err)}`);
  }
  return response.ok;
};

const errCode = (response: KernelResponse): string | undefined =>
  "err" in response ? response.err.code : undefined;

const field = (value: ProtocolValue, key: string): ProtocolValue => {
  if (typeof value !== "object" || value === null || Symbol.iterator in value) {
    throw new Error("expected object");
  }
  const v = value[key];
  if (v === undefined) {
    throw new Error(`missing field ${key}`);
  }
  return v;
};

const str = (value: ProtocolValue, key: string): string => {
  const v = field(value, key);
  if (typeof v !== "string") {
    throw new TypeError(`${key} is not a string`);
  }
  return v;
};

const bytesOf = (value: ProtocolValue): Uint8Array => {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError("expected bytes");
  }
  return value;
};

const must = <T>(value: T | undefined): T => {
  if (value === undefined) {
    throw new Error("missing value");
  }
  return value;
};

type SparkTest = {
  readonly h: Harness;
  readonly keystore: FakeKeystore;
  readonly session: string;
  readonly account: {
    readonly walletId: string;
    readonly groupIndex: 0;
    readonly network: "regtest";
  };
  /** The pooled signer's identity public key — the `identityPublicKey` of every HTLC script. */
  readonly identity: Uint8Array;
};

const setup = async (
  keystore: FakeKeystore = fakeKeystore(),
  store?: RecordStore,
): Promise<SparkTest> => {
  const h = createHarness({
    keystore: keystore.keystore,
    ...(store === undefined ? {} : { store }),
    backends: {
      spark: async () => {
        await Promise.resolve();
        return stubCrypto();
      },
      nostr: nobleBackend,
    },
  });
  await h.settle();
  const created = ok(
    await h.call("wallet.importMnemonic", {
      mnemonic: utf8ToBytes(MNEMONIC),
      factor: DEVICE,
    }),
  );
  const session = str(created, "session");
  const account = {
    walletId: str(field(created, "wallet"), "walletId"),
    groupIndex: 0 as const,
    network: "regtest" as const,
  };
  const identity = bytesOf(ok(await h.call("spark.identityPublicKey", { account }, session)));
  return { h, keystore, session, account, identity };
};

const lastPrompt = (keystore: FakeKeystore): KeystorePrompt | undefined =>
  keystore.calls.findLast((c): c is KeystoreCall & { prompt?: KeystorePrompt } => "prompt" in c)
    ?.prompt;

const approve = async (t: SparkTest, intent: ProtocolValue): Promise<KernelResponse> =>
  t.h.call("spark.approve", { account: t.account, intent, verify: HARDWARE }, t.session);

const htlcScript = (
  t: SparkTest,
  paymentHash: Uint8Array,
  sspIdentityPublicKey: Uint8Array = SSP,
): Uint8Array =>
  lightningSendHtlcScript({ paymentHash, sspIdentityPublicKey, identityPublicKey: t.identity });

const singleInputTx = (
  outputs: ReadonlyArray<{ readonly script: Uint8Array; readonly amount: number }>,
): Uint8Array => {
  const tx = new Transaction();
  tx.addInput({ txid: new Uint8Array(32).fill(0x44), index: 0 });
  for (const output of outputs) {
    tx.addOutput({ script: output.script, amount: BigInt(output.amount) });
  }
  return tx.toBytes();
};

type SigningTarget = {
  readonly transaction: Uint8Array;
  readonly inputIndex: number;
  readonly prevouts: ReadonlyArray<{ readonly script: Uint8Array; readonly amount: number }>;
};

type FrostJob = {
  readonly key:
    | { readonly type: "leaf"; readonly leafId: string }
    | { readonly type: "static-deposit"; readonly index: number };
  readonly target: SigningTarget;
  readonly exit?: { readonly connectorTx: Uint8Array; readonly exitTx: Uint8Array };
};

/**
 * One refund-tx job: a single-input spend of a leaf prevout paying `htlc` — the signer derives a
 * `lightning` outflow whose leaves carry `leafSats` each.
 */
const lightningJob = (leafId: string, leafSats: number, htlc: Uint8Array): FrostJob => ({
  key: { type: "leaf", leafId },
  target: {
    transaction: singleInputTx([{ script: htlc, amount: leafSats }]),
    inputIndex: 0,
    prevouts: [{ script: LEAF_SCRIPT, amount: leafSats }],
  },
});

/**
 * One connector-refund job: the signed tx mixes our leaf input with a foreign input spending the
 * connector tx, and `exit` carries the SSP's connector/exit pair — the signer derives an `exit`
 * outflow whose leaves carry `leafSats` and whose `exitOutputs` are `exitTx`'s outputs verbatim.
 */
const exitJob = (
  leafId: string,
  leafSats: number,
  exitOutputs: ReadonlyArray<{ readonly script: Uint8Array; readonly amount: number }>,
): FrostJob => {
  const exitTx = new Transaction();
  exitTx.addInput({ txid: new Uint8Array(32).fill(0x55), index: 0 });
  for (const output of exitOutputs) {
    exitTx.addOutput({ script: output.script, amount: BigInt(output.amount) });
  }
  const connector = new Transaction();
  connector.addInput({ txid: hexToBytes(exitTx.id), index: 0 });
  connector.addOutput({ script: LEAF_SCRIPT, amount: BigInt(1000) });
  const refund = new Transaction();
  refund.addInput({ txid: new Uint8Array(32).fill(0x66), index: 0 });
  refund.addInput({ txid: hexToBytes(connector.id), index: 0 });
  refund.addOutput({ script: LEAF_SCRIPT, amount: BigInt(leafSats - 100) });
  return {
    key: { type: "leaf", leafId },
    target: {
      transaction: refund.toBytes(),
      inputIndex: 0,
      prevouts: [
        { script: LEAF_SCRIPT, amount: leafSats },
        { script: FOREIGN_SCRIPT, amount: 1000 },
      ],
    },
    exit: { connectorTx: connector.toBytes(), exitTx: exitTx.toBytes() },
  };
};

const signFrostBatch = async (
  t: SparkTest,
  jobs: ReadonlyArray<FrostJob>,
): Promise<KernelResponse> => {
  const commitments = ok(
    await t.h.call("spark.newCommitments", { account: t.account, count: jobs.length }, t.session),
  );
  if (!Array.isArray(commitments)) {
    throw new TypeError("expected commitments array");
  }
  return t.h.call(
    "spark.signFrost",
    {
      account: t.account,
      jobs: jobs.map((job, index) => ({
        ...job,
        verifyingKey: t.identity,
        commitment: must(commitments[index]),
        operatorCommitments: [],
      })),
    },
    t.session,
  );
};

const signFrost = async (t: SparkTest, job: FrostJob): Promise<KernelResponse> =>
  signFrostBatch(t, [job]);

const signKeySpend = async (
  t: SparkTest,
  inputSats: number,
  outputs: ReadonlyArray<{ readonly script: Uint8Array; readonly amount: number }>,
): Promise<KernelResponse> =>
  t.h.call(
    "spark.signKeySpend",
    {
      account: t.account,
      key: { type: "leaf", leafId: "key-spend" },
      target: {
        transaction: singleInputTx(outputs),
        inputIndex: 0,
        prevouts: [{ script: LEAF_SCRIPT, amount: inputSats }],
      },
    },
    t.session,
  );

const refundTarget = (
  script: Uint8Array = APPROVED.script,
  inputSats = 5000,
  outputSats = 4800,
): SigningTarget => ({
  transaction: singleInputTx([{ script, amount: outputSats }]),
  inputIndex: 0,
  prevouts: [{ script: LEAF_SCRIPT, amount: inputSats }],
});

const signStaticDepositRefund = async (
  t: SparkTest,
  target: SigningTarget,
): Promise<KernelResponse> =>
  t.h.call(
    "spark.signIdentity",
    {
      account: t.account,
      statement: {
        kind: "static-deposit-refund",
        network: "regtest",
        txid: new Uint8Array(32).fill(0x99),
        vout: 0,
        amount: 4800,
        target,
      },
    },
    t.session,
  );

const staticDepositJob = (target: SigningTarget): FrostJob => ({
  key: { type: "static-deposit", index: 0 },
  target,
});

const approveLightning = async (t: SparkTest): Promise<KernelResponse> =>
  approve(t, { kind: "lightning", invoice: INVOICE, maxFeeSats: 100 });

const approveExit = async (t: SparkTest): Promise<KernelResponse> =>
  approve(t, { kind: "exit", address: APPROVED.address, amountSats: 4000, maxFeeSats: 300 });

const approveOnchain = async (t: SparkTest): Promise<KernelResponse> =>
  approve(t, {
    kind: "onchain",
    address: APPROVED.address,
    amountSats: 4800,
    maxFeeSats: 200,
  });

const RECEIVER = pubkey(0x41);
const TOKEN_ID = new Uint8Array(32).fill(9);

/** The p2tr script the signer whitelists for a recorded transfer receiver. */
const receiverScript = (identityPublicKey: Uint8Array): Uint8Array =>
  p2tr(identityPublicKey.slice(1)).script;

const recordBytes = (value: ProtocolValue): Record<string, Uint8Array> => {
  if (typeof value !== "object" || value === null || Symbol.iterator in value) {
    throw new Error("expected object");
  }
  const out: Record<string, Uint8Array> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = bytesOf(entry);
  }
  return out;
};

const varint = (value: number): Uint8Array => {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  bytes.push(rest);
  return new Uint8Array(bytes);
};

/** Length-delimited protobuf field (`fieldNo` at wire type 2). */
const lenField = (fieldNo: number, data: Uint8Array): Uint8Array =>
  concatBytes(new Uint8Array([(fieldNo << 3) | 2]), varint(data.length), data);

/**
 * A `spark.TransferPackage` carrying `key_tweak_package` (field 2, map<string,bytes>) and
 * `hash_variant = HASH_VARIANT_V2` (field 6, varint 1) — the digest requires the variant and
 * `packageOutflow` only compares the tweak map against what `prepareTransfer` recorded.
 */
const transferPackage = (operatorPackages: Record<string, Uint8Array>): Uint8Array =>
  concatBytes(
    ...Object.entries(operatorPackages).map(([identifier, value]) =>
      lenField(2, concatBytes(lenField(1, utf8ToBytes(identifier)), lenField(2, value))),
    ),
    new Uint8Array([0x30, 0x01]),
  );

/** Big-endian u128, the wire form of `PartialTokenOutput.token_amount`. */
const u128be = (amount: bigint): Uint8Array => {
  const out = new Uint8Array(16);
  let rest = amount;
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
};

/**
 * A `spark_token.PartialTokenTransaction` with one `partial_token_outputs` entry (field 6) of owner
 * public key (1), token identifier (4) and u128 amount (5) — all `tokenOutflow` reads.
 */
const tokenTransaction = (owner: Uint8Array, amount: bigint): Uint8Array =>
  lenField(6, concatBytes(lenField(1, owner), lenField(4, TOKEN_ID), lenField(5, u128be(amount))));

/**
 * Registers the transfer and records its refund signatures: `spark.prepareTransfer` gives the
 * package contents and whitelists the receiver's p2tr script for the leaves, and `signFrost` jobs
 * paying that script with `amountSats` are what `packageOutflow` later reads as the leaf amounts.
 */
const prepareTransferMany = async (
  t: SparkTest,
  transferId: string,
  receiver: Uint8Array,
  leaves: ReadonlyArray<{
    readonly leafId: string;
    readonly amountSats: number;
    readonly outputSats: number;
  }>,
): Promise<Record<string, Uint8Array>> => {
  const prepared = ok(
    await t.h.call(
      "spark.prepareTransfer",
      {
        account: t.account,
        request: {
          transferId,
          leaves: leaves.map(({ leafId }) => ({
            leafId,
            key: { type: "leaf", leafId },
            receiverIdentityPublicKey: receiver,
          })),
        },
      },
      t.session,
    ),
  );
  for (const { leafId, amountSats, outputSats } of leaves) {
    ok(
      // oxlint-disable-next-line eslint/no-await-in-loop -- every refund signature must be recorded before the package is signed
      await signFrost(t, {
        key: { type: "leaf", leafId },
        target: {
          transaction: singleInputTx([{ script: receiverScript(receiver), amount: outputSats }]),
          inputIndex: 0,
          prevouts: [{ script: LEAF_SCRIPT, amount: amountSats }],
        },
      }),
    );
  }
  return recordBytes(field(prepared, "operatorPackages"));
};

const prepareTransfer = async (
  t: SparkTest,
  transferId: string,
  leafId: string,
  receiver: Uint8Array,
  amountSats: number,
  outputSats = amountSats,
): Promise<Record<string, Uint8Array>> =>
  prepareTransferMany(t, transferId, receiver, [{ leafId, amountSats, outputSats }]);

const signTransfer = async (
  t: SparkTest,
  transferId: string,
  operatorPackages: Record<string, Uint8Array>,
): Promise<KernelResponse> =>
  t.h.call(
    "spark.signIdentity",
    {
      account: t.account,
      statement: {
        kind: "transfer-package",
        transferId,
        package: transferPackage(operatorPackages),
      },
    },
    t.session,
  );

const signToken = async (
  t: SparkTest,
  owner: Uint8Array,
  amount: bigint,
): Promise<KernelResponse> =>
  t.h.call(
    "spark.signIdentity",
    {
      account: t.account,
      statement: { kind: "token-transaction", partialTransaction: tokenTransaction(owner, amount) },
    },
    t.session,
  );

/**
 * `spark.prepareTransfer` alone — registers the kernel leaf set for `transferId` without signing
 * any refund share. `signTransfer` can then be driven directly (e.g. to probe the package gate in
 * isolation, or to replay a re-paired package the share gate already refused).
 */
const prepareOnly = async (
  t: SparkTest,
  transferId: string,
  leafId: string,
  receiver: Uint8Array,
): Promise<Record<string, Uint8Array>> => {
  const prepared = ok(
    await t.h.call(
      "spark.prepareTransfer",
      {
        account: t.account,
        request: {
          transferId,
          leaves: [{ leafId, key: { type: "leaf", leafId }, receiverIdentityPublicKey: receiver }],
        },
      },
      t.session,
    ),
  );
  return recordBytes(field(prepared, "operatorPackages"));
};

/** The refund-share job a prepared package expects: pays the receiver's whitelisted p2tr script. */
const refundJob = (leafId: string, receiver: Uint8Array, amountSats: number): FrostJob => ({
  key: { type: "leaf", leafId },
  target: {
    transaction: singleInputTx([{ script: receiverScript(receiver), amount: amountSats }]),
    inputIndex: 0,
    prevouts: [{ script: LEAF_SCRIPT, amount: amountSats }],
  },
});

/**
 * A fresh kernel over the same vault store — new session, new signer pool, empty prepared map —
 * replicating the cross-session (signer-pool-reset) leg of the re-pairing probe. The `spark-leaf`
 * records committed in the first session must still govern.
 */
const restart = async (t: SparkTest, store: RecordStore): Promise<SparkTest> => {
  const h = createHarness({
    keystore: t.keystore.keystore,
    store,
    backends: {
      spark: async () => {
        await Promise.resolve();
        return stubCrypto();
      },
      nostr: nobleBackend,
    },
  });
  await h.settle();
  const session = str(ok(await h.call("vault.unlock", { factor: DEVICE })), "session");
  return { ...t, h, session };
};

describe("lightning approval", () => {
  it("covers leaves up to the invoice amount plus max fee, and no further", async () => {
    const t = await setup();
    ok(await approveLightning(t));
    const htlc = htlcScript(t, PAYMENT_HASH);
    // The rejected spend must come first: a covered outflow consumes the approval.
    expect(errCode(await signFrost(t, lightningJob("over", 5101, htlc)))).toBe("approval-required");
    expect(errCode(await signFrost(t, lightningJob("at-cap", 5100, htlc)))).toBeUndefined();
  });

  it("budgets a zero-amount invoice by the declared amountSats", async () => {
    const t = await setup();
    expect(decodeBolt11(ZERO_INVOICE).amountMsat).toBeUndefined();
    ok(
      await approve(t, {
        kind: "lightning",
        invoice: ZERO_INVOICE,
        amountSats: 700,
        maxFeeSats: 50,
      }),
    );
    const htlc = htlcScript(t, decodeBolt11(ZERO_INVOICE).paymentHash);
    expect(errCode(await signFrost(t, lightningJob("over", 751, htlc)))).toBe("approval-required");
    expect(errCode(await signFrost(t, lightningJob("at-cap", 750, htlc)))).toBeUndefined();
  });

  it("requires amountSats on a zero-amount invoice", async () => {
    const t = await setup();
    expect(
      errCode(await approve(t, { kind: "lightning", invoice: ZERO_INVOICE, maxFeeSats: 50 })),
    ).toBe("invalid-input");
  });

  it("accumulates spent leaves across outflows until the invoice budget is spent", async () => {
    const t = await setup();
    ok(await approveLightning(t));
    const htlc = htlcScript(t, PAYMENT_HASH);
    // 3 000 + 2 100 = 5 100 = invoice + max fee: the second spend is still covered.
    expect(errCode(await signFrost(t, lightningJob("first", 3000, htlc)))).toBeUndefined();
    expect(errCode(await signFrost(t, lightningJob("second", 2100, htlc)))).toBeUndefined();
    // One more sat crosses the budget.
    expect(errCode(await signFrost(t, lightningJob("third", 1, htlc)))).toBe("approval-required");
  });

  it("does not charge an already-signed leaf against the budget twice", async () => {
    const t = await setup();
    ok(await approveLightning(t));
    const htlc = htlcScript(t, PAYMENT_HASH);
    expect(errCode(await signFrost(t, lightningJob("same-leaf", 5100, htlc)))).toBeUndefined();
    // Retried batches re-present the same leaf public key; only fresh leaves count.
    expect(errCode(await signFrost(t, lightningJob("same-leaf", 5100, htlc)))).toBeUndefined();
  });

  it("rejects an HTLC script built for another payment hash", async () => {
    const t = await setup();
    ok(await approveLightning(t));
    const htlc = htlcScript(t, OTHER_HASH);
    expect(errCode(await signFrost(t, lightningJob("other-hash", 100, htlc)))).toBe(
      "approval-required",
    );
  });

  it("rejects an HTLC script locked to another SSP identity", async () => {
    const t = await setup();
    ok(await approveLightning(t));
    const htlc = htlcScript(t, PAYMENT_HASH, pubkey(0x77));
    expect(errCode(await signFrost(t, lightningJob("other-ssp", 100, htlc)))).toBe(
      "approval-required",
    );
    expect(
      errCode(await signFrost(t, lightningJob("real-ssp", 100, htlcScript(t, PAYMENT_HASH)))),
    ).toBeUndefined();
  });
});

describe("cooperative-exit approval", () => {
  it("covers an exit paying the approved amount to the approved address", async () => {
    const t = await setup();
    ok(await approveExit(t));
    const job = exitJob("exit", 4300, [
      { script: APPROVED.script, amount: 4000 },
      { script: FOREIGN_SCRIPT, amount: 200 },
    ]);
    expect(errCode(await signFrost(t, job))).toBeUndefined();
  });

  it("rejects an exit paying less than the approved amount", async () => {
    const t = await setup();
    ok(await approveExit(t));
    const job = exitJob("short-pay", 4000, [{ script: APPROVED.script, amount: 3999 }]);
    expect(errCode(await signFrost(t, job))).toBe("approval-required");
  });

  it("rejects an exit paying a different address", async () => {
    const t = await setup();
    ok(await approveExit(t));
    const job = exitJob("wrong-address", 4000, [{ script: OTHER.script, amount: 4000 }]);
    expect(errCode(await signFrost(t, job))).toBe("approval-required");
  });

  it("rejects leaves beyond the approved amount plus max fee", async () => {
    const t = await setup();
    ok(await approveExit(t));
    const job = exitJob("over-budget", 4301, [{ script: APPROVED.script, amount: 4000 }]);
    expect(errCode(await signFrost(t, job))).toBe("approval-required");
  });

  it("cannot cover two exits whose leaves together exceed the budget", async () => {
    const t = await setup();
    ok(await approveExit(t));
    expect(
      errCode(
        await signFrost(t, exitJob("exit-a", 4000, [{ script: APPROVED.script, amount: 4000 }])),
      ),
    ).toBeUndefined();
    // The first exit's leaves are spent: the second's 1000 fresh sats plus the 4000 spent
    // cross the 4300 budget the approval set.
    expect(
      errCode(
        await signFrost(t, exitJob("exit-b", 1000, [{ script: APPROVED.script, amount: 4000 }])),
      ),
    ).toBe("approval-required");
  });
});

describe("onchain approval", () => {
  it("covers a spend paying the approved address with a fee up to the cap", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    const signature = ok(
      await signKeySpend(t, 5000, [
        { script: APPROVED.script, amount: 4800 },
        { script: EPHEMERAL_ANCHOR_SCRIPT, amount: 0 },
      ]),
    );
    expect(bytesOf(signature)).toHaveLength(64);
  });

  it("rejects a fee one sat above the cap", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    expect(errCode(await signKeySpend(t, 5001, [{ script: APPROVED.script, amount: 4800 }]))).toBe(
      "approval-required",
    );
  });

  it("rejects a spend carrying an output to another address", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    expect(
      errCode(
        await signKeySpend(t, 5000, [
          { script: APPROVED.script, amount: 4000 },
          { script: OTHER.script, amount: 800 },
        ]),
      ),
    ).toBe("approval-required");
  });

  it("consumes the approval after the first signed spend", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    const spend = async (): Promise<KernelResponse> =>
      signKeySpend(t, 5000, [{ script: APPROVED.script, amount: 4800 }]);
    expect(errCode(await spend())).toBeUndefined();
    expect(errCode(await spend())).toBe("approval-required");
  });

  it("rejects a spend paying less than the approved amount", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    expect(errCode(await signKeySpend(t, 4999, [{ script: APPROVED.script, amount: 4799 }]))).toBe(
      "approval-required",
    );
  });

  it("covers the static-deposit refund identity signature and co-sign sequence", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    const target = refundTarget();
    expect(errCode(await signStaticDepositRefund(t, target))).toBeUndefined();
    expect(errCode(await signFrost(t, staticDepositJob(target)))).toBeUndefined();
  });

  it("sums several outputs paying the approved address", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    expect(
      errCode(
        await signKeySpend(t, 5000, [
          { script: APPROVED.script, amount: 2400 },
          { script: APPROVED.script, amount: 2400 },
        ]),
      ),
    ).toBeUndefined();
  });
});

describe("transfer approval", () => {
  const approveTransfer = async (t: SparkTest, amountSats = 100): Promise<KernelResponse> =>
    approve(t, {
      kind: "transfer",
      receivers: [{ identityPublicKey: RECEIVER, amountSats }],
    });

  it("covers a transfer to the approved receiver up to the approved amount", async () => {
    const t = await setup();
    ok(await approveTransfer(t));
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000101";
    const packages = await prepareTransfer(t, id, "leaf-1", RECEIVER, 100);
    expect(bytesOf(ok(await signTransfer(t, id, packages))).length).toBeGreaterThan(0);
  });

  it("refuses a transfer whose receiver amount is one sat over the approval", async () => {
    const t = await setup();
    ok(await approveTransfer(t));
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000102";
    const packages = await prepareTransfer(t, id, "leaf-1", RECEIVER, 101);
    expect(errCode(await signTransfer(t, id, packages))).toBe("approval-required");
  });

  it("consumes the approval after the first signed transfer", async () => {
    const t = await setup();
    ok(await approveTransfer(t));
    const idFirst = "3f7b2e1c-1a2b-4c3d-8e4f-000000000103";
    const idSecond = "3f7b2e1c-1a2b-4c3d-8e4f-000000000104";
    const first = await prepareTransfer(t, idFirst, "leaf-1", RECEIVER, 60);
    expect(errCode(await signTransfer(t, idFirst, first))).toBeUndefined();
    const second = await prepareTransfer(t, idSecond, "leaf-2", RECEIVER, 60);
    expect(errCode(await signTransfer(t, idSecond, second))).toBe("approval-required");
  });
});

describe("swap authorization", () => {
  const approveSsp = async (t: SparkTest, amountSats: number): Promise<KernelResponse> =>
    approve(t, {
      kind: "transfer",
      receivers: [{ identityPublicKey: SSP, amountSats }],
    });

  it("passes an in-bound swap without a new verification", async () => {
    const keystore = fakeKeystore();
    const t = await setup(keystore);
    const callsBefore = keystore.calls.length;
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000201";
    const packages = await prepareTransfer(
      t,
      id,
      "swap-leaf-in-bound",
      SSP,
      SPARK_SWAP_UNAPPROVED_MAX_SATS,
    );
    expect(errCode(await signTransfer(t, id, packages))).toBeUndefined();
    expect(keystore.calls.slice(callsBefore)).toStrictEqual([]);
  });

  it("requires a matching SSP approval for a swap over the unapproved ceiling", async () => {
    const t = await setup();
    const amountSats = SPARK_SWAP_UNAPPROVED_MAX_SATS + 1;
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000202";
    const packages = await prepareTransfer(t, id, "swap-leaf-over-bound", SSP, amountSats);
    expect(errCode(await signTransfer(t, id, packages))).toBe("approval-required");
    ok(await approveSsp(t, amountSats));
    expect(errCode(await signTransfer(t, id, packages))).toBeUndefined();
  });

  it("applies the unapproved ceiling to the aggregate leaf total", async () => {
    const t = await setup();
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000209";
    const packages = await prepareTransferMany(t, id, SSP, [
      {
        leafId: "swap-leaf-aggregate-a",
        amountSats: SPARK_SWAP_UNAPPROVED_MAX_SATS - 1,
        outputSats: SPARK_SWAP_UNAPPROVED_MAX_SATS - 1,
      },
      { leafId: "swap-leaf-aggregate-b", amountSats: 2, outputSats: 2 },
    ]);
    expect(errCode(await signTransfer(t, id, packages))).toBe("approval-required");
  });

  it("consumes an SSP approval after one over-bound swap", async () => {
    const t = await setup();
    const amountSats = SPARK_SWAP_UNAPPROVED_MAX_SATS + 1;
    const firstId = "3f7b2e1c-1a2b-4c3d-8e4f-000000000210";
    const secondId = "3f7b2e1c-1a2b-4c3d-8e4f-000000000211";
    const first = await prepareTransfer(t, firstId, "swap-leaf-consume-a", SSP, amountSats);
    const second = await prepareTransfer(t, secondId, "swap-leaf-consume-b", SSP, amountSats);
    ok(await approveSsp(t, amountSats));
    expect(errCode(await signTransfer(t, firstId, first))).toBeUndefined();
    expect(errCode(await signTransfer(t, secondId, second))).toBe("approval-required");
  });

  it("rejects an over-bound swap approved for another receiver or one sat less", async () => {
    const t = await setup();
    const amountSats = SPARK_SWAP_UNAPPROVED_MAX_SATS + 1;
    const foreignId = "3f7b2e1c-1a2b-4c3d-8e4f-000000000203";
    const foreign = await prepareTransfer(t, foreignId, "swap-leaf-foreign", SSP, amountSats);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats }],
      }),
    );
    expect(errCode(await signTransfer(t, foreignId, foreign))).toBe("approval-required");

    const shortId = "3f7b2e1c-1a2b-4c3d-8e4f-000000000204";
    const short = await prepareTransfer(t, shortId, "swap-leaf-short", SSP, amountSats);
    ok(await approveSsp(t, amountSats - 1));
    expect(errCode(await signTransfer(t, shortId, short))).toBe("approval-required");
  });

  it("uses the signed input total when a swap refund output is mispriced", async () => {
    const t = await setup();
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000205";
    const packages = await prepareTransfer(
      t,
      id,
      "swap-leaf-mispriced",
      SSP,
      SPARK_SWAP_UNAPPROVED_MAX_SATS + 1,
      1,
    );
    expect(errCode(await signTransfer(t, id, packages))).toBe("approval-required");
  });

  it("rejects a tampered swap package before the bound", async () => {
    const t = await setup();
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000206";
    const packages = await prepareTransfer(t, id, "swap-leaf-tampered", SSP, 100);
    const [operator, bytes] = must(Object.entries(packages)[0]);
    const changed = Uint8Array.from(bytes);
    changed[0] = must(changed[0]) ^ 1;
    expect(errCode(await signTransfer(t, id, { ...packages, [operator]: changed }))).toBe(
      "invalid-input",
    );
  });

  it("keeps send approval behavior after an in-bound pre-send swap", async () => {
    const t = await setup();
    const swapId = "3f7b2e1c-1a2b-4c3d-8e4f-000000000207";
    const swap = await prepareTransfer(t, swapId, "swap-leaf-before-send", SSP, 2000);
    expect(errCode(await signTransfer(t, swapId, swap))).toBeUndefined();

    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 100 }],
      }),
    );
    const sendId = "3f7b2e1c-1a2b-4c3d-8e4f-000000000208";
    const send = await prepareTransfer(t, sendId, "send-leaf-after-swap", RECEIVER, 100);
    expect(errCode(await signTransfer(t, sendId, send))).toBeUndefined();
  });
});

describe("token approval", () => {
  const approveToken = async (t: SparkTest, amount = "100"): Promise<KernelResponse> =>
    approve(t, {
      kind: "token",
      tokenIdentifier: TOKEN_ID,
      receivers: [{ ownerPublicKey: RECEIVER, amount }],
    });

  it("covers a token send up to the approved amount and consumes the approval", async () => {
    const t = await setup();
    ok(await approveToken(t));
    expect(errCode(await signToken(t, RECEIVER, 100n))).toBeUndefined();
    expect(errCode(await signToken(t, RECEIVER, 100n))).toBe("approval-required");
  });

  it("refuses a token send one unit over the approved amount", async () => {
    const t = await setup();
    ok(await approveToken(t));
    expect(errCode(await signToken(t, RECEIVER, 101n))).toBe("approval-required");
  });
});

describe("static-deposit refund co-sign", () => {
  const arm = async (t: SparkTest, target: SigningTarget = refundTarget()): Promise<void> => {
    ok(await approveOnchain(t));
    expect(errCode(await signStaticDepositRefund(t, target))).toBeUndefined();
  };

  it("covers the exact static-deposit co-sign once, then removes the approval", async () => {
    const t = await setup();
    const target = refundTarget();
    await arm(t, target);
    expect(errCode(await signFrost(t, staticDepositJob(target)))).toBeUndefined();
    expect(errCode(await signFrost(t, staticDepositJob(target)))).toBe("approval-required");
  });

  it("rejects a co-sign paying a different script", async () => {
    const t = await setup();
    await arm(t);
    expect(errCode(await signFrost(t, staticDepositJob(refundTarget(OTHER.script))))).toBe(
      "approval-required",
    );
  });

  it("rejects a co-sign over a different input amount", async () => {
    const t = await setup();
    await arm(t);
    expect(errCode(await signFrost(t, staticDepositJob(refundTarget(APPROVED.script, 5001))))).toBe(
      "approval-required",
    );
  });

  it("rejects a batch whose outflow carries two leaves", async () => {
    const t = await setup();
    const target = refundTarget();
    await arm(t, target);
    expect(
      errCode(
        await signFrostBatch(t, [
          staticDepositJob(target),
          { key: { type: "leaf", leafId: "second-leaf" }, target },
        ]),
      ),
    ).toBe("approval-required");
  });

  it("rejects the same target signed by a leaf key instead of the static-deposit key", async () => {
    const t = await setup();
    const target = refundTarget();
    await arm(t, target);
    expect(
      errCode(await signFrost(t, { key: { type: "leaf", leafId: "not-static" }, target })),
    ).toBe("approval-required");
  });

  it("refuses every later onchain outflow once armed", async () => {
    const t = await setup();
    await arm(t);
    expect(errCode(await signKeySpend(t, 5000, [{ script: APPROVED.script, amount: 4800 }]))).toBe(
      "approval-required",
    );
  });

  it("expires with the approval TTL", async () => {
    const t = await setup();
    const target = refundTarget();
    await arm(t, target);
    t.h.advance(60_000);
    expect(errCode(await signFrost(t, staticDepositJob(target)))).toBe("approval-required");
  });
});

describe("approval expiry", () => {
  it("covers an outflow before the 60 s deadline and rejects it from the deadline on", async () => {
    const t = await setup();
    ok(await approveOnchain(t));
    const spend = async (): Promise<KernelResponse> =>
      signKeySpend(t, 5000, [{ script: APPROVED.script, amount: 4800 }]);
    t.h.advance(59_999); // deadline − 1 ms
    expect(errCode(await spend())).toBeUndefined();
    ok(await approveOnchain(t)); // re-approve at 59 999 ms: deadline 119 999
    t.h.advance(60_000); // now == deadline
    expect(errCode(await spend())).toBe("approval-required");
    t.h.advance(60_000); // past it
    expect(errCode(await spend())).toBe("approval-required");
  });

  it("frees the per-account approval cap once approvals expire", async () => {
    const t = await setup();
    for (let i = 0; i < 8; i++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- approvals register sequentially
      ok(await approveOnchain(t));
    }
    expect(errCode(await approveOnchain(t))).toBe("invalid-input");
    t.h.advance(60_000);
    ok(await approveOnchain(t));
  });
});

describe("oversize approval prompts", () => {
  /** Twenty receivers: twenty "Send …" lines, far past the iOS 8-line bound. */
  const crowdedIntent = (): ProtocolValue => ({
    kind: "transfer",
    receivers: Array.from({ length: 20 }, (_, i) => ({
      identityPublicKey: pubkey(0x41 + i),
      amountSats: 100,
    })),
  });

  it("is refused as blind-signing-disabled before any keystore call while blind signing is off", async () => {
    const keystore = fakeKeystore();
    const t = await setup(keystore);
    const callsBefore = keystore.calls.length;
    expect(errCode(await approve(t, crowdedIntent()))).toBe("blind-signing-disabled");
    expect(keystore.calls.slice(callsBefore)).toStrictEqual([]);
  });

  it("shows the blind title, a whole-line prefix and the count line when blind signing is on", async () => {
    const keystore = fakeKeystore();
    const t = await setup(keystore);
    ok(await t.h.call("vault.setBlindSigning", { enabled: true, verify: HARDWARE }, t.session));
    ok(await approve(t, crowdedIntent()));
    const prompt = lastPrompt(keystore);
    expect(prompt?.title).toBe(PROMPT_TABLES.en.chain.blindTitle);
    const lines = String(prompt?.description).split("\n");
    expect(lines.length).toBeLessThanOrEqual(PROMPT_BOUNDS.ios.lines);
    expect(codePoints(lines.join("\n"))).toBeLessThanOrEqual(PROMPT_BOUNDS.ios.characters);
    expect(lines.at(-1)).toBe(PROMPT_TABLES.en.chain.moreLines(21 - lines.length));
  });

  it("leaves a fitting approval prompt untouched", async () => {
    const keystore = fakeKeystore();
    const t = await setup(keystore);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 100 }],
      }),
    );
    const prompt = lastPrompt(keystore);
    expect(prompt?.title).toBe("Confirm Spark transfer");
  });
});

/**
 * The WD-085 evidence layer, replayed as the reviewer's PoC chains: persisted `spark-leaf` records
 * make the kernel — not the signer-reported `totalSats` — the source of the swap total; a signed
 * package consumes its leaves, and a consumed leaf's shares may then claim at most the prevout the
 * package was authorized for, so the understate-then-real re-pairing chain dies at
 * `spark.signFrost`; and a service approval (lightning/exit) pairs with the SSP package covering
 * the exact leaves it already charged — with budgets above the 20 000-sat ceiling so the pairing
 * itself, not the in-bound rule, is what lets them through.
 */
describe("evidence layer (WD-085)", () => {
  const REAL = 100_000;

  it("P1 — the real claim on a leaf consumed under a 1-sat claim and 1-sat approval is refused", async () => {
    const t = await setup();
    // Attacker understates the claim: the recorded max (and the approval) see 1 sat, not 100 000.
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000301";
    const pkgsA = await prepareTransfer(t, idA, "leaf-g", RECEIVER, 1);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 1 }],
      }),
    );
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();

    // The re-pair: claim the real 100 000 for the package to SSP. The bound checked is the
    // claim, not the stale record — refused before the share exists.
    await prepareOnly(t, "3f7b2e1c-1a2b-4c3d-8e4f-000000000302", "leaf-g", SSP);
    expect(errCode(await signFrost(t, refundJob("leaf-g", SSP, REAL)))).toBe("approval-required");
  });

  it("P2 — the real claim on a leaf consumed under a 1-sat claim and no approval is refused", async () => {
    const t = await setup();
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000311";
    const pkgsA = await prepareTransfer(t, idA, "leaf-s", SSP, 1);
    // 1 sat sits under the unapproved ceiling: no approval needed for the consuming package.
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();

    await prepareOnly(t, "3f7b2e1c-1a2b-4c3d-8e4f-000000000312", "leaf-s", SSP);
    expect(errCode(await signFrost(t, refundJob("leaf-s", SSP, REAL)))).toBe("approval-required");
  });

  it("P4 — every leaf of a multi-leaf package enforces its own claim bound", async () => {
    const t = await setup();
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000321";
    const leaves = Array.from({ length: 10 }, (_, i) => ({
      leafId: `m-${i}`,
      amountSats: 1,
      outputSats: 1,
    }));
    const pkgsA = await prepareTransferMany(t, idA, SSP, leaves);
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();

    // Ten understated records must not launder 1M sats: each real claim is refused on its own.
    for (const [i] of leaves.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential share calls
      await prepareOnly(t, `3f7b2e1c-1a2b-4c3d-8e4f-0000000003${40 + i}`, `m-${i}`, SSP);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential share calls
      expect(errCode(await signFrost(t, refundJob(`m-${i}`, SSP, REAL)))).toBe("approval-required");
    }
  });

  it("P6 — an honest resend re-signs a consumed leaf at the recorded prevout under a fresh approval", async () => {
    const t = await setup();
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000331";
    const pkgsA = await prepareTransfer(t, idA, "leaf-r", RECEIVER, 50_000);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 50_000 }],
      }),
    );
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();

    // The submission never committed (SO timeout); the leaf is still ours and the engine retries
    // the same send. Re-signing the recorded prevout is the honest path — allowed.
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 50_000 }],
      }),
    );
    const idB = "3f7b2e1c-1a2b-4c3d-8e4f-000000000332";
    const pkgsB = await prepareTransfer(t, idB, "leaf-r", RECEIVER, 50_000);
    expect(errCode(await signTransfer(t, idB, pkgsB))).toBeUndefined();
  });

  it("refuses even an in-ceiling claim above the recorded bound on a consumed leaf", async () => {
    const t = await setup();
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000341";
    const pkgsA = await prepareTransfer(t, idA, "leaf-small", RECEIVER, 5000);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 5000 }],
      }),
    );
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();

    // The recorded bound is the leaf's real 5 000 — a 5 001 claim is still the re-pair path
    // even though it stays under the unapproved ceiling.
    await prepareOnly(t, "3f7b2e1c-1a2b-4c3d-8e4f-000000000342", "leaf-small", SSP);
    expect(errCode(await signFrost(t, refundJob("leaf-small", SSP, 5001)))).toBe(
      "approval-required",
    );
    expect(errCode(await signFrost(t, refundJob("leaf-small", SSP, 5000)))).toBeUndefined();
  });

  it("P3 — a CAS conflict during the consume commit still leaves the leaf consumed", async () => {
    const inner = createMemoryStore();
    let armed = false;
    const store: RecordStore = {
      load: inner.load,
      watch: inner.watch,
      commit: async (ops) => {
        // oxlint-disable-next-line vitest/no-conditional-in-test -- the injected fault needs an arm/disarm switch
        if (armed) {
          armed = false;
          throw new KernelError("conflict", "vault store: injected concurrent writer");
        }
        return inner.commit(ops);
      },
    };
    const t = await setup(fakeKeystore(), store);
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000351";
    const pkgsA = await prepareTransfer(t, idA, "leaf-c", RECEIVER, 50_000);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 50_000 }],
      }),
    );
    armed = true;
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();
    expect(armed).toBe(false); // the injected conflict fired exactly once

    // A drained-iterator retry would have skipped the marks entirely: the leaf must refuse a
    // claim above the 50 000 it was consumed at.
    await prepareOnly(t, "3f7b2e1c-1a2b-4c3d-8e4f-000000000352", "leaf-c", SSP);
    expect(errCode(await signFrost(t, refundJob("leaf-c", SSP, 50_001)))).toBe("approval-required");
  });

  it("P5 — a stale second instance cannot mint a claim above the committed bound", async () => {
    const shared = createMemoryStore();
    const t = await setup(fakeKeystore(), shared);
    // A second kernel whose store watch never fires: its image stays at load-time.
    const staleView: RecordStore = {
      load: shared.load,
      commit: shared.commit,
      watch: () => () => undefined,
    };
    const tB = await restart(t, staleView);

    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000361";
    const pkgsA = await prepareTransfer(t, idA, "leaf-x2", SSP, 1);
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined(); // consumed at max 1

    // The stale image hides the record, so the pre-sign check passes — the CAS retry reloads it,
    // sees the consumed 1-sat bound and refuses, withholding the already-minted share.
    await prepareOnly(tB, "3f7b2e1c-1a2b-4c3d-8e4f-000000000362", "leaf-x2", SSP);
    expect(errCode(await signFrost(tB, refundJob("leaf-x2", SSP, REAL)))).toBe("approval-required");
  });

  it("a stale instance's honest retry at the recorded prevout still passes and stays consumed", async () => {
    const shared = createMemoryStore();
    const t = await setup(fakeKeystore(), shared);
    const staleView: RecordStore = {
      load: shared.load,
      commit: shared.commit,
      watch: () => () => undefined,
    };
    const tB = await restart(t, staleView);

    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000371";
    const pkgsA = await prepareTransfer(t, idA, "leaf-x3", RECEIVER, 50_000);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 50_000 }],
      }),
    );
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();

    // The resend re-signs the same 50 000 — allowed on the stale instance once the receiver is
    // whitelisted there too, and the conflict retry must preserve (not clobber) the consumed
    // flag on the committed record.
    await prepareOnly(tB, "3f7b2e1c-1a2b-4c3d-8e4f-000000000373", "leaf-x3", RECEIVER);
    expect(errCode(await signFrost(tB, refundJob("leaf-x3", RECEIVER, 50_000)))).toBeUndefined();
    await prepareOnly(t, "3f7b2e1c-1a2b-4c3d-8e4f-000000000372", "leaf-x3", SSP);
    expect(errCode(await signFrost(t, refundJob("leaf-x3", SSP, 50_001)))).toBe(
      "approval-required",
    );
  });

  it("the recorded max and the consumed flag survive a signer-pool reset", async () => {
    const store = createMemoryStore();
    const t = await setup(fakeKeystore(), store);
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000381";
    const pkgsA = await prepareTransfer(t, idA, "leaf-b", RECEIVER, 50_000);
    ok(
      await approve(t, {
        kind: "transfer",
        receivers: [{ identityPublicKey: RECEIVER, amountSats: 50_000 }],
      }),
    );
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();

    // New kernel on the same vault: the cross-session re-pair of the live probe. A claim above
    // the recorded 50 000 dies in the new session as it did in the old.
    const t2 = await restart(t, store);
    const idB = "3f7b2e1c-1a2b-4c3d-8e4f-000000000382";
    const pkgsB = await prepareOnly(t2, idB, "leaf-b", SSP);
    expect(errCode(await signFrost(t2, refundJob("leaf-b", SSP, 50_001)))).toBe(
      "approval-required",
    );
    expect(errCode(await signTransfer(t2, idB, pkgsB))).toBe("approval-required");
  });

  it("blocks an over-ceiling swap-primary package whose shares were minted before the pin", async () => {
    // The recorded max from an earlier (legit) flow keeps governing — the probe's swap-primary
    // path re-prepares leaves toward the SSP without touching the earlier package.
    const store = createMemoryStore();
    const t = await setup(fakeKeystore(), store);
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000391";
    await prepareTransfer(t, idA, "leaf-swap", RECEIVER, 50_000); // share minted; package never signed
    const t2 = await restart(t, store);
    const idB = "3f7b2e1c-1a2b-4c3d-8e4f-000000000392";
    const pkgsB = await prepareOnly(t2, idB, "leaf-swap", SSP);
    expect(errCode(await signTransfer(t2, idB, pkgsB))).toBe("approval-required");
  });

  it("fails closed on a transfer-package the kernel never prepared", async () => {
    const t = await setup();
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-0000000003a1";
    const pkgs = await prepareOnly(t, idA, "leaf-y", RECEIVER);
    // Replay the operator bytes under a transferId with no recorded leaf set.
    expect(errCode(await signTransfer(t, "3f7b2e1c-1a2b-4c3d-8e4f-0000000003a9", pkgs))).toBe(
      "integrity",
    );
  });

  it("replaces the leaf set on a re-prepare under the same transferId", async () => {
    const t = await setup();
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-0000000003b1";
    // First leaf set: leaf-a → RECEIVER with a recorded 50 000. The second prepare re-purposes
    // the same transferId to {leaf-b → SSP} — a merged or stale set would miss the all-SSP
    // check and fail the transfer gate.
    await prepareTransfer(t, idA, "leaf-a", RECEIVER, 50_000);
    const pkgsB = await prepareTransfer(t, idA, "leaf-b", SSP, 1);
    expect(errCode(await signTransfer(t, idA, pkgsB))).toBeUndefined();
  });

  it("pairs an SSP package with the lightning approval that already charged its leaf", async () => {
    const t = await setup();
    // 30 000-sat invoice + 500 fee → budget 30 500, over the unapproved ceiling: only the
    // pairing — not the in-bound rule — can let this package through.
    ok(await approve(t, { kind: "lightning", invoice: BIG_INVOICE, maxFeeSats: 500 }));
    const htlc = htlcScript(t, BIG_PAYMENT_HASH);
    expect(errCode(await signFrost(t, lightningJob("ln-leaf", 30_500, htlc)))).toBeUndefined();

    // The post-#129 second `swap` event: the same leaf set routed to the SSP is covered by the
    // service approval without a new prompt — the post-bump behavior the pairing exists for.
    const idS = "3f7b2e1c-1a2b-4c3d-8e4f-000000000341";
    const pkgs = await prepareOnly(t, idS, "ln-leaf", SSP);
    expect(errCode(await signTransfer(t, idS, pkgs))).toBeUndefined();
  });

  it("pairs an SSP package with the coop-exit approval that already charged its leaf", async () => {
    const t = await setup();
    // 30 000 + 500 fee → budget 30 500, again over the ceiling so pairing is the only path.
    ok(
      await approve(t, {
        kind: "exit",
        address: APPROVED.address,
        amountSats: 30_000,
        maxFeeSats: 500,
      }),
    );
    const job = exitJob("exit-leaf", 30_500, [
      { script: APPROVED.script, amount: 30_000 },
      { script: FOREIGN_SCRIPT, amount: 200 },
    ]);
    expect(errCode(await signFrost(t, job))).toBeUndefined();

    const idS = "3f7b2e1c-1a2b-4c3d-8e4f-000000000342";
    const pkgs = await prepareOnly(t, idS, "exit-leaf", SSP);
    expect(errCode(await signTransfer(t, idS, pkgs))).toBeUndefined();
  });

  it("refuses an SSP package whose leaf set escapes the service approval's charged leaves", async () => {
    const t = await setup();
    ok(await approveLightning(t));
    const htlc = htlcScript(t, PAYMENT_HASH);
    expect(errCode(await signFrost(t, lightningJob("ln-leaf", 5000, htlc)))).toBeUndefined();

    // A different leaf the approval never paid for: pairing does not apply and its recorded
    // 30 000 sits over the ceiling — the chain is refused like any other unapproved swap.
    const idX = "3f7b2e1c-1a2b-4c3d-8e4f-000000000343";
    const pkgs = await prepareTransfer(t, idX, "other-leaf", SSP, 30_000);
    expect(errCode(await signTransfer(t, idX, pkgs))).toBe("approval-required");
  });

  it("D4 — one service approval pairs at most its own budget across split packages", async () => {
    // The reviewer's N1 probe: three leaves charged to a 30 500 budget at 1 sat each, then each
    // routed to the SSP in its own package with a real 30 000 share. Per-package pairing signed
    // all three (90 000 under one approval); the cumulative charged total now refuses the second.
    const t = await setup();
    ok(await approve(t, { kind: "lightning", invoice: BIG_INVOICE, maxFeeSats: 500 }));
    const htlc = htlcScript(t, BIG_PAYMENT_HASH);
    for (const i of [0, 1, 2]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential share calls
      expect(errCode(await signFrost(t, lightningJob(`lnr-${i}`, 1, htlc)))).toBeUndefined();
    }
    // Package 1: charged total = 30 000 + 1 + 1 = 30 002 ≤ 30 500 — paired.
    const first = await prepareTransfer(
      t,
      "3f7b2e1c-1a2b-4c3d-8e4f-000000000e01",
      "lnr-0",
      SSP,
      30_000,
    );
    expect(
      errCode(await signTransfer(t, "3f7b2e1c-1a2b-4c3d-8e4f-000000000e01", first)),
    ).toBeUndefined();
    // Packages 2 and 3: charged total = 60 001 / 90 000 > 30 500 — refused.
    for (const [i, suffix] of [
      [1, "0e02"],
      [2, "0e03"],
    ] as const) {
      const id = `3f7b2e1c-1a2b-4c3d-8e4f-00000000${suffix}`;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential packages
      const pkgs = await prepareTransfer(t, id, `lnr-${i}`, SSP, 30_000);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential packages
      expect(errCode(await signTransfer(t, id, pkgs))).toBe("approval-required");
    }
  });

  it("D4-control — the same over-budget leaves in one package are refused", async () => {
    const t = await setup();
    ok(await approve(t, { kind: "lightning", invoice: BIG_INVOICE, maxFeeSats: 500 }));
    const htlc = htlcScript(t, BIG_PAYMENT_HASH);
    for (const i of [0, 1, 2]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential share calls
      expect(errCode(await signFrost(t, lightningJob(`lnc-${i}`, 1, htlc)))).toBeUndefined();
    }
    const id = "3f7b2e1c-1a2b-4c3d-8e4f-000000000e10";
    const pkgs = await prepareTransferMany(
      t,
      id,
      SSP,
      [0, 1, 2].map((i) => ({ leafId: `lnc-${i}`, amountSats: 30_000, outputSats: 30_000 })),
    );
    expect(errCode(await signTransfer(t, id, pkgs))).toBe("approval-required");
  });

  it("pairs split packages whose cumulative recorded total still fits the approval", async () => {
    // The legit multi-package case the cumulative bound must keep: two 15 000 leaves charged at
    // their real values to a 30 500 approval, sent to the SSP as two packages — both pair.
    const t = await setup();
    ok(await approve(t, { kind: "lightning", invoice: BIG_INVOICE, maxFeeSats: 500 }));
    const htlc = htlcScript(t, BIG_PAYMENT_HASH);
    expect(errCode(await signFrost(t, lightningJob("split-a", 15_000, htlc)))).toBeUndefined();
    expect(errCode(await signFrost(t, lightningJob("split-b", 15_000, htlc)))).toBeUndefined();
    for (const [leafId, suffix] of [
      ["split-a", "0e21"],
      ["split-b", "0e22"],
    ] as const) {
      const id = `3f7b2e1c-1a2b-4c3d-8e4f-00000000${suffix}`;
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential packages
      const pkgs = await prepareOnly(t, id, leafId, SSP);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential packages
      expect(errCode(await signTransfer(t, id, pkgs))).toBeUndefined();
    }
  });

  it("D3 — a foreign share landing between the gate and the consume commit withholds the signature", async () => {
    // Reverse-order TOCTOU: instance B raises the leaf's record after A's package gate computes
    // the total but before A's consume commit — the CAS retry must re-total and refuse.
    const shared = createMemoryStore();
    const t = await setup(fakeKeystore(), shared);
    const tB = await restart(t, shared);
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000e30";
    const pkgsA = await prepareTransfer(t, idA, "leaf-r2", SSP, 1);
    await prepareOnly(tB, "3f7b2e1c-1a2b-4c3d-8e4f-000000000e31", "leaf-r2", SSP);
    // Interpose B's share commit between A's gate and A's consume commit.
    let fired = false;
    let interposed: string | undefined = "unreached";
    const original = shared.commit;
    shared.commit = async (ops) => {
      // oxlint-disable-next-line vitest/no-conditional-in-test -- the interposition needs a fire-once switch
      if (!fired && ops.some((op) => op.op === "put-record")) {
        fired = true;
        shared.commit = original;
        interposed = errCode(await signFrost(tB, refundJob("leaf-r2", SSP, 100_000)));
      }
      return original(ops);
    };
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBe("approval-required");
    expect(fired).toBe(true);
    expect(interposed).toBeUndefined();
  });

  it("a foreign share inflating the paired charged total between gate and commit revokes the pairing", async () => {
    // Same window against the cumulative bound: A's paired gate sees 30 001 charged; B raises the
    // sibling leaf's record to 30 000 before A's consume commit — the CAS re-check must refuse.
    const shared = createMemoryStore();
    const t = await setup(fakeKeystore(), shared);
    ok(await approve(t, { kind: "lightning", invoice: BIG_INVOICE, maxFeeSats: 500 }));
    const htlc = htlcScript(t, BIG_PAYMENT_HASH);
    expect(errCode(await signFrost(t, lightningJob("pair-a", 1, htlc)))).toBeUndefined();
    expect(errCode(await signFrost(t, lightningJob("pair-b", 1, htlc)))).toBeUndefined();
    const tB = await restart(t, shared);
    await prepareOnly(tB, "3f7b2e1c-1a2b-4c3d-8e4f-000000000e41", "pair-b", SSP);
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000e40";
    const pkgsA = await prepareTransfer(t, idA, "pair-a", SSP, 30_000);
    let fired = false;
    let interposed: string | undefined = "unreached";
    const original = shared.commit;
    shared.commit = async (ops) => {
      // oxlint-disable-next-line vitest/no-conditional-in-test -- the interposition needs a fire-once switch
      if (!fired && ops.some((op) => op.op === "put-record")) {
        fired = true;
        shared.commit = original;
        interposed = errCode(await signFrost(tB, refundJob("pair-b", SSP, 30_000)));
      }
      return original(ops);
    };
    // Charged total on the reloaded image: 30 000 + 30 000 > 30 500 — pairing revoked.
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBe("approval-required");
    expect(fired).toBe(true);
    expect(interposed).toBeUndefined();
  });

  it("the pre-sign cumulative gate refuses before the signer runs", async () => {
    // The consume-CAS re-check alone would still withhold this signature, so the response code
    // cannot tell the two layers apart — the signal is whether the signer ran at all. When
    // `signIdentity` signs a transfer package it drops the prepared transfer's leaf→receiver
    // whitelist; a package refused by the pre-sign gate never reaches it, so the refused leaf's
    // whitelist survives and a refund share for its recorded SSP receiver still signs.
    const t = await setup();
    ok(await approve(t, { kind: "lightning", invoice: BIG_INVOICE, maxFeeSats: 500 }));
    const htlc = htlcScript(t, BIG_PAYMENT_HASH);
    expect(errCode(await signFrost(t, lightningJob("pre-a", 1, htlc)))).toBeUndefined();
    expect(errCode(await signFrost(t, lightningJob("pre-b", 1, htlc)))).toBeUndefined();
    // Package 1: charged total = 30 000 + 1 = 30 001 ≤ 30 500 — paired.
    const idA = "3f7b2e1c-1a2b-4c3d-8e4f-000000000e60";
    const pkgsA = await prepareTransfer(t, idA, "pre-a", SSP, 30_000);
    expect(errCode(await signTransfer(t, idA, pkgsA))).toBeUndefined();
    // Package 2: cumulative charged total = 60 000 > 30 500 — refused. A per-package gate would
    // see only this package's own 30 000, pair, and reach the signer.
    const idB = "3f7b2e1c-1a2b-4c3d-8e4f-000000000e61";
    const pkgsB = await prepareTransfer(t, idB, "pre-b", SSP, 30_000);
    expect(errCode(await signTransfer(t, idB, pkgsB))).toBe("approval-required");
    // Signer untouched → the whitelist entry recorded at pre-b's prepare still stands, so this
    // share is whitelisted and produces no outflow. Had `signIdentity` run, its drop would have
    // removed the entry and the same share would re-derive as a lightning candidate — refused.
    expect(errCode(await signFrost(t, refundJob("pre-b", SSP, 30_000)))).toBeUndefined();
  });

  it("rejects a prepared set whose leaves resolve to the same signing key", async () => {
    const t = await setup();
    const result = await t.h.call(
      "spark.prepareTransfer",
      {
        account: t.account,
        request: {
          transferId: "3f7b2e1c-1a2b-4c3d-8e4f-000000000e50",
          leaves: [
            {
              leafId: "dup-1",
              key: { type: "leaf", leafId: "dup-k" },
              receiverIdentityPublicKey: SSP,
            },
            {
              leafId: "dup-2",
              key: { type: "leaf", leafId: "dup-k" },
              receiverIdentityPublicKey: SSP,
            },
          ],
        },
      },
      t.session,
    );
    expect(errCode(result)).toBe("invalid-input");
  });
});

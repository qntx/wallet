/**
 * The WD-085 evidence layer: one durable vault record per signing public key the Spark signer has
 * ever issued a share for, carrying the largest prevout any issued share claimed (`max`) and
 * whether a signed transfer package consumed the leaf (`consumed`).
 *
 * Why `max` bounds what a valid share can move: the taproot sighash commits the prevout amount and
 * the operators verify the share against the leaf's real value, so an understated claim produces a
 * share that can never execute — while every executable share records its true leaf value here. The
 * record is per vault (cross-device and vault-reset shares stay invisible) and only ever grows: a
 * garbage-high claim can wedge a leaf into always-requiring-approval but cannot widen it.
 */
import { utf8ToBytes } from "@noble/hashes/utils.js";

import type { KernelContext } from "../../commands/context.ts";
import { KernelError } from "../../errors.ts";
import type { KernelPlatform } from "../../platform.ts";
import type { Secret } from "../../secret/secret.ts";
import { wipe } from "../../secret/secret.ts";
import { expectKeys, headerFailure, headerObject } from "../../vault/header-codec.ts";
import type { StoredRecord, StoreOp, VaultImage } from "../../vault/store.ts";
import { openRecord, sealRecord } from "../../vault/vault.ts";

export const SPARK_LEAF_KIND = "spark-leaf";

const MAX_SATS = 2_100_000_000_000_000;
const ACCOUNT_ID = /^[0-9a-f]{16}\/[0-9]{1,10}\/(?:mainnet|regtest)$/;
const PUBKEY_ID = /^[0-9a-f]{66}$/;

export type SparkLeafEvidence = {
  /** Largest `prevouts[inputIndex].amount` any issued share for this key claimed. */
  readonly max: number;
  /** Whether a signed transfer package consumed the leaf. */
  readonly consumed: boolean;
};

/** The record id: `<walletId>/<groupIndex>/<network>/<compressed-pubkey-hex>`. */
export const sparkLeafRecordId = (account: string, pubkeyHex: string): string =>
  `${account}/${pubkeyHex}`;

const leafRecord = (image: VaultImage, id: string): StoredRecord | undefined =>
  image.records.find((record) => record.kind === SPARK_LEAF_KIND && record.id === id);

/** Strict public-header check: the id must equal `<a>/<k>` for the header's own `a` and `k`. */
export const parseSparkLeafHeader = (record: StoredRecord): void => {
  const object = headerObject(record.header);
  expectKeys(object, ["a", "k"]);
  const { a, k } = object;
  if (
    typeof a !== "string" ||
    !ACCOUNT_ID.test(a) ||
    typeof k !== "string" ||
    !PUBKEY_ID.test(k) ||
    record.id !== `${a}/${k}`
  ) {
    throw headerFailure();
  }
};

/** Strict sealed-body check; the caller wipes the plaintext. */
export const parseSparkLeafBody = (plaintext: Uint8Array): SparkLeafEvidence => {
  const object = headerObject(
    ((): string => {
      try {
        return new TextDecoder().decode(plaintext);
      } catch {
        throw headerFailure();
      }
    })(),
  );
  expectKeys(object, ["consumed", "max"]);
  const { consumed, max } = object;
  if (
    typeof max !== "number" ||
    !Number.isSafeInteger(max) ||
    max < 0 ||
    max > MAX_SATS ||
    typeof consumed !== "boolean"
  ) {
    throw headerFailure();
  }
  return { max, consumed };
};

const sealLeaf = (
  platform: KernelPlatform,
  dek: Secret,
  account: string,
  pubkeyHex: string,
  evidence: SparkLeafEvidence,
): StoredRecord => {
  const id = sparkLeafRecordId(account, pubkeyHex);
  const body = utf8ToBytes(JSON.stringify({ consumed: evidence.consumed, max: evidence.max }));
  try {
    return sealRecord(
      platform,
      dek,
      SPARK_LEAF_KIND,
      id,
      JSON.stringify({ a: account, k: pubkeyHex }),
      body,
    );
  } finally {
    wipe(body);
  }
};

/** The persisted evidence for one signing public key — `undefined` when nothing was ever issued. */
export const leafEvidence = (
  image: VaultImage,
  dek: Secret,
  account: string,
  pubkeyHex: string,
): SparkLeafEvidence | undefined => {
  const record = leafRecord(image, sparkLeafRecordId(account, pubkeyHex));
  if (record === undefined) {
    return undefined;
  }
  const plaintext = openRecord(dek, record);
  try {
    return parseSparkLeafBody(plaintext);
  } finally {
    wipe(plaintext);
  }
};

/**
 * The claim bound for a consumed leaf. A valid share must carry the leaf's real value, and that
 * value is what was already recorded when the consuming package signed — a claim above it (or a
 * prevout the caller declines to state) is the re-pairing path, never an honest retry: an honest
 * resend or renewal re-signs the same prevout.
 */
export const consumedViolation = (
  held: SparkLeafEvidence | undefined,
  claimed: number | undefined,
): boolean => held?.consumed === true && (claimed === undefined || claimed > held.max);

/**
 * The kernel's own input total for a prepared leaf set: Σ persisted `max` over the leaf public
 * keys. A leaf with no record contributes 0 — no share was ever issued for it, so no valid share
 * exists that could move it.
 */
export const leafSetTotal = (
  image: VaultImage,
  dek: Secret,
  account: string,
  leafPubkeys: ReadonlyArray<string>,
): number => {
  let total = 0;
  for (const pubkeyHex of leafPubkeys) {
    total += leafEvidence(image, dek, account, pubkeyHex)?.max ?? 0;
  }
  return total;
};

/**
 * Commits the ops `build` derives from the current image, retrying `conflict` with a rebuilt op
 * list: a concurrent writer (another account's evidence commit, a factor change) only moves the
 * revision, and the max/consumed updates are monotone merges over the reloaded image.
 */
const commitLeaves = async (
  ctx: KernelContext,
  build: () => ReadonlyArray<StoreOp>,
): Promise<void> => {
  for (let attempt = 0; ; attempt++) {
    const ops = build();
    if (ops.length === 0) {
      return;
    }
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- CAS retries are sequential by design
      await ctx.commit(ops);
      return;
    } catch (error) {
      if (error instanceof KernelError && error.code === "conflict" && attempt < 3) {
        continue;
      }
      throw error;
    }
  }
};

/**
 * Raises each key's persisted `max` to the largest claim the just-signed shares carried, and
 * re-checks the consumed-leaf claim bound on the image of every CAS attempt: a concurrent
 * consumption moves the revision, `expect-revision` fails, the image reloads, and a claim that
 * slipped past the pre-sign check is refused — the already-minted shares are withheld because the
 * error propagates before they return. Runs only after `signFrost` succeeded: a commit failure
 * withholds the shares from the caller, so no share can exist unrecorded.
 */
export const recordIssuedShares = async (
  ctx: KernelContext,
  dek: Secret,
  account: string,
  claims: ReadonlyMap<string, number | undefined>,
): Promise<void> =>
  commitLeaves(ctx, () => {
    const ops: StoreOp[] = [];
    for (const [pubkeyHex, claimed] of claims) {
      const held = leafEvidence(ctx.image, dek, account, pubkeyHex);
      if (consumedViolation(held, claimed)) {
        throw new KernelError(
          "approval-required",
          "consumed leaf: claim exceeds the recorded bound",
        );
      }
      if (claimed !== undefined && claimed > (held?.max ?? 0)) {
        ops.push({
          op: "put-record",
          record: sealLeaf(ctx.platform, dek, account, pubkeyHex, {
            max: claimed,
            consumed: held?.consumed ?? false,
          }),
        });
      }
    }
    return ops;
  });

/**
 * Marks the leaf public keys of a signed transfer package consumed. `revalidate` runs inside the
 * CAS build so a foreign write caught by `expect-revision` is re-checked against the reloaded image
 * — withholding the signature is the cross-instance package gate. Runs only after `signIdentity`
 * succeeded; a commit failure withholds the signature, so no signed package can exist with its
 * leaves still unmarked.
 */
export const consumeLeaves = async (
  ctx: KernelContext,
  dek: Secret,
  account: string,
  leafPubkeys: ReadonlyArray<string>,
  revalidate?: () => void,
): Promise<void> =>
  commitLeaves(ctx, () => {
    revalidate?.();
    const ops: StoreOp[] = [];
    for (const pubkeyHex of leafPubkeys) {
      const held = leafEvidence(ctx.image, dek, account, pubkeyHex);
      if (held?.consumed !== true) {
        ops.push({
          op: "put-record",
          record: sealLeaf(ctx.platform, dek, account, pubkeyHex, {
            max: held?.max ?? 0,
            consumed: true,
          }),
        });
      }
    }
    return ops;
  });

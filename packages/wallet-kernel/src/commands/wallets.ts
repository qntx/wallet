import { equalBytes } from "@noble/ciphers/utils.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import type { HDKey } from "@scure/bip32";

import type {
  CreateWithPasskeyParams,
  Factor,
  NullValue,
  RestoreWithPasskeyParams,
} from "@qntx/wallet/protocol";
import type { VaultWalletInfo } from "@qntx/wallet/types";

import { masterKey } from "../derive/hd.ts";
import { walletIdOf } from "../derive/wallet-id.ts";
import { KernelError } from "../errors.ts";
import { assertInitialFactor, requirePasskey } from "../platform.ts";
import type { KernelPlatform, PasskeyResult } from "../platform.ts";
import { corePrompt, corePromptFor, promptLocale } from "../prompts.ts";
import { decodeUtf8Secret, Secret, wipe } from "../secret/secret.ts";
import { randomEntropy } from "../seed/entropy.ts";
import { entropyFromMnemonic, mnemonicBytes, splitMnemonic } from "../seed/mnemonic.ts";
import { entropyFromPrf } from "../seed/passkey.ts";
import { withSeed } from "../seed/seed.ts";
import { wipePendingFactor } from "../session/session.ts";
import type { PendingFactor } from "../session/session.ts";
import { readAnchor, updateAnchor } from "../vault/anchor.ts";
import { factorPublicKey, wrapDek } from "../vault/factors.ts";
import { encodeHeader } from "../vault/headers.ts";
import type { EntropyHeader } from "../vault/headers.ts";
import type { StoredFactor, StoredRecord } from "../vault/store.ts";
import {
  establishOps,
  factorHeader,
  findWalletRecord,
  keystoreFactorRows,
  makeFactor,
  newFactorKek,
  sealRecord,
  verifyFactor,
  walletInfo,
} from "../vault/vault.ts";
import { promptText } from "./context.ts";
import type { Consent, KernelContext } from "./context.ts";
import { normalizePassphrase, passphraseText } from "./passphrase.ts";
import { openSession } from "./vault.ts";

async function deriveWalletMaterial(
  platform: KernelPlatform,
  entropy: Uint8Array,
  passphrase: Uint8Array | undefined,
): Promise<{ master: HDKey; walletId: string }> {
  return withSeed(platform.pbkdf2, entropy, passphraseText(passphrase), (seed) => {
    const master = masterKey(seed);
    if (master.publicKey === null) {
      throw new KernelError("integrity", "master key has no compressed public key");
    }
    return { master, walletId: walletIdOf(master.publicKey) };
  });
}

type WalletMaterial = {
  readonly walletId: string;
  readonly entropy: Uint8Array;
  /** NFKD UTF-8 bytes; absent for a wallet without a BIP-39 passphrase. */
  readonly passphrase: Uint8Array | undefined;
  readonly words: EntropyHeader["words"];
  readonly origin: EntropyHeader["origin"];
};

/** Entropy and passphrase → master → walletId. Neither buffer is consumed. */
export async function walletMaterial(
  platform: KernelPlatform,
  entropy: Uint8Array,
  passphrase: Uint8Array | undefined,
  origin: EntropyHeader["origin"],
  words: EntropyHeader["words"],
): Promise<WalletMaterial> {
  const { master, walletId } = await deriveWalletMaterial(platform, entropy, passphrase);
  try {
    return { walletId, entropy, passphrase, words, origin };
  } finally {
    master.wipePrivateData();
  }
}

export function walletInfoOf(
  material: WalletMaterial,
  backup: "none" | "passkey" | "mnemonic",
  createdAt: number,
): VaultWalletInfo {
  return walletInfo({
    walletId: material.walletId,
    origin: material.origin,
    words: material.words,
    backup,
    ...(material.passphrase === undefined ? {} : { passphrase: true as const }),
    createdAt,
  });
}

/** The `entropy` record payload: the entropy, then the passphrase bytes when there are any. */
export function walletSecretPlaintext(
  entropy: Uint8Array,
  passphrase: Uint8Array | undefined,
): Uint8Array {
  return passphrase === undefined ? new Uint8Array(entropy) : concatBytes(entropy, passphrase);
}

/** The entropy record for a new wallet, sealed under `dek`. Consumes nothing. */
export function walletRecord(
  ctx: KernelContext,
  dek: Secret,
  material: WalletMaterial,
  backup: "none" | "passkey" | "mnemonic",
  createdAt: number,
): StoredRecord {
  const header = encodeHeader({
    walletId: material.walletId,
    origin: material.origin,
    words: material.words,
    ...(material.passphrase === undefined ? {} : { passphrase: true as const }),
    backup,
    createdAt,
  });
  return sealRecord(
    ctx.platform,
    dek,
    "entropy",
    material.walletId,
    header,
    walletSecretPlaintext(material.entropy, material.passphrase),
  );
}

/**
 * The dynamic gate on every "create or import" command: with an uninitialized vault `factor` is
 * required and the command must commit through `init`; with an established vault `factor` must be
 * absent and the request must carry the live session.
 */
export function gate(
  ctx: KernelContext,
  factor: Factor | undefined,
  requestSession: string | undefined,
): { readonly uninitialized: boolean; readonly dek: Secret } {
  if (ctx.image.meta === undefined) {
    if (factor === undefined) {
      throw new KernelError("invalid-input", "an initial factor is required");
    }
    assertInitialFactor(ctx.platform, factor);
    return { uninitialized: true, dek: Secret.take(ctx.platform.random(32)) };
  }
  if (factor !== undefined) {
    throw new KernelError("invalid-input", "vault is already initialized");
  }
  const session = ctx.session.require(requestSession);
  return { uninitialized: false, dek: session.dek };
}

/**
 * Runs the body of a create/import command under `gate`. Any failure — `gate` itself or the body —
 * wipes the wire secret `inputs` (decoders wipe them on consumption, so a second wipe is harmless)
 * and a DEK the gate minted for a fresh vault; a live session DEK is never wiped.
 */
export async function gated<T>(
  ctx: KernelContext,
  factor: Factor | undefined,
  requestSession: string | undefined,
  inputs: ReadonlyArray<Uint8Array | undefined>,
  body: (gated: { readonly uninitialized: boolean; readonly dek: Secret }) => Promise<T>,
): Promise<T> {
  let result: { readonly uninitialized: boolean; readonly dek: Secret } | undefined;
  try {
    result = gate(ctx, factor, requestSession);
    return await body(result);
  } catch (error) {
    for (const input of inputs) {
      input?.fill(0);
    }
    if (result !== undefined && result.uninitialized) {
      result.dek.wipe();
    }
    throw error;
  }
}

/**
 * Commits a create/import command. On the uninitialized path the vault (meta + factor + records) is
 * established in ONE `init` commit; a racing establish makes the commit fail with `conflict` and
 * nothing is written. On the initialized path only the records are appended under the live session
 * DEK, guarded by `expect-revision`. Returns the session id.
 */
export async function commitRecords(
  ctx: KernelContext,
  gated: { readonly uninitialized: boolean; readonly dek: Secret },
  factor: Factor | undefined,
  records: StoredRecord[],
): Promise<string> {
  if (gated.uninitialized) {
    if (factor === undefined) {
      throw new KernelError("integrity", "unreachable: initial factor missing");
    }
    return establishVault(
      ctx,
      gated.dek,
      async () =>
        ctx.platform.keystore === undefined
          ? [await makeFactor(ctx.platform, factor, gated.dek)]
          : keystoreFactorRows(ctx.platform, gated.dek),
      records,
    );
  }
  await ctx.commit(records.map((record) => ({ op: "put-record" as const, record })));
  return ctx.session.current().id;
}

/**
 * Establishes the vault in one `init` commit and opens the session; wipes `dek` on failure. On a
 * keystore host the vault is uninitialized here and the kernel is the single writer, so every
 * hardware key this app left behind (a reinstall keeps iOS keychain items, a failed establish) is
 * cleared before the new key is sealed — and again if the commit that seals it fails. A later
 * failure (the anchor floor write) leaves the keys: the vault exists and stays openable.
 */
export async function establishVault(
  ctx: KernelContext,
  dek: Secret,
  factorRowsFor: () => Promise<StoredFactor[]>,
  records: ReadonlyArray<StoredRecord>,
): Promise<string> {
  const { keystore } = ctx.platform;
  let keyId: string;
  let revision: number;
  try {
    await keystore?.clear();
    // iOS keeps keychain items across reinstall and a store writer can put an erased image back:
    // establish at the anchor floor + 1 so an image sealed before an erase stays below it.
    const anchorState = await readAnchor(ctx.platform.anchor);
    revision = anchorState.revision + 1;
    const established = establishOps(ctx.platform, await factorRowsFor(), records, revision);
    ({ keyId } = established);
    await ctx.commit(established.ops, { dek });
  } catch (error) {
    dek.wipe();
    // Best effort; the establish error is the one the caller needs.
    await keystore?.clear().catch(() => undefined);
    throw error;
  }
  // The kernel itself sealed this image — raising the floor does not need an authenticated
  // session, and the counters reset with the vault that owns them. This runs outside the catch
  // above: the init already landed, so an anchor failure must not wipe hardware keys for a vault
  // that now exists.
  try {
    await updateAnchor(ctx.platform.anchor, (state) => ({
      revision: Math.max(state.revision, revision),
      failedAttempts: 0,
      lastFailureAt: 0,
    }));
  } catch (error) {
    dek.wipe();
    throw error;
  }
  return openSession(ctx, dek, keyId);
}

export function ensureNewWallet(ctx: KernelContext, walletId: string): void {
  if (findWalletRecord(ctx.image, walletId) !== undefined) {
    throw new KernelError("already-exists", "wallet already exists");
  }
}

/** Compares every quiz position in order; a mismatch never skips the positions after it. */
export function quizAnswersMatch(
  expected: ReadonlyArray<Uint8Array>,
  answers: ReadonlyArray<Uint8Array>,
): boolean {
  let allMatch = true;
  for (const [index, expectedWord] of expected.entries()) {
    const answer = answers[index];
    const matches =
      answer !== undefined &&
      answer.length === expectedWord.length &&
      equalBytes(answer, expectedWord);
    allMatch = matches && allMatch;
  }
  return allMatch;
}

/** Three distinct quiz positions via rejection sampling on whole bytes. */
export function quizPositions(
  random: KernelPlatform["random"],
  count: number,
): [number, number, number] {
  const limit = 256 - (256 % count);
  const picked = new Set<number>();
  while (picked.size < 3) {
    const draw = random(4);
    for (let i = 0; i < 4 && picked.size < 3; i++) {
      const b = draw[i];
      if (b !== undefined && b < limit) {
        picked.add(b % count);
      }
    }
  }
  const [a, b, c] = [...picked];
  return [a ?? 0, b ?? 0, c ?? 0];
}

/**
 * Factor material for an uninitialized-vault `createMnemonic`: the KEK is derived now (600k PBKDF2
 * must not run twice) and held in the draft until confirm/discard/lock. The password policy applies
 * inside `newFactorKek` because the factor is being created.
 */
export async function pendingFactorOf(ctx: KernelContext, factor: Factor): Promise<PendingFactor> {
  assertInitialFactor(ctx.platform, factor);
  if (factor.kind === "device") {
    return { kind: "device" };
  }
  if (factor.kind === "hardware") {
    throw new KernelError("unsupported", "this host chooses its own vault factors");
  }
  const material = await newFactorKek(ctx.platform, factor);
  return material.kind === "password"
    ? { kind: "password", kek: Secret.take(material.kek), salt: material.salt }
    : { kind: "passkey", kek: Secret.take(material.kek), credentialId: material.credentialId };
}

export async function createMnemonic(
  ctx: KernelContext,
  params: { words: 12 | 24; factor?: Factor },
  requestSession: string | undefined,
): Promise<{ draft: string; words: Uint8Array; quiz: ReadonlyArray<number> }> {
  const uninitialized = ctx.image.meta === undefined;
  let pendingFactor: PendingFactor | undefined;
  if (uninitialized) {
    if (params.factor === undefined) {
      throw new KernelError("invalid-input", "an initial factor is required");
    }
    pendingFactor = await pendingFactorOf(ctx, params.factor);
  } else {
    if (params.factor !== undefined) {
      throw new KernelError("invalid-input", "vault is already initialized");
    }
    ctx.session.require(requestSession);
  }
  const entropy = randomEntropy(params.words, ctx.platform.random);
  const mnemonic = mnemonicBytes(entropy);
  const wordList = splitMnemonic(mnemonic);
  const quiz = quizPositions(ctx.platform.random, wordList.length);
  const expected = quiz.map((position) => Uint8Array.from(wordList[position] ?? []));
  const id = bytesToHex(ctx.platform.random(16));
  try {
    ctx.session.putDraft(id, {
      kind: "mnemonic",
      entropy: Secret.take(entropy),
      words: params.words,
      quiz,
      expected,
      pendingFactor,
    });
  } catch (error) {
    wipe(mnemonic);
    throw error;
  }
  return { draft: id, words: mnemonic, quiz };
}

/**
 * Turns a draft's pending factor into its stored rows once the DEK exists: a software factor's
 * header gets the public key derived from the held KEK, and the DEK wraps to that key. A `device`
 * pending factor builds the full keystore row set (device plus hardware when supported).
 */
export async function storedFactorsForPending(
  ctx: KernelContext,
  pending: PendingFactor,
  dek: Secret,
): Promise<StoredFactor[]> {
  if (pending.kind === "device") {
    return keystoreFactorRows(ctx.platform, dek);
  }
  const id = bytesToHex(ctx.platform.random(16));
  const publicKey = pending.kek.use((kek) => factorPublicKey(kek));
  const header = factorHeader(pending, publicKey, ctx.platform.now());
  const sealed = wrapDek(dek, publicKey, { kind: pending.kind, id, header }, ctx.platform.random);
  return [{ kind: pending.kind, id, header, sealed }];
}

export async function confirmMnemonic(
  ctx: KernelContext,
  params: { draft: string; answers: ReadonlyArray<Uint8Array>; passphrase?: Uint8Array },
): Promise<{ wallet: VaultWalletInfo; session: string }> {
  const passphrase =
    params.passphrase === undefined ? undefined : normalizePassphrase(params.passphrase);
  try {
    return await confirmWithPassphrase(ctx, params, passphrase);
  } finally {
    if (passphrase !== undefined) {
      wipe(passphrase);
    }
  }
}

async function confirmWithPassphrase(
  ctx: KernelContext,
  params: { draft: string; answers: ReadonlyArray<Uint8Array> },
  passphrase: Uint8Array | undefined,
): Promise<{ wallet: VaultWalletInfo; session: string }> {
  const draft = ctx.session.getDraft(params.draft, "mnemonic");
  const allMatch = quizAnswersMatch(draft.expected, params.answers);
  for (const answer of params.answers) {
    wipe(answer);
  }
  if (!allMatch) {
    // Wrong answers keep the draft so the user can try again.
    throw new KernelError("invalid-input", "backup confirmation failed");
  }
  const taken = ctx.session.takeDraft(params.draft, "mnemonic");
  try {
    const entropy = taken.entropy.use((bytes) => new Uint8Array(bytes));
    const material = await walletMaterial(
      ctx.platform,
      entropy,
      passphrase,
      "mnemonic",
      taken.words,
    );
    try {
      ensureNewWallet(ctx, material.walletId);
      const createdAt = ctx.platform.now();
      // The quiz just proved the user wrote the words down.
      const { pendingFactor } = taken;
      if (pendingFactor !== undefined) {
        const dek = Secret.take(ctx.platform.random(32));
        try {
          const record = walletRecord(ctx, dek, material, "mnemonic", createdAt);
          const session = await establishVault(
            ctx,
            dek,
            async () => storedFactorsForPending(ctx, pendingFactor, dek),
            [record],
          );
          return { wallet: walletInfoOf(material, "mnemonic", createdAt), session };
        } catch (error) {
          // establishVault wipes the DEK on its own failures; this covers a walletRecord throw.
          dek.wipe();
          throw error;
        }
      }
      const session = ctx.session.current();
      const record = walletRecord(ctx, session.dek, material, "mnemonic", createdAt);
      await ctx.commit([{ op: "put-record", record }]);
      return { wallet: walletInfoOf(material, "mnemonic", createdAt), session: session.id };
    } finally {
      wipe(entropy);
    }
  } finally {
    taken.entropy.wipe();
    for (const expected of taken.expected) {
      wipe(expected);
    }
    if (taken.pendingFactor !== undefined) {
      wipePendingFactor(taken.pendingFactor);
    }
  }
}

export function discardDraft(ctx: KernelContext, params: { draft: string }): NullValue {
  ctx.session.dropDraft(params.draft);
  return null;
}

export function mnemonicWords(entropy: Uint8Array): EntropyHeader["words"] {
  const words = (entropy.length / 4) * 3;
  if (words !== 12 && words !== 15 && words !== 18 && words !== 21 && words !== 24) {
    throw new KernelError("integrity", "invalid entropy length");
  }
  return words;
}

export async function importMnemonic(
  ctx: KernelContext,
  params: { mnemonic: Uint8Array; passphrase?: Uint8Array; factor?: Factor },
  requestSession: string | undefined,
): Promise<{ wallet: VaultWalletInfo; session: string }> {
  return gated(
    ctx,
    params.factor,
    requestSession,
    [params.mnemonic, params.passphrase],
    async (gated) => {
      const text = decodeUtf8Secret(params.mnemonic); // wipes `params.mnemonic`
      let passphrase: Uint8Array | undefined;
      let entropy: Uint8Array | undefined;
      try {
        passphrase =
          params.passphrase === undefined ? undefined : normalizePassphrase(params.passphrase);
        entropy = entropyFromMnemonic(text);
        const material = await walletMaterial(
          ctx.platform,
          entropy,
          passphrase,
          "mnemonic",
          mnemonicWords(entropy),
        );
        ensureNewWallet(ctx, material.walletId);
        const createdAt = ctx.platform.now();
        // An imported mnemonic is already written down somewhere: backup is "mnemonic".
        const record = walletRecord(ctx, gated.dek, material, "mnemonic", createdAt);
        const session = await commitRecords(ctx, gated, params.factor, [record]);
        return { wallet: walletInfoOf(material, "mnemonic", createdAt), session };
      } finally {
        if (entropy !== undefined) {
          wipe(entropy);
        }
        if (passphrase !== undefined) {
          wipe(passphrase);
        }
      }
    },
  );
}

const PURPOSE_WALLET = 0x01;

/** The PRF output that becomes a passkey wallet's entropy, plus whether the credential syncs. */
type WalletPrf = { readonly prfWallet: Uint8Array; readonly synced: boolean };

/**
 * One platform ceremony's wallet PRF: the result must be user-verified and carry a 32-byte `first`
 * output; anything else is an authenticator without usable PRF support (`passkey-prf-unsupported`).
 * The unused `second` output is wiped.
 */
function walletPrfOf(result: PasskeyResult): WalletPrf {
  if (result.second !== undefined) {
    wipe(result.second);
  }
  if (!result.userVerified || result.first?.length !== 32) {
    if (result.first !== undefined) {
      wipe(result.first);
    }
    throw new KernelError("passkey-prf-unsupported", "the passkey returned no verified PRF output");
  }
  return { prfWallet: result.first, synced: result.synced };
}

/**
 * The kernel-run wallet ceremony (React Native): the PRF output is produced and consumed here and
 * never crosses the channel. Create registers a discoverable credential whose user handle starts
 * with the wallet purpose byte; an authenticator that evaluates PRF only on assertion gets one
 * follow-up assertion of the new credential. Restore asserts any credential for the RP and accepts
 * only a wallet-purpose one — a vault or backup credential would silently derive another wallet.
 */
async function walletCeremony(
  ctx: KernelContext,
  params: Extract<CreateWithPasskeyParams | RestoreWithPasskeyParams, { ceremony: "kernel" }>,
): Promise<WalletPrf> {
  const passkey = requirePasskey(ctx.platform);
  const salts = { first: utf8ToBytes(params.walletSalt) };
  if ("name" in params) {
    const created = await passkey.create({
      rpId: params.rpId,
      rpName: params.rpName,
      userId: concatBytes(new Uint8Array([PURPOSE_WALLET]), ctx.platform.random(15)),
      userName: params.name,
      salts,
    });
    if (created.first !== undefined) {
      return walletPrfOf(created);
    }
    return walletPrfOf(
      await passkey.get({ rpId: params.rpId, allowCredentials: [created.credentialId], salts }),
    );
  }
  const asserted = await passkey.get({ rpId: params.rpId, allowCredentials: undefined, salts });
  if (asserted.userHandle?.[0] !== PURPOSE_WALLET) {
    for (const output of [asserted.first, asserted.second]) {
      if (output !== undefined) {
        wipe(output);
      }
    }
    throw new KernelError("wrong-passkey", "the passkey is not a wallet credential");
  }
  return walletPrfOf(asserted);
}

/**
 * Creates or restores a passkey wallet. The ceremony runs where the platform puts it: in the kernel
 * when a platform authenticator exists, in the host (evidence on the wire) otherwise — the other
 * shape is `unsupported`.
 */
export async function createWithPasskey(
  ctx: KernelContext,
  params: CreateWithPasskeyParams | RestoreWithPasskeyParams,
  requestSession: string | undefined,
): Promise<{ wallet: VaultWalletInfo; session: string }> {
  if (ctx.platform.desktop === true) {
    throw new KernelError("unsupported", "desktop vaults do not use passkeys");
  }
  if ((ctx.platform.passkey !== undefined) !== (params.ceremony === "kernel")) {
    throw new KernelError("unsupported", "this platform runs passkey ceremonies elsewhere");
  }
  return gated(
    ctx,
    params.factor,
    requestSession,
    params.ceremony === "host" ? [params.prfWallet] : [],
    async (gated) => {
      const prf: WalletPrf =
        params.ceremony === "kernel" ? await walletCeremony(ctx, params) : params;
      const entropy = entropyFromPrf(prf.prfWallet);
      try {
        const material = await walletMaterial(ctx.platform, entropy, undefined, "passkey", 12);
        ensureNewWallet(ctx, material.walletId);
        const createdAt = ctx.platform.now();
        // Only a synced passkey backs the wallet up; a device-bound credential dies with the device.
        const backup = prf.synced ? "passkey" : "none";
        const record = walletRecord(ctx, gated.dek, material, backup, createdAt);
        const session = await commitRecords(ctx, gated, params.factor, [record]);
        return { wallet: walletInfoOf(material, backup, createdAt), session };
      } finally {
        wipe(entropy);
      }
    },
  );
}

export async function deleteWallet(
  ctx: KernelContext,
  params: { verify: Factor; walletId: string },
  requestSession: string | undefined,
  consent?: Consent,
): Promise<NullValue> {
  const { dek } = ctx.session.require(requestSession);
  if (consent !== undefined) {
    await consent.ask({
      method: "wallet.delete",
      walletId: params.walletId,
      ...promptText(corePrompt(promptLocale(consent.locale), "delete-wallet")),
    });
  }
  await verifyFactor(
    ctx,
    params.verify,
    dek,
    corePromptFor(ctx.platform.keystore, "delete-wallet"),
  );
  consent?.check();
  const record = findWalletRecord(ctx.image, params.walletId);
  if (record === undefined) {
    throw new KernelError("not-found", "record not found");
  }
  // The wallet row (any custody) and every module record derived from this wallet go in ONE
  // commit — a partial deletion can never land. Reconciliation forgets the evicted live state.
  // Deleting an externally signed wallet never touches the device or the cards themselves.
  const extras = ctx.modules.flatMap((module) =>
    module.walletDeleteOps(ctx.image, params.walletId, "delete"),
  );
  await ctx.commit([{ op: "delete-record", kind: record.kind, id: params.walletId }, ...extras]);
  return null;
}

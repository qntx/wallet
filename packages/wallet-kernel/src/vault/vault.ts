import { equalBytes } from "@noble/ciphers/utils.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";

import type { Factor } from "@qntx/wallet/protocol";
import type { FactorInfo, VaultWalletInfo } from "@qntx/wallet/types";

import { KernelError } from "../errors.ts";
import { assertFactorKindAvailable, requireDevice, requireKeystore } from "../platform.ts";
import type { KernelPlatform, KeystorePrompt, KeyUse } from "../platform.ts";
import { corePromptFor } from "../prompts.ts";
import { Secret, wipe } from "../secret/secret.ts";
import { readAnchor, updateAnchor } from "./anchor.ts";
import type { AnchorState } from "./anchor.ts";
import { open, recordContext, seal } from "./envelope.ts";
import {
  assertPasswordPolicy,
  factorBindingOk,
  factorHeaderPublicKey,
  factorPublicKey,
  passkeyKek,
  passwordKek,
  unwrapDek,
  wrapDek,
} from "./factors.ts";
import type { EntropyHeader, Slip39Header } from "./headers.ts";
import {
  encodeHeader,
  parseEntropyHeader,
  parseKeystoreFactorHeader,
  parseSlip39Header,
  parsePasskeyFactorHeader,
  parsePasswordFactorHeader,
} from "./headers.ts";
import { isManifestRecord } from "./manifest.ts";
import type { StoredFactor, StoredRecord, StoreOp, VaultImage, VaultMeta } from "./store.ts";
import { CARD_WALLET_KIND, VAULT_FORMAT } from "./store.ts";

/** Consecutive password failures → enforced wait: 30 s, 60 s, then 300 s from the 5th failure. */
const BACKOFF_MS = [30_000, 60_000, 300_000];
const FAILURES_BEFORE_BACKOFF = 5;

/**
 * The wall-clock wait after `failedAttempts` counted failures. The deadline is derived from the
 * stored `lastFailureAt` (not a stored retryAt), so a clock that moved backwards stays limited.
 */
function backoffDelay(failedAttempts: number): number {
  return failedAttempts >= FAILURES_BEFORE_BACKOFF
    ? (BACKOFF_MS[Math.min(failedAttempts - FAILURES_BEFORE_BACKOFF, BACKOFF_MS.length - 1)] ??
        300_000)
    : 0;
}

/**
 * The shared limiter for password attempts on the anchor's counters: an attempt rejected while
 * backoff is armed is `rate-limited` — it never ran PBKDF2 so it is not counted and cannot push the
 * horizon forward.
 */
function assertPasswordAttemptAllowed(platform: KernelPlatform, counters: AnchorState): void {
  const retryAt = counters.lastFailureAt + backoffDelay(counters.failedAttempts);
  if (platform.now() < retryAt) {
    throw new KernelError("rate-limited", "too many wrong passwords", retryAt);
  }
}

export const PASSWORD_FACTOR_ITERATIONS = 600000;

function factorId(random: KernelPlatform["random"]): string {
  return bytesToHex(random(16));
}

/**
 * A new factor's KEK plus the public header material. The KEK is caller-owned (wipe it or hand it
 * to `Secret.take`); the password variant's raw `salt` must be wiped after encoding.
 */
export type FactorKekMaterial =
  | { readonly kind: "password"; readonly kek: Uint8Array; readonly salt: Uint8Array }
  | { readonly kind: "passkey"; readonly kek: Uint8Array; readonly credentialId: Uint8Array }
  | { readonly kind: "device"; readonly kek: Uint8Array; readonly sealedKek: Uint8Array }
  | { readonly kind: "hardware"; readonly kek: Uint8Array; readonly sealedKek: Uint8Array };

export type SoftwareFactor = Exclude<Factor, { readonly kind: "device" | "hardware" }>;
type SoftwareKekMaterial = Exclude<FactorKekMaterial, { readonly kind: "device" | "hardware" }>;
type KeystoreKekMaterial = Extract<FactorKekMaterial, { readonly kind: "device" | "hardware" }>;

/**
 * The single "derive KEK for a new software factor" path, shared by `makeFactor` and mnemonic-draft
 * pending factors. The password policy applies only here: factor creation. `factor`'s secret bytes
 * are consumed (wiped) by the KDFs.
 */
export async function newFactorKek(
  platform: KernelPlatform,
  factor: SoftwareFactor,
): Promise<SoftwareKekMaterial> {
  assertFactorKindAvailable(platform, factor.kind);
  if (factor.kind === "password") {
    assertPasswordPolicy(factor.password);
    const salt = platform.random(16);
    const kek = await passwordKek(factor.password, salt, platform.pbkdf2);
    return { kind: "password", kek, salt };
  }
  const kek = passkeyKek(factor.prf, factor.credentialId);
  return { kind: "passkey", kek, credentialId: factor.credentialId };
}

/**
 * A keystore factor's KEK: 32 random bytes sealed by the platform keystore under key alias `id`
 * (the factor id) with `use`'s protection — silent for `device`, a presence prompt for `hardware`.
 * Only the sealed form is stored — in the public header, beside the X25519 key the DEK wraps to, so
 * rotation never needs a prompt.
 */
export async function newKeystoreKek(
  platform: KernelPlatform,
  id: string,
  use: KeyUse,
): Promise<KeystoreKekMaterial> {
  const keystore = requireKeystore(platform);
  assertFactorKindAvailable(platform, use.protection === "device" ? "device" : "hardware");
  const kek = platform.random(32);
  try {
    const sealedKek = await keystore.seal(id, kek, use);
    return { kind: use.protection === "device" ? "device" : "hardware", kek, sealedKek };
  } catch (error) {
    wipe(kek);
    throw error;
  }
}

/**
 * A desktop device factor's KEK: 32 random bytes sealed by the host-private device store. Unlike
 * the native keystore there is no alias or probe: the sealed envelope itself is the only artifact,
 * and removing the row needs no OS operation.
 */
export async function newDesktopKek(
  platform: KernelPlatform,
  id: string,
): Promise<Extract<FactorKekMaterial, { readonly kind: "device" }>> {
  const device = requireDevice(platform);
  assertFactorKindAvailable(platform, "device");
  const kek = platform.random(32);
  try {
    const sealedKek = await device.seal(id, kek);
    return { kind: "device", kek, sealedKek };
  } catch (error) {
    wipe(kek);
    throw error;
  }
}

type FactorHeaderMaterial =
  | { readonly kind: "password"; readonly salt: Uint8Array }
  | { readonly kind: "passkey"; readonly credentialId: Uint8Array }
  | { readonly kind: "device"; readonly sealedKek: Uint8Array }
  | { readonly kind: "hardware"; readonly sealedKek: Uint8Array };

/** Public header text for a new factor (raw bytes → base64url). `publicKey` is not consumed. */
export function factorHeader(
  material: FactorHeaderMaterial,
  publicKey: Uint8Array,
  createdAt: number,
): string {
  const pk = base64urlnopad.encode(publicKey);
  if (material.kind === "password") {
    return encodeHeader({
      salt: base64urlnopad.encode(material.salt),
      iterations: PASSWORD_FACTOR_ITERATIONS,
      publicKey: pk,
      createdAt,
    });
  }
  if (material.kind === "device" || material.kind === "hardware") {
    return encodeHeader({
      sealedKek: base64urlnopad.encode(material.sealedKek),
      publicKey: pk,
      createdAt,
    });
  }
  return encodeHeader({
    credentialId: base64urlnopad.encode(material.credentialId),
    publicKey: pk,
    createdAt,
  });
}

/**
 * The stored row for a factor whose KEK material exists: header with the KEK's public wrapping key,
 * the DEK wrapped to it. Wipes the material's KEK and password salt.
 */
export function factorRow(
  platform: KernelPlatform,
  material: FactorKekMaterial,
  id: string,
  dek: Secret,
): StoredFactor {
  try {
    const publicKey = factorPublicKey(material.kek);
    const header = factorHeader(material, publicKey, platform.now());
    const sealed = wrapDek(dek, publicKey, { kind: material.kind, id, header }, platform.random);
    return { kind: material.kind, id, header, sealed };
  } finally {
    wipe(material.kek);
    if (material.kind === "password") {
      wipe(material.salt);
    }
  }
}

/** Builds a new factor record wrapping `dek`. The id comes first: it is the keystore key alias. */
export async function makeFactor(
  platform: KernelPlatform,
  factor: Factor,
  dek: Secret,
): Promise<StoredFactor> {
  const id = factorId(platform.random);
  const material = await factorKekFor(platform, factor, id);
  return factorRow(platform, material, id, dek);
}

async function factorKekFor(
  platform: KernelPlatform,
  factor: Factor,
  id: string,
): Promise<FactorKekMaterial> {
  if (factor.kind === "device") {
    return platform.keystore === undefined
      ? newDesktopKek(platform, id)
      : newKeystoreKek(platform, id, { protection: "device" });
  }
  if (factor.kind === "hardware") {
    return newKeystoreKek(platform, id, {
      protection: "presence",
      prompt: corePromptFor(platform.keystore, "create")(),
    });
  }
  return newFactorKek(platform, factor);
}

/**
 * The factor rows a fresh vault on a keystore host starts with: always the silent `device` row,
 * plus the verifying `hardware` row when the device can show a presence prompt. A `cancelled` (or
 * any other) hardware-seal rejection aborts the establish — the caller's clear-on-failure path
 * drops the keys already made; `verification-unavailable` (no lock screen) leaves device only.
 */
export async function keystoreFactorRows(
  platform: KernelPlatform,
  dek: Secret,
): Promise<StoredFactor[]> {
  const device = await makeFactor(platform, { kind: "device" }, dek);
  try {
    const hardware = await makeFactor(platform, { kind: "hardware" }, dek);
    return [device, hardware];
  } catch (error) {
    if (error instanceof KernelError && error.code === "verification-unavailable") {
      return [device];
    }
    throw error;
  }
}

/**
 * KEK for an existing factor record; `factor`'s secret bytes are consumed. A `device` factor opens
 * its keystore key silently; a `hardware` factor runs the presence ceremony with the prompt the
 * caller rendered.
 */
async function kekFor(
  platform: KernelPlatform,
  factor: Factor,
  stored: StoredFactor,
  prompt: () => KeystorePrompt,
): Promise<Uint8Array> {
  if (factor.kind === "device") {
    const { sealedKek } = parseKeystoreFactorHeader(stored.header);
    const sealed = base64urlnopad.decode(sealedKek);
    return platform.keystore === undefined
      ? requireDevice(platform).open(stored.id, sealed)
      : platform.keystore.open(stored.id, sealed, { protection: "device" });
  }
  if (factor.kind === "hardware") {
    const { sealedKek } = parseKeystoreFactorHeader(stored.header);
    return requireKeystore(platform).open(stored.id, base64urlnopad.decode(sealedKek), {
      protection: "presence",
      prompt: prompt(),
    });
  }
  if (factor.kind === "password") {
    const { salt } = parsePasswordFactorHeader(stored.header);
    return passwordKek(factor.password, base64urlnopad.decode(salt), platform.pbkdf2);
  }
  return passkeyKek(factor.prf, factor.credentialId);
}

/**
 * One record's authenticated plaintext from an unlock or reconcile pass. The vault layer opens
 * every record (AEAD bound to context plus the raw header) without interpreting kind or payload —
 * the composition point decides which module claims each plaintext and wipes the rest.
 */
export type OpenedRecord = {
  readonly kind: string;
  readonly id: string;
  readonly header: string;
  readonly plaintext: Uint8Array;
};

/**
 * Unlocks the vault: factor unwrap against the caller-supplied fresh image. Returns the DEK and the
 * vault keyId for the session; record and factor authentication happens in the reconcile pass that
 * follows (every row is "new" to an empty live state).
 *
 * Password attempts are rate-limited on the anchor's counters: with no password factor the attempt
 * is `invalid-input` and never counted; an attempt rejected while backoff is armed is
 * `rate-limited` and never counted; a real miss atomically increments `failedAttempts` in the
 * anchor (a store writer cannot rewind it away) and a success clears a nonzero counter. Passkey and
 * hardware unlock are never gated or counted — the platform rate-limits its own prompt.
 */
export async function unlock(
  platform: KernelPlatform,
  image: VaultImage,
  factor: Factor,
): Promise<{ dek: Secret; keyId: string }> {
  const { meta } = image;
  if (meta === undefined) {
    throw new KernelError("invalid-input", "vault is not initialized");
  }

  assertFactorKindAvailable(platform, factor.kind);
  let dek: Secret | undefined;
  if (factor.kind === "device" || factor.kind === "hardware") {
    const stored = image.factors.find((f) => f.kind === factor.kind);
    if (stored === undefined) {
      throw new KernelError("not-found", `no ${factor.kind} factor exists`);
    }
    const kek = await kekFor(platform, factor, stored, corePromptFor(platform.keystore, "unlock"));
    try {
      dek = unwrapDek(kek, stored);
    } finally {
      wipe(kek);
    }
  } else if (factor.kind === "password") {
    const passwords = image.factors.filter((stored) => stored.kind === "password");
    if (passwords.length === 0) {
      throw new KernelError("invalid-input", "no password factor exists");
    }
    const counters = await readAnchor(platform.anchor);
    assertPasswordAttemptAllowed(platform, counters);
    for (const stored of passwords) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- factors are tried sequentially, not in parallel
      const kek = await kekFor(
        platform,
        factor,
        stored,
        corePromptFor(platform.keystore, "unlock"),
      );
      try {
        dek = unwrapDek(kek, stored);
        break;
      } catch (error) {
        // `wrong-password` (the derived key missed the factor's public key) tries the next
        // password factor; corruption-marked integrity failures abort the attempt entirely.
        if (!(error instanceof KernelError) || error.code !== "wrong-password") {
          throw error;
        }
      } finally {
        wipe(kek);
      }
    }
    if (dek === undefined) {
      const at = platform.now();
      await updateAnchor(platform.anchor, (state) => ({
        ...state,
        failedAttempts: state.failedAttempts + 1,
        lastFailureAt: at,
      }));
      throw new KernelError("wrong-password", "password did not open the vault");
    }
    if (counters.failedAttempts !== 0) {
      await updateAnchor(platform.anchor, (state) => ({
        ...state,
        failedAttempts: 0,
        lastFailureAt: 0,
      }));
    }
  } else {
    const wanted = base64urlnopad.encode(factor.credentialId);
    const stored = image.factors.find((f) => f.kind === "passkey" && credentialIdOf(f) === wanted);
    if (stored === undefined) {
      wipe(factor.prf);
      throw new KernelError("wrong-passkey", "no passkey factor matches the credential");
    }
    const kek = await kekFor(platform, factor, stored, corePromptFor(platform.keystore, "unlock"));
    try {
      dek = unwrapDek(kek, stored);
    } finally {
      wipe(kek);
    }
  }

  return { dek, keyId: meta.keyId };
}

function credentialIdOf(stored: StoredFactor): string | undefined {
  try {
    return parsePasskeyFactorHeader(stored.header).credentialId;
  } catch {
    return undefined;
  }
}

/**
 * The slice of the kernel context a factor verification needs. Structural so `KernelContext`
 * satisfies it — vault.ts stays below the command layer.
 */
export type VerifyContext = {
  readonly platform: KernelPlatform;
  readonly image: VaultImage;
  readonly commit: (ops: ReadonlyArray<StoreOp>) => Promise<void>;
  readonly session: { readonly touch: () => void };
};

/**
 * Re-verifies a factor against the live session DEK: unwrap with the factor KEK and constant-time
 * compare. A public-key miss — `wrong-password`/`wrong-passkey` — tries the next candidate; every
 * other failure (including corruption-marked integrity) propagates immediately. When no candidate
 * matched, the miss is reported by factor kind: `wrong-password` (or `invalid-input` when no
 * password factor exists), `wrong-passkey`, or for hardware `not-found` (no hardware factor) /
 * `integrity` (the keystore opened a KEK for another DEK). `prompt` renders the system verification
 * text and runs only for hardware. Password re-verification shares `unlock`'s rate limiting: the
 * same armed-backoff rejection, the same atomic `failedAttempts` increment on a miss and the same
 * clearing write on a success — all against the vault anchor, not the store. A success is the one
 * event that re-arms the idle deadline on a keystore host — the verification proved presence the
 * runtime cannot forge — so it touches the session itself; every other caller-side touch stays a
 * presence-marked-method decision of the request loop.
 */
export async function verifyFactor(
  ctx: VerifyContext,
  factor: Factor,
  dek: Secret,
  prompt: () => KeystorePrompt,
): Promise<void> {
  const { platform, image, commit } = ctx;
  // Checked before anything else: a device factor proves no presence, so it can never verify —
  // the protocol's `verifier` validator rejects it on the wire, and this is the kernel's own gate.
  if (factor.kind === "device") {
    throw new KernelError("invalid-input", "the device factor cannot verify");
  }
  assertFactorKindAvailable(platform, factor.kind);
  const candidates = image.factors.filter((stored) => {
    if (factor.kind !== stored.kind) {
      return false;
    }
    return (
      factor.kind !== "passkey" ||
      credentialIdOf(stored) === base64urlnopad.encode(factor.credentialId)
    );
  });
  let counters: AnchorState | undefined;
  if (factor.kind === "password" && candidates.length > 0) {
    if (image.meta === undefined) {
      throw new KernelError("invalid-input", "vault is not initialized");
    }
    counters = await readAnchor(platform.anchor);
    assertPasswordAttemptAllowed(platform, counters);
  }
  let verified = false;
  for (const stored of candidates) {
    let kek: Uint8Array;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- factors are tried sequentially, not in parallel
      kek = await kekFor(platform, factor, stored, prompt);
    } catch (error) {
      // A hardware key the keystore reports dead is dropped — while another factor can still open
      // the vault (never the last one) — and the operation reports `verification-unavailable`.
      if (
        factor.kind === "hardware" &&
        error instanceof KernelError &&
        error.code === "factor-invalidated" &&
        image.factors.length > 1
      ) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential: the row dies before the key
        await commit([{ op: "delete-factor", id: stored.id }]);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential: the row dies before the key
        await platform.keystore?.remove(stored.id).catch(() => undefined);
        throw new KernelError("verification-unavailable", "the verifying factor is gone");
      }
      throw error;
    }
    try {
      // The session can end while the system prompt is up: its DEK is then wiped, and the
      // operation fails as locked rather than comparing against nothing.
      if (dek.wiped) {
        throw new KernelError("locked", "the session ended during verification");
      }
      const opened = unwrapDek(kek, stored);
      try {
        verified = opened.use((a) => dek.use((b) => equalBytes(a, b)));
      } finally {
        opened.wipe();
      }
      /* `verified === false` is unreachable — reconcile only admits factor rows bound to the
         session DEK — so where the touch sits inside this check is unobservable. */
      if (verified) {
        ctx.session.touch();
        break;
      }
      // A clean unwrap whose DEK differs is another vault's factor: try the next candidate.
    } catch (error) {
      if (
        !(error instanceof KernelError) ||
        (error.code !== "wrong-password" && error.code !== "wrong-passkey")
      ) {
        throw error;
      }
    } finally {
      wipe(kek);
    }
  }
  if (verified) {
    if (counters !== undefined && counters.failedAttempts !== 0) {
      await updateAnchor(platform.anchor, (state) => ({
        ...state,
        failedAttempts: 0,
        lastFailureAt: 0,
      }));
    }
    return;
  }
  if (factor.kind === "password") {
    if (candidates.length > 0) {
      const at = platform.now();
      await updateAnchor(platform.anchor, (state) => ({
        ...state,
        failedAttempts: state.failedAttempts + 1,
        lastFailureAt: at,
      }));
    }
    throw new KernelError(
      candidates.length > 0 ? "wrong-password" : "invalid-input",
      "password did not verify",
    );
  }
  if (factor.kind === "hardware") {
    throw candidates.length > 0
      ? new KernelError("integrity", "hardware factor does not open this vault", undefined, true)
      : new KernelError("verification-unavailable", "no verifying factor exists");
  }
  throw new KernelError("wrong-passkey", "passkey did not verify");
}

/**
 * Rotates the vault: a fresh DEK and keyId; every record re-sealed under the new DEK keeping its
 * public header; every retained factor re-wraps the new DEK to the public key of a row whose
 * binding verified under the current DEK (an unverified row is never re-wrapped — it latches
 * corrupted instead); added factors are built under the new DEK. One guarded commit lands it all:
 * `set-key-id`, `delete-factor`s, `put-factor`s, `put-record`s — the commit itself adds the
 * manifest of the rotated vault, sealed under the new DEK, so the old manifest is not carried
 * over.
 *
 * Everything secret is wiped on failure; on success the caller hands `dek` to `ctx.commit(ops, {
 * rotate })` or wipes it.
 */
export async function rotateVault(
  platform: KernelPlatform,
  image: VaultImage,
  dek: Secret,
  removed: ReadonlySet<string>,
  added: ReadonlyArray<Factor>,
): Promise<{ ops: StoreOp[]; dek: Secret; keyId: string; added: StoredFactor[] }> {
  const nextDek = Secret.take(platform.random(32));
  try {
    const keyId = bytesToHex(platform.random(16));
    const ops: StoreOp[] = [{ op: "set-key-id", keyId }];
    for (const id of removed) {
      ops.push({ op: "delete-factor", id });
    }
    const addedRows: StoredFactor[] = [];
    for (const factor of image.factors) {
      if (removed.has(factor.id)) {
        continue;
      }
      if (!factorBindingOk(dek, factor)) {
        throw new KernelError(
          "integrity",
          "factor binding does not match the vault",
          undefined,
          true,
        );
      }
      const publicKey = factorHeaderPublicKey(factor);
      const sealed = wrapDek(
        nextDek,
        publicKey,
        { kind: factor.kind, id: factor.id, header: factor.header },
        platform.random,
      );
      ops.push({
        op: "put-factor",
        factor: { kind: factor.kind, id: factor.id, header: factor.header, sealed },
      });
    }
    for (const factor of added) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each KEK derives sequentially
      const stored = await makeFactor(platform, factor, nextDek);
      addedRows.push(stored);
      ops.push({ op: "put-factor", factor: stored });
    }
    // A new password's KEK takes a while: the session may have ended meanwhile, wiping `dek`. That
    // is a lock, not a record failing authentication — nothing below may read it as corruption.
    if (dek.wiped) {
      throw new KernelError("locked", "the session ended during the rotation");
    }
    for (const record of image.records.filter((r) => !isManifestRecord(r))) {
      let plaintext: Uint8Array;
      try {
        plaintext = openRecord(dek, record);
      } catch {
        throw new KernelError("integrity", "record failed authentication", undefined, true);
      }
      try {
        const sealed = nextDek.use((bytes) =>
          seal(
            bytes,
            plaintext,
            recordContext(record.kind, record.id),
            record.header,
            platform.random,
          ),
        );
        ops.push({
          op: "put-record",
          record: {
            kind: record.kind,
            id: record.id,
            header: record.header,
            sealed,
          },
        });
      } finally {
        wipe(plaintext);
      }
    }
    return { ops, dek: nextDek, keyId, added: addedRows };
  } catch (error) {
    nextDek.wipe();
    throw error;
  }
}

export function sealRecord(
  platform: KernelPlatform,
  dek: Secret,
  kind: string,
  id: string,
  header: string,
  plaintext: Uint8Array,
): StoredRecord {
  const sealed = dek.use((bytes) =>
    seal(bytes, plaintext, recordContext(kind, id), header, platform.random),
  );
  return { kind, id, header, sealed };
}

export function openRecord(dek: Secret, record: StoredRecord): Uint8Array {
  return dek.use((bytes) =>
    open(bytes, record.sealed, recordContext(record.kind, record.id), record.header),
  );
}

/** The longest BIP-39 passphrase the kernel keeps, in NFKD UTF-8 bytes. */
export const MAX_PASSPHRASE_BYTES = 1024;

/** What an `entropy` record seals: the entropy, then the passphrase bytes when the header says so. */
export type WalletSecret = {
  readonly entropy: Uint8Array;
  /** NFKD UTF-8; present exactly when the header carries `passphrase`. */
  readonly passphrase: Uint8Array | undefined;
};

/**
 * Splits an `entropy` record's plaintext at the header's entropy length; a payload the header does
 * not describe (a passphrase flag without bytes, bytes without the flag, more than
 * {@link MAX_PASSPHRASE_BYTES}) is `integrity`. Copies — the caller wipes `plaintext` and both
 * parts.
 */
export function splitWalletSecret(header: EntropyHeader, plaintext: Uint8Array): WalletSecret {
  const entropyLength = (header.words / 3) * 4;
  const extra = plaintext.length - entropyLength;
  const valid =
    header.passphrase === true ? extra >= 1 && extra <= MAX_PASSPHRASE_BYTES : extra === 0;
  if (!valid) {
    throw new KernelError("integrity", "wallet record does not match its header");
  }
  return {
    entropy: plaintext.slice(0, entropyLength),
    passphrase: header.passphrase === true ? plaintext.slice(entropyLength) : undefined,
  };
}

/**
 * The only way to read an `entropy` record: opens it and splits it with {@link splitWalletSecret}.
 * The caller wipes both buffers.
 */
export function openWalletSecret(dek: Secret, record: StoredRecord): WalletSecret {
  const header = parseEntropyHeader(record.header);
  const plaintext = openRecord(dek, record);
  try {
    return splitWalletSecret(header, plaintext);
  } finally {
    wipe(plaintext);
  }
}

export const SLIP39_KIND = "slip39";

/**
 * What a `slip39` record seals: `identifier u16be ‖ extendable u8 ‖ iterationExponent u8 ‖ MS(n) ‖
 * EMS(n)` where n is the master-secret length — 16 bytes for 20 words, 32 for 33, total 36 or 68.
 */
export type Slip39Secret = {
  readonly identifier: number;
  readonly extendable: boolean;
  readonly iterationExponent: number;
  /** The master secret; n bytes. */
  readonly ms: Uint8Array;
  /** The encrypted master secret; n bytes. */
  readonly ems: Uint8Array;
};

function slip39Size(words: 20 | 33): number {
  return 4 + 2 * (words === 20 ? 16 : 32);
}

/** The `slip39` record payload for a new wallet. Consumes nothing. */
export function slip39SecretPlaintext(secret: Slip39Secret): Uint8Array {
  const n = secret.ms.length;
  const plaintext = new Uint8Array(4 + 2 * n);
  // oxlint-disable-next-line eslint/no-bitwise
  plaintext[0] = secret.identifier >>> 8;
  // oxlint-disable-next-line eslint/no-bitwise
  plaintext[1] = secret.identifier & 0xff;
  plaintext[2] = secret.extendable ? 1 : 0;
  plaintext[3] = secret.iterationExponent;
  plaintext.set(secret.ms, 4);
  plaintext.set(secret.ems, 4 + n);
  return plaintext;
}

/**
 * Splits a `slip39` record's plaintext at the header's word count; an exact-length violation or an
 * out-of-range field (identifier ≥ 0x8000, extendable not 0|1, exponent beyond 4 bits, MS not n) is
 * `integrity`. Copies — the caller wipes `plaintext` and both parts.
 */
export function splitSlip39Secret(header: Slip39Header, plaintext: Uint8Array): Slip39Secret {
  const n = header.words === 20 ? 16 : 32;
  if (plaintext.length !== slip39Size(header.words)) {
    throw new KernelError("integrity", "wallet record does not match its header");
  }
  // oxlint-disable-next-line eslint/no-bitwise
  const identifier = ((plaintext[0] ?? 0) << 8) | (plaintext[1] ?? 0);
  const extendableByte = plaintext[2] ?? 0;
  const iterationExponent = plaintext[3] ?? 0;
  if (
    identifier >= 0x8000 ||
    (extendableByte !== 0 && extendableByte !== 1) ||
    iterationExponent > 15
  ) {
    throw new KernelError("integrity", "wallet record does not match its header");
  }
  return {
    identifier,
    extendable: extendableByte === 1,
    iterationExponent,
    ms: plaintext.slice(4, 4 + n),
    ems: plaintext.slice(4 + n),
  };
}

/**
 * The only way to read a `slip39` record: opens it and splits it with {@link splitSlip39Secret}. The
 * caller wipes both buffers.
 */
export function openSlip39Secret(dek: Secret, record: StoredRecord): Slip39Secret {
  const header = parseSlip39Header(record.header);
  const plaintext = openRecord(dek, record);
  try {
    return splitSlip39Secret(header, plaintext);
  } finally {
    wipe(plaintext);
  }
}

/** The `VaultWalletInfo` a slip39 record's public header reports. */
export function slip39WalletInfo(header: Slip39Header): VaultWalletInfo {
  return {
    custody: "vault",
    walletId: header.walletId,
    origin: "slip39",
    words: header.words,
    backup: header.backup,
    passphrase: header.passphrase === true,
    createdAt: header.createdAt,
  };
}

export function findRecord(image: VaultImage, kind: string, id: string): StoredRecord {
  const record = image.records.find((r) => r.kind === kind && r.id === id);
  if (record === undefined) {
    throw new KernelError("not-found", "record not found");
  }
  return record;
}

/** Record kinds whose wallets sign outside the vault (a device or qntx cards) — they hold no seed. */
export const EXTERNAL_CUSTODY_KINDS: ReadonlySet<string> = new Set([
  "hardware-wallet",
  CARD_WALLET_KIND,
]);

/** The record kinds of wallets whose seed the vault seals. */
export const SEED_WALLET_KINDS: ReadonlySet<string> = new Set(["entropy", SLIP39_KIND]);

export function isSeedWalletKind(kind: string): boolean {
  return SEED_WALLET_KINDS.has(kind);
}

/**
 * The seed record for `walletId`, or the reason there is none: `unsupported` when the id names an
 * externally signed wallet (its record exists but seals no seed) and `not-found` otherwise.
 */
export function findSeedWallet(image: VaultImage, walletId: string): StoredRecord {
  if (image.records.some((r) => EXTERNAL_CUSTODY_KINDS.has(r.kind) && r.id === walletId)) {
    throw new KernelError("unsupported", "this wallet is signed outside the vault");
  }
  const record = image.records.find((r) => SEED_WALLET_KINDS.has(r.kind) && r.id === walletId);
  if (record === undefined) {
    throw new KernelError("not-found", "record not found");
  }
  return record;
}

/** The wallet record for `walletId` under any custody — `wallet.delete` accepts them all. */
export function findWalletRecord(image: VaultImage, walletId: string): StoredRecord | undefined {
  return image.records.find(
    (r) =>
      (SEED_WALLET_KINDS.has(r.kind) || EXTERNAL_CUSTODY_KINDS.has(r.kind)) && r.id === walletId,
  );
}

/**
 * Ops that establish the vault in one atomic `init` commit, rejected by `conflict` if the store is
 * not empty. `revision` comes from the caller: the anchor's floor plus one, so a vault image sealed
 * before an erase never outranks the vault that replaces it. The caller keeps `keyId` for the
 * session it opens afterwards.
 */
export function establishOps(
  platform: KernelPlatform,
  factors: ReadonlyArray<StoredFactor>,
  records: ReadonlyArray<StoredRecord>,
  revision: number,
): { ops: StoreOp[]; keyId: string } {
  const keyId = bytesToHex(platform.random(16));
  const meta: VaultMeta = {
    format: VAULT_FORMAT,
    revision,
    keyId,
  };
  return {
    keyId,
    ops: [
      { op: "init", meta },
      ...factors.map((factor) => ({ op: "put-factor" as const, factor })),
      ...records.map((record) => ({ op: "put-record" as const, record })),
    ],
  };
}

/** The `FactorInfo` a stored factor reports: kind, id, creation time, passkey credentialId. */
export function factorInfo(stored: StoredFactor): FactorInfo {
  if (stored.kind === "device" || stored.kind === "hardware") {
    return {
      kind: stored.kind,
      id: stored.id,
      createdAt: parseKeystoreFactorHeader(stored.header).createdAt,
    };
  }
  if (stored.kind === "password") {
    return {
      kind: "password",
      id: stored.id,
      createdAt: parsePasswordFactorHeader(stored.header).createdAt,
    };
  }
  const header = parsePasskeyFactorHeader(stored.header);
  return {
    kind: "passkey",
    id: stored.id,
    credentialId: header.credentialId,
    createdAt: header.createdAt,
  };
}

/** The `VaultWalletInfo` an entropy record's public header reports. */
export function walletInfo(header: EntropyHeader): VaultWalletInfo {
  return {
    custody: "vault",
    walletId: header.walletId,
    origin: header.origin,
    words: header.words,
    backup: header.backup,
    passphrase: header.passphrase === true,
    createdAt: header.createdAt,
  };
}

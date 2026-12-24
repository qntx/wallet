import type { Factor } from "@qntx/wallet/protocol";

import { KernelError } from "../errors.ts";
import { corePromptFor } from "../prompts.ts";
import { wipe } from "../secret/secret.ts";
import type { Secret } from "../secret/secret.ts";
import { mnemonicBytes } from "../seed/mnemonic.ts";
import { encodeHeader, parseEntropyHeader } from "../vault/headers.ts";
import {
  findSeedWallet,
  openRecord,
  openWalletSecret,
  sealRecord,
  SLIP39_KIND,
  verifyFactor,
} from "../vault/vault.ts";
import type { Consent, KernelContext } from "./context.ts";
import { walletSecretPlaintext } from "./wallets.ts";

type OpenedMnemonic = {
  readonly dek: Secret;
  readonly entropy: Uint8Array;
  readonly passphrase: Uint8Array | undefined;
  readonly header: ReturnType<typeof parseEntropyHeader>;
};

async function openVerifiedMnemonic(
  ctx: KernelContext,
  params: { verify: Factor; walletId: string },
  requestSession: string | undefined,
): Promise<OpenedMnemonic> {
  const { dek } = ctx.session.require(requestSession);
  // Only the SLIP-39 refusal precedes verification — the user must not be prompted for a ceremony
  // that cannot succeed; the not-found/external-custody ordering keeps verifying first.
  const existing = ctx.image.records.find(
    (r) => r.kind === SLIP39_KIND && r.id === params.walletId,
  );
  if (existing !== undefined) {
    throw new KernelError("unsupported", "a SLIP-39 wallet has no BIP-39 mnemonic");
  }
  await verifyFactor(
    ctx,
    params.verify,
    dek,
    corePromptFor(ctx.platform.keystore, "export-mnemonic"),
  );
  const record = findSeedWallet(ctx.image, params.walletId);
  const header = parseEntropyHeader(record.header);
  const { entropy, passphrase } = openWalletSecret(dek, record);
  return { dek, entropy, passphrase, header };
}

function mnemonicResult(
  entropy: Uint8Array,
  passphrase: Uint8Array | undefined,
): { mnemonic: Uint8Array; passphrase?: Uint8Array } {
  return {
    mnemonic: mnemonicBytes(entropy),
    ...(passphrase === undefined ? {} : { passphrase: new Uint8Array(passphrase) }),
  };
}

/**
 * The verified mnemonic without export side effects. The receive quiz uses this: proving the words
 * is host-scoped evidence, never the vault's backup metadata.
 */
export async function readMnemonic(
  ctx: KernelContext,
  params: { verify: Factor; walletId: string },
  requestSession: string | undefined,
): Promise<{ mnemonic: Uint8Array; passphrase?: Uint8Array }> {
  const opened = await openVerifiedMnemonic(ctx, params, requestSession);
  try {
    return mnemonicResult(opened.entropy, opened.passphrase);
  } finally {
    wipe(opened.entropy);
    if (opened.passphrase !== undefined) {
      wipe(opened.passphrase);
    }
  }
}

/**
 * One-shot export: the mnemonic as UTF-8 bytes, plus the NFKD passphrase bytes when the wallet has
 * one (the host wraps both in wipeable buffers).
 */
export async function exportMnemonic(
  ctx: KernelContext,
  params: { verify: Factor; walletId: string },
  requestSession: string | undefined,
): Promise<{ mnemonic: Uint8Array; passphrase?: Uint8Array }> {
  const opened = await openVerifiedMnemonic(ctx, params, requestSession);
  try {
    // A successful export is the backup: re-seal the record with backup "mnemonic" — the public
    // header enters the AAD, so it must be sealed again. The guarded commit makes a concurrent
    // write conflict rather than silently lose the flag; a second export changes nothing.
    if (opened.header.backup !== "mnemonic") {
      const updated = encodeHeader({ ...opened.header, backup: "mnemonic" });
      await ctx.commit([
        {
          op: "put-record",
          record: sealRecord(
            ctx.platform,
            opened.dek,
            "entropy",
            params.walletId,
            updated,
            walletSecretPlaintext(opened.entropy, opened.passphrase),
          ),
        },
      ]);
    }
    return mnemonicResult(opened.entropy, opened.passphrase);
  } finally {
    wipe(opened.entropy);
    if (opened.passphrase !== undefined) {
      wipe(opened.passphrase);
    }
  }
}

/**
 * Random per-purpose data key, generated on first use and stored per vault: stable across
 * lock/unlock and DEK rotation, lost on reset or on a restore to another device (callers must be
 * able to rebuild the data from it).
 */
export async function getDataKey(
  ctx: KernelContext,
  params: { purpose: string },
  requestSession: string | undefined,
  consent?: Consent,
): Promise<Uint8Array> {
  const { dek } = ctx.session.require(requestSession);
  if (consent !== undefined) {
    await consent.ask({ purpose: params.purpose });
    ctx.session.require(requestSession);
  }
  const existing = ctx.image.records.find((r) => r.kind === "data-key" && r.id === params.purpose);
  if (existing !== undefined) {
    return openRecord(dek, existing);
  }
  const plaintext = ctx.platform.random(32);
  const header = encodeHeader({ purpose: params.purpose, createdAt: ctx.platform.now() });
  const record = sealRecord(ctx.platform, dek, "data-key", params.purpose, header, plaintext);
  await ctx.commit([{ op: "put-record", record }]);
  return new Uint8Array(plaintext);
}

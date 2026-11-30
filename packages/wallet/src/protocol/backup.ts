/**
 * Backup-envelope wire validators (design/backup.mdx): the strict structural shape the kernel and
 * the host-side `parseBackupHeader` share — version 4, bounded fields, `obj` rejects unknown keys.
 * Cryptographic checks (the payload tag, factor unwrap) stay in the kernel; these rules only shape
 * the JSON.
 */
import type { UnsupportedReason } from "../types.ts";
import { safeTime } from "./core.ts";
import type { Validator } from "./validate.ts";
import { arr, int, literal, obj, opt, str, union } from "./validate.ts";

const MAX_FACTOR_CHARS = 512;
const MAX_STRING_BYTES = 64_000;
const MAX_PAYLOAD_CHARS = 1_400_000; // ~1 MiB of sealed bytes in base64url
const MAX_ENVELOPE_CHARS = 4_000_000;

/** The only backup-envelope version this build reads and writes. */
export const BACKUP_ENVELOPE_VERSION = 4;

/**
 * The unsupported direction of a parsed envelope: `version` is a safe integer other than
 * BACKUP_ENVELOPE_VERSION — `older` (a pre-1.0 format this build has no reader for) or `newer` (a
 * newer build wrote it). `undefined` means the version alone does not decide — strict validation
 * does (a missing or non-integer version stays an integrity failure).
 */
export function backupEnvelopeReason(value: unknown): UnsupportedReason | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("version" in value)
  ) {
    return undefined;
  }
  const { version } = value;
  if (typeof version !== "number" || !Number.isSafeInteger(version)) {
    return undefined;
  }
  if (version === BACKUP_ENVELOPE_VERSION) {
    return undefined;
  }
  return version < BACKUP_ENVELOPE_VERSION ? "older" : "newer";
}

export type BackupEnvelopeFactor =
  | { readonly kind: "passkey"; readonly credentialId: string; readonly sealedBek: string }
  | {
      readonly kind: "password";
      /**
       * Argon2id, RFC 9106 second recommended option; fixed, recorded so the file says how to open
       * it.
       */
      readonly kdf: "argon2id";
      readonly memoryKiB: 65_536;
      readonly passes: 3;
      readonly lanes: 4;
      readonly salt: string;
      readonly sealedBek: string;
    };

export type BackupEnvelopeWire = {
  readonly version: typeof BACKUP_ENVELOPE_VERSION;
  readonly createdAt: number;
  /** Raw JSON text — authenticated by the payload tag before it is parsed. */
  readonly header: string;
  readonly factors: ReadonlyArray<BackupEnvelopeFactor>;
  readonly payload: string;
};

/** One public factor entry — shared by the envelope and the retained `backup-key` header. */
export const backupEnvelopeFactor: Validator<BackupEnvelopeFactor> = union(
  obj({
    kind: literal("passkey"),
    credentialId: str(MAX_FACTOR_CHARS),
    sealedBek: str(MAX_FACTOR_CHARS),
  }),
  obj({
    kind: literal("password"),
    kdf: literal("argon2id"),
    memoryKiB: literal(65_536),
    passes: literal(3),
    lanes: literal(4),
    salt: str(128),
    sealedBek: str(MAX_FACTOR_CHARS),
  }),
);

export const backupEnvelope: Validator<BackupEnvelopeWire> = obj({
  version: literal(BACKUP_ENVELOPE_VERSION),
  createdAt: int(0, Number.MAX_SAFE_INTEGER),
  header: str(MAX_STRING_BYTES),
  factors: arr(backupEnvelopeFactor, 5, 1),
  payload: str(MAX_PAYLOAD_CHARS),
});

export type BackupHeaderWallet = {
  readonly walletId: string;
  /** The wallet has a passphrase; it is never part of the payload. */
  readonly passphrase?: true;
} & (
  | {
      readonly origin: "mnemonic" | "passkey";
      readonly words: 12 | 15 | 18 | 21 | 24;
    }
  | {
      readonly origin: "slip39";
      readonly words: 20 | 33;
    }
);

export type BackupHeaderKey = {
  readonly keyId: string;
  readonly family: "evm" | "solana" | "bitcoin" | "tron";
};

export type BackupHeaderWire = {
  readonly wallets: ReadonlyArray<BackupHeaderWallet>;
  /** Imported keys carried by the payload; absent when there are none. */
  readonly keys?: ReadonlyArray<BackupHeaderKey>;
};

const backupHeaderWallet: Validator<BackupHeaderWallet> = union(
  obj({
    walletId: str(128),
    origin: union(literal("mnemonic"), literal("passkey")),
    words: union(literal(12), literal(15), literal(18), literal(21), literal(24)),
    passphrase: opt(literal(true)),
  }),
  obj({
    walletId: str(128),
    origin: literal("slip39"),
    words: union(literal(20), literal(33)),
    passphrase: opt(literal(true)),
  }),
);

export const backupHeader: Validator<BackupHeaderWire> = obj({
  wallets: arr(backupHeaderWallet, 1000),
  keys: opt(
    arr(
      obj({
        keyId: str(16, /^[0-9a-f]{16}$/),
        family: union(literal("evm"), literal("solana"), literal("bitcoin"), literal("tron")),
      }),
      256,
    ),
  ),
});

/** The whole-envelope text bound — `backup.update` results and `backup.restore` params use it. */
export const backupEnvelopeText: Validator<string> = str(MAX_ENVELOPE_CHARS);

/** The status/snapshot summary of a retained backup key — public data only. */
export type BackupInfo = {
  readonly id: string; // 32 lowercase hex, HKDF over the BEK
  readonly factors: ReadonlyArray<"passkey" | "password">;
  readonly createdAt: number;
};

export const backupInfo: Validator<BackupInfo> = obj({
  id: str(32, /^[0-9a-f]{32}$/),
  factors: arr(union(literal("passkey"), literal("password")), 5, 1),
  createdAt: safeTime,
});

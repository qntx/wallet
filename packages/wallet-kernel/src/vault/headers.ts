import { backupEnvelopeFactor, validate } from "@qntx/wallet/protocol";
import type { BackupEnvelopeFactor } from "@qntx/wallet/protocol";

import { KernelError } from "../errors.ts";
import {
  asBase64url,
  asCreatedAt,
  asWalletId,
  expectKeys,
  headerFailure,
  headerObject,
} from "./header-codec.ts";

/**
 * The core-owned public headers: `entropy` and `data-key` records plus the two factor kinds.
 * Module-owned record kinds keep their parsers inside their module.
 */
export type EntropyHeader = {
  readonly walletId: string; // 16 lowercase hex
  readonly origin: "passkey" | "mnemonic";
  readonly words: 12 | 15 | 18 | 21 | 24;
  /**
   * The sealed payload carries a BIP-39 passphrase after the entropy. Absent otherwise — never
   * `false` — so a wallet without one keeps its exact header bytes.
   */
  readonly passphrase?: true;
  /** How the entropy survives this device: nothing, a synced passkey, or a written-down mnemonic. */
  readonly backup: "none" | "passkey" | "mnemonic";
  readonly createdAt: number; // non-negative safe integer
};

export type Slip39Header = {
  readonly walletId: string; // 16 lowercase hex
  readonly words: 20 | 33;
  /** A passphrase protects the encrypted master secret. Absent otherwise — never `false`. */
  readonly passphrase?: true;
  /** How the wallet survives this device: nothing, or the user holds the shares. */
  readonly backup: "none" | "shares";
  readonly createdAt: number; // non-negative safe integer
};

export type DataKeyHeader = {
  readonly purpose: string; // ^[a-z0-9-]{1,32}$
  readonly createdAt: number;
};

export type PasswordFactorHeader = {
  readonly salt: string; // base64url (no padding), decodes to 16 bytes
  readonly iterations: 600000;
  readonly publicKey: string; // base64url (no padding) X25519 wrapping key, 32 bytes
  readonly createdAt: number;
};

export type PasskeyFactorHeader = {
  readonly credentialId: string; // base64url (no padding), decodes to 1–1023 bytes
  readonly publicKey: string; // base64url (no padding) X25519 wrapping key, 32 bytes
  readonly createdAt: number;
};

export type KeystoreFactorHeader = {
  /** Base64url (no padding), decodes to 1–512 bytes — the keystore-sealed KEK. */
  readonly sealedKek: string;
  readonly publicKey: string; // base64url (no padding) X25519 wrapping key, 32 bytes
  readonly createdAt: number;
};

export type BackupKeyHeader = {
  /** 32 lowercase hex — HKDF over the BEK; never the BEK itself. */
  readonly id: string;
  readonly factors: ReadonlyArray<BackupEnvelopeFactor>;
  readonly createdAt: number;
};

export type KeyHeader = {
  readonly family: "evm" | "solana" | "bitcoin" | "tron";
  readonly address: string;
  readonly createdAt: number;
};

export type CoreHeader =
  | EntropyHeader
  | Slip39Header
  | DataKeyHeader
  | KeyHeader
  | PasswordFactorHeader
  | PasskeyFactorHeader
  | KeystoreFactorHeader
  | BackupKeyHeader;

const PURPOSE_PATTERN = /^[a-z0-9-]{1,32}$/;
const PASSWORD_ITERATIONS = 600000;

export function encodeHeader(header: CoreHeader): string {
  if ("id" in header) {
    return JSON.stringify({ id: header.id, factors: header.factors, createdAt: header.createdAt });
  }
  if ("credentialId" in header) {
    return JSON.stringify({
      credentialId: header.credentialId,
      publicKey: header.publicKey,
      createdAt: header.createdAt,
    });
  }
  if ("sealedKek" in header) {
    return JSON.stringify({
      sealedKek: header.sealedKek,
      publicKey: header.publicKey,
      createdAt: header.createdAt,
    });
  }
  if ("salt" in header) {
    return JSON.stringify({
      salt: header.salt,
      iterations: header.iterations,
      publicKey: header.publicKey,
      createdAt: header.createdAt,
    });
  }
  if ("purpose" in header) {
    return JSON.stringify({ purpose: header.purpose, createdAt: header.createdAt });
  }
  if ("family" in header) {
    return JSON.stringify({
      family: header.family,
      address: header.address,
      createdAt: header.createdAt,
    });
  }
  if ("origin" in header) {
    return JSON.stringify({
      walletId: header.walletId,
      origin: header.origin,
      words: header.words,
      ...(header.passphrase === true ? { passphrase: true } : {}),
      backup: header.backup,
      createdAt: header.createdAt,
    });
  }
  return JSON.stringify({
    walletId: header.walletId,
    words: header.words,
    ...(header.passphrase === true ? { passphrase: true } : {}),
    backup: header.backup,
    createdAt: header.createdAt,
  });
}

function asEntropyOrigin(value: unknown): "passkey" | "mnemonic" {
  if (value !== "passkey" && value !== "mnemonic") {
    throw headerFailure();
  }
  return value;
}

function asWords(value: unknown): 12 | 15 | 18 | 21 | 24 {
  if (value !== 12 && value !== 15 && value !== 18 && value !== 21 && value !== 24) {
    throw headerFailure();
  }
  return value;
}

export function parseEntropyHeader(text: string): EntropyHeader {
  const object = headerObject(text);
  const flagged = Object.hasOwn(object, "passphrase");
  expectKeys(
    object,
    flagged
      ? ["walletId", "origin", "words", "passphrase", "backup", "createdAt"]
      : ["walletId", "origin", "words", "backup", "createdAt"],
  );
  const { backup } = object;
  if (backup !== "none" && backup !== "passkey" && backup !== "mnemonic") {
    throw headerFailure();
  }
  const origin = asEntropyOrigin(object["origin"]);
  // `passphrase` is only ever `true`, and only a mnemonic wallet can have one.
  if (flagged && (object["passphrase"] !== true || origin !== "mnemonic")) {
    throw headerFailure();
  }
  return {
    walletId: asWalletId(object["walletId"]),
    origin,
    words: asWords(object["words"]),
    ...(flagged ? { passphrase: true as const } : {}),
    backup,
    createdAt: asCreatedAt(object["createdAt"]),
  };
}

function asSlip39Words(value: unknown): 20 | 33 {
  if (value !== 20 && value !== 33) {
    throw headerFailure();
  }
  return value;
}

export function parseSlip39Header(text: string): Slip39Header {
  const object = headerObject(text);
  const flagged = Object.hasOwn(object, "passphrase");
  expectKeys(
    object,
    flagged
      ? ["walletId", "words", "passphrase", "backup", "createdAt"]
      : ["walletId", "words", "backup", "createdAt"],
  );
  const { backup } = object;
  if (backup !== "none" && backup !== "shares") {
    throw headerFailure();
  }
  // `passphrase` is only ever `true`.
  if (flagged && object["passphrase"] !== true) {
    throw headerFailure();
  }
  return {
    walletId: asWalletId(object["walletId"]),
    words: asSlip39Words(object["words"]),
    ...(flagged ? { passphrase: true as const } : {}),
    backup,
    createdAt: asCreatedAt(object["createdAt"]),
  };
}

/** The header of a `policy` record: a setting the vault holds has no public content. */
export const encodePolicyHeader = (createdAt: number): string => JSON.stringify({ createdAt });

export function parsePolicyHeader(text: string): { readonly createdAt: number } {
  const object = headerObject(text);
  expectKeys(object, ["createdAt"]);
  return { createdAt: asCreatedAt(object["createdAt"]) };
}

export function parseDataKeyHeader(text: string): DataKeyHeader {
  const object = headerObject(text);
  expectKeys(object, ["purpose", "createdAt"]);
  const { purpose } = object;
  if (typeof purpose !== "string" || !PURPOSE_PATTERN.test(purpose)) {
    throw headerFailure();
  }
  return { purpose, createdAt: asCreatedAt(object["createdAt"]) };
}

export function parsePasswordFactorHeader(text: string): PasswordFactorHeader {
  const object = headerObject(text);
  expectKeys(object, ["salt", "iterations", "publicKey", "createdAt"]);
  const { iterations } = object;
  if (typeof iterations !== "number" || !Number.isSafeInteger(iterations)) {
    throw headerFailure();
  }
  if (iterations !== PASSWORD_ITERATIONS) {
    // A well-formed header with different KDF parameters came from another build.
    throw new KernelError("unsupported", "password factor uses unknown KDF parameters");
  }
  return {
    salt: asBase64url(object["salt"], 16, 16),
    iterations: PASSWORD_ITERATIONS,
    publicKey: asBase64url(object["publicKey"], 32, 32),
    createdAt: asCreatedAt(object["createdAt"]),
  };
}

export function parsePasskeyFactorHeader(text: string): PasskeyFactorHeader {
  const object = headerObject(text);
  expectKeys(object, ["credentialId", "publicKey", "createdAt"]);
  return {
    credentialId: asBase64url(object["credentialId"], 1, 1023),
    publicKey: asBase64url(object["publicKey"], 32, 32),
    createdAt: asCreatedAt(object["createdAt"]),
  };
}

export function parseKeystoreFactorHeader(text: string): KeystoreFactorHeader {
  const object = headerObject(text);
  expectKeys(object, ["sealedKek", "publicKey", "createdAt"]);
  return {
    sealedKek: asBase64url(object["sealedKek"], 1, 512),
    publicKey: asBase64url(object["publicKey"], 32, 32),
    createdAt: asCreatedAt(object["createdAt"]),
  };
}

export function parseBackupKeyHeader(text: string): BackupKeyHeader {
  const object = headerObject(text);
  expectKeys(object, ["id", "factors", "createdAt"]);
  const { id } = object;
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) {
    throw headerFailure();
  }
  const raw = object["factors"];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5) {
    throw headerFailure();
  }
  const factors = raw.map((entry) => {
    const factor = validate(backupEnvelopeFactor, entry);
    if (factor === undefined) {
      throw headerFailure();
    }
    return factor;
  });
  if (factors.filter((f) => f.kind === "password").length > 1) {
    throw headerFailure();
  }
  return { id, factors, createdAt: asCreatedAt(object["createdAt"]) };
}

const FAMILY_VALUES = new Set(["evm", "solana", "bitcoin", "tron"]);

const isKeyFamily = (value: unknown): value is KeyHeader["family"] =>
  typeof value === "string" && FAMILY_VALUES.has(value);
const ADDRESS_MAX = 90;

export function parseKeyHeader(text: string): KeyHeader {
  const object = headerObject(text);
  expectKeys(object, ["family", "address", "createdAt"]);
  const { family, address } = object;
  if (
    !isKeyFamily(family) ||
    typeof address !== "string" ||
    address.length === 0 ||
    address.length > ADDRESS_MAX
  ) {
    throw headerFailure();
  }
  return {
    family,
    address,
    createdAt: asCreatedAt(object["createdAt"]),
  };
}

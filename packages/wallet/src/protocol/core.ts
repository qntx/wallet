/**
 * The core method table: vault, wallet and data-key commands — nothing protocol-specific. "Create
 * or import" commands (createWithPasskey/restoreWithPasskey/createMnemonic/importMnemonic) are
 * `session: false` here because the rule is dynamic: with an uninitialized vault they carry
 * `factor` and establish the vault in one commit; with an established vault `factor` must be absent
 * and a valid session is required.
 *
 * The shared wire validators (factor, wallet info, ids) live here too so the nostr module's table
 * can reuse them — `protocol/nostr.ts` imports only from this file.
 */
import { HARDWARE_DEVICES } from "../types.ts";
import type {
  FactorInfo,
  HardwareDevice,
  Slip39RecoveryProgress,
  Slip39ShareOutcome,
  VaultWalletInfo,
  WalletErrorCode,
  WalletInfo,
} from "../types.ts";
import type { NullValue, Validator } from "./validate.ts";
import { arr, bool, bytes, int, literal, nullValue, obj, opt, str, union } from "./validate.ts";

export type MethodSpec<P, R> = {
  readonly session: boolean;
  /**
   * Whether a successful call counts as user presence for the idle timer. It refreshes the deadline
   * only on a host without a platform keystore (Web, Node); on a keystore host only a successful
   * factor verification does.
   */
  readonly presence: boolean;
  readonly params: Validator<P>;
  readonly result: Validator<R>;
};

// Size caps (UTF-16 units for strings, bytes for Uint8Array). These bound individual fields; the
// whole-request cap MAX_REQUEST_BYTES (protocol/index.ts) is enforced by host and kernel.
export const MAX_TEXT = 262_144;
export const MAX_TAGS = 1024;
export const MAX_TAG_ITEMS = 64;
export const MAX_TAG_ITEM = 4096;
export const MAX_BATCH = 64;
export const MAX_SNAPSHOT_ITEMS = 4096;

export const sessionId: Validator<string> = str(32, /^[0-9a-f]{32}$/);
export const draftId: Validator<string> = str(32, /^[0-9a-f]{32}$/);
export const walletId: Validator<string> = str(16, /^[0-9a-f]{16}$/);
export const keyId: Validator<string> = str(16, /^[0-9a-f]{16}$/);
export const keyFamily: Validator<"evm" | "solana" | "bitcoin" | "tron"> = union(
  literal("evm"),
  literal("solana"),
  literal("bitcoin"),
  literal("tron"),
);

export const publicKey: Validator<string> = str(64, /^[0-9a-f]{64}$/);
export const credentialId: Validator<string> = str(1364, /^[A-Za-z0-9_-]+$/);
export const safeTime: Validator<number> = int(0, Number.MAX_SAFE_INTEGER);
export const groupIndex: Validator<number> = int(0, 0x7fffffff);
/** A card's `ID(A)`: 16 bytes as 32 lowercase hex. */
export const cardId: Validator<string> = str(32, /^[0-9a-f]{32}$/);
export const keyInfo: Validator<{
  readonly keyId: string;
  readonly family: "evm" | "solana" | "bitcoin" | "tron";
  readonly address: string;
  readonly createdAt: number;
}> = obj({ keyId, family: keyFamily, address: str(90, /^.+$/), createdAt: safeTime });
/** Identity indices stop below 2^31 - 1 — the top segment derives the wallet sync key. */
export const identityIndex: Validator<number> = int(0, 0x7ffffffe);

/**
 * Vault factor material on the wire. `device` and `hardware` carry nothing: the kernel runs the
 * platform keystore operations itself, so the main runtime never touches the KEK. `device` opens a
 * session without user presence — it can never appear in a `verify` field.
 */
export type Factor =
  | { readonly kind: "device" }
  | { readonly kind: "hardware" }
  | { readonly kind: "password"; readonly password: Uint8Array }
  | { readonly kind: "passkey"; readonly credentialId: Uint8Array; readonly prf: Uint8Array };

export const factor: Validator<Factor> = union(
  obj({ kind: literal("device") }),
  obj({ kind: literal("hardware") }),
  obj({ kind: literal("password"), password: bytes(1, 1024) }),
  obj({ kind: literal("passkey"), credentialId: bytes(1, 1023), prf: bytes(32) }),
);

/**
 * A factor that may prove user presence — every `verify` field uses this validator, so a device
 * factor never reaches `verifyFactor` through the protocol (the kernel rejects it again anyway).
 */
export type VerifyFactor = Exclude<Factor, { readonly kind: "device" }>;

export const verifier: Validator<VerifyFactor> = union(
  obj({ kind: literal("hardware") }),
  obj({ kind: literal("password"), password: bytes(1, 1024) }),
  obj({ kind: literal("passkey"), credentialId: bytes(1, 1023), prf: bytes(32) }),
);

/** A host-run backup passkey ceremony's evidence: the PRF over `backupSalt` (web). */
type HostBackupPasskey = {
  readonly kind: "passkey";
  readonly ceremony: "host";
  readonly credentialId: Uint8Array;
  readonly prfBackup: Uint8Array;
};

/**
 * The backup password arm: the wire carries the bytes only on hosts without a keystore — on React
 * Native the kernel collects the password through its secure input (`kernel`), so the main runtime
 * never holds it.
 */
export type BackupPasswordFactor =
  | { readonly kind: "password"; readonly password: Uint8Array }
  | { readonly kind: "password"; readonly ceremony: "kernel" };

/**
 * A factor that seals a new backup key. On React Native the kernel registers a protection
 * credential (`kernel`) itself and names it; on the web the host hands over its ceremony's
 * evidence.
 */
export type BackupFactor =
  | BackupPasswordFactor
  | HostBackupPasskey
  | {
      readonly kind: "passkey";
      readonly ceremony: "kernel";
      readonly rpId: string;
      readonly rpName: string;
      readonly backupSalt: string;
    };

/**
 * A factor that opens a backup envelope. The `kernel` passkey arm asserts one of the envelope's own
 * credentials.
 */
export type BackupUnlockFactor =
  | BackupPasswordFactor
  | HostBackupPasskey
  | {
      readonly kind: "passkey";
      readonly ceremony: "kernel";
      readonly rpId: string;
      readonly backupSalt: string;
    };

export const factorInfo: Validator<FactorInfo> = union(
  obj({ kind: literal("device"), id: sessionId, createdAt: safeTime }),
  obj({ kind: literal("hardware"), id: sessionId, createdAt: safeTime }),
  obj({
    kind: literal("passkey"),
    id: sessionId,
    credentialId,
    createdAt: safeTime,
  }),
  obj({ kind: literal("password"), id: sessionId, createdAt: safeTime }),
);

/**
 * Passkey wallet creation. `host`: the host ran the WebAuthn ceremony and hands over the PRF
 * evidence (web). `kernel`: the kernel runs the platform ceremony itself and nothing secret crosses
 * the channel (React Native). The kernel accepts exactly the shape its platform supports.
 */
export type CreateWithPasskeyParams =
  | {
      readonly ceremony: "host";
      readonly credentialId: Uint8Array;
      readonly prfWallet: Uint8Array;
      readonly synced: boolean;
      readonly factor?: Factor;
    }
  | {
      readonly ceremony: "kernel";
      readonly rpId: string;
      readonly rpName: string;
      readonly name: string;
      readonly walletSalt: string;
      readonly factor?: Factor;
    };

export type RestoreWithPasskeyParams =
  | {
      readonly ceremony: "host";
      readonly credentialId: Uint8Array;
      readonly prfWallet: Uint8Array;
      readonly synced: boolean;
      readonly factor?: Factor;
    }
  | {
      readonly ceremony: "kernel";
      readonly rpId: string;
      readonly walletSalt: string;
      readonly factor?: Factor;
    };

// An RP id is a lowercase DNS name; the platform rejects anything its associated domains do not
// list, so this only bounds the shape.
const RP_ID =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const label = (max: number): Validator<string> => str(max, /^\S(?:.*\S)?$/su);

const hostEvidence = {
  ceremony: literal("host"),
  credentialId: bytes(1, 1023),
  prfWallet: bytes(32),
  synced: bool,
  factor: opt(factor),
};

const createWithPasskeyParams: Validator<CreateWithPasskeyParams> = union(
  obj(hostEvidence),
  obj({
    ceremony: literal("kernel"),
    rpId: str(253, RP_ID),
    rpName: label(64),
    name: label(64),
    walletSalt: label(64),
    factor: opt(factor),
  }),
);

const restoreWithPasskeyParams: Validator<RestoreWithPasskeyParams> = union(
  obj(hostEvidence),
  obj({
    ceremony: literal("kernel"),
    rpId: str(253, RP_ID),
    walletSalt: label(64),
    factor: opt(factor),
  }),
);

const hostBackupPasskey = obj({
  kind: literal("passkey"),
  ceremony: literal("host"),
  credentialId: bytes(1, 1023),
  prfBackup: bytes(32),
});
const backupPassword = union(
  obj({ kind: literal("password"), password: bytes(1, 1024) }),
  obj({ kind: literal("password"), ceremony: literal("kernel") }),
);

export const backupFactor: Validator<BackupFactor> = union(
  backupPassword,
  hostBackupPasskey,
  obj({
    kind: literal("passkey"),
    ceremony: literal("kernel"),
    rpId: str(253, RP_ID),
    rpName: label(64),
    backupSalt: label(64),
  }),
);

export const backupUnlockFactor: Validator<BackupUnlockFactor> = union(
  backupPassword,
  hostBackupPasskey,
  obj({
    kind: literal("passkey"),
    ceremony: literal("kernel"),
    rpId: str(253, RP_ID),
    backupSalt: label(64),
  }),
);

/** A hardware-signing device family on the wire; each signer adds a literal to HARDWARE_DEVICES. */
export const hardwareDevice: Validator<HardwareDevice> = union(
  ...HARDWARE_DEVICES.map((device) => literal(device)),
);

const DEVICE_TEXT = /^[\u0020-\u007E]{1,64}$/;

export const vaultWalletInfo: Validator<VaultWalletInfo> = union(
  obj({
    custody: literal("vault"),
    walletId,
    origin: union(literal("passkey"), literal("mnemonic")),
    words: union(literal(12), literal(15), literal(18), literal(21), literal(24)),
    backup: union(literal("none"), literal("passkey"), literal("mnemonic")),
    passphrase: bool,
    createdAt: safeTime,
  }),
  obj({
    custody: literal("vault"),
    walletId,
    origin: literal("slip39"),
    words: union(literal(20), literal(33)),
    backup: union(literal("none"), literal("shares")),
    passphrase: bool,
    createdAt: safeTime,
  }),
);

export const walletInfo: Validator<WalletInfo> = union(
  vaultWalletInfo,
  obj({
    custody: literal("hardware"),
    walletId,
    device: str(32, /^[a-z][a-z0-9-]{1,31}$/),
    supported: bool,
    fingerprint: str(8, /^[0-9a-f]{8}$/),
    model: opt(str(64, DEVICE_TEXT)),
    firmware: opt(str(64, DEVICE_TEXT)),
    createdAt: safeTime,
  }),
  obj({
    custody: literal("card"),
    walletId,
    origin: union(literal("card-generated"), literal("card-imported")),
    backup: literal("cards"),
    createdAt: safeTime,
    members: int(1, 3),
    cards: arr(
      obj({
        cardId,
        shortId: opt(str(9, /^[0-9A-F]{4}-[0-9A-F]{4}$/)),
        state: union(literal("ready"), literal("unknown"), literal("pending")),
        tries: opt(int(0, 10)),
        verifiedAt: opt(safeTime),
      }),
      3,
      1,
    ),
  }),
);

/** A BIP-39 passphrase on the wire: raw UTF-8 bytes, never empty (the host omits "none"). */
const passphraseBytes: Validator<Uint8Array> = bytes(1, 1024);

export const walletErrorCode: Validator<WalletErrorCode> = union(
  literal("locked"),
  literal("cancelled"),
  literal("factor-invalidated"),
  literal("verification-unavailable"),
  literal("blind-signing-disabled"),
  literal("passkey-not-configured"),
  literal("passkey-prf-unsupported"),
  literal("wrong-password"),
  literal("wrong-passkey"),
  literal("rate-limited"),
  literal("invalid-input"),
  literal("not-found"),
  literal("already-exists"),
  literal("conflict"),
  literal("unsupported"),
  literal("unavailable"),
  literal("integrity"),
  literal("approval-required"),
  literal("card-not-genuine"),
  literal("card-id-mismatch"),
  literal("card-erased"),
  literal("card-locked"),
  literal("card-tampered"),
  literal("card-access-unchanged"),
  literal("card-fault"),
  literal("card-unsupported"),
  literal("app-lock-required"),
  literal("limit-exceeded"),
  literal("crashed"),
  literal("device-required"),
  literal("device-locked"),
  literal("device-app-closed"),
  literal("device-rejected"),
  literal("wrong-device"),
);

/**
 * The result of every "create or import" wallet command: the new wallet's public info plus the
 * session it opened. Creating a wallet derives no protocol keys — modules add keys separately.
 */
export type CreatedResult = {
  readonly wallet: VaultWalletInfo;
  readonly session: string;
};

const createdResult: Validator<CreatedResult> = obj({
  wallet: vaultWalletInfo,
  session: sessionId,
});

const slip39RecoveryProgress: Validator<Slip39RecoveryProgress> = obj({
  words: union(literal(20), literal(33)),
  groupThreshold: int(1, 16),
  groupCount: int(1, 16),
  groups: arr(obj({ index: int(0, 15), threshold: int(1, 16), collected: int(0, 16) }), 16, 1),
  complete: bool,
});

const slip39ShareOutcome: Validator<Slip39ShareOutcome> = union(
  obj({ status: literal("accepted"), progress: slip39RecoveryProgress }),
  obj({
    status: literal("rejected"),
    reason: union(
      literal("length"),
      literal("unknown-word"),
      literal("checksum"),
      literal("invalid-share"),
      literal("mismatch"),
      literal("duplicate"),
      literal("conflict"),
      literal("surplus"),
      literal("digest"),
    ),
    position: opt(int(0, 32)),
    progress: opt(slip39RecoveryProgress),
  }),
);

// `status` itself is a core method, but its result validator composes every module's status
// section — it is wired in protocol/index.ts, not here.
export const CORE_METHODS: {
  readonly "vault.unlock": MethodSpec<{ readonly factor: Factor }, { readonly session: string }>;
  readonly "vault.reset": MethodSpec<NullValue, NullValue>;
  readonly "vault.addFactor": MethodSpec<
    { readonly verify: VerifyFactor; readonly factor: Factor },
    FactorInfo
  >;
  readonly "vault.removeFactor": MethodSpec<
    { readonly verify: VerifyFactor; readonly id: string },
    NullValue
  >;
  readonly "vault.enrolVerification": MethodSpec<NullValue, NullValue>;
  readonly "vault.setAppLock": MethodSpec<
    { readonly enabled: boolean; readonly verify: VerifyFactor },
    NullValue
  >;
  readonly "vault.setBlindSigning": MethodSpec<
    { readonly enabled: boolean; readonly verify: VerifyFactor },
    NullValue
  >;
  readonly "session.touch": MethodSpec<NullValue, NullValue>;
  readonly "wallet.createWithPasskey": MethodSpec<CreateWithPasskeyParams, CreatedResult>;
  readonly "wallet.restoreWithPasskey": MethodSpec<RestoreWithPasskeyParams, CreatedResult>;
  readonly "wallet.createMnemonic": MethodSpec<
    { readonly words: 12 | 24; readonly factor?: Factor },
    { readonly draft: string; readonly words: Uint8Array; readonly quiz: ReadonlyArray<number> }
  >;
  readonly "wallet.confirmMnemonic": MethodSpec<
    {
      readonly draft: string;
      readonly answers: ReadonlyArray<Uint8Array>;
      readonly passphrase?: Uint8Array;
    },
    CreatedResult
  >;
  readonly "wallet.createSlip39": MethodSpec<
    {
      readonly words: 20 | 33;
      readonly groupThreshold: number;
      readonly groups: ReadonlyArray<{ readonly threshold: number; readonly count: number }>;
      readonly factor?: Factor;
    },
    {
      readonly draft: string;
      readonly shares: ReadonlyArray<{
        readonly group: number;
        readonly member: number;
        readonly words: Uint8Array;
        readonly quiz: ReadonlyArray<number>;
      }>;
    }
  >;
  readonly "wallet.confirmSlip39": MethodSpec<
    {
      readonly draft: string;
      readonly answers: ReadonlyArray<ReadonlyArray<Uint8Array>>;
      readonly passphrase?: Uint8Array;
    },
    CreatedResult
  >;
  readonly "wallet.addSlip39Share": MethodSpec<
    { readonly draft?: string; readonly share: Uint8Array },
    { readonly draft: string; readonly outcome: Slip39ShareOutcome }
  >;
  readonly "wallet.importSlip39": MethodSpec<
    { readonly draft: string; readonly passphrase?: Uint8Array; readonly factor?: Factor },
    CreatedResult
  >;
  readonly "wallet.discardDraft": MethodSpec<{ readonly draft: string }, NullValue>;
  readonly "backup.enable": MethodSpec<
    {
      readonly verify: VerifyFactor;
      readonly factors: ReadonlyArray<BackupFactor>;
    },
    NullValue
  >;
  readonly "backup.update": MethodSpec<NullValue, { readonly envelope: string }>;
  readonly "backup.disable": MethodSpec<{ readonly verify: VerifyFactor }, NullValue>;
  readonly "backup.restore": MethodSpec<
    {
      readonly envelope: string;
      readonly backupFactor: BackupUnlockFactor;
      readonly passphrases?: ReadonlyArray<{
        readonly walletId: string;
        readonly passphrase: Uint8Array;
      }>;
      readonly factor?: Factor;
    },
    {
      readonly wallets: ReadonlyArray<VaultWalletInfo>;
      readonly passphraseRequired: ReadonlyArray<string>;
      readonly session: string;
    }
  >;
  readonly "wallet.importMnemonic": MethodSpec<
    { readonly mnemonic: Uint8Array; readonly passphrase?: Uint8Array; readonly factor?: Factor },
    CreatedResult
  >;
  readonly "wallet.exportMnemonic": MethodSpec<
    { readonly verify: VerifyFactor; readonly walletId: string },
    { readonly mnemonic: Uint8Array; readonly passphrase?: Uint8Array }
  >;
  readonly "wallet.delete": MethodSpec<
    { readonly verify: VerifyFactor; readonly walletId: string },
    NullValue
  >;
  readonly "dataKeys.get": MethodSpec<{ readonly purpose: string }, Uint8Array>;
  readonly "keys.import": MethodSpec<
    { readonly family: "evm" | "solana" | "bitcoin" | "tron"; readonly secret: Uint8Array },
    {
      readonly keyId: string;
      readonly family: "evm" | "solana" | "bitcoin" | "tron";
      readonly address: string;
      readonly createdAt: number;
    }
  >;
  readonly "keys.list": MethodSpec<
    NullValue,
    ReadonlyArray<{
      readonly keyId: string;
      readonly family: "evm" | "solana" | "bitcoin" | "tron";
      readonly address: string;
      readonly createdAt: number;
    }>
  >;
  readonly "keys.remove": MethodSpec<
    { readonly verify: VerifyFactor; readonly keyId: string },
    NullValue
  >;
  readonly "keys.export": MethodSpec<
    { readonly verify: VerifyFactor; readonly keyId: string },
    Uint8Array
  >;
} = {
  "session.touch": {
    session: true,
    presence: true,
    params: nullValue,
    result: nullValue,
  },
  "vault.unlock": {
    session: false,
    presence: true,
    params: obj({ factor }),
    result: obj({ session: sessionId }),
  },
  "vault.reset": { session: false, presence: false, params: nullValue, result: nullValue },
  "vault.addFactor": {
    session: true,
    presence: true,
    params: obj({ verify: verifier, factor }),
    result: factorInfo,
  },
  "vault.removeFactor": {
    session: true,
    presence: true,
    params: obj({ verify: verifier, id: sessionId }),
    result: nullValue,
  },
  "vault.enrolVerification": {
    session: true,
    presence: true,
    params: nullValue,
    result: nullValue,
  },
  "vault.setAppLock": {
    session: true,
    presence: true,
    params: obj({ enabled: bool, verify: verifier }),
    result: nullValue,
  },
  "vault.setBlindSigning": {
    session: true,
    presence: true,
    params: obj({ enabled: bool, verify: verifier }),
    result: nullValue,
  },
  "wallet.createWithPasskey": {
    session: false,
    presence: true,
    params: createWithPasskeyParams,
    result: createdResult,
  },
  "wallet.restoreWithPasskey": {
    session: false,
    presence: true,
    params: restoreWithPasskeyParams,
    result: createdResult,
  },
  "wallet.createMnemonic": {
    session: false,
    presence: true,
    params: obj({ words: union(literal(12), literal(24)), factor: opt(factor) }),
    result: obj({
      draft: draftId,
      words: bytes(16, 1024),
      quiz: arr(int(0, 23), 3, 3),
    }),
  },
  "wallet.confirmMnemonic": {
    session: false,
    presence: true,
    params: obj({
      draft: draftId,
      answers: arr(bytes(1, 64), 3, 3),
      passphrase: opt(passphraseBytes),
    }),
    result: createdResult,
  },
  "wallet.createSlip39": {
    session: false,
    presence: true,
    params: obj({
      words: union(literal(20), literal(33)),
      groupThreshold: int(1, 16),
      groups: arr(obj({ threshold: int(1, 16), count: int(1, 16) }), 16, 1),
      factor: opt(factor),
    }),
    result: obj({
      draft: draftId,
      shares: arr(
        obj({
          group: int(0, 15),
          member: int(0, 15),
          words: bytes(16, 512),
          quiz: arr(int(4, 32), 3, 3),
        }),
        256,
        1,
      ),
    }),
  },
  "wallet.confirmSlip39": {
    session: false,
    presence: true,
    params: obj({
      draft: draftId,
      answers: arr(arr(bytes(1, 64), 3, 3), 256, 1),
      passphrase: opt(passphraseBytes),
    }),
    result: createdResult,
  },
  "wallet.addSlip39Share": {
    session: false,
    presence: true,
    params: obj({ draft: opt(draftId), share: bytes(1, 1024) }),
    result: obj({ draft: draftId, outcome: slip39ShareOutcome }),
  },
  "wallet.importSlip39": {
    session: false,
    presence: true,
    params: obj({ draft: draftId, passphrase: opt(passphraseBytes), factor: opt(factor) }),
    result: createdResult,
  },
  "wallet.discardDraft": {
    session: false,
    presence: false,
    params: obj({ draft: draftId }),
    result: nullValue,
  },
  "backup.enable": {
    session: true,
    presence: true,
    params: obj({ verify: verifier, factors: arr(backupFactor, 5, 1) }),
    result: nullValue,
  },
  "backup.update": {
    session: true,
    presence: false,
    params: nullValue,
    result: obj({ envelope: str(4_000_000) }),
  },
  "backup.disable": {
    session: true,
    presence: true,
    params: obj({ verify: verifier }),
    result: nullValue,
  },
  "backup.restore": {
    session: false,
    presence: true,
    params: obj({
      envelope: str(4_000_000),
      backupFactor: backupUnlockFactor,
      passphrases: opt(arr(obj({ walletId, passphrase: passphraseBytes }), 1000)),
      factor: opt(factor),
    }),
    result: obj({
      wallets: arr(vaultWalletInfo, 1000),
      passphraseRequired: arr(str(128), 1000),
      session: sessionId,
    }),
  },
  "wallet.importMnemonic": {
    session: false,
    presence: true,
    params: obj({
      mnemonic: bytes(1, 1024),
      passphrase: opt(passphraseBytes),
      factor: opt(factor),
    }),
    result: createdResult,
  },
  "wallet.exportMnemonic": {
    session: true,
    presence: true,
    params: obj({ verify: verifier, walletId }),
    result: obj({ mnemonic: bytes(16, 1024), passphrase: opt(passphraseBytes) }),
  },
  "wallet.delete": {
    session: true,
    presence: true,
    params: obj({ verify: verifier, walletId }),
    result: nullValue,
  },
  "dataKeys.get": {
    session: true,
    presence: false,
    params: obj({ purpose: str(32, /^[a-z0-9-]{1,32}$/) }),
    result: bytes(32),
  },
  "keys.import": {
    session: true,
    presence: true,
    params: obj({ family: keyFamily, secret: bytes(32, 64) }),
    result: keyInfo,
  },
  "keys.list": {
    session: true,
    presence: false,
    params: nullValue,
    result: arr(keyInfo, 256),
  },
  "keys.remove": {
    session: true,
    presence: true,
    params: obj({ verify: verifier, keyId }),
    result: nullValue,
  },
  "keys.export": {
    session: true,
    presence: true,
    params: obj({ verify: verifier, keyId }),
    result: bytes(1, 256),
  },
};

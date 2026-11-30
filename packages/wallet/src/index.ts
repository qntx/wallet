/**
 * The public root of @qntx/wallet (design/entry.mdx): the Wallet interface, the immutable
 * WalletSnapshot, WalletError, the API interfaces and option types, and the public data types.
 * Kernel internals are never re-exported here — host packages use the "./host" subpath, and the
 * Nostr API lives in the "./nostr" subpath (nostr(wallet)).
 */
export { parseBackupHeader } from "./backup.ts";
export type {
  BackupHeader,
  BackupHeaderKey,
  BackupHeaderWallet,
  BackupInspection,
} from "./backup.ts";
export type { BackupInfo } from "./types.ts";
export type { WalletOptions } from "./options.ts";
export {
  WalletError,
  HARDWARE_DEVICES,
  type AutoLockPolicy,
  type BackupApi,
  type CardInfo,
  type CardWalletInfo,
  type DataKeyApi,
  type DerivedNostrKey,
  type ExportedMnemonic,
  type ExportedSecret,
  type FactorInfo,
  type HardwareDevice,
  type HardwareWalletInfo,
  type InitialFactor,
  type LockReason,
  type MnemonicDraft,
  type Slip39Draft,
  type Slip39Import,
  type Slip39RecoveryProgress,
  type Slip39ShareOutcome,
  type NativeAutoLockPolicy,
  type SignerTask,
  type NostrKeyInfo,
  type NostrKeyRef,
  type PasskeyConfig,
  type StatusPayload,
  type KeyInfo,
  type KeysApi,
  type BackupFactorInput,
  type UnlockFactor,
  type Unsupported,
  type UnsupportedReason,
  type VerifyFactor,
  type VaultApi,
  type VaultState,
  type VaultWalletInfo,
  type Wallet,
  type WalletErrorCode,
  type WalletInfo,
  type WalletSnapshot,
  type WalletsApi,
} from "./types.ts";

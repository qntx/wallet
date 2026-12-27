/**
 * The kernel's surface for host packages: `startKernel` plus the injected-capability and
 * vault-store types the hosts implement, `createMemoryStore` for the Node host's store, and the
 * record-kind constraint every store validates. Everything else — vault/session/module internals —
 * is imported from `../src/...` by tests only; the package is private and bundled, never
 * published.
 */
export { KernelError, UnsupportedFormatError } from "./errors.ts";
export type { KernelErrorCode } from "./errors.ts";
export { startKernel } from "./kernel.ts";
export type {
  Argon2Cost,
  Argon2id,
  CommandControl,
  DeviceFactorStore,
  KernelPlatform,
  KernelPolicy,
  Pbkdf2,
  Port,
  PrivateExport,
  Random,
  ReceiveQuizAnswers,
  ReceiveQuizChallenge,
  VaultAnchor,
} from "./platform.ts";
export { createMemoryAnchor } from "./vault/anchor.ts";
export { applyStoreOps, cloneImage, createMemoryStore } from "./vault/memory.ts";
export { isRecordKind, VAULT_FORMAT } from "./vault/store.ts";
export type {
  RecordStore,
  StoredFactor,
  StoredRecord,
  StoreOp,
  VaultImage,
  VaultMeta,
} from "./vault/store.ts";
export { assertVaultImage } from "./vault/validate.ts";
export { createFileStore } from "./vault/file-store.ts";
export type { KernelFile } from "./vault/file-store.ts";
export { createKernelPort } from "./frame-port.ts";
export type { KernelFramePipe } from "./frame-port.ts";

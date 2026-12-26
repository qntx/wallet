/**
 * Secret-area wire protocol (design/impl/wallet-e0.mdx "协议与传输"). Shared by the kernel and the main
 * runtime: the kernel validates every request, the host validates every response. Web/Node carry
 * ProtocolValue via structured clone; the RN host encodes the same values as CBOR.
 *
 * This file is the method-table composition point: `METHODS` spreads the core table
 * (protocol/core.ts) and the nostr module's table (protocol/nostr.ts), and the status result
 * validator composes the core sections with each module's status section.
 */
import type { LockReason, StatusPayload, WalletErrorCode } from "../types.ts";
import { backupInfo } from "./backup.ts";
// oxlint-disable-next-line unicorn/prefer-export-from -- the table is composed locally AND re-exported
import { CARD_METHODS } from "./card.ts";
import { CHAINS_METHODS } from "./chains.ts";
import {
  CORE_METHODS,
  factorInfo,
  keyInfo,
  MAX_SNAPSHOT_ITEMS,
  safeTime,
  walletErrorCode,
  walletInfo,
} from "./core.ts";
import type { MethodSpec } from "./core.ts";
// oxlint-disable-next-line unicorn/prefer-export-from -- the table is composed locally AND re-exported
import { HARDWARE_METHODS } from "./hardware.ts";
// oxlint-disable-next-line unicorn/prefer-export-from -- the table is composed locally AND re-exported
import { NOSTR_METHODS, nostrStatus } from "./nostr.ts";
// oxlint-disable-next-line unicorn/prefer-export-from -- the table is composed locally AND re-exported
import { SESSIONS_METHODS } from "./sessions.ts";
// oxlint-disable-next-line unicorn/prefer-export-from -- the table is composed locally AND re-exported
import { SPARK_METHODS } from "./spark.ts";
import { arr, bool, literal, nullValue, obj, opt, str, union, validate } from "./validate.ts";
import type { NullValue, ProtocolValue, Validator } from "./validate.ts";

export type { WalletErrorCode } from "../types.ts";

export const PROTOCOL_VERSION = 3;

/**
 * Responses to requests whose `id` cannot be parsed (malformed envelope) carry id 0. Main-side
 * request ids start at 1, so a `0` is never a real pending request.
 */
export const UNATTRIBUTED_ID = 0;

/**
 * The out-of-band cancellation frame's method — never a real command, never validated or enqueued:
 * the kernel applies it the moment it is read, so a cancellation is linearized exactly where the
 * host posted it in the command stream.
 */
export const CANCEL_METHOD = "vault.cancel";

const cancelFrame = obj({
  v: literal(PROTOCOL_VERSION),
  id: literal(UNATTRIBUTED_ID),
  method: literal(CANCEL_METHOD),
});

/** Only this control frame bypasses the request queue and has no response. */
export function isCancelFrame(message: unknown): boolean {
  return validate(cancelFrame, message) !== undefined;
}

/**
 * Param field names whose bytes are secrets: the kernel consumes and wipes them, so each must own
 * its memory.
 */
export const SECRET_FIELDS = [
  "password",
  "prf",
  "prfWallet",
  "prfBackup",
  "mnemonic",
  "passphrase",
  "secret",
  "share",
  "answers",
] as const;

export type { NullValue } from "./validate.ts";
export type { ProtocolValue } from "./validate.ts";
export { CborError, decodeFrame, encodeFrame, FRAME_MAX_BYTES } from "./frames.ts";
export type { CborErrorCode } from "./frames.ts";

export type Request = {
  readonly v: typeof PROTOCOL_VERSION;
  readonly id: number;
  readonly method: string;
  readonly session?: string;
  readonly params: ProtocolValue;
};

export type ErrorPayload = {
  readonly code: WalletErrorCode;
  readonly retryAt?: number; // only for "rate-limited"
  /** Platform diagnostic `"<domain>:<code>"` — sanitized at the producer, never free text. */
  readonly detail?: string;
};

export type Response =
  | { readonly v: typeof PROTOCOL_VERSION; readonly id: number; readonly ok: ProtocolValue }
  | { readonly v: typeof PROTOCOL_VERSION; readonly id: number; readonly err: ErrorPayload };

export type KernelEvent =
  | {
      readonly v: typeof PROTOCOL_VERSION;
      readonly event: "status";
      readonly status: StatusPayload;
    }
  | { readonly v: typeof PROTOCOL_VERSION; readonly event: "locked"; readonly reason: LockReason }
  | {
      /** The kernel is (true) / is no longer (false) waiting on a system verification prompt. */
      readonly v: typeof PROTOCOL_VERSION;
      readonly event: "ceremony";
      readonly active: boolean;
    };

/**
 * The worst-case encoded size of one request, enforced by both sides: the host refuses to post a
 * request over the cap and the kernel answers an oversized raw request with `invalid-input`.
 * Responses are not capped.
 */
export const MAX_REQUEST_BYTES = 1_048_576;

/**
 * Upper-bound byte weight of a protocol value: a string costs `length * 3` (worst-case UTF-8), a
 * Uint8Array its `byteLength`, every scalar and every array element 8, and every object key
 * `key.length * 3 + 8` plus its value. Iterative — a deeply nested value cannot overflow the stack
 * — and stops once the running total passes MAX_REQUEST_BYTES, the only comparison callers make, so
 * oversized values are rejected without walking the whole value.
 */
export function requestBytes(value: ProtocolValue): number {
  let total = 0;
  const stack: ProtocolValue[] = [value];
  while (stack.length > 0) {
    if (total > MAX_REQUEST_BYTES) {
      return total;
    }
    const item = stack.pop();
    if (item === undefined) {
      continue;
    }
    if (typeof item === "string") {
      total += item.length * 3;
    } else if (item instanceof Uint8Array) {
      total += item.byteLength;
    } else if (item === null || typeof item === "boolean" || typeof item === "number") {
      total += 8;
    } else if (Array.isArray(item)) {
      // Array.isArray widens the readonly member to any[] — re-annotate the element domain.
      const elements: ReadonlyArray<ProtocolValue> = item;
      total += elements.length * 8;
      for (const element of elements) {
        stack.push(element);
      }
    } else {
      for (const [key, child] of Object.entries(item)) {
        total += key.length * 3 + 8;
        stack.push(child);
      }
    }
  }
  return total;
}

/**
 * Deep check that a structured-cloned value is a strict ProtocolValue. Structured clone keeps
 * shared references, so the value may be a graph: every object and array is checked once however
 * often it is referenced — a shared reference serializes once and must not expand on every walk —
 * and one that contains itself (a cycle, which can never be a protocol value) is rejected.
 * Iterative — a deeply nested value cannot overflow the stack.
 */
export function isProtocolValue(value: unknown): value is ProtocolValue {
  const checked = new Set<unknown>();
  // The containers on the path to the current node: meeting one again is a cycle.
  const open = new Set<unknown>();
  const stack: Array<{ readonly value: unknown } | { readonly close: unknown }> = [{ value }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) {
      break;
    }
    if ("close" in frame) {
      open.delete(frame.close);
      continue;
    }
    const item = frame.value;
    switch (typeof item) {
      case "boolean":
      case "string":
        continue;
      case "number":
        if (!Number.isSafeInteger(item)) {
          return false;
        }
        continue;
      case "object":
        break;
      default:
        return false;
    }
    if (item === null || item instanceof Uint8Array) {
      continue;
    }
    if (open.has(item)) {
      return false;
    }
    if (checked.has(item)) {
      continue;
    }
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype) {
      return false;
    }
    checked.add(item);
    open.add(item);
    stack.push({ close: item });
    for (const child of Array.isArray(item) ? item : Object.values(item)) {
      stack.push({ value: child });
    }
  }
  return true;
}

/** The status payload: core sections plus one object section per protocol module. */
const statusPayload: Validator<StatusPayload> = obj({
  protocol: literal(PROTOCOL_VERSION),
  vault: union(
    obj({
      status: union(
        literal("uninitialized"),
        literal("locked"),
        literal("unlocked"),
        literal("corrupted"),
        literal("unavailable"),
      ),
    }),
    obj({
      status: literal("unsupported"),
      reason: union(literal("older"), literal("newer")),
    }),
  ),
  factors: arr(factorInfo, MAX_SNAPSHOT_ITEMS),
  appLock: bool,
  verification: union(literal("available"), literal("unavailable")),
  wallets: arr(walletInfo, MAX_SNAPSHOT_ITEMS),
  nostr: nostrStatus,
  importedKeys: arr(keyInfo, MAX_SNAPSHOT_ITEMS),
  backup: union(backupInfo, nullValue),
  blindSigning: bool,
});

// The explicit annotation is the composition contract: a key missing from either table fails
// declaration emit, and a duplicated key fails assignability (the spread's type for that key
// cannot satisfy the intersection).
export const METHODS: {
  readonly status: MethodSpec<NullValue, StatusPayload>;
} & typeof CORE_METHODS &
  typeof CARD_METHODS &
  typeof NOSTR_METHODS &
  typeof CHAINS_METHODS &
  typeof SPARK_METHODS &
  typeof SESSIONS_METHODS &
  typeof HARDWARE_METHODS = {
  status: {
    session: false,
    presence: false,
    params: nullValue,
    result: statusPayload,
  },
  ...CORE_METHODS,
  ...CARD_METHODS,
  ...CHAINS_METHODS,
  ...NOSTR_METHODS,
  ...SPARK_METHODS,
  ...SESSIONS_METHODS,
  ...HARDWARE_METHODS,
};

// A method name must live in exactly one table: an overlap violates the never constraint.
type AssertNever<T extends never> = T;
export type MethodTablesDisjoint = [
  AssertNever<keyof typeof CORE_METHODS & keyof typeof CARD_METHODS>,
  AssertNever<keyof typeof CORE_METHODS & keyof typeof NOSTR_METHODS>,
  AssertNever<keyof typeof CORE_METHODS & keyof typeof SPARK_METHODS>,
  AssertNever<keyof typeof CARD_METHODS & keyof typeof NOSTR_METHODS>,
  AssertNever<keyof typeof CARD_METHODS & keyof typeof CHAINS_METHODS>,
  AssertNever<keyof typeof CARD_METHODS & keyof typeof SPARK_METHODS>,
  AssertNever<keyof typeof CARD_METHODS & keyof typeof SESSIONS_METHODS>,
  AssertNever<keyof typeof NOSTR_METHODS & keyof typeof SPARK_METHODS>,
  AssertNever<keyof typeof SESSIONS_METHODS & keyof typeof CORE_METHODS>,
  AssertNever<keyof typeof SESSIONS_METHODS & keyof typeof NOSTR_METHODS>,
  AssertNever<keyof typeof SESSIONS_METHODS & keyof typeof CHAINS_METHODS>,
  AssertNever<keyof typeof SESSIONS_METHODS & keyof typeof SPARK_METHODS>,
  AssertNever<keyof typeof HARDWARE_METHODS & keyof typeof CORE_METHODS>,
  AssertNever<keyof typeof HARDWARE_METHODS & keyof typeof NOSTR_METHODS>,
  AssertNever<keyof typeof HARDWARE_METHODS & keyof typeof CHAINS_METHODS>,
  AssertNever<keyof typeof HARDWARE_METHODS & keyof typeof SPARK_METHODS>,
  AssertNever<keyof typeof HARDWARE_METHODS & keyof typeof SESSIONS_METHODS>,
  AssertNever<keyof typeof HARDWARE_METHODS & keyof typeof CARD_METHODS>,
];

export type MethodName = keyof typeof METHODS;
export type ParamsOf<M extends MethodName> = ReturnType<(typeof METHODS)[M]["params"]>;
export type ResultOf<M extends MethodName> = ReturnType<(typeof METHODS)[M]["result"]>;

const lockReason: Validator<LockReason> = union(
  literal("cold-start"),
  literal("user"),
  literal("idle"),
  literal("background"),
  literal("expired"),
  literal("crashed"),
  literal("invalidated"),
);

const errorPayload = obj({
  code: walletErrorCode,
  retryAt: opt(safeTime),
  detail: opt(str(80, /^[A-Za-z0-9_.:-]+$/)),
});

/** Host-side validators: `kernelEvent` covers the push messages. */
export const kernelEvent: Validator<KernelEvent> = union(
  obj({ v: literal(PROTOCOL_VERSION), event: literal("status"), status: statusPayload }),
  obj({ v: literal(PROTOCOL_VERSION), event: literal("locked"), reason: lockReason }),
  obj({ v: literal(PROTOCOL_VERSION), event: literal("ceremony"), active: bool }),
);

/** Validates the `err` payload of a response; `ok` is checked against `METHODS[m].result`. */
export const responseError: Validator<{
  code: WalletErrorCode;
  retryAt?: number | undefined;
  detail?: string | undefined;
}> = errorPayload;

export { CARD_METHODS, HARDWARE_METHODS, NOSTR_METHODS, SESSIONS_METHODS, SPARK_METHODS };
export type {
  DeviceDisplay,
  DeviceRequest,
  DeviceResponse,
  HardwareDevice,
  HardwareOperation,
  HardwareResult,
  HardwareStep,
  LedgerCalldataDescriptor,
  LedgerDescriptors,
  LedgerTypedDataFilters,
  QrPayload,
} from "./hardware.ts";
export type {
  CardBeginParams,
  CardInputPurpose,
  CardOperation,
  CardOpResult,
  CardStep,
  CardStepParams,
  CardTapReason,
} from "./card.ts";
export type {
  HyperliquidAgentLimits,
  HyperliquidAgentSpent,
  HyperliquidAssetLimit,
  HyperliquidL1Action,
  HyperliquidL1Order,
  HyperliquidL1Params,
  HyperliquidNetwork,
  SessionInfo,
  SessionSchemes,
  SessionSchemeId,
} from "./sessions.ts";
export { CHAINS_METHODS } from "./chains.ts";
export type {
  ChainAccount,
  ChainAccountsParams,
  ChainExportedKey,
  ChainExportNode,
  ChainExportParams,
  ChainExportResult,
  ChainSignRequest,
  ChainSignResult,
  ChainTemplate,
} from "./chains.ts";
export { CORE_METHODS, walletErrorCode } from "./core.ts";
export type { MethodSpec } from "./core.ts";
export {
  BACKUP_ENVELOPE_VERSION,
  backupEnvelope,
  backupEnvelopeFactor,
  backupEnvelopeReason,
  backupEnvelopeText,
  backupHeader,
  backupInfo,
} from "./backup.ts";
export type {
  BackupFactor,
  BackupUnlockFactor,
  CreatedResult,
  CreateWithPasskeyParams,
  Factor,
  RestoreWithPasskeyParams,
  VerifyFactor,
} from "./core.ts";
export type { Slip39RecoveryProgress, Slip39ShareOutcome } from "../types.ts";
export { verifier } from "./core.ts";
export type {
  BackupEnvelopeFactor,
  BackupEnvelopeWire,
  BackupHeaderKey,
  BackupHeaderWallet,
  BackupHeaderWire,
  BackupInfo,
} from "./backup.ts";
export type {
  NostrExportFormat,
  Rumor,
  SignedEvent,
  UnsignedEventInput,
  UnwrapResult,
} from "./nostr.ts";
export type {
  FrostAggregateJob,
  SparkApprovalSummary,
  SparkApproveIntent,
  FrostSignJob,
  HtlcTimeoutSignRequest,
  IdentityStatement,
  OperatorCommitment,
  PrepareClaimRequest,
  PreparedClaim,
  PreparedLightningReceive,
  PreparedTransfer,
  PreparedTransferLeaf,
  PrepareTransferRequest,
  SigningCommitment,
  SigningTarget,
  SparkAccountRef,
  SparkKey,
  SparkLeafKey,
  SparkNetwork,
  StaticDepositClaimRequest,
  StaticDepositClaimResult,
  StaticDepositClaimStatement,
} from "./spark.ts";
export {
  ValidationError,
  arr,
  bool,
  bytes,
  int,
  literal,
  nullValue,
  obj,
  opt,
  record,
  str,
  union,
  validate,
  type Validator,
} from "./validate.ts";

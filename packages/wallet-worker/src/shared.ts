/**
 * The store RPC shared by the worker (`src/worker/store-client.ts`) and the main side
 * (`src/node/store-server.ts`). The vault image travels as plain structured-clone data — it is
 * ciphertext plus public headers only, never decrypted secrets. This file stays platform-neutral:
 * the port shape is injected on both sides.
 */
import type { KernelErrorCode, StoreOp, VaultImage } from "@qntx/wallet-kernel";
import {
  METHODS,
  ValidationError,
  bytes,
  int,
  literal,
  obj,
  record,
  str,
  union,
  validate,
} from "@qntx/wallet/protocol";
import type { MethodName, Validator } from "@qntx/wallet/protocol";

export type StorePort = {
  readonly post: (message: unknown) => void;
  readonly listen: (handler: (message: unknown) => void) => () => void;
};

export type StoreRequest =
  | { readonly t: "load"; readonly id: number }
  | { readonly t: "commit"; readonly id: number; readonly ops: ReadonlyArray<StoreOp> }
  | { readonly t: "anchor-read"; readonly id: number }
  | {
      readonly t: "anchor-replace";
      readonly id: number;
      readonly next: Uint8Array;
      readonly expected: Uint8Array | undefined;
    };

export type StoreReply =
  | { readonly t: "loaded"; readonly id: number; readonly image: WireImage }
  | { readonly t: "committed"; readonly id: number }
  | { readonly t: "anchor-loaded"; readonly id: number; readonly bytes: Uint8Array | undefined }
  | { readonly t: "anchor-replaced"; readonly id: number; readonly ok: boolean }
  | { readonly t: "failed"; readonly id: number; readonly code: KernelErrorCode }
  | { readonly t: "changed" };

/** Structured clone preserves `undefined` properties, so `meta` travels as-is. */
type WireImage = VaultImage;

export function encodeImage(image: VaultImage): WireImage {
  return { meta: image.meta, factors: image.factors, records: image.records };
}

export type IdleMinutes = 5 | 15 | 60;

export function isIdleMinutes(value: unknown): value is IdleMinutes {
  return value === 5 || value === 15 || value === 60;
}

export function idleMsOf(minutes: IdleMinutes): number {
  return minutes * 60_000;
}

/** The per-word receive/creation quiz wire bound, in UTF-8 bytes. */
export const MAX_QUIZ_ANSWER_BYTES = 64;

/** The fixed maximum session duration owned by the worker entries (never a host input). */
export const MAX_SESSION_MS: number = 12 * 3_600_000;

/**
 * The first message the Web host posts to `kernel.worker.js`: the session policy. The browser
 * worker's vault lives in IndexedDB inside the worker itself, so unlike Node there is no store port
 * — policy is all the kernel needs before `startKernel` runs.
 */
export type BrowserWorkerInit = {
  readonly t: "init";
  readonly idleMinutes: IdleMinutes;
};

function plainInitObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return undefined;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed to a plain object above
  return value as Record<string, unknown>;
}

/** Strict init-message validation; anything else must not start the kernel. */
export function isBrowserWorkerInit(value: unknown): value is BrowserWorkerInit {
  const init = plainInitObject(value);
  return (
    init !== undefined &&
    Object.keys(init).sort().join(",") === "idleMinutes,t" &&
    init["t"] === "init" &&
    isIdleMinutes(init["idleMinutes"])
  );
}

/**
 * Strict `workerData` validation for the Node kernel worker: `{ idleMinutes, storePort }` and
 * nothing else. `storePort` is checked structurally (the real type lives behind the worker_threads
 * boundary); a wrong shape must not start the kernel.
 */
export function isNodeWorkerData(
  value: unknown,
): value is { readonly idleMinutes: IdleMinutes; readonly storePort: unknown } {
  const data = plainInitObject(value);
  return (
    data !== undefined &&
    Object.keys(data).sort().join(",") === "idleMinutes,storePort" &&
    isIdleMinutes(data["idleMinutes"]) &&
    typeof data["storePort"] === "object" &&
    data["storePort"] !== null
  );
}

export type CommandRules = {
  readonly locale: string;
  readonly methods: Readonly<Partial<Record<MethodName, "allow" | "confirm">>>;
};

export const confirmable: ReadonlySet<string> = new Set<string>([
  "vault.reset",
  "vault.setAppLock",
  "vault.setBlindSigning",
  "wallet.delete",
  "chain.sign",
  "spark.approve",
]);
const methodName = (value: unknown): value is MethodName =>
  typeof value === "string" && Object.hasOwn(METHODS, value);
const methods = record(
  (name) => {
    if (!methodName(name)) {
      throw new ValidationError();
    }
    return name;
  },
  union(literal("allow"), literal("confirm")),
  Object.keys(METHODS).length,
);
const rules = obj({ locale: str(255, /./), methods });
export const commandRules: Validator<CommandRules> = (value) => {
  const parsed = rules(value);
  for (const [name, rule] of Object.entries(parsed.methods)) {
    if (rule === "confirm" && !confirmable.has(name)) {
      throw new ValidationError();
    }
  }
  Object.freeze(parsed.methods);
  return Object.freeze(parsed);
};

export const commandId: Validator<number> = int(1, Number.MAX_SAFE_INTEGER);
export const commandScope: Validator<number> = int(0, Number.MAX_SAFE_INTEGER);
const commandResult: Validator<CommandResult> = union(
  literal("approved"),
  literal("cancelled"),
  literal("unsupported"),
  literal("conflict"),
  literal("unavailable"),
);
export type CommandResult = "approved" | "cancelled" | "conflict" | "unsupported" | "unavailable";
export const decision: Validator<{ id: number; scope: number; result: CommandResult }> = obj({
  id: commandId,
  scope: commandScope,
  result: commandResult,
});

/** The factor-row ciphertext bound, applied at the private-channel edge before safeStorage. */
export const DEVICE_SEALED_MAX_BYTES = 512;

const deviceFactorId = str(32, /^[a-f0-9]{32}$/);
export type DeviceRequest =
  | {
      readonly id: number;
      readonly scope: number;
      readonly seal: { readonly factorId: string; readonly key: Uint8Array };
    }
  | {
      readonly id: number;
      readonly scope: number;
      readonly open: { readonly factorId: string; readonly sealed: Uint8Array };
    };
export const deviceRequest: Validator<DeviceRequest> = union(
  obj({
    id: commandId,
    scope: commandScope,
    seal: obj({ factorId: deviceFactorId, key: bytes(32) }),
  }),
  obj({
    id: commandId,
    scope: commandScope,
    open: obj({ factorId: deviceFactorId, sealed: bytes(1, DEVICE_SEALED_MAX_BYTES) }),
  }),
);

export type DeviceFailure = "unsupported" | "unavailable" | "factor-invalidated";
export type DeviceReply =
  | { readonly id: number; readonly scope: number; readonly sealed: Uint8Array }
  | { readonly id: number; readonly scope: number; readonly key: Uint8Array }
  | { readonly id: number; readonly scope: number; readonly failed: DeviceFailure };
export const deviceReply: Validator<DeviceReply> = union(
  obj({ id: commandId, scope: commandScope, sealed: bytes(1, DEVICE_SEALED_MAX_BYTES) }),
  obj({ id: commandId, scope: commandScope, key: bytes(32) }),
  obj({
    id: commandId,
    scope: commandScope,
    failed: union(literal("unsupported"), literal("unavailable"), literal("factor-invalidated")),
  }),
);

/**
 * The first message the Electron utility kernel reads off `process.parentPort`: the session policy
 * plus the vault directory the main process chose. Strictly validated — anything else must not
 * start the kernel. `dir` absoluteness is checked in the kernel entry (it may use node:path); this
 * file stays builtin-free.
 */
type ElectronKernelInit = {
  readonly t: "init";
  readonly idleMinutes: IdleMinutes;
  readonly dir: string;
  readonly isolatedExports?: true;
  readonly commands?: CommandRules;
  readonly deviceFactor?: "safeStorage";
};

export function parseElectronKernelInit(value: unknown): ElectronKernelInit | undefined {
  const init = plainInitObject(value);
  if (init === undefined) {
    return undefined;
  }
  const { dir, idleMinutes, t, isolatedExports, commands, deviceFactor, ...rest } = init;
  if (
    t !== "init" ||
    typeof dir !== "string" ||
    dir.length === 0 ||
    !isIdleMinutes(idleMinutes) ||
    Object.keys(rest).length > 0 ||
    (Object.hasOwn(init, "isolatedExports") && isolatedExports !== true) ||
    (Object.hasOwn(init, "deviceFactor") && deviceFactor !== "safeStorage")
  ) {
    return undefined;
  }
  const base = {
    t,
    dir,
    idleMinutes,
    ...(isolatedExports === true ? { isolatedExports: true as const } : {}),
    ...(deviceFactor === "safeStorage" ? { deviceFactor: "safeStorage" as const } : {}),
  } as const;
  if (!Object.hasOwn(init, "commands")) {
    return base;
  }
  const parsed = validate(commandRules, commands);
  return parsed === undefined ? undefined : { ...base, commands: parsed };
}

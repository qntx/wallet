/**
 * Kernel entry: the script compiled to bytecode and embedded in the runtime. Builds the platform
 * from the injected `__qntx` object and starts the kernel on the frame transport. `backends.nostr`
 * and `backends.spark` binds the host's native qs_* bridge (ABI pinned by SPARK_ABI_VERSION).
 */

import { createKernelPort } from "../../wallet-kernel/src/frame-port.ts";
import type { KernelFramePipe } from "../../wallet-kernel/src/frame-port.ts";
import { startKernel } from "../../wallet-kernel/src/kernel.ts";
import { PRODUCTION_ANCHORS } from "../../wallet-kernel/src/modules/card/protocol/index.ts";
import type { KernelPlatform } from "../../wallet-kernel/src/platform.ts";
import { createFileStore } from "../../wallet-kernel/src/vault/file-store.ts";
import type { KernelFile } from "../../wallet-kernel/src/vault/file-store.ts";
import { bindNativeAnchor } from "./anchor.ts";
import type { KernelAnchorNative } from "./anchor.ts";
import { bindNativeCardReader } from "./card.ts";
import type { KernelCardReaderNative } from "./card.ts";
import { bindNativeKeystore } from "./keystore.ts";
import type { KernelKeystoreNative } from "./keystore.ts";
import { bindNativeNostr } from "./nostr.ts";
import type { KernelNostrNative } from "./nostr.ts";
import { bindNativePasskey } from "./passkey.ts";
import type { KernelPasskeyNative } from "./passkey.ts";
import { NATIVE_POLICY } from "./policy.ts";
import { bindNativeSecureInput } from "./secure-input.ts";
import type { KernelSecureInputNative } from "./secure-input.ts";
import { bindNativeSpark } from "./spark.ts";
import type { KernelSparkNative } from "./spark.ts";

export type KernelGlobals = {
  readonly random: (length: number) => Uint8Array;
  readonly now: () => number;
  readonly elapsed: () => number;
  readonly setTimer: (delayMs: number, fn: () => void) => () => void;
  readonly pbkdf2: (
    hash: "sha256" | "sha512",
    password: Uint8Array,
    salt: Uint8Array,
    iterations: number,
    length: number,
    callback: (result: Uint8Array | undefined, error: string | undefined) => void,
  ) => void;
  readonly argon2id: (
    password: Uint8Array,
    salt: Uint8Array,
    memoryKiB: number,
    passes: number,
    lanes: number,
    length: number,
    callback: (result: Uint8Array | undefined, error: string | undefined) => void,
  ) => void;
  readonly file: KernelFile;
  readonly anchor: KernelAnchorNative;
  readonly keystore: KernelKeystoreNative;
  readonly passkey: KernelPasskeyNative;
  readonly cardReader: KernelCardReaderNative;
  readonly secureInput: KernelSecureInputNative;
  readonly frames: KernelFramePipe;
  readonly backends: {
    readonly spark: KernelSparkNative;
    readonly nostr: KernelNostrNative;
  };
};

declare const __qntx: KernelGlobals;

// Bound at kernel start so an ABI mismatch between the embedded entry and the host's native
// qs_* bridge refuses startup before the kernel serves a single frame — bindNativeSpark checks
// the version and only wraps the calls.
const spark = bindNativeSpark(__qntx.backends.spark);

const platform: KernelPlatform = {
  random: (length) => __qntx.random(length),
  now: () => __qntx.now(),
  elapsed: () => __qntx.elapsed(),
  setTimer: (delayMs, fn) => __qntx.setTimer(delayMs, fn),
  pbkdf2: async (hash, password, salt, iterations, length) =>
    new Promise((resolve, reject) => {
      __qntx.pbkdf2(hash, password, salt, iterations, length, (result, error) => {
        if (result === undefined) {
          reject(new Error(error ?? "pbkdf2 failed"));
          return;
        }
        resolve(result);
      });
    }),
  argon2id: async (password, salt, cost, length) =>
    new Promise((resolve, reject) => {
      __qntx.argon2id(
        password,
        salt,
        cost.memoryKiB,
        cost.passes,
        cost.lanes,
        length,
        (result, error) => {
          if (result === undefined) {
            reject(new Error(error ?? "argon2id failed"));
            return;
          }
          resolve(result);
        },
      );
    }),
  store: createFileStore(__qntx.file),
  anchor: bindNativeAnchor(__qntx.anchor),
  keystore: bindNativeKeystore(__qntx.keystore),
  device: undefined,
  passkey: bindNativePasskey(__qntx.passkey, (length) => __qntx.random(length)),
  card: {
    reader: bindNativeCardReader(__qntx.cardReader),
    anchors: PRODUCTION_ANCHORS,
  },
  secureInput: bindNativeSecureInput(__qntx.secureInput),
  // 15-minute presence idle lock plus the backgrounding lock (autoLock.backgroundSeconds,
  // W7); the session still ends at 24 h. See policy.ts.
  policy: NATIVE_POLICY,
  backends: {
    nostr: bindNativeNostr(__qntx.backends.nostr),
    // oxlint-disable-next-line typescript/require-await -- the loader signature is a promise
    spark: async () => spark,
  },
};

startKernel(platform, createKernelPort(__qntx.frames));

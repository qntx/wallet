import { nobleBackend } from "@qntx/nostr";
import type { MainPort, PortExit } from "@qntx/wallet/host";
import type { KernelEvent, ProtocolValue } from "@qntx/wallet/protocol";
import type { WalletErrorCode } from "@qntx/wallet/types";

import { startKernel } from "../src/kernel.ts";
import type { DRIVERS } from "../src/modules/signers/drivers.ts";
import type {
  Argon2id,
  CardPlatform,
  KernelPlatform,
  Keystore,
  PasskeyAuthenticator,
  Pbkdf2,
  Port,
  PrivateExport,
  SecureInput,
  Random,
  VaultAnchor,
} from "../src/platform.ts";
import { createMemoryAnchor } from "../src/vault/anchor.ts";
import { createMemoryStore } from "../src/vault/memory.ts";
import type { RecordStore } from "../src/vault/store.ts";
import { quickArgon2id, subtlePbkdf2 } from "./helpers.ts";

/** Mulberry32: small deterministic PRNG for tests only. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Random over a mulberry32 stream; records every draw for the leak check. */
export function seededRandom(seed: number): { random: Random; draws: Uint8Array[] } {
  const next = mulberry32(seed);
  const draws: Uint8Array[] = [];
  return {
    random: (length: number) => {
      const out = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        out[i] = Math.floor(next() * 256);
      }
      draws.push(new Uint8Array(out));
      return out;
    },
    draws,
  };
}

/**
 * Random whose two-byte draws come from `draws` (shifted in order, as integers); every other draw
 * gets a counter-prefixed fill whose first byte stays below 0x80 so scalar draws differ.
 */
export function scriptedRandom(draws: number[]): Random {
  let counter = 0;
  return (length: number) => {
    if (length === 2 && draws.length > 0) {
      const value = draws.shift() ?? 0;
      return new Uint8Array([value >> 8, value & 0xff]);
    }
    const bytes = new Uint8Array(length).fill(1);
    bytes[0] = 1 + (counter++ % 0x7f);
    return bytes;
  };
}

export type KernelResponse =
  | { readonly id: number; readonly ok: ProtocolValue }
  | {
      readonly id: number;
      readonly err: { readonly code: WalletErrorCode; readonly retryAt?: number };
    };

export type Harness = {
  readonly call: (method: string, params?: unknown, session?: string) => Promise<KernelResponse>;
  /** Every message the kernel posted, in order. */
  readonly posted: ProtocolValue[];
  readonly events: KernelEvent[];
  /** The raw shared store — direct commits simulate an external writer. */
  readonly store: RecordStore;
  /** The raw shared anchor — pass it to another harness sharing this store's host storage. */
  readonly anchor: VaultAnchor;
  readonly draws: Uint8Array[];
  /** Advances the monotonic elapsed clock (session deadlines, timers). */
  readonly advance: (ms: number) => void;
  /** Moves the wall clock by `ms` — may be negative (persisted timestamps, backoff). */
  readonly advanceWall: (ms: number) => void;
  /** The current wall-clock reading (`platform.now()`). */
  readonly wallNow: () => number;
  readonly settle: () => Promise<void>;
  /** Sends a raw (possibly malformed) message to the kernel and awaits its response. */
  readonly sendRaw: (raw: unknown) => Promise<KernelResponse>;
  /**
   * The host-runtime end of the kernel port: `post` feeds the kernel's handler, the kernel's
   * responses and events reach `listen` — what `connectKernel` expects from `spawn` in an
   * in-process (no worker) end-to-end test.
   */
  readonly hostPort: MainPort;
  /** Deliver a private export request when `isolatedExports` is enabled. */
  readonly privateExport?: (request: PrivateExport) => void;
};

/**
 * Like the real Web/Node stores: a watcher never fires for commits made through the same
 * RecordStore instance — only for other writers'. Kernel `commit` reloads explicitly, so the kernel
 * never relies on its own echo.
 */
export function nonEchoing(store: RecordStore): RecordStore {
  let ownCommits = 0;
  return {
    load: async () => store.load(),
    commit: async (ops) => {
      ownCommits++;
      try {
        await store.commit(ops);
      } catch (error) {
        ownCommits--; // a failed commit fires no watch — do not eat the next external notice
        throw error;
      }
    },
    watch: (listener) =>
      store.watch(() => {
        if (ownCommits > 0) {
          ownCommits--;
          return;
        }
        listener();
      }),
  };
}

function isResponse(message: ProtocolValue): message is {
  id: number;
  ok?: ProtocolValue;
  err?: { code: WalletErrorCode; retryAt?: number };
} {
  return (
    typeof message === "object" &&
    message !== null &&
    !Array.isArray(message) &&
    !(message instanceof Uint8Array) &&
    "id" in message &&
    ("ok" in message || "err" in message)
  );
}

function isEvent(message: ProtocolValue): message is KernelEvent & ProtocolValue {
  return (
    typeof message === "object" &&
    message !== null &&
    !Array.isArray(message) &&
    !(message instanceof Uint8Array) &&
    "event" in message
  );
}

export function createHarness(opts?: {
  seed?: number;
  start?: number;
  idleMs?: number;
  maxSessionMs?: number;
  /** KernelPolicy.activity; defaults to "presence" (the browser policy). */
  activity?: "presence" | "request";
  /** Omit the idle policy entirely (a host that never idle-locks in the foreground). */
  noIdle?: boolean;
  /** Share one store between harnesses (the raw store — each kernel still gets its own view). */
  store?: RecordStore;
  /** Wrap the kernel's store view (e.g. `nonEchoing` so own commits do not self-notify). */
  wrapStore?: ((store: RecordStore) => RecordStore) | undefined;
  /** Share one anchor between harnesses — the host storage that outlives store rewrites. */
  anchor?: VaultAnchor;
  /** Wrap the anchor the kernel sees (e.g. to hold a CAS or count host calls). */
  wrapAnchor?: ((anchor: VaultAnchor) => VaultAnchor) | undefined;
  /** Injected crypto backends (default: a spark loader that always fails). */
  backends?: KernelPlatform["backends"];
  /** Overrides the seeded stream entirely — vector tests replay recorded draws. */
  random?: Random;
  /** A platform keystore: makes this a hardware-factor (React Native) kernel. */
  keystore?: Keystore;
  /** Mark the kernel as an Electron-style desktop host. */
  desktop?: true;
  /** A desktop device-factor store. */
  device?: KernelPlatform["device"];
  /** A platform passkey authenticator: the kernel runs WebAuthn ceremonies itself (React Native). */
  passkey?: PasskeyAuthenticator;
  /** The card reader/anchor bundle (default undefined — a no-NFC host). */
  card?: CardPlatform;
  /** The platform secure-input field: the kernel collects secrets itself (React Native). */
  secureInput?: SecureInput;
  /** Overrides the WebCrypto PBKDF2 (spies observing seed derivation). */
  pbkdf2?: Pbkdf2;
  /** The real cost, for the vector tests; every other test stretches at a token cost. */
  argon2id?: Argon2id;
  /** Refuse a posted message (the native CBOR boundary throws for an unencodable response). */
  throwOnPost?: (message: ProtocolValue) => boolean;
  /** Install the private-export listener on the kernel port. */
  isolatedExports?: boolean;
  /** Device drivers for the signers module (default: the production registry). */
  drivers?: typeof DRIVERS;
}): Harness {
  let now = opts?.start ?? 1_700_000_000_000; // wall clock — persisted timestamps only
  let elapsed = 0; // monotonic clock — session deadlines and timers
  const seeded = seededRandom(opts?.seed ?? 1);
  const random = opts?.random ?? seeded.random;
  const { draws } = seeded;
  const inner = opts?.store ?? createMemoryStore();
  const store = opts?.wrapStore === undefined ? inner : opts.wrapStore(inner);
  const innerAnchor = opts?.anchor ?? createMemoryAnchor();
  const anchor = opts?.wrapAnchor === undefined ? innerAnchor : opts.wrapAnchor(innerAnchor);
  const posted: ProtocolValue[] = [];
  const events: KernelEvent[] = [];
  const pending = new Map<number, (response: KernelResponse) => void>();
  const timers: Array<{ fireAt: number; fn: () => void }> = [];
  let handler: ((message: unknown) => void) | undefined;
  let hostListener: ((message: unknown) => void) | undefined;
  let hostExit: ((reason: PortExit) => void) | undefined;
  let acceptPrivateExport: ((request: PrivateExport) => void) | undefined;

  const port: Port = {
    ...(opts?.isolatedExports === true
      ? {
          listenExports: (accept: (request: PrivateExport) => void) => {
            acceptPrivateExport = accept;
          },
        }
      : {}),
    post: (message) => {
      if (opts?.throwOnPost?.(message) === true) {
        throw new Error("port refused the message");
      }
      posted.push(message);
      if (isResponse(message)) {
        const resolve = pending.get(message.id);
        if (resolve !== undefined) {
          pending.delete(message.id);
          const { ok, err } = message;
          resolve(
            ok !== undefined || err === undefined
              ? { id: message.id, ok: ok ?? null }
              : { id: message.id, err },
          );
        }
      } else if (isEvent(message)) {
        events.push(message);
      }
      hostListener?.(message);
    },
    listen: (h) => {
      handler = h;
      return () => {
        handler = undefined;
      };
    },
  };

  const takeDueTimer = (): { fn: () => void } | undefined => {
    timers.sort((a, b) => a.fireAt - b.fireAt);
    const due = timers.findIndex((t) => t.fireAt <= elapsed);
    return due === -1 ? undefined : timers.splice(due, 1)[0];
  };

  const platform: KernelPlatform = {
    random,
    now: () => now,
    elapsed: () => elapsed,
    // Fake timers driven by the monotonic clock: `advance` fires everything that came due.
    setTimer: (delayMs, fn) => {
      const entry = { fireAt: elapsed + delayMs, fn };
      timers.push(entry);
      return () => {
        const index = timers.indexOf(entry);
        if (index !== -1) {
          timers.splice(index, 1);
        }
      };
    },
    pbkdf2: opts?.pbkdf2 ?? subtlePbkdf2,
    argon2id: opts?.argon2id ?? quickArgon2id,
    store,
    anchor,
    policy: {
      maxSessionMs: opts?.maxSessionMs ?? 12 * 3_600_000,
      maxScryptLogN: 20,
      idle:
        opts?.noIdle === true
          ? undefined
          : { ms: opts?.idleMs ?? 15 * 60_000, activity: opts?.activity ?? "presence" },
    },
    keystore: opts?.keystore,
    ...(opts?.desktop === true ? { desktop: true as const } : {}),
    ...(opts?.device === undefined ? {} : { device: opts.device }),
    passkey: opts?.passkey,
    card: opts?.card,
    secureInput: opts?.secureInput,
    backends: opts?.backends ?? {
      spark: async () => {
        await Promise.resolve();
        throw new Error("no spark backend in this harness");
      },
      nostr: nobleBackend,
    },
  };
  startKernel(platform, port, opts?.drivers);

  const hostPort: MainPort = {
    post: (message) => {
      handler?.(message);
    },
    listen: (h) => {
      hostListener = h;
      return () => {
        hostListener = undefined;
      };
    },
    onExit: (h) => {
      hostExit = h;
      return () => {
        hostExit = undefined;
      };
    },
    terminate: () => {
      hostExit?.("crashed");
    },
  };

  let nextId = 1;
  return {
    posted,
    events,
    hostPort,
    ...(opts?.isolatedExports === true
      ? {
          privateExport: (request: PrivateExport) => {
            if (acceptPrivateExport === undefined) {
              throw new Error("private export listener unavailable");
            }
            acceptPrivateExport(request);
          },
        }
      : {}),
    store: inner,
    anchor: innerAnchor,
    draws,
    call: async (method, params, session) =>
      new Promise<KernelResponse>((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        handler?.({ v: 3, id, method, session, params: params ?? null });
      }),
    advance: (ms) => {
      elapsed += ms;
      // Fire due timers in deadline order; a firing timer may re-arm itself (idle reschedule).
      for (;;) {
        const timer = takeDueTimer();
        if (timer === undefined) {
          break;
        }
        timer.fn();
      }
    },
    advanceWall: (ms) => {
      now += ms;
    },
    wallNow: () => now,
    settle: async () => {
      // Store watchers reload the image asynchronously; let them flush.
      await new Promise<void>((resolve) => {
        setTimeout(resolve);
      });
    },
    sendRaw: async (raw) => {
      // The kernel replies with the parsed id only when v and id are both well-formed.
      let expectedId = 0;
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const fields = raw as { v?: unknown; id?: unknown };
        if (
          fields.v === 3 &&
          typeof fields.id === "number" &&
          Number.isSafeInteger(fields.id) &&
          fields.id >= 0
        ) {
          expectedId = fields.id;
        }
      }
      return new Promise<KernelResponse>((resolve) => {
        pending.set(expectedId, resolve);
        handler?.(raw);
      });
    },
  };
}

/** `ArrayBuffer#transfer` is newer than the lib the tests compile against — guard, don't assert. */
const canTransfer = (
  buffer: ArrayBuffer,
): buffer is ArrayBuffer & { transfer: () => ArrayBuffer } => "transfer" in buffer;

/**
 * Detaches every exact-view `Uint8Array` buffer inside `value` — what a real `port.post` does to
 * the buffers `collectTransferables` lists. Hand the awaited kernel reply to it: kernel internals
 * must keep no reference to a buffer it posted, and this is how a test proves it.
 */
export const detachTransferables = (value: unknown, depth = 0): void => {
  if (depth > 8 || value === null || typeof value !== "object") {
    return;
  }
  if (value instanceof Uint8Array) {
    const { buffer } = value;
    if (
      buffer instanceof ArrayBuffer &&
      value.byteOffset === 0 &&
      value.byteLength === buffer.byteLength &&
      canTransfer(buffer)
    ) {
      buffer.transfer();
    }
    return;
  }
  const items: ReadonlyArray<unknown> = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) {
    detachTransferables(item, depth + 1);
  }
};

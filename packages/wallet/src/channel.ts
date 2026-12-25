/**
 * The host side of the kernel channel (design/enclave.mdx "协议与传输"): port lifecycle, respawn,
 * request/response correlation and wire validation. Internal to the `./host` subpath — reserved for
 * host packages (wallet-worker, wallet-native); applications must not use it.
 */
import type { PlainMethod, SecretMethod, SecretWire } from "./factors.ts";
import {
  CANCEL_METHOD,
  isProtocolValue,
  kernelEvent,
  MAX_REQUEST_BYTES,
  METHODS,
  PROTOCOL_VERSION,
  requestBytes,
  responseError,
  UNATTRIBUTED_ID,
  ValidationError,
} from "./protocol/index.ts";
import type { MethodName, ParamsOf, ProtocolValue, ResultOf } from "./protocol/index.ts";
import { WalletError } from "./types.ts";
import type { LockReason, StatusPayload } from "./types.ts";

/**
 * Why the kernel port ended: a fault in the enclave/transport, or a deliberate host-side lock
 * triggered by the platform (native background expiry — W7).
 */
export type PortExit = "crashed" | "background";

/** The host packages' side of the kernel channel (worker, JSI runtime, in-process test port). */
export type MainPort = {
  readonly post: (message: ProtocolValue, transfer: ArrayBuffer[]) => void;
  readonly listen: (handler: (message: unknown) => void) => () => void;
  readonly onExit: (handler: (reason: PortExit) => void) => () => void;
  readonly terminate: () => void;
};

export function integrity(message: string): WalletError {
  return new WalletError("integrity", message);
}

/**
 * Detects the port's own "cannot encode" refusal: a WalletError-shaped throw whose code is exactly
 * "invalid-input". Matched by brand rather than `instanceof` — the port may carry a copy of the
 * class loaded through a different module resolution; the exact-code check keeps any other refusal
 * (including a foreign WalletError-shaped one) an integrity failure.
 */
const isEncodingRefusal = (error: unknown): boolean =>
  error instanceof Error &&
  error.name === "WalletError" &&
  "code" in error &&
  error.code === "invalid-input";

/** Schedules `fn` after `delayMs` and returns a cancel function — injected by the host package. */
export type SetTimer = (delayMs: number, fn: () => void) => () => void;

/**
 * A silent kernel is a wedged kernel: the request at the head of the kernel's serial queue gets
 * this long before the port is replaced, not counting time spent inside a system verification
 * prompt (the kernel's `ceremony` events suspend the timer). Requests still queued behind the head
 * are not timed — the kernel answers in order, so only the head can wedge.
 */
const CALL_TIMEOUT_MS = 60_000;

/**
 * Posted-but-unanswered requests. Kept well below the native runtime's inbound cap of 64
 * (KernelRuntime's kMaxInboundFrames, past which it fails closed) so a busy kernel delays requests
 * instead of killing the session; Web/Node get the same bound so all hosts behave alike.
 */
export const MAX_IN_FLIGHT = 32;

type Pending = {
  readonly method: MethodName;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: WalletError) => void;
};

type Cancellation = { readonly aborted: boolean };
export type CommandSignal = (method: MethodName) => Cancellation | undefined;

/** A fully validated request waiting for an in-flight slot; only posted entries are in `pending`. */
type Outbound = Pending & {
  readonly signal: Cancellation | undefined;
  readonly id: number;
  readonly message: Record<string, ProtocolValue>;
  readonly wire: SecretWire | undefined;
};

/**
 * State callbacks: the channel owns the port lifecycle and message ordering; the wallet owns the
 * snapshot state these events describe. `onLocked`/`onCrashed` fire before the port is replaced so
 * the wallet can stamp the lock reason.
 */
export type ChannelHandlers = {
  readonly onStatus: (status: StatusPayload) => void;
  readonly onLocked: (reason: LockReason) => void;
  readonly onCrashed: () => void;
};

export class Channel {
  /** The live kernel session; attached to every request and cleared whenever it is gone. */
  session: string | undefined;

  private port: MainPort | undefined;
  private unlisten: (() => void) | undefined;
  private unlistenExit: (() => void) | undefined;
  private generation = 0;
  /** The kernel reported a pending system verification prompt — the watchdog is suspended. */
  private ceremony = false;

  private readonly pending = new Map<number, Pending>();
  private readonly queue: Outbound[] = [];
  /** Times the earliest pending request — the one the kernel is working on. */
  private watchdog: { readonly id: number; readonly cancel: () => void } | undefined;
  private nextId = 1;
  private destroyed = false;
  /** Terminal state: the kernel peer proved untrustworthy; every later call fails with it. */
  private broken: WalletError | undefined;
  /** An unlocked status held back until the session it belongs to is installed. */
  private deferredStatus: StatusPayload | undefined;
  /** Whether the current port has delivered its first valid status event. */
  private portReady = false;
  private readyPromise: Promise<void>;
  private resolveReady: (() => void) | undefined;
  private rejectReady: ((error: WalletError) => void) | undefined;

  private readonly spawn: () => MainPort;
  private readonly handlers: ChannelHandlers;
  private readonly setTimer: SetTimer;
  readonly commandSignal: CommandSignal | undefined;

  constructor(
    spawn: () => MainPort,
    handlers: ChannelHandlers,
    setTimer: SetTimer,
    commandSignal?: CommandSignal,
  ) {
    this.commandSignal = commandSignal;
    this.spawn = spawn;
    this.handlers = handlers;
    this.setTimer = setTimer;
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
  }

  /** Spawns the first kernel and resolves once its initial status event arrives. */
  async start(): Promise<void> {
    this.respawn();
    return this.readyPromise;
  }

  /** Resolves when the current port has delivered its first status event. */
  get ready(): Promise<void> {
    return this.readyPromise;
  }

  /**
   * Posts the out-of-band cancellation through the live port, in FIFO order behind every command
   * already posted. The kernel applies it the moment it is read: commands read before it hold the
   * old cancellation generation and unwind; commands read after capture the new one at admission,
   * so a fresh command is never killed by a cancellation that merely arrived late. Queued commands
   * carrying an aborted signal never dispatch at all. No-op without a live port: a dead kernel
   * holds nothing to cancel.
   */
  postCancel(): void {
    const { port } = this;
    if (port === undefined) {
      return;
    }
    try {
      port.post({ v: PROTOCOL_VERSION, id: UNATTRIBUTED_ID, method: CANCEL_METHOD }, []);
    } catch {
      // A broken port cancels nothing — its commands die with it.
    }
  }

  /**
   * Terminates the current port and spawns a fresh secret runtime, keeping the vault image (the
   * host-side store survives the worker). "Lock destroys the enclave."
   */
  respawn(): void {
    if (this.destroyed || this.broken !== undefined) {
      return;
    }
    this.unlisten?.();
    this.unlistenExit?.();
    this.port?.terminate();
    this.port = undefined;
    this.session = undefined;
    this.deferredStatus = undefined;
    this.ceremony = false;
    this.watchdog?.cancel();
    this.watchdog = undefined;
    this.portReady = false;

    const generation = ++this.generation;
    // Settle the previous gate: a call still awaiting it must not hang — the kernel it was
    // waiting for is gone, so "locked" (session destroyed) applies.
    // oxlint-disable-next-line promise/prefer-await-to-then -- marks the stale gate as handled without swallowing it for awaiters
    void this.readyPromise.catch(() => undefined);
    this.rejectReady?.(new WalletError("locked", "the kernel restarted"));
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // A rejected gate with nobody awaiting it (e.g. destroy() mid-boot) must not surface as
    // an unhandled rejection; callers that do await still observe the rejection.
    // oxlint-disable-next-line promise/prefer-await-to-then -- marks the gate as handled without swallowing it for awaiters
    void this.readyPromise.catch(() => undefined);
    try {
      const port = this.spawn();
      this.unlisten = port.listen((message) => {
        this.onMessage(message, generation);
      });
      this.unlistenExit = port.onExit((reason) => {
        this.onExit(reason, generation);
      });
      this.port = port;
    } catch (error) {
      // A host that cannot spawn has no kernel to talk to — fail closed like a dead peer.
      const spawnError = integrity("could not spawn the kernel port");
      spawnError.cause = error;
      this.breakChannel(spawnError);
    }
  }

  private onExit(reason: PortExit, generation: number): void {
    if (generation !== this.generation || this.destroyed || this.broken !== undefined) {
      return;
    }
    this.session = undefined;
    this.deferredStatus = undefined;
    if (!this.portReady) {
      // Death before the first valid status means the runtime never ran honestly (worker
      // blocked by CSP, a script that fails to load, protocol skew): no respawn — a fresh
      // spawn would face the same broken peer. Initial connect rejects with integrity;
      // a respawned port dying this way breaks the wallet.
      this.breakChannel(integrity("the kernel port died before its first status"));
      return;
    }
    if (reason === "background") {
      // The platform backgrounded the app past autoLock.backgroundSeconds and locked the
      // enclave: not a crash — take the lock path so the user sees the real reason.
      this.lockWith("background");
      return;
    }
    // A proven port dying is a crash: fail everything in flight, mark it, respawn.
    this.failPending(new WalletError("crashed", "the kernel port exited"));
    this.handlers.onCrashed();
    this.respawn();
  }

  /**
   * Immediate host-side lock: no kernel round trip. Fails everything in flight with `locked`, drops
   * the session, reports the user lock, and replaces the port — the old worker can never answer
   * again. Safe mid-commit: IndexedDB transactions are atomic.
   */
  lockNow(): void {
    this.lockWith("user");
  }

  private lockWith(reason: "user" | "background"): void {
    if (this.destroyed || this.broken !== undefined) {
      return;
    }
    this.session = undefined;
    this.deferredStatus = undefined;
    this.failPending(new WalletError("locked", "the vault locked"));
    this.handlers.onLocked(reason);
    this.respawn();
  }

  private onCallTimeout(): void {
    if (this.destroyed || this.broken !== undefined) {
      return;
    }
    this.failPending(new WalletError("crashed", "the kernel did not answer in time"));
    this.handlers.onCrashed();
    this.respawn();
  }

  private failPending(error: WalletError): void {
    this.ceremony = false;
    this.watchdog?.cancel();
    this.watchdog = undefined;
    for (const [, pending] of this.pending) {
      pending.reject(error);
    }
    this.pending.clear();
    // Queued requests never reached the port — their wires are still live buffers to wipe.
    for (const outbound of this.queue) {
      outbound.wire?.wipe();
      outbound.reject(error);
    }
    this.queue.length = 0;
  }

  /** (Re)arms the watchdog on `pending`'s insertion-ordered head, or clears it when empty. */
  private armWatchdog(): void {
    this.watchdog?.cancel();
    const head = this.pending.keys().next().value;
    this.watchdog =
      head === undefined || this.ceremony
        ? undefined
        : {
            id: head,
            cancel: this.setTimer(CALL_TIMEOUT_MS, () => {
              this.onCallTimeout();
            }),
          };
  }

  /** A `ceremony` event suspends (active) or re-arms (inactive) the watchdog on the current head. */
  private onCeremony(active: boolean): void {
    if (this.ceremony === active) {
      return;
    }
    this.ceremony = active;
    if (active) {
      this.watchdog?.cancel();
      this.watchdog = undefined;
    } else {
      this.armWatchdog();
    }
  }

  /** Removes the pending entry, re-timing the watchdog when the head settled, then runs `fn`. */
  private settle(id: number, fn: (pending: Pending) => void): void {
    const pending = this.pending.get(id);
    if (pending !== undefined) {
      this.pending.delete(id);
      if (this.watchdog?.id === id) {
        this.armWatchdog();
      }
      fn(pending);
      this.drainQueue();
    }
  }

  /**
   * Posts queued requests in FIFO order while under the in-flight bound. Only posted requests are
   * in `pending` (and timed by the watchdog) — queued ones are not the kernel's head yet.
   */
  private drainQueue(): void {
    while (this.queue.length > 0 && this.pending.size < MAX_IN_FLIGHT && this.port !== undefined) {
      const outbound = this.queue.shift();
      if (outbound === undefined) {
        return;
      }
      if (outbound.signal?.aborted === true) {
        outbound.reject(new WalletError("cancelled", "command cancelled before dispatch"));
        continue;
      }
      this.pending.set(outbound.id, outbound);
      if (this.watchdog === undefined) {
        // Pending went empty → non-empty: this request is the head the kernel works on next.
        this.armWatchdog();
      }
      try {
        this.port.post(outbound.message, outbound.wire?.transfer ?? []);
      } catch (error) {
        this.pending.delete(outbound.id);
        if (this.watchdog?.id === outbound.id) {
          this.armWatchdog();
        }
        outbound.wire?.wipe();
        // A port that cannot encode the request says so itself ("invalid-input") — re-issued
        // fresh so the message names the failure regardless of what the refusal carried. Any
        // other refusal is the port refusing the message: integrity.
        outbound.reject(
          isEncodingRefusal(error)
            ? new WalletError("invalid-input", "the kernel port cannot encode the request")
            : integrity("the kernel port refused the message"),
        );
      }
    }
  }

  /**
   * Terminal failure: terminate the port, fail everything in flight, and latch `broken` so every
   * later call rejects with the same error. The snapshot is left untouched.
   */
  private breakChannel(error: WalletError): void {
    this.broken = error;
    this.session = undefined;
    this.deferredStatus = undefined;
    this.failPending(error);
    this.rejectReady?.(error);
    this.unlisten?.();
    this.unlistenExit?.();
    this.port?.terminate();
    this.port = undefined;
    this.generation++; // anything the dead port still emits is stale
  }

  /** A malformed protocol peer cannot be trusted — it fails closed, never respawns. */
  private poison(reason: string): void {
    this.breakChannel(integrity(reason));
  }

  private onMessage(raw: unknown, generation: number): void {
    if (generation !== this.generation) {
      return; // a dead port must not steer the wallet
    }
    if (
      !isProtocolValue(raw) ||
      typeof raw !== "object" ||
      raw === null ||
      raw instanceof Uint8Array ||
      Array.isArray(raw)
    ) {
      this.poison("malformed kernel message");
      return;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed to a plain record above
    const message = raw as Readonly<Record<string, ProtocolValue>>;
    if ("id" in message) {
      this.onResponse(message);
      return;
    }
    if ("event" in message) {
      let event;
      try {
        event = kernelEvent(message);
      } catch (error) {
        if (!(error instanceof ValidationError)) {
          throw error;
        }
        this.poison("malformed kernel event");
        return;
      }
      if (event.event === "status") {
        if (event.status.vault.status !== "unlocked") {
          this.session = undefined;
          this.deferredStatus = undefined;
          this.handlers.onStatus(event.status);
        } else if (this.session === undefined) {
          // The unlock/create response has not delivered the session yet — subscribers must
          // never see "unlocked" while requests would go out sessionless.
          this.deferredStatus = event.status;
        } else {
          this.handlers.onStatus(event.status);
        }
        this.portReady = true;
        this.resolveReady?.();
      } else if (event.event === "locked") {
        // A locked event destroys the enclave: drop the session, tear down the port, respawn.
        this.session = undefined;
        this.deferredStatus = undefined;
        this.handlers.onLocked(event.reason);
        this.failPending(new WalletError("locked", "the vault locked"));
        this.respawn();
      } else {
        this.onCeremony(event.active);
      }
      return;
    }
    this.poison("unrecognised kernel message");
  }

  private onResponse(message: Readonly<Record<string, ProtocolValue>>): void {
    const { id } = message;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || message["v"] !== PROTOCOL_VERSION) {
      this.poison("malformed response envelope");
      return;
    }
    const pending = this.pending.get(id);
    if (pending === undefined) {
      // Includes UNATTRIBUTED_ID 0 — never a live request.
      this.poison("response for an unknown request");
      return;
    }
    const hasOk = "ok" in message;
    const hasErr = "err" in message;
    if (hasOk === hasErr) {
      // Keep the entry so poison's failPending rejects this caller too.
      this.poison("malformed response body");
      return;
    }
    if (hasErr) {
      try {
        const err = responseError(message["err"]);
        this.settle(id, (p) => {
          p.reject(
            new WalletError(
              err.code,
              `kernel returned ${err.code}`,
              typeof err.retryAt === "number" ? err.retryAt : undefined,
              err.detail,
            ),
          );
        });
      } catch (error) {
        if (!(error instanceof ValidationError)) {
          throw error;
        }
        this.poison("malformed error payload");
      }
      return;
    }
    try {
      const result = METHODS[pending.method].result(message["ok"]);
      this.settle(id, (p) => {
        p.resolve(result);
      });
    } catch (error) {
      if (!(error instanceof ValidationError)) {
        throw error;
      }
      this.poison("invalid result from the kernel");
    }
  }

  /**
   * Sends one request carrying no secret bytes and resolves with the validated result. The kernel
   * answers with status → response → locked, so the snapshot is already current when this settles.
   */
  async call<M extends PlainMethod>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    return this.send(method, params, this.commandSignal?.(method));
  }

  /**
   * Sends one request whose params carry secret bytes. Invariant: every wire handed in is either on
   * the transfer list of exactly one successful `port.post`, or wiped — on every path that does not
   * post: ready-gate rejection, broken, destroyed/no port, oversize, `port.post` throwing.
   */
  async callWithSecrets<M extends SecretMethod>(
    method: M,
    params: ParamsOf<M>,
    wire: SecretWire,
    signal?: Cancellation,
  ): Promise<ResultOf<M>> {
    return this.send(method, params, signal, wire);
  }

  private async send<M extends MethodName>(
    method: M,
    params: ParamsOf<M>,
    signal: Cancellation | undefined,
    wire?: SecretWire,
  ): Promise<ResultOf<M>> {
    try {
      await this.readyPromise;
      if (this.broken !== undefined) {
        throw this.broken;
      }
      const { port } = this;
      if (this.destroyed || port === undefined) {
        throw new WalletError("locked", "wallet is destroyed");
      }
      const id = this.nextId++;
      const message: Record<string, ProtocolValue> = { v: PROTOCOL_VERSION, id, method, params };
      // Attach the session whenever we hold one: the create/import methods are session:false
      // in the table because the rule is dynamic (required exactly when the vault is initialized).
      if (this.session !== undefined) {
        message["session"] = this.session;
      }
      // The whole envelope counts against the cap — an oversized request never reaches the port.
      if (requestBytes(message) > MAX_REQUEST_BYTES) {
        throw new WalletError("invalid-input", "request exceeds the size limit");
      }
      const result = await new Promise<unknown>((resolve, reject) => {
        this.queue.push({ id, method, message, wire, signal, resolve, reject });
        this.drainQueue();
      });
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated by METHODS[method].result
      return result as ResultOf<M>;
    } catch (error) {
      wire?.wipe();
      throw error;
    }
  }

  /** Fires the deferred unlocked status, if any, once the session is installed. */
  flushStatus(): void {
    const status = this.deferredStatus;
    if (status !== undefined && this.session !== undefined) {
      this.deferredStatus = undefined;
      this.handlers.onStatus(status);
    }
  }

  /** Terminates the port without respawn; later calls fail "locked". */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.unlisten?.();
    this.unlistenExit?.();
    this.port?.terminate();
    this.port = undefined;
    this.session = undefined;
    this.deferredStatus = undefined;
    this.rejectReady?.(new WalletError("locked", "wallet is destroyed"));
    this.failPending(new WalletError("locked", "wallet is destroyed"));
  }
}

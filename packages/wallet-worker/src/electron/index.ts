/**
 * The Electron renderer host: `createElectronWallet` spawns the kernel utility through the
 * preload/main broker chain — a MessageChannel port is transferred renderer → preload → main →
 * utility, and frames ride it directly after the handshake. One kernel per app: a second window is
 * refused (`unavailable`). Locks behave like the Web host — presence-refreshed idle, lock on
 * pagehide — plus the main process's lock on suspend/screen-lock/quit.
 */
import { WalletError } from "@qntx/wallet";
import type { Wallet, WalletOptions } from "@qntx/wallet";
import { connectKernel, spawnFrameHost } from "@qntx/wallet/host";
import type { MainPort } from "@qntx/wallet/host";
import { validate, walletErrorCode } from "@qntx/wallet/protocol";

import { bestEffort, subscribePresence } from "../browser/presence.ts";
import { exportTarget } from "../export.ts";
import type { ExportTarget } from "../export.ts";
import { confirmable } from "../shared.ts";

export type { ExportTarget } from "../export.ts";

let sequence = 0;
const spawns = new WeakMap<
  Wallet,
  { readonly id: () => number | undefined; readonly cancel: () => void }
>();

/** Cancel queued and pending command consent when the active account changes. */
export function cancelPendingConfirmation(wallet: Wallet): void {
  spawns.get(wallet)?.cancel();
}

/** Ask the native owner to reveal one secret or prove a receive backup in the isolated display. */
export async function requestExport(
  wallet: Wallet,
  target: ExportTarget,
  signal: AbortSignal,
): Promise<"shown" | "proven"> {
  const id = spawns.get(wallet)?.id();
  if (id === undefined) {
    throw new WalletError("unavailable", "no live Electron wallet");
  }
  const selected = validate(exportTarget, target);
  if (selected === undefined) {
    throw new WalletError("invalid-input", "invalid export target");
  }
  if (signal.aborted) {
    throw new WalletError("cancelled", "export cancelled");
  }
  const { port1: port, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const finish = (result: unknown): void => {
      listeners.abort();
      signal.removeEventListener("abort", abort);
      globalThis.clearTimeout(timer);
      port.close();
      if (result === "proven" && selected.kind === "receiveQuiz") {
        resolve(result);
      } else if (result === "shown" && selected.kind !== "receiveQuiz") {
        resolve(result);
      } else {
        reject(
          new WalletError(
            validate(walletErrorCode, result) ?? "unavailable",
            "isolated export failed",
          ),
        );
      }
    };
    const abort = (): void => {
      port.postMessage("abort");
      finish("cancelled");
    };
    // Bound a missing transport across the four broker deadlines, including target resolution.
    const timer = globalThis.setTimeout(() => finish("unavailable"), 4 * 60_000);
    signal.addEventListener("abort", abort, { once: true });
    const options = { signal: listeners.signal };
    port.addEventListener("message", (event) => finish(event.data), options);
    port.addEventListener("messageerror", () => finish("unavailable"), options);
    port.addEventListener("close", () => finish("unavailable"), options);
    port.start();
    try {
      window.postMessage({ t: "qntx-wallet:export", id, target: selected }, "*", [port2]);
    } catch {
      port2.close();
      finish("unavailable");
    }
  });
}

type ExitMessage = {
  readonly t: "qntx-wallet:exit";
  readonly id: unknown;
  readonly reason: unknown;
};

function isExitMessage(data: unknown): data is ExitMessage {
  return (
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    (data as { t?: unknown }).t === "qntx-wallet:exit"
  );
}

const DEVICE_PROBE_MS = 2_000;

function waitForDeviceFactor(id: number): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (available: boolean): void => {
      globalThis.clearTimeout(timer);
      window.removeEventListener("message", onWindowMessage);
      resolve(available);
    };
    const onWindowMessage = (event: MessageEvent): void => {
      // oxlint-disable-next-line unicorn/prefer-global-this -- DOM types window as the window proxy; globalThis does not overlap
      if (event.source !== window) {
        return;
      }
      const data: unknown = event.data;
      if (
        typeof data !== "object" ||
        data === null ||
        Array.isArray(data) ||
        Object.keys(data).sort().join(",") !== "available,id,t" ||
        (data as { t?: unknown }).t !== "qntx-wallet:device" ||
        (data as { id?: unknown }).id !== id
      ) {
        return;
      }
      finish((data as { available?: unknown }).available === true);
    };
    const timer = globalThis.setTimeout(() => {
      finish(false);
    }, DEVICE_PROBE_MS);
    window.addEventListener("message", onWindowMessage);
  });
}

export async function createElectronWallet(options: WalletOptions): Promise<Wallet> {
  const { autoLock } = options;
  if (autoLock.platform !== "web") {
    throw new WalletError(
      "invalid-input",
      "createElectronWallet accepts only the web autoLock policy",
    );
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the preload exposes exactly this boolean marker
  if ((globalThis as { qntxWalletKernel?: unknown }).qntxWalletKernel !== true) {
    throw new WalletError(
      "unavailable",
      "exposeWalletKernel() is not installed in this window's preload",
    );
  }

  let current: number | undefined;
  let deviceFactorAvailable = false;
  let scope = new AbortController();
  let refused = false;
  const invalidate = (): void => {
    scope.abort();
    scope = new AbortController();
  };

  const spawn = (): MainPort => {
    const id = ++sequence;
    current = id;
    const channel = new MessageChannel();
    const port = channel.port1;
    const deviceProbe = waitForDeviceFactor(id);
    let probeSettled = false;
    let disposed = false;
    const earlyFrames: ArrayBuffer[] = [];

    const exitCbs = new Set<(reason: "crashed" | "background") => void>();
    const fire = (reason: "crashed" | "background"): void => {
      for (const cb of exitCbs) {
        cb(reason);
      }
    };

    const onPortClose = (): void => {
      fire("crashed");
    };
    const onWindowMessage = (event: MessageEvent): void => {
      // oxlint-disable-next-line unicorn/prefer-global-this -- DOM types window as the window proxy; globalThis does not overlap
      if (event.source !== window || !isExitMessage(event.data) || event.data.id !== id) {
        return;
      }
      const { reason } = event.data;
      if (reason === "unavailable") {
        refused = true;
      }
      fire(reason === "background" ? "background" : "crashed");
    };
    const dispose = (): void => {
      disposed = true;
      earlyFrames.length = 0;
      if (id === current) {
        invalidate();
        current = undefined;
      }
      port.removeEventListener("message", onMessage);
      port.removeEventListener("close", onPortClose);
      window.removeEventListener("message", onWindowMessage);
      port.close();
    };

    let messageCb: ((frame: ArrayBuffer) => void) | undefined;
    // Frames arrive as plain ArrayBuffers; anything else on this channel is a transport
    // violation and crashes the port, exactly like an undecodable frame.
    const onMessage = (event: MessageEvent): void => {
      if (event.data instanceof ArrayBuffer) {
        if (probeSettled) {
          messageCb?.(event.data);
        } else {
          earlyFrames.push(event.data);
        }
      } else {
        fire("crashed");
      }
    };
    void deviceProbe.then((available) => {
      if (id === current) {
        deviceFactorAvailable = available;
      }
      probeSettled = true;
      if (!disposed) {
        for (const frame of earlyFrames.splice(0)) {
          messageCb?.(frame);
        }
      }
    });

    const pipe = {
      post: (frame: ArrayBuffer): void => {
        // No transfer list: binary transfer across this boundary is detached locally but
        // delivered as null (S1). The structured-clone copy is synchronous, so wiping right
        // after postMessage stays correct.
        port.postMessage(frame);
      },
      onMessage: (cb: (frame: ArrayBuffer) => void): void => {
        messageCb = cb;
      },
      onExit: (cb: (reason: "crashed" | "background") => void): void => {
        exitCbs.add(cb);
      },
      close: (): void => {
        dispose();
        window.postMessage({ t: "qntx-wallet:kill", id }, "*");
      },
    };

    port.addEventListener("message", onMessage);
    port.addEventListener("close", onPortClose);
    window.addEventListener("message", onWindowMessage);

    const mainPort = spawnFrameHost(pipe);
    port.start();
    window.postMessage({ t: "qntx-wallet:port", id, idleMinutes: autoLock.idleMinutes }, "*", [
      channel.port2,
    ]);
    return mainPort;
  };

  let wallet: Wallet;
  try {
    wallet = await connectKernel({
      factors: "desktop",
      deviceFactorAvailable: () => deviceFactorAvailable,
      commandSignal: (method) => (confirmable.has(method) ? scope.signal : undefined),
      spawn,
      passkey: options.passkey,
      verifyEvent: options.verifyEvent,
      ceremony: undefined,
      setTimer: (delayMs, fn) => {
        const timer = globalThis.setTimeout(fn, delayMs);
        return () => {
          globalThis.clearTimeout(timer);
        };
      },
      presence: subscribePresence,
      onDestroy: () => {
        spawns.delete(wallet);
        globalThis.removeEventListener("pagehide", onPageHide);
      },
    });
  } catch (error) {
    if (refused) {
      throw new WalletError(
        "unavailable",
        "the wallet host refused this window a kernel: another window holds it, or this window's origin or frame is not allowed",
      );
    }
    throw error;
  }

  // Page lifecycle: lock on pagehide, exactly as createWebWallet.
  const onPageHide = (): void => {
    void bestEffort(async () => wallet.vault.lock());
  };
  globalThis.addEventListener("pagehide", onPageHide);

  spawns.set(wallet, {
    id: () => current,
    cancel() {
      invalidate();
      if (current !== undefined) {
        window.postMessage({ t: "qntx-wallet:cancel", id: current }, "*");
      }
    },
  });
  return wallet;
}

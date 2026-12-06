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

import { bestEffort, subscribePresence } from "../browser/presence.ts";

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

  let sequence = 0;
  let refused = false;

  const spawn = (): MainPort => {
    const id = ++sequence;
    const channel = new MessageChannel();
    const port = channel.port1;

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
        messageCb?.(event.data);
      } else {
        fire("crashed");
      }
    };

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
      factors: "software",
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

  return wallet;
}

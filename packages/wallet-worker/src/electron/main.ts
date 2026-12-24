/**
 * The Electron main-process host: `installWalletHost` brokers kernel utility processes for the one
 * window of the app's wallet origin. Security requirements are asserted at call time — the app must
 * be ready, hold the single-instance lock, and run without `--no-sandbox` — because a host that
 * cannot guarantee them must never fork a kernel. The kernel runs from the app's own asar with a
 * minimal environment: `process.env` is never passed down (no NODE_OPTIONS).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { app, ipcMain, powerMonitor, utilityProcess } from "electron";
import type { UtilityProcess, WebContents } from "electron";

import { createBroker } from "./broker.ts";
import type { Broker, KernelProcess } from "./broker.ts";

export type WalletHostOptions = {
  /** Refuse raw renderer exports and require the native, password-verified reveal flow. */
  readonly isolatedExports?: boolean;
  /** Exact origin of the one window allowed to hold a kernel (e.g. "app://wallet"). */
  readonly origin: string;
};

export type WalletHost = {
  readonly lockAll: () => void;
  readonly dispose: () => void;
};

function assertState(options: WalletHostOptions): void {
  if (options.isolatedExports !== undefined && typeof options.isolatedExports !== "boolean") {
    throw new TypeError("isolatedExports must be a boolean");
  }
  if (!app.isReady()) {
    throw new Error("installWalletHost must run after the app is ready");
  }
  if (!app.hasSingleInstanceLock()) {
    throw new Error("installWalletHost requires the single-instance lock");
  }
  if (app.commandLine.hasSwitch("no-sandbox")) {
    throw new Error("installWalletHost refuses to run with --no-sandbox");
  }
  if (
    typeof options.origin !== "string" ||
    options.origin.length === 0 ||
    options.origin === "null"
  ) {
    throw new Error('installWalletHost requires a non-empty origin other than "null"');
  }
}

function toKernelProcess(child: UtilityProcess): KernelProcess {
  return {
    postMessage: (message, transfer) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the transfer list carries exactly one MessagePortMain
      child.postMessage(message, transfer as never);
    },
    kill: () => {
      child.kill();
    },
    onExit: (cb) => {
      child.once("exit", cb);
    },
  };
}

export function installWalletHost(options: WalletHostOptions): WalletHost {
  assertState(options);
  const dir = join(app.getPath("userData"), "qntx-wallet");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The kernel file sits next to this entry in dist; it runs from inside the app's asar.
  const kernelPath = fileURLToPath(new URL("../kernel.electron.js", import.meta.url));

  const broker: Broker = createBroker({
    origin: options.origin,
    isolatedExports: options.isolatedExports === true,
    dir,
    fork: () =>
      toKernelProcess(
        utilityProcess.fork(kernelPath, [], {
          serviceName: "qntx-wallet-kernel",
          stdio: "ignore",
          // Minimal explicit environment — never process.env. Windows needs SystemRoot for
          // system DLL resolution; everything else the kernel does is self-contained.
          env:
            process.platform === "win32" && process.env["SystemRoot"] !== undefined
              ? { SystemRoot: process.env["SystemRoot"] }
              : {},
        }),
      ),
    hasSingleInstanceLock: () => app.hasSingleInstanceLock(),
    setTimer: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => {
        clearTimeout(timer);
      };
    },
  });

  // Per-contents release wiring is registered lazily on the first port request from that
  // contents: before it asks for a kernel there is nothing to release.
  const wired = new Map<number, () => void>();
  const wireContents = (contents: WebContents): void => {
    if (wired.has(contents.id)) {
      return;
    }
    const release = (): void => {
      broker.release(contents);
    };
    const onDestroyed = (): void => {
      wired.delete(contents.id);
      release();
    };
    const onGone = (): void => {
      release();
    };
    const onNavigation = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ): void => {
      if (details.isMainFrame && !details.isSameDocument) {
        release();
      }
    };
    contents.once("destroyed", onDestroyed);
    contents.on("render-process-gone", onGone);
    contents.on("did-start-navigation", onNavigation);
    wired.set(contents.id, () => {
      if (!contents.isDestroyed()) {
        contents.off("destroyed", onDestroyed);
        contents.off("render-process-gone", onGone);
        contents.off("did-start-navigation", onNavigation);
      }
    });
  };

  const onPort = (event: Electron.IpcMainEvent, message: unknown): void => {
    wireContents(event.sender);
    broker.onPort(event.sender, event.senderFrame, message, event.ports);
  };
  const onKill = (event: Electron.IpcMainEvent, message: unknown): void => {
    broker.onKill(event.sender, message);
  };
  ipcMain.on("qntx-wallet:port", onPort);
  ipcMain.on("qntx-wallet:kill", onKill);

  const lockAll = (): void => {
    broker.lockAll();
  };
  powerMonitor.on("suspend", lockAll);
  powerMonitor.on("lock-screen", lockAll);
  powerMonitor.on("shutdown", lockAll);
  const killAll = (): void => {
    broker.killAll();
  };
  app.on("before-quit", killAll);

  return {
    lockAll,
    dispose: () => {
      for (const unwire of wired.values()) {
        unwire();
      }
      wired.clear();
      ipcMain.off("qntx-wallet:port", onPort);
      ipcMain.off("qntx-wallet:kill", onKill);
      powerMonitor.off("suspend", lockAll);
      powerMonitor.off("lock-screen", lockAll);
      powerMonitor.off("shutdown", lockAll);
      app.off("before-quit", killAll);
      broker.killAll();
    },
  };
}

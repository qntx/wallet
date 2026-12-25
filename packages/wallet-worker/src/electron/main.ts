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

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  MessageChannelMain,
  powerMonitor,
  safeStorage,
  session,
  utilityProcess,
  webContents,
} from "electron";
import type { UtilityProcess, WebContents } from "electron";

import { createBroker } from "./broker.ts";
import type { Broker, KernelProcess } from "./broker.ts";
import type { CommandPolicy } from "./commands.ts";
import { createSafeStorageDevice } from "./device.ts";
import type { ExportHost } from "./reveal.ts";

export type { CommandPolicy, CommandPrompt } from "./commands.ts";

export type WalletHostOptions = {
  /** Install immutable default-deny rules for all renderer ports. */
  readonly commandPolicy?: CommandPolicy;
  /** Refuse raw renderer exports and require the native, password-verified reveal flow. */
  readonly isolatedExports?: boolean;
  /** Exact origin of the one window allowed to hold a kernel (e.g. "app://wallet"). */
  readonly origin: string;
  /** Opt in to the Electron safeStorage device factor. */
  readonly deviceFactor?: "safeStorage";
};

export type WalletHost = {
  readonly lockAll: () => void;
  readonly dispose: () => void;
};

function assertState(options: WalletHostOptions): void {
  if (options.isolatedExports !== undefined && typeof options.isolatedExports !== "boolean") {
    throw new TypeError("isolatedExports must be a boolean");
  }
  if (options.deviceFactor !== undefined && options.deviceFactor !== "safeStorage") {
    throw new TypeError('deviceFactor must be "safeStorage"');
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
    ...(options.commandPolicy === undefined
      ? {}
      : {
          commands: {
            policy: options.commandPolicy,
            locale: app.getLocale(),
          },
        }),
    ...(options.isolatedExports === true ? { exports: exportHost } : {}),
    ...(options.deviceFactor === "safeStorage"
      ? {
          device: createSafeStorageDevice(
            {
              isAsyncEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
              encryptStringAsync: (text) => safeStorage.encryptStringAsync(text),
              decryptStringAsync: (encrypted) =>
                safeStorage.decryptStringAsync(Buffer.from(encrypted)),
              ...(process.platform === "linux"
                ? { getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend() }
                : {}),
            },
            process.platform,
          ),
        }
      : {}),
    channel: () => new MessageChannelMain(),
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
  const onCancel = (event: Electron.IpcMainEvent, message: unknown): void => {
    broker.onCancel(event.sender, event.senderFrame ?? undefined, message);
  };
  const onProbe = (event: Electron.IpcMainInvokeEvent, message: unknown): Promise<boolean> =>
    broker.probeDeviceFactor(event.sender, event.senderFrame, message);
  const onExport = (event: Electron.IpcMainEvent, message: unknown): void => {
    const [reply] = event.ports;
    if (event.ports.length !== 1 || reply === undefined) {
      for (const port of event.ports) {
        port.close();
      }
      return;
    }
    broker.onExport(event.sender, event.senderFrame ?? undefined, message, {
      listen: (abort) => {
        reply.once("message", abort);
        reply.once("close", abort);
        reply.start();
      },
      postMessage: (result) => reply.postMessage(result, []),
      close: () => {
        reply.removeAllListeners();
        reply.close();
      },
    });
  };
  ipcMain.handle("qntx-wallet:device-probe", onProbe);
  ipcMain.on("qntx-wallet:cancel", onCancel);
  ipcMain.on("qntx-wallet:export", onExport);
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
      ipcMain.removeHandler("qntx-wallet:device-probe");
      ipcMain.off("qntx-wallet:cancel", onCancel);
      ipcMain.off("qntx-wallet:export", onExport);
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

const chinese = (): boolean => /^zh(?:-|$)/i.test(app.getLocale());

// Electron retains partitions for the process lifetime. Each fresh display uses the same
// private, memory-only session and reinstalls its restrictions before loading the page.
const displayPartition = globalThis.crypto.randomUUID();

const exportHost: ExportHost = {
  async confirm(ownerId, kind, label, signal) {
    const contents = webContents.fromId(ownerId);
    if (contents === undefined) {
      throw new Error("wallet owner is gone");
    }
    const parent = BrowserWindow.fromWebContents(contents);
    if (parent === null) {
      throw new Error("wallet owner is gone");
    }
    const zh = chinese();
    const phrase = zh ? "BIP-39 助记词" : "BIP-39 recovery phrase";
    const key = zh ? "Nostr 私钥 (nsec)" : "Nostr private key (nsec)";
    const { response } = await dialog.showMessageBox(parent, {
      type: "warning",
      message: kind === "key" ? key : phrase,
      detail: `${label}\n\n${
        zh ? "任何看到它的人都能控制此账户。" : "Anyone who sees it controls the account."
      }`,
      buttons: zh ? ["取消", "显示"] : ["Cancel", "Show"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    });
    return response === 1;
  },
  connect(send, target, notify) {
    const { port1: control, port2 } = new MessageChannelMain();
    let child: BrowserWindow | undefined;
    const failed = (): void => notify("unavailable");
    control.on("message", ({ data }) => notify(data));
    control.once("close", failed);
    control.start();
    try {
      send(target, [port2]);
    } catch (error) {
      control.close();
      port2.close();
      throw error;
    }
    return {
      async open(shown, dismiss) {
        const page = new URL("reveal.html", import.meta.url);
        const isolated = session.fromPartition(displayPartition, { cache: false });
        isolated.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
        isolated.setPermissionCheckHandler(() => false);
        isolated.webRequest.onBeforeRequest(({ url, resourceType }, respond) => {
          respond({ cancel: url !== page.href || resourceType !== "mainFrame" });
        });
        const win = new BrowserWindow({
          show: false,
          width: 520,
          height: 500,
          autoHideMenuBar: true,
          webPreferences: {
            session: isolated,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            devTools: false,
            spellcheck: false,
            preload: fileURLToPath(new URL("reveal.cjs", import.meta.url)),
          },
        });
        child = win;
        win.removeMenu();
        const contents = win.webContents;
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        contents.on("will-navigate", (event) => event.preventDefault());
        contents.on("will-frame-navigate", (event) => event.preventDefault());
        contents.once("render-process-gone", failed);
        contents.once("preload-error", failed);
        contents.ipc.once("qntx-wallet:shown", (event) => {
          if (event.senderFrame === contents.mainFrame) {
            shown();
          }
        });
        win.once("closed", dismiss);
        await win.loadURL(page.href);
        if (win.isDestroyed()) {
          return;
        }
        contents.once("did-start-navigation", failed);
        const { port1, port2: utility } = new MessageChannelMain();
        control.postMessage("display", [utility]);
        contents.postMessage("qntx-wallet:display", chinese(), [port1]);
        win.show();
      },
      close() {
        control.removeAllListeners();
        control.close();
        if (child !== undefined && !child.isDestroyed()) {
          child.destroy();
        }
      },
    };
  },
};

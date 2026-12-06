/**
 * The Electron preload half of the kernel channel: forwards the renderer's transferred port and
 * kill requests to the main broker and relays exit messages back. Refuses to run outside a
 * sandboxed, context-isolated preload — a window without both never gets a kernel. Sandboxed
 * preloads cannot load ESM: the app bundles this entry into its CJS preload.
 */
import { contextBridge, ipcRenderer } from "electron";

export function exposeWalletKernel(): void {
  if (!process.sandboxed || !process.contextIsolated) {
    throw new Error("exposeWalletKernel requires a sandboxed, context-isolated preload");
  }

  // The presence marker the renderer checks, so a missing or refused preload fails fast instead
  // of hanging on a port nobody brokers.
  contextBridge.exposeInMainWorld("qntxWalletKernel", true);

  globalThis.addEventListener("message", (event) => {
    // oxlint-disable-next-line unicorn/prefer-global-this -- DOM types window as the window proxy; globalThis does not overlap
    if (event.source !== window) {
      return;
    }
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return;
    }
    const message = data as {
      readonly t?: unknown;
      readonly id?: unknown;
      readonly idleMinutes?: unknown;
    };
    if (message.t === "qntx-wallet:port" && event.ports.length === 1) {
      const [port] = event.ports;
      if (port !== undefined) {
        ipcRenderer.postMessage(
          "qntx-wallet:port",
          { id: message.id, idleMinutes: message.idleMinutes },
          [port],
        );
      }
      return;
    }
    if (message.t === "qntx-wallet:kill") {
      ipcRenderer.send("qntx-wallet:kill", { id: message.id });
    }
  });

  ipcRenderer.on(
    "qntx-wallet:exit",
    (_event, message: { readonly id: unknown; readonly reason: unknown }) => {
      window.postMessage({ t: "qntx-wallet:exit", id: message.id, reason: message.reason }, "*");
    },
  );
}

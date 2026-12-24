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
      readonly target?: unknown;
    };
    if (
      (message.t === "qntx-wallet:port" || message.t === "qntx-wallet:export") &&
      event.ports.length === 1
    ) {
      const [port] = event.ports;
      if (port !== undefined) {
        const params =
          message.t === "qntx-wallet:port"
            ? { id: message.id, idleMinutes: message.idleMinutes }
            : { id: message.id, target: message.target };
        ipcRenderer.postMessage(message.t, params, [port]);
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

/** Dedicated display entry. Only the packaged child invokes this listener. */
export function installDisplay(): void {
  ipcRenderer.once("qntx-wallet:display", (event, zh: boolean) => {
    const { document } = globalThis;
    const [port] = event.ports;
    const form = document.querySelector("form");
    const password = document.querySelector("input");
    const title = document.querySelector("h2");
    const label = document.querySelector("label");
    const show = document.querySelector("button");
    const close = document.querySelector("#close");
    const secret = document.querySelector("#secret");
    const passphrase = document.querySelector("#passphrase");
    const heading = document.querySelector("strong");
    if (
      !port ||
      !form ||
      !password ||
      !title ||
      !label ||
      !show ||
      !close ||
      !secret ||
      !passphrase ||
      !heading
    ) {
      throw new Error("display unavailable");
    }

    document.documentElement.lang = zh ? "zh-Hans" : "en";
    title.textContent = zh ? "验证钱包密码" : "Verify wallet password";
    document.title = title.textContent;
    label.textContent = zh ? "密码" : "Password";
    show.textContent = zh ? "显示" : "Show";
    close.textContent = zh ? "取消" : "Cancel";
    const clear = (): void => {
      port.close();
      password.value = "";
      secret.textContent = "";
      passphrase.textContent = "";
    };
    const dismiss = (): void => {
      clear();
      globalThis.close();
    };
    globalThis.addEventListener("pagehide", clear);
    globalThis.addEventListener("keydown", (key) => {
      if (key.key === "Escape") {
        dismiss();
      }
    });
    document.addEventListener("copy", (e) => e.preventDefault());
    document.addEventListener("cut", (e) => e.preventDefault());
    close.addEventListener("click", dismiss);
    password.focus();
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (show.disabled) {
        return;
      }
      show.disabled = true;
      const bytes = new TextEncoder().encode(password.value);
      password.value = "";
      password.disabled = true;
      try {
        port.postMessage(bytes);
      } finally {
        bytes.fill(0);
      }
    });
    port.addEventListener(
      "message",
      ({ data }: MessageEvent<unknown>) => {
        const key = data instanceof Uint8Array;
        const phrase = !key && typeof data === "object" && data !== null && "mnemonic" in data;
        const bytes = key ? data : phrase ? data.mnemonic : undefined;
        const extra = phrase && "passphrase" in data ? data.passphrase : undefined;
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        try {
          if (
            !(bytes instanceof Uint8Array) ||
            (extra !== undefined && !(extra instanceof Uint8Array))
          ) {
            dismiss();
            return;
          }
          form.remove();
          title.textContent = key ? "nsec" : zh ? "BIP-39 助记词" : "BIP-39 recovery phrase";
          secret.textContent = decoder.decode(bytes);
          if (extra !== undefined) {
            heading.textContent = zh ? "BIP-39 附加密码" : "BIP-39 passphrase";
            passphrase.textContent = decoder.decode(extra);
          }
          close.textContent = zh ? "完成" : "Done";
          ipcRenderer.send("qntx-wallet:shown");
        } finally {
          if (bytes instanceof Uint8Array) {
            bytes.fill(0);
          }
          if (extra instanceof Uint8Array) {
            extra.fill(0);
          }
          port.close();
        }
      },
      { once: true },
    );
    port.start();
  });
}

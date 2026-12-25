/**
 * The Electron preload half of the kernel channel: forwards the renderer's transferred port and
 * kill requests to the main broker and relays exit messages back. Refuses to run outside a
 * sandboxed, context-isolated preload — a window without both never gets a kernel. Sandboxed
 * preloads cannot load ESM: the app bundles this entry into its CJS preload.
 */
import { contextBridge, ipcRenderer } from "electron";

import { MAX_QUIZ_ANSWER_BYTES } from "../shared.ts";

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
    if (message.t === "qntx-wallet:device-probe" && typeof message.id === "number") {
      const id = message.id;
      void ipcRenderer
        .invoke("qntx-wallet:device-probe", { id })
        .then((available: unknown) => {
          window.postMessage({ t: "qntx-wallet:device", id, available: available === true }, "*");
        })
        .catch(() => {
          window.postMessage({ t: "qntx-wallet:device", id, available: false }, "*");
        });
      return;
    }
    if (message.t === "qntx-wallet:kill" || message.t === "qntx-wallet:cancel") {
      ipcRenderer.send(message.t, { id: message.id });
    }
  });

  ipcRenderer.on(
    "qntx-wallet:exit",
    (_event, message: { readonly id: unknown; readonly reason: unknown }) => {
      window.postMessage({ t: "qntx-wallet:exit", id: message.id, reason: message.reason }, "*");
    },
  );
}

type ParsedReveal = {
  readonly key: boolean;
  readonly bytes: Uint8Array;
  readonly extra: Uint8Array | undefined;
  readonly positions: readonly [number, number, number] | undefined;
};

const parseReveal = (data: unknown): ParsedReveal | undefined => {
  if (data instanceof Uint8Array) {
    return { key: true, bytes: data, extra: undefined, positions: undefined };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return undefined;
  }
  const mnemonic = "mnemonic" in data ? data.mnemonic : undefined;
  const passphrase = "passphrase" in data ? data.passphrase : undefined;
  const rawPositions = "positions" in data ? data.positions : undefined;
  const keys = Object.keys(data).sort().join(",");
  if (
    (keys !== "mnemonic" &&
      keys !== "mnemonic,passphrase" &&
      keys !== "mnemonic,positions" &&
      keys !== "mnemonic,passphrase,positions") ||
    !(mnemonic instanceof Uint8Array) ||
    (passphrase !== undefined && !(passphrase instanceof Uint8Array))
  ) {
    return undefined;
  }
  let positions: readonly [number, number, number] | undefined;
  if (rawPositions !== undefined) {
    if (!Array.isArray(rawPositions) || rawPositions.length !== 3) {
      return undefined;
    }
    const first: unknown = rawPositions[0];
    const second: unknown = rawPositions[1];
    const third: unknown = rawPositions[2];
    if (
      typeof first !== "number" ||
      typeof second !== "number" ||
      typeof third !== "number" ||
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(second) ||
      !Number.isSafeInteger(third) ||
      first < 0 ||
      second < 0 ||
      third < 0 ||
      first > 23 ||
      second > 23 ||
      third > 23 ||
      new Set([first, second, third]).size !== 3
    ) {
      return undefined;
    }
    positions = [first, second, third];
  }
  return {
    key: false,
    bytes: mnemonic,
    extra: passphrase,
    positions,
  };
};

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
    if (
      !(form instanceof HTMLFormElement) ||
      !(password instanceof HTMLInputElement) ||
      !(show instanceof HTMLButtonElement) ||
      !(close instanceof HTMLButtonElement)
    ) {
      throw new TypeError("display unavailable");
    }

    document.documentElement.lang = zh ? "zh-Hans" : "en";
    title.textContent = zh ? "验证钱包密码" : "Verify wallet password";
    document.title = title.textContent;
    label.textContent = zh ? "密码" : "Password";
    show.textContent = zh ? "显示" : "Show";
    close.textContent = zh ? "取消" : "Cancel";

    let revealQuiz: (() => void) | undefined;
    let closeAction: "dismiss" | "quiz" = "dismiss";
    const clear = (): void => {
      port.close();
      password.value = "";
      secret.textContent = "";
      passphrase.textContent = "";
      for (const input of document.querySelectorAll("[data-quiz-answer]")) {
        if (input instanceof HTMLInputElement) {
          input.value = "";
        }
      }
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
    close.addEventListener("click", () => {
      if (closeAction === "quiz") {
        revealQuiz?.();
      } else {
        dismiss();
      }
    });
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

    const renderQuiz = (positions: readonly [number, number, number]): void => {
      secret.textContent = "";
      passphrase.textContent = "";
      secret.remove();
      passphrase.remove();
      heading.remove();
      closeAction = "dismiss";
      close.textContent = zh ? "取消" : "Cancel";
      title.textContent = zh ? "确认助记词" : "Confirm your phrase";
      document.title = title.textContent;

      const instruction = document.createElement("p");
      instruction.textContent = zh ? "输入这些位置的单词。" : "Enter the words at these positions.";
      const quizForm = document.createElement("form");
      quizForm.autocomplete = "off";
      const inputs: HTMLInputElement[] = [];
      for (const [index, position] of positions.entries()) {
        const inputLabel = document.createElement("label");
        inputLabel.textContent = zh ? `第 ${position + 1} 个词` : `Word #${position + 1}`;
        inputLabel.htmlFor = `quiz-answer-${index}`;
        const input = document.createElement("input");
        input.id = `quiz-answer-${index}`;
        input.type = "password";
        input.required = true;
        input.autocomplete = "off";
        input.autocapitalize = "off";
        input.spellcheck = false;
        input.maxLength = MAX_QUIZ_ANSWER_BYTES;
        input.dataset["quizAnswer"] = "true";
        inputs.push(input);
        quizForm.append(inputLabel, input);
      }
      const check = document.createElement("button");
      check.type = "submit";
      check.textContent = zh ? "检查" : "Check";
      check.disabled = true;
      const error = document.createElement("p");
      error.id = "quiz-error";
      error.setAttribute("role", "alert");
      quizForm.append(check, error);
      document.body.insertBefore(instruction, close);
      document.body.insertBefore(quizForm, close);

      let waiting = false;
      const refresh = (): void => {
        check.disabled = waiting || inputs.some((input) => input.value.trim() === "");
      };
      for (const input of inputs) {
        input.addEventListener("input", () => {
          error.textContent = "";
          refresh();
        });
      }
      const [first] = inputs;
      first?.focus();
      const showRetry = (): void => {
        waiting = false;
        error.textContent = zh ? "检查这些词，然后重试。" : "Check the words and try again";
        for (const input of inputs) {
          input.value = "";
          input.disabled = false;
        }
        refresh();
        first?.focus();
      };

      quizForm.addEventListener("submit", (submitEvent) => {
        submitEvent.preventDefault();
        refresh();
        if (check.disabled) {
          return;
        }
        waiting = true;
        refresh();
        for (const input of inputs) {
          input.disabled = true;
        }
        const encoder = new TextEncoder();
        const answers = inputs.map((input) => encoder.encode(input.value));
        for (const input of inputs) {
          input.value = "";
        }
        const oversized = answers.some((answer) => answer.length > MAX_QUIZ_ANSWER_BYTES);
        try {
          if (oversized) {
            showRetry();
            return;
          }
          port.postMessage(answers);
        } finally {
          for (const answer of answers) {
            answer.fill(0);
          }
        }
      });
      port.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
        if (data !== "retry") {
          dismiss();
          return;
        }
        showRetry();
      });
    };

    let quizStarted = false;
    port.addEventListener(
      "message",
      ({ data }: MessageEvent<unknown>) => {
        const parsed = parseReveal(data);
        if (parsed === undefined) {
          dismiss();
          return;
        }
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        try {
          const text = decoder.decode(parsed.bytes);
          const extraText = parsed.extra === undefined ? undefined : decoder.decode(parsed.extra);
          const words = parsed.key ? [] : text.trim().split(/\s+/);
          if (
            parsed.positions !== undefined &&
            parsed.positions.some((position) => position >= words.length)
          ) {
            dismiss();
            return;
          }
          form.remove();
          title.textContent = parsed.key ? "nsec" : zh ? "BIP-39 助记词" : "BIP-39 recovery phrase";
          document.title = title.textContent;
          secret.textContent = text;
          if (extraText !== undefined) {
            heading.textContent = zh ? "BIP-39 附加密码" : "BIP-39 passphrase";
            passphrase.textContent = extraText;
          }
          if (parsed.positions === undefined) {
            close.textContent = zh ? "完成" : "Done";
            port.close();
          } else {
            close.textContent = zh ? "核对单词" : "Check words";
            closeAction = "quiz";
            const { positions } = parsed;
            revealQuiz = () => {
              if (quizStarted) {
                return;
              }
              quizStarted = true;
              renderQuiz(positions);
            };
          }
          ipcRenderer.send("qntx-wallet:shown");
        } catch {
          dismiss();
        } finally {
          parsed.bytes.fill(0);
          parsed.extra?.fill(0);
          if (parsed.positions === undefined) {
            port.close();
          }
        }
      },
      { once: true },
    );
    port.start();
  });
}

/**
 * The Electron harness main process: serves the harness over a privileged standard app:// scheme,
 * installs the production wallet host (dist/electron/main.mjs) against a fresh userData dir, and
 * drives the windows in a fixed order — the wrong-origin and no-sandbox refusals first (no owner
 * yet, so each exercises the refusal it names), then the main window's case sequence, then the
 * second-window refusal while the main window still owns the kernel. Every renderer report and main
 * observation is one JSON line on stdout; exit code 0 only when every case passed.
 */
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { app, BrowserWindow, dialog, ipcMain, protocol } from "electron";

import { installWalletHost } from "@qntx/wallet-worker/electron/main";

import nip06 from "../../../../vectors/nip06.json" with { type: "json" };

type ReportPayload = {
  readonly type?: string;
  readonly data?: {
    readonly name?: string;
    readonly pass?: boolean;
    readonly detail?: unknown;
    readonly role?: string;
  };
};

const { dirname } = import.meta;
const out = (type: string, value: Record<string, unknown> = {}): void => {
  console.log(JSON.stringify({ type, ...value }));
};

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const userData = mkdtempSync(path.join(tmpdir(), "qntx-electron-harness-"));
app.setPath("userData", userData);
let host: ReturnType<typeof installWalletHost> | undefined;
if (!app.requestSingleInstanceLock()) {
  out("fatal", { error: "single-instance lock not acquired" });
  app.exit(2);
}

const EXPECTED = [
  "vectors",
  "isolated-export",
  "isolated-receive-quiz",
  "device-factor",
  "command-policy",
  "lifecycle",
  "crash-respawn",
  "lock-all",
  "kill-during-commit",
  "transport-violation",
  "wrong-origin",
  "no-sandbox",
  "second-window",
  "vault-files",
];
const results = new Map<string, boolean>();
const hardTimeout = setTimeout(() => {
  out("hard-timeout", { missing: EXPECTED.filter((name) => !results.has(name)) });
  app.exit(2);
}, 300_000);

let prompts = 0;
const displaySessions = new Set<Electron.Session>();
let displays = 0;
let matches = 0;
let aborted = false;
function isolatedExport(owner: BrowserWindow): void {
  const [keyVector, phraseVector] = nip06.vectors;
  if (keyVector === undefined || phraseVector === undefined) {
    throw new Error("missing NIP-06 vectors");
  }
  dialog.showMessageBox = async (
    parent: Electron.BaseWindow | Electron.MessageBoxOptions,
    options?: Electron.MessageBoxOptions,
  ) => {
    await Promise.resolve();
    if (
      parent !== owner ||
      options?.defaultId !== 0 ||
      options.cancelId !== 0 ||
      options.detail?.includes(
        app.getLocale().startsWith("zh")
          ? "任何看到它的人都能控制此账户。"
          : "Anyone who sees it controls the account.",
      ) !== true
    ) {
      throw new Error("unsafe confirmation");
    }
    prompts++;
    if (prompts === 1) {
      return { response: 0, checkboxChecked: false };
    }
    if (prompts === 5) {
      const { signal } = options;
      if (signal === undefined) {
        throw new Error("confirmation cannot be cancelled");
      }
      const cancelled = new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        );
      });
      owner.webContents.send("harness-command", { t: "abort-export" });
      await cancelled;
      owner.webContents.send("harness-command", { t: "export-aborted" });
      return { response: 1, checkboxChecked: false };
    }
    if (prompts === 3 && !options.detail.includes(keyVector.publicKey)) {
      throw new Error("wrong key");
    }
    app.once("browser-window-created", (_event, win) => {
      displays++;
      displaySessions.add(win.webContents.session);
      const contents = win.webContents;
      const drive = async (): Promise<void> => {
        const expected = prompts === 3 ? keyVector.nsec : phraseVector.mnemonic;
        const extra = prompts === 3 ? "" : "  two  words  ";
        const password = prompts === 4 ? "incorrect password" : "correct horse battery staple";
        try {
          const ok: unknown = await contents.executeJavaScript(`
          new Promise((resolve) => {
            const secret = document.querySelector("#secret");
            const input = document.querySelector("input");
            const isolated = !window.opener && !window.require && !window.harness && !window.qntxWalletKernel &&
              !secret.textContent && getComputedStyle(secret).userSelect === "none";
            const observer = new MutationObserver(() => {
              if (!input.disabled && document.querySelector("label").textContent) {
                input.value = ${JSON.stringify(password)};
                document.querySelector("form").requestSubmit();
              }
              if (secret.textContent) {
                observer.disconnect();
                resolve(isolated && secret.textContent === ${JSON.stringify(expected)} &&
                  document.querySelector("#passphrase").textContent === ${JSON.stringify(extra)});
              }
            });
            observer.observe(document.body, {childList:true, subtree:true});
            if (document.querySelector("label").textContent) {
              input.value = ${JSON.stringify(password)};
              document.querySelector("form").requestSubmit();
            }
          })
        `);
          if (ok === true && !contents.session.isPersistent() && !contents.isDevToolsOpened()) {
            matches++;
          }
          if (!win.isDestroyed()) {
            win.close();
          }
        } catch {
          if (!win.isDestroyed()) {
            win.destroy();
          }
        }
      };
      contents.once("did-finish-load", () => {
        void drive();
      });
    });
    return { response: 1, checkboxChecked: false };
  };
}

let quizPrompts = 0;
let quizDisplays = 0;
let quizMatches = 0;
let quizClosed = 0;
function isolatedReceiveQuiz(owner: BrowserWindow): void {
  const [, phraseVector] = nip06.vectors;
  if (phraseVector === undefined) {
    throw new Error("missing NIP-06 vector");
  }
  dialog.showMessageBox = async (
    parent: Electron.BaseWindow | Electron.MessageBoxOptions,
    options?: Electron.MessageBoxOptions,
  ) => {
    await Promise.resolve();
    if (
      parent !== owner ||
      options?.defaultId !== 0 ||
      options.cancelId !== 0 ||
      options.detail?.includes(
        app.getLocale().startsWith("zh")
          ? "任何看到它的人都能控制此账户。"
          : "Anyone who sees it controls the account.",
      ) !== true ||
      !/^[0-9a-f]{16}$/.test(options.detail?.split("\n", 1)[0] ?? "")
    ) {
      throw new Error("unsafe confirmation");
    }
    quizPrompts++;
    if (quizPrompts === 1) {
      return { response: 0, checkboxChecked: false };
    }
    app.once("browser-window-created", (_event, win) => {
      quizDisplays++;
      displaySessions.add(win.webContents.session);
      win.once("closed", () => {
        quizClosed++;
      });
      const contents = win.webContents;
      const closeBeforeQuiz = quizPrompts === 2;
      const abortAtQuiz = quizPrompts === 3;
      const drive = async (): Promise<void> => {
        try {
          const ok: unknown = await contents.executeJavaScript(`
          new Promise((resolve) => {
            const expected = ${JSON.stringify(phraseVector.mnemonic)};
            const extra = ${JSON.stringify("  two  words  ")};
            const words = expected.trim().split(/\\s+/);
            const closeBeforeQuiz = ${JSON.stringify(closeBeforeQuiz)};
            const abortAtQuiz = ${JSON.stringify(abortAtQuiz)};
            const zh = document.documentElement.lang === "zh-Hans";
            const wordAt = (position) => zh ? "第 " + (position + 1) + " 个词" : "Word #" + (position + 1);
            const inputs = () => [...document.querySelectorAll("input[data-quiz-answer]")];
            const fill = (input, value) => {
              input.value = value;
              input.dispatchEvent(new Event("input", { bubbles: true }));
            };
            let stage = "password";
            let positions;
            let wrongRound = 0;
            const finish = (ok) => {
              observer.disconnect();
              resolve(ok);
            };
            const positionsOf = () => {
              const out = [];
              for (const input of inputs()) {
                const label = document.querySelector('label[for="' + input.id + '"]');
                const text = label ? label.textContent : "";
                const match = zh ? /^第 (\\d+) 个词$/.exec(text) : /^Word #(\\d+)$/.exec(text);
                if (!match) {
                  return undefined;
                }
                out.push(Number(match[1]) - 1);
              }
              return out;
            };
            const submitWrong = () => {
              const list = inputs();
              const check = document.querySelector("form button");
              const correct = (slot) => words[positions[slot]];
              if (wrongRound < 3) {
                for (let slot = 0; slot < 3; slot++) {
                  fill(list[slot], slot === wrongRound ? "notaword" : correct(slot));
                }
              } else if (wrongRound === 3) {
                fill(list[0], correct(1));
                fill(list[1], correct(0));
                fill(list[2], correct(2));
              } else {
                fill(list[0], "ａ".repeat(22));
                fill(list[1], correct(1));
                fill(list[2], correct(2));
              }
              if (!check || check.disabled) {
                finish(false);
                return;
              }
              document.querySelector("form").requestSubmit();
              stage = "wrong-submitted";
            };
            const tick = () => {
              const password = document.querySelector("#password");
              const secret = document.querySelector("#secret");
              if (stage === "password" && password && !password.disabled && document.querySelector("label").textContent) {
                password.value = "correct horse battery staple";
                document.querySelector("form").requestSubmit();
                stage = "verifying";
                return;
              }
              if ((stage === "password" || stage === "verifying") && secret && secret.textContent) {
                const isolated = !window.opener && !window.require && !window.harness && !window.qntxWalletKernel &&
                  getComputedStyle(secret).userSelect === "none";
                if (!isolated || secret.textContent !== expected ||
                    document.querySelector("#passphrase").textContent !== extra || inputs().length !== 0 ||
                    document.querySelector("#close").textContent !== (zh ? "核对单词" : "Check words")) {
                  finish(false);
                  return;
                }
                if (closeBeforeQuiz) {
                  finish(true);
                  return;
                }
                document.querySelector("#close").click();
                stage = "positions";
                return;
              }
              if (stage === "positions") {
                const list = inputs();
                if (list.length !== 3) {
                  return;
                }
                positions = positionsOf();
                const instruction = [...document.querySelectorAll("p")].find((node) => node.id !== "quiz-error");
                const check = document.querySelector("form button");
                if (
                  document.querySelector("#secret") !== null || document.querySelector("#passphrase") !== null ||
                  !instruction || instruction.textContent !== (zh ? "输入这些位置的单词。" : "Enter the words at these positions.") ||
                  positions === undefined || positions.length !== 3 || new Set(positions).size !== 3 ||
                  positions.some((position) => position < 0 || position >= words.length) ||
                  !check || check.disabled !== true ||
                  list.some((input) => input.value !== "" || input.maxLength !== 64) ||
                  positions.some((position, index) => {
                    const label = document.querySelector('label[for="quiz-answer-' + index + '"]');
                    return !label || label.textContent !== wordAt(position);
                  })
                ) {
                  finish(false);
                  return;
                }
                if (abortAtQuiz) {
                  finish(true);
                  return;
                }
                submitWrong();
                return;
              }
              if (stage === "wrong-submitted") {
                const error = document.querySelector("#quiz-error");
                if (!error || !error.textContent) {
                  return;
                }
                const list = inputs();
                const check = document.querySelector("form button");
                const again = positionsOf();
                if (error.textContent !== (zh ? "检查这些词，然后重试。" : "Check the words and try again") ||
                    !check || !check.disabled || list.length !== 3 ||
                    list.some((input) => input.value !== "" || input.disabled) ||
                    again === undefined || again.join(",") !== positions.join(",")) {
                  finish(false);
                  return;
                }
                if (wrongRound < 4) {
                  wrongRound++;
                  submitWrong();
                  return;
                }
                fill(list[0], "  " + words[positions[0]].toUpperCase() + "  ");
                fill(list[1], " " + words[positions[1]] + " ");
                fill(list[2], words[positions[2]].toUpperCase());
                if (check.disabled) {
                  finish(false);
                  return;
                }
                finish(true);
              }
            };
            const observer = new MutationObserver(tick);
            observer.observe(document.body, { attributes: true, childList: true, subtree: true, characterData: true });
            tick();
          })
        `);
          if (ok === true && !contents.session.isPersistent() && !contents.isDevToolsOpened()) {
            quizMatches++;
          }
          if (abortAtQuiz) {
            owner.webContents.send("harness-command", { t: "abort-quiz" });
          } else if (closeBeforeQuiz) {
            if (!win.isDestroyed()) {
              win.close();
            }
          } else if (!win.isDestroyed()) {
            await contents
              .executeJavaScript('document.querySelector("form")?.requestSubmit(); true')
              .catch(() => undefined);
          }
        } catch {
          if (!win.isDestroyed()) {
            win.destroy();
          }
        }
      };
      contents.once("did-finish-load", () => {
        void drive();
      });
    });
    return { response: 1, checkboxChecked: false };
  };
}

function maybeFinish(): void {
  if (!EXPECTED.every((name) => results.has(name))) {
    return;
  }
  const failed = [...results.entries()].filter(([, pass]) => !pass).map(([name]) => name);
  out("harness-complete", { failed, cases: Object.fromEntries(results) });
  clearTimeout(hardTimeout);
  setTimeout(() => app.exit(failed.length === 0 ? 0 : 1), 300);
}

function recordCase(name: string, pass: boolean, detail: unknown): void {
  if (results.has(name)) {
    return;
  }
  results.set(name, pass);
  out("case-result", { name, pass, detail });
  maybeFinish();
}

function utilityKill(): boolean {
  const utility = app
    .getAppMetrics()
    .find(
      (metric) =>
        metric.type === "Utility" &&
        (metric.serviceName === "qntx-wallet-kernel" || metric.name === "qntx-wallet-kernel"),
    );
  if (utility === undefined) {
    out("utility-kill-miss", {
      metrics: app
        .getAppMetrics()
        .map((m) => ({ type: m.type, name: m.name, serviceName: m.serviceName })),
    });
    return false;
  }
  out("utility-kill", { pid: utility.pid });
  process.kill(utility.pid);
  return true;
}

let commitKillTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleCommitKill(sender: Electron.WebContents): void {
  clearTimeout(commitKillTimer);
  commitKillTimer = setTimeout(
    () => {
      const killed = utilityKill();
      if (!sender.isDestroyed()) {
        sender.send("harness-command", { t: killed ? "utility-killed" : "utility-kill-missed" });
      }
    },
    Math.floor(Math.random() * 50),
  );
}

function openWindow(
  role: string,
  { host: hostName = "harness", sandbox = true } = {},
): BrowserWindow {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(dirname, "preload.cjs"),
    },
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    out("renderer-gone", { role, reason: details.reason });
  });
  win.webContents.on("console-message", (event) => {
    out("renderer-console", { role, message: event.message.slice(0, 300) });
  });
  void win.loadURL(`app://${hostName}/index.html?role=${role}`);
  return win;
}

function commandPolicy(): void {
  host?.dispose();
  let resets = 0;
  let approvals = 0;
  let signatures = 0;
  const owner = openWindow("command-policy");
  host = installWalletHost({
    origin: "app://harness",
    isolatedExports: true,
    commandPolicy: {
      methods: {
        status: "allow",
        "session.touch": "allow",
        "vault.unlock": "allow",
        "wallet.createMnemonic": "allow",
        "wallet.confirmMnemonic": "allow",
        "wallet.accounts": "allow",
        "dataKeys.get": "allow",
        "nostr.deriveKey": "allow",
        "nostr.signEvent": "allow",
        "spark.signKeySpend": "allow",
        "vault.reset": "confirm",
        "vault.setBlindSigning": "confirm",
        "vault.setAppLock": "confirm",
        "wallet.delete": "confirm",
        "chain.sign": "confirm",
        "spark.approve": "confirm",
      },
      allowDataKey: (purpose) => purpose === "allowed",
      async confirm(prompt, signal): Promise<boolean> {
        if (prompt.ownerId !== owner.webContents.id || !prompt.title || !prompt.detail) {
          throw new Error("missing owner or command text");
        }
        if (prompt.method === "vault.reset") {
          if (++resets > 2) {
            throw new Error("unexpected reset after account change");
          }
          return resets === 1;
        }
        if (prompt.method === "wallet.delete") {
          return false;
        }
        if ("enabled" in prompt) {
          return !prompt.enabled;
        }
        if (prompt.method === "chain.sign") {
          signatures++;
          if (
            prompt.network !== "eip155:1" ||
            prompt.walletId === undefined ||
            !prompt.detail.includes("0x1111111111111111111111111111111111111111") ||
            !prompt.detail.includes(signatures === 1 ? "1 ETH" : "2 ETH")
          ) {
            throw new Error("wrong payment details");
          }
          if (signatures === 1) {
            owner.webContents.send("harness-command", { t: "switch" });
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          return true;
        }
        if (
          prompt.network !== "regtest" ||
          !prompt.detail.includes(
            "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz",
          ) ||
          !prompt.detail.includes("900") ||
          !prompt.detail.includes("200")
        ) {
          throw new Error("wrong Spark details");
        }
        return ++approvals === 2;
      },
    },
  });
}

function checkVaultFiles(): void {
  try {
    const dir = path.join(userData, "qntx-wallet");
    statSync(path.join(dir, "vault.cbor"));
    statSync(path.join(dir, "anchor.bin"));
    // oxlint-disable-next-line eslint/no-bitwise -- the permission bits are a bitmask by definition
    const mode = statSync(dir).mode & 0o777;
    recordCase("vault-files", process.platform === "win32" || mode === 0o700, {
      mode: mode.toString(8),
    });
  } catch (error) {
    recordCase("vault-files", false, String(error));
  }
}

// The fixed window sequence; each step is advanced by the previous window's report.
function advance(phase: string): void {
  out("phase", { phase });
  if (phase === "wrong-origin") {
    openWindow("wrong-origin", { host: "other" });
  } else if (phase === "no-sandbox") {
    openWindow("no-sandbox", { sandbox: false });
  } else if (phase === "main") {
    openWindow("main");
  } else if (phase === "second-window") {
    openWindow("second-window");
  }
}

ipcMain.on("harness-report", (event, payload: ReportPayload) => {
  const { type, data } = payload;
  out(type ?? "unknown", data ?? {});
  if (type === "please-kill-utility") {
    utilityKill();
    return;
  }
  if (type === "please-lock-all") {
    host?.lockAll();
    return;
  }
  if (type === "commit-round") {
    scheduleCommitKill(event.sender);
    return;
  }
  if (type === "case" && data?.name !== undefined && data.pass !== undefined) {
    if (data.name === "isolated-export") {
      recordCase(
        data.name,
        data.pass &&
          prompts === 5 &&
          displays === 3 &&
          matches === 2 &&
          aborted &&
          displaySessions.size === 1 &&
          !displaySessions.has(event.sender.session),
        {
          prompts,
          displays,
          sessions: displaySessions.size,
          matches,
          detail: data.detail,
        },
      );
      const previous = BrowserWindow.fromWebContents(event.sender);
      if (previous === null || previous.isDestroyed()) {
        isolatedReceiveQuiz(openWindow("isolated-receive-quiz"));
      } else {
        previous.once("closed", () => {
          isolatedReceiveQuiz(openWindow("isolated-receive-quiz"));
        });
        previous.close();
      }
    } else if (data.name === "isolated-receive-quiz") {
      recordCase(
        data.name,
        data.pass &&
          quizPrompts === 4 &&
          quizDisplays === 3 &&
          quizMatches === 3 &&
          quizClosed === 3 &&
          displaySessions.size === 1 &&
          !displaySessions.has(event.sender.session),
        {
          prompts: quizPrompts,
          displays: quizDisplays,
          sessions: displaySessions.size,
          matches: quizMatches,
          closed: quizClosed,
          detail: data.detail,
        },
      );
      BrowserWindow.fromWebContents(event.sender)?.close();
      host?.dispose();
      host = installWalletHost({
        origin: "app://harness",
        deviceFactor: "safeStorage",
      });
      openWindow("device-factor");
    } else if (data.name === "device-factor") {
      // Every CI platform provisions a real OS store: the enrollment, respawn and removal
      // branches must run everywhere, with only the unit fixtures covering refusal.
      const { detail } = data;
      const platformOk =
        typeof detail === "object" &&
        detail !== null &&
        "available" in detail &&
        detail.available === true;
      recordCase(data.name, data.pass && platformOk, data.detail);
      BrowserWindow.fromWebContents(event.sender)?.close();
      commandPolicy();
    } else {
      recordCase(data.name, data.pass, data.detail);
    }
    return;
  }
  if (type === "aux-done") {
    BrowserWindow.fromWebContents(event.sender)?.close();
    if (data?.role === "wrong-origin") {
      advance("no-sandbox");
    } else if (data?.role === "no-sandbox") {
      advance("main");
    } else if (data?.role === "second-window") {
      host?.dispose();
      host = installWalletHost({ origin: "app://harness", isolatedExports: true });
      isolatedExport(openWindow("isolated-export"));
    }
    return;
  }
  if (type === "main-done") {
    checkVaultFiles();
    advance("second-window");
  }
});

app.once("ready", () => {
  protocol.handle("app", (request) => {
    const url = new URL(request.url);
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const body = readFileSync(path.join(dirname, file));
    const type = file.endsWith(".js") ? "text/javascript" : "text/html";
    return new Response(body, { headers: { "content-type": type } });
  });

  host = installWalletHost({ origin: "app://harness" });
  out("host-installed", { userData });
  advance("wrong-origin");
});

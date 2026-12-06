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

import { app, BrowserWindow, ipcMain, protocol } from "electron";

import { installWalletHost } from "@qntx/wallet-worker/electron/main";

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
    recordCase(data.name, data.pass, data.detail);
    return;
  }
  if (type === "aux-done") {
    BrowserWindow.fromWebContents(event.sender)?.close();
    if (data?.role === "wrong-origin") {
      advance("no-sandbox");
    } else if (data?.role === "no-sandbox") {
      advance("main");
    } else if (data?.role === "second-window") {
      maybeFinish();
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

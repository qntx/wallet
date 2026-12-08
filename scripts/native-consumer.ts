/// <reference types="node" />
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Out-of-repo consumer acceptance for `@qntx/wallet-native`: pack the unpublished workspace
 * packages into tarballs, scaffold a plain Expo app in a temp dir (no `patchedDependencies` — the
 * Nitro patch must not be needed), verify the scaffold's pins and the built app's dynamic linkage,
 * prebuild + build iOS/Android Release, run the smoke on a booted iOS simulator and — with
 * `--android-device emulator-<serial>` — on an Android emulator, and verify the vault's
 * backup-exclusion xattr and the APK's native libs. Runs weekly in native-consumer.yml; locally
 * from the repo root: `bun run native:consumer`.
 */

// The repo does not depend on @types/bun; declare the used surface.
declare const Bun: {
  semver: { satisfies: (version: string, range: string) => boolean };
};

const ROOT = process.cwd();
const BUNDLE_ID = "org.qntx.wallet.consumer";
const CONSUMER = join(ROOT, "packages/wallet-native/tests/consumer");
const TARBALL_PACKAGES = ["wallet-chains", "wallet", "wallet-native"] as const;
const POLL_LIMIT_MS = 300_000;
const ANDROID_PIN = "1357";

type Run = {
  cmd: string[];
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
};

const log = (line: string): void => console.log(`native-consumer: ${line}`);

const started = Date.now();
const mark = (since: number): string => `${Math.round((Date.now() - since) / 1000)}s`;

function splitCmd(cmd: string[]): { bin: string; args: string[] } {
  const [bin, ...args] = cmd;
  if (bin === undefined) {
    throw new Error("empty command");
  }
  return { bin, args };
}

function runSync({ cmd, cwd, env }: Run): string {
  const { bin, args } = splitCmd(cmd);
  const result = spawnSync(bin, args, {
    cwd: cwd ?? ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(
      `${cmd.join(" ")} failed (${result.status ?? "signal"})\n${result.stdout.slice(-4000)}\n${result.stderr.slice(-4000)}`,
    );
  }
  return result.stdout;
}

/** Streams output live (long builds) and returns the exit code. */
async function runStreamed({ cmd, cwd, env }: Run): Promise<number> {
  const { bin, args } = splitCmd(cmd);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: cwd ?? ROOT,
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function must({ cmd, cwd, env }: Run): Promise<void> {
  const code = await runStreamed({ cmd, cwd, env });
  if (code !== 0) {
    throw new Error(`${cmd.join(" ")} exited ${code}`);
  }
}

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readJson = (path: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error(`${path} is not a JSON object`);
  }
  return parsed;
};

/** The string-valued entries of a JSON object's own string-keyed properties. */
const stringMap = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!isRecord(value)) {
    return out;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      out[key] = entry;
    }
  }
  return out;
};

type SimDevice = { udid: string; name: string; isAvailable: boolean; state: string };

function isSimDevice(value: unknown): value is SimDevice {
  return (
    typeof value === "object" &&
    value !== null &&
    "udid" in value &&
    typeof value.udid === "string" &&
    "name" in value &&
    typeof value.name === "string" &&
    "isAvailable" in value &&
    typeof value.isAvailable === "boolean" &&
    "state" in value &&
    typeof value.state === "string"
  );
}

/** `--simulator <udid>`, else the first booted iPhone, else boot the first available one. */
function simulatorUdid(): string {
  const simArg = process.argv.indexOf("--simulator");
  const pinned = simArg === -1 ? undefined : process.argv[simArg + 1];
  if (pinned !== undefined) {
    return pinned;
  }
  const parsed: unknown = JSON.parse(
    runSync({ cmd: ["xcrun", "simctl", "list", "devices", "available", "-j"] }),
  );
  if (typeof parsed !== "object" || parsed === null || !("devices" in parsed)) {
    throw new Error("simctl list returned unexpected JSON");
  }
  const { devices } = parsed;
  if (typeof devices !== "object" || devices === null) {
    throw new Error("simctl list returned unexpected JSON");
  }
  let shutdown: SimDevice | undefined;
  for (const group of Object.values(devices)) {
    if (!Array.isArray(group)) {
      continue;
    }
    for (const device of group) {
      if (!isSimDevice(device) || !device.isAvailable || !device.name.includes("iPhone")) {
        continue;
      }
      if (device.state === "Booted") {
        return device.udid;
      }
      shutdown ??= device;
    }
  }
  if (shutdown === undefined) {
    throw new Error("no iOS simulator device found");
  }
  runSync({ cmd: ["xcrun", "simctl", "boot", shutdown.udid] });
  return shutdown.udid;
}

const enrollBiometrics = (udid: string): void => {
  spawnSync(
    "xcrun",
    ["devicectl", "device", "settings", "biometrics", "--device", udid, "--enable"],
    { stdio: "inherit" },
  );
};

const matchBiometrics = (udid: string): void => {
  spawnSync(
    "xcrun",
    ["devicectl", "device", "simulate", "biometrics", "--device", udid, "--success"],
    { stdio: "ignore" },
  );
};

type SmokeResult = {
  ok: boolean;
  steps: Array<{ name: string; ok: boolean; detail: string }>;
};

function isSmokeStep(value: unknown): value is { name: string; ok: boolean; detail: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    "ok" in value &&
    typeof value.ok === "boolean" &&
    "detail" in value &&
    typeof value.detail === "string"
  );
}

function parseSmokeResult(text: string): SmokeResult {
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("ok" in parsed) ||
    typeof parsed.ok !== "boolean" ||
    !("steps" in parsed) ||
    !Array.isArray(parsed.steps)
  ) {
    throw new Error("consumer-result.json has unexpected shape");
  }
  const steps = parsed.steps.map((step: unknown) => {
    if (!isSmokeStep(step)) {
      throw new Error("consumer-result.json has unexpected shape");
    }
    return step;
  });
  return { ok: parsed.ok, steps };
}

/**
 * Drift guard between the scaffold's pins and what bun actually installed — the v0.16.0 acceptance
 * wired `@qntx/wallet` to the wallet-chains tarball and only failed in Metro, and the 0.17.0
 * acceptance let expo-modules-core drift ahead of react-native and only failed in dyld. Every fact
 * comes from the installed packages; there is no hand-kept version table. Peer ranges declared by
 * every direct scaffold dependency are checked against the installed peer; an optional peer counts
 * only when the app itself installs it directly, because a hoisted transitive copy is not provided
 * by the app, so a package cannot install at a floor its native code does not support.
 */
function verifyScaffold(app: string): void {
  const manifest = readJson(join(app, "package.json"));
  const deps = {
    ...stringMap(manifest["dependencies"]),
    ...stringMap(manifest["devDependencies"]),
  };
  const installedPackages = new Map<
    string,
    { version: string; manifest: Record<string, unknown> }
  >();
  for (const [name, pin] of Object.entries(deps)) {
    const pkgPath = join(app, "node_modules", name, "package.json");
    if (!existsSync(pkgPath)) {
      throw new Error(`scaffold dependency ${name} is not installed (no node_modules/${name})`);
    }
    const installed = readJson(pkgPath);
    const repoPkg = join(ROOT, "packages", name.replace(/^@qntx\//, ""), "package.json");
    const expected =
      name.startsWith("@qntx/") && existsSync(repoPkg) ? String(readJson(repoPkg)["version"]) : pin;
    if (installed["name"] !== name || installed["version"] !== expected) {
      throw new Error(
        `${name} resolved to ${String(installed["name"])}@${String(installed["version"])}, expected ${name}@${expected}`,
      );
    }
    installedPackages.set(name, { version: expected, manifest: installed });
  }

  let peerRangesChecked = 0;
  for (const [name, { version, manifest: installedPkg }] of installedPackages) {
    const peers = stringMap(installedPkg["peerDependencies"]);
    const peerMeta = isRecord(installedPkg["peerDependenciesMeta"])
      ? installedPkg["peerDependenciesMeta"]
      : {};
    for (const [peer, range] of Object.entries(peers)) {
      const meta = isRecord(peerMeta[peer]) ? peerMeta[peer] : {};
      const optional = meta["optional"] === true;
      if (optional && deps[peer] === undefined) {
        continue;
      }
      peerRangesChecked += 1;
      const peerPkgPath = join(app, "node_modules", peer, "package.json");
      if (existsSync(peerPkgPath)) {
        const installed = String(readJson(peerPkgPath)["version"]);
        if (!Bun.semver.satisfies(installed, range)) {
          throw new Error(
            `${name}@${version} declares peer ${peer} ${range} but the scaffold installs ${peer} ${installed}`,
          );
        }
        continue;
      }
      if (!optional) {
        throw new Error(`${name}@${version} requires peer ${peer} ${range}, not installed`);
      }
    }
  }

  const expoVersion = installedPackages.get("expo")?.version ?? "unknown";
  const bundled = stringMap(
    JSON.parse(
      readFileSync(join(app, "node_modules", "expo", "bundledNativeModules.json"), "utf8"),
    ),
  );
  let bundledChecked = 0;
  for (const [name, range] of Object.entries(bundled)) {
    const pkgPath = join(app, "node_modules", name, "package.json");
    if (!existsSync(pkgPath)) {
      continue;
    }
    const version = String(readJson(pkgPath)["version"]);
    bundledChecked += 1;
    if (!Bun.semver.satisfies(version, range)) {
      throw new Error(
        `expo ${expoVersion} declares ${name} ${range} (bundledNativeModules.json) but the scaffold installs ${version}`,
      );
    }
  }

  const rnDir = join(app, "node_modules", "react-native");
  const rnRequire = createRequire(join(rnDir, "package.json"));
  const hermesPkg = rnRequire.resolve("hermes-compiler/package.json");
  const hermesInstalled = String(readJson(hermesPkg)["version"]);
  const hermesDeclared =
    stringMap(readJson(join(rnDir, "package.json"))["dependencies"])["hermes-compiler"] ??
    "undeclared";
  const props = readFileSync(join(rnDir, "sdks", "hermes-engine", "version.properties"), "utf8");
  const hermesPod = /HERMES_VERSION_NAME=(\S+)/.exec(props)?.[1] ?? "missing";
  if (hermesInstalled !== hermesDeclared || hermesInstalled !== hermesPod) {
    throw new Error(
      `hermes mismatch: installed hermes-compiler ${hermesInstalled}, react-native dependencies["hermes-compiler"] ${hermesDeclared}, version.properties HERMES_VERSION_NAME ${hermesPod}`,
    );
  }
  log(
    `pins consistent: expo ${expoVersion} ↔ react-native ${installedPackages.get("react-native")?.version ?? "?"} ↔ hermes ${hermesInstalled}; checked ${bundledChecked} bundledNativeModules entries and ${peerRangesChecked} peer ranges`,
  );
}

type DyldImport = { symbol: string; provider: string; arch: string };

/** Parses one `xcrun dyld_info -imports|-exports` output into per-arch symbol sets. */
function parseDyldInfo(
  output: string,
  kind: "imports" | "exports",
): {
  imports: DyldImport[];
  exports: Map<string, Set<string>>;
} {
  const imports: DyldImport[] = [];
  const exports = new Map<string, Set<string>>();
  let arch = "unknown";
  let active = false;
  for (const line of output.split("\n")) {
    const slice = /\[([^\]]+)\]:\s*$/.exec(line);
    if (slice) {
      arch = slice[1] ?? "unknown";
      active = false;
      continue;
    }
    if (line.trim() === `-${kind}:`) {
      active = true;
      continue;
    }
    if (/^\s+-\w/.test(line)) {
      active = false;
      continue;
    }
    if (!active) {
      continue;
    }
    if (kind === "imports") {
      const match = /^\s*0x[0-9a-fA-F]+\s+(\S+)(?:\s+\[weak-import\])?\s+\(from ([^)]+)\)/.exec(
        line,
      );
      if (match && !line.includes("[weak-import]")) {
        imports.push({ symbol: match[1] ?? "", provider: match[2] ?? "", arch });
      }
    } else {
      const match = /^\s*0x[0-9a-fA-F]+\s+(\S+)/.exec(line);
      if (match) {
        const set = exports.get(arch) ?? new Set<string>();
        set.add(match[1] ?? "");
        exports.set(arch, set);
      }
    }
  }
  return { imports, exports };
}

const dyldInfo = (binary: string, kind: "imports" | "exports") =>
  parseDyldInfo(runSync({ cmd: ["xcrun", "dyld_info", `-${kind}`, binary] }), kind);

/**
 * Static dyld acceptance on the built app: every symbol a bundled binary imports from an embedded
 * framework must be exported by that framework (or one it re-exports). The 0.17.0 failure —
 * ExpoModulesCore importing _OBJC_CLASS_$_RCTStatusBarAppearance from a React framework built
 * before the class existed — is exactly what this catches before the install.
 */
function verifyLinkage(appBundle: string, app: string): void {
  const frameworksDir = join(appBundle, "Frameworks");
  const binaries = new Map<string, string>();
  const executable = join(appBundle, "WalletConsumer");
  binaries.set("WalletConsumer", executable);
  if (existsSync(frameworksDir)) {
    for (const entry of readdirSync(frameworksDir)) {
      if (!entry.endsWith(".framework")) {
        continue;
      }
      const leaf = entry.slice(0, -".framework".length);
      const binary = join(frameworksDir, entry, leaf);
      if (existsSync(binary)) {
        binaries.set(leaf, binary);
      }
    }
  }

  const reexports = new Map<string, string[]>();
  for (const [leaf, binary] of binaries) {
    const otool = runSync({ cmd: ["otool", "-l", binary] });
    const found: string[] = [];
    const lines = otool.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if ((lines[i] ?? "").includes("LC_REEXPORT_DYLIB")) {
        const nameLine = lines.slice(i, i + 4).find((l) => l.trim().startsWith("name "));
        const base = /name (\S+)/
          .exec(nameLine ?? "")?.[1]
          ?.split("/")
          .pop();
        if (base !== undefined) {
          found.push(base.replace(/\.framework$/, "").replace(/\.dylib$/, ""));
        }
      }
    }
    reexports.set(leaf, found);
  }

  const exportSets = new Map<string, Map<string, Set<string>>>();
  for (const [leaf, binary] of binaries) {
    exportSets.set(leaf, dyldInfo(binary, "exports").exports);
  }
  const exportedBy = (leaf: string, arch: string, symbol: string): boolean => {
    const seen = new Set<string>();
    const queue = [leaf];
    while (queue.length > 0) {
      const current = queue.pop();
      if (current === undefined || seen.has(current)) {
        continue;
      }
      seen.add(current);
      const slices = exportSets.get(current);
      if (slices !== undefined) {
        const own = slices.get(arch);
        if (own?.has(symbol) === true) {
          return true;
        }
        if (own === undefined && [...slices.values()].some((set) => set.has(symbol))) {
          return true;
        }
      }
      for (const next of reexports.get(current) ?? []) {
        queue.push(next);
      }
    }
    return false;
  };

  const missing = new Map<string, { leaf: string; symbol: string; provider: string }>();
  for (const [leaf, binary] of binaries) {
    const { imports } = dyldInfo(binary, "imports");
    for (const entry of imports) {
      if (!binaries.has(entry.provider) || entry.provider === leaf) {
        continue;
      }
      if (!exportedBy(entry.provider, entry.arch, entry.symbol)) {
        missing.set(`${leaf} ${entry.symbol} ${entry.provider}`, {
          leaf,
          symbol: entry.symbol,
          provider: entry.provider,
        });
      }
    }
  }
  if (missing.size > 0) {
    const lines = [...missing.values()]
      .slice(0, 20)
      .map(
        (entry) =>
          `${entry.leaf}.framework imports ${entry.symbol} from ${entry.provider}.framework, which does not export it`,
      );
    const versions = (name: string): string => {
      try {
        return String(readJson(join(app, "node_modules", name, "package.json"))["version"]);
      } catch {
        return "not installed";
      }
    };
    throw new Error(
      `linkage broken — a prebuilt framework was built against another react-native (expo-modules-core ${versions("expo-modules-core")}, react-native ${versions("react-native")}):\n${lines.join("\n")}`,
    );
  }
  log(`linkage clean: ${binaries.size} bundled binaries resolve every embedded import`);
}

type CrashReport = { namespace: string; indicator: string; reasons: string[] };

/** Newest WalletConsumer .ips written after `since`, or undefined. */
function crashReportSince(since: number): CrashReport | undefined {
  const dir = join(process.env["HOME"] ?? "", "Library", "Logs", "DiagnosticReports");
  if (!existsSync(dir)) {
    return undefined;
  }
  let newest: { path: string; mtime: number } | undefined;
  for (const entry of readdirSync(dir)) {
    if (!entry.startsWith("WalletConsumer") || !entry.endsWith(".ips")) {
      continue;
    }
    const path = join(dir, entry);
    const mtime = statSync(path).mtimeMs;
    if (mtime >= since && (newest === undefined || mtime > newest.mtime)) {
      newest = { path, mtime };
    }
  }
  if (newest === undefined) {
    return undefined;
  }
  try {
    const raw = readFileSync(newest.path, "utf8");
    const parsed: unknown = JSON.parse(raw.slice(raw.indexOf("\n") + 1));
    const termination =
      isRecord(parsed) && isRecord(parsed["termination"]) ? parsed["termination"] : {};
    return {
      namespace:
        typeof termination["namespace"] === "string" ? termination["namespace"] : "unknown",
      indicator:
        typeof termination["indicator"] === "string" ? termination["indicator"] : "unknown",
      reasons: Array.isArray(termination["reasons"])
        ? termination["reasons"].filter((r): r is string => typeof r === "string")
        : [],
    };
  } catch {
    return { namespace: "unknown", indicator: "unparseable report", reasons: [] };
  }
}

const crashError = (report: CrashReport): Error =>
  new Error(
    `app crashed at launch — ${report.namespace} ${report.indicator}: ${report.reasons.join("; ")}`,
  );

function androidSerial(): string | undefined {
  const arg = process.argv.indexOf("--android-device");
  const serial = arg === -1 ? undefined : process.argv[arg + 1];
  if (serial !== undefined && !serial.startsWith("emulator-")) {
    throw new Error(
      `--android-device only accepts emulator serials (emulator-<port>), got ${serial} — the install roots the device and sets a lock PIN`,
    );
  }
  return serial;
}

function androidEnv(): Record<string, string> {
  const androidHome =
    process.env["ANDROID_HOME"] ?? `${process.env["HOME"] ?? ""}/Library/Android/sdk`;
  return {
    JAVA_HOME:
      process.env["JAVA_HOME"] ?? "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
    ANDROID_HOME: androidHome,
    PATH: `${androidHome}/platform-tools:${process.env["PATH"] ?? ""}`,
  };
}

/**
 * Device-credential prompt detection: while the credential UI (BiometricPrompt's device-credential
 * fallback, ConfirmLockPassword or the keyguard) holds the current focus, the smoke is waiting on
 * the PIN — typing anywhere else would go into the app. The focus line is matched whole because its
 * shape is `Window{<hash> u0 <component>}`.
 */
function promptShowing(serial: string, adbEnv: Record<string, string>): boolean {
  const out = spawnSync("adb", ["-s", serial, "shell", "dumpsys", "window"], {
    encoding: "utf8",
    env: { ...process.env, ...adbEnv },
  });
  const focus = /mCurrentFocus=(.*)/.exec(out.stdout)?.[1] ?? "";
  return /ConfirmLock|com\.android\.settings\.password|Keyguard|BiometricPrompt/i.test(focus);
}

/**
 * Digits currently in the system credential field, or -1 when no field is on screen. uiautomator
 * renders the password field as one dot per digit, so typing is verified rather than assumed: the
 * poll types only into an empty field and submits only a complete one, and a wrong or partial
 * submission clears itself on the next cycle instead of accumulating corrupted input.
 */
function pinFieldDigits(serial: string, adbEnv: Record<string, string>): number {
  spawnSync("adb", ["-s", serial, "shell", "uiautomator", "dump", "/data/local/tmp/qntx-ui.xml"], {
    encoding: "utf8",
    env: { ...process.env, ...adbEnv },
  });
  const out = spawnSync("adb", ["-s", serial, "shell", "cat", "/data/local/tmp/qntx-ui.xml"], {
    encoding: "utf8",
    env: { ...process.env, ...adbEnv },
  });
  const node = /<node[^>]*lockPassword[^>]*>/.exec(out.stdout)?.[0];
  if (node === undefined) {
    return -1;
  }
  const text = /text="([^"]*)"/.exec(node)?.[1] ?? "";
  return (text.match(/•/g) ?? []).length;
}

async function androidSmoke(
  serial: string,
  apk: string,
  env: Record<string, string>,
): Promise<string> {
  const adb = (args: string[], ignore = false): string => {
    const result = spawnSync("adb", ["-s", serial, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    if (result.status !== 0 && !ignore) {
      throw new Error(`adb ${args.join(" ")} failed\n${result.stdout}${result.stderr}`);
    }
    return result.stdout;
  };
  adb(["wait-for-device"]);
  adb(["root"], true);
  adb(["wait-for-device"]);
  let resultText = "";
  try {
    adb(["shell", "locksettings", "set-pin", ANDROID_PIN]);
    adb(["uninstall", BUNDLE_ID], true);
    adb(["install", apk]);
    adb(["shell", "am", "start", "-n", `${BUNDLE_ID}/.MainActivity`]);
    log(`android ${serial} launched; polling consumer-result.json`);
    const deadline = Date.now() + POLL_LIMIT_MS;
    const poll = async (): Promise<string> => {
      if (promptShowing(serial, env)) {
        const digits = pinFieldDigits(serial, env);
        if (digits === 0) {
          adb(["shell", "input", "text", ANDROID_PIN], true);
        } else if (digits > 0) {
          adb(["shell", "input", "keyevent", "66"], true);
        }
      }
      const out = spawnSync(
        "adb",
        ["-s", serial, "shell", "cat", `/data/user/0/${BUNDLE_ID}/files/consumer-result.json`],
        { encoding: "utf8", env: { ...process.env, ...env } },
      );
      if (out.status === 0 && out.stdout.trim().startsWith("{")) {
        return out.stdout.trim();
      }
      if (Date.now() >= deadline) {
        return "";
      }
      await sleep(3000);
      return poll();
    };
    resultText = await poll();
  } finally {
    adb(["shell", "locksettings", "clear", "--old", ANDROID_PIN], true);
  }
  return resultText;
}

async function main(): Promise<void> {
  const serial = androidSerial();
  const dir = mkdtempSync(join(tmpdir(), "qntx-consumer-"));
  const app = join(dir, "app");
  const t0 = started;
  log(`workdir ${dir}`);

  // 1. Tarballs for the unpublished (or under-test) workspace packages.
  for (const name of TARBALL_PACKAGES) {
    const tgz = join(dir, `qntx-${name}.tgz`);
    runSync({
      cmd: ["bun", "pm", "pack", "--filename", tgz],
      cwd: join(ROOT, "packages", name),
    });
    log(`packed @qntx/${name}`);
  }

  // 2. Scaffold the consumer app.
  cpSync(CONSUMER, app, { recursive: true });
  // Keep the lockfile-free tmpdir install under the repo's minimum-release-age policy.
  cpSync(join(ROOT, "bunfig.toml"), join(app, "bunfig.toml"));
  const manifestPath = join(app, "package.json");
  let manifest = readFileSync(manifestPath, "utf8");
  for (const name of TARBALL_PACKAGES) {
    manifest = manifest.replaceAll(
      `"TARBALL:@qntx/${name}"`,
      `"file:${join(dir, `qntx-${name}.tgz`)}"`,
    );
  }
  writeFileSync(manifestPath, manifest);
  await must({ cmd: ["bun", "install"], cwd: app });
  log(`installed (no patchedDependencies) in ${mark(t0)}`);

  verifyScaffold(app);

  // 3. Prebuild + pods.
  const tPre = Date.now();
  await must({ cmd: ["bunx", "expo", "prebuild", "--clean"], cwd: app });
  await must({
    cmd: ["pod", "install", "--project-directory=ios"],
    cwd: app,
    env: { PATH: `/usr/bin:/usr/local/bin:/opt/homebrew/bin:${process.env["PATH"] ?? ""}` },
  });
  log(`prebuild + pod install done in ${mark(tPre)}`);

  // 4. iOS Release build for the simulator.
  const tBuild = Date.now();
  await must({
    cmd: [
      "xcodebuild",
      "-workspace",
      "ios/WalletConsumer.xcworkspace",
      "-scheme",
      "WalletConsumer",
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=iOS Simulator",
      "-derivedDataPath",
      join(dir, "derived"),
      // Signing must not be disabled: an unsigned binary cannot touch the
      // keychain (every SecItem call fails errSecMissingEntitlement -34018,
      // surfaced by the kernel as `unavailable`). Xcode's default ad-hoc
      // "Sign to Run Locally" identity is sufficient.
      "build",
    ],
    cwd: app,
    env: { PATH: `/usr/bin:/usr/local/bin:/opt/homebrew/bin:${process.env["PATH"] ?? ""}` },
  });
  const appBundle = join(dir, "derived/Build/Products/Release-iphonesimulator/WalletConsumer.app");
  if (!existsSync(appBundle)) {
    throw new Error("Release-iphonesimulator/WalletConsumer.app not found");
  }
  log(`built ${appBundle} in ${mark(tBuild)}`);

  verifyLinkage(appBundle, app);

  // 5. Install + launch on the simulator; approve Face ID sheets while polling.
  const tIos = Date.now();
  const udid = simulatorUdid();
  spawnSync("xcrun", ["simctl", "uninstall", udid, BUNDLE_ID], { stdio: "ignore" });
  runSync({ cmd: ["xcrun", "simctl", "install", udid, appBundle] });
  enrollBiometrics(udid);
  runSync({ cmd: ["xcrun", "simctl", "launch", udid, BUNDLE_ID] });
  const launchedAt = Date.now();
  log(`sim ${udid} launched; polling consumer-result.json`);

  const deadline = launchedAt + POLL_LIMIT_MS;
  let dataContainer = "";
  const readResult = (): string => {
    try {
      dataContainer = runSync({
        cmd: ["xcrun", "simctl", "get_app_container", udid, BUNDLE_ID, "data"],
      }).trim();
    } catch {
      return "";
    }
    const file = join(dataContainer, "Documents", "consumer-result.json");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  const poll = async (): Promise<string> => {
    matchBiometrics(udid);
    const found = readResult();
    if (found !== "") {
      return found;
    }
    if (Date.now() >= deadline) {
      return "";
    }
    const crash = crashReportSince(launchedAt - 5000);
    if (crash !== undefined) {
      throw crashError(crash);
    }
    await sleep(3000);
    return poll();
  };
  const simResult = await poll();
  if (simResult === "") {
    throw new Error("consumer-result.json never appeared");
  }
  log(`ios smoke done in ${mark(tIos)}`);

  // 6. The simulator run is the verdict: a failing smoke is a hard failure.
  const resultFile = join(dir, "consumer-result.json");
  writeFileSync(resultFile, simResult);
  const result = parseSmokeResult(simResult);
  log(`consumer-result.json → ${resultFile}`);
  log(simResult);
  if (!result.ok) {
    throw new Error("smoke failed — see consumer-result.json");
  }

  // 7. V3 backup exclusion on the vault directory (created during the smoke).
  const vaultDir = join(dataContainer, "Library", "Application Support", "qntx-wallet");
  const xattr = spawnSync("xattr", ["-l", vaultDir], { encoding: "utf8" });
  writeFileSync(join(dir, "vault-xattr.txt"), `${xattr.stdout}${xattr.stderr}`);
  log(`xattr -l ${vaultDir}\n${xattr.stdout}${xattr.stderr}`.trim());
  if (
    !`${xattr.stdout}${xattr.stderr}`.includes("com.apple.metadata:com_apple_backup_excludeItem")
  ) {
    throw new Error("vault directory is not excluded from backup");
  }

  // 8. Android Release build + native libs check.
  const env = androidEnv();
  const tAndroid = Date.now();
  await must({
    cmd: ["./gradlew", "assembleRelease", "--console=plain", "-q"],
    cwd: join(app, "android"),
    env,
  });
  const apk = join(app, "android/app/build/outputs/apk/release/app-release.apk");
  const listing = runSync({ cmd: ["unzip", "-lv", apk] });
  writeFileSync(join(dir, "apk-unzip-lv.txt"), listing);
  const required = [
    "lib/arm64-v8a/libWalletNative.so",
    "lib/arm64-v8a/libNostrNative.so",
    "lib/arm64-v8a/libSparkNative.so",
    "lib/arm64-v8a/libqntx_spark.so",
  ];
  for (const lib of required) {
    if (!listing.includes(lib)) {
      throw new Error(`APK is missing ${lib}`);
    }
  }
  log(`android release built in ${mark(tAndroid)}; arm64-v8a native libs present`);

  // 9. Optional emulator smoke.
  const stages = ["iOS launch+smoke", "Android build"];
  if (serial === undefined) {
    stages.push("Android launch skipped (no --android-device)");
  } else {
    const tAndroidSmoke = Date.now();
    const androidResult = await androidSmoke(serial, apk, env);
    if (androidResult === "") {
      throw new Error("android consumer-result.json never appeared");
    }
    const parsed = parseSmokeResult(androidResult);
    writeFileSync(join(dir, "consumer-result-android.json"), androidResult);
    log(`android consumer-result.json → ${join(dir, "consumer-result-android.json")}`);
    log(androidResult);
    if (!parsed.ok) {
      throw new Error("android smoke failed — see consumer-result-android.json");
    }
    log(`android smoke done in ${mark(tAndroidSmoke)}`);
    stages.push("Android launch+smoke");
  }
  log(`PASS — ${stages.join(", ")} — all artifacts under ${dir} (${mark(t0)} total)`);
}

try {
  await main();
} catch (error: unknown) {
  console.error(
    `native-consumer: FAILED — ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}

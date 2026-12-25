/**
 * The Electron harness renderer: drives the real kernel utility through the production channel —
 * protocol vectors over a raw port against an in-process baseline kernel, the full
 * createElectronWallet lifecycle, crash/lock/transport-violation behaviour. Reports every case
 * result to the harness main. The `?role=` query parameter picks the window's task: `main` runs the
 * case sequence; the aux roles run their single refusal case.
 */
import { hexToBytes } from "@noble/hashes/utils.js";

import { nobleBackend, verifyEvent } from "@qntx/nostr";
import { bitcoinAddressScript } from "@qntx/spark/signer";
import { WalletError } from "@qntx/wallet";
import type { UnlockFactor, VerifyFactor, Wallet } from "@qntx/wallet";
import { createMemoryAnchor, createMemoryStore, startKernel } from "@qntx/wallet-kernel";
import type { Port } from "@qntx/wallet-kernel";
import { chains } from "@qntx/wallet/chains";
import { MAX_IN_FLIGHT } from "@qntx/wallet/host";
import { nostr } from "@qntx/wallet/nostr";
import { decodeFrame, encodeFrame } from "@qntx/wallet/protocol";
import type { ProtocolValue } from "@qntx/wallet/protocol";
import { spark } from "@qntx/wallet/spark";

import nip06 from "../../../../vectors/nip06.json" with { type: "json" };
import vectorsJson from "../../../../vectors/protocol.json" with { type: "json" };
import {
  cancelPendingConfirmation,
  requestExport,
  createElectronWallet,
} from "../../dist/electron.mjs";
import { MAX_SESSION_MS, idleMsOf } from "../../src/shared.ts";
import { basePlatform } from "../../src/worker/platform.ts";
import { onchainTarget } from "../onchain-target.ts";

declare global {
  var harness: {
    report: (type: string, data: unknown) => void;
    onCommand: (cb: (command: { readonly t: string }) => void) => void;
  };
}

const report = (type: string, data: unknown = {}): void => {
  globalThis.harness.report(type, data);
};
const caseResult = (name: string, pass: boolean, detail: unknown = {}): void => {
  report("case", { name, pass, detail });
};
const fail = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const PASSWORD = "correct horse battery staple";
const PASSKEY = {
  rpId: "harness.test",
  rpName: "Harness",
  walletSalt: "wallet",
  vaultSalt: "vault",
  backupSalt: "backup",
};
const OPTIONS = {
  passkey: PASSKEY,
  verifyEvent,
  autoLock: { platform: "web", idleMinutes: 15 } as const,
};

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function until(predicate: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling is the point of the helper
    await sleep(25);
  }
}

/** Turns `{ "$bytes": "<hex>" }` markers back into Uint8Array, like the host-side vector tests. */
function decodeBytes(value: unknown): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decodeBytes);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- object-narrowed JSON values are record-shaped here
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === "$bytes" && typeof record["$bytes"] === "string") {
    return hexToBytes(record["$bytes"]);
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    out[key] = decodeBytes(child);
  }
  return out;
}

/** A raw kernel channel: a MessageChannel port forwarded through the preload/main broker. */
function rawPort(id: number): {
  readonly send: (message: unknown) => void;
  readonly awaitReply: (requestId: number) => Promise<Record<string, unknown>>;
  readonly closed: Promise<void>;
  readonly exited: Promise<unknown>;
  readonly dispose: () => void;
} {
  const channel = new MessageChannel();
  const port = channel.port1;
  // Replies are matched FIFO, not by id: a malformed envelope is answered under the
  // unattributed id, never the request's, and one sample is in flight at a time.
  const replyQueue: Array<Record<string, unknown>> = [];
  const waiters: Array<(message: Record<string, unknown>) => void> = [];
  let closedResolve: () => void;
  const closed = new Promise<void>((resolve) => {
    closedResolve = resolve;
  });
  let exitedResolve: (reason: unknown) => void;
  const exited = new Promise<unknown>((resolve) => {
    exitedResolve = resolve;
  });
  const onWindowMessage = (event: MessageEvent): void => {
    // oxlint-disable-next-line unicorn/prefer-global-this -- DOM types window as the window proxy; globalThis does not overlap
    if (event.source !== window) {
      return;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the broker's exit notice is the only object of this shape on the window channel
    const data = event.data as { t?: unknown; id?: unknown; reason?: unknown };
    if (
      typeof data === "object" &&
      data !== null &&
      data.t === "qntx-wallet:exit" &&
      data.id === id
    ) {
      exitedResolve(data.reason);
    }
  };
  window.addEventListener("message", onWindowMessage);
  port.addEventListener("message", (event) => {
    if (!(event.data instanceof ArrayBuffer)) {
      return;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a decoded frame is structurally a record; the id check narrows further
    const message = decodeFrame(event.data) as Record<string, unknown>;
    if (typeof message["id"] !== "number") {
      return;
    }
    const waiter = waiters.shift();
    if (waiter === undefined) {
      replyQueue.push(message);
    } else {
      waiter(message);
    }
  });
  port.addEventListener("close", () => {
    closedResolve();
  });
  port.start();
  window.postMessage({ t: "qntx-wallet:port", id, idleMinutes: 15 }, "*", [channel.port2]);
  return {
    send: (message) => {
      // The raw port deliberately posts anything — including transport violations.
      port.postMessage(message);
    },
    awaitReply: async (requestId) =>
      new Promise((resolve, reject) => {
        const queued = replyQueue.shift();
        if (queued !== undefined) {
          resolve(queued);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error(`reply ${requestId} timed out`));
        }, 10_000);
        waiters.push((message) => {
          clearTimeout(timer);
          resolve(message);
        });
      }),
    closed,
    exited,
    dispose: () => {
      window.removeEventListener("message", onWindowMessage);
      port.close();
      window.postMessage({ t: "qntx-wallet:kill", id }, "*");
    },
  };
}

/** The in-process baseline kernel: same Web policy, memory store/anchor, direct message loopback. */
function baselineKernel(): {
  readonly call: (frame: ArrayBuffer) => Promise<Record<string, unknown>>;
} {
  const replyQueue: Array<Record<string, unknown>> = [];
  const waiters: Array<(message: Record<string, unknown>) => void> = [];
  const listeners = new Set<(message: unknown) => void>();
  const port: Port = {
    post: (message) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the kernel replies are record-shaped protocol values
      if (typeof (message as { id?: unknown }).id !== "number") {
        return;
      }
      const waiter = waiters.shift();
      if (waiter === undefined) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- protocol messages are record-shaped
        replyQueue.push(message as Record<string, unknown>);
      } else {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- protocol messages are record-shaped
        waiter(message as Record<string, unknown>);
      }
    },
    listen: (handler) => {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };
  startKernel(
    {
      ...basePlatform(),
      desktop: true,
      store: createMemoryStore(),
      anchor: createMemoryAnchor(),
      policy: {
        idle: { ms: idleMsOf(15), activity: "presence" },
        maxSessionMs: MAX_SESSION_MS,
        maxScryptLogN: 18,
      },
      backends: {
        nostr: nobleBackend,
        spark: async () => {
          await Promise.resolve();
          throw new Error("no spark in harness");
        },
      },
    },
    port,
  );
  return {
    call: async (frame) => {
      const message = decodeFrame(frame);
      const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
        const queued = replyQueue.shift();
        if (queued !== undefined) {
          resolve(queued);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error("baseline reply timed out"));
        }, 10_000);
        waiters.push((message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
      for (const listener of listeners) {
        listener(message);
      }
      return reply;
    },
  };
}

type ReplyKind = { readonly kind: "ok" } | { readonly kind: "err"; readonly code: unknown };

function classify(message: Record<string, unknown>): ReplyKind {
  if ("err" in message) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the err field is record-shaped when present
    return { kind: "err", code: (message["err"] as { code?: unknown })?.code };
  }
  return { kind: "ok" };
}

async function caseVectors(): Promise<void> {
  const baseline = baselineKernel();
  const raw = rawPort(900);
  try {
    const samples = [
      ...(vectorsJson as { accept: Array<{ name: string; check: string; message: unknown }> })
        .accept,
      ...(vectorsJson as { reject: Array<{ name: string; check: string; message: unknown }> })
        .reject,
    ].filter((sample) => sample.check === "request");
    const mismatches: string[] = [];
    const unencodable: string[] = [];
    const timings: Array<{ name: string; ms: number }> = [];
    let compared = 0;
    for (const sample of samples) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vector messages are protocol values by construction
      const message = decodeBytes(sample.message) as ProtocolValue;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- protocol requests are record-shaped
      const { id } = message as { id?: unknown };
      try {
        encodeFrame(message);
      } catch (error) {
        // A sample the frame codec refuses to encode can never exist on the wire — the
        // strict encoder is exactly what keeps it away from any kernel. Counted, not compared.
        unencodable.push(`${sample.name}: ${fail(error)}`);
        continue;
      }
      report("vector-start", { name: sample.name });
      const utilityReply = raw.awaitReply(typeof id === "number" ? id : -1);
      const started = performance.now();
      // Encoded once per side: the kernel wipes every frame it consumes, so no copy may be shared.
      raw.send(encodeFrame(message));
      try {
        // Wait for each reply before the next frame — the flood cap counts unanswered frames.
        // oxlint-disable-next-line eslint/no-await-in-loop -- the flood cap requires one sample in flight at a time
        const [utility, base] = await Promise.all([
          utilityReply,
          baseline.call(encodeFrame(message)),
        ]);
        timings.push({ name: sample.name, ms: Math.round(performance.now() - started) });
        report("vector-sample", { name: sample.name, ms: Math.round(performance.now() - started) });
        const a = classify(utility);
        const b = classify(base);
        compared += 1;
        if (a.kind !== b.kind || (a.kind === "err" && b.kind === "err" && a.code !== b.code)) {
          mismatches.push(
            `${sample.name}: utility ${a.kind}${a.kind === "err" ? `/${String(a.code)}` : ""} vs baseline ${b.kind}${b.kind === "err" ? `/${String(b.code)}` : ""}`,
          );
        }
      } catch (error) {
        mismatches.push(`${sample.name}: ${fail(error)}`);
      }
    }
    const slowest = timings.toSorted((x, y) => y.ms - x.ms).slice(0, 8);
    caseResult("vectors", mismatches.length === 0 && compared > 0, {
      compared,
      unencodable,
      mismatches: mismatches.slice(0, 5),
      totalMs: timings.reduce((sum, t) => sum + t.ms, 0),
      slowest,
    });
  } catch (error) {
    caseResult("vectors", false, fail(error));
  } finally {
    raw.dispose();
  }
}

async function createMnemonicWallet(wallet: Wallet): Promise<string> {
  const draft = await wallet.wallets.createMnemonic({
    words: 12,
    factor: { kind: "password", password: PASSWORD },
  });
  const words = new TextDecoder().decode(draft.words.read()).split(" ");
  const created = await draft.confirm(
    draft.quiz.map((position) => {
      const word = words[position];
      if (word === undefined) {
        throw new Error("quiz position out of range");
      }
      return word;
    }),
  );
  return created.walletId;
}

let signIndex = -1;

async function signSomething(wallet: Wallet, walletId: string): Promise<void> {
  const api = nostr(wallet);
  // deriveKey creates — each signing round uses a fresh index or the kernel answers already-exists.
  signIndex += 1;
  const key = await api.deriveKey(walletId, signIndex);
  await api.signer(key.ref).signEvent({
    kind: 1,
    content: "harness",
    created_at: Math.floor(Date.now() / 1000),
    tags: [],
    pubkey: key.publicKey,
  });
}

async function caseLifecycle(): Promise<{ wallet: Wallet; walletId: string } | undefined> {
  try {
    const wallet = await createElectronWallet(OPTIONS);
    // The vectors case drove the same vault files through mutating samples — start clean.
    if (wallet.getSnapshot().vault.status !== "uninitialized") {
      await wallet.vault.reset();
    }
    const walletId = await createMnemonicWallet(wallet);
    await wallet.vault.lock();
    await until(() => wallet.getSnapshot().vault.status === "locked", 5000, "locked snapshot");
    await wallet.vault.unlock({ kind: "password", password: PASSWORD });
    await signSomething(wallet, walletId);
    caseResult("lifecycle", true);
    return { wallet, walletId };
  } catch (error) {
    caseResult("lifecycle", false, fail(error));
    return undefined;
  }
}

async function caseCrash(wallet: Wallet, walletId: string): Promise<void> {
  try {
    report("please-kill-utility");
    await until(
      () =>
        wallet.getSnapshot().vault.status === "locked" &&
        wallet.getSnapshot().lockReason === "crashed",
      8000,
      "crashed snapshot",
    );
    await wallet.vault.unlock({ kind: "password", password: PASSWORD });
    await signSomething(wallet, walletId);
    caseResult("crash-respawn", true);
  } catch (error) {
    caseResult("crash-respawn", false, fail(error));
  }
}

async function caseLockAll(wallet: Wallet): Promise<void> {
  try {
    report("please-lock-all");
    await until(
      () =>
        wallet.getSnapshot().vault.status === "locked" &&
        wallet.getSnapshot().lockReason === "background",
      8000,
      "background lock snapshot",
    );
    await wallet.vault.unlock({ kind: "password", password: PASSWORD });
    caseResult("lock-all", true);
  } catch (error) {
    caseResult("lock-all", false, fail(error));
  }
}

async function caseKillDuringCommit(wallet: Wallet): Promise<void> {
  try {
    let commandResolve: ((t: string) => void) | undefined;
    globalThis.harness.onCommand((command) => {
      commandResolve?.(command.t);
    });
    const nextCommand = async (): Promise<string> =>
      new Promise((resolve) => {
        commandResolve = resolve;
      });
    for (let round = 0; round < 10; round += 1) {
      const killed = nextCommand();
      report("commit-round", { round });
      // A burst of cheap commits; the harness main kills the utility at a random 0–50 ms offset
      // into the burst. Crashed calls are expected — the vault must survive every one.
      for (let i = 0; i < 15; i += 1) {
        const secret = `0x${(round * 15 + i + 1).toString(16).padStart(64, "0")}`;
        try {
          // oxlint-disable-next-line no-await-in-loop -- the burst must serialize so commits overlap the kill
          await wallet.keys.import("evm", secret);
        } catch {
          // a crashed kernel fails the in-flight imports — expected
        }
      }
      // Causal handshake: the kill must have landed before this round's verification, or a late
      // kill would fail the unlock with "the kernel port exited" instead of proving survival.
      // oxlint-disable-next-line no-await-in-loop -- rounds are sequential by design
      const outcome = await killed;
      if (outcome !== "utility-killed") {
        throw new Error(`round ${round}: ${outcome}`);
      }
      // oxlint-disable-next-line no-await-in-loop -- rounds are sequential by design
      await until(
        () => wallet.getSnapshot().vault.status === "locked",
        8000,
        `round ${round}: crash observed`,
      );
      // oxlint-disable-next-line no-await-in-loop -- rounds are sequential by design
      await wallet.vault.unlock({ kind: "password", password: PASSWORD });
      // oxlint-disable-next-line no-await-in-loop -- rounds are sequential by design
      await wallet.keys.list();
      if (wallet.getSnapshot().vault.status !== "unlocked") {
        throw new Error(`round ${round}: vault not unlocked after respawn`);
      }
    }
    caseResult("kill-during-commit", true);
  } catch (error) {
    caseResult("kill-during-commit", false, fail(error));
  }
}

async function caseTransportViolation(): Promise<void> {
  try {
    const raw = rawPort(950);
    const serving = raw.awaitReply(1);
    raw.send(encodeFrame({ v: 3, id: 1, method: "status", params: null }));
    await serving;
    raw.send("not a frame");
    const [reason] = await Promise.all([raw.exited, raw.closed]);
    raw.dispose();
    // A fresh kernel serves normally afterwards.
    const fresh = rawPort(960);
    const reply = fresh.awaitReply(1);
    fresh.send(encodeFrame({ v: 3, id: 1, method: "status", params: null }));
    const message = await reply;
    fresh.dispose();
    caseResult(
      "transport-violation",
      reason === "crashed" && ("ok" in message || "err" in message),
      {
        reason,
        reply: Object.keys(message),
      },
    );
  } catch (error) {
    caseResult("transport-violation", false, fail(error));
  }
}

async function auxRefusal(role: string): Promise<void> {
  try {
    const wallet = await createElectronWallet(OPTIONS);
    void wallet;
    caseResult(role, false, "createElectronWallet resolved instead of rejecting");
  } catch (error) {
    const pass = error instanceof WalletError && error.code === "unavailable";
    caseResult(role, pass, fail(error));
  }
  report("aux-done", { role });
}

const code = (error: unknown): string => (error instanceof WalletError ? error.code : "unexpected");

/**
 * The host types exclude `device` from verification inputs because it proves no user presence, but
 * the exclusion only holds if the kernel enforces it on its own. This guard presents a well-formed
 * unlock factor as a verification input exactly as a host ignoring the types would — the kernel,
 * not the host compiler, is the validation boundary the device-factor case tests.
 */
const asVerifyInput = (factor: UnlockFactor): factor is VerifyFactor =>
  factor.kind === "device" ||
  factor.kind === "hardware" ||
  factor.kind === "passkey" ||
  (factor.kind === "password" && typeof factor.password === "string");

async function caseIsolatedExport(): Promise<void> {
  const [keyVector, phraseVector] = nip06.vectors;
  if (keyVector === undefined || phraseVector === undefined) {
    throw new Error("missing NIP-06 vectors");
  }
  const role = "isolated-export";
  try {
    const wallet = await createElectronWallet(OPTIONS);
    await wallet.vault.reset();
    const factor = { kind: "password", password: PASSWORD } as const;
    const first = await wallet.wallets.importMnemonic({
      mnemonic: keyVector.mnemonic,
      factor,
    });
    const { ref } = await nostr(wallet).deriveKey(first.walletId, 0);
    const { walletId } = await wallet.wallets.importMnemonic({
      mnemonic: phraseVector.mnemonic,
      passphrase: "  two  words  ",
    });
    await wallet.vault.lock();
    await wallet.vault.unlock(factor);
    const phrase = { kind: "phrase", walletId } as const;
    const { signal } = new AbortController();
    const pending = new AbortController();
    const cancelled = new Promise<void>((resolve) => {
      globalThis.harness.onCommand(({ t }) => {
        if (t === "abort-export") {
          pending.abort();
        }
        if (t === "export-aborted") {
          resolve();
        }
      });
    });
    const results = [
      await wallet.wallets.exportMnemonic(walletId, factor).catch(code),
      await requestExport(wallet, phrase, signal).catch(code),
      await requestExport(wallet, phrase, signal).catch(code),
      await requestExport(wallet, { kind: "key", ref }, signal).catch(code),
      await requestExport(wallet, phrase, signal).catch(code),
      await requestExport(wallet, phrase, pending.signal).catch(code),
    ];
    await cancelled;
    const codes = results.map((result) => (typeof result === "string" ? result : "unexpected"));
    caseResult(
      role,
      codes.join(",") === "unsupported,cancelled,shown,shown,wrong-password,cancelled",
    );
    await wallet.destroy();
  } catch (error) {
    caseResult(role, false, fail(error));
  }
}

async function caseIsolatedReceiveQuiz(): Promise<void> {
  const [, phraseVector] = nip06.vectors;
  if (phraseVector === undefined) {
    throw new Error("missing NIP-06 vector");
  }
  const role = "isolated-receive-quiz";
  try {
    const wallet = await createElectronWallet(OPTIONS);
    await wallet.vault.reset();
    const factor = { kind: "password", password: PASSWORD } as const;
    const { walletId } = await wallet.wallets.importMnemonic({
      mnemonic: phraseVector.mnemonic,
      passphrase: "  two  words  ",
      factor,
    });
    const target = { kind: "receiveQuiz", walletId } as const;
    const { signal } = new AbortController();
    const switching = new AbortController();
    globalThis.harness.onCommand(({ t }) => {
      if (t === "abort-quiz") {
        switching.abort();
      }
    });
    const missing = { kind: "receiveQuiz", walletId: "1234567890abcdef" } as const;
    const results = [
      await requestExport(wallet, missing, signal).catch(code),
      await requestExport(wallet, target, signal).catch(code),
      await requestExport(wallet, target, signal).catch(code),
      await requestExport(wallet, target, switching.signal).catch(code),
      await requestExport(wallet, target, signal).catch(code),
    ];
    const codes = results.map((result) => (typeof result === "string" ? result : "unexpected"));
    caseResult(role, codes.join(",") === "not-found,cancelled,cancelled,cancelled,proven", {
      codes,
    });
    await wallet.destroy();
  } catch (error) {
    caseResult(role, false, fail(error));
  }
}

async function caseDeviceFactor(): Promise<void> {
  const role = "device-factor";
  const checks: Record<string, boolean> = {};
  let available = false;
  try {
    const wallet = await createElectronWallet(OPTIONS);
    available = wallet.getSnapshot().deviceFactorAvailable;
    const password = { kind: "password", password: PASSWORD } as const;
    const kinds = () =>
      wallet
        .getSnapshot()
        .factors.map((factor) => factor.kind)
        .toSorted()
        .join(",");
    const unlockCode = async (
      factor?: Parameters<Wallet["vault"]["unlock"]>[0],
    ): Promise<string> => {
      try {
        await wallet.vault.unlock(factor);
        return "ok";
      } catch (error) {
        return code(error);
      }
    };

    await wallet.vault.unlock(password);
    checks["password-only-start"] = kinds() === "password" && wallet.getSnapshot().appLock;
    const wrong = await wallet.vault
      .setAppLock(false, { kind: "password", password: `wrong ${PASSWORD}` })
      .then(() => "ok")
      .catch(code);
    checks["wrong-password-keeps-password-only"] =
      wrong === "wrong-password" && kinds() === "password";

    if (available) {
      await wallet.vault.setAppLock(false, password);
      checks["password-enrolls-one-device"] =
        kinds() === "device,password" &&
        wallet.getSnapshot().factors.filter((factor) => factor.kind === "device").length === 1 &&
        !wallet.getSnapshot().appLock;
      await wallet.vault.lock();
      checks["omitted-unlock-invalid"] = (await unlockCode()) === "invalid-input";

      const lockRaced = unlockCode({ kind: "device" });
      void wallet.vault.lock();
      checks["lock-beats-pending-device-unlock"] =
        (await lockRaced) === "cancelled" && wallet.getSnapshot().vault.status === "locked";

      const cancelRaced = unlockCode({ kind: "device" });
      cancelPendingConfirmation(wallet);
      checks["cancel-beats-pending-device-unlock"] =
        (await cancelRaced) === "cancelled" && wallet.getSnapshot().vault.status === "locked";

      await wallet.vault.unlock({ kind: "device" });
      checks["device-unlocks"] = wallet.getSnapshot().vault.status === "unlocked";
      const deviceFactor: UnlockFactor = { kind: "device" };
      if (!asVerifyInput(deviceFactor)) {
        throw new Error("device factor input malformed");
      }
      const verified = await wallet.vault
        .setBlindSigning(true, deviceFactor)
        .then(() => "ok")
        .catch(code);
      checks["device-cannot-verify"] = verified === "invalid-input";

      report("please-kill-utility");
      await until(
        () =>
          wallet.getSnapshot().vault.status === "locked" &&
          wallet.getSnapshot().lockReason === "crashed",
        8000,
        "device-factor crash lock",
      );
      await wallet.vault.unlock({ kind: "device" });
      checks["device-survives-respawn"] =
        wallet.getSnapshot().vault.status === "unlocked" &&
        wallet.getSnapshot().deviceFactorAvailable;

      await wallet.vault.setAppLock(true, password);
      checks["password-removes-device"] = kinds() === "password" && wallet.getSnapshot().appLock;
      await wallet.vault.lock();
      checks["removed-device-not-found"] = (await unlockCode({ kind: "device" })) === "not-found";
      await wallet.vault.unlock(password);
      checks["password-still-unlocks"] = wallet.getSnapshot().vault.status === "unlocked";
    } else {
      const refused = await wallet.vault
        .setAppLock(false, password)
        .then(() => "ok")
        .catch(code);
      checks["unavailable-store-refuses-enrollment"] =
        (refused === "unsupported" || refused === "unavailable") &&
        kinds() === "password" &&
        wallet.getSnapshot().appLock;
      await wallet.vault.lock();
      checks["omitted-unlock-invalid"] = (await unlockCode()) === "invalid-input";
      checks["device-not-enrolled"] = (await unlockCode({ kind: "device" })) === "not-found";
      await wallet.vault.unlock(password);
    }

    const pass = Object.values(checks).every(Boolean) && Object.keys(checks).length >= 3;
    caseResult(role, pass, { available, checks });
    await wallet.destroy();
  } catch (error) {
    caseResult(role, false, { available, checks, error: fail(error) });
  }
}

async function caseCommandPolicy(): Promise<void> {
  const role = "command-policy";
  try {
    const wallet = await createElectronWallet(OPTIONS);
    await wallet.vault.reset();
    const walletId = await createMnemonicWallet(wallet);
    await signSomething(wallet, walletId);
    const verify = { kind: "password", password: PASSWORD } as const;
    let queued: Promise<Array<PromiseSettledResult<unknown>>> | undefined;
    globalThis.harness.onCommand(({ t }) => {
      if (t === "switch") {
        // The in-flight signature owns the first slot until main sees cancellation.
        const fillers = Array.from({ length: MAX_IN_FLIGHT - 1 }, async () => wallet.keys.list());
        queued = Promise.allSettled([
          ...fillers,
          wallet.vault.reset(),
          wallet.vault.setAppLock(false, verify),
        ]);
        queueMicrotask(() => cancelPendingConfirmation(wallet));
      }
    });
    const denied = await wallet.dataKeys.get("blocked").catch(code);
    const allowed = await wallet.dataKeys.get("allowed");
    allowed.fill(0);
    const appLock = await wallet.vault.setAppLock(true, verify).catch(code);
    const blind = await wallet.vault.setBlindSigning(true, verify).catch(code);
    const deleted = await wallet.wallets.delete(walletId, verify).catch(code);
    const sign = async (value: string) =>
      chains(wallet).sign({
        request: {
          kind: "evm.transaction",
          network: "eip155:1",
          account: { kind: "hd", walletId, groupIndex: 0, template: "evm.bip44" },
          tx: {
            type: "legacy",
            chainId: 1,
            nonce: 0,
            gas: "0x5208",
            gasPrice: "0x3b9aca00",
            to: "0x1111111111111111111111111111111111111111",
            value,
            data: "0x",
          },
        },
        verify,
      });
    const refused = await sign("0xde0b6b3a7640000").catch(code);
    const drained = await queued;
    const queueCancelled = drained?.every(
      (result, index) =>
        result.status === "rejected" &&
        code(result.reason) === (index >= MAX_IN_FLIGHT - 1 ? "cancelled" : "unsupported"),
    );
    const signed = await sign("0x1bc16d674ec80000");
    const account = { walletId, groupIndex: 0, network: "regtest" } as const;
    const address = "bcrt1p6rxklt0fj70uncxvx57cup4z9apavkw0p8y0jzvrf6qydr62l9nqd94jkz";
    const approve = async () =>
      spark(wallet).approve({
        account,
        intent: { kind: "onchain", address, amountSats: 900, maxFeeSats: 200 },
        verify,
      });
    const spend = async () =>
      spark(wallet)
        .signer(account)
        .signKeySpend(
          { type: "leaf", leafId: "3f7b2e1c-1a2b-4c3d-8e4f-0000000000a1" },
          onchainTarget(bitcoinAddressScript(address, "regtest"), 900, 1000),
        );
    const rejected = await approve().catch(code);
    const noGrant = await spend().catch(code);
    await approve();
    const signature = await spend();
    const spent = await spend().catch(code);
    await wallet.vault.lock();
    const reset = await wallet.vault.reset().catch(code);
    await wallet.vault.unlock(verify);
    const intact =
      wallet.getSnapshot().wallets[0]?.walletId === walletId && !wallet.getSnapshot().blindSigning;
    await wallet.destroy();
    const checks = {
      purpose: denied === "unsupported" && allowed.length === 32,
      settings: appLock === "cancelled" && blind === "cancelled",
      deletion: deleted === "cancelled" && reset === "cancelled" && intact,
      queueCancelled,
      chain: refused === "cancelled" && signed.kind === "evm.transaction",
      spark:
        rejected === "cancelled" &&
        noGrant === "approval-required" &&
        signature.length === 64 &&
        spent === "approval-required",
    };
    caseResult(role, Object.values(checks).every(Boolean), checks);
  } catch (error) {
    caseResult(role, false, fail(error));
  }
}

async function mainRole(): Promise<void> {
  await caseVectors();
  const lifecycle = await caseLifecycle();
  if (lifecycle !== undefined) {
    const { wallet, walletId } = lifecycle;
    await caseCrash(wallet, walletId);
    await caseLockAll(wallet);
    await caseKillDuringCommit(wallet);
    // The wallet's channel respawns eagerly on every crash/lock and each respawn would kill the
    // raw kernel — destroyed, nothing else asks the broker for a kernel.
    await wallet.destroy();
    await caseTransportViolation();
  }
  report("main-done");
}

async function main(): Promise<void> {
  const role = new URLSearchParams(location.search).get("role") ?? "main";
  report("renderer-booted", {
    role,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the preload marker is a bare boolean when present
    marker: (globalThis as { qntxWalletKernel?: unknown }).qntxWalletKernel === true,
  });
  try {
    if (role === "command-policy") {
      await caseCommandPolicy();
    } else if (role === "isolated-export") {
      await caseIsolatedExport();
    } else if (role === "isolated-receive-quiz") {
      await caseIsolatedReceiveQuiz();
    } else if (role === "device-factor") {
      await caseDeviceFactor();
    } else {
      await (role === "main" ? mainRole() : auxRefusal(role));
    }
  } catch (error) {
    report("harness-error", { role, error: fail(error) });
  }
}

await main();

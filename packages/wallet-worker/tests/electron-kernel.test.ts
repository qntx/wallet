// oxlint-disable vitest/no-conditional-in-test -- the raw-frame kernel driver type-narrows untyped protocol messages with conditional guards by design
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { base64urlnopad } from "@scure/base";
import { describe, expect, it, afterEach } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { createFileStore } from "@qntx/wallet-kernel";
import { connectKernel, spawnFrameHost } from "@qntx/wallet/host";
import type { FramePipe, PasskeyCeremony } from "@qntx/wallet/host";
import { nostr } from "@qntx/wallet/nostr";
import { METHODS, encodeFrame, decodeFrame, UNATTRIBUTED_ID } from "@qntx/wallet/protocol";
import type { ProtocolValue } from "@qntx/wallet/protocol";

import { deviceRequest } from "../src/device-wire.ts";
import type { MessagePortLike, ParentPortLike } from "../src/worker/electron-export.ts";
import { startElectronKernel } from "../src/worker/electron-kernel.ts";
import { fileOf } from "../src/worker/files.ts";

class ExitError extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.name = "ExitError";
    this.code = code;
  }
}

type Harness = {
  readonly exits: number[];
  readonly port: MessagePortLike;
  readonly hostPipe: FramePipe;
  readonly deliverInit: (data: unknown, ports: ReadonlyArray<MessagePortLike>) => void;
  readonly inbound: (frame: ArrayBuffer) => void;
  readonly posted: () => ArrayBuffer[];
  readonly sent: (
    match: (message: Record<string, unknown>) => boolean,
    count?: number,
  ) => Promise<void>;
  readonly started: () => boolean;
  readonly disconnect: () => void;
};

/** Fake parentPort/MessagePort pair wired straight into a host FramePipe — fully synchronous. */
function kernelHarness(options?: {
  readonly refuse?: (message: Record<string, unknown>) => boolean;
}): Harness {
  let initListener:
    | ((event: { data: unknown; ports: ReadonlyArray<MessagePortLike> }) => void)
    | undefined;
  const parent: ParentPortLike = {
    once: (_event, listener) => {
      initListener = listener;
    },
  };
  const exits: number[] = [];
  const exit = (code: number): never => {
    exits.push(code);
    throw new ExitError(code);
  };

  let kernelListener: ((event: { data: unknown }) => void) | undefined;
  let hostFrameCb: ((frame: ArrayBuffer) => void) | undefined;
  const frames: ArrayBuffer[] = [];
  let started = false;
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    readonly match: (message: Record<string, unknown>) => boolean;
    readonly count: number;
    readonly resolve: () => void;
  }> = [];
  let disconnect = () => {};
  const port: MessagePortLike = {
    once(_event, cb) {
      disconnect = cb;
    },
    close() {},
    removeAllListeners() {},
    postMessage: (message) => {
      // The transport copies (structured clone). Keep a second copy for the recording: the host
      // frame transport wipes the copy it receives after decoding it.
      const copy = structuredClone(message) as ArrayBuffer;
      const recording = structuredClone(message) as ArrayBuffer;
      const decoded = decodeFrame(copy) as Record<string, unknown>;
      if (options?.refuse?.(decoded) === true) {
        throw new Error("transport refused the frame");
      }
      frames.push(recording);
      messages.push(decoded);
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        const waiter = waiters[index];
        if (waiter !== undefined && messages.filter(waiter.match).length >= waiter.count) {
          waiters.splice(index, 1);
          waiter.resolve();
        }
      }
      hostFrameCb?.(copy);
    },
    on: (_event, listener) => {
      kernelListener = listener;
    },
    start: () => {
      started = true;
    },
  };
  const hostPipe: FramePipe = {
    post: (frame) => {
      kernelListener?.({ data: frame });
    },
    onMessage: (cb) => {
      hostFrameCb = cb;
    },
    onExit: () => {},
    close: () => {},
  };

  const harness: Harness = {
    exits,
    port,
    hostPipe,
    deliverInit: (data, ports) => {
      initListener?.({ data, ports });
    },
    inbound: (frame) => {
      kernelListener?.({ data: frame });
    },
    posted: () => [...frames],
    sent: async (match, count = 1) => {
      if (messages.filter(match).length >= count) {
        return;
      }
      await new Promise<void>((resolve) => {
        waiters.push({ match, count, resolve });
      });
    },
    started: () => started,
    disconnect: () => disconnect(),
  };

  startElectronKernel(parent, async () => Promise.reject(new Error("no spark in test")), exit);
  return harness;
}

const INIT = (dir: string): unknown => ({ t: "init", idleMinutes: 15, dir });

function expectExit(fn: () => void): void {
  try {
    fn();
  } catch (error) {
    if (error instanceof ExitError) {
      return;
    }
    throw error;
  }
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qntx-electron-kernel-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("startElectronKernel — init validation", () => {
  it.each([
    ["a malformed init", { t: "init", idleMinutes: 30, dir: "/tmp/x" }, 1],
    ["zero ports", INIT("/tmp/x"), 0],
    ["two ports", INIT("/tmp/x"), 2],
  ])("exits(1) on %s and never starts a kernel", (_name, init, portCount) => {
    const h = kernelHarness();
    const ports = Array.from({ length: portCount }, () => h.port);
    expectExit(() => {
      h.deliverInit(init, ports);
    });
    expect(h.exits).toStrictEqual([1]);
    expect(h.started()).toBe(false);
  });

  it("exits(1) on a relative dir", () => {
    const h = kernelHarness();
    expectExit(() => {
      h.deliverInit({ t: "init", idleMinutes: 15, dir: "relative/dir" }, [h.port]);
    });
    expect(h.exits).toStrictEqual([1]);
    expect(h.started()).toBe(false);
  });

  it("a valid init wires the port and starts it", () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    expect(h.exits).toStrictEqual([]);
    expect(h.started()).toBe(true);
  });

  it("exits(1) when a frame arrives as a non-ArrayBuffer", () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    expectExit(() => {
      h.inbound("not a frame" as unknown as ArrayBuffer);
    });
    expect(h.exits).toStrictEqual([1]);
  });
});

describe("startElectronKernel — frames over the port", () => {
  const statusFrame = (id: number): ArrayBuffer =>
    encodeFrame({ v: 3, id, method: "status", params: null });

  it("rejects raw export methods on every isolated renderer port", async () => {
    const dir = tempDir();
    const walletId = "1234567890abcdef";
    const verify = { kind: "password", password: new Uint8Array([1]) };
    const requests = [
      ["wallet.exportMnemonic", { walletId, verify }],
      ["nostr.exportKey", { publicKey: "a".repeat(64), format: { kind: "nsec" }, verify }],
      ["keys.export", { keyId: walletId, verify }],
      [
        "chain.exportAccount",
        { walletId, groupIndex: 0, nodes: [{ kind: "evm.account" }], verify },
      ],
    ] as const;
    for (let generation = 0; generation < 2; generation++) {
      const h = kernelHarness();
      h.deliverInit({ t: "init", idleMinutes: 15, dir, isolatedExports: true }, [h.port]);
      for (const [id, [method, params]] of requests.entries()) {
        h.inbound(encodeFrame({ v: 3, id, method, params }));
      }
      h.inbound(statusFrame(requests.length));
      // oxlint-disable-next-line no-await-in-loop -- finish the first port before restarting
      await h.sent((message) => message["id"] === requests.length);
      const replies = h.posted().map((frame) => decodeFrame(frame));
      for (const id of requests.keys()) {
        expect(replies).toContainEqual({ v: 3, id, err: { code: "unsupported" } });
      }
      expect(replies).toContainEqual(
        expect.objectContaining({ id: requests.length, ok: expect.anything() }),
      );
    }
  });

  it("answers a status request", async () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    h.inbound(statusFrame(1));
    await h.sent((message) => message["id"] === 1);
    const answers = h
      .posted()
      .map((frame) => decodeFrame(frame) as { id?: unknown })
      .filter((message) => message.id !== undefined);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ id: 1 });
  });

  it("64 answered-in-order requests never exit", async () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    for (let id = 1; id <= 64; id += 1) {
      h.inbound(statusFrame(id));
      // Wait for this answer before sending the next — the counter returns to zero each time.
      // oxlint-disable-next-line no-await-in-loop -- the flood cap requires one frame in flight at a time
      await h.sent((message) => message["id"] === id);
    }
    expect(h.exits).toStrictEqual([]);
  });

  it("distinguishes cancellation from malformed requests", async () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    const cancel = { v: 3, id: 0, method: "vault.cancel" };
    for (const frame of [
      { ...cancel, v: 2 },
      { ...cancel, id: 41 },
      { ...cancel, params: null },
      { ...cancel, extra: true },
      { ...cancel, id: 42, params: null },
    ]) {
      h.inbound(encodeFrame(frame));
    }
    h.inbound(statusFrame(43));
    await h.sent((message) => message["id"] === 43);
    const replies = h
      .posted()
      .map((frame) => decodeFrame(frame))
      .filter((value) => typeof value === "object" && value !== null && "id" in value);
    expect(replies).toStrictEqual([
      ...[0, 41, 0, 0, 42].map((id) => ({ v: 3, id, err: { code: "integrity" } })),
      expect.objectContaining({ id: 43, ok: expect.anything() }),
    ]);
    for (let id = 1; id <= 64; id++) {
      h.inbound(statusFrame(id));
    }
    h.inbound(encodeFrame(cancel));
    expect(h.exits).toStrictEqual([]);
    expectExit(() => h.inbound(statusFrame(65)));
    expect(h.exits).toStrictEqual([1]);
  });

  it("the 65th unanswered frame exits the kernel", () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    expectExit(() => {
      for (let id = 1; id <= 65; id += 1) {
        h.inbound(statusFrame(id));
      }
    });
    expect(h.exits).toStrictEqual([1]);
  });

  it("answered frames release their slots", async () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    for (let id = 1; id <= 64; id += 1) {
      h.inbound(statusFrame(id));
    }
    expect(h.exits).toStrictEqual([]);
    await h.sent((message) => typeof message["id"] === "number", 64);
    for (let id = 65; id <= 128; id += 1) {
      h.inbound(statusFrame(id));
    }
    expect(h.exits).toStrictEqual([]);
    expectExit(() => {
      h.inbound(statusFrame(129));
    });
    expect(h.exits).toStrictEqual([1]);
  });

  it("kernel events never release a slot", async () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    await h.sent((message) => message["event"] === "status");
    for (let id = 1; id <= 64; id += 1) {
      h.inbound(statusFrame(id));
    }
    expect(h.exits).toStrictEqual([]);
    expectExit(() => {
      h.inbound(statusFrame(65));
    });
    expect(h.exits).toStrictEqual([1]);
  });

  it("a malformed request is answered under the unattributed id and releases its slot", async () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    const malformed = (): ArrayBuffer => encodeFrame({ v: 3, method: "status", params: null });
    for (let i = 0; i < 64; i += 1) {
      h.inbound(malformed());
    }
    expect(h.exits).toStrictEqual([]);
    await h.sent((message) => message["id"] === UNATTRIBUTED_ID, 64);
    for (let id = 1; id <= 64; id += 1) {
      h.inbound(statusFrame(id));
    }
    expect(h.exits).toStrictEqual([]);
    expectExit(() => {
      h.inbound(statusFrame(65));
    });
    expect(h.exits).toStrictEqual([1]);
  });

  it("a response the transport refuses releases its slot once, through the integrity answer", async () => {
    let refused = false;
    const h = kernelHarness({
      refuse: (message) => {
        // The refusal must latch once, on the first response the kernel posts.
        if (!refused && message["id"] === 1) {
          refused = true;
          return true;
        }
        return false;
      },
    });
    h.deliverInit(INIT(tempDir()), [h.port]);
    h.inbound(statusFrame(1));
    await h.sent((message) => message["id"] === 1);
    const answers = h
      .posted()
      .map((frame) => decodeFrame(frame) as { id?: unknown; err?: { code?: unknown } })
      .filter((message) => message.id === 1);
    expect(answers).toHaveLength(1);
    expect(answers[0]?.err?.code).toBe("integrity");
    for (let id = 2; id <= 65; id += 1) {
      h.inbound(statusFrame(id));
    }
    expect(h.exits).toStrictEqual([]);
    expectExit(() => {
      h.inbound(statusFrame(66));
    });
    expect(h.exits).toStrictEqual([1]);
  });

  it("an undecodable frame takes no slot", () => {
    const h = kernelHarness();
    h.deliverInit(INIT(tempDir()), [h.port]);
    expect(() => {
      h.inbound(new Uint8Array([0xff, 0x00, 0x13]).buffer);
    }).toThrow("CBOR decode error");
    expect(h.exits).toStrictEqual([]);
    for (let id = 1; id <= 64; id += 1) {
      h.inbound(statusFrame(id));
    }
    expect(h.exits).toStrictEqual([]);
    expectExit(() => {
      h.inbound(statusFrame(65));
    });
    expect(h.exits).toStrictEqual([1]);
  });
});

type TargetedMessagePort = Omit<MessagePortLike, "postMessage"> & {
  readonly postMessage: (message: unknown, targetOrigin?: "*") => void;
};

function privatePort() {
  let deliver: (event: { data: unknown; ports: ReadonlyArray<MessagePortLike> }) => void = () => {};
  let disconnect = () => {};
  const messages: unknown[] = [];
  let posted = (_value: unknown): void => {};
  const next = new Promise<unknown>((resolve) => {
    posted = resolve;
  });
  const port: TargetedMessagePort = {
    on: (_event, cb) => {
      deliver = cb;
    },
    once: (_event, cb) => {
      disconnect = cb;
    },
    start() {},
    close() {},
    removeAllListeners() {
      deliver = () => {};
      disconnect = () => {};
    },
    postMessage: (value) => {
      messages.push(value);
      posted(structuredClone(value));
    },
  };
  return {
    port,
    messages,
    next,
    disconnect: () => disconnect(),
    send: (data: unknown, ports: MessagePortLike[] = []) => deliver({ data, ports }),
  };
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`missing ${what}`);
  }
  return value;
}

type QuizChallenge = {
  readonly mnemonic: Uint8Array;
  readonly positions: readonly [number, number, number];
};

type QuizAnswers = readonly [Uint8Array, Uint8Array, Uint8Array];

function challengeOf(value: unknown): QuizChallenge {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("quiz challenge is not an object");
  }
  const mnemonic = "mnemonic" in value ? value.mnemonic : undefined;
  const positions = "positions" in value ? value.positions : undefined;
  if (!(mnemonic instanceof Uint8Array) || !Array.isArray(positions) || positions.length !== 3) {
    throw new Error("quiz challenge is malformed");
  }
  const first: unknown = positions[0];
  const second: unknown = positions[1];
  const third: unknown = positions[2];
  if (
    typeof first !== "number" ||
    typeof second !== "number" ||
    typeof third !== "number" ||
    new Set([first, second, third]).size !== 3
  ) {
    throw new Error("quiz positions are malformed");
  }
  return { mnemonic, positions: [first, second, third] };
}

function originalMnemonic(value: unknown): Uint8Array {
  if (
    typeof value !== "object" ||
    value === null ||
    !("mnemonic" in value) ||
    !(value.mnemonic instanceof Uint8Array)
  ) {
    throw new Error("sent quiz challenge unavailable");
  }
  return value.mnemonic;
}

function wordAt(words: ReadonlyArray<string>, position: number): string {
  return must(words[position], "quiz word");
}

describe("electron kernel desktop boundary", () => {
  const encoder = new TextEncoder();
  const PASSWORD = "correct horse battery staple";
  const M1 =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const password = () => ({ kind: "password", password: encoder.encode(PASSWORD) });

  const rawCall = async (
    h: Harness,
    id: number,
    method: string,
    params: ProtocolValue,
    session?: string,
  ): Promise<Record<string, unknown>> => {
    h.inbound(
      encodeFrame({
        v: 3,
        id,
        method,
        ...(session === undefined ? {} : { session }),
        params,
      }),
    );
    await h.sent((message) => message["id"] === id);
    const response = h
      .posted()
      .map((frame) => decodeFrame(frame) as Record<string, unknown>)
      .findLast((message) => message["id"] === id);
    return must(response, `response ${id}`);
  };
  const errorCode = (response: Record<string, unknown>): string => {
    const error = response["err"];
    if (typeof error !== "object" || error === null || !("code" in error)) {
      throw new Error(`expected an error response, got ${JSON.stringify(response)}`);
    }
    return String(error.code);
  };
  const okValue = (response: Record<string, unknown>): unknown => {
    if (!("ok" in response)) {
      throw new Error(`expected an ok response, got ${JSON.stringify(response)}`);
    }
    return response["ok"];
  };
  const objectField = (value: unknown, field: string): unknown => {
    if (typeof value !== "object" || value === null || !(field in value)) {
      throw new Error(`missing object field ${field}`);
    }
    return value[field as keyof typeof value];
  };

  it.each([undefined, "safeStorage" as const])(
    "refuses renderer passkey paths with deviceFactor %s",
    async (deviceFactor) => {
      const h = kernelHarness();
      const dir = tempDir();
      const init = {
        t: "init",
        dir,
        idleMinutes: 15,
        ...(deviceFactor === undefined ? {} : { deviceFactor }),
      };
      const control = privatePort();
      h.deliverInit(init, deviceFactor === undefined ? [h.port] : [h.port, control.port]);

      const created = await rawCall(h, 1, "wallet.importMnemonic", {
        mnemonic: encoder.encode(M1),
        factor: password(),
      });
      const session = objectField(okValue(created), "session");
      if (typeof session !== "string") {
        throw new TypeError("import did not return a session");
      }

      const added = await rawCall(
        h,
        2,
        "vault.addFactor",
        {
          verify: password(),
          factor: {
            kind: "passkey",
            credentialId: new Uint8Array([1]),
            prf: new Uint8Array(32).fill(2),
          },
        },
        session,
      );
      expect(errorCode(added)).toBe("unsupported");

      const status = await rawCall(h, 3, "status", null);
      const factors = objectField(okValue(status), "factors");
      if (!Array.isArray(factors)) {
        throw new TypeError("status did not return factors");
      }
      const passwordRow = factors.find(
        (factor) =>
          typeof factor === "object" &&
          factor !== null &&
          "kind" in factor &&
          factor.kind === "password",
      );
      if (typeof passwordRow !== "object" || passwordRow === null || !("id" in passwordRow)) {
        throw new Error("password factor missing");
      }
      const removed = await rawCall(
        h,
        4,
        "vault.removeFactor",
        { verify: password(), id: passwordRow.id },
        session,
      );
      expect(errorCode(removed)).toBe("invalid-input");

      const passkeyWallet = await rawCall(
        h,
        5,
        "wallet.createWithPasskey",
        {
          ceremony: "host",
          credentialId: new Uint8Array([2]),
          prfWallet: new Uint8Array(32).fill(3),
          synced: true,
        },
        session,
      );
      expect(errorCode(passkeyWallet)).toBe("unsupported");
      const after = await rawCall(h, 6, "status", null);
      expect(JSON.stringify(objectField(okValue(after), "factors"))).not.toContain("passkey");
    },
  );
});

describe("electron kernel vault", () => {
  const PASSWORD = "correct horse battery staple";
  const PASSKEY = {
    rpId: "harness.test",
    rpName: "Harness",
    walletSalt: "wallet",
    vaultSalt: "vault",
    backupSalt: "backup",
  };
  const M1 =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const M2 = "legal winner thank year wave sausage worth useful legal winner thank yellow";
  const QUIZ_MNEMONIC =
    "leader monkey parrot ring guide accident before fence cannon height naive bean";

  async function openWallet(dir: string, isolated?: Harness, ceremony?: PasskeyCeremony) {
    const h = isolated ?? kernelHarness();
    h.deliverInit(
      isolated === undefined
        ? INIT(dir)
        : { t: "init", dir, idleMinutes: 15, isolatedExports: true },
      [h.port],
    );
    return connect(h, ceremony);
  }

  async function connect(
    h: Harness,
    ceremony?: PasskeyCeremony,
    factors: "software" | "desktop" = "software",
  ) {
    const wallet = await connectKernel({
      factors,
      spawn: () => spawnFrameHost(h.hostPipe),
      passkey: PASSKEY,
      verifyEvent,
      ceremony,
      setTimer: (delayMs, fn) => {
        const timer = setTimeout(fn, delayMs);
        return () => {
          clearTimeout(timer);
        };
      },
    });
    return wallet;
  }

  async function enrolledVault() {
    const dir = tempDir();
    const store = createFileStore(fileOf(join(dir, "vault.cbor")));
    const factor = { kind: "password", password: PASSWORD } as const;
    const h = kernelHarness();
    const control = privatePort();
    const operations: string[] = [];
    const port: MessagePortLike = {
      ...control.port,
      postMessage(message) {
        const request = deviceRequest(message);
        if ("open" in request) {
          operations.push("open");
          throw new Error("private send failed");
        }
        operations.push("seal");
        control.send({ id: request.id, scope: request.scope, sealed: new Uint8Array(96) });
      },
    };
    h.deliverInit({ t: "init", dir, idleMinutes: 15, deviceFactor: "safeStorage" }, [h.port, port]);
    const wallet = await connect(h, undefined, "desktop");
    await wallet.wallets.importMnemonic({ mnemonic: M1, factor });
    await wallet.vault.setAppLock(false, factor);
    await wallet.vault.lock();
    return { dir, store, wallet, control, operations, factor };
  }

  it.each(["open failure", "closed", "opt-out"] as const)(
    "recovers independently of device availability and requires installed approval (%s)",
    async (scenario) => {
      const enrolled = await enrolledVault();
      const { dir, store, factor, control, operations } = enrolled;
      let { wallet } = enrolled;
      const failOpen = async (): Promise<void> => {
        await expect(wallet.vault.unlock({ kind: "device" })).rejects.toMatchObject({
          code: "unavailable",
        });
      };
      if (scenario === "open failure") {
        await failOpen();
      } else if (scenario === "closed") {
        control.disconnect();
      } else {
        await wallet.destroy();
        const next = kernelHarness();
        next.deliverInit(INIT(dir), [next.port]);
        wallet = await connect(next, undefined, "desktop");
      }
      await wallet.vault.unlock(factor);
      const before = await store.load();
      await wallet.vault.setAppLock(true, factor);
      await wallet.vault.setAppLock(true, factor);
      const after = await store.load();
      expect(after.meta?.revision).toBe(must(before.meta, "metadata").revision + 1);
      expect(after.meta?.keyId).not.toBe(before.meta?.keyId);
      expect(after.factors.map((row) => row.kind)).toStrictEqual(["password"]);
      expect(operations).toStrictEqual(scenario === "open failure" ? ["seal", "open"] : ["seal"]);
      await wallet.destroy();
    },
  );

  it("retires password work with the renderer port without a device store", async () => {
    const enrolled = await enrolledVault();
    await enrolled.wallet.destroy();
    const h = kernelHarness();
    h.deliverInit(INIT(enrolled.dir), [h.port]);
    let retire = false;
    const hostPipe: FramePipe = {
      ...h.hostPipe,
      post(frame) {
        h.hostPipe.post(frame);
        if (retire) {
          h.disconnect();
        }
      },
    };
    const wallet = await connect({ ...h, hostPipe }, undefined, "desktop");
    await wallet.vault.unlock(enrolled.factor);
    const before = await enrolled.store.load();
    retire = true;
    await expect(wallet.vault.setAppLock(true, enrolled.factor)).rejects.toMatchObject({
      code: "cancelled",
    });
    await expect(enrolled.store.load()).resolves.toStrictEqual(before);
    await wallet.destroy();
  });

  it.each(["cancelled", "unavailable"] as const)(
    "recovers independently of device availability and requires installed approval (policy %s)",
    async (code) => {
      const enrolled = await enrolledVault();
      const { dir, store, factor } = enrolled;
      await enrolled.wallet.destroy();
      const next = kernelHarness();
      const approval = privatePort();
      const methods = { status: "allow", "vault.unlock": "allow", "vault.setAppLock": "confirm" };
      next.deliverInit({ t: "init", dir, idleMinutes: 15, commands: { locale: "en", methods } }, [
        next.port,
        approval.port,
      ]);
      const wallet = await connect(next, undefined, "desktop");
      await wallet.vault.unlock(factor);
      const before = await store.load();
      const removal = wallet.vault.setAppLock(true, factor);
      await expect(Promise.race([approval.next, removal])).resolves.toMatchObject({
        id: 1,
        scope: 0,
        prompt: { method: "vault.setAppLock", enabled: true },
      });
      if (code === "cancelled") {
        approval.send({ id: 1, scope: 0, result: code });
      } else {
        approval.disconnect();
      }
      await expect(removal).rejects.toMatchObject({ code });
      await expect(store.load()).resolves.toStrictEqual(before);
      await wallet.destroy();
    },
  );

  it("enrolls and unlocks the device factor over the private channel only", async () => {
    const h = kernelHarness();
    const base = privatePort();
    const requests: unknown[] = [];
    const envelopes = new Map<string, Uint8Array>();
    const plaintextKeys: Uint8Array[] = [];
    const sealedEnvelopes: Uint8Array[] = [];
    let sequence = 0;
    const control: MessagePortLike = {
      ...base.port,
      postMessage: (message) => {
        base.port.postMessage(message, "*");
        requests.push(structuredClone(message));
        if (
          typeof message !== "object" ||
          message === null ||
          Array.isArray(message) ||
          !("id" in message) ||
          typeof message.id !== "number" ||
          !("scope" in message) ||
          typeof message.scope !== "number"
        ) {
          return;
        }
        if ("seal" in message) {
          const request = message.seal as { factorId: string; key: Uint8Array };
          const key = new Uint8Array(request.key);
          plaintextKeys.push(key);
          sequence += 1;
          const sealed = new Uint8Array(96);
          for (let index = 0; index < sealed.length; index += 1) {
            sealed[index] = ((sequence * 37 + index * 11) % 254) + 1;
          }
          sealedEnvelopes.push(new Uint8Array(sealed));
          envelopes.set(sealed.join(","), key);
          queueMicrotask(() => {
            base.send({ id: message.id, scope: message.scope, sealed });
          });
          return;
        }
        if ("open" in message) {
          const request = message.open as { factorId: string; sealed: Uint8Array };
          const key = envelopes.get(request.sealed.join(","));
          queueMicrotask(() => {
            base.send(
              key === undefined
                ? { id: message.id, scope: message.scope, failed: "factor-invalidated" }
                : { id: message.id, scope: message.scope, key: new Uint8Array(key) },
            );
          });
        }
      },
    };
    h.deliverInit({ t: "init", dir: tempDir(), idleMinutes: 15, deviceFactor: "safeStorage" }, [
      h.port,
      control,
    ]);
    const wallet = await connect(h, undefined, "desktop");
    await expect(wallet.vault.unlock()).rejects.toSatisfy(
      (error) => error instanceof Error && "code" in error && error.code === "invalid-input",
    );
    await expect(wallet.wallets.importMnemonic({ mnemonic: M1 })).rejects.toSatisfy(
      (error) => error instanceof Error && "code" in error && error.code === "invalid-input",
    );
    const { walletId } = await wallet.wallets.importMnemonic({
      mnemonic: M1,
      factor: { kind: "password", password: PASSWORD },
    });
    expect(walletId).toHaveLength(16);
    expect(requests).toStrictEqual([]);
    expect(wallet.getSnapshot().factors.map((factor) => factor.kind)).toStrictEqual(["password"]);
    expect(wallet.getSnapshot().appLock).toBe(true);

    await wallet.vault.setAppLock(false, { kind: "password", password: PASSWORD });
    expect(requests).toHaveLength(1);
    expect(wallet.getSnapshot().factors.map((factor) => factor.kind)).toStrictEqual([
      "password",
      "device",
    ]);
    expect(wallet.getSnapshot().appLock).toBe(false);
    expect(plaintextKeys).toHaveLength(1);
    expect(sealedEnvelopes).toHaveLength(1);

    const contains = (needle: Uint8Array): boolean => {
      const outerFrame = h.posted().some((frame) => {
        const outer = new Uint8Array(frame);
        for (let index = 0; index + needle.length <= outer.length; index += 1) {
          if (needle.every((byte, offset) => outer[index + offset] === byte)) {
            return true;
          }
        }
        return false;
      });
      return outerFrame;
    };
    const ciphertext = must(sealedEnvelopes[0], "sealed device envelope");
    const encodedCiphertext = new TextEncoder().encode(base64urlnopad.encode(ciphertext));
    expect(h.posted().some((frame) => new Uint8Array(frame).some((byte) => byte !== 0))).toBe(true);
    expect(contains(must(plaintextKeys[0], "device wrapping key"))).toBe(false);
    expect(contains(ciphertext)).toBe(false);
    expect(contains(encodedCiphertext)).toBe(false);

    await wallet.vault.lock();
    await wallet.vault.unlock({ kind: "device" });
    expect(requests).toHaveLength(2);
    expect(wallet.getSnapshot().vault.status).toBe("unlocked");

    await wallet.vault.setAppLock(true, { kind: "password", password: PASSWORD });
    expect(requests).toHaveLength(2);
    expect(wallet.getSnapshot().factors.map((factor) => factor.kind)).toStrictEqual(["password"]);
    await wallet.vault.lock();
    await expect(wallet.vault.unlock({ kind: "device" })).rejects.toSatisfy(
      (error) => error instanceof Error && "code" in error && error.code === "not-found",
    );
    await wallet.vault.unlock({ kind: "password", password: PASSWORD });
    expect(wallet.getSnapshot().vault.status).toBe("unlocked");
    expect(contains(must(plaintextKeys[0], "device wrapping key"))).toBe(false);
    expect(contains(ciphertext)).toBe(false);
    expect(contains(encodedCiphertext)).toBe(false);
    await wallet.destroy();
  });

  it("unlocks with the device factor after a cancelled attempt", async () => {
    const h = kernelHarness();
    const base = privatePort();
    const envelopes = new Map<string, Uint8Array>();
    const held: Array<() => void> = [];
    let holdOpens = true;
    let openArrived: (() => void) | undefined;
    const control: MessagePortLike = {
      ...base.port,
      postMessage: (message) => {
        base.port.postMessage(message, "*");
        if (
          typeof message !== "object" ||
          message === null ||
          Array.isArray(message) ||
          !("id" in message) ||
          typeof message.id !== "number" ||
          !("scope" in message) ||
          typeof message.scope !== "number"
        ) {
          return;
        }
        if ("seal" in message) {
          const request = message.seal as { factorId: string; key: Uint8Array };
          const key = new Uint8Array(request.key);
          const sealed = new Uint8Array(96).fill(7);
          envelopes.set(sealed.join(","), key);
          queueMicrotask(() => {
            base.send({ id: message.id, scope: message.scope, sealed });
          });
          return;
        }
        if ("open" in message) {
          const request = message.open as { factorId: string; sealed: Uint8Array };
          const key = envelopes.get(request.sealed.join(","));
          openArrived?.();
          const answer = (): void => {
            base.send(
              key === undefined
                ? { id: message.id, scope: message.scope, failed: "factor-invalidated" }
                : { id: message.id, scope: message.scope, key: new Uint8Array(key) },
            );
          };
          if (holdOpens) {
            held.push(answer);
          } else {
            queueMicrotask(answer);
          }
        }
      },
    };
    h.deliverInit({ t: "init", dir: tempDir(), idleMinutes: 15, deviceFactor: "safeStorage" }, [
      h.port,
      control,
    ]);
    const wallet = await connect(h, undefined, "desktop");
    await wallet.wallets.importMnemonic({
      mnemonic: M1,
      factor: { kind: "password", password: PASSWORD },
    });
    await wallet.vault.setAppLock(false, { kind: "password", password: PASSWORD });
    await wallet.vault.lock();

    // The open reply is held at the OS: the cancel must land while the operation is in flight.
    const arrived = new Promise<void>((resolve) => {
      openArrived = resolve;
    });
    const raced = wallet.vault
      .unlock({ kind: "device" })
      .then(() => "ok")
      .catch((error: unknown) =>
        error instanceof Error && "code" in error ? String(error.code) : "?",
      );
    await arrived;
    base.send("cancel");
    const racedOutcome = await raced;
    for (const answer of held.splice(0)) {
      answer();
    }
    holdOpens = false;

    // A fresh unlock after the cancellation is a new operation: it must open normally.
    const fresh = await wallet.vault
      .unlock({ kind: "device" })
      .then(() => "ok")
      .catch((error: unknown) =>
        error instanceof Error && "code" in error ? String(error.code) : "?",
      );
    expect(["cancelled", "unavailable"]).toContain(racedOutcome);
    expect(fresh).toBe("ok");
    await wallet.destroy();
  });

  it("authorizes each concurrent data key read without a confirmation conflict", async () => {
    const h = kernelHarness();
    const control = privatePort();
    const again = privatePort();
    const deliveries = [control.port.postMessage, again.port.postMessage];
    const port: MessagePortLike = {
      ...control.port,
      postMessage: (message) => must(deliveries.shift(), "purpose decision")(message),
    };
    const methods = { status: "allow", "wallet.importMnemonic": "allow", "dataKeys.get": "allow" };
    h.deliverInit(
      { t: "init", dir: tempDir(), idleMinutes: 15, commands: { locale: "en", methods } },
      [h.port, port],
    );
    const wallet = await connect(h);
    await wallet.wallets.importMnemonic({
      mnemonic: M1,
      factor: { kind: "password", password: PASSWORD },
    });
    const first = wallet.dataKeys.get("allowed");
    await expect(control.next).resolves.toStrictEqual({
      id: 1,
      scope: 0,
      prompt: { purpose: "allowed" },
    });
    const second = wallet.dataKeys.get("allowed");
    await Promise.resolve();
    control.send({ id: 1, scope: 0, result: "approved" });
    await expect(Promise.race([again.next, second])).resolves.toStrictEqual({
      id: 2,
      scope: 0,
      prompt: { purpose: "allowed" },
    });
    control.send({ id: 2, scope: 0, result: "approved" });
    const [a, b] = await Promise.all([first, second]);
    expect(a.every((byte, index) => byte === b[index])).toBe(true);
    a.fill(0);
    b.fill(0);
    await wallet.destroy();
  });

  it("enforces the installed policy before effects on every port", async () => {
    const dir = tempDir();
    const wallet = await openWallet(dir);
    await wallet.wallets.importMnemonic({
      mnemonic: M1,
      factor: { kind: "password", password: PASSWORD },
    });
    await wallet.destroy();
    const vault = join(dir, "vault.cbor");
    const before = readFileSync(vault);
    const methods = { status: "allow", "vault.reset": "confirm", "wallet.exportMnemonic": "allow" };
    const reset = () => encodeFrame({ v: 3, id: 7, method: "vault.reset", params: null });
    const attempt = async (result: string, expected: Record<string, unknown>): Promise<void> => {
      const h = kernelHarness();
      const control = privatePort();
      h.deliverInit(
        {
          t: "init",
          dir,
          idleMinutes: 15,
          isolatedExports: true,
          commands: { locale: "en", methods },
        },
        [h.port, control.port],
      );
      h.inbound(encodeFrame({ v: 3, id: 1, method: "keys.list", params: null }));
      h.inbound(
        encodeFrame({
          v: 3,
          id: 2,
          method: "wallet.exportMnemonic",
          params: {
            walletId: "1234567890abcdef",
            verify: { kind: "password", password: new Uint8Array([1]) },
          },
        }),
      );
      h.inbound(encodeFrame({ v: 3, id: 3, method: "status", params: null }));
      h.inbound(reset());
      const request = await control.next;
      expect(request).toStrictEqual({
        id: 1,
        scope: 0,
        prompt: {
          method: "vault.reset",
          title: "Reset wallet",
          detail: expect.stringContaining("erase"),
        },
      });
      h.inbound(encodeFrame({ v: 3, id: 1, scope: 0, result: "approved" }));
      h.inbound(reset());
      expect(readFileSync(vault)).toStrictEqual(before);
      control.send({ id: 1, scope: 0, result });
      control.send({ id: 1, scope: 0, result: "approved" });
      await h.sent((m) => m["id"] === 7, 2);
      const replies = h.posted().map((frame) => decodeFrame(frame));
      for (const id of [1, 2]) {
        expect(replies).toContainEqual({ v: 3, id, err: { code: "unsupported" } });
      }
      expect(replies).toContainEqual(expect.objectContaining({ id: 3, ok: expect.anything() }));
      expect(replies).toContainEqual({ v: 3, id: 7, err: { code: "conflict" } });
      expect(replies).toContainEqual({
        v: 3,
        id: 7,
        ...expected,
      });
      expect(replies).toContainEqual({ v: 3, event: "ceremony", active: true });
      expect(replies).toContainEqual({ v: 3, event: "ceremony", active: false });
      expect(control.messages).toHaveLength(1);
    };
    await attempt("cancelled", { err: { code: "cancelled" } });
    await attempt("invalid", { err: { code: "unavailable" } });
    expect(readFileSync(vault)).toStrictEqual(before);
    await attempt("approved", { ok: null });
    const fresh = await openWallet(dir);
    expect(fresh.getSnapshot().vault.status).toBe("uninitialized");
    await fresh.destroy();
  });

  it("invalidates queued and pending resets when their scope ends", async () => {
    const h = kernelHarness();
    const control = privatePort();
    const methods = { "vault.reset": "confirm" };
    h.deliverInit(
      { t: "init", dir: tempDir(), idleMinutes: 15, commands: { locale: "en", methods } },
      [h.port, control.port],
    );
    const reset = () =>
      h.inbound(encodeFrame({ v: 3, id: 1, method: "vault.reset", params: null }));
    reset();
    control.send("cancel");
    reset();
    await expect(control.next).resolves.toMatchObject({ id: 1, scope: 1 });
    const cancelled = { v: 3, id: 1, err: { code: "cancelled" } };
    expect(h.posted().map((frame) => decodeFrame(frame))).toContainEqual(cancelled);
    h.disconnect();
    control.send({ id: 1, scope: 1, result: "approved" });
    await h.sent((m) => m["id"] === 1, 2);
    expect(decodeFrame(must(h.posted().at(-1), "last response"))).toStrictEqual(cancelled);
    expect(control.messages).toContainEqual({ abort: 1 });
  });

  it("keeps private work off the renderer port and expires it with the session", async () => {
    const h = kernelHarness();
    const wallet = await openWallet(tempDir(), h);
    const factor = { kind: "password", password: PASSWORD } as const;
    const target = { kind: "phrase", walletId: "1234567890abcdef" };
    const locked = privatePort();
    h.deliverInit(target, [locked.port]);
    await expect(locked.next).resolves.toBe("locked");
    const { walletId } = await wallet.wallets.importMnemonic({ mnemonic: M1, factor });
    const missing = privatePort();
    h.deliverInit(target, [missing.port]);
    await expect(missing.next).resolves.toBe("not-found");
    const phrase = { kind: "phrase", walletId };
    const control = privatePort();
    h.deliverInit(phrase, [control.port]);
    await expect(control.next).resolves.toStrictEqual({ label: walletId });
    const display = privatePort();
    control.send("display", [display.port]);
    await expect(nostr(wallet).discover(walletId, 0, 1)).resolves.toHaveLength(1);
    const start = h.posted().length;
    const password = new TextEncoder().encode(PASSWORD);
    display.send(password);
    const parse = METHODS["wallet.exportMnemonic"].result;
    const result = parse(await display.next);
    const matches = new TextDecoder().decode(result.mnemonic) === M1;
    expect(matches).toBe(true);
    result.mnemonic.fill(0);
    expect(password.every((n) => n === 0)).toBe(true);
    const sent = parse(display.messages[0]);
    expect(sent.mnemonic.every((n) => n === 0)).toBe(true);
    expect(h.posted().slice(start)).toHaveLength(0);
    expect(control.messages).toStrictEqual([{ label: walletId }]);
    display.send(new TextEncoder().encode(PASSWORD));
    await nostr(wallet).discover(walletId, 0, 1);
    expect(display.messages).toHaveLength(1);
    const aborted = privatePort();
    h.deliverInit(phrase, [aborted.port]);
    await expect(aborted.next).resolves.toStrictEqual({ label: walletId });
    const abandoned = privatePort();
    aborted.send("display", [abandoned.port]);
    // The next parent message can beat the close event on the prior control port.
    const overlap = privatePort();
    h.deliverInit(phrase, [overlap.port]);
    await expect(overlap.next).resolves.toBe("conflict");
    aborted.disconnect();
    abandoned.send(new TextEncoder().encode(PASSWORD));
    const pending = privatePort();
    h.deliverInit(phrase, [pending.port]);
    await expect(pending.next).resolves.toStrictEqual({ label: walletId });
    const late = privatePort();
    pending.send("display", [late.port]);
    await wallet.vault.reset();
    late.send(new TextEncoder().encode(PASSWORD));
    await wallet.wallets.importMnemonic({ mnemonic: M2, factor });
    expect(pending.messages).toStrictEqual([{ label: walletId }, "cancelled"]);
    expect(late.messages).toHaveLength(0);
    expect(abandoned.messages).toHaveLength(0);
    await wallet.destroy();
  });

  it("ends a receive quiz on a wrong password without revealing or proving", async () => {
    const h = kernelHarness();
    const wallet = await openWallet(tempDir(), h);
    const factor = { kind: "password", password: PASSWORD } as const;
    const { walletId } = await wallet.wallets.importMnemonic({ mnemonic: QUIZ_MNEMONIC, factor });
    const target = { kind: "receiveQuiz", walletId } as const;
    const control = privatePort();
    h.deliverInit(target, [control.port]);
    await expect(control.next).resolves.toStrictEqual({ label: walletId });
    const display = privatePort();
    control.send("display", [display.port]);
    const wrong = new TextEncoder().encode("incorrect password");
    display.send(wrong);
    await nostr(wallet).discover(walletId, 0, 1);
    expect(control.messages).toStrictEqual([{ label: walletId }, "wrong-password"]);
    expect(display.messages).toHaveLength(0);
    expect(wrong.every((n) => n === 0)).toBe(true);
    const replacement = privatePort();
    h.deliverInit(target, [replacement.port]);
    await expect(replacement.next).resolves.toStrictEqual({ label: walletId });
    await wallet.destroy();
  });

  it("rejects a receive quiz for a slip39 wallet before any password", async () => {
    const h = kernelHarness();
    const wallet = await openWallet(tempDir(), h);
    // A desktop kernel creates no passkey wallets; slip39 is the reachable origin without mnemonic
    // words. Official vector 1 ("valid mnemonic without sharing"): one 1-of-1 share.
    const importer = wallet.wallets.importSlip39();
    await importer.add(
      "duckling enlarge academic academic agency result length solution fridge kidney coal piece deal husband erode duke ajar critical decision keyboard",
    );
    const created = await importer.finish({ factor: { kind: "password", password: PASSWORD } });
    const control = privatePort();
    h.deliverInit({ kind: "receiveQuiz", walletId: created.walletId }, [control.port]);
    await expect(control.next).resolves.toBe("unsupported");
    await wallet.destroy();
  });

  it("keeps receive quiz secrets off the renderer port and out of backup metadata", async () => {
    const h = kernelHarness();
    const dir = tempDir();
    const wallet = await openWallet(dir, h);
    const factor = { kind: "password", password: PASSWORD } as const;
    const created = await wallet.wallets.importMnemonic({ mnemonic: QUIZ_MNEMONIC, factor });
    const { walletId } = created;
    const target = { kind: "receiveQuiz", walletId };
    const encoder = new TextEncoder();

    const openQuiz = async (): Promise<{
      readonly control: ReturnType<typeof privatePort>;
      readonly display: ReturnType<typeof privatePort>;
    }> => {
      const control = privatePort();
      h.deliverInit(target, [control.port]);
      await expect(control.next).resolves.toStrictEqual({ label: walletId });
      const display = privatePort();
      control.send("display", [display.port]);
      return { control, display };
    };
    const malformed = await openQuiz();
    malformed.display.send(encoder.encode(PASSWORD));
    const malformedChallenge = challengeOf(await malformed.display.next);
    malformedChallenge.mnemonic.fill(0);
    malformed.display.send("not quiz answers");
    expect(malformed.control.messages).toStrictEqual([{ label: walletId }, "invalid-input"]);
    expect(malformed.display.messages).toHaveLength(1);

    const oversized = await openQuiz();
    oversized.display.send(encoder.encode(PASSWORD));
    const oversizedChallenge = challengeOf(await oversized.display.next);
    oversizedChallenge.mnemonic.fill(0);
    const long = new Uint8Array(65).fill(97);
    const oversizedAnswers = [long, encoder.encode("x"), encoder.encode("x")] as const;
    oversized.display.send(oversizedAnswers);
    expect(oversized.control.messages).toStrictEqual([{ label: walletId }, "invalid-input"]);
    expect(oversized.display.messages).toHaveLength(1);
    expect(oversizedAnswers.flatMap((answer) => [...answer]).every((n) => n === 0)).toBe(true);

    const { control, display } = await openQuiz();
    await nostr(wallet).discover(walletId, 0, 1);
    const vaultBefore = readFileSync(join(dir, "vault.cbor"));
    const start = h.posted().length;
    const password = encoder.encode(PASSWORD);
    display.send(password);
    const challenge = challengeOf(await display.next);
    expect(password.every((n) => n === 0)).toBe(true);
    const text = new TextDecoder().decode(challenge.mnemonic);
    expect(text).toBe(QUIZ_MNEMONIC);
    const words = text.split(" ");
    for (const position of challenge.positions) {
      expect(position).toBeGreaterThanOrEqual(0);
      expect(position).toBeLessThan(words.length);
    }
    const [sent] = display.messages;
    expect(originalMnemonic(sent).every((n) => n === 0)).toBe(true);

    expect(new Set(words).size).toBe(words.length);
    const exact = (slot: 0 | 1 | 2): Uint8Array =>
      encoder.encode(wordAt(words, must(challenge.positions[slot], "quiz position")));
    let retries = 0;
    const expectRetry = (attempt: QuizAnswers): void => {
      display.send(attempt);
      retries++;
      expect(display.messages).toHaveLength(1 + retries);
      expect(display.messages[retries]).toBe("retry");
      expect(attempt.flatMap((answer) => [...answer]).every((n) => n === 0)).toBe(true);
      expect(control.messages).toStrictEqual([{ label: walletId }]);
    };
    const wrongAttempts: ReadonlyArray<() => QuizAnswers> = [
      () => [encoder.encode("notaword"), exact(1), exact(2)],
      () => [exact(0), encoder.encode("notaword"), exact(2)],
      () => [exact(0), exact(1), encoder.encode("notaword")],
    ];
    for (const attempt of wrongAttempts) {
      expectRetry(attempt());
    }
    expectRetry([exact(1), exact(0), exact(2)]);

    const correct = [
      encoder.encode(`  ${wordAt(words, challenge.positions[0]).toUpperCase()}  `),
      encoder.encode(` ${wordAt(words, challenge.positions[1])} `),
      encoder.encode(wordAt(words, challenge.positions[2]).toUpperCase()),
    ] as const;
    display.send(correct);
    expect(control.messages).toStrictEqual([{ label: walletId }, "proven"]);
    expect(correct.flatMap((answer) => [...answer]).every((n) => n === 0)).toBe(true);
    expect(display.messages).toHaveLength(5);
    expect(h.posted().slice(start)).toHaveLength(0);
    expect(readFileSync(join(dir, "vault.cbor"))).toStrictEqual(vaultBefore);
    challenge.mnemonic.fill(0);
    await wallet.destroy();
  });

  it("a restored old vault image is refused as integrity on a fresh kernel", async () => {
    const dir = tempDir();
    const vaultPath = join(dir, "vault.cbor");

    const wallet = await openWallet(dir);
    await wallet.wallets.importMnemonic({
      mnemonic: M1,
      factor: { kind: "password", password: PASSWORD },
    });
    const firstImage = readFileSync(vaultPath);
    writeFileSync(join(dir, "vault-copy.cbor"), firstImage);

    // A second content commit bumps the revision and the anchor floor follows.
    await wallet.wallets.importMnemonic({ mnemonic: M2 });
    expect(readFileSync(vaultPath)).not.toStrictEqual(firstImage);

    // Roll the vault file back behind the anchor and boot a fresh kernel on the same dir.
    copyFileSync(join(dir, "vault-copy.cbor"), vaultPath);
    const wallet2 = await openWallet(dir);
    await expect(wallet2.vault.unlock({ kind: "password", password: PASSWORD })).rejects.toThrow(
      expect.objectContaining({ code: "integrity" }) as unknown,
    );
  }, 60_000);
});

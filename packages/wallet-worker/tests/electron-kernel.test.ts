import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, afterEach } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { connectKernel, spawnFrameHost } from "@qntx/wallet/host";
import type { FramePipe } from "@qntx/wallet/host";
import { encodeFrame, decodeFrame, UNATTRIBUTED_ID } from "@qntx/wallet/protocol";

import { startElectronKernel } from "../src/worker/electron-kernel.ts";
import type { MessagePortLike, ParentPortLike } from "../src/worker/electron-kernel.ts";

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
  const port: MessagePortLike = {
    postMessage: (message) => {
      // The transport copies (structured clone); the kernel wipes the original right after
      // postMessage returns, so the copy is what the host and this recording keep.
      const copy = structuredClone(message) as ArrayBuffer;
      const decoded = decodeFrame(copy) as Record<string, unknown>;
      if (options?.refuse?.(decoded) === true) {
        throw new Error("transport refused the frame");
      }
      frames.push(copy);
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
    await Promise.all(
      [0, 1].map(async () => {
        const h = kernelHarness();
        h.deliverInit({ t: "init", idleMinutes: 15, dir, isolatedExports: true }, [h.port]);
        const methods = [
          "wallet.exportMnemonic",
          "nostr.exportKey",
          "keys.export",
          "chain.exportAccount",
        ];
        for (const [id, method] of methods.entries()) {
          h.inbound(encodeFrame({ v: 3, id, method, params: null }));
        }
        h.inbound(statusFrame(4));
        await h.sent((message) => message["id"] === 4);
        const replies = h.posted().map((frame) => decodeFrame(frame));
        for (const id of methods.keys()) {
          expect(replies).toContainEqual({ v: 3, id, err: { code: "unsupported" } });
        }
        expect(replies).toContainEqual(expect.objectContaining({ id: 4, ok: expect.anything() }));
      }),
    );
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
        // oxlint-disable-next-line vitest/no-conditional-in-test -- the refusal must latch once, on the first response the kernel posts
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

describe("electron kernel vault — anchor rollback floor", () => {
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

  async function openWallet(dir: string) {
    const h = kernelHarness();
    h.deliverInit(INIT(dir), [h.port]);
    const wallet = await connectKernel({
      factors: "software",
      spawn: () => spawnFrameHost(h.hostPipe),
      passkey: PASSKEY,
      verifyEvent,
      ceremony: undefined,
      setTimer: (delayMs, fn) => {
        const timer = setTimeout(fn, delayMs);
        return () => {
          clearTimeout(timer);
        };
      },
    });
    return wallet;
  }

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

/**
 * Read-ordered cancellation: a cancellation frame in the command stream unwinds exactly the
 * operations admitted before it — the in-flight one, and kernel-queued ones, whose capture bound
 * the old generation at read time — and never a fresh operation admitted after it. Regression
 * coverage for the production race where a host cancellation that travels outside the command
 * stream arrives after the fresh operation it must not kill.
 */
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { CANCEL_METHOD, PROTOCOL_VERSION, UNATTRIBUTED_ID } from "@qntx/wallet/protocol";

import { KernelError } from "../src/errors.ts";
import { createHarness } from "./harness.ts";
import type { Harness, KernelResponse } from "./harness.ts";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "correct horse battery staple";
const DEVICE = { kind: "device" } as const;

const password = (text = PASSWORD): { kind: "password"; password: Uint8Array } => ({
  kind: "password",
  password: utf8ToBytes(text),
});

function ok(response: KernelResponse): Record<string, unknown> {
  if ("err" in response) {
    throw new Error(`unexpected kernel error: ${response.err.code}`);
  }
  return response.ok as Record<string, unknown>;
}

function errCode(response: KernelResponse): string {
  if ("err" in response) {
    return response.err.code;
  }
  throw new Error("unexpected kernel success");
}

/** A device store whose open can be held, with generation-capture cancellation semantics. */
function hangingDevice(): {
  readonly store: {
    readonly cancel: () => void;
    readonly capture: () => () => void;
    readonly seal: (id: string, key: Uint8Array) => Promise<Uint8Array>;
    readonly open: (id: string, sealed: Uint8Array) => Promise<Uint8Array>;
  };
  readonly holdOpen: () => void;
  readonly pendingOpens: () => number;
  readonly cancelCalls: () => number;
  readonly openAttempts: () => number;
} {
  let generation = 0;
  let cancels = 0;
  let attempts = 0;
  let hold = false;
  const envelopes = new Map<string, Uint8Array>();
  let sequence = 0;
  const pending: Array<{
    readonly reject: (error: Error) => void;
    readonly resolve: (key: Uint8Array) => void;
  }> = [];
  return {
    holdOpen: () => {
      hold = true;
    },
    pendingOpens: () => pending.length,
    cancelCalls: () => cancels,
    openAttempts: () => attempts,
    store: {
      cancel: () => {
        cancels += 1;
        generation += 1;
        for (const entry of pending.splice(0)) {
          entry.reject(new KernelError("unavailable", "scripted device cancellation"));
        }
      },
      capture: () => {
        const admitted = generation;
        return () => {
          if (admitted !== generation) {
            throw new KernelError("cancelled", "scripted device cancellation");
          }
        };
      },
      seal: async (_id, key) => {
        await Promise.resolve();
        sequence += 1;
        const sealed = new Uint8Array([0xde, sequence]);
        envelopes.set(JSON.stringify([...sealed]), new Uint8Array(key));
        return sealed;
      },
      open: async (_id, sealed) => {
        attempts += 1;
        const key = envelopes.get(JSON.stringify([...sealed]));
        if (key === undefined) {
          return Promise.reject(new KernelError("factor-invalidated", "unknown envelope"));
        }
        if (!hold) {
          return Promise.resolve(new Uint8Array(key));
        }
        hold = false;
        return new Promise<Uint8Array>((resolve, reject) => {
          pending.push({ resolve, reject });
        });
      },
    },
  };
}

/**
 * Enrolls password+device, then restarts the kernel on the same store — the enclave's session dies
 * with the first kernel, so the fresh kernel is exactly the locked production state.
 */
async function establishLockedDeviceVault(
  device: ReturnType<typeof hangingDevice>,
): Promise<Harness> {
  const first = createHarness({ desktop: true, device: device.store });
  await first.settle();
  const res = ok(
    await first.call("wallet.importMnemonic", {
      mnemonic: utf8ToBytes(MNEMONIC),
      factor: password(),
    }),
  );
  const session = res["session"] as string;
  ok(await first.call("vault.setAppLock", { enabled: false, verify: password() }, session));
  const restarted = createHarness({
    desktop: true,
    device: device.store,
    store: first.store,
    anchor: first.anchor,
  });
  await restarted.settle();
  return restarted;
}

async function waitForOpen(device: ReturnType<typeof hangingDevice>): Promise<void> {
  for (let attempt = 0; attempt < 100 && device.pendingOpens() === 0; attempt += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the kernel reaches the OS call asynchronously
    await new Promise((resolve) => {
      setTimeout(resolve, 1);
    });
  }
  if (device.pendingOpens() === 0) {
    throw new Error("the device open never reached the OS");
  }
}

function hasReplyId(value: unknown): boolean {
  return typeof value === "object" && value !== null && "id" in value;
}

describe("read-ordered cancellation", () => {
  it("distinguishes cancellation from malformed requests", async () => {
    const device = hangingDevice();
    const h = createHarness({ desktop: true, device: device.store });
    const cancel = { v: PROTOCOL_VERSION, id: UNATTRIBUTED_ID, method: CANCEL_METHOD };
    const malformed = [
      { ...cancel, v: 2 },
      { ...cancel, id: 41 },
      { ...cancel, params: null },
      { ...cancel, extra: true },
      { ...cancel, id: 42, params: null },
    ];
    for (const frame of malformed) {
      h.hostPort.post(frame, []);
      expect(device.cancelCalls()).toBe(0);
    }
    h.hostPort.post(cancel, []);
    expect(device.cancelCalls()).toBe(1);
    ok(await h.call("status"));
    const replies = h.posted.filter(hasReplyId);
    expect(replies).toStrictEqual([
      ...[0, 41, 0, 0, 42].map((id) => ({ v: 3, id, err: { code: "integrity" } })),
      expect.objectContaining({ id: 1, ok: expect.anything() }),
    ]);
  });

  it("unwinds the in-flight device unlock but never the fresh one admitted after it", async () => {
    const device = hangingDevice();
    const h = await establishLockedDeviceVault(device);

    device.holdOpen();
    const racing = h.call("vault.unlock", { factor: DEVICE });
    await waitForOpen(device);
    expect(device.pendingOpens()).toBe(1);

    // The cancellation is read after the racing unlock — it must unwind exactly that operation.
    h.hostPort.post({ v: PROTOCOL_VERSION, id: UNATTRIBUTED_ID, method: CANCEL_METHOD }, []);
    expect(errCode(await racing)).toBe("unavailable");
    expect(device.cancelCalls()).toBe(1);

    // The fresh unlock is admitted after the cancellation — it must survive and open the vault.
    const { session } = ok(await h.call("vault.unlock", { factor: DEVICE }));
    expect(session).toBeTypeOf("string");
  });

  it("cancels kernel-queued operations read before the frame", async () => {
    const device = hangingDevice();
    const h = await establishLockedDeviceVault(device);

    device.holdOpen();
    const racing = h.call("vault.unlock", { factor: DEVICE });
    await waitForOpen(device);
    expect(device.pendingOpens()).toBe(1);

    // Read while the kernel is busy — this second unlock queues inside the kernel and captures
    // the pre-cancellation generation at read time. It must never start an OS operation.
    const queued = h.call("vault.unlock", { factor: DEVICE });
    h.hostPort.post({ v: PROTOCOL_VERSION, id: UNATTRIBUTED_ID, method: CANCEL_METHOD }, []);
    expect(errCode(await racing)).toBe("unavailable");
    expect(errCode(await queued)).toBe("cancelled");
    expect(device.pendingOpens()).toBe(0);
    // One attempt ever: the racing unlock's. The queued request was read before the
    // cancellation, so its capture already bound the old generation — it unwinds at the
    // admission checkpoint and never initiates an OS operation of its own.
    expect(device.openAttempts()).toBe(1);

    const { session } = ok(await h.call("vault.unlock", { factor: DEVICE }));
    expect(session).toBeTypeOf("string");
  });
});

import { describe, expect, it, vi } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr";
import { createElectronWallet } from "@qntx/wallet-worker/electron";

import { DEVICE_PROBE_MS, waitForDeviceFactor } from "../src/electron/probe.ts";

type FakeEvents = {
  readonly addEventListener: (type: "message", listener: (event: MessageEvent) => void) => void;
  readonly removeEventListener: (type: "message", listener: (event: MessageEvent) => void) => void;
  readonly emit: (data: unknown, source?: unknown) => void;
  readonly listenerCount: () => number;
};

function fakeEvents(): FakeEvents {
  const listeners = new Set<(event: MessageEvent) => void>();
  const fake: FakeEvents = {
    addEventListener: (type, listener) => {
      if (type === "message") {
        listeners.add(listener);
      }
    },
    removeEventListener: (type, listener) => {
      if (type === "message") {
        listeners.delete(listener);
      }
    },
    emit: (data, source) => {
      for (const listener of listeners) {
        listener({ data, source: source ?? fake } as MessageEvent);
      }
    },
    listenerCount: () => listeners.size,
  };
  return fake;
}

function manualTimer(): {
  readonly setTimer: (delayMs: number, fn: () => void) => () => void;
  readonly advance: (ms: number) => void;
} {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  return {
    setTimer: (delayMs, fn) => {
      const timer = { at: now + delayMs, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    advance: (ms) => {
      now += ms;
      for (const timer of timers) {
        if (!timer.cancelled && timer.at <= now) {
          timer.cancelled = true;
          timer.fn();
        }
      }
    },
  };
}

async function settled(promise: Promise<boolean>): Promise<boolean | "pending"> {
  return Promise.race([
    promise,
    Promise.resolve("pending" as const).then(async (value) => {
      await Promise.resolve();
      return value;
    }),
  ]);
}

const reply = (id: number, available: boolean): unknown => ({
  t: "qntx-wallet:device",
  id,
  available,
});

describe("device capability probe", () => {
  it("retires probes with their requesting generation", async () => {
    const events = fakeEvents();
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", new EventTarget());
    vi.stubGlobal("qntxWalletKernel", true);
    vi.stubGlobal("addEventListener", events.addEventListener);
    vi.stubGlobal("removeEventListener", events.removeEventListener);
    vi.stubGlobal(
      "postMessage",
      vi
        .fn()
        .mockImplementationOnce(
          (message: { id: number }, _origin: string, ports: MessagePort[]) => {
            ports[0]?.close();
            queueMicrotask(() => {
              events.emit(
                { t: "qntx-wallet:exit", id: message.id, reason: "unavailable" },
                globalThis,
              );
            });
          },
        ),
    );
    try {
      const pending = createElectronWallet({
        passkey: {
          rpId: "harness.test",
          rpName: "Harness",
          walletSalt: "wallet",
          vaultSalt: "vault",
          backupSalt: "backup",
        },
        verifyEvent,
        autoLock: { platform: "web", idleMinutes: 15 },
      });
      await expect(pending).rejects.toMatchObject({ code: "unavailable" });
      expect(events.listenerCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("accepts a probe answer that arrives after a three-second initialization", async () => {
    const events = fakeEvents();
    const timer = manualTimer();
    const probe = waitForDeviceFactor(7, events, new AbortController().signal, timer.setTimer);
    timer.advance(2000);
    await expect(settled(probe)).resolves.toBe("pending");
    timer.advance(1000);
    events.emit(reply(7, true));
    await expect(probe).resolves.toBe(true);
    expect(events.listenerCount()).toBe(0);
  });

  it("refuses the probe after thirty seconds without an answer", async () => {
    const events = fakeEvents();
    const timer = manualTimer();
    const probe = waitForDeviceFactor(7, events, new AbortController().signal, timer.setTimer);
    timer.advance(DEVICE_PROBE_MS - 1);
    await expect(settled(probe)).resolves.toBe("pending");
    timer.advance(1);
    await expect(probe).resolves.toBe(false);
    expect(events.listenerCount()).toBe(0);
  });

  it("ignores answers for a stale generation and foreign sources", async () => {
    const events = fakeEvents();
    const timer = manualTimer();
    const probe = waitForDeviceFactor(7, events, new AbortController().signal, timer.setTimer);
    events.emit(reply(6, false));
    events.emit(reply(8, true));
    events.emit(reply(7, false), { foreign: true });
    events.emit({ t: "qntx-wallet:device", id: 7 });
    events.emit({ t: "qntx-wallet:device", id: 7, available: true, extra: 1 });
    events.emit({ t: "qntx-wallet:device", id: 7, available: "true" });
    timer.advance(5000);
    await expect(settled(probe)).resolves.toBe("pending");
    events.emit(reply(7, true));
    await expect(probe).resolves.toBe(true);
  });

  it("reports an explicit unavailable answer as false", async () => {
    const events = fakeEvents();
    const timer = manualTimer();
    const probe = waitForDeviceFactor(7, events, new AbortController().signal, timer.setTimer);
    events.emit(reply(7, false));
    await expect(probe).resolves.toBe(false);
  });
});

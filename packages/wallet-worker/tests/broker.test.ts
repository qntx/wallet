import { describe, expect, it } from "vite-plus/test";

import { createBroker } from "../src/electron/broker.ts";
import type { BrokerDeps, Contents, KernelProcess, SenderFrame } from "../src/electron/broker.ts";

const ORIGIN = "app://wallet";
const DIR = "/tmp/qntx-wallet-test";

type FakeKernel = KernelProcess & {
  readonly killed: () => boolean;
  readonly messages: () => Array<{ message: unknown; transfer: ReadonlyArray<unknown> }>;
  readonly crash: () => void;
};

type World = {
  readonly broker: ReturnType<typeof createBroker>;
  readonly kernels: FakeKernel[];
  readonly sent: Array<{ frame: SenderFrame; channel: string; message: unknown }>;
  readonly timerFire: () => void;
  readonly timerPending: () => boolean;
  contents: (id: number, destroyed?: boolean) => Contents;
  frame: (origin?: string, top?: "self" | "other") => SenderFrame;
};

function world(overrides: Partial<BrokerDeps> = {}): World {
  const kernels: FakeKernel[] = [];
  const sent: Array<{ frame: SenderFrame; channel: string; message: unknown }> = [];
  let timerFn: (() => void) | undefined;
  const deps: BrokerDeps = {
    origin: ORIGIN,
    dir: DIR,
    fork: () => {
      let killed = false;
      const exitCbs: Array<() => void> = [];
      const messages: Array<{ message: unknown; transfer: ReadonlyArray<unknown> }> = [];
      const kernel: FakeKernel = {
        postMessage: (message, transfer) => {
          messages.push({ message, transfer });
        },
        kill: () => {
          killed = true;
        },
        onExit: (cb) => {
          exitCbs.push(cb);
        },
        killed: () => killed,
        messages: () => [...messages],
        crash: () => {
          for (const cb of exitCbs.splice(0)) {
            cb();
          }
        },
      };
      kernels.push(kernel);
      return kernel;
    },
    hasSingleInstanceLock: () => true,
    setTimer: (_ms, fn) => {
      timerFn = fn;
      return () => {
        timerFn = undefined;
      };
    },
    ...overrides,
  };
  const broker = createBroker(deps);
  return {
    broker,
    kernels,
    sent,
    timerFire: () => {
      const fn = timerFn;
      timerFn = undefined;
      fn?.();
    },
    timerPending: () => timerFn !== undefined,
    contents: (id, destroyed = false) => ({
      id,
      isDestroyed: () => destroyed,
    }),
    frame: (origin = ORIGIN, top = "self") => {
      const frame: SenderFrame = {
        origin,
        top: null,
        send: (channel, message) => {
          sent.push({ frame, channel, message });
        },
      };
      (frame as { top: SenderFrame | null }).top = top === "self" ? frame : { ...frame };
      return frame;
    },
  };
}

function fakePort(): { closed: boolean; close: () => void } {
  return {
    closed: false,
    close() {
      this.closed = true;
    },
  };
}

const REQUEST = { id: 1, idleMinutes: 15 };

function exitsOf(w: World): Array<{ id: unknown; reason: unknown }> {
  return w.sent
    .filter((s) => s.channel === "qntx-wallet:exit")
    .map((s) => s.message as { id: unknown; reason: unknown });
}

describe("createBroker — admission", () => {
  it("accepts a well-formed request from the top frame at the exact origin and forks", () => {
    const w = world();
    const port = fakePort();
    w.broker.onPort(w.contents(1), w.frame(), REQUEST, [port]);
    expect(w.kernels).toHaveLength(1);
    expect(w.kernels[0]!.messages()).toStrictEqual([
      { message: { t: "init", idleMinutes: 15, dir: DIR }, transfer: [port] },
    ]);
  });

  it.each([
    ["the wrong origin", "app://other", "self" as const],
    ["the null origin", "null", "self" as const],
    ["a subframe", "app://harness", "other" as const],
  ])("refuses %s with unavailable and keeps the port open", (_name, origin, top) => {
    const w = world();
    const port = fakePort();
    const frame = w.frame(origin, top);
    w.broker.onPort(w.contents(1), frame, REQUEST, [port]);
    expect(w.kernels).toHaveLength(0);
    // A replied refusal never closes the port — the renderer closes it after consuming the exit.
    expect(port.closed).toBe(false);
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "unavailable" }]);
  });

  it("drops without a reply when the frame is null", () => {
    const w = world();
    const port = fakePort();
    w.broker.onPort(w.contents(1), null, REQUEST, [port]);
    expect(w.kernels).toHaveLength(0);
    expect(port.closed).toBe(true);
    expect(exitsOf(w)).toStrictEqual([]);
  });

  it.each([
    ["an extra key", { ...REQUEST, extra: 1 }, false, [{ id: 1, reason: "unavailable" }]],
    ["a missing idleMinutes", { id: 1 }, false, [{ id: 1, reason: "unavailable" }]],
    ["a bad idleMinutes", { id: 1, idleMinutes: 30 }, false, [{ id: 1, reason: "unavailable" }]],
    ["a negative id", { id: -1, idleMinutes: 15 }, false, [{ id: -1, reason: "unavailable" }]],
    ["a non-integer id", { id: 1.5, idleMinutes: 15 }, false, [{ id: 1.5, reason: "unavailable" }]],
    ["a non-object", "hello", true, []],
  ])(
    "drops the malformed message %s and answers unavailable when the id parses",
    (_name, message, closes, expected) => {
      const w = world();
      const port = fakePort();
      w.broker.onPort(w.contents(1), w.frame(), message, [port]);
      expect(w.kernels).toHaveLength(0);
      expect(port.closed).toBe(closes);
      expect(exitsOf(w)).toStrictEqual(expected);
    },
  );

  it.each([
    ["zero ports", 0],
    ["two ports", 2],
  ])("refuses %s", (_name, count) => {
    const w = world();
    const ports = Array.from({ length: count }, () => fakePort());
    w.broker.onPort(w.contents(1), w.frame(), REQUEST, ports);
    expect(w.kernels).toHaveLength(0);
    for (const port of ports) {
      expect(port.closed).toBe(false);
    }
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "unavailable" }]);
  });

  it("refuses when the app does not hold the single-instance lock", () => {
    const w = world({ hasSingleInstanceLock: () => false });
    const port = fakePort();
    w.broker.onPort(w.contents(1), w.frame(), REQUEST, [port]);
    expect(w.kernels).toHaveLength(0);
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "unavailable" }]);
  });
});

describe("createBroker — one kernel per app", () => {
  it("a second contents is refused while the owner lives", () => {
    const w = world();
    w.broker.onPort(w.contents(1), w.frame(), REQUEST, [fakePort()]);
    const port = fakePort();
    w.broker.onPort(w.contents(2), w.frame(), { id: 2, idleMinutes: 15 }, [port]);
    expect(w.kernels).toHaveLength(1);
    expect(port.closed).toBe(false);
    expect(exitsOf(w)).toStrictEqual([{ id: 2, reason: "unavailable" }]);
  });

  it("the owner respawn kills the live kernel and forks only after its exit", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    const port2 = fakePort();
    w.broker.onPort(c, w.frame(), { id: 2, idleMinutes: 15 }, [port2]);
    expect(w.kernels).toHaveLength(1);
    expect(w.kernels[0]!.killed()).toBe(true);
    w.kernels[0]!.crash();
    expect(w.kernels).toHaveLength(2);
    expect(w.kernels[1]!.messages()[0]?.transfer).toStrictEqual([port2]);
  });

  it("a newer request replaces the queued one, whose port is dropped with crashed", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    const port2 = fakePort();
    const port3 = fakePort();
    w.broker.onPort(c, w.frame(), { id: 2, idleMinutes: 15 }, [port2]);
    w.broker.onPort(c, w.frame(), { id: 3, idleMinutes: 15 }, [port3]);
    expect(port2.closed).toBe(true);
    expect(exitsOf(w)).toStrictEqual([{ id: 2, reason: "crashed" }]);
    w.kernels[0]!.crash();
    expect(w.kernels).toHaveLength(2);
    expect(w.kernels[1]!.messages()[0]?.transfer).toStrictEqual([port3]);
  });

  it("a crash of the live kernel reports crashed to the owner", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.kernels[0]!.crash();
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "crashed" }]);
  });

  it("no crash report when the owner is already destroyed", () => {
    const w = world();
    let destroyed = false;
    const c = { id: 1, isDestroyed: () => destroyed };
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    destroyed = true;
    w.broker.release(c);
    w.kernels[0]!.crash();
    expect(exitsOf(w)).toStrictEqual([]);
  });
});

describe("createBroker — kill message", () => {
  it("kills the live kernel for the owner's matching id", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.onKill(c, { id: 1 });
    expect(w.kernels[0]!.killed()).toBe(true);
  });

  it("ignores a kill from a non-owner, a wrong id, or a malformed message", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.onKill(w.contents(2), { id: 1 });
    w.broker.onKill(c, { id: 99 });
    w.broker.onKill(c, "junk");
    expect(w.kernels[0]!.killed()).toBe(false);
  });
});

describe("createBroker — lockAll", () => {
  it("sends background, kills after 2000 ms and never reports crashed", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.lockAll();
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "background" }]);
    expect(w.kernels[0]!.killed()).toBe(false);
    w.timerFire();
    expect(w.kernels[0]!.killed()).toBe(true);
    w.kernels[0]!.crash();
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "background" }]);
  });

  it("the renderer's own kill beats the timer", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.lockAll();
    w.broker.onKill(c, { id: 1 });
    expect(w.kernels[0]!.killed()).toBe(true);
    w.timerFire();
    w.kernels[0]!.crash();
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "background" }]);
  });

  it("is a no-op without a live kernel", () => {
    const w = world();
    w.broker.lockAll();
    expect(w.timerPending()).toBe(false);
    expect(w.kernels).toHaveLength(0);
  });
});

describe("createBroker — release and killAll", () => {
  it("release(owner) kills the kernel and clears ownership; a new contents may then own", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.release(c);
    expect(w.kernels[0]!.killed()).toBe(true);
    w.kernels[0]!.crash();
    const port = fakePort();
    w.broker.onPort(w.contents(2), w.frame(), { id: 2, idleMinutes: 15 }, [port]);
    expect(w.kernels).toHaveLength(2);
  });

  it("release(non-owner) is ignored", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.release(w.contents(2));
    expect(w.kernels[0]!.killed()).toBe(false);
  });

  it("release drops a queued fork", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.onPort(c, w.frame(), { id: 2, idleMinutes: 15 }, [fakePort()]);
    w.broker.release(c);
    w.kernels[0]!.crash();
    expect(w.kernels).toHaveLength(1);
  });

  it("killAll without a live kernel does not suppress the next kernel's crash report", () => {
    const w = world();
    w.broker.killAll();
    w.broker.onPort(w.contents(1), w.frame(), REQUEST, [fakePort()]);
    w.kernels[0]!.crash();
    expect(exitsOf(w)).toStrictEqual([{ id: 1, reason: "crashed" }]);
  });

  it("killAll kills the kernel, drops the queue and sends nothing", () => {
    const w = world();
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    w.broker.onPort(c, w.frame(), { id: 2, idleMinutes: 15 }, [fakePort()]);
    w.broker.killAll();
    expect(w.kernels[0]!.killed()).toBe(true);
    w.kernels[0]!.crash();
    expect(w.kernels).toHaveLength(1);
    expect(exitsOf(w)).toStrictEqual([]);
  });
});

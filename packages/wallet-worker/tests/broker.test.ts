import { describe, expect, it, vi } from "vite-plus/test";

import { ValidationError } from "@qntx/wallet/protocol";

import { createBroker } from "../src/electron/broker.ts";
import type { BrokerDeps, Contents, KernelProcess, SenderFrame } from "../src/electron/broker.ts";
import type { CommandPolicy, CommandPrompt, ControlPort } from "../src/electron/commands.ts";
import { createSafeStorageDevice } from "../src/electron/device.ts";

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
    channel: controlPair,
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

type QuizConnection = {
  readonly notify: (message: unknown) => void;
  shown: () => void;
  opened: boolean;
  closed: boolean;
};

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

function fakeDevice(available = true) {
  return {
    available: async () => {
      await Promise.resolve();
      return available;
    },
    seal: async () => {
      await Promise.resolve();
      return new Uint8Array([1]);
    },
    open: async () => {
      await Promise.resolve();
      return new Uint8Array(32);
    },
  };
}

describe("createBroker — safeStorage device", () => {
  const deviceMessages = (w: World): unknown[] =>
    w.sent.filter((entry) => entry.channel === "qntx-wallet:device").map((entry) => entry.message);

  const retirements = ["release", "kill", "lock"] as const;
  const timings = ["retired", "queued", "lock queued", "replaced"] as const;
  async function probeTrace(
    stop: (typeof retirements)[number],
    timing: (typeof timings)[number],
  ): Promise<void> {
    const answers: Array<(available: boolean) => void> = [];
    const w = world({
      device: {
        ...fakeDevice(),
        available: async () => new Promise<boolean>((resolve) => answers.push(resolve)),
      },
    });
    const owner = w.contents(1);
    const replacement = w.frame();
    w.broker.onPort(owner, w.frame(), REQUEST, [fakePort()]);
    const [old] = answers;
    const [child] = w.kernels;
    if (old === undefined || child === undefined) {
      throw new Error("missing first fork or probe");
    }
    const retire = {
      release: () => w.broker.release(owner),
      kill: () => w.broker.onKill(owner, { id: 1 }),
      lock: () => w.broker.lockAll(),
    };
    retire[stop]();
    const deliverAt = async (point: typeof timing): Promise<void> => {
      if (timing === point) {
        old(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    await deliverAt("retired");
    w.broker.release(owner);
    w.broker.onPort(w.contents(2), replacement, REQUEST, [fakePort()]);
    expect(answers).toHaveLength(1);
    await deliverAt("queued");
    if (timing === "lock queued") {
      w.broker.lockAll();
      await deliverAt("lock queued");
    }
    child.crash();
    await deliverAt("replaced");
    expect(deviceMessages(w)).toStrictEqual([]);
    expect(w.sent.filter((entry) => entry.frame === replacement)).toStrictEqual([]);
    expect(answers).toHaveLength(2);
    answers[1]?.(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(deviceMessages(w)).toStrictEqual([{ id: 1, available: false }]);
    expect(w.sent.at(-1)?.frame).toBe(replacement);
  }

  it.each(retirements.flatMap((stop) => timings.map((timing) => ({ stop, timing }))))(
    "retires probes with their requesting generation ($stop, $timing)",
    async ({ stop, timing }) => {
      expect.assertions(6);
      await probeTrace(stop, timing);
    },
  );

  it("reports availability for the initial spawn and every respawn", async () => {
    const w = world({ device: fakeDevice(true) });
    const c = w.contents(1);
    w.broker.onPort(c, w.frame(), REQUEST, [fakePort()]);
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    expect(deviceMessages(w)).toStrictEqual([{ id: 1, available: true }]);

    w.broker.onPort(c, w.frame(), { id: 2, idleMinutes: 15 }, [fakePort()]);
    w.kernels[0]?.crash();
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    expect(deviceMessages(w)).toStrictEqual([
      { id: 1, available: true },
      { id: 2, available: true },
    ]);
  });

  it("fails the capability report closed", async () => {
    const plain = world();
    plain.broker.onPort(plain.contents(1), plain.frame(), REQUEST, [fakePort()]);
    const probe = vi.fn<() => Promise<boolean>>().mockRejectedValue(new Error("probe failed"));
    const broken = world({
      device: createSafeStorageDevice(
        {
          isAsyncEncryptionAvailable: probe,
          encryptStringAsync: vi.fn(),
          decryptStringAsync: vi.fn(),
        },
        "darwin",
      ),
    });
    broken.broker.onPort(broken.contents(1), broken.frame(), REQUEST, [fakePort()]);
    const unavailable = world({ device: fakeDevice(false) });
    unavailable.broker.onPort(unavailable.contents(1), unavailable.frame(), REQUEST, [fakePort()]);
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    expect(deviceMessages(plain)).toStrictEqual([{ id: 1, available: false }]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(deviceMessages(broken)).toStrictEqual([{ id: 1, available: false }]);
    expect(deviceMessages(unavailable)).toStrictEqual([{ id: 1, available: false }]);
  });

  it("sends the device init and the private control port", () => {
    const pair = controlPair();
    const w = world({ device: fakeDevice(true), channel: () => pair });
    const port = fakePort();
    w.broker.onPort(w.contents(1), w.frame(), REQUEST, [port]);
    expect(w.kernels[0]?.messages()).toStrictEqual([
      {
        message: {
          t: "init",
          idleMinutes: 15,
          dir: DIR,
          deviceFactor: "safeStorage",
        },
        transfer: [port, pair.port2],
      },
    ]);
  });
});

function controlPair() {
  const answers: unknown[] = [];
  let receive = (_event: { data: unknown }): void => {};
  let close = () => {};
  const port1: ControlPort = {
    on: (_event, listener) => {
      receive = listener;
    },
    once: (_event, listener) => {
      close = listener;
    },
    postMessage: (message) => {
      answers.push(message);
    },
    start() {},
    close() {},
    removeAllListeners() {
      receive = () => {};
      close = () => {};
    },
  };
  return {
    answers,
    port1,
    port2: fakePort(),
    disconnect: () => close(),
    send: (data: unknown) => receive({ data }),
  };
}

it.each([
  { "*": "allow" },
  { "chain.*": "allow" },
  { unknown: "allow" },
  { status: "confirm" },
  { "vault.reset": "deny" },
])("rejects invalid rules before fork %j", (invalid) => {
  const policy: CommandPolicy = {
    methods: { status: "allow" },
    confirm: async () => Promise.resolve(true),
    allowDataKey: () => true,
  };
  Object.assign(policy.methods, invalid);
  expect(() => world({ commands: { policy, locale: "en" }, channel: controlPair })).toThrow(
    ValidationError,
  );
});

const stops = [
  "cancel",
  "restart",
  "release",
  "lock",
  "quit",
  "crash",
  "expiry",
  "disconnect",
  "accept",
  "refuse",
  "error",
] as const;

it("consumes approval once for the originating live request", async () => {
  await Promise.all(stops.map(commandTrace));
});

async function commandTrace(stop: (typeof stops)[number]): Promise<void> {
  let decide = (_accepted: boolean): void => {};
  const answer = new Promise<boolean>((resolve) => {
    decide = resolve;
  });
  const prompts: CommandPrompt[] = [];
  let signal: AbortSignal | undefined;
  const policy = {
    methods: { "vault.setBlindSigning": "confirm", "dataKeys.get": "allow" } as const,
    allowDataKey: (purpose: string): boolean => purpose === "allowed",
    confirm: async (input: CommandPrompt, abort: AbortSignal) => {
      prompts.push(input);
      signal = abort;
      const accepted = await answer;
      if (stop === "error") {
        throw new Error("failed");
      }
      return accepted;
    },
  };
  const first = controlPair();
  const next = controlPair();
  let active = first;
  const w = world({
    commands: { policy, locale: "ja" },
    channel: () => active,
    exports: {
      confirm: async () => Promise.resolve(true),
      connect: () => {
        throw new Error("export must conflict");
      },
    },
  });
  Object.assign(policy.methods, { "vault.setBlindSigning": "allow" });
  policy.confirm = async () => Promise.resolve(true);
  policy.allowDataKey = () => true;
  const owner = w.contents(9);
  const frame = w.frame();
  const fork = () => w.broker.onPort(owner, frame, REQUEST, [fakePort()]);
  fork();
  const init = {
    commands: {
      locale: "ja",
      methods: { "vault.setBlindSigning": "confirm", "dataKeys.get": "allow" },
    },
  };

  first.send({ id: 1, scope: 0, prompt: { purpose: "blocked" } });
  first.send({ id: 2, scope: 0, prompt: { purpose: "allowed" } });
  expect(first.answers.splice(0)).toStrictEqual([
    { id: 1, scope: 0, result: "unsupported" },
    { id: 2, scope: 0, result: "approved" },
  ]);
  const prompt = {
    method: "vault.setBlindSigning",
    title: "Change",
    detail: "Blind signing",
    enabled: true,
  };
  const request = { id: 3, scope: 0, prompt };
  first.send(request);
  expect(prompts).toStrictEqual([{ ...prompt, ownerId: 9 }]);
  first.send({ id: 4, scope: 0, prompt: { ...prompt, enabled: false } });
  expect(first.answers.splice(0)).toStrictEqual([{ id: 4, scope: 0, result: "conflict" }]);
  const exports: unknown[] = [];
  w.broker.onExport(
    owner,
    frame,
    { id: 1, target: { kind: "phrase", walletId: "0123456789abcdef" } },
    { listen() {}, close() {}, postMessage: (message) => exports.push(message) },
  );
  expect(exports).toStrictEqual(["conflict"]);
  // A cancellation never crosses the broker: it rides the kernel stream and returns as an
  // abort. A wrong-id abort matches nothing — the pending confirmation must survive it.
  first.send({ abort: 2 });
  await Promise.resolve();
  expect(signal?.aborted).toBe(false);
  active = next;
  switch (stop) {
    case "cancel":
      // The abort returns on the channel the command is pending on — `active` already points
      // at the replacement channel the other stops use.
      first.send({ abort: 3 });
      break;
    case "restart":
      fork();
      w.kernels[0]?.crash();
      break;
    case "release":
      w.broker.release(owner);
      break;
    case "lock":
      w.broker.lockAll();
      break;
    case "quit":
      w.broker.killAll();
      break;
    case "crash":
      w.kernels[0]?.crash();
      break;
    case "expiry":
      w.timerFire();
      break;
    case "disconnect":
      first.disconnect();
      break;
    case "accept":
    case "refuse":
    case "error":
      break;
  }
  // Control-channel messages are received in a microtask: let the abort land before the
  // confirmation resolves, the order the kernel's cancellation guarantee produces in production.
  await Promise.resolve();
  await Promise.resolve();
  decide(stop !== "refuse");
  await answer;
  await Promise.resolve();
  first.send(request);
  const results = {
    accept: "approved",
    refuse: "cancelled",
    expiry: "cancelled",
    error: "unavailable",
  };
  const expected =
    stop === "disconnect" || stop === "cancel"
      ? []
      : stop === "accept" || stop === "refuse" || stop === "expiry" || stop === "error"
        ? [{ id: 3, scope: 0, result: results[stop] }]
        : ["cancel"];
  expect(first.answers).toStrictEqual(expected);
  expect(signal?.aborted).toBe(stop !== "accept" && stop !== "refuse");
  expect(w.kernels).toHaveLength(stop === "restart" ? 2 : 1);
  for (const kernel of w.kernels) {
    expect(kernel.messages()[0]?.message).toMatchObject(init);
  }
  expect(next.answers).toStrictEqual([]);
  expect(prompts).toHaveLength(1);
}

it("binds one isolated reveal or quiz to its live owner and deadline", async () => {
  expect.hasAssertions();
  for (const kind of ["phrase", "receiveQuiz"] as const) {
    for (const phase of ["checking", "confirming", "verifying", "showing"]) {
      for (const stop of [
        "abort",
        "close",
        "lock",
        "release",
        "quit",
        "restart",
        "crash",
        "expiry",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- each generated trace owns a fresh broker
        await exportTrace(phase, stop, kind);
      }
    }
  }
});

async function exportTrace(
  phase: string,
  stop: string,
  kind: "phrase" | "receiveQuiz",
): Promise<void> {
  let answer = (_accepted: boolean): void => {};
  const consent = new Promise<boolean>((resolve) => {
    answer = resolve;
  });
  let prompts = 0;
  let windows = 0;
  let visible = false;
  let closed = false;
  let ready: (message: unknown) => void = () => {};
  let shown = () => {};
  let dismiss = () => {};
  let cancel = () => {};
  let deadline = () => {};
  let signal: AbortSignal | undefined;
  const w = world({
    setTimer(ms, fire) {
      if (ms === 60_000) {
        deadline = fire;
      }
      return () => {
        if (deadline === fire) {
          deadline = () => {};
        }
      };
    },
    exports: {
      async confirm(_owner, _kind, label, abort) {
        expect(label).toBe(target.walletId);
        prompts++;
        signal = abort;
        return consent;
      },
      connect(_kernel, _target, notify) {
        ready = notify;
        return {
          close: () => {
            closed = true;
            visible = false;
          },
          async open(reveal, close) {
            await Promise.resolve();
            windows++;
            visible = true;
            shown = reveal;
            dismiss = close;
          },
        };
      },
    },
  });
  const owner = w.contents(1);
  const frame = w.frame();
  const target =
    kind === "phrase"
      ? ({ kind: "phrase", walletId: "1234567890abcdef" } as const)
      : ({ kind: "receiveQuiz", walletId: "1234567890abcdef" } as const);
  w.broker.onPort(owner, frame, REQUEST, [fakePort()]);
  expect(w.kernels[0]?.messages()[0]?.message).toMatchObject({ isolatedExports: true });
  const replies: unknown[] = [];
  const request = (sender = owner, source = frame, id = 1): void => {
    w.broker.onExport(
      sender,
      source,
      { id, target },
      {
        postMessage: (result) => replies.push(result),
        listen: (cb) => {
          cancel = cb;
        },
        close() {},
      },
    );
  };
  request(w.contents(2));
  request(owner, w.frame("app://other"));
  request(owner, w.frame(ORIGIN, "other"));
  request(owner, frame, 2);
  expect(replies.splice(0)).toStrictEqual(Array.from({ length: 4 }, () => "unavailable"));
  request();
  const abort = cancel;
  request();
  expect(replies.splice(0)).toStrictEqual(["conflict"]);
  if (phase !== "checking") {
    ready({ label: target.walletId });
  }
  if (phase === "verifying" || phase === "showing") {
    answer(true);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  if (phase === "showing") {
    shown();
  }
  const timeout = deadline;
  if (stop === "abort") {
    abort();
  } else if (stop === "close" && visible) {
    dismiss();
  } else if (stop === "lock") {
    w.broker.lockAll();
  } else if (stop === "release") {
    w.broker.release(owner);
  } else if (stop === "quit") {
    w.broker.killAll();
  } else if (stop === "restart") {
    w.broker.onPort(owner, frame, { ...REQUEST, id: 2 }, [fakePort()]);
  } else if (stop === "crash") {
    w.kernels[0]?.crash();
  } else {
    timeout();
  }
  answer(true);
  ready({ label: target.walletId });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  shown();
  dismiss();
  timeout();
  if (kind === "receiveQuiz") {
    ready("proven");
    ready("proven");
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  expect(prompts).toBe(Number(phase !== "checking"));
  expect(signal?.aborted ?? true).toBe(true);
  expect(windows).toBe(Number(phase === "verifying" || phase === "showing"));
  expect(visible).toBe(false);
  expect(closed).toBe(true);
  expect(replies).toStrictEqual([
    kind === "phrase" && phase === "showing" && (stop === "close" || stop === "expiry")
      ? "shown"
      : "cancelled",
  ]);
}

async function replacementQuizTrace(mode: "switch" | "restart"): Promise<void> {
  const connections: QuizConnection[] = [];
  const w = world({
    setTimer: (_ms, _fire) => () => {},
    exports: {
      async confirm() {
        await Promise.resolve();
        return true;
      },
      connect(_kernel, _target, notify) {
        const connection: QuizConnection = {
          notify,
          shown: () => {},
          opened: false,
          closed: false,
        };
        connections.push(connection);
        return {
          close: () => {
            connection.closed = true;
          },
          async open(reveal) {
            await Promise.resolve();
            connection.opened = true;
            connection.shown = reveal;
          },
        };
      },
    },
  });
  const owner = w.contents(1);
  const frame = w.frame();
  const target = { kind: "receiveQuiz", walletId: "1234567890abcdef" } as const;
  const aborts: Array<() => void> = [];
  const start = (id: number): { readonly results: unknown[]; closes: number } => {
    const port = { results: [] as unknown[], closes: 0 };
    w.broker.onExport(
      owner,
      frame,
      { id, target },
      {
        postMessage: (result) => port.results.push(result),
        listen: (cb) => aborts.push(cb),
        close() {
          port.closes++;
        },
      },
    );
    return port;
  };
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  };
  const openQuiz = async (index: number): Promise<QuizConnection> => {
    const connection = connections[index];
    if (connection === undefined) {
      throw new Error("missing quiz connection");
    }
    connection.notify({ label: target.walletId });
    await flush();
    expect(connection.opened).toBe(true);
    connection.shown();
    return connection;
  };

  w.broker.onPort(owner, frame, REQUEST, [fakePort()]);
  const firstPort = start(1);
  const first = await openQuiz(0);
  if (mode === "switch") {
    const [abort] = aborts;
    if (abort === undefined) {
      throw new Error("missing first abort listener");
    }
    abort();
  } else {
    w.broker.onPort(owner, frame, { ...REQUEST, id: 2 }, [fakePort()]);
    w.kernels[0]?.crash();
  }
  await flush();
  expect(firstPort.results).toStrictEqual(["cancelled"]);
  expect(firstPort.closes).toBe(1);
  expect(first.closed).toBe(true);

  const secondPort = start(mode === "restart" ? 2 : 1);
  const second = await openQuiz(1);
  first.notify("proven");
  first.notify("proven");
  await flush();
  expect(secondPort.results).toStrictEqual([]);
  second.notify("proven");
  second.notify("proven");
  await flush();
  expect(secondPort.results).toStrictEqual(["proven"]);
  expect(secondPort.closes).toBe(1);
  expect(second.closed).toBe(true);
}

it("keeps late quiz success out of a replacement after switch or restart", async () => {
  expect.hasAssertions();
  for (const mode of ["switch", "restart"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- each generated replacement owns a fresh broker
    await replacementQuizTrace(mode);
  }
});

async function lateQuizSuccess(
  stop: "cancellation" | "expiry",
): Promise<{ readonly closed: boolean; readonly replies: unknown[] }> {
  let ready: (message: unknown) => void = () => {};
  let shown = (): void => {};
  let cancel = (): void => {};
  let deadline = (): void => {};
  let closed = false;
  const w = world({
    setTimer(ms, fire) {
      if (ms === 60_000) {
        deadline = fire;
      }
      return () => {
        if (deadline === fire) {
          deadline = () => {};
        }
      };
    },
    exports: {
      async confirm() {
        await Promise.resolve();
        return true;
      },
      connect(_kernel, _target, notify) {
        ready = notify;
        return {
          close: () => {
            closed = true;
          },
          async open(reveal) {
            await Promise.resolve();
            shown = reveal;
          },
        };
      },
    },
  });
  const owner = w.contents(1);
  const frame = w.frame();
  const target = { kind: "receiveQuiz", walletId: "1234567890abcdef" } as const;
  const replies: unknown[] = [];
  w.broker.onPort(owner, frame, REQUEST, [fakePort()]);
  w.broker.onExport(
    owner,
    frame,
    { id: 1, target },
    {
      postMessage: (result) => replies.push(result),
      listen: (cb) => {
        cancel = cb;
      },
      close() {},
    },
  );
  ready({ label: target.walletId });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  shown();
  if (stop === "cancellation") {
    cancel();
  } else {
    deadline();
  }
  ready("proven");
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return { closed, replies };
}

it("discards late quiz success after cancellation or expiry", async () => {
  for (const stop of ["cancellation", "expiry"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- each broker owns independent timer state and must finish first
    const outcome = await lateQuizSuccess(stop);
    expect(outcome.closed).toBe(true);
    expect(outcome.replies).toStrictEqual(["cancelled"]);
  }
});

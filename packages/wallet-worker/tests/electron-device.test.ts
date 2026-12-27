// oxlint-disable vitest/no-conditional-in-test -- the control-channel driver type-narrows untyped protocol messages with conditional guards by design
import { base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vite-plus/test";

import { KernelError } from "@qntx/wallet-kernel";
import type { DeviceFactorStore } from "@qntx/wallet-kernel";

import { listenControl } from "../src/electron/commands.ts";
import { createSafeStorageDevice, SafeStorageError } from "../src/electron/device.ts";
import type { SafeStorage, SafeStorageDevice } from "../src/electron/device.ts";
import { privateControl } from "../src/worker/electron-commands.ts";

const FACTOR_ID = "00112233445566778899aabbccddeeff";
const OTHER_ID = "ffeeddccbbaa99887766554433221100";
const KEY = new Uint8Array(32).fill(7);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type FakeStorage = SafeStorage & {
  readonly encryptCalls: string[];
  decryptCalls: number;
  backend: string;
  encryptPrefix: string;
  decryptError?: Error;
  availableResult: boolean;
};

function fakeStorage(): FakeStorage {
  const fake: FakeStorage = {
    encryptCalls: [],
    decryptCalls: 0,
    backend: "gnome_libsecret",
    encryptPrefix: "v11",
    availableResult: true,
    getSelectedStorageBackend: () => fake.backend,
    isAsyncEncryptionAvailable: async () => {
      await Promise.resolve();
      return fake.availableResult;
    },
    encryptStringAsync: async (plainText) => {
      await Promise.resolve();
      fake.encryptCalls.push(plainText);
      return new Uint8Array([...encoder.encode(fake.encryptPrefix), ...encoder.encode(plainText)]);
    },
    decryptStringAsync: async (encrypted) => {
      await Promise.resolve();
      fake.decryptCalls++;
      if (fake.decryptError !== undefined) {
        throw fake.decryptError;
      }
      const bytes = new Uint8Array(encrypted);
      const text = decoder.decode(bytes);
      return { result: text.slice(3), shouldReEncrypt: true };
    },
  };
  return fake;
}

const ciphertext = (plainText: string, prefix = "v11"): Uint8Array =>
  new Uint8Array([...encoder.encode(prefix), ...encoder.encode(plainText)]);

const label = (id: string, key: Uint8Array, version = "1"): string =>
  `qntx-device:${version}:${id}:${base64urlnopad.encode(key)}`;

async function failure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof SafeStorageError) {
      return error.code;
    }
    throw error;
  }
}

describe("Electron safeStorage device factor", () => {
  it("refuses insecure stores and mismatched device envelopes", async () => {
    await Promise.all(
      ["basic_text", "unknown", "plaintext"].map(async (backend) => {
        const storage = fakeStorage();
        storage.backend = backend;
        const device = createSafeStorageDevice(storage, "linux");
        await expect(failure(device.seal(FACTOR_ID, KEY))).resolves.toBe("unsupported");
        await expect(
          failure(device.open(FACTOR_ID, ciphertext(label(FACTOR_ID, KEY)))),
        ).resolves.toBe("unsupported");
        expect(storage.encryptCalls).toStrictEqual([]);
        expect(storage.decryptCalls).toBe(0);
      }),
    );

    const storage = fakeStorage();
    const device = createSafeStorageDevice(storage, "linux");
    const sealed = await device.seal(FACTOR_ID, KEY);
    expect(storage.encryptCalls).toStrictEqual([label(FACTOR_ID, KEY)]);
    expect(decoder.decode(sealed).startsWith("v11")).toBe(true);
    const opened = await device.open(FACTOR_ID, sealed);
    expect(opened).toStrictEqual(KEY);
    // shouldReEncrypt uses the key for this unlock only: no second encryption and no rewrite.
    expect(storage.encryptCalls).toHaveLength(1);

    storage.encryptPrefix = "v10";
    await expect(failure(device.seal(FACTOR_ID, KEY))).resolves.toBe("unsupported");
    storage.encryptPrefix = "v11";
    const v10 = ciphertext(label(FACTOR_ID, KEY), "v10");
    const { decryptCalls } = storage;
    await expect(failure(device.open(FACTOR_ID, v10))).resolves.toBe("unsupported");
    expect(storage.decryptCalls).toBe(decryptCalls);
    const plaintext = encoder.encode(label(FACTOR_ID, KEY));
    await expect(failure(device.open(FACTOR_ID, plaintext))).resolves.toBe("unsupported");

    const mismatches = [
      ciphertext(label(OTHER_ID, KEY)),
      ciphertext(label(FACTOR_ID, KEY, "2")),
      ciphertext(label(FACTOR_ID, new Uint8Array(31))),
      ciphertext(label(FACTOR_ID, new Uint8Array(33))),
      ciphertext(`${label(FACTOR_ID, KEY)}=`),
    ];
    await Promise.all(
      mismatches.map(async (mismatch) => {
        await expect(failure(device.open(FACTOR_ID, mismatch))).resolves.toBe("factor-invalidated");
      }),
    );
    const encoded = base64urlnopad.encode(KEY);
    const nonCanonical = ciphertext(`qntx-device:1:${FACTOR_ID}:${encoded.slice(0, -1)}B`);
    await expect(failure(device.open(FACTOR_ID, nonCanonical))).resolves.toBe("factor-invalidated");
  });

  it("maps availability and decrypt failures without releasing a key", async () => {
    const storage = fakeStorage();
    storage.availableResult = false;
    const device = createSafeStorageDevice(storage, "linux");
    await expect(failure(device.seal(FACTOR_ID, KEY))).resolves.toBe("unavailable");

    storage.availableResult = true;
    storage.decryptError = new Error(
      "safeStorage.decryptStringAsync is temporarily unavailable. Please try again.",
    );
    await expect(failure(device.open(FACTOR_ID, ciphertext(label(FACTOR_ID, KEY))))).resolves.toBe(
      "unavailable",
    );
    storage.decryptError = new Error("Error while decrypting the ciphertext");
    await expect(failure(device.open(FACTOR_ID, ciphertext(label(FACTOR_ID, KEY))))).resolves.toBe(
      "factor-invalidated",
    );
  });
});

type TestPort = {
  readonly sent: unknown[];
  readonly received: unknown[];
  readonly on: (event: "message", listener: (event: { data: unknown }) => void) => void;
  readonly once: (event: "close", listener: () => void) => void;
  readonly postMessage: (message: unknown, targetOrigin?: string) => void;
  readonly start: () => void;
  readonly close: () => void;
  readonly removeAllListeners: () => void;
};

function linkedPorts(): { main: TestPort; utility: TestPort } {
  type Endpoint = {
    port: TestPort | undefined;
    readonly listeners: Array<(event: { data: unknown }) => void>;
    readonly closeListeners: Array<() => void>;
    peer: Endpoint | undefined;
    closed: boolean;
  };
  const make = (): Endpoint => {
    const endpoint: Endpoint = {
      port: undefined,
      listeners: [],
      closeListeners: [],
      peer: undefined,
      closed: false,
    };
    endpoint.port = {
      sent: [],
      received: [],
      on: (event, listener) => {
        if (event === "message" && !endpoint.closed) {
          endpoint.listeners.push(listener);
        }
      },
      once: (event, listener) => {
        if (event === "close" && !endpoint.closed) {
          endpoint.closeListeners.push(listener);
        }
      },
      postMessage: (message) => {
        endpoint.port?.sent.push(message);
        const copy = structuredClone(message);
        queueMicrotask(() => {
          const { peer } = endpoint;
          if (peer !== undefined && !peer.closed) {
            peer.port?.received.push(copy);
            for (const listener of peer.listeners) {
              listener({ data: copy });
            }
          }
        });
      },
      start: () => undefined,
      close: () => {
        if (endpoint.closed) {
          return;
        }
        endpoint.closed = true;
        queueMicrotask(() => {
          const { peer } = endpoint;
          if (peer !== undefined && !peer.closed) {
            for (const listener of peer.closeListeners) {
              listener();
            }
          }
        });
      },
      removeAllListeners: () => {
        endpoint.listeners.length = 0;
        endpoint.closeListeners.length = 0;
      },
    };
    return endpoint;
  };
  const main = make();
  const utility = make();
  main.peer = utility;
  utility.peer = main;
  if (main.port === undefined || utility.port === undefined) {
    throw new Error("test ports missing");
  }
  return { main: main.port, utility: utility.port };
}

function manualTimer(): {
  readonly setTimer: (delayMs: number, fn: () => void) => () => void;
  readonly fire: (delayMs: number) => void;
} {
  const timers: Array<{ delayMs: number; fn: () => void; cancelled: boolean }> = [];
  return {
    setTimer: (delayMs, fn) => {
      const timer = { delayMs, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    fire: (delayMs) => {
      for (const timer of timers) {
        if (!timer.cancelled && timer.delayMs === delayMs) {
          timer.fn();
        }
      }
    },
  };
}

function deviceChannel(device: SafeStorageDevice): {
  readonly utilityDevice: DeviceFactorStore;
  readonly mainChannel: ReturnType<typeof listenControl>;
  readonly mainPort: TestPort;
  readonly utilityPort: TestPort;
  readonly utilityTimer: ReturnType<typeof manualTimer>;
} {
  const ports = linkedPorts();
  const utilityTimer = manualTimer();
  const mainChannel = listenControl(
    ports.main,
    undefined,
    () => 1,
    () => false,
    manualTimer().setTimer,
    device,
  );
  const control = privateControl(ports.utility, undefined, true, utilityTimer.setTimer);
  if (control.device === undefined) {
    throw new Error("device control missing");
  }
  return {
    utilityDevice: control.device,
    mainChannel,
    mainPort: ports.main,
    utilityPort: ports.utility,
    utilityTimer,
  };
}

async function kernelFailure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof KernelError) {
      return error.code;
    }
    throw error;
  }
  throw new Error("operation unexpectedly succeeded");
}

describe("private device channel", () => {
  it("round-trips seal and open and wipes the plaintext at the main edge", async () => {
    let sealedInput: Uint8Array | undefined;
    const device: SafeStorageDevice = {
      available: async () => {
        await Promise.resolve();
        return true;
      },
      seal: async (_id, key) => {
        await Promise.resolve();
        sealedInput = key;
        return new Uint8Array([1, 2, 3]);
      },
      open: async () => {
        await Promise.resolve();
        return new Uint8Array(32).fill(9);
      },
    };
    const { utilityDevice, mainPort } = deviceChannel(device);

    const input = new Uint8Array(32).fill(7);
    await expect(utilityDevice.seal(FACTOR_ID, input)).resolves.toStrictEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(input).toStrictEqual(new Uint8Array(32).fill(7));
    expect(sealedInput).toStrictEqual(new Uint8Array(32));

    await expect(utilityDevice.open(FACTOR_ID, new Uint8Array([1, 2, 3]))).resolves.toStrictEqual(
      new Uint8Array(32).fill(9),
    );
    const replies = mainPort.sent.filter(
      (message): message is { key: Uint8Array } =>
        typeof message === "object" && message !== null && "key" in message,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]?.key).toStrictEqual(new Uint8Array(32));
  });

  it("carries a typed safeStorage failure to the kernel", async () => {
    const device: SafeStorageDevice = {
      available: async () => {
        await Promise.resolve();
        return true;
      },
      seal: async () => {
        await Promise.resolve();
        throw new SafeStorageError("unsupported", "insecure backend");
      },
      open: async () => {
        await Promise.resolve();
        throw new SafeStorageError("unsupported", "insecure backend");
      },
    };
    const { utilityDevice } = deviceChannel(device);
    await expect(kernelFailure(utilityDevice.seal(FACTOR_ID, KEY))).resolves.toBe("unsupported");
  });

  it("drops a late OS reply after the generation is cancelled", async () => {
    let resolveOpen: ((key: Uint8Array) => void) | undefined;
    let open = new Promise<Uint8Array>((resolve) => {
      resolveOpen = resolve;
    });
    const device: SafeStorageDevice = {
      available: async () => {
        await Promise.resolve();
        return true;
      },
      seal: async () => {
        await Promise.resolve();
        return new Uint8Array([1]);
      },
      open: async () => open,
    };
    const { utilityDevice, mainChannel, mainPort } = deviceChannel(device);

    const operation = utilityDevice.open(FACTOR_ID, new Uint8Array([1]));
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    const rejection = kernelFailure(operation);
    mainChannel.cancel();
    await expect(rejection).resolves.toBe("unavailable");
    resolveOpen?.(new Uint8Array(32).fill(9));
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    expect(
      mainPort.sent.filter(
        (message) => typeof message === "object" && message !== null && "key" in message,
      ),
    ).toHaveLength(0);

    open = Promise.resolve(new Uint8Array(32).fill(8));
    await expect(utilityDevice.open(FACTOR_ID, new Uint8Array([1]))).resolves.toStrictEqual(
      new Uint8Array(32).fill(8),
    );
  });

  it("times out a main-side operation without poisoning the next id", async () => {
    const resolvers: Array<(key: Uint8Array) => void> = [];
    const device: SafeStorageDevice = {
      available: async () => {
        await Promise.resolve();
        return true;
      },
      seal: async () => {
        await Promise.resolve();
        return new Uint8Array([1]);
      },
      open: async () =>
        new Promise<Uint8Array>((resolve) => {
          resolvers.push(resolve);
        }),
    };
    const { utilityDevice, utilityTimer, mainPort } = deviceChannel(device);
    const first = utilityDevice.open(FACTOR_ID, new Uint8Array([1]));
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    utilityTimer.fire(30_000);
    await expect(kernelFailure(first)).resolves.toBe("unavailable");
    resolvers[0]?.(new Uint8Array(32).fill(9));
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    expect(
      mainPort.sent.filter(
        (message) => typeof message === "object" && message !== null && "key" in message,
      ),
    ).toHaveLength(0);

    const second = utilityDevice.open(FACTOR_ID, new Uint8Array([1]));
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    resolvers[1]?.(new Uint8Array(32).fill(8));
    await expect(second).resolves.toStrictEqual(new Uint8Array(32).fill(8));
  });

  const flush = async (): Promise<void> => {
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
  };

  const sealRequestKey = (port: TestPort, index: number): Uint8Array => {
    const message = port.received[index] as { seal: { key: Uint8Array } };
    return message.seal.key;
  };

  const hangingDevice = (resolvers: Array<(value: Uint8Array) => void>): SafeStorageDevice => ({
    available: async () => {
      await Promise.resolve();
      return true;
    },
    seal: async () =>
      new Promise<Uint8Array>((resolve) => {
        resolvers.push(resolve);
      }),
    open: async () =>
      new Promise<Uint8Array>((resolve) => {
        resolvers.push(resolve);
      }),
  });

  it("wipes the key of a request discarded for a stale scope", async () => {
    const resolvers: Array<(value: Uint8Array) => void> = [];
    const { mainPort, utilityPort } = deviceChannel(hangingDevice(resolvers));
    utilityPort.postMessage(
      {
        id: 1,
        scope: 5,
        seal: { factorId: FACTOR_ID, key: new Uint8Array(32).fill(3) },
      },
      "*",
    );
    await flush();
    expect(mainPort.received).toHaveLength(1);
    expect(sealRequestKey(mainPort, 0)).toStrictEqual(new Uint8Array(32));
    expect(resolvers).toHaveLength(0);
    expect(
      mainPort.sent.filter(
        (message) => typeof message === "object" && message !== null && "sealed" in message,
      ),
    ).toHaveLength(0);
  });

  it("wipes both request keys when a concurrent request closes the channel", async () => {
    const resolvers: Array<(value: Uint8Array) => void> = [];
    const { utilityDevice, mainPort, utilityPort } = deviceChannel(hangingDevice(resolvers));
    const first = utilityDevice.seal(FACTOR_ID, KEY);
    const rejection = kernelFailure(first);
    await flush();
    expect(mainPort.received).toHaveLength(1);
    utilityPort.postMessage(
      {
        id: 2,
        scope: 0,
        seal: { factorId: FACTOR_ID, key: new Uint8Array(32).fill(4) },
      },
      "*",
    );
    await flush();
    expect(mainPort.received).toHaveLength(2);
    expect(sealRequestKey(mainPort, 0)).toStrictEqual(new Uint8Array(32));
    expect(sealRequestKey(mainPort, 1)).toStrictEqual(new Uint8Array(32));
    resolvers[0]?.(new Uint8Array([1]));
    await expect(rejection).resolves.toBe("unavailable");
  });

  it("wipes a key reply that arrives after its operation timed out", async () => {
    const resolvers: Array<(value: Uint8Array) => void> = [];
    const { utilityDevice, mainPort, utilityPort, utilityTimer } = deviceChannel(
      hangingDevice(resolvers),
    );
    const operation = utilityDevice.open(FACTOR_ID, new Uint8Array([1]));
    const rejection = kernelFailure(operation);
    await flush();
    utilityTimer.fire(30_000);
    await expect(rejection).resolves.toBe("unavailable");
    mainPort.postMessage({ id: 1, scope: 0, key: new Uint8Array(32).fill(9) }, "*");
    await flush();
    const replies = utilityPort.received.filter(
      (message): message is { key: Uint8Array } =>
        typeof message === "object" && message !== null && "key" in message,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]?.key).toStrictEqual(new Uint8Array(32));
  });

  it("wipes a key reply that answers the wrong operation", async () => {
    const resolvers: Array<(value: Uint8Array) => void> = [];
    const { utilityDevice, mainPort, utilityPort } = deviceChannel(hangingDevice(resolvers));
    const operation = utilityDevice.seal(FACTOR_ID, KEY);
    const rejection = kernelFailure(operation);
    await flush();
    mainPort.postMessage({ id: 1, scope: 0, key: new Uint8Array(32).fill(9) }, "*");
    await flush();
    await expect(rejection).resolves.toBe("unavailable");
    const replies = utilityPort.received.filter(
      (message): message is { key: Uint8Array } =>
        typeof message === "object" && message !== null && "key" in message,
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]?.key).toStrictEqual(new Uint8Array(32));
    await expect(kernelFailure(utilityDevice.open(FACTOR_ID, new Uint8Array([1])))).resolves.toBe(
      "unavailable",
    );
  });

  it("wipes the request key when cancellation crosses a seal", async () => {
    const resolvers: Array<(value: Uint8Array) => void> = [];
    const { utilityDevice, mainPort, mainChannel } = deviceChannel(hangingDevice(resolvers));
    const operation = utilityDevice.seal(FACTOR_ID, KEY);
    const rejection = kernelFailure(operation);
    await flush();
    expect(mainPort.received).toHaveLength(1);
    mainChannel.cancel();
    await expect(rejection).resolves.toBe("unavailable");
    resolvers[0]?.(new Uint8Array([1, 2, 3]));
    await flush();
    expect(sealRequestKey(mainPort, 0)).toStrictEqual(new Uint8Array(32));
    expect(
      mainPort.sent.filter(
        (message) => typeof message === "object" && message !== null && "sealed" in message,
      ),
    ).toHaveLength(0);
  });
});

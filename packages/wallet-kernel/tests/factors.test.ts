// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- the generated V3 factor model driver and the controlled-device oracles are conditional by design
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vite-plus/test";

import type { ProtocolValue } from "@qntx/wallet/protocol";

import { KernelError } from "../src/errors.ts";
import type { DeviceFactorStore, Pbkdf2, Random } from "../src/platform.ts";
import { Secret, wipe } from "../src/secret/secret.ts";
import {
  assertPasswordPolicy,
  factorBindingOk,
  factorPublicKey,
  passkeyKek,
  passwordKek,
  unwrapDek,
  wrapDek,
} from "../src/vault/factors.ts";
import type { StoredFactor } from "../src/vault/store.ts";
import { createHarness } from "./harness.ts";
import type { Harness, KernelResponse } from "./harness.ts";
import { kernelError, loadVectors, subtlePbkdf2 } from "./helpers.ts";

type FactorsVectors = {
  password: Array<{
    password: string;
    nfkcPassword: string;
    salt: string;
    iterations: number;
    kek: string;
  }>;
  passkey: { prf: string; credentialId: string; kek: string };
};
const vectors = loadVectors("factors.json") as FactorsVectors;

// The state machine under test is factor durability, not password stretching: the real KDF at
// one round keeps generated sequences fast without weakening password equality or salt separation.
const oneRoundPbkdf2: Pbkdf2 = async (hash, secret, salt, _iterations, length) => {
  await Promise.resolve();
  return pbkdf2(hash === "sha256" ? sha256 : sha512, secret, salt, { c: 1, dkLen: length });
};

type FactorWrapVector = {
  name: string;
  kek: string;
  dek: string;
  eph: string;
  nonce: string;
  kind: string;
  id: string;
  header: string;
  publicKey: string;
  binding: string;
  sealed: string;
};
const wrapVectors = (loadVectors("factor-wrap.json") as { vectors: FactorWrapVector[] }).vectors;

async function kekOf(vector: (typeof vectors.password)[number]): Promise<Uint8Array> {
  return passwordKek(
    utf8ToBytes(vector.password),
    base64urlnopad.decode(vector.salt),
    subtlePbkdf2,
  );
}

/** Deterministic Random for vector reproduction: draws come off `chunks` in order. */
function scriptedRandom(chunks: Uint8Array[]): Random {
  const queue = [...chunks];
  return (length) => {
    const next = queue.shift();
    if (next === undefined || next.length !== length) {
      throw new Error(`unexpected draw of ${length} bytes`);
    }
    return next;
  };
}

const unwrapError = (kek: Uint8Array, stored: StoredFactor): KernelError | undefined => {
  try {
    const dek = unwrapDek(kek, stored);
    dek.wipe();
    return undefined;
  } catch (error) {
    if (error instanceof KernelError) {
      return error;
    }
    throw error;
  }
};

describe("passwordKek vectors", () => {
  it.each(vectors.password)("password → $nfkcPassword", async (vector) => {
    await expect(kekOf(vector)).resolves.toStrictEqual(hexToBytes(vector.kek));
  });

  it("rejects passwords shorter than 10 code points after NFKC", () => {
    expect(kernelError(() => assertPasswordPolicy(utf8ToBytes("ﬀ1234567")))).toBe("invalid-input");
    expect(kernelError(() => assertPasswordPolicy(utf8ToBytes("correct horse")))).toBeUndefined();
  });
});

describe("passkeyKek vector", () => {
  it("matches and wipes the PRF", () => {
    const prf = hexToBytes(vectors.passkey.prf);
    const kek = passkeyKek(prf, base64urlnopad.decode(vectors.passkey.credentialId));
    expect(kek).toStrictEqual(hexToBytes(vectors.passkey.kek));
    expect(prf.every((b) => b === 0)).toBe(true);
  });
});

describe("factor wrap v2 vectors", () => {
  it.each(wrapVectors)("reproduces the sealed factor row ($name)", (vector) => {
    const publicKey = factorPublicKey(hexToBytes(vector.kek));
    expect(base64urlnopad.encode(publicKey)).toBe(vector.publicKey);
    const dek = Secret.take(hexToBytes(vector.dek));
    const sealed = wrapDek(
      dek,
      publicKey,
      { kind: vector.kind, id: vector.id, header: vector.header },
      scriptedRandom([hexToBytes(vector.eph), hexToBytes(vector.nonce)]),
    );
    expect(sealed).toStrictEqual(hexToBytes(vector.sealed));
    dek.wipe();
  });

  it.each(wrapVectors)("unwraps the vector ($name)", (vector) => {
    const stored: StoredFactor = {
      kind: vector.kind,
      id: vector.id,
      header: vector.header,
      sealed: hexToBytes(vector.sealed),
    };
    const dek = unwrapDek(hexToBytes(vector.kek), stored);
    dek.use((bytes) => expect(bytes).toStrictEqual(hexToBytes(vector.dek)));
    expect(factorBindingOk(dek, stored)).toBe(true);
    dek.wipe();
  });
});

/** Flips one byte of `bytes` at `offset`. */
const flipByte = (bytes: Uint8Array, offset: number): Uint8Array => {
  const copy = new Uint8Array(bytes);
  copy[offset] = (copy[offset] ?? 0) ^ 1;
  return copy;
};

describe("wrap/unwrap failures", () => {
  const vector = wrapVectors[0]!;
  const storedOf = (mutate: (sealed: Uint8Array) => Uint8Array): StoredFactor => ({
    kind: vector.kind,
    id: vector.id,
    header: vector.header,
    sealed: mutate(hexToBytes(vector.sealed)),
  });
  const intact = (): StoredFactor => storedOf((sealed) => sealed);

  it("a wrong password fails the public-key check before any AEAD — wrong-password", async () => {
    const otherKek = await kekOf(vectors.password[1]!);
    try {
      const error = unwrapError(otherKek, intact());
      expect(error?.code).toBe("wrong-password");
      expect(error?.corrupted).toBe(false);
    } finally {
      wipe(otherKek);
    }
  });

  it("a tampered binding byte is corrupted-marked integrity", () => {
    const error = unwrapError(
      hexToBytes(vector.kek),
      storedOf((sealed) => flipByte(sealed, 40)),
    );
    expect(error?.code).toBe("integrity");
    expect(error?.corrupted).toBe(true);
  });

  it("a bad wrapping version or truncated row is corrupted-marked integrity", () => {
    const tampered = [
      storedOf((sealed) => {
        sealed[0] = 0x01;
        return sealed;
      }),
      storedOf((sealed) => sealed.subarray(0, 40)),
    ];
    const errors = tampered.map((stored) => unwrapError(hexToBytes(vector.kek), stored));
    for (const error of errors) {
      expect(error?.code).toBe("integrity");
      expect(error?.corrupted).toBe(true);
    }
  });

  it("a binding computed under another DEK fails factorBindingOk", () => {
    const wrongDek = Secret.take(new Uint8Array(32).fill(1));
    expect(factorBindingOk(wrongDek, intact())).toBe(false);
    wrongDek.wipe();
  });
});

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "correct horse battery staple";
const DEVICE = { kind: "device" } as const;

const password = (text = PASSWORD): { kind: "password"; password: Uint8Array } => ({
  kind: "password",
  password: utf8ToBytes(text),
});

type FakeDevice = {
  readonly store: DeviceFactorStore;
  readonly calls: Array<{ op: "seal" | "open"; id: string }>;
  readonly envelopeCount: () => number;
  mode: "ok" | "unsupported" | "unavailable";
};

type ControlledDevice = Omit<FakeDevice, "store"> & {
  readonly store: DeviceFactorStore;
  readonly attempts: Array<{ op: "seal" | "open"; id: string }>;
  readonly holdNext: (op: "seal" | "open") => void;
  readonly pendingCount: (op?: "seal" | "open") => number;
  readonly settlePending: (op: "seal" | "open", outcome: "resolve" | "reject") => void;
  /** OS operations the kernel stopped waiting for but the OS still holds — completion is inert. */
  readonly zombieCount: () => number;
  readonly settleZombie: (outcome: "resolve" | "reject") => void;
};

/** A device store whose next OS call can be held and answered after later model events. */
function controlledDevice(): ControlledDevice {
  const base = fakeDevice();
  type Pending = {
    readonly op: "seal" | "open";
    readonly resolve: () => void;
    readonly fail: () => void;
    readonly cancel: () => void;
  };
  const pending: Pending[] = [];
  const zombies: Pending[] = [];
  const attempts: Array<{ op: "seal" | "open"; id: string }> = [];
  const holds = { seal: false, open: false };
  let generation = 0;
  const capture = (): (() => void) => {
    const admitted = generation;
    return () => {
      if (admitted !== generation) {
        throw new KernelError("cancelled", "scripted device cancellation");
      }
    };
  };
  let mode: ControlledDevice["mode"] = "ok";
  const runSeal = async (id: string, key: Uint8Array): Promise<Uint8Array> => {
    base.mode = mode;
    return base.store.seal(id, key);
  };
  const runOpen = async (id: string, sealed: Uint8Array): Promise<Uint8Array> => {
    base.mode = mode;
    return base.store.open(id, sealed);
  };
  const defer = async <T>(op: "seal" | "open", run: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const remove = (entry: Pending): void => {
        for (const list of [pending, zombies]) {
          const index = list.indexOf(entry);
          if (index !== -1) {
            list.splice(index, 1);
          }
        }
      };
      // The OS operation ends only when the model answers it. Cancellation rejects the kernel's
      // promise but keeps the entry as a zombie: the OS call cannot be un-fired, and its late
      // completion settles the already-settled promise — observable, never effective.
      const entry: Pending = {
        op,
        resolve: () => {
          remove(entry);
          void run().then(resolve).catch(reject);
        },
        fail: () => {
          remove(entry);
          reject(new KernelError("unavailable", "scripted device failure"));
        },
        cancel: () => {
          const index = pending.indexOf(entry);
          if (index === -1) {
            return;
          }
          pending.splice(index, 1);
          zombies.push(entry);
          reject(new KernelError("unavailable", "scripted device cancellation"));
        },
      };
      pending.push(entry);
    });
  const settle = (
    list: Pending[],
    op: "seal" | "open" | undefined,
    outcome: "resolve" | "reject",
  ): void => {
    const entry = list.find((candidate) => op === undefined || candidate.op === op);
    if (entry === undefined) {
      throw new Error(`no pending device ${op ?? "operation"}`);
    }
    if (outcome === "resolve") {
      entry.resolve();
    } else {
      entry.fail();
    }
  };
  return {
    calls: base.calls,
    attempts,
    envelopeCount: base.envelopeCount,
    get mode() {
      return mode;
    },
    set mode(value) {
      mode = value;
    },
    holdNext: (op) => {
      holds[op] = true;
    },
    pendingCount: (op) => pending.filter((entry) => op === undefined || entry.op === op).length,
    settlePending: (op, outcome) => {
      settle(pending, op, outcome);
    },
    zombieCount: () => zombies.length,
    settleZombie: (outcome) => {
      settle(zombies, undefined, outcome);
    },
    store: {
      cancel: () => {
        generation++;
        // Each cancellation splices itself out of `pending`: iterate over a snapshot.
        const snapshot = [...pending];
        for (const entry of snapshot) {
          entry.cancel();
        }
      },
      capture,
      seal: async (id, key) => {
        attempts.push({ op: "seal", id });
        if (holds.seal) {
          holds.seal = false;
          return defer("seal", async () => runSeal(id, key));
        }
        return runSeal(id, key);
      },
      open: async (id, sealed) => {
        attempts.push({ op: "open", id });
        if (holds.open) {
          holds.open = false;
          return defer("open", async () => runOpen(id, sealed));
        }
        return runOpen(id, sealed);
      },
    },
  };
}

async function waitForPending(device: ControlledDevice, op: "seal" | "open"): Promise<void> {
  for (let attempt = 0; attempt < 100 && device.pendingCount(op) === 0; attempt += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the kernel reaches the OS call asynchronously
    await new Promise<void>((resolve) => {
      setTimeout(resolve);
    });
  }
  if (device.pendingCount(op) === 0) {
    throw new Error(`the device ${op} call never reached the OS`);
  }
}

function fakeDevice(): FakeDevice {
  const envelopes = new Map<string, { id: string; key: Uint8Array }>();
  const calls: Array<{ op: "seal" | "open"; id: string }> = [];
  let sequence = 0;
  let generation = 0;
  const fake: FakeDevice = {
    calls,
    mode: "ok",
    envelopeCount: () => envelopes.size,
    store: {
      cancel: () => {
        generation++;
      },
      capture: () => {
        const admitted = generation;
        return () => {
          if (admitted !== generation) {
            throw new KernelError("cancelled", "scripted device cancellation");
          }
        };
      },
      seal: async (id, key) => {
        calls.push({ op: "seal", id });
        await Promise.resolve();
        if (fake.mode !== "ok") {
          throw new KernelError(fake.mode, "scripted device store failure");
        }
        sequence += 1;
        const sealed = new Uint8Array([0xde, sequence]);
        envelopes.set(bytesToHex(sealed), { id, key: new Uint8Array(key) });
        return sealed;
      },
      open: async (id, sealed) => {
        calls.push({ op: "open", id });
        await Promise.resolve();
        if (fake.mode !== "ok") {
          throw new KernelError(fake.mode, "scripted device store failure");
        }
        const envelope = envelopes.get(bytesToHex(sealed));
        if (envelope === undefined || envelope.id !== id) {
          throw new KernelError("factor-invalidated", "unknown device envelope");
        }
        return new Uint8Array(envelope.key);
      },
    },
  };
  return fake;
}

function ok(response: KernelResponse): ProtocolValue {
  if ("err" in response) {
    throw new Error(`expected ok, got ${JSON.stringify(response.err)}`);
  }
  return response.ok;
}

function errCode(response: KernelResponse): string | undefined {
  return "err" in response ? response.err.code : undefined;
}

function field(value: ProtocolValue, key: string): ProtocolValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected an object");
  }
  return (value as Record<string, ProtocolValue>)[key] as ProtocolValue;
}

const str = (value: ProtocolValue, key: string): string => field(value, key) as string;

const factorsOf = async (h: Harness): Promise<ReadonlyArray<Record<string, ProtocolValue>>> =>
  field(ok(await h.call("status")), "factors") as ReadonlyArray<Record<string, ProtocolValue>>;

const factorKinds = async (h: Harness): Promise<ReadonlyArray<string>> => {
  const factors = await factorsOf(h);
  return factors.map((factor) => factor["kind"] as string);
};

const factorId = async (h: Harness, kind: string): Promise<string> => {
  const factors = await factorsOf(h);
  const factor = factors.find((entry) => entry["kind"] === kind);
  if (factor === undefined) {
    throw new Error(`no ${kind} factor`);
  }
  return factor["id"] as string;
};

async function establish(h: Harness): Promise<{ session: string; walletId: string }> {
  await h.settle();
  const res = ok(
    await h.call("wallet.importMnemonic", {
      mnemonic: utf8ToBytes(MNEMONIC),
      factor: password(),
    }),
  );
  return { session: str(res, "session"), walletId: str(field(res, "wallet"), "walletId") };
}

describe("desktop device factor", () => {
  it("keeps the last desktop password without a device row", async () => {
    const original = createHarness();
    const { session } = await establish(original);
    ok(
      await original.call(
        "vault.addFactor",
        {
          verify: password(),
          factor: { kind: "passkey", credentialId: new Uint8Array([1]), prf: new Uint8Array(32) },
        },
        session,
      ),
    );
    const reopen = async () => {
      const h = createHarness({ desktop: true, store: original.store, anchor: original.anchor });
      await h.settle();
      const unlocked = ok(await h.call("vault.unlock", { factor: password() }));
      return { h, session: str(unlocked, "session") };
    };
    const desktop = await reopen();
    const id = await factorId(desktop.h, "password");
    const before = await original.store.load();
    expect(
      errCode(
        await desktop.h.call("vault.removeFactor", { verify: password(), id }, desktop.session),
      ),
    ).toBe("invalid-input");
    await expect(original.store.load()).resolves.toStrictEqual(before);
    const restarted = await reopen();
    await expect(factorKinds(restarted.h)).resolves.toStrictEqual(["password", "passkey"]);
  });

  it("enrolls and rotates away the desktop device factor without losing password access", async () => {
    const device = fakeDevice();
    const h = createHarness({ desktop: true, device: device.store });
    expect(
      errCode(
        await h.call("wallet.importMnemonic", {
          mnemonic: utf8ToBytes(MNEMONIC),
          factor: DEVICE,
        }),
      ),
    ).toBe("unsupported");
    const { session, walletId } = await establish(h);
    await expect(factorKinds(h)).resolves.toStrictEqual(["password"]);
    expect(field(ok(await h.call("status")), "appLock")).toBe(true);

    expect(
      errCode(
        await h.call(
          "vault.setAppLock",
          { enabled: false, verify: password("wrong horse battery staple") },
          session,
        ),
      ),
    ).toBe("wrong-password");
    await expect(factorKinds(h)).resolves.toStrictEqual(["password"]);
    expect(device.calls).toStrictEqual([]);

    ok(await h.call("vault.setAppLock", { enabled: false, verify: password() }, session));
    await expect(factorKinds(h)).resolves.toStrictEqual(["password", "device"]);
    expect(field(ok(await h.call("status")), "appLock")).toBe(false);
    expect(device.envelopeCount()).toBe(1);

    const deviceId = await factorId(h, "device");
    const passwordId = await factorId(h, "password");
    device.calls.length = 0;
    ok(await h.call("vault.setAppLock", { enabled: false, verify: password() }, session));
    expect(device.calls).toStrictEqual([]);
    await expect(factorId(h, "device")).resolves.toBe(deviceId);

    expect(
      errCode(await h.call("vault.addFactor", { verify: password(), factor: DEVICE }, session)),
    ).toBe("unsupported");
    expect(
      errCode(
        await h.call(
          "vault.addFactor",
          {
            verify: password(),
            factor: {
              kind: "passkey",
              credentialId: new Uint8Array([1]),
              prf: new Uint8Array(32),
            },
          },
          session,
        ),
      ),
    ).toBe("unsupported");
    expect(
      errCode(await h.call("vault.removeFactor", { verify: password(), id: passwordId }, session)),
    ).toBe("invalid-input");
    expect(
      errCode(await h.call("vault.removeFactor", { verify: password(), id: deviceId }, session)),
    ).toBe("unsupported");
    await expect(factorKinds(h)).resolves.toStrictEqual(["password", "device"]);

    const restarted = createHarness({
      desktop: true,
      device: device.store,
      store: h.store,
      anchor: h.anchor,
    });
    await restarted.settle();
    const deviceSession = str(
      ok(await restarted.call("vault.unlock", { factor: DEVICE })),
      "session",
    );
    const beforeVerification = await restarted.store.load();
    expect(
      errCode(
        await restarted.call("wallet.exportMnemonic", { verify: DEVICE, walletId }, deviceSession),
      ),
    ).toBe("integrity");
    expect(
      errCode(
        await restarted.call(
          "vault.setBlindSigning",
          { enabled: true, verify: DEVICE },
          deviceSession,
        ),
      ),
    ).toBe("integrity");
    await expect(restarted.store.load()).resolves.toStrictEqual(beforeVerification);

    const withoutStore = createHarness({ desktop: true, store: h.store, anchor: h.anchor });
    await withoutStore.settle();
    const withoutStoreSession = str(
      ok(await withoutStore.call("vault.unlock", { factor: password() })),
      "session",
    );
    expect(
      errCode(
        await withoutStore.call(
          "vault.removeFactor",
          { verify: password(), id: deviceId },
          withoutStoreSession,
        ),
      ),
    ).toBe("unsupported");
    expect(
      errCode(
        await withoutStore.call(
          "vault.removeFactor",
          { verify: password(), id: passwordId },
          withoutStoreSession,
        ),
      ),
    ).toBe("invalid-input");
    await expect(factorKinds(withoutStore)).resolves.toStrictEqual(["password", "device"]);

    const imageBefore = await restarted.store.load();
    const keyIdBefore = imageBefore.meta?.keyId;
    device.mode = "unavailable";
    device.calls.length = 0;
    expect(
      errCode(
        await restarted.call(
          "vault.setAppLock",
          { enabled: true, verify: password("wrong horse battery staple") },
          deviceSession,
        ),
      ),
    ).toBe("wrong-password");
    await expect(factorKinds(restarted)).resolves.toStrictEqual(["password", "device"]);

    ok(
      await restarted.call(
        "vault.setAppLock",
        { enabled: true, verify: password() },
        deviceSession,
      ),
    );
    await expect(factorKinds(restarted)).resolves.toStrictEqual(["password"]);
    const imageAfter = await restarted.store.load();
    expect(imageAfter.meta?.keyId).not.toBe(keyIdBefore);
    expect(device.calls).toStrictEqual([]);

    device.mode = "ok";
    device.calls.length = 0;
    ok(
      await restarted.call(
        "vault.setAppLock",
        { enabled: true, verify: password() },
        deviceSession,
      ),
    );
    expect(device.calls).toStrictEqual([]);

    const locked = createHarness({
      desktop: true,
      device: device.store,
      store: h.store,
      anchor: h.anchor,
    });
    await locked.settle();
    expect(errCode(await locked.call("vault.unlock", { factor: DEVICE }))).toBe("not-found");
    const passwordSession = str(
      ok(await locked.call("vault.unlock", { factor: password() })),
      "session",
    );
    ok(
      await locked.call("wallet.exportMnemonic", { verify: password(), walletId }, passwordSession),
    );
  });

  const changes = ["enroll", "remove", "unlock"] as const;
  const orders = ["cancel first", "release first"] as const;

  it.each(changes.flatMap((operation) => orders.map((order) => ({ operation, order }))))(
    "cancels held desktop password verification before $operation and admits fresh work ($order)",
    async ({ operation, order }) => {
      const device = controlledDevice();
      let hold = false;
      let entered!: () => void;
      let release!: () => void;
      const enteredVerification = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const releaseVerification = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holdingPbkdf2: Pbkdf2 = async (hash, secret, salt, iterations, length) => {
        if (hold) {
          entered();
          await releaseVerification;
        }
        return oneRoundPbkdf2(hash, secret, salt, iterations, length);
      };
      const first = createHarness({ desktop: true, device: device.store, pbkdf2: holdingPbkdf2 });
      const { session } = await establish(first);
      let h = first;
      let active = session;
      const cancel = () => h.hostPort.post({ v: 3, id: 0, method: "vault.cancel" }, []);
      let cancelOnCommit = false;
      if (operation !== "enroll") {
        ok(await first.call("vault.setAppLock", { enabled: false, verify: password() }, session));
        h = createHarness({
          desktop: true,
          store: first.store,
          anchor: first.anchor,
          pbkdf2: holdingPbkdf2,
          wrapStore: (store) => ({
            ...store,
            async commit(ops) {
              const committed = store.commit(ops);
              if (cancelOnCommit) {
                cancel();
              }
              await committed;
            },
          }),
        });
        await h.settle();
        if (operation === "remove") {
          active = str(ok(await h.call("vault.unlock", { factor: password() })), "session");
        }
      }
      const before = await h.store.load();
      const run = async () =>
        operation === "unlock"
          ? h.call("vault.unlock", { factor: password() })
          : h.call(
              "vault.setAppLock",
              { enabled: operation === "remove", verify: password() },
              active,
            );
      hold = true;
      const request = run();
      await enteredVerification;
      const queued = run();
      const retire = operation === "enroll" ? device.store.cancel : cancel;
      if (order === "cancel first") {
        retire();
        release();
      } else {
        release();
        retire();
      }
      expect(errCode(await request)).toBe("cancelled");
      expect(errCode(await queued)).toBe("cancelled");
      await expect(h.store.load()).resolves.toStrictEqual(before);
      if (operation === "unlock") {
        expect(field(ok(await h.call("status")), "vault")).toMatchObject({ status: "locked" });
      }
      if (operation === "enroll") {
        expect(device.attempts).toStrictEqual([]);
      }
      cancelOnCommit = operation === "remove";
      ok(await run());
      await expect(factorKinds(h)).resolves.toStrictEqual(
        operation === "remove" ? ["password"] : ["password", "device"],
      );
    },
  );

  it("does not let a queued device unlock enter a cancelled generation", async () => {
    const device = controlledDevice();
    const h = createHarness({ desktop: true, device: device.store });
    const { session } = await establish(h);
    ok(await h.call("vault.setAppLock", { enabled: false, verify: password() }, session));
    const locked = createHarness({
      desktop: true,
      device: device.store,
      store: h.store,
      anchor: h.anchor,
    });
    await locked.settle();

    device.holdNext("open");
    const first = locked.call("vault.unlock", { factor: DEVICE });
    await waitForPending(device, "open");
    const second = locked.call("vault.unlock", { factor: DEVICE });
    device.store.cancel();

    expect(errCode(await first)).toBe("unavailable");
    expect(errCode(await second)).toBe("cancelled");
    expect(device.attempts.filter(({ op }) => op === "open")).toHaveLength(1);
    expect(field(ok(await locked.call("status")), "vault")).toMatchObject({ status: "locked" });
  });

  it("generates device states, restarts and late OS replies without losing password access", async () => {
    const nextInt = (seed: { value: number }, modulo: number): number => {
      seed.value = (Math.imul(seed.value, 1664525) + 1013904223) >>> 0;
      return seed.value % modulo;
    };
    const seen = {
      seal: new Set<string>(),
      open: new Set<string>(),
      zombie: new Set<string>(),
    };
    let restartsWhileOpen = 0;
    let forcedEnrollMode = 0;
    let forcedOpenMode = 0;
    let zombieCompletions = 0;
    for (let variant = 0; variant < 8; variant += 1) {
      const device = controlledDevice();
      let harness: Harness | undefined = createHarness({
        desktop: true,
        device: device.store,
        pbkdf2: oneRoundPbkdf2,
      });
      const { store, anchor } = harness;
      // oxlint-disable-next-line eslint/no-await-in-loop -- the vault establishes before the variant's generated steps
      const established = await establish(harness);
      const { walletId } = established;
      let session: string | undefined = established.session;
      let enrolled = false;
      let locked = false;
      const random = { value: 0x9e3779b9 + variant * 97 };
      type Tracked = {
        readonly kind: "enroll" | "unlock";
        readonly op: "seal" | "open";
        readonly request: Promise<KernelResponse>;
        readonly before: number;
      };
      let outstanding: Tracked | undefined;

      // One content commit bumps the revision exactly once inside the transaction: a durable
      // transition. Every action asserts its delta — one on change, none on anything else.
      const revision = async (): Promise<number> => {
        const image = await store.load();
        return image.meta?.revision ?? -1;
      };

      // oxlint-disable-next-line eslint/no-loop-func -- restartsWhileOpen accumulates coverage across variants by design
      const spawn = async (): Promise<void> => {
        if (outstanding !== undefined) {
          restartsWhileOpen += 1;
        }
        device.store.cancel();
        const tracked = outstanding;
        outstanding = undefined;
        if (tracked !== undefined) {
          expect(errCode(await tracked.request)).toBe("unavailable");
          await expect(revision()).resolves.toBe(tracked.before);
        }
        harness = createHarness({
          desktop: true,
          device: device.store,
          store,
          anchor,
          pbkdf2: oneRoundPbkdf2,
        });
        await harness.settle();
        session = undefined;
        locked = true;
      };
      // oxlint-disable-next-line eslint/no-loop-func -- restartsWhileOpen accumulates coverage across variants by design
      const stop = async (): Promise<void> => {
        if (outstanding !== undefined) {
          restartsWhileOpen += 1;
        }
        device.store.cancel();
        const tracked = outstanding;
        outstanding = undefined;
        if (tracked !== undefined) {
          expect(errCode(await tracked.request)).toBe("unavailable");
          await expect(revision()).resolves.toBe(tracked.before);
        }
        harness = undefined;
        session = undefined;
        locked = true;
      };
      const assertModel = async (): Promise<void> => {
        const image = await store.load();
        expect(image.factors.filter((factor) => factor.kind === "password")).toHaveLength(1);
        expect(image.factors.filter((factor) => factor.kind === "device")).toHaveLength(
          enrolled ? 1 : 0,
        );
        if (harness !== undefined) {
          const status = ok(await harness.call("status"));
          expect(field(status, "appLock")).toBe(!enrolled);
        }
      };
      const mutate = async (enabled: boolean, wrongPassword = false): Promise<void> => {
        const current = harness;
        if (current === undefined || outstanding !== undefined) {
          return;
        }
        const before = await revision();
        const response = await current.call(
          "vault.setAppLock",
          {
            enabled,
            verify: wrongPassword ? password(`wrong ${PASSWORD}`) : password(),
          },
          session,
        );
        const targetEnrolled = !enabled;
        const changing = enrolled !== targetEnrolled;
        let delta = 0;
        if (locked) {
          expect(errCode(response)).toBe("locked");
        } else if (!changing) {
          ok(response);
        } else if (wrongPassword) {
          expect(errCode(response)).toBe("wrong-password");
        } else if (!enabled && device.mode !== "ok") {
          expect(errCode(response)).toBe(device.mode);
        } else {
          ok(response);
          enrolled = targetEnrolled;
          delta = 1;
        }
        await expect(revision()).resolves.toBe(before + delta);
        await assertModel();
      };
      const unlock = async (useDevice: boolean): Promise<void> => {
        const current = harness;
        if (current === undefined || !locked || outstanding !== undefined) {
          return;
        }
        const before = await revision();
        const response = await current.call("vault.unlock", {
          factor: useDevice ? DEVICE : password(),
        });
        if (useDevice && !enrolled) {
          expect(errCode(response)).toBe("not-found");
        } else if (useDevice && device.mode !== "ok") {
          expect(errCode(response)).toBe(device.mode);
        } else {
          session = str(ok(response), "session");
          locked = false;
        }
        await expect(revision()).resolves.toBe(before);
        await assertModel();
      };
      const beginEnroll = async (): Promise<void> => {
        const current = harness;
        if (
          current === undefined ||
          locked ||
          enrolled ||
          device.mode !== "ok" ||
          outstanding !== undefined
        ) {
          return;
        }
        device.holdNext("seal");
        const before = await revision();
        const request = current.call(
          "vault.setAppLock",
          { enabled: false, verify: password() },
          session,
        );
        await waitForPending(device, "seal");
        outstanding = { kind: "enroll", op: "seal", request, before };
      };
      const beginUnlock = async (): Promise<void> => {
        const current = harness;
        if (current === undefined || !locked || !enrolled || outstanding !== undefined) {
          return;
        }
        device.holdNext("open");
        const before = await revision();
        const request = current.call("vault.unlock", { factor: DEVICE });
        await waitForPending(device, "open");
        outstanding = { kind: "unlock", op: "open", request, before };
      };
      const settleOutstanding = async (mode: number): Promise<void> => {
        const tracked = outstanding;
        if (tracked === undefined) {
          return;
        }
        outstanding = undefined;
        const label =
          mode === 0
            ? "resolve"
            : mode === 1
              ? "reject"
              : mode === 2
                ? "cancel-first"
                : "resolve-race";
        (tracked.op === "seal" ? seen.seal : seen.open).add(label);
        if (mode === 0) {
          device.settlePending(tracked.op, "resolve");
          const response = await tracked.request;
          const after = await revision();
          if (tracked.kind === "enroll") {
            ok(response);
            enrolled = true;
            expect(after).toBe(tracked.before + 1);
          } else {
            session = str(ok(response), "session");
            locked = false;
            expect(after).toBe(tracked.before);
          }
        } else if (mode === 1) {
          device.settlePending(tracked.op, "reject");
          expect(errCode(await tracked.request)).toBe("unavailable");
          await expect(revision()).resolves.toBe(tracked.before);
        } else if (mode === 2) {
          // Cancellation while the kernel waits on the OS: the operation becomes a zombie whose
          // later completion must stay inert.
          device.store.cancel();
          expect(errCode(await tracked.request)).toBe("unavailable");
          await expect(revision()).resolves.toBe(tracked.before);
        } else {
          // The OS answers first but cancellation lands before the kernel continuation: the
          // generation check — not the answer — decides, so nothing commits.
          device.settlePending(tracked.op, "resolve");
          device.store.cancel();
          expect(errCode(await tracked.request)).toBe("cancelled");
          await expect(revision()).resolves.toBe(tracked.before);
        }
        await assertModel();
      };
      // oxlint-disable-next-line eslint/no-loop-func -- zombieCompletions accumulates coverage across variants by design
      const completeZombie = async (): Promise<void> => {
        if (device.zombieCount() === 0) {
          return;
        }
        zombieCompletions += 1;
        const outcome = zombieCompletions % 2 === 0 ? ("resolve" as const) : ("reject" as const);
        seen.zombie.add(outcome);
        const before = await revision();
        device.settleZombie(outcome);
        await new Promise((resolve) => {
          setTimeout(resolve);
        });
        await expect(revision()).resolves.toBe(before);
        await assertModel();
      };

      if ((variant & 1) !== 0) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
        await mutate(false);
        expect(enrolled).toBe(true);
      }
      if ((variant & 2) !== 0) {
        device.mode = "unavailable";
      }
      if ((variant & 4) !== 0) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
        await spawn();
      }

      let verificationChecked = false;
      for (let step = 0; step < 14; step += 1) {
        if (outstanding === undefined) {
          switch (nextInt(random, 11)) {
            case 0:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await mutate(false);
              break;
            case 1:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await mutate(true);
              break;
            case 2:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await mutate(enrolled, true);
              break;
            case 3:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await mutate(!enrolled);
              break;
            case 4:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await stop();
              break;
            case 5:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await spawn();
              break;
            case 6:
              device.mode = device.mode === "ok" ? "unavailable" : "ok";
              break;
            case 7:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await beginEnroll();
              break;
            case 8:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await beginUnlock();
              break;
            case 9:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await (device.zombieCount() > 0
                ? completeZombie()
                : unlock(nextInt(random, 2) === 0));
              break;
            default:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await unlock(nextInt(random, 2) === 0);
          }
        } else {
          switch (nextInt(random, 5)) {
            case 0:
            case 1:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await settleOutstanding(nextInt(random, 4));
              break;
            case 2:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await stop();
              break;
            case 3:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await spawn();
              break;
            default:
              // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
              await (device.zombieCount() > 0
                ? completeZombie()
                : settleOutstanding(nextInt(random, 4)));
          }
        }
        if (
          !verificationChecked &&
          outstanding === undefined &&
          harness !== undefined &&
          !locked &&
          session !== undefined
        ) {
          expect(
            errCode(
              // oxlint-disable-next-line eslint/no-await-in-loop -- the probe belongs after this generated step
              await harness.call(
                "vault.setBlindSigning",
                { enabled: true, verify: DEVICE },
                session,
              ),
            ),
          ).toBe("integrity");
          verificationChecked = true;
        }
      }

      // Drain anything still held, then prove every generated state reopens committed state.
      // oxlint-disable-next-line eslint/no-unmodified-loop-condition -- settleOutstanding reassigns outstanding through the closure
      while (outstanding !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the drain is serial by construction
        await settleOutstanding(nextInt(random, 4));
      }
      while (device.zombieCount() > 0) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- zombies complete one at a time
        await completeZombie();
      }

      if (harness === undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- preparing the forced late reply needs a kernel
        await spawn();
      }
      if (locked && harness !== undefined) {
        session = str(
          // oxlint-disable-next-line eslint/no-await-in-loop -- preparing the forced late reply needs an unlocked vault
          ok(await harness.call("vault.unlock", { factor: password() })),
          "session",
        );
        locked = false;
      }
      device.mode = "ok";
      if (enrolled) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the forced enrollment starts password-only
        await mutate(true);
      }
      forcedEnrollMode += 1;
      // oxlint-disable-next-line eslint/no-await-in-loop -- the forced enrollment follows the prepared state
      await beginEnroll();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the forced settle follows its begin
      await settleOutstanding(forcedEnrollMode % 4);
      if (!enrolled) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the open coverage needs an enrolled row first
        await beginEnroll();
        // oxlint-disable-next-line eslint/no-await-in-loop -- the ensuring settle follows its begin
        await settleOutstanding(0);
      }
      forcedOpenMode += 1;
      // oxlint-disable-next-line eslint/no-await-in-loop -- the late open starts from a stopped kernel
      await spawn();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the forced open follows the restart
      await beginUnlock();
      // A restart while the open is outstanding: the kernel side dies cancelled, the OS call
      // outlives it as a zombie whose completion must stay inert.
      // oxlint-disable-next-line eslint/no-await-in-loop -- the race follows the held open
      await spawn();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the second open follows the restart
      await beginUnlock();
      // oxlint-disable-next-line eslint/no-await-in-loop -- the forced settle follows its begin
      await settleOutstanding(forcedOpenMode % 4);

      // oxlint-disable-next-line eslint/no-await-in-loop -- each variant owns an independent vault image
      await spawn();
      const finalHarness = harness;
      if (finalHarness === undefined) {
        throw new Error("spawn did not create a kernel");
      }
      const finalSession = str(
        // oxlint-disable-next-line eslint/no-await-in-loop -- variants run serially to share no state
        ok(await finalHarness.call("vault.unlock", { factor: password() })),
        "session",
      );
      expect(finalSession).not.toBe("");
      // oxlint-disable-next-line eslint/no-await-in-loop -- variants run serially to share no state
      const status = ok(await finalHarness.call("status"));
      const wallets = field(status, "wallets") as ReadonlyArray<Record<string, ProtocolValue>>;
      expect(wallets.some((wallet) => wallet["walletId"] === walletId)).toBe(true);
      // oxlint-disable-next-line eslint/no-await-in-loop -- variants run serially to share no state
      await assertModel();
    }
    expect(seen.seal).toStrictEqual(new Set(["resolve", "reject", "cancel-first", "resolve-race"]));
    expect(seen.open).toStrictEqual(new Set(["resolve", "reject", "cancel-first", "resolve-race"]));
    expect(seen.zombie).toStrictEqual(new Set(["resolve", "reject"]));
    expect(restartsWhileOpen).toBeGreaterThan(0);
  });
});

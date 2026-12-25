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
  readonly holdNext: (op: "seal" | "open") => void;
  readonly pendingCount: (op?: "seal" | "open") => number;
  readonly settlePending: (op: "seal" | "open", outcome: "resolve" | "reject") => void;
};

/** A device store whose next OS call can be held and answered after later model events. */
function controlledDevice(): ControlledDevice {
  const base = fakeDevice();
  type Pending = {
    readonly op: "seal" | "open";
    readonly resolve: () => void;
    readonly reject: () => void;
  };
  const pending: Pending[] = [];
  const holds = { seal: false, open: false };
  let mode: ControlledDevice["mode"] = "ok";
  const runSeal = (id: string, key: Uint8Array): Promise<Uint8Array> => {
    base.mode = mode;
    return base.store.seal(id, key);
  };
  const runOpen = (id: string, sealed: Uint8Array): Promise<Uint8Array> => {
    base.mode = mode;
    return base.store.open(id, sealed);
  };
  const defer = <T>(op: "seal" | "open", run: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolvePromise, rejectPromise) => {
      const remove = (entry: Pending): void => {
        const index = pending.indexOf(entry);
        if (index !== -1) {
          pending.splice(index, 1);
        }
      };
      const entry: Pending = {
        op,
        resolve: () => {
          remove(entry);
          void run().then(resolvePromise, rejectPromise);
        },
        reject: () => {
          remove(entry);
          rejectPromise(new KernelError("unavailable", "scripted device cancellation"));
        },
      };
      pending.push(entry);
    });
  return {
    calls: base.calls,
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
      const entry = pending.find((candidate) => candidate.op === op);
      if (entry === undefined) {
        throw new Error(`no pending device ${op}`);
      }
      if (outcome === "resolve") {
        entry.resolve();
      } else {
        entry.reject();
      }
    },
    store: {
      cancel: () => {
        for (const entry of [...pending]) {
          entry.reject();
        }
      },
      seal: (id, key) => {
        if (holds.seal) {
          holds.seal = false;
          return defer("seal", () => runSeal(id, key));
        }
        return runSeal(id, key);
      },
      open: (id, sealed) => {
        if (holds.open) {
          holds.open = false;
          return defer("open", () => runOpen(id, sealed));
        }
        return runOpen(id, sealed);
      },
    },
  };
}

function fakeDevice(): FakeDevice {
  const envelopes = new Map<string, { id: string; key: Uint8Array }>();
  const calls: Array<{ op: "seal" | "open"; id: string }> = [];
  let sequence = 0;
  const fake: FakeDevice = {
    calls,
    mode: "ok",
    envelopeCount: () => envelopes.size,
    store: {
      cancel: () => undefined,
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
  const factor = (await factorsOf(h)).find((entry) => entry["kind"] === kind);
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
  it("enrolls and rotates away the desktop device factor without losing password access", async () => {
    const device = fakeDevice();
    const h = createHarness({ device: device.store });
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
      device: device.store,
      store: h.store,
      anchor: h.anchor,
    });
    await restarted.settle();
    const deviceSession = str(
      ok(await restarted.call("vault.unlock", { factor: DEVICE })),
      "session",
    );
    expect(
      errCode(
        await restarted.call("wallet.exportMnemonic", { verify: DEVICE, walletId }, deviceSession),
      ),
    ).toBe("integrity");

    const withoutStore = createHarness({ store: h.store, anchor: h.anchor });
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

    const keyIdBefore = (await restarted.store.load()).meta?.keyId;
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
    expect((await restarted.store.load()).meta?.keyId).not.toBe(keyIdBefore);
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

    const locked = createHarness({ device: device.store, store: h.store, anchor: h.anchor });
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

  it("generates device states, restarts and late OS replies without losing password access", async () => {
    // The state machine under test is factor durability, not password stretching: this deterministic
    // function keeps generated sequences fast while preserving password equality and salt separation.
    const quickPbkdf2: Pbkdf2 = async (_hash, secret, salt, _iterations, length) => {
      await Promise.resolve();
      const out = new Uint8Array(length);
      let state = length + salt.length;
      for (const byte of [...secret, ...salt]) {
        state = (Math.imul(state, 1664525) + byte + 1013904223) >>> 0;
      }
      for (let index = 0; index < out.length; index += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[index] = state >>> 24;
      }
      return out;
    };
    const nextInt = (seed: { value: number }, modulo: number): number => {
      seed.value = (Math.imul(seed.value, 1664525) + 1013904223) >>> 0;
      return seed.value % modulo;
    };
    const outcomeOf = (value: number): 0 | 1 | 2 => {
      const modulo = value % 3;
      return modulo === 0 ? 0 : modulo === 1 ? 1 : 2;
    };
    const waitForPending = async (device: ControlledDevice, op: "seal" | "open"): Promise<void> => {
      for (let attempt = 0; attempt < 100 && device.pendingCount(op) === 0; attempt += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the kernel reaches the OS call asynchronously
        await new Promise<void>((resolve) => {
          setTimeout(resolve);
        });
      }
      if (device.pendingCount(op) === 0) {
        throw new Error(`the device ${op} call never reached the OS`);
      }
    };

    const lateOutcomes = {
      seal: new Set<"resolve" | "reject" | "cancel">(),
      open: new Set<"resolve" | "reject" | "cancel">(),
    };
    let lateOpenCount = 0;
    for (let variant = 0; variant < 8; variant += 1) {
      const device = controlledDevice();
      let harness: Harness | undefined = createHarness({
        device: device.store,
        pbkdf2: quickPbkdf2,
      });
      const store = harness.store;
      const anchor = harness.anchor;
      const established = await establish(harness);
      const walletId = established.walletId;
      let session: string | undefined = established.session;
      let enrolled = false;
      let locked = false;
      const random = { value: 0x9e3779b9 + variant * 97 };

      const spawn = async (): Promise<void> => {
        device.store.cancel();
        harness = createHarness({ device: device.store, store, anchor, pbkdf2: quickPbkdf2 });
        await harness.settle();
        session = undefined;
        locked = true;
      };
      const stop = (): void => {
        device.store.cancel();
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
        if (current === undefined) {
          return;
        }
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
        }
        await assertModel();
      };
      const unlock = async (useDevice: boolean, lateOutcome?: 0 | 1 | 2): Promise<void> => {
        const current = harness;
        if (current === undefined || !locked) {
          return;
        }
        const factor = useDevice ? DEVICE : password();
        const holdOpen =
          useDevice && enrolled && (lateOutcome !== undefined || nextInt(random, 2) === 0);
        if (holdOpen) {
          device.holdNext("open");
        }
        const request = current.call("vault.unlock", { factor });
        let outcome: 0 | 1 | 2 | undefined;
        if (holdOpen) {
          await waitForPending(device, "open");
          outcome = lateOutcome ?? outcomeOf(nextInt(random, 3));
          lateOutcomes.open.add(outcome === 0 ? "resolve" : outcome === 1 ? "reject" : "cancel");
          if (outcome === 0) {
            device.settlePending("open", "resolve");
          } else if (outcome === 1) {
            device.settlePending("open", "reject");
          } else {
            device.store.cancel();
          }
        }
        const response = await request;
        if (useDevice && !enrolled) {
          expect(errCode(response)).toBe("not-found");
        } else if (useDevice && device.mode !== "ok") {
          expect(errCode(response)).toBe(device.mode);
        } else if (outcome !== undefined && outcome !== 0) {
          expect(errCode(response)).toBe("unavailable");
          locked = true;
        } else {
          session = str(ok(response), "session");
          locked = false;
        }
        await assertModel();
      };
      const lateEnroll = async (lateOutcome?: 0 | 1 | 2): Promise<void> => {
        const current = harness;
        if (current === undefined || locked || enrolled || device.mode !== "ok") {
          await mutate(false);
          return;
        }
        device.holdNext("seal");
        const request = current.call(
          "vault.setAppLock",
          { enabled: false, verify: password() },
          session,
        );
        await waitForPending(device, "seal");
        const outcome = lateOutcome ?? outcomeOf(nextInt(random, 3));
        lateOutcomes.seal.add(outcome === 0 ? "resolve" : outcome === 1 ? "reject" : "cancel");
        if (outcome === 0) {
          device.settlePending("seal", "resolve");
        } else if (outcome === 1) {
          device.settlePending("seal", "reject");
        } else {
          device.store.cancel();
        }
        const response = await request;
        if (outcome === 0) {
          ok(response);
          enrolled = true;
        } else {
          expect(errCode(response)).toBe("unavailable");
        }
        await assertModel();
      };

      if ((variant & 1) !== 0) {
        await mutate(false);
        expect(enrolled).toBe(true);
      }
      if ((variant & 2) !== 0) {
        device.mode = "unavailable";
      }
      if ((variant & 4) !== 0) {
        await spawn();
      }

      let verificationChecked = false;
      for (let step = 0; step < 12; step += 1) {
        switch (nextInt(random, 9)) {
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
            stop();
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
            await lateEnroll();
            break;
          default:
            // oxlint-disable-next-line eslint/no-await-in-loop -- each generated action depends on the last state
            await unlock(nextInt(random, 2) === 0);
            break;
        }
        if (!verificationChecked && harness !== undefined && !locked && session !== undefined) {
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
      // oxlint-disable-next-line eslint/no-await-in-loop -- the forced enrollment follows the prepared state
      await lateEnroll(outcomeOf(variant));
      if (enrolled) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the late open starts from a stopped kernel
        await spawn();
        const openOutcome = outcomeOf(lateOpenCount);
        lateOpenCount += 1;
        // oxlint-disable-next-line eslint/no-await-in-loop -- the forced open follows the restart
        await unlock(true, openOutcome);
      }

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
      const status = ok(await finalHarness.call("status"));
      const wallets = field(status, "wallets") as ReadonlyArray<Record<string, ProtocolValue>>;
      expect(wallets.some((wallet) => wallet["walletId"] === walletId)).toBe(true);
      await assertModel();
    }
    expect(lateOutcomes.seal).toStrictEqual(new Set(["resolve", "reject", "cancel"]));
    expect(lateOutcomes.open).toStrictEqual(new Set(["resolve", "reject", "cancel"]));
  });
});

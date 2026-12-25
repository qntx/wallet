import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vite-plus/test";

import type { ProtocolValue } from "@qntx/wallet/protocol";

import { KernelError } from "../src/errors.ts";
import type { DeviceFactorStore, Random } from "../src/platform.ts";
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
});

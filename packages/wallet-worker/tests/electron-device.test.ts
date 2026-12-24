import { base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vite-plus/test";

import { createSafeStorageDevice, SafeStorageError } from "../src/electron/device.ts";
import type { SafeStorage } from "../src/electron/device.ts";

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
    for (const backend of ["basic_text", "unknown", "plaintext"]) {
      const storage = fakeStorage();
      storage.backend = backend;
      const device = createSafeStorageDevice(storage, "linux");
      await expect(failure(device.seal(FACTOR_ID, KEY))).resolves.toBe("unsupported");
      await expect(
        failure(device.open(FACTOR_ID, ciphertext(label(FACTOR_ID, KEY)))),
      ).resolves.toBe("unsupported");
      expect(storage.encryptCalls).toStrictEqual([]);
      expect(storage.decryptCalls).toBe(0);
    }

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
    const decryptCalls = storage.decryptCalls;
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
    for (const mismatch of mismatches) {
      await expect(failure(device.open(FACTOR_ID, mismatch))).resolves.toBe("factor-invalidated");
    }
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

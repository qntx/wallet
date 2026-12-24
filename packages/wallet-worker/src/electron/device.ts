import { base64urlnopad } from "@scure/base";

export type DeviceFailureCode = "unsupported" | "unavailable" | "factor-invalidated";

export class SafeStorageError extends Error {
  readonly code: DeviceFailureCode;

  constructor(code: DeviceFailureCode, message: string) {
    super(message);
    this.name = "SafeStorageError";
    this.code = code;
  }
}

export type SafeStorage = {
  readonly isAsyncEncryptionAvailable: () => Promise<boolean>;
  readonly encryptStringAsync: (plainText: string) => Promise<Uint8Array>;
  readonly decryptStringAsync: (
    encrypted: Uint8Array,
  ) => Promise<{ readonly result: string; readonly shouldReEncrypt: boolean }>;
  readonly getSelectedStorageBackend?: () => string;
};

export type SafeStorageDevice = {
  readonly available: () => Promise<boolean>;
  readonly seal: (factorId: string, key: Uint8Array) => Promise<Uint8Array>;
  readonly open: (factorId: string, sealed: Uint8Array) => Promise<Uint8Array>;
};

const FACTOR_ID = /^[a-f0-9]{32}$/;
const PREFIX = "qntx-device:1:";
const MAX_SEALED_KEK_BYTES = 512;
const REAL_LINUX_BACKENDS: ReadonlySet<string> = new Set([
  "gnome_libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6",
]);
const V10 = [0x76, 0x31, 0x30];
const V11 = [0x76, 0x31, 0x31];
const V12 = [0x76, 0x31, 0x32];

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean =>
  prefix.every((byte, index) => bytes[index] === byte);

function invalid(message: string): SafeStorageError {
  return new SafeStorageError("factor-invalidated", message);
}

function assertLinuxCiphertext(sealed: Uint8Array): void {
  if (startsWith(sealed, V11) || startsWith(sealed, V12)) {
    return;
  }
  // On Linux v10 is the hardcoded-password fallback; anything without a v11/v12 secret-service
  // tag is plaintext or an unknown provider. Neither may release a wrapping key.
  if (startsWith(sealed, V10)) {
    throw new SafeStorageError(
      "unsupported",
      "the Linux v10 fallback cannot protect this envelope",
    );
  }
  throw new SafeStorageError("unsupported", "no real Linux secret service protects this envelope");
}

export function createSafeStorageDevice(
  storage: SafeStorage,
  platform: NodeJS.Platform,
): SafeStorageDevice {
  const probe = async (): Promise<void> => {
    if (platform === "linux") {
      let backend: string | undefined;
      try {
        backend = storage.getSelectedStorageBackend?.();
      } catch {
        throw new SafeStorageError("unavailable", "Linux secret store backend cannot be read");
      }
      if (backend === undefined || !REAL_LINUX_BACKENDS.has(backend)) {
        throw new SafeStorageError("unsupported", "Linux secret store backend is not protected");
      }
    }
    let available: boolean;
    try {
      available = await storage.isAsyncEncryptionAvailable();
    } catch {
      throw new SafeStorageError("unavailable", "safeStorage availability probe failed");
    }
    if (!available) {
      throw new SafeStorageError("unavailable", "safeStorage is not available");
    }
  };

  return {
    async available() {
      try {
        await probe();
        return true;
      } catch {
        return false;
      }
    },

    async seal(factorId, key) {
      if (!FACTOR_ID.test(factorId) || key.byteLength !== 32) {
        throw invalid("invalid device factor input");
      }
      await probe();
      let sealed: Uint8Array;
      try {
        sealed = await storage.encryptStringAsync(
          `${PREFIX}${factorId}:${base64urlnopad.encode(key)}`,
        );
      } catch {
        throw new SafeStorageError("unavailable", "safeStorage encryption failed");
      }
      if (!(sealed instanceof Uint8Array) || sealed.byteLength < 1) {
        throw new SafeStorageError("unavailable", "safeStorage returned no ciphertext");
      }
      if (sealed.byteLength > MAX_SEALED_KEK_BYTES) {
        throw new SafeStorageError("unavailable", "safeStorage ciphertext exceeds the factor row");
      }
      if (platform === "linux") {
        assertLinuxCiphertext(sealed);
      }
      return new Uint8Array(sealed);
    },

    async open(factorId, sealed) {
      if (
        !FACTOR_ID.test(factorId) ||
        !(sealed instanceof Uint8Array) ||
        sealed.byteLength < 1 ||
        sealed.byteLength > MAX_SEALED_KEK_BYTES
      ) {
        throw invalid("invalid device envelope");
      }
      if (platform === "linux") {
        assertLinuxCiphertext(sealed);
      }
      await probe();
      let decrypted: { readonly result: string; readonly shouldReEncrypt: boolean };
      try {
        decrypted = await storage.decryptStringAsync(sealed);
      } catch (error) {
        if (error instanceof Error && error.message.includes("temporarily unavailable")) {
          throw new SafeStorageError("unavailable", "safeStorage is temporarily unavailable");
        }
        throw invalid("device envelope cannot be opened");
      }
      const prefix = `${PREFIX}${factorId}:`;
      if (!decrypted.result.startsWith(prefix)) {
        throw invalid("device envelope mismatch");
      }
      const encoded = decrypted.result.slice(prefix.length);
      let key: Uint8Array;
      try {
        key = base64urlnopad.decode(encoded);
      } catch {
        throw invalid("device envelope key encoding is invalid");
      }
      if (key.byteLength !== 32 || base64urlnopad.encode(key) !== encoded) {
        key.fill(0);
        throw invalid("device envelope key is invalid");
      }
      // `shouldReEncrypt` deliberately changes nothing here: this unlock uses the decrypted key,
      // while the stored row remains the ciphertext it committed.
      return key;
    },
  };
}

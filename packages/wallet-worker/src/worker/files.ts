/**
 * The fs primitives the Electron kernel's file store and anchor share: whole-file reads and a
 * serialized compare-and-swap replace (temp file + fsync + rename + directory fsync). There are no
 * file locks — the single writer is the one kernel process, which the main process guarantees (one
 * kernel per app plus the single-instance lock). A stale `.tmp` from a crash mid-commit is simply
 * overwritten by the next replace.
 */
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";

import type { KernelFile, VaultAnchor } from "@qntx/wallet-kernel";

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

export function fileOf(path: string): KernelFile {
  const read = (): Uint8Array | undefined => {
    try {
      // readFileSync returns a Buffer — a view over a shared pool for small files. Copy into
      // an exact Uint8Array: the bytes are the vault image, compared byte-for-byte by the CAS.
      const buffer = readFileSync(path);
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).slice();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  };
  return {
    read,
    replace: (next, expected) => {
      const current = read();
      const matches =
        current === undefined
          ? expected === undefined
          : expected !== undefined && equalBytes(current, expected);
      if (!matches) {
        return false;
      }
      const temporary = `${path}.tmp`;
      const fd = openSync(temporary, "w", 0o600);
      try {
        let written = 0;
        while (written < next.length) {
          written += writeSync(fd, next, written, next.length - written);
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
      // Windows skips the directory fsync: libuv's rename is MoveFileExW(MOVEFILE_REPLACE_EXISTING),
      // which Node does not document as atomic, and directories cannot be opened for fsync there.
      if (process.platform !== "win32") {
        const directory = openSync(dirname(path), "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
      return true;
    },
  };
}

/** The anchor primitive is synchronous (a few bytes in one file); this is only an async wrapper. */
export function fileAnchor(file: KernelFile): VaultAnchor {
  return {
    // oxlint-disable-next-line typescript/require-await -- errors must reject, not throw synchronously
    async read() {
      return file.read();
    },
    // oxlint-disable-next-line typescript/require-await -- errors must reject, not throw synchronously
    async replace(next, expected) {
      return file.replace(next, expected);
    },
  };
}

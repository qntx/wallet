import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createFileStore } from "@qntx/wallet-kernel";

import { fileAnchor, fileOf } from "../src/worker/files.ts";

// renameSync fails once while `state.armed` — a crash between the tmp write and the rename.
const state = { armed: false };
vi.mock("node:fs", async (importOriginal) => {
  // oxlint-disable-next-line typescript/consistent-type-imports -- importOriginal's generic needs the module type inline
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    renameSync: (from: string, to: string) => {
      if (state.armed) {
        state.armed = false;
        throw new Error("simulated crash before rename");
      }
      original.renameSync(from, to);
    },
  };
});

const META = {
  format: 6,
  revision: 1,
  keyId: "0123456789abcdef0123456789abcdef",
};

const RECORD = {
  kind: "entropy",
  id: "w1",
  header: "{}",
  sealed: new Uint8Array(16),
} as const;

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qntx-files-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("fileOf", () => {
  it("reads a missing file as undefined", () => {
    expect(fileOf(join(tempDir(), "vault.cbor")).read()).toBeUndefined();
  });

  it("round-trips exact bytes", () => {
    const path = join(tempDir(), "vault.cbor");
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(fileOf(path).replace(bytes, undefined)).toBe(true);
    expect(fileOf(path).read()).toStrictEqual(bytes);
  });

  it("a CAS mismatch writes nothing", () => {
    const path = join(tempDir(), "vault.cbor");
    const first = Uint8Array.from([1, 2, 3]);
    const stale = Uint8Array.from([9, 9, 9]);
    const evil = Uint8Array.from([4, 4, 4]);
    expect(fileOf(path).replace(first, undefined)).toBe(true);
    expect(fileOf(path).replace(evil, stale)).toBe(false);
    expect(fileOf(path).read()).toStrictEqual(first);
    // The file must not exist for an expected-undefined CAS.
    expect(fileOf(path).replace(evil, undefined)).toBe(false);
    expect(fileOf(path).read()).toStrictEqual(first);
  });

  it("a stale .tmp does not affect reads and is overwritten by the next replace", () => {
    const dir = tempDir();
    const path = join(dir, "vault.cbor");
    writeFileSync(`${path}.tmp`, Uint8Array.from([7, 7, 7]));
    expect(fileOf(path).read()).toBeUndefined();
    const bytes = Uint8Array.from([1, 2, 3]);
    expect(fileOf(path).replace(bytes, undefined)).toBe(true);
    expect(fileOf(path).read()).toStrictEqual(bytes);
    // The rename consumed the tmp — the stale bytes never surface.
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("writes mode 0o600 on POSIX", () => {
    const path = join(tempDir(), "vault.cbor");
    expect(fileOf(path).replace(Uint8Array.from([1]), undefined)).toBe(true);
    // oxlint-disable-next-line eslint/no-bitwise -- permission bits are a bitmask by definition
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("fileAnchor", () => {
  it("reads undefined when missing and compare-and-swaps like the native anchor", async () => {
    const path = join(tempDir(), "anchor.bin");
    const anchor = fileAnchor(fileOf(path));
    await expect(anchor.read()).resolves.toBeUndefined();
    const first = Uint8Array.from([1, 2, 3]);
    await expect(anchor.replace(first, undefined)).resolves.toBe(true);
    await expect(anchor.read()).resolves.toStrictEqual(first);
    await expect(anchor.replace(Uint8Array.from([9]), undefined)).resolves.toBe(false);
    await expect(anchor.read()).resolves.toStrictEqual(first);
  });
});

describe("createFileStore over fileOf", () => {
  it("a crash between write and rename keeps the old image; the retry commit succeeds", async () => {
    const dir = tempDir();
    const path = join(dir, "vault.cbor");
    const store = createFileStore(fileOf(path));
    await store.commit([{ op: "init", meta: META }]);
    await store.commit([
      { op: "expect-revision", revision: 1 },
      { op: "put-record", record: { ...RECORD } },
    ]);
    const loaded = await store.load();
    expect(loaded.records).toHaveLength(1);

    // The crash: replace throws after the tmp write, before the rename. The committed file
    // still holds the first image and a stale tmp remains.
    state.armed = true;
    await expect(
      store.commit([
        { op: "expect-revision", revision: 2 },
        { op: "put-record", record: { ...RECORD, id: "w2" } },
      ]),
    ).rejects.toThrow("simulated crash before rename");

    const reloaded = createFileStore(fileOf(path));
    const image = await reloaded.load();
    expect(image.records.map((record) => record.id)).toStrictEqual(["w1"]);
    expect(image.meta?.revision).toBe(2);

    // The retry — past the stale tmp — commits on top of the old image.
    await reloaded.commit([
      { op: "expect-revision", revision: 2 },
      { op: "put-record", record: { ...RECORD, id: "w2" } },
    ]);
    const reloaded2 = await reloaded.load();
    expect(reloaded2.records).toHaveLength(2);
  });
});

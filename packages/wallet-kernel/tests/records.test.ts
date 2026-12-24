import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { nobleBackend } from "@qntx/nostr";

import {
  encodeNostrKeyHeader,
  encodeSyncKeyHeader,
  parseNostrKeyHeader,
  parseSyncKeyHeader,
} from "../src/modules/nostr/record.ts";
import { encodeSessionHeader, parseSessionHeader } from "../src/modules/sessions/record.ts";
import { encodeHardwareHeader, parseHardwareHeader } from "../src/modules/signers/record.ts";
import type { KernelPlatform } from "../src/platform.ts";
import { createMemoryAnchor } from "../src/vault/anchor.ts";
import {
  encodeHeader,
  parseBackupKeyHeader,
  parseDataKeyHeader,
  parseEntropyHeader,
  parseKeystoreFactorHeader,
  parseKeyHeader,
  parsePasskeyFactorHeader,
  parsePasswordFactorHeader,
  parseSlip39Header,
} from "../src/vault/headers.ts";
import { createMemoryStore } from "../src/vault/memory.ts";
import type { StoreOp, StoredFactor } from "../src/vault/store.ts";
import { establishOps } from "../src/vault/vault.ts";
import { fixedRandom, loadVectors, quickArgon2id, subtlePbkdf2 } from "./helpers.ts";

type VectorCase = {
  readonly name: string;
  readonly kind: string;
  readonly input: Record<string, unknown>;
  readonly text: string;
};
const { vectors } = loadVectors("records.json") as { vectors: VectorCase[] };
const byKind = (kind: string): VectorCase[] => vectors.filter((v) => v.kind === kind);

describe("record and factor header vectors", () => {
  it.each(byKind("entropy"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseEntropyHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("slip39"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseSlip39Header(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("data-key"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseDataKeyHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("key"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseKeyHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("session-key"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseSessionHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeSessionHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("hardware-wallet"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseHardwareHeader(vector.text);
    // The header stores the fingerprint as hex; the parsed shape carries the bytes.
    expect({ ...parsed, fingerprint: bytesToHex(parsed.fingerprint) }).toStrictEqual(vector.input);
    expect(encodeHardwareHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("nostr-derived"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseNostrKeyHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeNostrKeyHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("nostr-sync-key"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseSyncKeyHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeSyncKeyHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("factor-password"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parsePasswordFactorHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("backup-key"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseBackupKeyHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("factor-passkey"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parsePasskeyFactorHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each(byKind("factor-keystore"))("$name encodes and parses byte-for-byte", (vector) => {
    const parsed = parseKeystoreFactorHeader(vector.text);
    expect(parsed).toStrictEqual(vector.input);
    expect(encodeHeader(parsed)).toBe(vector.text);
  });

  it.each([
    ["a string spent", { spent: "0" }],
    ["a numeric spent", { spent: 0 }],
    ["an array spent", { spent: [] }],
    ["a string limits", { limits: "x" }],
  ])("a session header with %s fails to parse", (_name, extra) => {
    /* `limits`/`spent` are sealed objects, never scalars or arrays — the grammar check is what
       stops a non-object field reaching the metering parser as an opaque value. */
    const base = JSON.parse(sessionKeyVectorText()) as Record<string, unknown>;
    expect(() => parseSessionHeader(JSON.stringify({ ...base, ...extra }))).toThrow(
      "invalid vault header",
    );
  });
});

const sessionKeyVectorText = (): string => {
  const [vector] = byKind("session-key");
  if (vector === undefined) {
    throw new Error("no session-key vector");
  }
  return vector.text;
};

const metaVector = vectors.find((v) => v.kind === "meta");
const metaKeyId = metaVector?.input["keyId"];
if (metaVector === undefined || typeof metaKeyId !== "string") {
  throw new Error("records.json has no meta vector with a string keyId");
}

function initMeta(ops: StoreOp[]) {
  const [init] = ops;
  if (init === undefined || init.op !== "init") {
    throw new Error("establishOps produced no init op");
  }
  return init.meta;
}

describe("vault meta vector", () => {
  it("establishOps writes the vector meta shape and key order", () => {
    const platform: KernelPlatform = {
      random: fixedRandom(hexToBytes(metaKeyId)),
      now: () => 0,
      elapsed: () => 0,
      setTimer: () => () => {},
      pbkdf2: subtlePbkdf2,
      argon2id: quickArgon2id,
      store: createMemoryStore(),
      anchor: createMemoryAnchor(),
      policy: { maxSessionMs: 0, maxScryptLogN: 20, idle: { ms: 0, activity: "presence" } },
      keystore: undefined,
      device: undefined,
      passkey: undefined,
      card: undefined,
      secureInput: undefined,
      backends: {
        spark: async () => {
          await Promise.resolve();
          throw new Error("no spark backend");
        },
        nostr: nobleBackend,
      },
    };
    const factor: StoredFactor = {
      kind: "password",
      id: "00112233445566778899aabbccddeeff",
      header: "{}",
      sealed: new Uint8Array([0x02]),
    };
    const { ops } = establishOps(platform, [factor], [], 1);
    const meta = initMeta(ops);
    expect(meta).toStrictEqual(metaVector.input);
    expect(JSON.stringify(meta)).toBe(metaVector.text);
  });
});

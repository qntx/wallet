// oxlint-disable vitest/no-conditional-in-test -- property oracles are inherently conditional
// oxlint-disable vitest/expect-expect -- the never-throw properties assert by completing
/**
 * `@qntx/wallet-engine/connect/protocol` — the version-1 bridge envelope. Every vector of
 * vectors/connect-protocol.json round-trips or rejects exactly as named; the parser never throws; a
 * valid request survives encode→parse unchanged; any mutation of one kills it.
 */
import { readFileSync } from "node:fs";

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  BRIDGE_EVENTS,
  BRIDGE_PROVIDERS,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  encodeMessage,
  parseReply,
  parseRequest,
  reviveBytes,
} from "../src/connect/protocol.ts";
import type { BridgeRequest } from "../src/connect/protocol.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../../vectors/connect-protocol.json", import.meta.url), "utf8"),
) as {
  requests: {
    accept: Array<{ name: string; data: string }>;
    reject: Array<{ name: string; data: string }>;
  };
  replies: {
    accept: Array<{ name: string; data: string }>;
    reject: Array<{ name: string; data: string }>;
  };
};

describe("parseRequest vectors", () => {
  it.each(vectors.requests.accept.map((c) => [c.name, c.data] as const))(
    "accepts %s",
    (_name, data) => {
      expect(parseRequest(data)).toBeDefined();
    },
  );

  it.each(vectors.requests.reject.map((c) => [c.name, c.data] as const))(
    "rejects %s",
    (_name, data) => {
      expect(parseRequest(data)).toBeUndefined();
    },
  );
});

describe("parseReply vectors", () => {
  it.each(vectors.replies.accept.map((c) => [c.name, c.data] as const))(
    "accepts %s",
    (_name, data) => {
      expect(parseReply(data)).toBeDefined();
    },
  );

  it.each(vectors.replies.reject.map((c) => [c.name, c.data] as const))(
    "rejects %s",
    (_name, data) => {
      expect(parseReply(data)).toBeUndefined();
    },
  );
});

const DOC = "3f7b2e1c-1a2b-4c3d-8e4f-000000000001";

const hexArb = (length: number): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(..."0123456789abcdef".split("")), {
      minLength: length,
      maxLength: length,
    })
    .map((chars) => chars.join(""));

const docArb = fc
  .tuple(
    hexArb(8),
    hexArb(4),
    hexArb(3),
    hexArb(3),
    hexArb(12),
    fc.constantFrom("8", "9", "a", "b"),
  )
  .map(([a, b, c, d, e, variant]) => `${a}-${b}-4${c}-${variant}${d}-${e}`);

const methodArb = fc.string({
  minLength: 1,
  maxLength: 128,
  unit: fc.integer({ min: 0x21, max: 0x7e }).map((code) => String.fromCodePoint(code)),
});

/* Values as they read back from JSON text — `-0` never survives the wire, so it is not generated. */
const jsonArb = fc.json().map((text): unknown => JSON.parse(text));

const requestArb: fc.Arbitrary<BridgeRequest> = fc
  .record({
    qntx: fc.constant(1 as const),
    doc: docArb,
    id: fc.integer({ min: 1, max: 2 ** 53 - 1 }),
    provider: fc.constantFrom(...BRIDGE_PROVIDERS),
    method: methodArb,
  })
  /* fast-check records may carry a null prototype; the wire never does. */
  .map((request) => structuredClone(request));

describe("parseRequest properties", () => {
  it("parseRequest(encodeMessage(r)) deep-equals r for arbitrary valid requests", async () => {
    await fc.assert(
      fc.property(requestArb, fc.option(jsonArb, { nil: undefined }), (request, params) => {
        const full = params === undefined ? request : { ...request, params };
        expect(parseRequest(encodeMessage(full))).toStrictEqual(full);
      }),
    );
  });

  it("never throws on arbitrary strings", async () => {
    await fc.assert(
      fc.property(fc.string(), (data) => {
        parseRequest(data);
        parseReply(data);
      }),
    );
  });

  it("never throws on arbitrary JSON", async () => {
    await fc.assert(
      fc.property(fc.anything(), (value) => {
        const data = JSON.stringify(value) ?? "undefined";
        parseRequest(data);
        parseReply(data);
      }),
    );
  });

  it("a Uint8Array param round-trips as a __bytes envelope", () => {
    const request: BridgeRequest = {
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "solana",
      method: "solana:signMessage",
      params: { message: new Uint8Array([0xde, 0xad]) } as never,
    };
    const encoded = encodeMessage(request);
    expect(encoded).toContain('"__bytes":"dead"');
    expect(parseRequest(encoded)).toStrictEqual({
      ...request,
      params: { message: { __bytes: "dead" } },
    });
  });

  it("a mutated field is accepted iff the replacement is itself valid for the field", async () => {
    const base: BridgeRequest = {
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "eip1193",
      method: "eth_chainId",
    };
    const DOC_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const validFor: Record<string, (value: unknown) => boolean> = {
      qntx: (value) => value === 1,
      doc: (value) => typeof value === "string" && DOC_RE.test(value),
      id: (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1,
      provider: (value) => (BRIDGE_PROVIDERS as ReadonlyArray<unknown>).includes(value),
      method: (value) => typeof value === "string" && /^[\u0021-\u007E]{1,128}$/.test(value),
    };
    await fc.assert(
      fc.property(
        fc.anything(),
        fc.constantFrom("qntx", "doc", "id", "provider", "method"),
        (value, field) => {
          const mutated: Record<string, unknown> = structuredClone(base);
          mutated[field] = value;
          const accepted = parseRequest(JSON.stringify(mutated)) !== undefined;
          expect(accepted).toBe(validFor[field]?.(value) ?? false);
          /* Dropping the field entirely is always a missing-key reject. */
          const dropped: Record<string, unknown> = structuredClone(base);
          // oxlint-disable-next-line typescript/no-dynamic-delete -- the oracle drops an arbitrary field
          delete dropped[field];
          expect(parseRequest(JSON.stringify(dropped))).toBeUndefined();
        },
      ),
    );
  });

  it("an arbitrary extra key is always rejected", async () => {
    const base: BridgeRequest = {
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "eip1193",
      method: "eth_chainId",
    };
    await fc.assert(
      fc.property(
        fc
          .string()
          .filter((key) => !["qntx", "doc", "id", "provider", "method", "params"].includes(key)),
        jsonArb,
        (key, value) => {
          expect(parseRequest(JSON.stringify({ ...base, [key]: value }))).toBeUndefined();
        },
      ),
    );
  });
});

describe("encodeMessage", () => {
  it("throws a RangeError on a request the parser would reject", () => {
    for (const bad of [
      { qntx: 1 as const, doc: "not-a-uuid", id: 1, provider: "eip1193", method: "eth_chainId" },
      { qntx: 1 as const, doc: DOC, id: 0, provider: "eip1193", method: "eth_chainId" },
      { qntx: 1 as const, doc: DOC, id: 1, provider: "bogus", method: "eth_chainId" },
      { qntx: 1 as const, doc: DOC, id: 1, provider: "eip1193", method: "has space" },
      {
        qntx: 1 as const,
        doc: DOC,
        id: 1,
        provider: "eip1193",
        method: "eth_chainId",
        params: "x".repeat(MAX_MESSAGE_BYTES),
      },
    ]) {
      expect(() => encodeMessage(bad)).toThrow(RangeError);
    }
  });

  it("throws a RangeError on a reply the parser would reject", () => {
    for (const bad of [
      /* An error reply with a non-integer code. */
      { qntx: 1 as const, doc: DOC, id: 4, error: { code: 1.5, message: "bad" } },
      /* An unknown event name. */
      { qntx: 1 as const, doc: DOC, event: "bogus", data: null },
      /* A result with a malformed document id. */
      { qntx: 1 as const, doc: "not-a-uuid", id: 4, result: "0x1" },
    ]) {
      expect(() => encodeMessage(bad as never)).toThrow(RangeError);
    }
  });

  it("encodes an undefined result as null with the key present", () => {
    const encoded = encodeMessage({ qntx: 1, doc: DOC, id: 4, result: undefined });
    expect(JSON.parse(encoded)).toStrictEqual({ qntx: 1, doc: DOC, id: 4, result: null });
  });

  it("does not throw on replies", () => {
    expect(encodeMessage({ qntx: 1, doc: DOC, id: 1, result: "0x1" })).toContain('"result":"0x1"');
    expect(encodeMessage({ qntx: 1, event: "connect", data: null })).toContain('"event":"connect"');
  });
});

describe("reviveBytes", () => {
  it("restores __bytes envelopes deeply and leaves everything else untouched", () => {
    const input = {
      signature: { __bytes: "deadBEEF" },
      nested: [
        { __bytes: "00" },
        { __bytes: "odd" },
        { other: 1 },
        { __bytes: "zz" },
        { __bytes: "abc" },
      ],
      plain: "text",
    };
    const out = reviveBytes(input) as {
      signature: Uint8Array;
      nested: [Uint8Array, object, object, object, object];
    };
    expect(out.signature).toBeInstanceOf(Uint8Array);
    expect([...out.signature]).toStrictEqual([0xde, 0xad, 0xbe, 0xef]);
    expect([...out.nested[0]]).toStrictEqual([0]);
    /* Odd-length and non-hex envelopes stay objects. */
    expect(out.nested[1]).toStrictEqual({ __bytes: "odd" });
    expect(out.nested[2]).toStrictEqual({ other: 1 });
    expect(out.nested[3]).toStrictEqual({ __bytes: "zz" });
    /* Odd-length all-hex stays an object too. */
    expect(out.nested[4]).toStrictEqual({ __bytes: "abc" });
    expect(input.signature).toStrictEqual({ __bytes: "deadBEEF" });
  });

  const nest = (depth: number, kind: "array" | "object", leaf: unknown): unknown => {
    let value = leaf;
    for (let i = 0; i < depth; i += 1) {
      value = kind === "array" ? [value] : { a: value };
    }
    return value;
  };

  it("revives up to depth 64 and rejects depth 65 or deeper with RangeError", () => {
    for (const kind of ["array", "object"] as const) {
      const ok = reviveBytes(nest(64, kind, { __bytes: "dead" }));
      let cursor = ok;
      for (let i = 0; i < 64; i += 1) {
        cursor = kind === "array" ? (cursor as unknown[])[0] : (cursor as { a: unknown }).a;
      }
      expect(cursor).toBeInstanceOf(Uint8Array);
      expect([...(cursor as Uint8Array)]).toStrictEqual([0xde, 0xad]);
      expect(() => reviveBytes(nest(65, kind, { __bytes: "dead" }))).toThrow(RangeError);
      expect(() => reviveBytes(nest(500, kind, { __bytes: "dead" }))).toThrow(RangeError);
    }
  });

  it("enforces the depth-64 cap for arbitrary array and object nesting", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 160 }),
        fc.constantFrom("array" as const, "object" as const),
        (depth, kind) => {
          const input = nest(depth, kind, { __bytes: "0a" });
          const result = (() => {
            try {
              let cursor = reviveBytes(input);
              for (let i = 0; i < depth; i += 1) {
                cursor = kind === "array" ? (cursor as unknown[])[0] : (cursor as { a: unknown }).a;
              }
              return cursor instanceof Uint8Array && cursor.length === 1 && cursor[0] === 0x0a
                ? "revived"
                : "wrong";
            } catch (error) {
              return error instanceof RangeError ? "range-error" : "other-error";
            }
          })();
          expect(result).toBe(depth <= 64 ? "revived" : "range-error");
        },
      ),
    );
  });
});

describe("host provider and events", () => {
  it("accepts host requests and host:* events with and without doc", () => {
    expect(BRIDGE_PROVIDERS).toContain("host");
    const hostEvents = ["host:back", "host:visibilityChanged", "host:accountChanged"] as const;
    for (const event of hostEvents) {
      expect(BRIDGE_EVENTS).toContain(event);
      expect(parseReply(JSON.stringify({ qntx: 1, event, data: null }))).toBeDefined();
      expect(parseReply(JSON.stringify({ qntx: 1, doc: DOC, event, data: null }))).toBeDefined();
    }
    const req = JSON.stringify({
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "host",
      method: "ready",
      params: { sdkVersion: "1.0.0" },
    });
    expect(parseRequest(req)).toStrictEqual({
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "host",
      method: "ready",
      params: { sdkVersion: "1.0.0" },
    });
  });
});

describe("the module is zero-dependency", () => {
  it("has no import, require or re-export statements", () => {
    const source = readFileSync(new URL("../src/connect/protocol.ts", import.meta.url), "utf8");
    expect(/^\s*import\s/m.test(source)).toBe(false);
    expect(/^\s*export\s+[^=]*\bfrom\b/m.test(source)).toBe(false);
    expect(/\(require\(|[^.\w]require\(/.test(source)).toBe(false);
  });

  it("exposes version 1, the provider and event sets", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(BRIDGE_PROVIDERS).toContain("eip1193");
    expect(BRIDGE_EVENTS).toContain("chainChanged");
  });
});

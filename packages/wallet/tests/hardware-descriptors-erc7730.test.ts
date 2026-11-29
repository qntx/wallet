import { encodeAbiParameters } from "viem";
// oxlint-disable typescript/require-await -- fetch stubs are async even when they answer synchronously
// oxlint-disable vitest/no-conditional-in-test -- byte expectations normalise absence with a fallback
// oxlint-disable vitest/prefer-each -- the drop table mutates whole schema entries, not simple inputs
/**
 * ERC-7730 host resolution, mutation-table style: instruction bytes are compared against
 * hand-computed DMK wire formats, the binary-path evaluator against gtp_data_path.c semantics, and
 * transport failures must propagate while wrong-shape entries drop.
 */
import { describe, expect, it } from "vite-plus/test";

import { evaluateBinaryPath } from "../src/hardware/descriptors/calldata.ts";
import { calDescriptorSource } from "../src/hardware/descriptors/index.ts";
import type { ChainSignRequest } from "../src/protocol/index.ts";

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const account = {
  kind: "hd",
  walletId: "ab".repeat(8),
  groupIndex: 0,
  template: "evm.bip44",
} as const;
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (value: string): Uint8Array =>
  new Uint8Array((value.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)));
const utf8 = (value: string): string => hex(new TextEncoder().encode(value));

const typedRequest = (doc: unknown): ChainSignRequest => ({
  kind: "evm.typed-data",
  network: "eip155:1",
  account,
  typedData: JSON.stringify(doc),
});
const doc = {
  types: { EIP712Domain: [{ name: "verifyingContract", type: "address" }] },
  primaryType: "Mail",
  domain: { verifyingContract: USDC },
  message: { owner: `0x${"11".repeat(20)}`, token: `0x${"22".repeat(20)}` },
};

// a fixed 3-byte pseudo signature keeps hand-computed expectations short
const sig = "a1b2c3";
const sigTail = `03${sig}`;
const withName = (name: string, tail: string): string => {
  const encoded = utf8(name);
  return `${(encoded.length / 2).toString(16).padStart(2, "0")}${encoded}${tail}`;
};
const instruction = (fields: Record<string, unknown>): Record<string, unknown> => ({
  signatures: { prod: sig },
  ...fields,
});
const schema = (instructions: ReadonlyArray<Record<string, unknown>>) => ({
  instructions,
});
const schemaHash = "00".repeat(28);
const dappsBody = (entries: Record<string, unknown>): unknown => [
  { descriptors_eip712: { [USDC]: { [schemaHash]: entries } } },
];
const typedSource = (body: unknown, options: Record<string, unknown> = {}) => {
  const urls: string[] = [];
  const fetchStub = (async (input: unknown) => {
    urls.push(input instanceof URL ? input.href : String(input));
    return Response.json(body);
  }) as typeof globalThis.fetch;
  return {
    urls,
    source: calDescriptorSource({ fetch: fetchStub, originToken: "t", ...options }),
  };
};

describe("typed-data instruction mapping", () => {
  it("maps every instruction kind to exact DMK wire bytes", async () => {
    const body = dappsBody(
      schema([
        instruction({ type: "message", display_name: "Review op", field_mappers_count: 5 }),
        instruction({ type: "field", field_path: "a", display_name: "Raw", format: "raw" }),
        instruction({ type: "field", field_path: "b", display_name: "When", format: "datetime" }),
        instruction({
          type: "field",
          field_path: "c",
          display_name: "",
          format: "token",
          coin_ref: 1,
        }),
        instruction({
          type: "field",
          field_path: "d",
          display_name: "Amt",
          format: "amount",
          coin_ref: 1,
        }),
        instruction({
          type: "field",
          field_path: "e",
          display_name: "Spender",
          format: "trusted-name",
          name_types: ["EOA", "CONTRACT"],
          name_sources: ["CAL"],
          descriptor: `${"00".repeat(10)}010203`,
        }),
      ]),
    );
    const { source } = typedSource(body);
    const out = await source(typedRequest(doc));
    const entry = out?.typedData?.[0];
    expect(entry).toBeDefined();
    // message info: u8 len ‖ name ‖ u8 field_mappers_count ‖ sigLen ‖ sig
    expect(hex(entry?.info ?? new Uint8Array(0))).toBe(withName("Review op", `05${sigTail}`));
    const byPath = new Map((entry?.filters ?? []).map((f) => [f.path, f]));
    expect(hex(byPath.get("a")?.data ?? new Uint8Array(0))).toBe(withName("Raw", sigTail));
    expect(byPath.get("a")?.kind).toBe(0xff);
    expect(hex(byPath.get("b")?.data ?? new Uint8Array(0))).toBe(withName("When", sigTail));
    expect(byPath.get("b")?.kind).toBe(0xfc);
    // token join: u8 coin_ref ‖ sigLen ‖ sig — no display name
    expect(hex(byPath.get("c")?.data ?? new Uint8Array(0))).toBe(`01${sigTail}`);
    expect(byPath.get("c")?.kind).toBe(0xfd);
    expect(hex(byPath.get("d")?.data ?? new Uint8Array(0))).toBe(withName("Amt", `01${sigTail}`));
    expect(byPath.get("d")?.kind).toBe(0xfe);
    // trusted name: u8 len ‖ name ‖ u8 typesCount ‖ type bytes ‖ u8 sourcesCount ‖ source bytes ‖ sig
    expect(hex(byPath.get("e")?.data ?? new Uint8Array(0))).toBe(
      withName("Spender", `0201020103${sigTail}`),
    );
    expect(byPath.get("e")?.kind).toBe(0xfb);
  });

  const message = instruction({ type: "message", display_name: "Op", field_mappers_count: 1 });
  const fieldA = instruction({ type: "field", field_path: "a", display_name: "A", format: "raw" });
  const base = [message, fieldA];
  const drops = {
    "unknown instruction format": schema([
      ...base,
      instruction({ type: "field", field_path: "z", display_name: "Z", format: "unit" }),
    ]),
    "calldata instruction": schema([
      ...base,
      instruction({ type: "calldata", field_path: "z", display_name: "Z" }),
    ]),
    "missing signature for the mode": schema([{ ...message, signatures: { test: sig } }, fieldA]),
    "token coin_ref out of range": schema([
      message,
      instruction({
        type: "field",
        field_path: "a",
        display_name: "A",
        format: "token",
        coin_ref: 300,
      }),
    ]),
    "no message instruction": schema([fieldA]),
  };
  for (const [name, entry] of Object.entries(drops)) {
    it(`drops only the mutated schema entry: ${name}`, async () => {
      const body = [
        {
          descriptors_eip712: {
            [USDC]: { [schemaHash]: entry, [`11${schemaHash.slice(2)}`]: schema(base) },
          },
        },
      ];
      const { source } = typedSource(body);
      const out = await source(typedRequest(doc));
      // the untouched sibling schema still resolves
      expect(out?.typedData?.length).toBe(1);
      expect(out?.typedData?.[0]?.schemaHash).toBe(`11${schemaHash.slice(2)}`);
    });
  }

  it("selects the signature of the configured mode", async () => {
    const body = dappsBody(
      schema([
        { ...message, signatures: { prod: "aa", test: "bb" } },
        { ...base[1], signatures: { prod: "cc", test: "dd" } },
      ]),
    );
    const prod = typedSource(body);
    const test = typedSource(body, { mode: "test" });
    const prodOut = await prod.source(typedRequest(doc));
    const testOut = await test.source(typedRequest(doc));
    expect(hex(prodOut?.typedData?.[0]?.info ?? new Uint8Array(0))).toContain("01aa");
    expect(hex(testOut?.typedData?.[0]?.info ?? new Uint8Array(0))).toContain("01bb");
  });

  it("caps candidates at 8 and token lookups at 4", async () => {
    const schemas: Record<string, unknown> = {};
    for (let i = 0; i < 10; i += 1) {
      schemas[`${i.toString(16).padStart(2, "0")}${schemaHash.slice(2)}`] = schema([
        message,
        instruction({
          type: "field",
          field_path: "token",
          display_name: "",
          format: "token",
          coin_ref: 0,
        }),
      ]);
    }
    let tokenLookups = 0;
    const fetchStub = (async (input: unknown) => {
      const url = String(input instanceof URL ? input.href : input);
      if (url.includes("/tokens")) {
        tokenLookups += 1;
        return Response.json([]);
      }
      return Response.json([{ descriptors_eip712: { [USDC]: schemas } }]);
    }) as typeof globalThis.fetch;
    const source = calDescriptorSource({ fetch: fetchStub, originToken: "t" });
    const out = await source(typedRequest(doc));
    expect(out?.typedData?.length).toBe(8);
    expect(tokenLookups).toBeLessThanOrEqual(4);
  });

  it("never queries /dapps without an origin token and propagates transport failures", async () => {
    const urls: string[] = [];
    const fail = (async (input: unknown) => {
      urls.push(String(input instanceof URL ? input.href : input));
      return new Response("x", { status: 500 });
    }) as typeof globalThis.fetch;
    const noToken = calDescriptorSource({ fetch: fail });
    // no origin token: dapps is never called and resolution is empty
    await expect(noToken(typedRequest(doc))).resolves.toBeUndefined();
    expect(urls.some((u) => u.includes("/dapps"))).toBe(false);
    // with a token: the HTTP failure propagates
    const withToken = calDescriptorSource({ fetch: fail, originToken: "t" });
    await expect(withToken(typedRequest(doc))).rejects.toThrow("HTTP 500");
  });

  it("propagates malformed JSON and drops wrong-shape entries", async () => {
    const garbage = (async () => new Response("not json")) as typeof globalThis.fetch;
    await expect(
      calDescriptorSource({ fetch: garbage, originToken: "t" })(typedRequest(doc)),
    ).rejects.toThrow(/./);
    const mixed = (async () =>
      Response.json([
        "wrong-shape-entry",
        { descriptors_eip712: { [USDC]: { [schemaHash]: schema(base) } } },
      ])) as typeof globalThis.fetch;
    const out = await calDescriptorSource({ fetch: mixed, originToken: "t" })(typedRequest(doc));
    expect(out?.typedData?.length).toBe(1);
    const notArray = (async () => Response.json({ wrong: true })) as typeof globalThis.fetch;
    await expect(
      calDescriptorSource({ fetch: notArray, originToken: "t" })(typedRequest(doc)),
    ).rejects.toThrow("not an array");
  });
});

describe("calldata byte assembly", () => {
  const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
  const infoData = "00010420";
  const infoSig = "c1c2";
  const certData = "0f01";
  const certSig = "d1d2d3";
  const calldataBody = [
    {
      descriptors_calldata: {
        [PERMIT2]: {
          "0x87517c45": {
            type: "calldata",
            version: "v1",
            transaction_info: {
              descriptor: { data: infoData, signatures: { prod: infoSig } },
            },
            fields: [
              { descriptor: "e0e1", param: { type: "RAW" } },
              {
                descriptor: "e2e3",
                param: { type: "TOKEN", value: { type: "constant", value: USDC } },
              },
            ],
          },
        },
      },
    },
  ];
  const certBody = [{ descriptor: { data: certData, signatures: { prod: certSig } } }];
  const txRequest = (data: string): ChainSignRequest => ({
    kind: "evm.transaction",
    network: "eip155:1",
    account,
    tx: {
      type: "eip1559",
      chainId: 1,
      nonce: 0,
      to: PERMIT2,
      value: "0x0",
      data,
      gas: "0x5208",
      maxFeePerGas: "0x77359400",
      maxPriorityFeePerGas: "0x3b9aca00",
      accessList: [],
    },
  });
  const data = `0x87517c45${"00".repeat(32)}`;

  it("assembles info and certificate byte-exactly and never queries certificates without a target", async () => {
    const urls: string[] = [];
    const fetchStub = (async (input: unknown) => {
      const url = String(input instanceof URL ? input.href : input);
      urls.push(url);
      if (url.includes("/certificates")) {
        return Response.json(certBody);
      }
      if (url.includes("/tokens")) {
        return Response.json([]);
      }
      return Response.json(calldataBody);
    }) as typeof globalThis.fetch;
    const source = calDescriptorSource({
      fetch: fetchStub,
      originToken: "t",
      targetDevice: "nanoSP",
    });
    const out = await source(txRequest(data));
    // info = data ‖ 81 ff ‖ len ‖ sig
    expect(hex(out?.calldata?.info ?? new Uint8Array(0))).toBe(`${infoData}81ff02${infoSig}`);
    // certificate = data ‖ 15 ‖ len ‖ sig
    expect(hex(out?.calldata?.certificate ?? new Uint8Array(0))).toBe(`${certData}1503${certSig}`);
    expect(out?.calldata?.fields.map(hex)).toStrictEqual(["e0e1", "e2e3"]);
    const noTarget = calDescriptorSource({ fetch: fetchStub, originToken: "t" });
    urls.length = 0;
    await expect(noTarget(txRequest(data))).resolves.toBeUndefined();
    expect(urls.some((u) => u.includes("/certificates"))).toBe(false);
  });

  it("looks up the constant token reference", async () => {
    const urls: string[] = [];
    const fetchStub = (async (input: unknown) => {
      const url = String(input instanceof URL ? input.href : input);
      urls.push(url);
      if (url.includes("/certificates")) {
        return Response.json(certBody);
      }
      if (url.includes("/tokens")) {
        return Response.json([]);
      }
      return Response.json(calldataBody);
    }) as typeof globalThis.fetch;
    const source = calDescriptorSource({
      fetch: fetchStub,
      originToken: "t",
      targetDevice: "nanoSP",
    });
    await source(txRequest(data));
    const tokenUrls = urls.filter((u) => u.includes("/tokens"));
    expect(tokenUrls).toHaveLength(1);
    expect(tokenUrls[0]).toContain(USDC);
  });
});

describe("evaluateBinaryPath", () => {
  const addr = (byte: string): string => `0x${"00".repeat(0)}${byte.repeat(20)}`;
  const path = (elements: ReadonlyArray<Record<string, unknown>>) => ({
    type: "DATA",
    elements,
  });
  const tuple = (offset: number) => ({ type: "TUPLE", offset });
  const ref = { type: "REF" };
  const array = (weight: number, extra: Record<string, unknown> = {}) => ({
    type: "ARRAY",
    weight,
    ...extra,
  });
  const leaf = { type: "LEAF", leaf_type: "STATIC_LEAF" };
  const evalPath = (data: `0x${string}`, elements: ReadonlyArray<Record<string, unknown>>) =>
    evaluateBinaryPath(unhex(data.slice(2)), path(elements));

  it("reads a static leaf at a tuple offset", () => {
    const data = encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }],
      [addr("aa") as `0x${string}`, 5n],
    );
    expect(evalPath(data, [tuple(0), leaf])).toStrictEqual([addr("aa")]);
    expect(evalPath(data, [tuple(1), leaf])).toStrictEqual([`0x${"00".repeat(19)}05`]);
  });

  it("follows a nested dynamic tuple through REF then re-based TUPLE then REF", () => {
    // f((uint256,bytes) t) — head word 0 is the offset to the tuple; inside the tuple the
    // bytes offset at slot 1 is relative to the tuple start
    const data = encodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            { type: "uint256", name: "a" },
            { type: "bytes", name: "b" },
          ],
        },
      ],
      [{ a: 1n, b: `0x${"bb".repeat(20)}` }],
    );
    // TUPLE(0) REF → tuple start; TUPLE(1) → bytes offset slot; REF → bytes content;
    // DYNAMIC leaf would read it, but a static leaf one word in reads the first data word
    const words = unhex(data.slice(2));
    expect(words.length).toBeGreaterThan(96);
    const viaTuple = evalPath(data, [tuple(0), ref, tuple(1), ref, tuple(0), leaf]);
    // bytes encoding: length word then data — leaf at the length word reads 20 (0x14)
    expect(viaTuple).toStrictEqual([`0x${"00".repeat(19)}14`]);
    const dynamic = evaluateBinaryPath(unhex(data.slice(2)), {
      type: "DATA",
      elements: [tuple(0), ref, tuple(1), ref, { type: "LEAF", leaf_type: "DYNAMIC_LEAF" }],
    });
    expect(dynamic).toStrictEqual([`0x${"bb".repeat(20)}`]);
  });

  it("iterates an array of addresses with weight 1 and honors start/end exclusively", () => {
    const data = encodeAbiParameters(
      [{ type: "address[]" }],
      [[addr("aa"), addr("bb"), addr("cc")] as Array<`0x${string}`>],
    );
    // TUPLE(0) REF → array position (length word), ARRAY then LEAF
    const all = evalPath(data, [tuple(0), ref, array(1), leaf]);
    expect(all).toStrictEqual([addr("aa"), addr("bb"), addr("cc")]);
    const slice = evalPath(data, [tuple(0), ref, array(1, { start: 1, end: 2 }), leaf]);
    expect(slice).toStrictEqual([addr("bb")]);
    const negative = evalPath(data, [tuple(0), ref, array(1, { start: -2, end: -1 }), leaf]);
    expect(negative).toStrictEqual([addr("bb")]);
  });

  it("iterates an array of two-word tuples with weight 2", () => {
    const data = encodeAbiParameters(
      [
        {
          type: "tuple[]",
          components: [
            { type: "address", name: "token" },
            { type: "uint256", name: "amount" },
          ],
        },
      ],
      [
        [
          { token: addr("aa") as `0x${string}`, amount: 1n },
          { token: addr("bb") as `0x${string}`, amount: 2n },
        ],
      ],
    );
    const tokens = evalPath(data, [tuple(0), ref, array(2), tuple(0), leaf]);
    expect(tokens).toStrictEqual([addr("aa"), addr("bb")]);
  });

  it("yields no lookup out of range, for misaligned refs, inverted bounds or unknown elements", () => {
    const data = encodeAbiParameters([{ type: "uint256" }], [1n]);
    expect(evalPath(data, [tuple(9), leaf])).toBeUndefined();
    expect(evalPath(data, [tuple(0), ref, leaf])).toBeUndefined(); // value 1 is not 32-aligned
    const arr = encodeAbiParameters(
      [{ type: "address[]" }],
      [[addr("aa")] as Array<`0x${string}`>],
    );
    expect(evalPath(arr, [tuple(0), ref, array(1, { start: 1, end: 1 }), leaf])).toBeUndefined();
    expect(evalPath(arr, [tuple(0), ref, array(1, { end: 99 }), leaf])).toBeUndefined();
    expect(evalPath(data, [tuple(0), { type: "SLICE", start: 0 }, leaf])).toBeUndefined();
    expect(evalPath(data, [{ type: "LEAF", leaf_type: "ARRAY_LEAF" }])).toBeUndefined();
  });
});

// oxlint-disable typescript/require-await -- fetch and source contracts are async even when the stub answers synchronously
// oxlint-disable vitest/no-conditional-in-test -- input normalization tables are deterministic test data
/**
 * Host-side Ledger descriptor sources: CAL fetching is strict about URL, headers, timeout, body
 * size and response shape, while bundle sources are pure offline lookups. A source only supplies
 * candidate bytes — binding stays in the kernel.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  bundleDescriptorSource,
  calDescriptorSource,
  LEDGER_CAL_URL,
} from "../src/hardware/descriptors/index.ts";
import type { ChainSignRequest } from "../src/protocol/index.ts";

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const DATA = `0xa9059cbb${"0".repeat(24)}${"00".repeat(20)}${"0".repeat(64)}`;
const request: ChainSignRequest = {
  kind: "evm.transaction",
  network: "eip155:1",
  account: {
    kind: "hd",
    walletId: "ab".repeat(8),
    groupIndex: 0,
    template: "evm.bip44",
  },
  tx: {
    type: "eip1559",
    chainId: 1,
    nonce: 0,
    to: USDC,
    value: "0x0",
    data: DATA,
    gas: "0x5208",
    maxFeePerGas: "0x77359400",
    maxPriorityFeePerGas: "0x3b9aca00",
    accessList: [],
  },
};

const dataHex = `55534443${USDC.slice(2)}0000000600000001`;
const prodHex =
  "3045022100b2e358726e4e6a6752cf344017c0e9d45b9a904120758d45f61b2804f9ad5299022015161ef28d8c4481bd9432c13562def9cce688bcfec896ef244c9a213f106cdd";
const payloadHex = `04${dataHex}${prodHex}`;
const calBody = [
  {
    descriptor: {
      data: dataHex,
      descriptorType: "token",
      signatures: { prod: prodHex, test: `3044${"00".repeat(68)}` },
    },
  },
];

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const fetchJson =
  (body: unknown, init?: ResponseInit): typeof globalThis.fetch =>
  async () =>
    Response.json(body, init);

describe("calDescriptorSource", () => {
  it("queries the token contract on the request chain and builds the DMK legacy payload", async () => {
    let seenUrl = "";
    let seenOrigin: string | null = null;
    const fetchStub = (async (input: unknown, init?: RequestInit) => {
      seenUrl = input instanceof URL ? input.href : String(input);
      seenOrigin = new Headers(init?.headers).get("x-ledger-client-origin");
      return Response.json(calBody);
    }) as typeof globalThis.fetch;
    const source = calDescriptorSource({
      fetch: fetchStub,
      url: "https://cal.example/cal/v1",
      originToken: "origin-token",
    });
    const descriptors = await source(request);
    expect(descriptors?.tokens?.map(hex)).toStrictEqual([payloadHex]);
    const url = new URL(seenUrl);
    expect(`${url.origin}${url.pathname}`).toBe("https://cal.example/cal/v1/tokens");
    expect(url.searchParams.get("contract_address")).toBe(USDC);
    expect(url.searchParams.get("chain_id")).toBe("1");
    expect(url.searchParams.get("output")).toBe("descriptor");
    expect(url.searchParams.get("ref")).toBe("branch:main");
    expect(seenOrigin).toBe("origin-token");
  });

  it("uses Ledger's public CAL URL by default and omits the origin header without a token", async () => {
    let seenUrl = "";
    let seenOrigin: string | null = null;
    const fetchStub = (async (input: unknown, init?: RequestInit) => {
      seenUrl = input instanceof URL ? input.href : String(input);
      seenOrigin = new Headers(init?.headers).get("x-ledger-client-origin");
      return new Response("[]");
    }) as typeof globalThis.fetch;
    await expect(calDescriptorSource({ fetch: fetchStub })(request)).resolves.toBeUndefined();
    expect(seenUrl.startsWith(`${LEDGER_CAL_URL}/tokens?`)).toBe(true);
    expect(seenOrigin).toBeNull();
  });

  it("returns undefined for requests that need no ERC-20 token and for an empty CAL answer", async () => {
    let fetches = 0;
    const fetchStub = (async () => {
      fetches += 1;
      return new Response("[]");
    }) as typeof globalThis.fetch;
    const source = calDescriptorSource({ fetch: fetchStub });
    const native = {
      ...request,
      tx: { ...request.tx, to: "0x00000000000000000000000000000000deadbeef", data: "0x" },
    } as ChainSignRequest;
    await expect(source(native)).resolves.toBeUndefined();
    expect(fetches).toBe(0);
    await expect(source(request)).resolves.toBeUndefined();
    expect(fetches).toBe(1);
  });

  it("rejects malformed answers, HTTP failures and malformed payload hex", async () => {
    for (const body of [
      "not-json",
      {},
      [{ descriptor: { data: dataHex, descriptorType: "token", signatures: {} } }],
      [
        {
          descriptor: {
            data: "zz",
            descriptorType: "token",
            signatures: { prod: prodHex, test: "00" },
          },
        },
      ],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- malformed bodies are checked one at a time
      await expect(calDescriptorSource({ fetch: fetchJson(body) })(request)).rejects.toThrow(/.+/);
    }
    const httpFailure = (async () =>
      new Response("[]", { status: 503 })) as typeof globalThis.fetch;
    await expect(calDescriptorSource({ fetch: httpFailure })(request)).rejects.toThrow("HTTP 503");
  });

  it("ignores unknown CAL fields", async () => {
    const body = [
      {
        extra: true,
        descriptor: {
          data: dataHex,
          descriptorType: "token",
          signatures: { prod: prodHex, test: "00", future: "aa" },
          future: 1,
        },
      },
    ];
    await expect(calDescriptorSource({ fetch: fetchJson(body) })(request)).resolves.toStrictEqual({
      tokens: [expect.any(Uint8Array)],
    });
  });

  it("enforces maxBytes from Content-Length before reading", async () => {
    const fetchStub = (async () =>
      new Response("[]", { headers: { "content-length": "100" } })) as typeof globalThis.fetch;
    await expect(calDescriptorSource({ fetch: fetchStub, maxBytes: 99 })(request)).rejects.toThrow(
      "byte bound",
    );
  });

  it("enforces maxBytes while reading a streamed body", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60));
        controller.enqueue(new Uint8Array(60));
        controller.close();
      },
    });
    const fetchStub = (async () => new Response(body)) as typeof globalThis.fetch;
    await expect(calDescriptorSource({ fetch: fetchStub, maxBytes: 100 })(request)).rejects.toThrow(
      "byte bound",
    );
  });

  it("aborts a fetch that outlives the total timeout", async () => {
    const fetchStub = (async (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      })) as typeof globalThis.fetch;
    await expect(calDescriptorSource({ fetch: fetchStub, timeoutMs: 5 })(request)).rejects.toThrow(
      "timed out",
    );
  });
});

describe("bundleDescriptorSource", () => {
  it("serves every exact chain/address payload and nothing else", async () => {
    const source = bundleDescriptorSource({
      tokens: [{ chainId: 1, address: USDC, descriptor: payloadHex }],
    });
    const descriptors = await source(request);
    expect(descriptors?.tokens?.map(hex)).toStrictEqual([payloadHex]);
    const otherChain = { ...request, network: "eip155:8453" } as ChainSignRequest;
    await expect(source(otherChain)).resolves.toBeUndefined();
  });

  it("rejects non-hex bundle entries at construction", () => {
    expect(() =>
      bundleDescriptorSource({
        tokens: [{ chainId: 1, address: USDC, descriptor: "zz" }],
      }),
    ).toThrow("not hex");
  });
});

describe("erc7730 bundle resolution", () => {
  const bundle: unknown = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../../../vectors/ledger/erc7730/bundle.json", import.meta.url)),
      "utf8",
    ),
  );
  const source = bundleDescriptorSource(bundle as Parameters<typeof bundleDescriptorSource>[0], {
    mode: "test",
    targetDevice: "nanoSP",
  });
  const typedRequest = (doc: unknown): ChainSignRequest => ({
    kind: "evm.typed-data",
    network: "eip155:1",
    account: request.account,
    typedData: JSON.stringify(doc),
  });
  const permit = {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    domain: { name: "USD Coin", version: "2", chainId: 1, verifyingContract: USDC },
    message: {
      owner: `0x${"11".repeat(20)}`,
      spender: `0x${"22".repeat(20)}`,
      value: "1000000",
      nonce: "0",
      deadline: "1700000000",
    },
  };
  const approveData = `0x87517c45${"0".repeat(24)}${USDC.slice(2)}${"0".repeat(24)}${"22".repeat(20)}${(1000000).toString(16).padStart(64, "0")}${(1700000000).toString(16).padStart(64, "0")}`;
  const approveRequest = (data: string, to: string): ChainSignRequest => ({
    kind: "evm.transaction",
    network: "eip155:1",
    account: request.account,
    tx: { ...request.tx, data, to },
  });
  const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

  it("resolves typed-data candidates with message info, typed filters and join tokens", async () => {
    const out = await source(typedRequest(permit));
    expect(out?.typedData?.length).toBeGreaterThan(0);
    const entry = out?.typedData?.[0];
    expect(entry?.chainId).toBe(1);
    expect(entry?.verifyingContract).toBe(USDC);
    expect(entry?.schemaHash).toMatch(/^[0-9a-f]{56}$/);
    // message info: u8 nameLen ‖ "Authorize spending of tokens" ‖ u8 count ‖ sigLen ‖ DER sig
    const info = entry?.info ?? new Uint8Array(0);
    expect(info[0]).toBe("Authorize spending of tokens".length);
    expect(info[info[0] ?? 0 + 1]).toBeDefined();
    const paths = entry?.filters.map((f) => `${f.path}:${f.kind.toString(16)}`) ?? [];
    expect(paths).toContain("spender:ff");
    expect(paths).toContain("value:fe");
    expect(paths).toContain("deadline:fc");
    expect(paths).toContain("owner:fb");
    // the amount join references the verifying contract, so its token payload is looked up
    expect(out?.tokens?.length).toBeGreaterThan(0);
  });

  it("resolves generic calldata with certificate, signed info, ordered fields and tokens", async () => {
    const out = await source(approveRequest(approveData, PERMIT2));
    expect(out?.calldata).toBeDefined();
    const { certificate, info, fields } = out?.calldata ?? {};
    expect(certificate?.length).toBeGreaterThan(16);
    // info = TRANSACTION_INFO data ‖ 81 ff ‖ len ‖ DER signature
    const tail = info?.subarray((info.length ?? 0) - 80) ?? new Uint8Array(0);
    expect(hex(tail)).toContain("81ff");
    expect(fields?.length).toBe(3);
    expect(out?.tokens?.length).toBeGreaterThan(0);
  });

  it("skips transfer/approve calldata shapes and unknown selectors", async () => {
    // a 68-byte transfer still takes the legacy single-token path
    const transfer = `0xa9059cbb${"0".repeat(24)}${"00".repeat(20)}${"0".repeat(64)}`;
    const out = await source(approveRequest(transfer, PERMIT2));
    expect(out?.calldata).toBeUndefined();
    const unknown = `0xdeadbeef${"0".repeat(64)}`;
    const miss = await source(approveRequest(unknown, PERMIT2));
    expect(miss?.calldata).toBeUndefined();
  });

  it("drops schema entries whose signature for the mode is missing", async () => {
    type Entry = { instructions?: Array<{ signatures?: object }> };
    type Answer = { descriptors_eip712?: Record<string, Record<string, Entry>> };
    const mutant = structuredClone(bundle) as { dapps: Record<string, Answer[]> };
    for (const entries of Object.values(mutant.dapps)) {
      for (const answer of entries) {
        for (const schemas of Object.values(answer.descriptors_eip712 ?? {})) {
          for (const entry of Object.values(schemas)) {
            for (const instruction of entry.instructions ?? []) {
              delete instruction.signatures;
            }
          }
        }
      }
    }
    const strict = bundleDescriptorSource(mutant, {
      mode: "test",
      targetDevice: "nanoSP",
    });
    await expect(strict(typedRequest(permit))).resolves.toBeUndefined();
  });
});

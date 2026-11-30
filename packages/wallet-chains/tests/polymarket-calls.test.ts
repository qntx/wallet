import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { hexToBytes } from "@noble/hashes/utils.js";
import * as TypedData from "ox/TypedData";
import { encodeFunctionData, parseAbi } from "viem";
import { describe, expect, it } from "vite-plus/test";

import { decodeEvm } from "../src/evm/index.ts";
import { decodePolymarketCalls } from "../src/evm/polymarket-calls.ts";
import { signEvmTypedData } from "../src/evm/sign.ts";
import { evmTokenTable } from "../src/evm/tokens.ts";
import { parseTypedData } from "../src/evm/typed-data.ts";
import type { SignRequest } from "../src/index.ts";

const account = { kind: "hd", walletId: "w", groupIndex: 0, template: "evm.bip44" } as const;

const vectors = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../vectors/chains/polymarket-calls.json"),
    "utf8",
  ),
) as {
  privateKey: string;
  owner: string;
  wallet: string;
  calldata: Record<string, { to: string; data: string }>;
  batches: ReadonlyArray<{
    name: string;
    typedData: Record<string, unknown>;
    digest: string;
    signature: string;
    expected: unknown;
    verifiability: string;
    blind: string | null;
    prompt: Record<"en" | "zh-Hans", string>;
  }>;
  transactions: ReadonlyArray<{
    name: string;
    signer: string;
    request: SignRequest;
    expected: unknown;
    verifiability: string;
    blind: string | null;
    prompt: Record<"en" | "zh-Hans", string>;
  }>;
  nearMisses: ReadonlyArray<{ name: string; to: string; data: string; value?: string }>;
};

/* Key-order-independent equality: the vector file is hand-written, the decode's key order is an
   implementation detail. */
const norm = (x: unknown): unknown => {
  if (Array.isArray(x)) {
    return x.map(norm);
  }
  if (typeof x === "object" && x !== null) {
    /* Keys the decoder leaves undefined are absent for the comparison — the vector file is
       JSON, where they cannot exist. */
    return Object.fromEntries(
      Object.keys(x)
        .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
        .toSorted()
        .map((k) => [k, norm((x as Record<string, unknown>)[k])]),
    );
  }
  return x;
};

const batchRequest = (batch: (typeof vectors.batches)[number]): SignRequest => ({
  kind: "evm.typed-data",
  network: "eip155:137",
  account,
  typedData: JSON.stringify(batch.typedData),
});

const txOf = (near: (typeof vectors.nearMisses)[number]): SignRequest => ({
  kind: "evm.transaction",
  network: "eip155:137",
  account,
  tx: {
    type: "eip1559",
    chainId: 137,
    nonce: 0,
    gas: "0xc350",
    to: near.to,
    value: near.value ?? "0x0",
    data: near.data,
    accessList: [],
    maxFeePerGas: "0x4a817c800",
    maxPriorityFeePerGas: "0x1",
  },
});

describe("polymarket-calls vectors", () => {
  it.each(vectors.batches)("digest and signature: $name", (batch) => {
    const { json } = parseTypedData(JSON.stringify(batch.typedData));
    expect(TypedData.getSignPayload(json)).toBe(batch.digest);
    const signature = `0x${Buffer.from(
      signEvmTypedData(JSON.stringify(batch.typedData), hexToBytes(vectors.privateKey.slice(2))),
    ).toString("hex")}`;
    expect(signature).toBe(batch.signature);
  });

  it.each(vectors.batches)("decodes $name", (batch) => {
    const intent = decodeEvm(batchRequest(batch), vectors.owner);
    expect(intent.blind).toBe(batch_blind(batch.blind));
    expect(intent.verifiability).toBe(batch.verifiability);
    expect(batchContentOf(intent)).toStrictEqual(norm(batch.expected));
  });

  it.each(vectors.transactions)("decodes $name", (t) => {
    const intent = decodeEvm(t.request, t.signer);
    expect(intent.blind).toBe(batch_blind(t.blind));
    expect(intent.verifiability).toBe(t.verifiability);
    expect(intentClone(intent)).toStrictEqual(norm(t.expected));
  });

  it.each(vectors.nearMisses)("near miss $name is blind polymarket-function", (near) => {
    const intent = decodeEvm(txOf(near), vectors.owner);
    expect(intent.blind).toBe("polymarket-function");
    expect(intent.verifiability).toBe("opaque");
  });

  it("the batch call bytes are the reference calldata bytes", () => {
    const reference = new Map(Object.values(vectors.calldata).map((c) => [c.data, c.to]));
    for (const batch of vectors.batches) {
      const { calls } = (
        batch.typedData as { message: { calls: Array<{ target: string; data: string }> } }
      ).message;
      for (const call of calls) {
        expect(reference.get(call.data)?.toLowerCase()).toBe(call.target.toLowerCase());
      }
    }
  });
});

const batch_blind = (blind: string | null): string | undefined => blind ?? undefined;

type BatchDecode = ReturnType<typeof decodeEvm>;
const batchContentOf = (intent: BatchDecode): unknown => {
  const content = intent.message?.kind === "typed-data" ? intent.message.polymarket : undefined;
  return norm(structuredClone(content));
};
const intentClone = (intent: BatchDecode): unknown => norm(structuredClone(intent));

type CallDecode = ReturnType<typeof decodePolymarketCalls>;
const mustDecode = (hit: CallDecode): Exclude<CallDecode, undefined | "claimed"> => {
  if (hit === undefined || hit === "claimed") {
    throw new Error("expected a decode");
  }
  return hit;
};

/* Mutation tests: every guard of the decoder, killed one at a time. Each builds on the vector
   calldata so a single removed guard turns the decode back into a description. */
describe("polymarket-calls guards", () => {
  const PUSD = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB";
  const USDCE = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
  const USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
  const ONRAMP = "0x93070a847efEf7F70739046A929D47a521F5B8ee";
  const OFFRAMP = "0x2957922Eb93258b93368531d39fAcCA3B4dC5854";
  const CTF_ADAPTER = "0xAdA100Db00Ca00073811820692005400218FcE1f";
  const NEGRISK_ADAPTER = "0xadA2005600Dec949baf300f4C6120000bDB6eAab";
  const ROUTER = "0x12121212006e4CD160D18e3f00711DA5c3372600";
  const context = { signer: vectors.owner, self: vectors.wallet };
  const call = (to: string, data: string, value = 0n) =>
    decodePolymarketCalls(137, { to, value, data }, context, evmTokenTable);

  const ABI = parseAbi([
    "function wrap(address _asset, address _to, uint256 _amount)",
    "function unwrap(address _asset, address _to, uint256 _amount)",
    "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
    "function mergePositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)",
    "function redeem(bytes31 conditionId, uint256 outcomeIndex, uint256 amount)",
    "function merge(bytes31 conditionId, uint256 amount)",
  ]);
  const zero32 = `0x${"0".repeat(64)}` as const;
  const encode = (functionName: string, args: ReadonlyArray<unknown>): string =>
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the generic helper cannot satisfy viem's per-function tuple inference
    encodeFunctionData({ abi: ABI, functionName, args } as never);

  const cond31 = (module: string) => `0x${module}${"aa".repeat(30)}`;

  it("no chain, no pinned contract, no claim", () => {
    const wrap = vectors.calldata["wrap"]!;
    expect(
      decodePolymarketCalls(1, { to: ONRAMP, value: 0n, data: wrap.data }, context, evmTokenTable),
    ).toBeUndefined();
    expect(call(PUSD, wrap.data)).toBeUndefined();
    expect(call(ONRAMP.toLowerCase(), wrap.data)).toStrictEqual(call(ONRAMP, wrap.data));
  });

  it("wrap decodes for both USDC.e and native USDC, and rejects anything else", () => {
    for (const asset of [USDCE, USDC]) {
      const data = encode("wrap", [asset, vectors.wallet, 25_000_000n]);
      const hit = call(ONRAMP, data);
      expect(hit).not.toBe("claimed");
      expect(hit).toBeDefined();
    }
    expect(call(ONRAMP, encode("wrap", [PUSD, vectors.wallet, 25_000_000n]))).toBe("claimed");
  });

  it("recipient classification is case-insensitive self/signer/other", () => {
    for (const [to, recipient] of [
      [vectors.wallet, "self"],
      [vectors.owner, "signer"],
      ["0x00000000000000000000000000000000000000aa", "other"],
    ] as const) {
      const hit = mustDecode(call(ONRAMP, encode("wrap", [USDCE, to, 25_000_000n])));
      expect(hit.decoded.polymarket).toMatchObject({ kind: "wrap", recipient });
    }
  });

  it("positive amounts only, on every function", () => {
    expect(call(ONRAMP, encode("wrap", [USDCE, vectors.wallet, 0n]))).toBe("claimed");
    expect(call(OFFRAMP, encode("unwrap", [USDCE, vectors.wallet, 0n]))).toBe("claimed");
    expect(
      call(
        CTF_ADAPTER,
        encode("mergePositions", [PUSD, zero32, `0x${"ab".repeat(32)}`, [1n, 2n], 0n]),
      ),
    ).toBe("claimed");
    expect(call(ROUTER, encode("redeem", [cond31("01"), 0n, 0n]))).toBe("claimed");
    expect(call(ROUTER, encode("merge", [cond31("01"), 0n]))).toBe("claimed");
  });

  it("any non-zero value is a near miss", () => {
    expect(call(ONRAMP, vectors.calldata["wrap"]!.data, 1n)).toBe("claimed");
    expect(call(ROUTER, vectors.calldata["router-merge-negrisk"]!.data, 1n)).toBe("claimed");
  });

  it("the adapter pins collateral, parent and partition", () => {
    const cond = `0x${"ab".repeat(32)}`;
    const valid = (target: string) =>
      call(target, encode("redeemPositions", [PUSD, zero32, cond, [1n, 2n]]));
    for (const target of [CTF_ADAPTER, NEGRISK_ADAPTER]) {
      const hit = mustDecode(valid(target));
      expect(hit.decoded.polymarket).toMatchObject({
        kind: "redeem",
        system: "ctf",
        negRisk: target === NEGRISK_ADAPTER,
        conditionId: cond,
        outcomes: [0, 1],
      });
      expect(hit.decoded.polymarket).not.toHaveProperty("shares");
      expect(hit.decoded.verifiability).toBe("partial");
    }
    expect(call(CTF_ADAPTER, encode("redeemPositions", [USDC, zero32, cond, [1n, 2n]]))).toBe(
      "claimed",
    );
    expect(call(CTF_ADAPTER, encode("redeemPositions", [PUSD, cond, cond, [1n, 2n]]))).toBe(
      "claimed",
    );
    expect(call(CTF_ADAPTER, encode("redeemPositions", [PUSD, zero32, cond, [1n]]))).toBe(
      "claimed",
    );
    expect(call(CTF_ADAPTER, encode("redeemPositions", [PUSD, zero32, cond, [1n, 2n, 4n]]))).toBe(
      "claimed",
    );
    expect(call(CTF_ADAPTER, encode("redeemPositions", [PUSD, zero32, cond, [2n, 1n]]))).toBe(
      "claimed",
    );
    expect(
      call(CTF_ADAPTER, encode("mergePositions", [PUSD, zero32, cond, [1n, 2n], 4_000_000n])),
    ).not.toBe("claimed");
    expect(
      call(NEGRISK_ADAPTER, encode("mergePositions", [PUSD, zero32, cond, [2n, 1n], 4_000_000n])),
    ).toBe("claimed");
  });

  it("the router pins module 1/2, outcome index and amount", () => {
    const merge = mustDecode(call(ROUTER, encode("merge", [cond31("02"), 2_000_000n])));
    expect(merge.decoded.polymarket).toMatchObject({
      kind: "merge",
      system: "v2",
      negRisk: true,
      conditionId: cond31("02"),
      amount: "2000000",
    });
    expect(merge.decoded.verifiability).toBe("full");

    const redeem = mustDecode(call(ROUTER, encode("redeem", [cond31("01"), 1n, 3_000_000n])));
    expect(redeem.decoded.polymarket).toMatchObject({
      kind: "redeem",
      system: "v2",
      negRisk: false,
      outcomes: [1],
      shares: "3000000",
    });
    expect(redeem.decoded.verifiability).toBe("partial");

    expect(call(ROUTER, encode("redeem", [cond31("03"), 0n, 3_000_000n]))).toBe("claimed");
    expect(call(ROUTER, encode("merge", [cond31("03"), 2_000_000n]))).toBe("claimed");
    expect(call(ROUTER, encode("merge", [cond31("09"), 2_000_000n]))).toBe("claimed");
    expect(call(ROUTER, encode("redeem", [cond31("01"), 2n, 3_000_000n]))).toBe("claimed");
  });

  it("non-canonical calldata is a near miss, not a decode", () => {
    expect(call(ONRAMP, `${vectors.calldata["wrap"]!.data}00`)).toBe("claimed");
    expect(call(ROUTER, vectors.calldata["router-merge-negrisk"]!.data.slice(0, -2))).toBe(
      "claimed",
    );
  });

  it("any other selector on a pinned contract is claimed", () => {
    for (const target of [ONRAMP, OFFRAMP, CTF_ADAPTER, NEGRISK_ADAPTER, ROUTER]) {
      expect(call(target, "0xdeadbeef")).toBe("claimed");
    }
    /* The other ramp's function on this ramp is equally unknown there. */
    expect(call(ONRAMP, encode("unwrap", [USDCE, vectors.wallet, 25_000_000n]))).toBe("claimed");
    expect(call(OFFRAMP, encode("wrap", [USDCE, vectors.wallet, 25_000_000n]))).toBe("claimed");
  });

  it("the family claim only fires on pinned contracts of chain 137", async () => {
    const { callNearMiss } = await import("../src/evm/families.ts");
    const wrap = vectors.calldata["wrap"]!;
    expect(callNearMiss(ONRAMP, 137, evmTokenTable, wrap.data)).toBe("polymarket-function");
    expect(callNearMiss(ONRAMP, 1, evmTokenTable, wrap.data)).toBeUndefined();
    /* USDC.e is a pinned ramp asset but not a pinned contract — as a listed token the token row
       claims its undecoded calls instead; an address no row knows is the negative control. */
    expect(callNearMiss(USDCE, 137, evmTokenTable, wrap.data)).toBe("token-function");
    expect(
      callNearMiss("0x00000000000000000000000000000000000000aa", 137, evmTokenTable, wrap.data),
    ).toBeUndefined();
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { decodeSolana, namedTableAccounts } from "../src/solana/decode.ts";
import { JUPITER_PROGRAM, decodeJupiterIx } from "../src/solana/jupiter.ts";
import type { NamedAccounts } from "../src/solana/message.ts";
import { parseCompiledMessage, resolveAccountIndex } from "../src/solana/message.ts";

const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

const vectors = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../vectors/chains/solana-jupiter-fee.json"),
    "utf8",
  ),
) as Array<{
  name: string;
  signature: string;
  slot: number;
  version: number | "legacy";
  signer: string;
  message: string;
  lookupTables: ReadonlyArray<{ address: string; addresses: ReadonlyArray<string> }>;
  expected: {
    kind: "route_v2" | "shared_accounts_route_v2";
    platformFeeBps: number;
    platformFeeAccount: string | null;
    sourceMint: string;
    destinationMint: string;
    feeMint: string | null;
    feeDelta: string | null;
  };
}>;

const req = (message: Uint8Array, lookupTables: unknown, signer: string) =>
  [
    {
      kind: "solana.transaction",
      network: MAINNET,
      account: { kind: "hd", walletId: "w", groupIndex: 0, template: "solana.bip44" },
      message,
      lookupTables,
    } as never,
    signer,
  ] as const;

/**
 * Full table resolution — the oracle view: `at` resolves loaded indices through the declared
 * tables.
 */
const resolving = (
  parsed: ReturnType<typeof parseCompiledMessage>,
  lookups: ReadonlyArray<{ address: string; addresses: ReadonlyArray<string> }>,
): NamedAccounts => ({
  fromTable: new Set<string>(),
  staticAt: (index) =>
    index < parsed.staticAccounts.length ? parsed.staticAccounts[index] : undefined,
  at: (index) => resolveAccountIndex(parsed, index, lookups),
});

const jupiterIxOf = (vector: (typeof vectors)[number]) => {
  const parsed = parseCompiledMessage(Uint8Array.from(Buffer.from(vector.message, "base64")));
  const ix = parsed.instructions.find(
    (i) =>
      resolveAccountIndex(parsed, i.programAddressIndex, vector.lookupTables) === JUPITER_PROGRAM,
  );
  if (ix === undefined) {
    throw new Error(`${vector.name}: no Jupiter instruction`);
  }
  return { parsed, ix };
};

const inTable = (vector: (typeof vectors)[number]): boolean =>
  vector.lookupTables.some((t) => t.addresses.includes(vector.expected.platformFeeAccount ?? ""));

const feeVectors = vectors.filter((v) => v.expected.platformFeeAccount !== null);
const noFeeVectors = vectors.filter((v) => v.expected.platformFeeAccount === null);
const staticFeeVectors = feeVectors.filter((v) => !inTable(v));
const tableFeeVectors = feeVectors.filter((v) => inTable(v));
/* positiveSlippageBps is the u16 at scalar offset +20 — after the discriminator (the shared
   route's u8 id on top), inAmount, quotedOut, slippageBps and platformFeeBps. */
const slippageCases = (
  ["route_v2 sell-side fee", "shared_accounts_route_v2 sell-side wSOL fee"] as const
).map((name) => {
  const vector = vectors.find((v) => v.name === name);
  if (vector === undefined) {
    throw new Error(`missing vector ${name}`);
  }
  return [name, vector, vector.expected.kind === "route_v2" ? 8 : 9] as const;
});

/** The decode request for a vector, signed as the swap's authority. */
const intentRequestOf = (vector: (typeof vectors)[number]) => {
  const bytes = Uint8Array.from(Buffer.from(vector.message, "base64"));
  const { parsed, ix } = jupiterIxOf(vector);
  /* The swap's authority is the user the intent is decoded for — the fee payer of a shared route
     need not be (a relayer can pay). */
  const authority = decodeJupiterIx(ix, resolving(parsed, vector.lookupTables))?.authority;
  if (authority === undefined) {
    throw new Error("vector does not decode");
  }
  return req(bytes, vector.lookupTables, authority);
};

describe("jupiter platform fee vectors", () => {
  it.each(feeVectors.map((v) => [v.name, v] as const))(
    "%s decodes to the expected fee terms",
    (_name, vector) => {
      const { parsed, ix } = jupiterIxOf(vector);
      const swap = decodeJupiterIx(ix, resolving(parsed, vector.lookupTables));
      expect(swap).toBeDefined();
      expect(swap?.platformFeeBps).toBe(vector.expected.platformFeeBps);
      expect(swap?.sourceMint).toBe(vector.expected.sourceMint);
      expect(swap?.destinationMint).toBe(vector.expected.destinationMint);
      expect(swap?.platformFeeAccount).toBe(vector.expected.platformFeeAccount);
    },
  );

  it.each(noFeeVectors.map((v) => [v.name, v] as const))("%s decodes fee-less", (_name, vector) => {
    const { parsed, ix } = jupiterIxOf(vector);
    const swap = decodeJupiterIx(ix, resolving(parsed, vector.lookupTables));
    expect(swap?.platformFeeBps).toBe(0);
    expect(swap?.platformFeeAccount).toBeUndefined();
  });

  it.each(staticFeeVectors.map((v) => [v.name, v] as const))(
    "%s carries the fee in the decoded intent's platformFees",
    (_name, vector) => {
      const [request, signer] = intentRequestOf(vector);
      const intent = decodeSolana(request, signer);
      expect(intent.platformFees).toStrictEqual([
        { bps: vector.expected.platformFeeBps, account: vector.expected.platformFeeAccount },
      ]);
    },
  );

  it.each(tableFeeVectors.map((v) => [v.name, v] as const))(
    "%s carries the fee with the account opaque through a table",
    (_name, vector) => {
      const [request, signer] = intentRequestOf(vector);
      const intent = decodeSolana(request, signer);
      expect(intent.platformFees).toStrictEqual([
        { bps: vector.expected.platformFeeBps, account: "" },
      ]);
      expect(intent.blind).toBe("lookup-table-account");
    },
  );

  it.each(noFeeVectors.map((v) => [v.name, v] as const))(
    "%s carries no platformFees",
    (_name, vector) => {
      const [request, signer] = intentRequestOf(vector);
      expect(decodeSolana(request, signer).platformFees).toBeUndefined();
    },
  );

  it("a fee account resolved through a table appears in namedTableAccounts", () => {
    const vector = vectors.find((v) => v.name === "route_v2 buy-side USDC fee")!;
    const { parsed } = jupiterIxOf(vector);
    const named = namedTableAccounts(parsed, vector.lookupTables);
    expect(named).toContain(vector.expected.platformFeeAccount);
  });

  it("a fee-less route does not read index 10 into namedTableAccounts", () => {
    const vector = vectors.find((v) => v.name === "route_v2 no fee")!;
    const { parsed, ix } = jupiterIxOf(vector);
    const tenth = resolveAccountIndex(parsed, ix.accountIndices[10]!, vector.lookupTables);
    expect(tenth).toBeDefined();
    /* Index 10 is a route-step account — never a named account when the fee is zero. */
    expect(namedTableAccounts(parsed, vector.lookupTables)).not.toContain(tenth);
    const bytes = Uint8Array.from(Buffer.from(vector.message, "base64"));
    const [request, signer] = req(bytes, vector.lookupTables, vector.signer);
    expect(decodeSolana(request, signer).platformFees).toBeUndefined();
  });

  it("a fee-bearing route with too few accounts is not recognised", () => {
    const vector = vectors.find((v) => v.name === "route_v2 sell-side fee")!;
    const { parsed, ix } = jupiterIxOf(vector);
    const truncated = { ...ix, accountIndices: ix.accountIndices.slice(0, 10) };
    expect(decodeJupiterIx(truncated, resolving(parsed, vector.lookupTables))).toBeUndefined();
  });

  it("a fee-bearing shared route with too few accounts is not recognised", () => {
    const vector = vectors.find((v) => v.name === "shared_accounts_route_v2 sell-side wSOL fee")!;
    const { parsed, ix } = jupiterIxOf(vector);
    const truncated = { ...ix, accountIndices: ix.accountIndices.slice(0, 12) };
    expect(decodeJupiterIx(truncated, resolving(parsed, vector.lookupTables))).toBeUndefined();
  });

  it.each(slippageCases)("positive slippage makes %s unrecognised", (_name, vector, scalars) => {
    const { parsed, ix } = jupiterIxOf(vector);
    const data = new Uint8Array(ix.data);
    /* positiveSlippageBps is the u16 at scalar offset +20 — after the discriminator, the shared
         route's u8 id, inAmount, quotedOut, slippageBps and platformFeeBps. */
    new DataView(data.buffer, data.byteOffset).setUint16(scalars + 20, 1, true);
    expect(
      decodeJupiterIx({ ...ix, data }, resolving(parsed, vector.lookupTables)),
    ).toBeUndefined();
  });

  it.each(feeVectors.map((v) => [v.name, v] as const))(
    "the fee mint the meta reports for %s is one of the pair's mints",
    (_name, vector) => {
      expect([vector.expected.sourceMint, vector.expected.destinationMint]).toContain(
        vector.expected.feeMint,
      );
      expect(BigInt(String(vector.expected.feeDelta))).toBeGreaterThan(0n);
    },
  );
});

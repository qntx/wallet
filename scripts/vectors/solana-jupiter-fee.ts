/// <reference types="node" />
// oxlint-disable eslint/no-await-in-loop -- requests are sequential and throttled by design
/**
 * Regenerates vectors/chains/solana-jupiter-fee.json: real landed mainnet Jupiter swaps with and
 * without a platform fee, as decoder fixtures for `decodeJupiterIx`'s platform-fee terms.
 *
 * The oracle is the public RPC https://api.mainnet-beta.solana.com: each signature is re-fetched
 * with getTransaction (encoding base64, maxSupportedTransactionVersion 1, confirmed), the message
 * is split off the wire (signatures lead a legacy/v0 transaction and trail a v1 one), and the
 * lookup tables are reconstructed by fetching each ALT account — the reconstruction must equal
 * meta.loadedAddresses exactly. `expected` is derived only from the RPC response, never from the
 * wallet's decoder: the instruction kind comes from the raw discriminator bytes, the fee bps from
 * the raw scalar bytes, the fee account and mints from the RPC-resolved account keys, and the fee
 * mint plus token-balance delta from meta's pre/postTokenBalances — a positive delta proves the
 * account at that index received the fee on chain.
 *
 * Run from the repo root: bun scripts/vectors/solana-jupiter-fee.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../../packages/wallet-chains/package.json", import.meta.url),
);
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the CJS require is untyped
const { getCompiledTransactionMessageDecoder } = require("@solana/transaction-messages") as {
  getCompiledTransactionMessageDecoder: () => {
    decode: (b: Uint8Array) => {
      staticAccounts: ReadonlyArray<string>;
      instructions?: ReadonlyArray<{
        programAddressIndex?: number;
        programAccountIndex?: number;
        accountIndices?: ReadonlyArray<number> | Uint8Array;
        data?: Uint8Array;
      }>;
      instructionHeaders?: ReadonlyArray<{
        programAccountIndex: number;
        numInstructionAccounts: number;
        numInstructionDataBytes: number;
      }>;
      instructionPayloads?: ReadonlyArray<{
        instructionAccountIndices: ReadonlyArray<number> | Uint8Array;
        instructionData: Uint8Array;
      }>;
      addressTableLookups?: ReadonlyArray<{
        lookupTableAddress: string;
        writableIndexes: ReadonlyArray<number>;
        readonlyIndexes: ReadonlyArray<number>;
      }>;
    };
  };
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the CJS require is untyped
const { getAddressDecoder } = require("@solana/addresses") as {
  getAddressDecoder: () => { decode: (b: Uint8Array) => string };
};

const RPC = "https://api.mainnet-beta.solana.com";
const OUT = "vectors/chains/solana-jupiter-fee.json";
const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const ROUTE_V2 = [0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14];
const SHARED_ROUTE_V2 = [0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9];

/** [name, signature] — the landed mainnet swaps this file carries. */
const FIXTURES: ReadonlyArray<readonly [string, string]> = [
  [
    "route_v2 buy-side USDC fee",
    "5QM6fGm7eFN2YWPVgP9ZmYSUW1MGPmkuPiK4MHu5V1evjxPm5ixxCVsh1X8NQygys6FTQTPaF4GweW874Dpe1H3f",
  ],
  [
    "route_v2 sell-side fee",
    "5tGninjfkxxYnx6h464bbzmSN5HQyWMNYi3hWsL9oj5MYpxnwEHkSJfPG6gQmhsEk6SN5u67ZLSEb7KAfV3gfsZY",
  ],
  [
    "route_v2 sell-side Token-2022 fee",
    "4dXRvvkqG1uWqAAZypJZMyVQ5xndv5q4geXaE6GQVtqySaqN8UB2CyPtgxbzeHQZGoE8bDv1LBGGRG7vnoQnsmyZ",
  ],
  [
    "shared_accounts_route_v2 buy-side USDC fee",
    "5FjcGzNAwbinJErCutVuKfi4Z55SJZubSazKDV2QiDczHv11NhcLWvUEA14fGPC3d1DkkCkK1s355F9ogdq8ov38",
  ],
  [
    "shared_accounts_route_v2 sell-side wSOL fee",
    "57xirztxDxBPCHReyPicSkCWxnh3mmxf3hGtUDWo2PQeK2XrvzjDNBMUKaoyRsaepNn3iDSptmo1RhQzm4ddC79k",
  ],
  [
    "route_v2 no fee",
    "2Cquv7pwf7Dnr9Y5YgqFE82BRAFeey4zQ82m9zqxZuwddhFp8wQYHTJDPKc5dLw1yHkSiYGwayvfx4bgaAwrdDEw",
  ],
];

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const rpc = async (method: string, params: unknown): Promise<unknown> => {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (r.status === 429) {
      await sleep(2000 * (i + 1));
      continue;
    }
    const j: unknown = await r.json();
    if (j !== null && typeof j === "object" && "error" in j && j.error !== undefined) {
      if (i < 5) {
        await sleep(1500);
        continue;
      }
      throw new Error(JSON.stringify(j.error));
    }
    return j !== null && typeof j === "object" && "result" in j ? j.result : undefined;
  }
  throw new Error("rate limited");
};

const dec = getCompiledTransactionMessageDecoder();
const addr = getAddressDecoder();

const shortvec = (b: Uint8Array, o: number): [number, number] => {
  let v = 0;
  let s = 0;
  let i = 0;
  for (;;) {
    const x = b.at(o + i);
    if (x === undefined) {
      throw new Error("truncated shortvec");
    }
    // oxlint-disable-next-line eslint/no-bitwise -- shortvec LEB128 decoding
    v |= (x & 0x7f) << s;
    i++;
    // oxlint-disable-next-line eslint/no-bitwise -- shortvec LEB128 continuation bit
    if (!(x & 0x80)) {
      break;
    }
    s += 7;
  }
  return [v, i];
};

type TokenBalance = {
  readonly accountIndex: number;
  readonly mint: string;
  readonly uiTokenAmount: { readonly amount: string };
};

type TxResponse = {
  readonly meta:
    | {
        readonly err: unknown;
        readonly loadedAddresses?: {
          readonly writable: ReadonlyArray<string>;
          readonly readonly: ReadonlyArray<string>;
        };
        readonly preTokenBalances?: ReadonlyArray<TokenBalance>;
        readonly postTokenBalances?: ReadonlyArray<TokenBalance>;
      }
    | undefined;
  readonly transaction: readonly [string, string];
  readonly slot: number;
  readonly version: unknown;
};

type AccountResponse = {
  readonly value: { readonly data: readonly [string, string] } | undefined;
};

const startsWith = (data: Uint8Array, prefix: ReadonlyArray<number>): boolean =>
  data.length >= prefix.length && prefix.every((b, i) => data[i] === b);

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the file's own output shape
const previousEntries = JSON.parse(
  readFileSync(OUT, "utf8").length > 0 ? readFileSync(OUT, "utf8") : "[]",
) as Array<{ signature: string }>;
const previous = new Map(previousEntries.map((e) => [e.signature, e]));
const out: unknown[] = [];
let kept = 0;
for (const [name, signature] of FIXTURES) {
  let entry;
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the JSON-RPC response shape
    const tx = (await rpc("getTransaction", [
      signature,
      { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" },
    ])) as TxResponse | undefined;
    const meta = tx?.meta;
    if (
      tx === undefined ||
      meta === undefined ||
      Object.is(meta, null) ||
      !Object.is(meta.err, null)
    ) {
      throw new Error("not found");
    }
    const raw = Buffer.from(tx.transaction[0], "base64");
    /* v1 wires carry the message first and the signatures trailing; legacy/v0 lead with the
       signature vector. */
    let message: Buffer;
    if (raw[0] === 0x81) {
      const requiredSigs = raw[1] ?? 0;
      message = raw.subarray(0, raw.length - 64 * requiredSigs);
    } else {
      const [n, len] = shortvec(raw, 0);
      message = raw.subarray(len + 64 * n);
    }
    const m = dec.decode(message);
    const staticAccounts = [...m.staticAccounts];
    const lookupTables: Array<{ address: string; addresses: string[] }> = [];
    const loadedW: string[] = [];
    const loadedR: string[] = [];
    for (const l of m.addressTableLookups ?? []) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the JSON-RPC response shape
      const acc = (await rpc("getAccountInfo", [l.lookupTableAddress, { encoding: "base64" }])) as
        | AccountResponse
        | undefined;
      if (acc === undefined || acc.value === undefined || Object.is(acc.value, null)) {
        throw new Error("ALT account missing");
      }
      const data = Buffer.from(acc.value.data[0], "base64");
      const addresses: string[] = [];
      for (let o = 56; o + 32 <= data.length; o += 32) {
        addresses.push(addr.decode(data.subarray(o, o + 32)));
      }
      lookupTables.push({ address: l.lookupTableAddress, addresses });
      for (const i of l.writableIndexes) {
        const a = addresses.at(i);
        if (a === undefined) {
          throw new Error("ALT index out of range");
        }
        loadedW.push(a);
      }
      for (const i of l.readonlyIndexes) {
        const a = addresses.at(i);
        if (a === undefined) {
          throw new Error("ALT index out of range");
        }
        loadedR.push(a);
      }
    }
    const la = meta.loadedAddresses ?? { writable: [], readonly: [] };
    if (
      JSON.stringify(la.writable) !== JSON.stringify(loadedW) ||
      JSON.stringify(la.readonly) !== JSON.stringify(loadedR)
    ) {
      throw new Error("ALT reconstruction mismatch");
    }
    /* The full account list the instruction indices reference: static keys, then every table's
       writable entries, then the readonly ones. */
    const accounts = [...staticAccounts, ...loadedW, ...loadedR];
    const version = raw[0] === 0x81 ? 1 : message[0] === 0x80 ? 0 : "legacy";
    const resolve = (index: number): string => {
      const a = accounts[index];
      if (a === undefined) {
        throw new Error("account index out of range");
      }
      return a;
    };
    /* v0/legacy decode to `instructions`; v1 zips `instructionHeaders` with `instructionPayloads`. */
    const instructions =
      m.instructions === undefined
        ? (m.instructionHeaders ?? []).map((h, i) => ({
            programAccountIndex: h.programAccountIndex,
            accountIndices: m.instructionPayloads?.[i]?.instructionAccountIndices ?? [],
            data: m.instructionPayloads?.[i]?.instructionData ?? new Uint8Array(0),
          }))
        : m.instructions.map((ix) => ({
            programAccountIndex: ix.programAccountIndex ?? ix.programAddressIndex,
            accountIndices: ix.accountIndices ?? [],
            data: ix.data ?? new Uint8Array(0),
          }));
    const jupiter = instructions.find(
      (ix) =>
        ix.programAccountIndex !== undefined && staticAccounts[ix.programAccountIndex] === JUPITER,
    );
    if (jupiter === undefined) {
      throw new Error("no Jupiter instruction");
    }
    const data = new Uint8Array(jupiter.data);
    const indices = [...jupiter.accountIndices];
    const kind = startsWith(data, ROUTE_V2)
      ? "route_v2"
      : startsWith(data, SHARED_ROUTE_V2)
        ? "shared_accounts_route_v2"
        : undefined;
    if (kind === undefined) {
      throw new Error("unrecognised discriminator");
    }
    /* Scalars: discriminator(8) [+ u8 id for shared], inAmount u64, quotedOut u64, slippageBps
       u16, platformFeeBps u16 — little-endian. */
    const scalars = kind === "route_v2" ? 8 : 9;
    const dv = new DataView(data.buffer, data.byteOffset);
    const platformFeeBps = dv.getUint16(scalars + 18, true);
    const [mintA, mintB, feeIndex] = kind === "route_v2" ? [3, 4, 10] : ([6, 7, 12] as const);
    const sourceMint = resolve(indices[mintA] ?? -1);
    const destinationMint = resolve(indices[mintB] ?? -1);
    const platformFeeAccount = platformFeeBps > 0 ? resolve(indices[feeIndex] ?? -1) : null;
    /* The meta's token balances index the same full account list: the fee account's delta proves
       the fee landed. */
    // oxlint-disable-next-line typescript/no-restricted-types -- the vector JSON spells a missing fee as null
    let feeMint: string | null = null;
    // oxlint-disable-next-line typescript/no-restricted-types -- same
    let feeDelta: string | null = null;
    if (platformFeeAccount !== null) {
      const accountIndex = indices[feeIndex];
      if (accountIndex === undefined) {
        throw new Error("fee index out of range");
      }
      const amount = (list: ReadonlyArray<TokenBalance> | undefined): TokenBalance | undefined =>
        (list ?? []).find((b) => b.accountIndex === accountIndex);
      const pre = amount(meta.preTokenBalances);
      const post = amount(meta.postTokenBalances);
      const balance = post ?? pre;
      if (balance === undefined) {
        throw new Error("fee account missing from meta token balances");
      }
      feeMint = balance.mint;
      const delta =
        BigInt(post?.uiTokenAmount.amount ?? "0") - BigInt(pre?.uiTokenAmount.amount ?? "0");
      if (delta <= 0n) {
        throw new Error("fee account gained nothing");
      }
      feeDelta = delta.toString(10);
    }
    entry = {
      name,
      signature,
      slot: tx.slot,
      version,
      signer: staticAccounts[0],
      message: message.toString("base64"),
      lookupTables,
      expected: {
        kind,
        platformFeeBps,
        platformFeeAccount,
        sourceMint,
        destinationMint,
        feeMint,
        feeDelta,
      },
    };
    kept++;
  } catch (error) {
    entry = previous.get(signature);
    if (entry === undefined) {
      throw new Error(`${name} ${signature}: ${String(error)} and no previous entry`, {
        cause: error,
      });
    }
    process.stderr.write(`${name} ${signature}: kept previous entry\n`);
  }
  out.push(entry);
  await sleep(150);
}
process.stderr.write(`re-fetched ${kept}/${FIXTURES.length}\n`);
writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);

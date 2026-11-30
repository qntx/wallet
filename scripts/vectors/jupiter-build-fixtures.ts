/// <reference types="node" />
// oxlint-disable eslint/no-await-in-loop -- requests are sequential and throttled by design
/**
 * Regenerates the engine's Jupiter `/build` platform-fee fixtures
 * (packages/wallet-engine/tests/fixtures/jupiter-build-fee-buy.json and
 * jupiter-build-fee-sell.json): real keyless https://api.jup.ag/swap/v2/build answers for the same
 * pair, amount and taker as tests/fixtures/jupiter-build.json (wSOL→USDC, 0.1 SOL) with
 * platformFeeBps=50 and the fee account the owner's ATA of USDC (buy side) or of wSOL (sell side) —
 * the owner 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM is the fixture taker's key pair enemy, an
 * address the tests control no key for. `/build` does not validate the fee account; the fixtures
 * exist to pin the wire shape, not a landed swap.
 *
 * Each fixture carries the lookup-table account data the build compresses against, fetched from the
 * public RPC the way tests/fixtures/jupiter-build.json does.
 *
 * Run from the repo root: bun scripts/vectors/jupiter-build-fixtures.ts
 */
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../../packages/wallet-chains/package.json", import.meta.url),
);

const FEE_OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const TAKER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const RPC = "https://api.mainnet-beta.solana.com";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the CJS require is untyped
const { getAddressEncoder } = require("@solana/addresses") as {
  getAddressEncoder: () => { encode: (a: string) => Uint8Array };
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the CJS require is untyped
const { getProgramDerivedAddress } = require("@solana/kit") as {
  getProgramDerivedAddress: (input: {
    programAddress: string;
    seeds: ReadonlyArray<Uint8Array>;
  }) => Promise<readonly [string, number]>;
};

/** The associated token address of owner/mint — the canonical PDA derivation, seeds in order. */
const associatedTokenAddress = async (owner: string, mint: string): Promise<string> => {
  const enc = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [enc.encode(owner), enc.encode(TOKEN_PROGRAM), enc.encode(mint)],
  });
  return ata;
};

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
    return j !== null && typeof j === "object" && "result" in j ? j.result : undefined;
  }
  throw new Error("rate limited");
};

const build = async (feeAccount: string): Promise<unknown> => {
  const url = new URL("https://api.jup.ag/swap/v2/build");
  url.searchParams.set("inputMint", WSOL);
  url.searchParams.set("outputMint", USDC);
  url.searchParams.set("amount", "100000000");
  url.searchParams.set("taker", TAKER);
  url.searchParams.set("slippageBps", "50");
  url.searchParams.set("platformFeeBps", "50");
  url.searchParams.set("feeAccount", feeAccount);
  const r = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`/build answered ${r.status}: ${text.slice(0, 200)}`);
  }
  return r.json();
};

type BuildBody = {
  readonly addressesByLookupTableAddress?: Record<string, unknown>;
  readonly swapInstruction?: {
    readonly accounts?: ReadonlyArray<{ readonly pubkey: string }>;
    readonly data?: string;
  };
};

for (const [label, mint] of [
  ["buy", USDC],
  ["sell", WSOL],
] as const) {
  const feeAccount = await associatedTokenAddress(FEE_OWNER, mint);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the upstream JSON shape
  const body = (await build(feeAccount)) as BuildBody;
  const tables = Object.keys(body.addressesByLookupTableAddress ?? {});
  const alts: Record<string, unknown> = {};
  for (const table of tables) {
    alts[table] = await rpc("getAccountInfo", [table, { encoding: "base64" }]);
    await sleep(200);
  }
  /* The wire account at the instruction's fee index must be the account passed — proof `/build`
     honoured it: 10 for route_v2, 12 for shared_accounts_route_v2. */
  const data = body.swapInstruction?.data;
  const shared =
    typeof data === "string" &&
    Buffer.from(data, "base64")
      .subarray(0, 4)
      .equals(Buffer.from([0xd1, 0x98, 0x53, 0x93]));
  const feeIndex = shared ? 12 : 10;
  const atFeeIndex = body.swapInstruction?.accounts?.[feeIndex]?.pubkey;
  if (atFeeIndex !== feeAccount) {
    throw new Error(
      `${label}: swap account ${feeIndex} is ${String(atFeeIndex)}, not the fee account ${feeAccount}`,
    );
  }
  writeFileSync(
    `packages/wallet-engine/tests/fixtures/jupiter-build-fee-${label}.json`,
    `${JSON.stringify({ build: body, alts }, null, 1)}\n`,
  );
  process.stderr.write(`${label}: fee account ${feeAccount}, ${tables.length} tables\n`);
}

import { base64 } from "@scure/base";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getCompiledTransactionMessageEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  blockhash as toBlockhash,
} from "@solana/kit";
import type { Instruction } from "@solana/kit";
/**
 * Live mainnet verification of the Jupiter platform fee end to end — opt-in, skipped by default:
 * `ENGINE_LIVE_JUPITER=1 bunx vp test run --project unit tests/jupiter-fee-live.test.ts`.
 *
 * Builds a real SOL→USDC quote through Jupiter's keyless `/build` with platformFeeBps=50 and an
 * existing mainnet USDC fee account, compiles the v0 message against the chain-read lookup tables,
 * decodes the intent, and simulates on mainnet: the fee account's token amount must grow by the
 * exact buy-side fee formula's expectation.
 */
import { describe, expect, it } from "vite-plus/test";

import { decodeSolana, namedTableAccounts, parseCompiledMessage } from "@qntx/wallet-chains/solana";

import type { SolanaRpc } from "../src/networks/controller.ts";
import { jupiterIx, readLookupTable } from "../src/swaps/jupiter.ts";

const RUN = process.env["ENGINE_LIVE_JUPITER"] === "1";

const RPC_URL = "https://api.mainnet-beta.solana.com";
const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
/* A funded, system-owned mainnet wallet distinct from the fee account's owner — the swap output
   must not land in the fee account, or its delta mixes output and fee. Simulation never needs its
   key. */
const TAKER = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
const FEE_ACCOUNT = "FGETo8T8wMcN2wCjav8VK6eh3dLk63evNDPxzLSJra8B";
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BPS = 50n;

const rpc: SolanaRpc = {
  call: async (method, params) => {
    const res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error !== undefined) {
      throw new Error(`rpc ${method}: ${body.error.message ?? "error"}`);
    }
    return body.result;
  },
};

type WireIx = {
  readonly programId: string;
  readonly accounts: ReadonlyArray<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  readonly data: string;
};

type BuildBody = {
  readonly outAmount: string;
  readonly setupInstructions: ReadonlyArray<WireIx>;
  readonly swapInstruction: WireIx;
  readonly cleanupInstruction?: WireIx | null;
  readonly addressesByLookupTableAddress: Record<string, ReadonlyArray<string>>;
};

type Table = { readonly address: string; readonly addresses: ReadonlyArray<string> };

const u64At = (data: Uint8Array, offset: number): bigint => {
  const view = new DataView(data.buffer, data.byteOffset + offset, 8);
  return view.getBigUint64(0, true);
};

const tokenAmount = async (account: string): Promise<bigint> => {
  const result = (await rpc.call("getAccountInfo", [account, { encoding: "base64" }])) as {
    value?: { data?: [string, string] } | undefined;
  };
  const raw = result.value?.data?.[0];
  if (raw === undefined) {
    throw new Error(`the fee account ${account} is not on chain`);
  }
  return u64At(base64.decode(raw), 64);
};

const wireIx = (ix: WireIx): Instruction =>
  jupiterIx({
    programId: ix.programId,
    accounts: ix.accounts.map((a) => ({
      address: a.pubkey,
      signer: a.isSigner,
      writable: a.isWritable,
    })),
    data: base64.decode(ix.data),
  });

/**
 * Chain-read lookup tables — the message compresses against what the chain says, never the wire
 * claim; the declared contents must match exactly.
 */
const readTables = async (
  declared: Record<string, ReadonlyArray<string>>,
): Promise<ReadonlyArray<Table>> =>
  Promise.all(
    Object.entries(declared).map(async ([table, want]) => {
      const result = (await rpc.call("getAccountInfo", [
        table,
        { encoding: "base64", commitment: "confirmed" },
      ])) as { value?: { owner: string; data: [string, string] } | undefined };
      if (result.value === undefined) {
        throw new Error(`lookup table ${table} missing on chain`);
      }
      const addresses = readLookupTable(result.value.owner, base64.decode(result.value.data[0]));
      if (addresses.length !== want.length || addresses.some((a, i) => a !== want[i])) {
        throw new Error(`lookup table ${table} differs from the wire claim`);
      }
      return { address: table, addresses };
    }),
  );

/** The full instruction set — setup, swap, then cleanup when present. */
const allInstructions = (build: BuildBody): ReadonlyArray<WireIx> =>
  build.cleanupInstruction === null || build.cleanupInstruction === undefined
    ? [...build.setupInstructions, build.swapInstruction]
    : [...build.setupInstructions, build.swapInstruction, build.cleanupInstruction];

/** The fee account's post-simulation token amount — the simulation must return the account. */
const postAmountOf = (value: {
  readonly accounts?: ReadonlyArray<{ data: [string, string] } | undefined>;
}): bigint => {
  const postAccount = value.accounts?.[0];
  if (postAccount === undefined) {
    throw new Error("the simulation returned no fee account state");
  }
  return u64At(base64.decode(postAccount.data[0]), 64);
};

/** V0 compile with the chain-read tables, pinning every table-resolved named account static. */
const compileV0 = (
  from: string,
  instructions: ReadonlyArray<Instruction>,
  lifetime: { readonly blockhash: string; readonly lastValidBlockHeight: bigint },
  lookupTables: ReadonlyArray<Table>,
): Uint8Array => {
  const encode = (compilable: Parameters<typeof compileTransactionMessage>[0]): Uint8Array =>
    new Uint8Array(
      getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(compilable)),
    );
  const withIxs = appendTransactionMessageInstructions(
    [...instructions],
    setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: toBlockhash(lifetime.blockhash),
        lastValidBlockHeight: lifetime.lastValidBlockHeight,
      },
      setTransactionMessageFeePayer(address(from), createTransactionMessage({ version: 0 })),
    ),
  );
  const compilable = compressTransactionMessageUsingAddressLookupTables(
    withIxs,
    Object.fromEntries(lookupTables.map((t) => [address(t.address), t.addresses.map(address)])),
  );
  const named = new Set(namedTableAccounts(parseCompiledMessage(encode(compilable)), lookupTables));
  const pinned = compilable.instructions.map((ix) => ({
    ...ix,
    accounts: (ix.accounts ?? []).map((meta) =>
      "lookupTableAddress" in meta && named.has(meta.address)
        ? { address: meta.address, role: meta.role }
        : meta,
    ),
  }));
  return encode({ ...compilable, instructions: pinned });
};

/** Zeroed signatures over the message — sigVerify is off, so the bytes never verify. */
const wireBytes = (messageBytes: Uint8Array): Uint8Array => {
  const { numRequiredSignatures } = parseCompiledMessage(messageBytes);
  const out = new Uint8Array(1 + numRequiredSignatures * 64 + messageBytes.length);
  out[0] = numRequiredSignatures;
  out.set(messageBytes, 1 + numRequiredSignatures * 64);
  return out;
};

describe.runIf(RUN)("jupiter platform fee on mainnet", () => {
  it(
    "a simulated fee-bearing swap grows the fee account by the buy-side fee within 1%",
    { timeout: 120_000 },
    async () => {
      /* The taker only pays in simulation (sigVerify false) — but must hold the input. */
      const balance = (await rpc.call("getBalance", [TAKER, { commitment: "confirmed" }])) as {
        value: number;
      };
      expect(balance.value).toBeGreaterThanOrEqual(50_000_000);
      const pre = await tokenAmount(FEE_ACCOUNT);

      const params = new URLSearchParams({
        inputMint: WSOL,
        outputMint: USDC,
        amount: "10000000",
        taker: TAKER,
        slippageBps: "50",
        platformFeeBps: "50",
        feeAccount: FEE_ACCOUNT,
      });
      const res = await fetch(`https://api.jup.ag/swap/v2/build?${params}`, {
        headers: { "user-agent": "Mozilla/5.0" },
      });
      expect(res.status).toBe(200);
      const build = (await res.json()) as BuildBody;
      const outAmount = BigInt(build.outAmount);

      /* Chain-read lookup tables, verified equal to the wire claim inside readTables. */
      const lookupTables = await readTables(build.addressesByLookupTableAddress);

      const all = allInstructions(build);
      const hashResult = (await rpc.call("getLatestBlockhash", [{ commitment: "confirmed" }])) as {
        value: { blockhash: string; lastValidBlockHeight: number };
      };
      const messageBytes = compileV0(
        TAKER,
        all.map(wireIx),
        {
          blockhash: hashResult.value.blockhash,
          lastValidBlockHeight: BigInt(hashResult.value.lastValidBlockHeight),
        },
        lookupTables,
      );

      const intent = decodeSolana(
        {
          kind: "solana.transaction",
          network: MAINNET,
          account: { kind: "hd", walletId: "w", groupIndex: 0, template: "solana.bip44" },
          message: messageBytes,
          lookupTables,
        },
        TAKER,
      );
      expect(intent.platformFees).toStrictEqual([{ bps: 50, account: FEE_ACCOUNT }]);

      /* Simulate with the fee account's post-state returned, and compare against the pre amount. */
      const simResult = (await rpc.call("simulateTransaction", [
        base64.encode(wireBytes(messageBytes)),
        {
          encoding: "base64",
          sigVerify: false,
          replaceRecentBlockhash: true,
          commitment: "confirmed",
          accounts: { addresses: [FEE_ACCOUNT], encoding: "base64" },
        },
      ])) as {
        value: {
          err: unknown;
          accounts?: ReadonlyArray<{ data: [string, string] } | undefined>;
        };
      };
      expect(simResult.value.err).toBeNull();
      const post = postAmountOf(simResult.value);

      /* Buy-side fee: ⌊outAmount·bps/(10⁴−bps)⌋, within ±1%: the simulation reprices the route after the build. */
      const expected = (outAmount * BPS) / 9950n;
      const delta = post - pre;
      const lower = (expected * 99n) / 100n;
      const upper = (expected * 101n) / 100n;
      console.log(
        `live jupiter fee: outAmount=${outAmount} expected fee=${expected} pre=${pre} post=${post} delta=${delta}`,
      );
      expect(delta).toBeGreaterThanOrEqual(lower);
      expect(delta).toBeLessThanOrEqual(upper);
    },
  );
});

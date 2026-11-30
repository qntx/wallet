import { describe, expect, it } from "vite-plus/test";

import { PROGRAM_IDS } from "@qntx/wallet-chains/solana";

import { SolanaChainAdapter } from "../src/chains/solana.ts";
import type { SolanaRpc } from "../src/networks/controller.ts";

const MEMO_PROGRAM_V2 = PROGRAM_IDS.memo2;

const FROM = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const TO = "82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny";
const REF1 = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const REF2 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** A stub rpc: blockhash, simulation, and a live account for every getAccountInfo. */
const rpc = {
  // oxlint-disable-next-line typescript/require-await -- the seam's signature is a promise
  call: async (method: string) => {
    if (method === "getLatestBlockhash") {
      return {
        value: {
          blockhash: "11111111111111111111111111111111",
          lastValidBlockHeight: 1000,
        },
      };
    }
    if (method === "simulateTransaction") {
      return { value: { unitsConsumed: 10000 } };
    }
    if (method === "getAccountInfo") {
      return { value: { owner: "11111111111111111111111111111111", data: ["", "base64"] } };
    }
    throw new Error(`unexpected ${method}`);
  },
} as unknown as SolanaRpc;

type Ix = {
  readonly programAddress: string;
  readonly accounts?: ReadonlyArray<{ readonly address: string; readonly role: number }>;
  readonly data?: Uint8Array;
};

describe("SolanaIntent memo and references", () => {
  const adapter = new SolanaChainAdapter();

  it("places the memo immediately before the SOL transfer and appends references read-only", async () => {
    const tx = await adapter.build(rpc, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", FROM, {
      kind: "sol",
      to: TO,
      lamports: 1000n,
      memo: "order 1",
      references: [REF1, REF2],
    });
    const ixs = tx.instructions as unknown as Ix[];
    expect(ixs).toHaveLength(2);
    expect(ixs[0]?.programAddress).toBe(MEMO_PROGRAM_V2);
    expect(ixs[0]?.accounts).toStrictEqual([]);
    expect(new TextDecoder().decode(ixs[0]?.data)).toBe("order 1");
    const [, transfer] = ixs;
    expect(transfer?.programAddress).toBe("11111111111111111111111111111111");
    const tail = transfer?.accounts?.slice(2);
    expect(tail?.map((a) => a.address)).toStrictEqual([REF1, REF2]);
    expect(tail?.every((a) => a.role === 0)).toBe(true);
  });

  it("keeps the SPL transfer last with memo before it and the reference appended", async () => {
    const tx = await adapter.build(rpc, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", FROM, {
      kind: "spl",
      mint: MINT,
      to: TO,
      amount: 5n,
      decimals: 6,
      memo: "invoice 42",
      references: [REF1],
    });
    const ixs = tx.instructions as unknown as Ix[];
    const last = ixs.at(-1);
    const memoIx = ixs.at(-2);
    // The destination ATA exists in this stub, so no ATA-create: [memo, transferChecked].
    expect(memoIx?.programAddress).toBe(MEMO_PROGRAM_V2);
    expect(last?.programAddress).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const extra = last?.accounts?.slice(4);
    expect(extra?.map((a) => a.address)).toStrictEqual([REF1]);
  });

  it("refuses memo-breaking inputs with invalid-request", async () => {
    await expect(
      adapter.build(rpc, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", FROM, {
        kind: "sol",
        to: TO,
        lamports: 1n,
        memo: "two\nlines",
      }),
    ).rejects.toMatchObject({ code: "invalid-request" });
  });
});

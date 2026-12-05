import {
  appendTransactionMessageInstructions,
  blockhash,
  compileTransactionMessage,
  createTransactionMessage,
  getCompiledTransactionMessageEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  address as solAddress,
} from "@solana/kit";
import { describe, expect, it } from "vite-plus/test";

import { decodeSolana } from "@qntx/wallet-chains/solana";

import { SolanaChainAdapter } from "../src/chains/solana.ts";
import type { SolanaRpc } from "../src/networks/controller.ts";

const NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const FROM = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const TO = "82ZJ7nbGpixjeDCmEhUcmwXYfvurzAgGdtSMuHnUgyny";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const rpc = (ataExists: boolean) =>
  ({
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
        return ataExists
          ? { value: { owner: "11111111111111111111111111111111", data: ["", "base64"] } }
          : { value: null };
      }
      throw new Error(`unexpected ${method}`);
    },
  }) as unknown as SolanaRpc;

const compile = (from: string, ixs: never[]): Uint8Array => {
  const message = appendTransactionMessageInstructions(
    ixs,
    setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: blockhash("11111111111111111111111111111111"),
        lastValidBlockHeight: 1000n,
      },
      setTransactionMessageFeePayer(solAddress(from), createTransactionMessage({ version: 0 })),
    ),
  );
  return new Uint8Array(
    getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message)),
  );
};

const ACCOUNT = { kind: "hd", walletId: "w", groupIndex: 0, template: "solana" } as const;

const outflowOf = async (ataExists: boolean) => {
  const adapter = new SolanaChainAdapter();
  const tx = await adapter.build(rpc(ataExists), NETWORK, FROM, {
    kind: "spl",
    mint: MINT,
    to: TO,
    amount: 5n,
    decimals: 6,
  });
  const intent = decodeSolana(
    {
      kind: "solana.transaction",
      network: NETWORK,
      account: ACCOUNT,
      message: compile(FROM, tx.instructions as never[]),
    } as never,
    FROM,
  );
  return intent.outflows[0];
};

describe("solana spl send — the outflow owner", () => {
  it("a missing destination ATA creates it in-message, so the outflow names the owner", async () => {
    const outflow = await outflowOf(false);
    expect(outflow?.owner).toBe(TO);
    expect(outflow?.to).not.toBe(TO);
  });

  it("an existing destination ATA carries no owner", async () => {
    const outflow = await outflowOf(true);
    expect(outflow?.owner).toBeUndefined();
  });
});

import { base64 } from "@scure/base";
import { findAssociatedTokenPda } from "@solana-program/token";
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
import type { Independent, SolanaRpc as Rpc, SolanaRpc } from "../src/networks/controller.ts";
import type {
  AccountRef,
  PrepareParams,
  RouteContext,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { prepareSolana } from "../src/transactions/solana.ts";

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

  it("an existing destination ATA is named the same way: the create is always in the message", async () => {
    const outflow = await outflowOf(true);
    expect(outflow?.owner).toBe(TO);
    expect(outflow?.to).not.toBe(TO);
  });
});

const GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DEVNET_NET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const ACCOUNT_REF: AccountRef = {
  kind: "hd",
  walletId: "w",
  groupIndex: 0,
  template: "solana.bip44-change",
};
const TOKEN2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** A send-pipeline rpc: the Token-2022 mint exists, the destination ATA depends on `ataExists`. */
const sendRpc = (
  ataExists: boolean,
): { call: (method: string, params: unknown[]) => Promise<unknown> } => {
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    await Promise.resolve();
    switch (method) {
      case "getLatestBlockhash":
        return {
          value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1000 },
        };
      case "getGenesisHash":
        return GENESIS;
      case "isBlockhashValid":
        return { context: { slot: 5000 }, value: true };
      case "getRecentPrioritizationFees":
        return [];
      case "getMinimumBalanceForRentExemption":
        return (params[0] as number) === 170 ? 2074080 : 890880;
      case "getAccountInfo": {
        const target = String(params[0]);
        if (target === MINT) {
          return {
            value: {
              lamports: 1000000,
              owner: TOKEN2022,
              data: [base64.encode(new Uint8Array(82)), "base64"],
            },
          };
        }
        return {
          value: ataExists
            ? {
                lamports: 2074080,
                owner: TOKEN2022,
                data: [base64.encode(new Uint8Array(170)), "base64"],
              }
            : null,
        };
      }
      case "getMultipleAccounts": {
        const keys = Array.isArray(params[0]) ? (params[0] as string[]) : [];
        return {
          value: keys.map((key) =>
            key === MINT
              ? {
                  lamports: 1000000,
                  owner: TOKEN2022,
                  data: [base64.encode(new Uint8Array(82)), "base64"],
                }
              : ataExists
                ? {
                    lamports: 2074080,
                    owner: TOKEN2022,
                    data: [base64.encode(new Uint8Array(170)), "base64"],
                  }
                : null,
          ),
        };
      }
      case "simulateTransaction":
        return { value: { err: null, logs: [], unitsConsumed: 6000 } };
      case "getBlockHeight":
        return 99000;
      default:
        throw new Error(`unmocked ${method}`);
    }
  };
  return { call };
};

const sendCtx = (api: {
  call: (method: string, params: unknown[]) => Promise<unknown>;
}): RouteContext => ({
  options: {
    networks: {
      solanaRpc: () => api,
      independentSolanaRpc: (): Independent<Rpc> => ({ kind: "not-needed" }),
      info: () => ({ id: DEVNET_NET, genesisHash: GENESIS, testnet: false }),
    } as never,
    wallet: {} as never,
    openStore: async () => Promise.resolve({} as never),
    random: (n: number) => new Uint8Array(n).fill(0x55),
    setTimer: () => () => {},
    now: () => 1000000,
    logger: { warn: () => {} },
    chains: {
      account: async () =>
        Promise.resolve({ template: "solana.bip44-change", network: DEVNET_NET, address: FROM }),
      sign: async () => Promise.reject(new Error("not signed in this test")),
    } as never,
  },
  transition: async (tx: TrackedTransaction, next: Partial<TrackedTransaction>) =>
    Promise.resolve({ ...tx, ...next }),
  track: () => {},
  txs: () => ({}),
  newId: () => "tx-test",
});

const splParams: PrepareParams = {
  account: ACCOUNT_REF,
  network: DEVNET_NET,
  to: TO,
  amount: 5n,
  token: MINT,
  decimals: 6,
  fee: "normal",
};

describe("solana spl send — account creations on the prepared request", () => {
  it("a missing destination ATA lists its creation with the Token-2022 rent", async () => {
    const prepared = await prepareSolana(sendCtx(sendRpc(false)), splParams);
    const creations = prepared.solana?.accountCreations;
    expect(creations).toHaveLength(1);
    expect(creations?.[0]?.owner).toBe(TO);
    expect(creations?.[0]?.mint).toBe(MINT);
    expect(creations?.[0]?.program).toBe(TOKEN2022);
    expect(creations?.[0]?.rent).toStrictEqual({
      asset: "lamports",
      amount: "2074080",
      decimals: 9,
      symbol: "SOL",
    });
    const [expectedAta] = await findAssociatedTokenPda({
      mint: solAddress(MINT),
      owner: solAddress(TO),
      tokenProgram: solAddress(TOKEN2022),
    });
    expect(creations?.[0]?.account).toBe(expectedAta);
    prepared.release();
  });

  it("an existing destination ATA names no creations: the idempotent create pays no rent", async () => {
    const prepared = await prepareSolana(sendCtx(sendRpc(true)), splParams);
    expect(prepared.solana).toBeUndefined();
    prepared.release();
  });
});

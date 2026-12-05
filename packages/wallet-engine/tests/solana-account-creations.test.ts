import { base64 } from "@scure/base";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getTokenSize,
} from "@solana-program/token-2022";
import {
  appendTransactionMessageInstructions,
  blockhash,
  compileTransactionMessage,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getCompiledTransactionMessageEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import type { Address, Instruction } from "@solana/kit";
import { describe, expect, it } from "vite-plus/test";

import { PROGRAM_IDS } from "@qntx/wallet-chains/solana";

import { SolanaChainAdapter } from "../src/chains/solana.ts";
import type { SolanaRpc } from "../src/networks/controller.ts";

const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const decoder = getAddressDecoder();
const addr = (n: number): Address => decoder.decode(new Uint8Array(32).fill(n));

const SIGNER = addr(1);
const WALLET = addr(2);
const ATA = addr(3);
const MINT = addr(4);
const NEW_ACCOUNT = addr(5);
const OTHER = addr(6);

const compile = (instructions: ReadonlyArray<Instruction>, payer: Address = SIGNER): Uint8Array => {
  const message = appendTransactionMessageInstructions(
    [...instructions],
    setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: blockhash(addr(10)), lastValidBlockHeight: 1n },
      setTransactionMessageFeePayer(payer, createTransactionMessage({ version: 0 })),
    ),
  );
  return new Uint8Array(
    getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message)),
  );
};

const ataCreate = (
  tokenProgram: string,
  over: { ata?: Address; mint?: Address; payer?: Address; wallet?: Address } = {},
): Instruction =>
  getCreateAssociatedTokenIdempotentInstruction({
    payer: createNoopSigner(over.payer ?? SIGNER),
    ata: over.ata ?? ATA,
    owner: over.wallet ?? WALLET,
    mint: over.mint ?? MINT,
    tokenProgram: tokenProgram as never,
  });

type Account = { lamports: number; owner: string; data: Uint8Array };

const wire = (account: Account | undefined) =>
  account === undefined
    ? null
    : {
        lamports: account.lamports,
        owner: account.owner,
        data: [base64.encode(account.data), "base64"],
      };

type Call = { method: string; params: unknown[] };

/** A stub rpc: `accounts` answers getMultipleAccounts by key, `rents` the rent of a space. */
const fakeRpc = (
  accounts: Record<string, Account | undefined>,
  rents: Record<number, number>,
): { rpc: SolanaRpc; calls: Call[] } => {
  const calls: Call[] = [];
  const rpc = {
    call: async (method: string, params: unknown[]): Promise<unknown> => {
      await Promise.resolve();
      calls.push({ method, params });
      if (method === "getMultipleAccounts") {
        const keys = params[0] as string[];
        return { value: keys.map((key) => wire(accounts[key])) };
      }
      if (method === "getMinimumBalanceForRentExemption") {
        const space = params[0] as number;
        if (rents[space] === undefined) {
          throw new Error(`unexpected rent space ${space}`);
        }
        return rents[space];
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as SolanaRpc;
  return { rpc, calls };
};

const rentCalls = (calls: Call[]): ReadonlyArray<number> =>
  calls
    .filter((c) => c.method === "getMinimumBalanceForRentExemption")
    .map((c) => c.params[0] as number);

/**
 * A Token-2022 mint account: the 82-byte classic layout plus, for extension mints, the account-type
 * byte and the TLV region.
 */
const mintData = (extensions: Array<{ type: number; length: number }> = []): Uint8Array => {
  if (extensions.length === 0) {
    return new Uint8Array(82);
  }
  const tlv = extensions.reduce((sum, e) => sum + 4 + e.length, 0);
  const data = new Uint8Array(166 + tlv);
  data[165] = 1;
  const view = new DataView(data.buffer);
  let cursor = 166;
  for (const extension of extensions) {
    view.setUint16(cursor, extension.type, true);
    view.setUint16(cursor + 2, extension.length, true);
    cursor += 4 + extension.length;
  }
  return data;
};

const token2022Mint: Account = {
  lamports: 1000000,
  owner: PROGRAM_IDS.token2022,
  data: mintData(),
};
const feeMint: Account = {
  lamports: 1000000,
  owner: PROGRAM_IDS.token2022,
  data: mintData([{ type: 1, length: 108 }]),
};

describe("SolanaChainAdapter.accountCreations", () => {
  const adapter = new SolanaChainAdapter();

  it("a missing classic Token ATA is a creation at space 165", async () => {
    const { rpc, calls } = fakeRpc({}, { 165: 2039280 });
    const message = compile([ataCreate(PROGRAM_IDS.token)]);
    const creations = await adapter.accountCreations(rpc, MAINNET, SIGNER, message);
    expect(rentCalls(calls)).toStrictEqual([165]);
    expect(creations).toStrictEqual([
      {
        account: ATA,
        owner: WALLET,
        mint: MINT,
        program: PROGRAM_IDS.token,
        rent: { asset: "lamports", amount: "2039280", decimals: 9, symbol: "SOL" },
      },
    ]);
  });

  it("a Token-2022 ATA of a no-extension mint takes 170 bytes — 2,074,080 lamports", async () => {
    expect(getTokenSize([{ __kind: "ImmutableOwner" }] as never)).toBe(170);
    const { rpc, calls } = fakeRpc({ [MINT]: token2022Mint }, { 170: 2074080 });
    const message = compile([ataCreate(PROGRAM_IDS.token2022)]);
    const creations = await adapter.accountCreations(rpc, MAINNET, SIGNER, message);
    expect(rentCalls(calls)).toStrictEqual([170]);
    expect(creations).toStrictEqual([
      {
        account: ATA,
        owner: WALLET,
        mint: MINT,
        program: PROGRAM_IDS.token2022,
        rent: { asset: "lamports", amount: "2074080", decimals: 9, symbol: "SOL" },
      },
    ]);
  });

  it("a Token-2022 ATA of a TransferFeeConfig mint adds the TransferFeeAmount extension — 182 bytes", async () => {
    expect(
      getTokenSize([
        { __kind: "ImmutableOwner" },
        { __kind: "TransferFeeAmount", withheldAmount: 0n },
      ] as never),
    ).toBe(182);
    const { rpc, calls } = fakeRpc({ [MINT]: feeMint }, { 182: 2109600 });
    const message = compile([ataCreate(PROGRAM_IDS.token2022)]);
    const creations = await adapter.accountCreations(rpc, MAINNET, SIGNER, message);
    expect(rentCalls(calls)).toStrictEqual([182]);
    expect(creations[0]?.rent.amount).toBe("2109600");
  });

  it("an existing ATA is no creation — and costs no rent call", async () => {
    const existing: Account = {
      lamports: 2039280,
      owner: PROGRAM_IDS.token,
      data: new Uint8Array(165),
    };
    const { rpc, calls } = fakeRpc({ [ATA]: existing }, {});
    const message = compile([ataCreate(PROGRAM_IDS.token)]);
    await expect(adapter.accountCreations(rpc, MAINNET, SIGNER, message)).resolves.toStrictEqual(
      [],
    );
    expect(calls.map((c) => c.method)).toStrictEqual(["getMultipleAccounts"]);
  });

  it("a create another payer pays names no creation — and reads nothing", async () => {
    const { rpc, calls } = fakeRpc({}, { 165: 2039280 });
    const message = compile([ataCreate(PROGRAM_IDS.token, { payer: OTHER })]);
    await expect(adapter.accountCreations(rpc, MAINNET, SIGNER, message)).resolves.toStrictEqual(
      [],
    );
    expect(calls).toStrictEqual([]);
  });

  it("a System CreateAccount from the signer rents the instruction's space", async () => {
    const create = getCreateAccountInstruction({
      payer: createNoopSigner(SIGNER),
      newAccount: createNoopSigner(NEW_ACCOUNT),
      lamports: 1000n,
      space: 200n,
      programAddress: addr(9),
    });
    const { rpc, calls } = fakeRpc({}, { 200: 2662080 });
    const message = compile([create]);
    const creations = await adapter.accountCreations(rpc, MAINNET, SIGNER, message);
    expect(rentCalls(calls)).toStrictEqual([200]);
    expect(creations).toStrictEqual([
      {
        account: NEW_ACCOUNT,
        owner: addr(9),
        program: addr(9),
        rent: { asset: "lamports", amount: "2662080", decimals: 9, symbol: "SOL" },
      },
    ]);
    expect(creations[0]?.mint).toBeUndefined();
  });

  it("a message without creations reads nothing", async () => {
    const { rpc, calls } = fakeRpc({}, {});
    const message = compile([]);
    await expect(adapter.accountCreations(rpc, MAINNET, SIGNER, message)).resolves.toStrictEqual(
      [],
    );
    expect(calls).toStrictEqual([]);
  });
});

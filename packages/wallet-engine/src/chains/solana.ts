import { base64 } from "@scure/base";
import { getAddressLookupTableDecoder } from "@solana-program/address-lookup-table";
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import {
  getDeactivateInstruction,
  getDelegateStakeInstruction,
  getInitializeInstruction,
  getWithdrawInstruction,
} from "@solana-program/stake";
import {
  getCreateAccountWithSeedInstruction,
  getNonceDecoder,
  getTransferSolInstruction,
  NonceState,
  SYSTEM_PROGRAM_ADDRESS,
} from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
/**
 * Solana chain adapter — native SOL and SPL-token transfers as v0 messages without lookup tables.
 * Compute-unit headroom is simulated-units x 1.1; the priority fee comes from
 * getRecentPrioritizationFees percentiles (p50/p75/p90) over the writable accounts. Broadcast is
 * sendTransaction(skipPreflight:false, maxRetries:0) re-sent every 2 s while the blockhash is live;
 * an expired lastValidBlockHeight without confirmation is `dropped` only once `isBlockhashValid` on
 * the same endpoint says the hash is dead — a bound read from a lagging endpoint is never enough. A
 * 1232-byte compiled message is rejected before signing (wallet-built sends stay v0); finalize also
 * wraps the v1 messages Wallet Standard and WalletConnect callers hand us.
 */
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransactionMessage,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getCompiledTransactionMessageEncoder,
  getU32Decoder,
  getU64Decoder,
  isSignerRole,
  isWritableRole,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import type { Instruction } from "@solana/kit";

import { ChainError } from "@qntx/wallet-chains";
import type { AssetAmount } from "@qntx/wallet-chains";
import { networkMeta } from "@qntx/wallet-chains/networks";
import {
  PROGRAM_IDS,
  SOLANA_NATIVE_ASSET,
  namedTableAccounts,
  parseCompiledMessage,
  solanaTokenTable,
} from "@qntx/wallet-chains/solana";

import { sendMemoBytes } from "../errors.ts";
import type { SolanaRpc } from "../networks/controller.ts";
import { boundedSimulation } from "../requests/simulation.ts";
import type { AssetChange, SimulationOutcome } from "../requests/simulation.ts";
import { finalizeSolanaWire, unsignedSolanaWire } from "./solana-wire.ts";

/** Token-2022 program id — the mint's owner for extension mints. */
export const TOKEN_2022_PROGRAM: string = PROGRAM_IDS.token2022;

/**
 * Agave `MAX_PROCESSING_AGE`: `getLatestBlockhash` reports `lastValidBlockHeight` as the height of
 * the blockhash's bank plus 150. A dApp transaction's message carries only the blockhash, so its
 * expiry is bounded by the processed height read before broadcast plus this.
 */
export const SOLANA_MAX_PROCESSING_AGE = 150n;

export const MAX_MESSAGE_BYTES = 1232;
const ADDRESS_BYTES = 32;
const TOKEN_ACCOUNT_MIN_BYTES = 72;
const MINT_BYTES = 82;
const MINT_DECIMALS_OFFSET = 44;
const MINT_INITIALIZED_OFFSET = 45;
const MINT_ACCOUNT_TYPE_OFFSET = 165;
const MINT_ACCOUNT_TYPE = 1;
const TOKEN_ACCOUNT_OWNER_OFFSET = 32;
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;

const addressDecoder = getAddressDecoder();

type RawAccount = {
  readonly lamports: bigint;
  readonly owner: string;
  readonly data: Uint8Array;
};

const parseAccount = (value: unknown, what: string): RawAccount | undefined => {
  const record = obj(value);
  const data = record?.["data"];
  if (
    record === undefined ||
    !Array.isArray(data) ||
    typeof data[0] !== "string" ||
    typeof record["owner"] !== "string"
  ) {
    return undefined;
  }
  return {
    lamports: rpcInt(what, "lamports", record["lamports"]),
    owner: record["owner"],
    data: base64.decode(data[0]),
  };
};

const accountList = (value: unknown, what: string): ReadonlyArray<RawAccount | undefined> => {
  const list = Array.isArray(value) ? (value as unknown[]) : [];
  return list.map((entry) => parseAccount(entry, what));
};

const u64Decoder = getU64Decoder();
const readU64 = (data: Uint8Array, offset: number): bigint => u64Decoder.decode(data, offset);
const u32Decoder = getU32Decoder();
const readU32 = (data: Uint8Array, offset: number): number => u32Decoder.decode(data, offset);

/**
 * An account a Solana transaction creates with the signer's lamports — host-side display data read
 * at prepare.
 */
export type SolanaAccountCreation = {
  /** The created account. */
  readonly account: string;
  /**
   * Who controls it: the wallet an associated token account belongs to; for a System CreateAccount,
   * the program it is assigned to.
   */
  readonly owner: string;
  /** The mint of a created token account. */
  readonly mint?: string;
  /**
   * The program that owns the new account: Token or Token-2022 for an ATA, the CreateAccount
   * `owner` argument otherwise.
   */
  readonly program: string;
  /** The rent-exempt minimum for the account's size (`getMinimumBalanceForRentExemption`). */
  readonly rent: AssetAmount;
};

/* spl-token-2022 ExtensionType::get_required_init_account_extensions — the token-account
   extension each mint extension forces onto every account of the mint, with its init length.
   Mint extension ids not in the map require nothing on the account. */
const MINT_REQUIRED_ACCOUNT_EXTENSIONS: Readonly<Record<number, number>> = {
  1: 8, // TransferFeeConfig → TransferFeeAmount
  9: 0, // NonTransferable → NonTransferableAccount
  14: 1, // TransferHook → TransferHookAccount
  16: 64, // ConfidentialTransferFeeConfig → ConfidentialTransferFeeAmount
  26: 0, // Pausable → PausableAccount
};

/** The token-account space a Token-2022 ATA of `mintData` needs, or undefined when unreadable. */
const token2022AtaSpace = (mintData: Uint8Array): number | undefined => {
  // 165 base + 1 account-type byte + the 4-byte ImmutableOwner TLV the ATA program always adds.
  let space = 170;
  if (mintData.length <= 166 || mintData[165] !== 1) {
    return space;
  }
  const view = new DataView(mintData.buffer, mintData.byteOffset);
  let cursor = 166;
  while (cursor + 4 <= mintData.length) {
    const type = view.getUint16(cursor, true);
    const length = view.getUint16(cursor + 2, true);
    if (type === 0) {
      break;
    }
    const required = MINT_REQUIRED_ACCOUNT_EXTENSIONS[type];
    if (required !== undefined) {
      space += 4 + required;
    }
    cursor += 4 + length;
  }
  return space;
};

/**
 * Mint accounts among the watched pre/post accounts: owner the Token or Token-2022 program and
 * either the classic 82-byte layout or, for Token-2022, the extension region tagging the Mint
 * account type; `is_initialized` set. Decimals sit at byte 44 of either layout.
 */
const mintDecimalsAt = (
  watch: ReadonlyArray<string>,
  post: ReadonlyArray<RawAccount | undefined>,
  pre: ReadonlyArray<RawAccount | undefined>,
): Map<string, number> => {
  const decimals = new Map<string, number>();
  for (const [index, key] of watch.entries()) {
    const account = post[index] ?? pre[index];
    if (
      account === undefined ||
      (account.owner !== PROGRAM_IDS.token && account.owner !== PROGRAM_IDS.token2022) ||
      !(
        account.data.length === MINT_BYTES ||
        (account.owner === PROGRAM_IDS.token2022 &&
          account.data.length > MINT_ACCOUNT_TYPE_OFFSET &&
          account.data[MINT_ACCOUNT_TYPE_OFFSET] === MINT_ACCOUNT_TYPE)
      ) ||
      account.data[MINT_INITIALIZED_OFFSET] !== 1
    ) {
      continue;
    }
    decimals.set(key, account.data[MINT_DECIMALS_OFFSET] ?? 0);
  }
  return decimals;
};

/** Token and Token-2022 accounts owned by `owner`: balance per mint. */
const tokenBalances = (
  watch: ReadonlyArray<string>,
  accounts: ReadonlyArray<RawAccount | undefined>,
  owner: string,
): Map<string, bigint> => {
  const balances = new Map<string, bigint>();
  for (const [index, account] of accounts.entries()) {
    if (
      watch[index] === undefined ||
      account === undefined ||
      (account.owner !== PROGRAM_IDS.token && account.owner !== PROGRAM_IDS.token2022) ||
      account.data.length < TOKEN_ACCOUNT_MIN_BYTES ||
      addressDecoder.decode(
        account.data.slice(TOKEN_ACCOUNT_OWNER_OFFSET, TOKEN_ACCOUNT_OWNER_OFFSET + ADDRESS_BYTES),
      ) !== owner
    ) {
      continue;
    }
    const mint = addressDecoder.decode(account.data.slice(0, ADDRESS_BYTES));
    balances.set(
      mint,
      (balances.get(mint) ?? 0n) + readU64(account.data, TOKEN_ACCOUNT_AMOUNT_OFFSET),
    );
  }
  return balances;
};

/** The memo instruction: no accounts, the UTF-8 memo as data; the memo rules throw invalid-request. */
const memoInstruction = (memo: string): Instruction => ({
  programAddress: address(PROGRAM_IDS.memo2),
  accounts: [],
  data: sendMemoBytes(memo),
});

/** Solana Pay references join the transfer as read-only non-signer accounts. */
const withReferences = (
  transfer: Instruction,
  references: ReadonlyArray<string> | undefined,
): Instruction => {
  if (references === undefined || references.length === 0) {
    return transfer;
  }
  return {
    ...transfer,
    accounts: [
      ...(transfer.accounts ?? []),
      ...references.map((ref) => ({ address: address(ref), role: AccountRole.READONLY })),
    ],
  };
};

const CU_SIMULATE_LIMIT = 1_400_000;
/** The Stake program's account size — `StakeStateV2` is a fixed 200 bytes. */
export const STAKE_ACCOUNT_BYTES = 200;

export type SolanaIntent =
  | {
      readonly kind: "sol";
      readonly to: string;
      readonly lamports: bigint;
      /** Solana Pay memo — an SPL Memo v2 instruction immediately before the transfer. */
      readonly memo?: string;
      /** Solana Pay references — read-only non-signer accounts appended to the transfer. */
      readonly references?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "spl";
      readonly mint: string;
      readonly to: string;
      readonly amount: bigint;
      readonly decimals: number;
      /** Token-2022 mints carry the TokenzQd owner — defaults to the classic SPL program. */
      readonly tokenProgram?: string;
      readonly memo?: string;
      readonly references?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "stake-delegate";
      readonly seed: string;
      readonly stakeAccount: string;
      /** Delegated lamports; the create instruction funds this plus `rent`. */
      readonly lamports: bigint;
      /** Rent-exempt reserve the create instruction funds on top of `lamports`. */
      readonly rent: bigint;
      readonly vote: string;
    }
  | { readonly kind: "stake-deactivate"; readonly stakeAccount: string }
  | { readonly kind: "stake-withdraw"; readonly stakeAccount: string; readonly lamports: bigint }
  | {
      readonly kind: "instructions";
      readonly instructions: ReadonlyArray<Instruction>;
    }
  | {
      readonly kind: "swap";
      readonly instructions: ReadonlyArray<Instruction>;
      readonly lookupTables: ReadonlyArray<{
        readonly address: string;
        readonly addresses: ReadonlyArray<string>;
      }>;
    };

export type SolanaFeeTier = "slow" | "normal" | "fast";

export type SolanaFeeQuote = {
  readonly tier: SolanaFeeTier;
  /** Micro-lamports per compute unit. */
  readonly microLamportsPerCu: bigint;
};

export type SolanaUnsignedTransaction = {
  readonly family: "solana";
  readonly network: string;
  readonly from: string;
  readonly instructions: ReadonlyArray<Instruction>;
  readonly writable: ReadonlyArray<string>;
  readonly unitsConsumed: number;
  readonly blockhash: string;
  readonly lastValidBlockHeight: bigint;
  /** Present even on table-free swaps: only swaps require a successful CU probe. */
  readonly swapTables?: Extract<SolanaIntent, { kind: "swap" }>["lookupTables"];
};

export const computeUnitLimit = (tx: SolanaUnsignedTransaction): number =>
  tx.swapTables === undefined
    ? Math.ceil((tx.unitsConsumed === 0 ? CU_SIMULATE_LIMIT : tx.unitsConsumed) * 1.1)
    : Math.min(CU_SIMULATE_LIMIT, Math.ceil((tx.unitsConsumed * 11) / 10));

const budgeted = (
  instructions: ReadonlyArray<Instruction>,
  units: number,
  microLamports: bigint,
) => [
  getSetComputeUnitLimitInstruction({ units }),
  getSetComputeUnitPriceInstruction({ microLamports }),
  ...instructions,
];

const b64 = (bytes: Uint8Array): string => base64.encode(bytes);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const obj = (v: unknown): Record<string, unknown> | undefined => (isObject(v) ? v : undefined);

const arr = (v: unknown): unknown[] | undefined => (Array.isArray(v) ? v : undefined);

/**
 * A field the RPC spec guarantees — a non-negative integer read as a JSON number. Missing or
 * malformed throws instead of reading as 0: a 0 `lastValidBlockHeight` would prove a live
 * transaction dropped (a resent one pays twice), and a 0 balance or rent builds on wrong
 * economics.
 */
const rpcInt = (method: string, field: string, v: unknown): bigint => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
    return BigInt(v);
  }
  if (typeof v === "bigint" && v >= 0n) {
    return v;
  }
  throw new TypeError(`${method}: malformed ${field}`);
};

export class SolanaChainAdapter {
  private async rpc(rpc: SolanaRpc, method: string, params: unknown[]): Promise<unknown> {
    return rpc.call(method, params);
  }

  private async instructions(
    from: string,
    intent: SolanaIntent,
  ): Promise<ReadonlyArray<Instruction>> {
    if (intent.kind === "instructions" || intent.kind === "swap") {
      return intent.instructions;
    }
    if (intent.kind === "sol") {
      const transfer = withReferences(
        getTransferSolInstruction({
          source: createNoopSigner(address(from)),
          destination: address(intent.to),
          amount: intent.lamports,
        }),
        intent.references,
      );
      return intent.memo === undefined ? [transfer] : [memoInstruction(intent.memo), transfer];
    }
    if (intent.kind === "stake-delegate") {
      const stake = address(intent.stakeAccount);
      const authority = createNoopSigner(address(from));
      return [
        getCreateAccountWithSeedInstruction({
          payer: authority,
          newAccount: stake,
          base: address(from),
          seed: intent.seed,
          amount: intent.lamports + intent.rent,
          space: BigInt(STAKE_ACCOUNT_BYTES),
          programAddress: address(PROGRAM_IDS.stake),
        }),
        getInitializeInstruction({
          stake,
          arg0: { staker: address(from), withdrawer: address(from) },
          arg1: { unixTimestamp: 0n, epoch: 0n, custodian: address(from) },
        }),
        getDelegateStakeInstruction({
          stake,
          vote: address(intent.vote),
          stakeAuthority: authority,
        }),
      ];
    }
    if (intent.kind === "stake-deactivate") {
      return [
        getDeactivateInstruction({
          stake: address(intent.stakeAccount),
          stakeAuthority: createNoopSigner(address(from)),
        }),
      ];
    }
    if (intent.kind === "stake-withdraw") {
      return [
        getWithdrawInstruction({
          stake: address(intent.stakeAccount),
          recipient: address(from),
          withdrawAuthority: createNoopSigner(address(from)),
          args: intent.lamports,
        }),
      ];
    }
    const tokenProgram =
      intent.tokenProgram === undefined ? TOKEN_PROGRAM_ADDRESS : address(intent.tokenProgram);
    const [sourceAta] = await findAssociatedTokenPda({
      mint: address(intent.mint),
      owner: address(from),
      tokenProgram,
    });
    const [destAta] = await findAssociatedTokenPda({
      mint: address(intent.mint),
      owner: address(intent.to),
      tokenProgram,
    });
    /* The idempotent create is always part of the message, existing account or not: it is the
       in-message proof that the destination is the recipient's associated token account, which
       lets the kernel prompt name the recipient instead of a token account. It costs no rent
       when the account exists. */
    const ixs: Instruction[] = [
      getCreateAssociatedTokenIdempotentInstruction({
        ata: destAta,
        mint: address(intent.mint),
        owner: address(intent.to),
        payer: createNoopSigner(address(from)),
        tokenProgram,
      }),
      withReferences(
        getTransferCheckedInstruction(
          {
            source: sourceAta,
            mint: address(intent.mint),
            destination: destAta,
            authority: address(from),
            amount: intent.amount,
            decimals: intent.decimals,
          },
          { programAddress: tokenProgram },
        ),
        intent.references,
      ),
    ];
    if (intent.memo !== undefined) {
      // Per the Solana Pay spec the memo sits immediately before the transfer — which stays last.
      ixs.splice(-1, 0, memoInstruction(intent.memo));
    }
    return ixs;
  }

  /** Instruction set, simulated compute units, and a fresh blockhash — fee fields come later. */
  async build(
    rpc: SolanaRpc,
    network: string,
    from: string,
    intent: SolanaIntent,
  ): Promise<SolanaUnsignedTransaction> {
    const instructions = await this.instructions(from, intent);
    const hashResult = obj(
      await this.rpc(rpc, "getLatestBlockhash", [{ commitment: "confirmed" }]),
    );
    const value = obj(hashResult?.["value"]);
    const rawBlockhash = value?.["blockhash"];
    const swapTables = intent.kind === "swap" ? intent.lookupTables : undefined;
    let lastValidBlockHeight;
    let messageBytes;
    try {
      if (typeof rawBlockhash !== "string" || rawBlockhash === "") {
        throw new TypeError("getLatestBlockhash: malformed blockhash");
      }
      lastValidBlockHeight = rpcInt(
        "getLatestBlockhash",
        "lastValidBlockHeight",
        value?.["lastValidBlockHeight"],
      );
      messageBytes = this.compile(
        from,
        swapTables === undefined ? instructions : budgeted(instructions, CU_SIMULATE_LIMIT, 0n),
        rawBlockhash,
        lastValidBlockHeight,
        swapTables,
      );
    } catch (error) {
      if (swapTables === undefined || error instanceof ChainError) {
        throw error;
      }
      throw new ChainError(
        "invalid-request",
        "invalid swap blockhash, instructions or transaction size",
      );
    }
    const units = await this.simulateUnits(
      rpc,
      messageBytes,
      swapTables === undefined ? undefined : CU_SIMULATE_LIMIT,
    );
    return {
      family: "solana",
      network,
      from,
      instructions,
      writable: this.writableAccounts(instructions, swapTables === undefined ? undefined : from),
      unitsConsumed: units,
      blockhash: rawBlockhash,
      lastValidBlockHeight,
      ...(swapTables === undefined ? {} : { swapTables }),
    };
  }

  private writableAccounts(
    instructions: ReadonlyArray<Instruction>,
    swapPayer: string | undefined,
  ): ReadonlyArray<string> {
    const out = new Set<string>(swapPayer === undefined ? [] : [swapPayer]);
    for (const ix of instructions) {
      for (const meta of ix.accounts ?? []) {
        // Preserve the signer-based sampling of other sends. Swaps also lock non-signer accounts.
        if (swapPayer === undefined ? isSignerRole(meta.role) : isWritableRole(meta.role)) {
          out.add(meta.address);
        }
      }
    }
    return [...out];
  }

  /** The unsigned wire: the message behind zeroed signature slots — what a scan may disclose. */
  wireBytes(messageBytes: Uint8Array): Uint8Array {
    return unsignedSolanaWire(messageBytes);
  }

  async simulateUnits(
    rpc: SolanaRpc,
    messageBytes: Uint8Array,
    swapLimit: number | undefined,
  ): Promise<number> {
    const wire = this.wireBytes(messageBytes);
    if (swapLimit !== undefined && wire.length > MAX_MESSAGE_BYTES) {
      throw new ChainError("invalid-request", "the swap exceeds the transaction size limit");
    }
    let result;
    try {
      result = obj(
        await this.rpc(rpc, "simulateTransaction", [
          b64(wire),
          {
            encoding: "base64",
            sigVerify: false,
            replaceRecentBlockhash: false,
            ...(swapLimit === undefined ? {} : { commitment: "confirmed" }),
          },
        ]),
      );
    } catch (error) {
      if (swapLimit === undefined) {
        throw error;
      }
      throw new ChainError("invalid-request", "swap simulation failed");
    }
    const value = obj(result?.["value"]);
    const units = value?.["unitsConsumed"];
    if (swapLimit === undefined) {
      return typeof units === "number" && units > 0 ? units : CU_SIMULATE_LIMIT;
    }
    if (
      value?.["err"] !== null ||
      typeof units !== "number" ||
      !Number.isInteger(units) ||
      units <= 0 ||
      units > swapLimit
    ) {
      throw new ChainError(
        "invalid-request",
        "swap simulation failed or returned invalid compute units",
      );
    }
    return units;
  }

  private compileAndEncode(
    compilable: Parameters<typeof compileTransactionMessage>[0],
  ): Uint8Array {
    return new Uint8Array(
      getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(compilable)),
    );
  }

  private compile(
    from: string,
    instructions: ReadonlyArray<Instruction>,
    blockhashValue: string,
    lastValidBlockHeight: bigint,
    lookupTables?: ReadonlyArray<{ address: string; addresses: ReadonlyArray<string> }>,
  ): Uint8Array {
    const message = createTransactionMessage({ version: 0 });
    const withPayer = setTransactionMessageFeePayer(address(from), message);
    const withLifetime = setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: blockhash(blockhashValue), lastValidBlockHeight },
      withPayer,
    );
    const withIxs = appendTransactionMessageInstructions([...instructions], withLifetime);
    const compilable =
      lookupTables === undefined || lookupTables.length === 0
        ? withIxs
        : compressTransactionMessageUsingAddressLookupTables(
            withIxs,
            Object.fromEntries(
              lookupTables.map((t) => [address(t.address), t.addresses.map(address)]),
            ),
          );
    /* The signer cannot verify caller-supplied table contents, so every account the decoded
       intent names — recipients, mints, authorities — is pinned back to a static meta (same
       role); other loaded accounts keep their table indexes. */
    let messageBytes = this.compileAndEncode(compilable);
    const named =
      messageBytes.length <= MAX_MESSAGE_BYTES
        ? new Set(namedTableAccounts(parseCompiledMessage(messageBytes), lookupTables))
        : new Set<string>();
    if (named.size > 0) {
      const pinnedIxs = [];
      for (const ix of compilable.instructions) {
        const accounts = ix.accounts ?? [];
        pinnedIxs.push(
          accounts.some((meta) => "lookupTableAddress" in meta && named.has(meta.address))
            ? {
                ...ix,
                accounts: accounts.map((meta) =>
                  "lookupTableAddress" in meta && named.has(meta.address)
                    ? { address: meta.address, role: meta.role }
                    : meta,
                ),
              }
            : ix,
        );
      }
      messageBytes = this.compileAndEncode({ ...compilable, instructions: pinnedIxs });
      if (namedTableAccounts(parseCompiledMessage(messageBytes), lookupTables).length > 0) {
        throw new Error("a named account still resolves through a lookup table");
      }
    }
    if (messageBytes.length > MAX_MESSAGE_BYTES) {
      throw new Error(
        `compiled message is ${messageBytes.length} bytes (max ${MAX_MESSAGE_BYTES})`,
      );
    }
    return messageBytes;
  }

  /** Percentile-tiered prioritization fees over the writable accounts of this transaction. */
  async estimateFee(
    rpc: SolanaRpc,
    writable: ReadonlyArray<string>,
    policy: "swap" | "standard" = "standard",
  ): Promise<ReadonlyArray<SolanaFeeQuote>> {
    const result = await this.rpc(rpc, "getRecentPrioritizationFees", [[...writable]]);
    const samples = arr(result) ?? [];
    if (policy === "swap") {
      if (samples.length === 0) {
        throw new ChainError("unsupported", "the endpoint has no Solana fee samples");
      }
      // The RPC's recent-fee cache covers at most 150 blocks.
      if (samples.length > 150) {
        throw new ChainError("invalid-request", "too many Solana fee samples");
      }
    }
    const fees = samples
      .flatMap((r: unknown) => {
        const fee = obj(r)?.["prioritizationFee"];
        if (typeof fee === "number" && Number.isSafeInteger(fee) && fee >= 0) {
          return [fee];
        }
        if (policy === "swap") {
          throw new ChainError("invalid-request", "invalid Solana priority fee");
        }
        return [];
      })
      .sort((a, b) => a - b);
    const pick = (p: number): bigint =>
      BigInt(fees[Math.min(fees.length - 1, Math.floor((fees.length * p) / 100))] ?? 0);
    return [
      { tier: "slow", microLamportsPerCu: pick(50) },
      { tier: "normal", microLamportsPerCu: pick(75) },
      { tier: "fast", microLamportsPerCu: pick(90) },
    ];
  }

  /** Confirmed SOL balance of `owner` in lamports. */
  async balance(rpc: SolanaRpc, owner: string): Promise<bigint> {
    const result = await this.rpc(rpc, "getBalance", [owner, { commitment: "confirmed" }]);
    const value = obj(result)?.["value"];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("getBalance: malformed value");
    }
    return BigInt(value);
  }

  /** The associated token account's raw amount for `owner`/`mint`; a missing account reads as 0. */
  async tokenBalance(
    rpc: SolanaRpc,
    owner: string,
    mint: string,
    tokenProgram?: string,
  ): Promise<bigint> {
    const [ata] = await findAssociatedTokenPda({
      mint: address(mint),
      owner: address(owner),
      tokenProgram: address(tokenProgram ?? TOKEN_PROGRAM_ADDRESS),
    });
    const result = await this.rpc(rpc, "getAccountInfo", [
      ata,
      { encoding: "base64", commitment: "confirmed" },
    ]);
    const value = obj(obj(result)?.["value"]);
    if (value === undefined) {
      return 0n;
    }
    const raw = arr(value["data"])?.[0];
    if (typeof raw !== "string") {
      throw new TypeError("getAccountInfo: token account data is not decodable");
    }
    const bytes = base64.decode(raw);
    if (bytes.length < 72) {
      throw new TypeError("getAccountInfo: token account data is truncated");
    }
    return new DataView(bytes.buffer, bytes.byteOffset + 64, 8).getBigUint64(0, true);
  }

  /** Whether `owner` holds any token account on either SPL token program. */
  async ownsTokenAccount(rpc: SolanaRpc, owner: string): Promise<boolean> {
    const answers = await Promise.all(
      [TOKEN_PROGRAM_ADDRESS, PROGRAM_IDS.token2022].map(async (programId) =>
        this.rpc(rpc, "getTokenAccountsByOwner", [
          owner,
          { programId },
          { encoding: "base64", commitment: "confirmed" },
        ]),
      ),
    );
    return answers.some((result) => {
      const value = obj(result)?.["value"];
      if (!Array.isArray(value)) {
        throw new TypeError("getTokenAccountsByOwner: malformed value");
      }
      return value.length > 0;
    });
  }

  /** Rent-exempt minimum balance for an account of `space` data bytes. */
  async rentExemptMinimum(rpc: SolanaRpc, space = 0): Promise<bigint> {
    const result = await this.rpc(rpc, "getMinimumBalanceForRentExemption", [space]);
    if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
      throw new TypeError("getMinimumBalanceForRentExemption: malformed value");
    }
    return BigInt(result);
  }

  /**
   * The accounts `message` creates with the signer's lamports — ATA creates the signer pays and
   * System CreateAccounts from it — with each rent-exempt minimum, for display at prepare. Static
   * accounts only: an instruction whose evidence resolves into a lookup table is skipped (this is
   * display data, never a reason to resolve tables here), and a creation whose account already
   * exists on chain is dropped — no rent is paid for it.
   */
  async accountCreations(
    rpc: SolanaRpc,
    network: string,
    signer: string,
    message: Uint8Array,
  ): Promise<ReadonlyArray<SolanaAccountCreation>> {
    const parsed = parseCompiledMessage(message);
    const staticAt = (index: number | undefined): string | undefined =>
      index === undefined ? undefined : parsed.staticAccounts[index];
    type Candidate = {
      readonly account: string;
      readonly owner: string;
      readonly program: string;
      readonly mint?: string;
      readonly space?: number;
    };
    const candidates: Candidate[] = [];
    for (const ix of parsed.instructions) {
      const program = staticAt(ix.programAddressIndex);
      if (program === PROGRAM_IDS.associatedToken) {
        const { data } = ix;
        if (
          !(data.length === 0 || (data.length === 1 && (data[0] === 0 || data[0] === 1))) ||
          ix.accountIndices.length < 6
        ) {
          continue;
        }
        const [payer, ata, wallet, mint, , tokenProgram] = [0, 1, 2, 3, 4, 5].map((i) =>
          staticAt(ix.accountIndices[i]),
        );
        if (
          payer !== signer ||
          ata === undefined ||
          wallet === undefined ||
          mint === undefined ||
          (tokenProgram !== PROGRAM_IDS.token && tokenProgram !== PROGRAM_IDS.token2022)
        ) {
          continue;
        }
        candidates.push({ account: ata, owner: wallet, mint, program: tokenProgram });
      } else if (program === PROGRAM_IDS.system) {
        const { data } = ix;
        if (data.length !== 52 || readU32(data, 0) !== 0 || ix.accountIndices.length !== 2) {
          continue;
        }
        const [from, created] = [staticAt(ix.accountIndices[0]), staticAt(ix.accountIndices[1])];
        if (from !== signer || created === undefined) {
          continue;
        }
        const owner = addressDecoder.decode(data.slice(20, 52));
        candidates.push({
          account: created,
          owner,
          program: owner,
          space: Number(readU64(data, 12)),
        });
      }
    }
    const seen = new Set<string>();
    const deduped = candidates.filter((candidate) => {
      if (seen.has(candidate.account)) {
        return false;
      }
      seen.add(candidate.account);
      return true;
    });
    if (deduped.length === 0) {
      return [];
    }
    const t22mints = [
      ...new Set(
        deduped
          .filter((c) => c.program === PROGRAM_IDS.token2022)
          .map((c) => c.mint)
          .filter((mint): mint is string => mint !== undefined),
      ),
    ];
    const keys = [...deduped.map((c) => c.account), ...t22mints];
    const result = obj(
      await this.rpc(rpc, "getMultipleAccounts", [
        keys,
        { encoding: "base64", commitment: "confirmed" },
      ]),
    );
    const accounts = accountList(result?.["value"], "getMultipleAccounts");
    const mintAccount = new Map(
      t22mints.map((mint, i) => [mint, accounts[deduped.length + i]] as const),
    );
    const spaced: Array<Candidate & { readonly space: number }> = [];
    for (const [index, candidate] of deduped.entries()) {
      if (accounts[index] !== undefined) {
        continue;
      }
      if (candidate.space !== undefined) {
        spaced.push({ ...candidate, space: candidate.space });
      } else if (candidate.program === PROGRAM_IDS.token) {
        spaced.push({ ...candidate, space: 165 });
      } else {
        const mint = candidate.mint === undefined ? undefined : mintAccount.get(candidate.mint);
        if (mint === undefined || mint.owner !== PROGRAM_IDS.token2022) {
          continue;
        }
        const space = token2022AtaSpace(mint.data);
        if (space === undefined) {
          continue;
        }
        spaced.push({ ...candidate, space });
      }
    }
    const spaces = [...new Set(spaced.map((c) => c.space))];
    const rents = new Map(
      await Promise.all(
        spaces.map(async (space) => [space, await this.rentExemptMinimum(rpc, space)] as const),
      ),
    );
    const symbol = networkMeta(network)?.symbol;
    const creations: SolanaAccountCreation[] = [];
    for (const candidate of spaced) {
      creations.push({
        account: candidate.account,
        owner: candidate.owner,
        ...(candidate.mint === undefined ? {} : { mint: candidate.mint }),
        program: candidate.program,
        rent: {
          asset: SOLANA_NATIVE_ASSET,
          amount: (rents.get(candidate.space) ?? 0n).toString(10),
          decimals: 9,
          ...(symbol === undefined ? {} : { symbol }),
        },
      });
    }
    return creations;
  }

  /** Whether `account` exists on chain at confirmed. */
  async accountExists(rpc: SolanaRpc, account: string): Promise<boolean> {
    const result = await this.rpc(rpc, "getAccountInfo", [
      account,
      { encoding: "base64", commitment: "confirmed" },
    ]);
    return obj(obj(result)?.["value"]) !== undefined;
  }

  /**
   * The same unsigned transaction with the System-transfer lamports rewritten. Compute units do not
   * depend on the amount, so the probe's simulation and blockhash carry over unchanged.
   */
  withSolLamports(tx: SolanaUnsignedTransaction, lamports: bigint): SolanaUnsignedTransaction {
    const data = new Uint8Array(12);
    new DataView(data.buffer).setUint32(0, 2, true);
    new DataView(data.buffer).setBigUint64(4, lamports, true);
    let replaced = false;
    const instructions = tx.instructions.map((ix) => {
      const ixData = obj(ix)?.["data"];
      if (
        obj(ix)?.["programAddress"] === SYSTEM_PROGRAM_ADDRESS &&
        ixData instanceof Uint8Array &&
        ixData.length === 12 &&
        ixData[0] === 2 &&
        ixData[1] === 0 &&
        ixData[2] === 0 &&
        ixData[3] === 0 &&
        !replaced
      ) {
        replaced = true;
        return { ...ix, data };
      }
      return ix;
    });
    if (!replaced) {
      throw new Error("no system transfer instruction to reprice");
    }
    return { ...tx, instructions };
  }

  /** Prepend CU-limit + CU-price budget instructions; returns message bytes for the sign request. */
  applyFee(tx: SolanaUnsignedTransaction, fee: SolanaFeeQuote): Uint8Array {
    return this.compile(
      tx.from,
      budgeted(tx.instructions, computeUnitLimit(tx), fee.microLamportsPerCu),
      tx.blockhash,
      tx.lastValidBlockHeight,
      tx.swapTables,
    );
  }

  /**
   * Simulates `message` for `owner`: lamports and Token/Token-2022 balance changes of the owner's
   * accounts from account state read before and returned after `simulateTransaction`. The two reads
   * are not atomic. A node error or the 10 s timeout is `unavailable`.
   */
  async simulate(
    rpc: SolanaRpc,
    network: string,
    owner: string,
    message: Uint8Array,
    setTimer: (ms: number, fn: () => unknown) => () => void,
  ): Promise<SimulationOutcome> {
    return boundedSimulation(
      async () => this.simulateAccounts(rpc, network, owner, message),
      setTimer,
    );
  }

  private async lookupWritable(
    rpc: SolanaRpc,
    lookups: ReturnType<typeof parseCompiledMessage>["lookups"],
  ): Promise<string[]> {
    if (lookups.length === 0) {
      return [];
    }
    const result = obj(
      await this.rpc(rpc, "getMultipleAccounts", [
        lookups.map((lookup) => lookup.address),
        { encoding: "base64", commitment: "confirmed" },
      ]),
    );
    const tables = accountList(result?.["value"], "getMultipleAccounts");
    const writable: string[] = [];
    for (const [index, lookup] of lookups.entries()) {
      const data = tables[index]?.data;
      if (data === undefined) {
        throw new Error(`lookup table ${lookup.address} not found`);
      }
      let entries: ReadonlyArray<string>;
      try {
        entries = getAddressLookupTableDecoder().decode(data).addresses;
      } catch {
        throw new Error(`lookup table ${lookup.address} failed to decode`);
      }
      for (const entry of lookup.writableIndexes) {
        const resolved = entries[entry];
        if (resolved === undefined) {
          throw new Error("lookup table index out of range");
        }
        writable.push(resolved);
      }
    }
    return writable;
  }

  private async simulateAccounts(
    rpc: SolanaRpc,
    network: string,
    owner: string,
    message: Uint8Array,
  ): Promise<SimulationOutcome> {
    const parsed = parseCompiledMessage(message);
    const watch = [
      ...new Set([...parsed.staticAccounts, ...(await this.lookupWritable(rpc, parsed.lookups))]),
    ];
    const before = obj(
      await this.rpc(rpc, "getMultipleAccounts", [
        watch,
        { encoding: "base64", commitment: "confirmed" },
      ]),
    );
    const result = obj(
      await this.rpc(rpc, "simulateTransaction", [
        b64(this.wireBytes(message)),
        {
          encoding: "base64",
          sigVerify: false,
          replaceRecentBlockhash: true,
          commitment: "confirmed",
          accounts: { addresses: watch, encoding: "base64" },
        },
      ]),
    );
    const value = obj(result?.["value"]);
    if (value?.["err"] !== null && value?.["err"] !== undefined) {
      const logs = Array.isArray(value["logs"]) ? (value["logs"] as unknown[]) : [];
      const last = logs.at(-1);
      return {
        status: "reverted",
        error: `${JSON.stringify(value["err"])}${typeof last === "string" ? ` (${last})` : ""}`,
      };
    }
    const pre = accountList(before?.["value"], "getMultipleAccounts");
    const post = accountList(value?.["accounts"], "simulateTransaction");
    const changes: AssetChange[] = [];
    const ownerIndex = watch.indexOf(owner);
    if (ownerIndex !== -1) {
      const delta = (post[ownerIndex]?.lamports ?? 0n) - (pre[ownerIndex]?.lamports ?? 0n);
      if (delta !== 0n) {
        changes.push({ asset: SOLANA_NATIVE_ASSET, amount: delta.toString(10), verified: true });
      }
    }
    const readMintDecimals = mintDecimalsAt(watch, post, pre);
    const was = tokenBalances(watch, pre, owner);
    const now = tokenBalances(watch, post, owner);
    for (const mint of new Set([...was.keys(), ...now.keys()])) {
      const delta = (now.get(mint) ?? 0n) - (was.get(mint) ?? 0n);
      if (delta === 0n) {
        continue;
      }
      const known = solanaTokenTable[network]?.[mint];
      const mintDecimals = known === undefined ? readMintDecimals.get(mint) : undefined;
      changes.push({
        asset: mint,
        amount: delta.toString(10),
        ...(known === undefined
          ? { ...(mintDecimals === undefined ? {} : { decimals: mintDecimals }), verified: false }
          : { decimals: known.decimals, symbol: known.symbol, verified: true }),
      });
    }
    return { status: "success", changes };
  }

  /** Wire transaction bytes, laid out for the message version by the shared encoder. */
  finalize(messageBytes: Uint8Array, signatures: ReadonlyArray<Uint8Array>): Uint8Array {
    return finalizeSolanaWire(messageBytes, signatures);
  }

  async broadcast(rpc: SolanaRpc, wireBytes: Uint8Array): Promise<string> {
    const result = await this.rpc(rpc, "sendTransaction", [
      b64(wireBytes),
      { encoding: "base64", skipPreflight: false, maxRetries: 0, preflightCommitment: "confirmed" },
    ]);
    if (typeof result !== "string") {
      throw new TypeError("sendTransaction returned a malformed signature");
    }
    return result;
  }

  /**
   * `getSignatureStatuses` → the entry (its slot — a malformed one throws — its commitment with a
   * missing/null `confirmationStatus` reading as `processed`, and whether `err` says the tx failed
   * on-chain) or `undefined` when the cluster has no entry, plus the slot of the bank the status
   * was read on. A processed-only entry can still land; only confirmed+ is a block fact.
   */
  async signatureStatus(
    rpc: SolanaRpc,
    signature: string,
  ): Promise<{
    entry:
      | {
          readonly slot: number;
          readonly commitment: "processed" | "confirmed" | "finalized";
          readonly failed: boolean;
        }
      | undefined;
    slot: bigint | undefined;
  }> {
    const result = obj(
      await this.rpc(rpc, "getSignatureStatuses", [
        [signature],
        { searchTransactionHistory: true },
      ]),
    );
    const context = obj(result?.["context"]);
    const slot = context?.["slot"];
    const raw = Array.isArray(result?.["value"]) ? obj(result["value"][0]) : undefined;
    const entry =
      raw === undefined
        ? undefined
        : {
            slot: (() => {
              const s = raw["slot"];
              if (typeof s !== "number" || !Number.isSafeInteger(s) || s < 0) {
                throw new TypeError("getSignatureStatuses returned a malformed entry slot");
              }
              return s;
            })(),
            commitment: ((): "processed" | "confirmed" | "finalized" => {
              const c = raw["confirmationStatus"];
              return c === "confirmed" || c === "finalized" ? c : "processed";
            })(),
            failed: raw["err"] !== null && raw["err"] !== undefined,
          };
    return {
      entry,
      slot: typeof slot === "number" || typeof slot === "bigint" ? BigInt(slot) : undefined,
    };
  }

  /** `getEpochInfo` at confirmed → the cluster's absolute slot and block height, read together. */
  async tip(rpc: SolanaRpc): Promise<{ slot: bigint; height: bigint }> {
    const result = obj(await this.rpc(rpc, "getEpochInfo", [{ commitment: "confirmed" }]));
    return {
      slot: rpcInt("getEpochInfo", "absoluteSlot", result?.["absoluteSlot"]),
      height: rpcInt("getEpochInfo", "blockHeight", result?.["blockHeight"]),
    };
  }

  /** `getGenesisHash` → the cluster's chain identity; a malformed answer throws. */
  async genesisHash(rpc: SolanaRpc): Promise<string> {
    const result = await this.rpc(rpc, "getGenesisHash", []);
    if (typeof result !== "string" || result === "") {
      throw new TypeError("getGenesisHash returned a malformed answer");
    }
    return result;
  }

  /** `getBlockHeight` at `commitment`; a malformed answer throws rather than reading as 0. */
  async blockHeight(rpc: SolanaRpc, commitment: "processed" | "confirmed"): Promise<bigint> {
    const result = await this.rpc(rpc, "getBlockHeight", [{ commitment }]);
    if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
      throw new TypeError("getBlockHeight returned a malformed height");
    }
    return BigInt(result);
  }

  /**
   * `getAccountInfo` at finalized → the nonce account's current value — the blockhash it stores
   * when Initialized — plus the slot of the bank the answer came from. An absent or Uninitialized
   * account means the nonce can never be used again (`value` undefined). An account not owned by
   * the System program or with undecodable data throws: a malformed answer is unknown, never a
   * drop.
   */
  async nonceValue(
    rpc: SolanaRpc,
    account: string,
  ): Promise<{ readonly value: string | undefined; readonly slot: bigint | undefined }> {
    const result = obj(
      await this.rpc(rpc, "getAccountInfo", [
        account,
        { encoding: "base64", commitment: "finalized" },
      ]),
    );
    const context = obj(result?.["context"])?.["slot"];
    const slot =
      typeof context === "number" || typeof context === "bigint" ? BigInt(context) : undefined;
    const info = result?.["value"];
    if (info === null) {
      return { value: undefined, slot };
    }
    const value = obj(info);
    if (value?.["owner"] !== SYSTEM_PROGRAM_ADDRESS) {
      throw new TypeError("nonce account is not owned by the System program");
    }
    const data = arr(value["data"])?.[0];
    if (typeof data !== "string") {
      throw new TypeError("nonce account data is not decodable");
    }
    let nonce;
    try {
      nonce = getNonceDecoder().decode(base64.decode(data));
    } catch {
      throw new TypeError("nonce account data is not decodable");
    }
    return {
      value: nonce.state === NonceState.Initialized ? nonce.blockhash : undefined,
      slot,
    };
  }

  /**
   * `isBlockhashValid` at processed → whether the endpoint still accepts the blockhash, plus the
   * slot of the bank the answer came from. A malformed answer throws — unknown, never a drop.
   */
  async blockhashValid(
    rpc: SolanaRpc,
    hash: string,
  ): Promise<{ readonly valid: boolean; readonly slot: bigint | undefined }> {
    const result = obj(
      await this.rpc(rpc, "isBlockhashValid", [hash, { commitment: "processed" }]),
    );
    if (typeof result?.["value"] !== "boolean") {
      throw new TypeError("isBlockhashValid returned a malformed answer");
    }
    const context = obj(result?.["context"])?.["slot"];
    return {
      valid: result["value"],
      slot:
        typeof context === "number" || typeof context === "bigint" ? BigInt(context) : undefined,
    };
  }

  /**
   * `getFirstAvailableBlock` then `getBlockTime` → the unix seconds of the oldest block the node
   * still serves — how far back `getSignatureStatuses(searchTransactionHistory)` and
   * `getSignaturesForAddress` can reach (Agave rpc/src/rpc.rs: the status read searches the
   * blockstore then BigTable, and getFirstAvailableBlock is the lower of the two; minimumLedgerSlot
   * covers the blockstore only, so it cannot express BigTable depth). A malformed first block or a
   * null/malformed block time is `undefined` — coverage unknown.
   */
  async historyStart(rpc: SolanaRpc): Promise<number | undefined> {
    const first = await this.rpc(rpc, "getFirstAvailableBlock", []);
    if (typeof first !== "number" || !Number.isSafeInteger(first) || first < 0) {
      return undefined;
    }
    const time = await this.rpc(rpc, "getBlockTime", [first]);
    return typeof time === "number" && Number.isSafeInteger(time) ? time : undefined;
  }

  /**
   * `getSignaturesForAddress` → the account's signatures newest-first, each with its slot, `err`,
   * `confirmationStatus` and `blockTime` (undefined when the entry carries none). A malformed entry
   * throws rather than narrowing what history proves.
   */
  async signaturesForAddress(
    rpc: SolanaRpc,
    account: string,
  ): Promise<
    ReadonlyArray<{
      readonly signature: string;
      readonly slot: number;
      readonly err: unknown;
      readonly confirmationStatus: "processed" | "confirmed" | "finalized";
      readonly blockTime: number | undefined;
    }>
  > {
    const result = await this.rpc(rpc, "getSignaturesForAddress", [account, { limit: 1000 }]);
    const list = Array.isArray(result) ? result : undefined;
    if (list === undefined) {
      throw new TypeError("getSignaturesForAddress returned a malformed answer");
    }
    return list.map((raw) => {
      const entry = obj(raw);
      const slot = entry?.["slot"];
      const blockTime = entry?.["blockTime"];
      const status = entry?.["confirmationStatus"];
      if (
        typeof entry?.["signature"] !== "string" ||
        typeof slot !== "number" ||
        !Number.isSafeInteger(slot) ||
        slot < 0 ||
        (blockTime !== null && (typeof blockTime !== "number" || !Number.isSafeInteger(blockTime)))
      ) {
        throw new TypeError("getSignaturesForAddress returned a malformed entry");
      }
      return {
        signature: entry["signature"],
        slot,
        err: entry["err"],
        confirmationStatus: status === "confirmed" || status === "finalized" ? status : "processed",
        blockTime: blockTime ?? undefined,
      };
    });
  }
}

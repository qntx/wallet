import { base58, base64 } from "@scure/base";
import {
  getAdvanceNonceAccountDiscriminatorBytes,
  SYSTEM_PROGRAM_ADDRESS,
} from "@solana-program/system";
import {
  address,
  createAddressWithSeed,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
} from "@solana/kit";

import type { StakeAction } from "@qntx/wallet-chains";
import { ChainError } from "@qntx/wallet-chains";
import {
  decodeSolana,
  MPL_CORE_PROGRAM,
  netAfterTransferFee,
  parseCompiledMessage,
  associatedTokenAddress,
  parseMintExtensions,
  PROGRAM_IDS,
} from "@qntx/wallet-chains/solana";
import type { MintExtensionSummary, ParsedSolanaMessage } from "@qntx/wallet-chains/solana";
/** Solana route: SOL/SPL send → sign → broadcast, plus status poll with rebroadcast/drop. */
import type { chains } from "@qntx/wallet/chains";

import {
  CORE_KEY_ASSET_V1,
  CORE_UPDATE_AUTHORITY_COLLECTION,
  METAPLEX_METADATA_PROGRAM,
  metaplexMetadataAddress,
  metaplexTokenStandard,
  parseMint,
  parseTokenAccount,
  solanaAccountBytes,
} from "../chains/nfts.ts";
import { computeUnitLimit, STAKE_ACCOUNT_BYTES, SolanaChainAdapter } from "../chains/solana.ts";
import type {
  SolanaAccountCreation,
  SolanaIntent,
  SolanaUnsignedTransaction,
} from "../chains/solana.ts";
import { PrepareRefusedError } from "../errors.ts";
import { SOLANA_MAINNET } from "../gateway/contract/quotes.ts";
import { RISK_SCAN_TRANSACTION_MAX_BYTES } from "../gateway/contract/risk-scan-limits.ts";
import type { Independent, PinnedSolanaRpc, SolanaRpc } from "../networks/controller.ts";
import type { NetworkInfo } from "../networks/registry.ts";
import {
  collectChecks,
  exceedsNetworkCap,
  feeReachesAmount,
  mergeSolanaQuote,
} from "../requests/checks.ts";
import type { RequestCheckCode } from "../requests/checks.ts";
import type { RiskScanSubject } from "../requests/risk-scan.ts";
import { mergeRisk } from "../requests/risk.ts";
import type { RiskFinding } from "../requests/risk.ts";
import { parseStakeAccount, STAKE_SEED_PREFIX, stakePositions } from "../staking/index.ts";
import type { ParsedStakeAccount } from "../staking/index.ts";
import { QUOTE_MAX_AGE_MS } from "../swaps/index.ts";
import type { JupiterSwapQuote } from "../swaps/index.ts";
import type { JupiterBuild } from "../swaps/jupiter.ts";
import {
  assertJupiterIntent,
  jupiterInstructions,
  assertJupiterSimulation,
  jupiterIx,
  readLookupTable,
} from "../swaps/jupiter.ts";
import { SolanaClusterBindingError } from "./binding.ts";
import { submitSigned } from "./broadcast.ts";
import type { BroadcastVerdict } from "./broadcast.ts";
import { corroborated } from "./drop-evidence.ts";
import type { DropEvidence } from "./drop-evidence.ts";
import type {
  AccountRef,
  ChainRequestInput,
  DisplayIntent,
  PrepareParams,
  PreparedRequest,
  RouteContext,
  SendParams,
  TrackedTransaction,
  TxPoll,
} from "./route.ts";
import {
  accountAddressOf,
  errorMessage,
  gatewayOnlyBindingMessage,
  includedPoll,
  MAX_IN_FLIGHT_MESSAGE,
  minOverEndpoints,
  newId,
  failTx,
} from "./route.ts";

/** The network's base signature fee, lamports per signature. */
const BASE_FEE_LAMPORTS = 5000n;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const obj = (v: unknown): Record<string, unknown> | undefined => (isObject(v) ? v : undefined);
const arr = (v: unknown): unknown[] | undefined => (Array.isArray(v) ? v : undefined);
const str = (v: unknown, fallback = "0"): string => {
  if (typeof v === "string") {
    return v;
  }
  return typeof v === "number" || typeof v === "bigint" ? String(v) : fallback;
};

const solana = new SolanaChainAdapter();

export { SolanaClusterBindingError } from "./binding.ts";
export type { SolanaBindingReason } from "./binding.ts";

/* The recent blockhash is the chain binding of the signed bytes: when the primary is not trusted
   configuration it has to be confirmed by a second upstream, and both endpoints' genesis must be
   the configured cluster's — a provider on another cluster would otherwise sign a valid-looking
   wire for the wrong chain. A wallet `build` read the blockhash at `confirmed`; `isBlockhashValid`
   is asked at `processed`, the freshest bank, so a host a few slots behind still knows it. On a
   host-only list (`not-needed`) the primary already is trusted configuration and nothing more is
   needed. */
const bindBlockhashToCluster = async (
  info: NetworkInfo,
  rpc: SolanaRpc,
  independent: Independent<SolanaRpc>,
  blockhash: string,
): Promise<void> => {
  if (independent.kind === "unavailable") {
    if (info.testnet) {
      throw new SolanaClusterBindingError(
        "testnet-gateway-only",
        gatewayOnlyBindingMessage(info, "recent blockhash"),
      );
    }
    if ((await solana.genesisHash(rpc)) !== info.genesisHash) {
      throw new SolanaClusterBindingError(
        "genesis-mismatch",
        `the endpoint serves another chain than ${info.id}`,
      );
    }
  }
  if (independent.kind === "available") {
    if ((await solana.genesisHash(rpc)) !== info.genesisHash) {
      throw new SolanaClusterBindingError(
        "genesis-mismatch",
        `the endpoint serves another chain than ${info.id}`,
      );
    }
    let hostGenesis: string | undefined;
    let hostValid: { readonly valid: boolean; readonly slot: bigint | undefined } | undefined;
    try {
      hostGenesis = await solana.genesisHash(independent.client);
      hostValid = await solana.blockhashValid(independent.client, blockhash);
    } catch {
      throw new SolanaClusterBindingError(
        "unconfirmed",
        "the host endpoint could not confirm the recent blockhash",
      );
    }
    if (hostGenesis !== info.genesisHash) {
      throw new SolanaClusterBindingError(
        "genesis-mismatch",
        `the endpoint serves another chain than ${info.id}`,
      );
    }
    if (hostValid !== undefined && !hostValid.valid) {
      throw new SolanaClusterBindingError(
        "blockhash-unknown",
        "the host endpoint does not know the recent blockhash — try again",
      );
    }
  }
};

/** Agave `TransactionError::AlreadyProcessed`: this exact transaction has already landed. */
const SOLANA_HELD = /already been processed/i;

/**
 * Agave `sendTransaction` refusals (rpc/src/rpc.rs): a failed preflight simulation, a bad signature
 * or precompile, an unsanitizable message. The node forwards none of them.
 */
const SOLANA_REFUSED =
  /^Transaction simulation failed|signature verification failure|precompile verification failure|^invalid transaction/i;

/**
 * The margin `submittedAt` gets when the nonce account's history must reach back before it:
 * device-clock skew against a block's `blockTime` — the larger the margin, the more conservative
 * the `dropped` proof.
 */
const SOLANA_HISTORY_SKEW_MS = 600_000;

/**
 * The span a `dropped` streak without a host endpoint must outlast: one processing age. A blockhash
 * is accepted for MAX_PROCESSING_AGE = MAX_RECENT_BLOCKHASHES / 2 = 150 blocks (anza-xyz/solana-sdk
 * clock/src/lib.rs `MAX_PROCESSING_AGE`; agave runtime/src/bank.rs `is_blockhash_valid` →
 * `is_hash_valid_for_age`, `get_blockhash_last_valid_block_height` = block_height +
 * max_processing_age − age), and 400 ms is the longest target slot time the cluster has run
 * (`DEFAULT_MS_PER_SLOT_400_MS`; SIMD-0525 only lowers it, `MAX_HASH_AGE_IN_SECONDS_400_MS` for the
 * 300-hash queue) — so a streak longer than one age outlasts any blockhash a lagging upstream could
 * still have called valid when the streak began.
 */
const SOLANA_DROP_SPAN_MS = 150 * 400;

/**
 * What a failed `sendTransaction` says about the bytes. A preflight "Blockhash not found" is the
 * node lagging behind the blockhash, not the transaction: it stays unknown until the blockhash
 * expiry settles it.
 */
export const solanaBroadcastVerdict = (error: unknown): BroadcastVerdict => {
  const message = errorMessage(error);
  if (SOLANA_HELD.test(message)) {
    return "held";
  }
  return SOLANA_REFUSED.test(message) && !/blockhash not found/i.test(message)
    ? "refused"
    : undefined;
};

/** Whether the cluster has seen `signature` at any commitment. */
const signatureSeen = async (rpc: SolanaRpc, signature: string): Promise<boolean> => {
  const result = obj(
    await rpc.call("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]),
  );
  return obj(arr(result?.["value"])?.[0]) !== undefined;
};

const NONCE_DISCRIMINATOR = getAdvanceNonceAccountDiscriminatorBytes();

/**
 * The durable-nonce lifetime a compiled message carries: only when instruction 0 is System
 * AdvanceNonceAccount is the transaction durable — anything else is blockhash-lifetime. The nonce
 * account is that instruction's first account — or undefined when its index resolves into a lookup
 * table, which on chain it still does — and the nonce it holds is the message's lifetime token.
 */
export const durableNonceOfMessage = (
  messageBytes: Uint8Array,
): { readonly account: string | undefined; readonly value: string } | undefined => {
  /* `parseCompiledMessage` maps every supported version onto one model — kit's own decoder
     gives a v1 message instruction headers/payloads instead of `instructions`, which would
     silently misclassify a v1 durable nonce. A message that fails to parse is not
     blockhash-lifetime: the error propagates so the poll cannot misclassify a durable
     transaction and drop it while it can still land. */
  const compiled: ParsedSolanaMessage = parseCompiledMessage(messageBytes);
  const [first] = compiled.instructions;
  const data = first?.data;
  const accountIndices = first?.accountIndices;
  if (first === undefined || data === undefined || accountIndices === undefined) {
    return undefined;
  }
  const program = compiled.staticAccounts[first.programAddressIndex];
  const [nonceIndex] = accountIndices;
  const nonceAccount = nonceIndex === undefined ? undefined : compiled.staticAccounts[nonceIndex];
  if (
    program !== SYSTEM_PROGRAM_ADDRESS ||
    data.length < NONCE_DISCRIMINATOR.length ||
    NONCE_DISCRIMINATOR.some((byte, index) => data[index] !== byte)
  ) {
    return undefined;
  }
  return {
    account: nonceAccount,
    value: compiled.lifetimeToken,
  };
};

/** The blockhash a persisted wire commits to; `undefined` when it cannot be decoded. */
const lifetimeTokenOf = (raw: string): string | undefined => {
  try {
    const wire = base64.decode(raw);
    const compiled = getCompiledTransactionMessageDecoder().decode(
      new Uint8Array(getTransactionDecoder().decode(wire).messageBytes),
    );
    return compiled.lifetimeToken;
  } catch {
    return undefined;
  }
};

/**
 * The mint's Token-2022 extensions when it carries any — non-transferable and confidential mints
 * refuse outright, here and in the NFT send path.
 */
const usableMintExtensions = async (
  rpc: SolanaRpc,
  raw: Uint8Array,
): Promise<MintExtensionSummary | undefined> => {
  if (raw.length <= 166) {
    return undefined;
  }
  const epoch = u64(obj(await rpc.call("getEpochInfo", []))?.["epoch"]);
  if (epoch === undefined) {
    throw new TypeError("getEpochInfo: malformed epoch");
  }
  const ext = parseMintExtensions(raw, epoch);
  if (ext.nonTransferable === true) {
    throw new Error("token is non-transferable");
  }
  if (ext.confidential === true) {
    throw new Error("confidential transfer extensions are not supported");
  }
  return ext;
};

export const prepareSolana = async (
  ctx: RouteContext,
  params: PrepareParams,
): Promise<PreparedRequest> => {
  const { account, network, to, amount, fee } = params;
  const rpc = ctx.options.networks.solanaRpc(network);
  const independent = ctx.options.networks.independentSolanaRpc(network);
  const apis = ctx.options.chains;
  const from = await accountAddressOf(ctx, account, "solana.bip44-change", network);
  // For an SPL transfer, resolve the mint's owner (Token vs Token-2022) and reject the
  // extension combinations the wallet cannot carry before any signing or broadcast.
  let tokenProgram: string | undefined;
  let ext: MintExtensionSummary | undefined;
  if (params.token !== undefined) {
    const mintInfo = await rpc.call("getAccountInfo", [
      params.token,
      { encoding: "base64", commitment: "confirmed" },
    ]);
    const owner = obj(mintInfo)?.["value"];
    if (obj(owner)?.["owner"] === PROGRAM_IDS.token2022) {
      tokenProgram = PROGRAM_IDS.token2022;
      const mintBytes = arr(obj(owner)?.["data"])?.[0];
      const raw = typeof mintBytes === "string" ? base64.decode(mintBytes) : undefined;
      if (raw !== undefined) {
        ext = await usableMintExtensions(rpc, raw);
      }
    }
  }
  if (amount === "max" && solanaInFlight(ctx, network, account)) {
    throw new ChainError("invalid-request", MAX_IN_FLIGHT_MESSAGE);
  }
  const maxFlags: Array<RequestCheckCode | undefined> = [];
  const flagUnverified = (): void => {
    maxFlags.push("reads-unverified");
  };
  let splMax: { readonly fullAmount: bigint } | undefined;
  let solMax:
    | {
        readonly balance: bigint;
        readonly reserve: bigint;
        readonly rentMin: bigint;
        readonly recipientExists: boolean;
        fixedFee: bigint | undefined;
        resolved: bigint | undefined;
      }
    | undefined;
  if (amount === "max") {
    if (params.token === undefined) {
      const balance = await minOverEndpoints(
        independent,
        rpc,
        async (c) => solana.balance(c, from),
        flagUnverified,
      );
      const [ownsToken, positions, rentMin, recipientExists] = await Promise.all([
        solana.ownsTokenAccount(rpc, from),
        stakePositions(rpc, from),
        solana.rentExemptMinimum(rpc),
        solana.accountExists(rpc, to),
      ]);
      solMax = {
        balance,
        reserve: ownsToken || positions.length > 0 ? rentMin + 5000n : 0n,
        rentMin,
        recipientExists,
        fixedFee: undefined,
        resolved: undefined,
      };
    } else {
      splMax = {
        fullAmount: await minOverEndpoints(
          independent,
          rpc,
          async (c) => solana.tokenBalance(c, from, params.token ?? "", tokenProgram),
          flagUnverified,
        ),
      };
      if (splMax.fullAmount === 0n) {
        throw new PrepareRefusedError(
          "insufficient-token-balance",
          "the token balance is zero — nothing to send",
        );
      }
    }
  }
  const unsigned = await solana.build(
    rpc,
    network,
    from,
    params.token === undefined
      ? {
          kind: "sol",
          to,
          lamports: amount === "max" ? 0n : amount,
          ...(params.memo === undefined ? {} : { memo: params.memo }),
          ...(params.references === undefined ? {} : { references: params.references }),
        }
      : {
          kind: "spl",
          mint: params.token,
          to,
          amount: amount === "max" ? (splMax?.fullAmount ?? 0n) : amount,
          decimals: params.decimals ?? 0,
          ...(tokenProgram === undefined ? {} : { tokenProgram }),
          ...(params.memo === undefined ? {} : { memo: params.memo }),
          ...(params.references === undefined ? {} : { references: params.references }),
        },
  );
  const resolveSolMax =
    solMax === undefined
      ? undefined
      : (maxFee: bigint): bigint => {
          const resolved = solMax.balance - maxFee - solMax.reserve;
          solMax.fixedFee = maxFee;
          solMax.resolved = resolved;
          if (resolved <= 0n) {
            throw new PrepareRefusedError(
              "insufficient-funds",
              "the balance does not cover the fee — nothing is left to send",
            );
          }
          if (!solMax.recipientExists && resolved < solMax.rentMin) {
            throw new PrepareRefusedError(
              "insufficient-funds",
              "the recipient account does not exist and the maximum amount falls below its rent-exempt minimum",
            );
          }
          return resolved;
        };
  const prepared = await finishPrepared(ctx, {
    account,
    network,
    from,
    fee,
    unsigned,
    rpc,
    independent,
    apis,
    ...(resolveSolMax === undefined ? {} : { resolveSolMax }),
    flags: maxFlags,
    extraFlags: (maxFee) =>
      params.token === undefined && amount !== "max"
        ? [feeReachesAmount(maxFee, amount) ? "fee-exceeds-amount" : undefined]
        : solMax?.resolved !== undefined && feeReachesAmount(maxFee, solMax.resolved)
          ? ["fee-exceeds-amount"]
          : [],
    intentOf: (request) => {
      const decoded = decodeSolana(request, from);
      /* The memo the host asked for must be exactly what the signer will show — a memo that
         decoded as bytes, went missing or multiplied means the wire bytes are not the request. */
      const memos = decoded.solana?.memos ?? [];
      const memosMatch =
        params.memo === undefined
          ? memos.length === 0
          : memos.length === 1 && memos[0]?.kind === "text" && memos[0].text === params.memo;
      if (!memosMatch) {
        throw new ChainError(
          "invalid-request",
          "the built transaction does not decode to the requested memo",
        );
      }
      return ext === undefined || params.token === undefined
        ? decoded
        : token2022Intent(
            decoded,
            ext,
            params.token,
            amount === "max" ? (splMax?.fullAmount ?? 0n) : amount,
          );
    },
  });
  if (amount !== "max") {
    return prepared;
  }
  /* `finishPrepared` resolves the SOL maximum through `resolveSolMax`; the SPL maximum is the
     full token balance. One of the two is always set on a `"max"` build. */
  const maxAmount = splMax?.fullAmount ?? solMax?.resolved;
  if (maxAmount === undefined) {
    throw new Error("a max build carries no resolved amount");
  }
  return {
    ...prepared,
    maxAmount,
    maxChanged: async () => {
      if (solanaInFlight(ctx, network, account)) {
        return true;
      }
      if (splMax !== undefined) {
        return (
          (await minOverEndpoints(independent, rpc, async (c) =>
            solana.tokenBalance(c, from, params.token ?? "", tokenProgram),
          )) !== splMax.fullAmount
        );
      }
      if (solMax === undefined) {
        return false;
      }
      const [balance, ownsToken, positions] = await Promise.all([
        minOverEndpoints(independent, rpc, async (c) => solana.balance(c, from)),
        solana.ownsTokenAccount(rpc, from),
        stakePositions(rpc, from),
      ]);
      const reserve = ownsToken || positions.length > 0 ? solMax.rentMin + 5000n : 0n;
      const resolved = balance - (solMax.fixedFee ?? 0n) - reserve;
      return (
        resolved !== solMax.resolved ||
        resolved <= 0n ||
        (!solMax.recipientExists && resolved < solMax.rentMin)
      );
    },
  };
};

/** An unconfirmed solana transaction from this account blocks a `"max"` send. */
const solanaInFlight = (ctx: RouteContext, network: string, account: AccountRef): boolean => {
  const label = account.kind === "hd" ? account.walletId : account.keyId;
  return Object.values(ctx.txs()).some(
    (tx) =>
      tx.family === "solana" &&
      tx.network === network &&
      tx.account === label &&
      (tx.state === "signed" || tx.state === "submitted" || tx.state === "pending"),
  );
};

export type SolanaSignRequest = {
  readonly kind: "solana.transaction";
  readonly network: string;
  readonly account: AccountRef;
  readonly message: Uint8Array;
};

type PricingInputs = {
  readonly account: AccountRef;
  readonly network: string;
  readonly from: string;
  readonly fee: PrepareParams["fee"];
  readonly unsigned: SolanaUnsignedTransaction;
  readonly rpc: SolanaRpc;
  readonly independent: Independent<SolanaRpc>;
  readonly intentOf: (request: SolanaSignRequest) => DisplayIntent;
  /** Resolves the SOL-transfer lamports from the exact final fee of a `"max"` send. */
  readonly resolveSolMax?: (maxFee: bigint) => bigint;
  readonly flags?: ReadonlyArray<RequestCheckCode | undefined>;
  readonly extraFlags?: (maxFee: bigint) => Array<RequestCheckCode | undefined>;
  readonly verify?: (maxFee: bigint) => void;
};

/** Read-only through compilation and intent binding. No request id, signing API or store. */
const priceUnsigned = async (
  ctx: { readonly options: Pick<RouteContext["options"], "networks"> },
  args: PricingInputs,
) => {
  const { account, network, fee, unsigned, rpc, independent, intentOf } = args;
  if (typeof fee === "object") {
    throw new ChainError("invalid-request", "custom fees are EVM and Bitcoin only");
  }
  const info = ctx.options.networks.info(network);
  await bindBlockhashToCluster(info, rpc, independent, unsigned.blockhash);
  const policy = unsigned.swapTables === undefined ? "standard" : "swap";
  const quotes = await solana.estimateFee(rpc, unsigned.writable, policy);
  let quote = quotes.find((q) => q.tier === fee) ?? quotes[1];
  if (quote === undefined) {
    throw new PrepareRefusedError("no-fee-quote", "no fee quote");
  }
  const flags: Array<RequestCheckCode | undefined> = [
    independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ...(args.flags ?? []),
  ];
  if (independent.kind === "available") {
    try {
      const others = await solana.estimateFee(independent.client, unsigned.writable, policy);
      const other = others.find((q) => q.tier === quote?.tier);
      if (other === undefined) {
        flags.push("reads-unverified");
      } else {
        const merged = mergeSolanaQuote(quote, other);
        ({ quote } = merged);
        flags.push(
          merged.mismatch ? "fee-mismatch" : undefined,
          exceedsNetworkCap(quote.microLamportsPerCu, other.microLamportsPerCu)
            ? "fee-above-network"
            : undefined,
        );
      }
    } catch (error) {
      if (policy === "swap") {
        throw error;
      }
      flags.push("reads-unverified");
    }
  }
  const limit = computeUnitLimit(unsigned);
  const maxFee =
    BASE_FEE_LAMPORTS + (BigInt(limit) * quote.microLamportsPerCu + 999_999n) / 1_000_000n;
  args.verify?.(maxFee);
  const priced =
    args.resolveSolMax === undefined
      ? unsigned
      : solana.withSolLamports(unsigned, args.resolveSolMax(maxFee));
  flags.push(...(args.extraFlags?.(maxFee) ?? []));
  const messageBytes = solana.applyFee(priced, quote);
  const request: SolanaSignRequest = {
    kind: "solana.transaction",
    network,
    account,
    message: messageBytes,
    ...(unsigned.swapTables === undefined ? {} : { lookupTables: unsigned.swapTables }),
  };
  return { request, intent: intentOf(request), flags, maxFee, limit };
};

export const finishPrepared = async (
  ctx: RouteContext,
  args: PricingInputs & { readonly apis: Pick<ReturnType<typeof chains>, "sign"> },
): Promise<PreparedRequest> => {
  const { account, network, from, unsigned, rpc, apis } = args;
  const { request, intent, flags } = await priceUnsigned(ctx, args);
  const messageBytes = request.message;
  const id = newId(ctx.options.random);
  const simulation = await solana.simulate(rpc, network, from, messageBytes, ctx.options.setTimer);
  const scanWire = solana.wireBytes(new Uint8Array(messageBytes));
  const scan =
    scanWire.length > RISK_SCAN_TRANSACTION_MAX_BYTES
      ? ("unsupported" as const)
      : ({
          kind: "solana" as const,
          from,
          transaction: base58.encode(scanWire),
        } satisfies RiskScanSubject);

  const submit = async (
    verify: SendParams["verify"],
    commit: () => void,
  ): Promise<TrackedTransaction> => {
    const durable = durableNonceOfMessage(new Uint8Array(messageBytes));
    let tx: TrackedTransaction = {
      id,
      family: "solana",
      network,
      account: account.kind === "hd" ? account.walletId : account.keyId,
      hash: undefined,
      state: "draft",
      intent,
      nonce: 0,
      ...(durable === undefined
        ? { lastValidBlockHeight: Number(unsigned.lastValidBlockHeight) }
        : { durableNonce: durable }),
      submittedAt: ctx.options.now(),
      error: undefined,
    };
    tx = await ctx.transition(tx, {});
    let wire: Uint8Array;
    let signature: string;
    try {
      const result = await apis.sign({ request, verify });
      tx = await ctx.transition(tx, { state: "signed" });
      if (result.kind !== "solana.transaction" || !(result.signature instanceof Uint8Array)) {
        throw new Error("unexpected solana sign result");
      }
      wire = solana.finalize(messageBytes, [result.signature]);
      signature = base58.encode(result.signature);
      commit();
    } catch (error) {
      await failTx(ctx, tx, error);
      throw error;
    }
    // The fee payer's signature is the transaction id; the blockhash expiry bounds how long an
    // unknown outcome can stay open.
    return submitSigned(ctx, tx, {
      id: signature,
      raw: base64.encode(wire),
      hold: () => undefined,
      release: () => undefined,
      send: async () => solana.broadcast(rpc, wire),
      verdict: solanaBroadcastVerdict,
      known: async () => signatureSeen(rpc, signature),
    });
  };

  const accountCreations = await solana.accountCreations(rpc, network, from, messageBytes);
  return {
    txId: id,
    account,
    network,
    intent,
    signer: from,
    checks: collectChecks(flags),
    simulation,
    scan,
    ...(accountCreations.length === 0 ? {} : { solana: { accountCreations } }),
    resimulate: async () => solana.simulate(rpc, network, from, messageBytes, ctx.options.setTimer),
    staleReason: async () =>
      (await solana.blockHeight(rpc, "confirmed")) > unsigned.lastValidBlockHeight
        ? "blockhash expired — start over"
        : undefined,
    submit,
    release: () => undefined,
  };
};

const U64_MAX = 18446744073709551615n;
const SEED_SCAN_BATCH = 10;
const SEED_SCAN_LIMIT = 100;

const u64 = (v: unknown): bigint | undefined => {
  const s = str(v, "");
  return /^[0-9]+$/.test(s) ? BigInt(s) : undefined;
};

const stakeAccountInfo = async (
  rpc: SolanaRpc,
  stakeAccount: string,
): Promise<{ readonly lamports: bigint; readonly parsed: ParsedStakeAccount }> => {
  const result = obj(
    await rpc.call("getAccountInfo", [
      stakeAccount,
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]),
  );
  const value = obj(result?.["value"]);
  if (value === undefined) {
    throw new ChainError("invalid-request", `${stakeAccount} is not a stake account`);
  }
  const parsed = parseStakeAccount(value);
  if (parsed === undefined || obj(value["data"])?.["program"] !== "stake") {
    throw new ChainError("invalid-request", `${stakeAccount} is not a stake account`);
  }
  const lamports = u64(value["lamports"]);
  if (lamports === undefined) {
    throw new TypeError("getAccountInfo: malformed lamports");
  }
  return { lamports, parsed };
};

const voteIsCurrent = async (rpc: SolanaRpc, vote: string): Promise<boolean> => {
  const result = obj(await rpc.call("getVoteAccounts", [{ commitment: "confirmed" }]));
  return (arr(result?.["current"]) ?? []).some((v) => obj(v)?.["votePubkey"] === vote);
};

/** The smallest `stake:<n>` seed whose derived account does not exist on-chain. */
const nextStakeSeed = async (
  rpc: SolanaRpc,
  from: string,
): Promise<{ readonly seed: string; readonly stakeAccount: string }> => {
  for (let start = 0; start < SEED_SCAN_LIMIT; start += SEED_SCAN_BATCH) {
    const seeds = Array.from(
      { length: SEED_SCAN_BATCH },
      (_, i) => STAKE_SEED_PREFIX + (start + i),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- each seed batch gates whether the next is fetched
    const derived = await Promise.all(
      seeds.map(async (seed) =>
        createAddressWithSeed({
          baseAddress: address(from),
          programAddress: address(PROGRAM_IDS.stake),
          seed,
        }),
      ),
    );
    const result = obj(
      // oxlint-disable-next-line eslint/no-await-in-loop -- batch reads are sequential by design
      await rpc.call("getMultipleAccounts", [
        derived.map(String),
        { encoding: "base64", commitment: "confirmed" },
      ]),
    );
    // The spec guarantees one slot per requested address; a short list is not "all seeds free".
    const list = arr(result?.["value"]);
    if (list === undefined || list.length !== derived.length) {
      throw new TypeError("getMultipleAccounts: malformed value");
    }
    for (const [i, candidate] of derived.entries()) {
      if (list[i] === null || list[i] === undefined) {
        return { seed: seeds[i] ?? "", stakeAccount: String(candidate) };
      }
    }
  }
  throw new ChainError("invalid-request", "no free stake account seed");
};

const currentEpoch = async (rpc: SolanaRpc): Promise<bigint> => {
  const epoch = u64(obj(await rpc.call("getEpochInfo", [{ commitment: "confirmed" }]))?.["epoch"]);
  if (epoch === undefined) {
    throw new TypeError("getEpochInfo: malformed epoch");
  }
  return epoch;
};

const actionsEqual = (a: ReadonlyArray<StakeAction>, b: ReadonlyArray<StakeAction>): boolean =>
  a.length === b.length && a.every((action, i) => JSON.stringify(action) === JSON.stringify(b[i]));

/**
 * An internal `solana-stake` request: builds the stake transaction through the same build → fee →
 * apply → simulate → submit path as a SOL send, after checking the delegation rules the chain
 * enforces. The built message must decode to exactly the expected stake action set.
 */
export const prepareSolanaStake = async (
  ctx: RouteContext,
  input: Extract<ChainRequestInput, { method: "solana-stake" }>,
): Promise<PreparedRequest> => {
  const { account, network, action, fee } = input;
  const rpc = ctx.options.networks.solanaRpc(network);
  const independent = ctx.options.networks.independentSolanaRpc(network);
  const apis = ctx.options.chains;
  const from = await accountAddressOf(ctx, account, "solana.bip44-change", network);
  const flags: Array<RequestCheckCode | undefined> = [];

  let intent: SolanaIntent;
  let expected: ReadonlyArray<StakeAction>;
  let verify: ((maxFee: bigint) => void) | undefined;

  if (action.kind === "delegate") {
    const min = u64(
      obj(await rpc.call("getStakeMinimumDelegation", [{ commitment: "confirmed" }]))?.["value"],
    );
    if (min === undefined || action.lamports < min) {
      throw new ChainError(
        "invalid-request",
        `a stake delegation needs at least ${min?.toString(10) ?? "?"} lamports`,
      );
    }
    const primaryVote = await voteIsCurrent(rpc, action.vote);
    if (!primaryVote) {
      throw new ChainError("invalid-request", `${action.vote} is not a current vote account`);
    }
    if (independent.kind === "available") {
      try {
        if (!(await voteIsCurrent(independent.client, action.vote))) {
          throw new ChainError(
            "invalid-request",
            `${action.vote} is not a current vote account on the independent endpoint`,
          );
        }
      } catch (error) {
        if (error instanceof ChainError) {
          throw error;
        }
        flags.push("reads-unverified");
      }
    }
    const { seed, stakeAccount } = await nextStakeSeed(rpc, from);
    /* The route reads the rent-exempt reserve once: the intent carries it to `build` so the
       create instruction and the expected/balance checks share one strictly-read value. */
    const rentResult = await rpc.call("getMinimumBalanceForRentExemption", [STAKE_ACCOUNT_BYTES]);
    const rent = u64(obj(rentResult)?.["value"] ?? rentResult);
    if (rent === undefined) {
      throw new TypeError("getMinimumBalanceForRentExemption: malformed value");
    }
    const balance = u64(
      obj(await rpc.call("getBalance", [from, { commitment: "confirmed" }]))?.["value"],
    );
    if (balance === undefined) {
      throw new TypeError("getBalance: malformed value");
    }
    intent = {
      kind: "stake-delegate",
      seed,
      stakeAccount,
      lamports: action.lamports,
      rent,
      vote: action.vote,
    };
    expected = [
      { kind: "create", account: stakeAccount, lamports: (action.lamports + rent).toString(10) },
      { kind: "delegate", account: stakeAccount, validator: action.vote },
    ];
    verify = (maxFee) => {
      if (action.lamports + rent + maxFee > balance) {
        throw new ChainError(
          "invalid-request",
          `balance ${balance.toString(10)} does not cover the delegation plus rent and fees`,
        );
      }
    };
  } else if (action.kind === "deactivate") {
    const { parsed } = await stakeAccountInfo(rpc, action.stakeAccount);
    if (parsed.type !== "delegated" || parsed.delegation === undefined) {
      throw new ChainError("invalid-request", `${action.stakeAccount} is not delegated`);
    }
    if (parsed.staker !== from) {
      throw new ChainError("invalid-request", "the staker authority is not this account");
    }
    if (parsed.delegation.deactivationEpoch !== U64_MAX) {
      throw new ChainError("invalid-request", "the stake account is already deactivating");
    }
    intent = { kind: "stake-deactivate", stakeAccount: action.stakeAccount };
    expected = [{ kind: "deactivate", account: action.stakeAccount }];
  } else {
    const { lamports: available, parsed } = await stakeAccountInfo(rpc, action.stakeAccount);
    if (parsed.withdrawer !== from) {
      throw new ChainError("invalid-request", "the withdrawer authority is not this account");
    }
    if (action.lamports > available) {
      throw new ChainError(
        "invalid-request",
        `withdrawing ${action.lamports.toString(10)} exceeds the account's ${available.toString(10)} lamports`,
      );
    }
    const epoch = await currentEpoch(rpc);
    const withdrawable =
      parsed.type === "initialized" ||
      (parsed.delegation !== undefined && parsed.delegation.deactivationEpoch < epoch);
    if (!withdrawable) {
      throw new ChainError(
        "invalid-request",
        "the stake is still delegated or cooling down — withdraw after the cooldown epoch",
      );
    }
    intent = {
      kind: "stake-withdraw",
      stakeAccount: action.stakeAccount,
      lamports: action.lamports,
    };
    expected = [
      {
        kind: "withdraw",
        account: action.stakeAccount,
        to: from,
        lamports: action.lamports.toString(10),
      },
    ];
  }

  const unsigned = await solana.build(rpc, network, from, intent);
  return finishPrepared(ctx, {
    account,
    network,
    from,
    fee,
    unsigned,
    rpc,
    independent,
    apis,
    flags,
    intentOf: (request) => {
      const intent = decodeSolana(request, from);
      if (
        intent.summary !== "stake" ||
        intent.verifiability !== "full" ||
        !actionsEqual(intent.staking ?? [], expected)
      ) {
        throw new ChainError(
          "invalid-request",
          "built transaction did not decode as the expected stake operation",
        );
      }
      return intent;
    },
    ...(verify === undefined ? {} : { verify }),
  });
};

/**
 * An account read answered identically by both endpoints — bytes and owner compared byte-for-byte;
 * a failed independent read degrades to `reads-unverified`.
 */
const nftAccount = async (
  rpc: SolanaRpc,
  independent: Independent<SolanaRpc>,
  at: string,
  what: string,
  flags: Array<RequestCheckCode | undefined>,
): Promise<{ readonly owner: string; readonly data: Uint8Array } | undefined> => {
  const primary = await solanaAccountBytes(rpc, at);
  if (independent.kind === "available") {
    try {
      const other = await solanaAccountBytes(independent.client, at);
      const same =
        (primary === undefined && other === undefined) ||
        (primary !== undefined &&
          other !== undefined &&
          primary.owner === other.owner &&
          primary.data.length === other.data.length &&
          primary.data.every((b, i) => b === (other.data[i] ?? -1)));
      if (!same) {
        throw new ChainError("invalid-request", `the endpoints disagree on the ${what}`);
      }
    } catch (error) {
      if (error instanceof ChainError) {
        throw error;
      }
      flags.push("reads-unverified");
    }
  }
  return primary;
};

export const prepareSolanaNftSend = async (
  ctx: RouteContext,
  input: Extract<ChainRequestInput, { method: "solana-nft-send" }>,
): Promise<PreparedRequest> => {
  const { account, network, asset, to, fee } = input;
  const rpc = ctx.options.networks.solanaRpc(network);
  const independent = ctx.options.networks.independentSolanaRpc(network);
  const apis = ctx.options.chains;
  const from = await accountAddressOf(ctx, account, "solana.bip44-change", network);
  const flags: Array<RequestCheckCode | undefined> = [];
  const risk: RiskFinding[] = [];
  if (to === asset) {
    risk.push({ code: "token-contract-recipient", level: "danger" });
  }
  const found = await nftAccount(rpc, independent, asset, "asset account", flags);
  if (found === undefined) {
    throw new PrepareRefusedError(
      "not-found",
      "the asset has no account — compressed NFTs keep no account and cannot be transferred here",
    );
  }
  if (found.owner !== MPL_CORE_PROGRAM) {
    const prepared = await prepareSplNft(ctx, input, from, found, rpc, independent, apis, flags);
    return { ...prepared, risk: mergeRisk(prepared.risk ?? [], risk) };
  }
  const { data } = found;
  /* AssetV1 layout: key u8 at 0, owner pubkey at 1-32, updateAuthority enum at 33. */
  if (data.length < 66 || data[0] !== CORE_KEY_ASSET_V1) {
    throw new PrepareRefusedError("not-nft", "the account is not an mpl-core asset");
  }
  if (base58.encode(data.slice(1, 33)) !== from) {
    throw new PrepareRefusedError("not-owned", "the account does not own the asset");
  }
  const collection =
    data[33] === CORE_UPDATE_AUTHORITY_COLLECTION
      ? base58.encode(data.slice(34, 66))
      : MPL_CORE_PROGRAM;
  const unsigned = await solana.build(rpc, network, from, {
    kind: "instructions",
    instructions: [
      jupiterIx({
        programId: MPL_CORE_PROGRAM,
        accounts: [
          { address: asset, signer: false, writable: true },
          { address: collection, signer: false, writable: false },
          { address: from, signer: true, writable: true },
          { address: from, signer: true, writable: false },
          { address: to, signer: false, writable: false },
          { address: MPL_CORE_PROGRAM, signer: false, writable: false },
          { address: MPL_CORE_PROGRAM, signer: false, writable: false },
        ],
        /* mpl-core IDL at c8732ac: TransferV1 disc 14, args {compressionProof: None}. */
        data: Uint8Array.from([14, 0]),
      }),
    ],
  });
  const prepared = await finishPrepared(ctx, {
    account: input.account,
    network,
    from,
    fee,
    unsigned,
    rpc,
    independent,
    apis,
    intentOf: (request) => {
      const intent = decodeSolana(request, from);
      const [outflow] = intent.outflows;
      if (
        intent.summary !== "transfer" ||
        intent.outflows.length !== 1 ||
        outflow === undefined ||
        outflow.to !== to ||
        outflow.amount.asset !== asset ||
        outflow.amount.amount !== "1"
      ) {
        throw new ChainError("invalid-request", "the built transfer does not decode to the send");
      }
      return intent;
    },
    flags,
  });
  return { ...prepared, risk: mergeRisk(prepared.risk ?? [], risk) };
};

/** The SPL/Token-2022 branch of `solana-nft-send` once the asset account is verified. */
const prepareSplNft = async (
  ctx: RouteContext,
  input: Extract<ChainRequestInput, { method: "solana-nft-send" }>,
  from: string,
  mint: { readonly owner: string; readonly data: Uint8Array },
  rpc: SolanaRpc,
  independent: Independent<SolanaRpc>,
  apis: Pick<ReturnType<typeof chains>, "sign">,
  flags: Array<RequestCheckCode | undefined>,
): Promise<PreparedRequest> => {
  const { account, network, asset, to, fee } = input;
  if (mint.owner !== PROGRAM_IDS.token && mint.owner !== PROGRAM_IDS.token2022) {
    throw new PrepareRefusedError("not-nft", "the account is not a token mint");
  }
  /* Token-2022 mints carry extensions past the shared 82-byte base layout; the Token
     program's must be exactly 82. */
  const parsed = parseMint(mint.owner === PROGRAM_IDS.token ? mint.data : mint.data.slice(0, 82));
  if (
    parsed === undefined ||
    !parsed.initialized ||
    parsed.decimals !== 0 ||
    parsed.supply !== 1n
  ) {
    throw new PrepareRefusedError(
      "not-nft",
      "the mint does not look like an NFT (decimals 0, supply 1)",
    );
  }
  const ext =
    mint.owner === PROGRAM_IDS.token2022 ? await usableMintExtensions(rpc, mint.data) : undefined;
  /* A Metaplex metadata PDA only speaks when the program owns it; a readable account that does
     not parse is as good a "this is not an NFT" signal as a fungible mint. */
  const pda = await metaplexMetadataAddress(asset);
  const meta = await nftAccount(rpc, independent, pda, "metadata account", flags);
  if (meta !== undefined && meta.owner === METAPLEX_METADATA_PROGRAM) {
    const standard = metaplexTokenStandard(meta.data, asset);
    if (standard === undefined) {
      throw new PrepareRefusedError("not-nft", "the metadata account does not parse");
    }
    if (standard === 4 || standard === 5) {
      throw new PrepareRefusedError(
        "programmable",
        "programmable NFTs need their rule set and token record and are not supported",
      );
    }
  }
  const ata = associatedTokenAddress(from, asset, mint.owner);
  const holding = await nftAccount(rpc, independent, ata, "token account", flags);
  const held =
    holding !== undefined && holding.owner === mint.owner
      ? parseTokenAccount(holding.data, holding.owner)
      : undefined;
  if (held === undefined || held.mint !== asset || held.owner !== from || held.amount !== 1n) {
    throw new PrepareRefusedError("not-owned", "the account does not hold the NFT");
  }
  if (held.state === "frozen") {
    throw new PrepareRefusedError("frozen", "the token account is frozen");
  }
  const unsigned = await solana.build(rpc, network, from, {
    kind: "spl",
    mint: asset,
    to,
    amount: 1n,
    decimals: 0,
    tokenProgram: mint.owner,
  });
  return finishPrepared(ctx, {
    account,
    network,
    from,
    fee,
    unsigned,
    rpc,
    independent,
    apis,
    intentOf: (request) => {
      const intent =
        ext === undefined
          ? decodeSolana(request, from)
          : token2022Intent(decodeSolana(request, from), ext, asset, 1n);
      const [outflow] = intent.outflows;
      /* `transferChecked` names the destination token account — the recipient's ATA. */
      if (
        intent.summary !== "transfer" ||
        intent.outflows.length !== 1 ||
        outflow === undefined ||
        outflow.to !== associatedTokenAddress(to, asset, mint.owner) ||
        outflow.amount.asset !== asset ||
        outflow.amount.amount !== "1"
      ) {
        throw new ChainError("invalid-request", "the built transfer does not decode to the send");
      }
      return intent;
    },
    flags,
  });
};

/**
 * A dApp-signed transaction joins tracking like a wallet send: the signed wire and its locally
 * computed id — the fee payer's signature — are persisted before anything leaves, so a lost answer
 * stays `submitted` under that id. `lastValidBlockHeight` is the caller's bound on the blockhash's
 * expiry (the message carries only the blockhash).
 */
export const submitDappSolana = async (
  ctx: RouteContext,
  params: {
    readonly network: string;
    readonly walletId: string;
    readonly wire: Uint8Array;
    readonly lastValidBlockHeight: bigint;
    readonly intent: DisplayIntent;
  },
): Promise<string> => {
  const { network, walletId, wire, lastValidBlockHeight, intent } = params;
  const rpc = ctx.options.networks.solanaRpc(network);
  const compiled = getTransactionDecoder().decode(wire);
  const signature: string = getSignatureFromTransaction(compiled);
  const durable = durableNonceOfMessage(new Uint8Array(compiled.messageBytes));
  let tx: TrackedTransaction = {
    id: ctx.newId(),
    family: "solana",
    network,
    account: walletId,
    hash: undefined,
    state: "signed",
    intent,
    nonce: 0,
    ...(durable === undefined
      ? { lastValidBlockHeight: Number(lastValidBlockHeight) }
      : { durableNonce: durable }),
    submittedAt: ctx.options.now(),
    error: undefined,
  };
  tx = await ctx.transition(tx, {});
  await submitSigned(ctx, tx, {
    id: signature,
    raw: base64.encode(wire),
    hold: () => undefined,
    release: () => undefined,
    send: async () => solana.broadcast(rpc, wire),
    verdict: solanaBroadcastVerdict,
    known: async () => signatureSeen(rpc, signature),
  });
  return signature;
};

/**
 * The flattened account creations of every message a dApp `solana-sign` request carries, for the
 * signer — host-side display data read at prepare, like the wallet-built sends get in
 * {@link finishPrepared}.
 */
export const dappSolanaAccountCreations = async (
  ctx: RouteContext,
  network: string,
  signer: string,
  messages: ReadonlyArray<Uint8Array>,
): Promise<ReadonlyArray<SolanaAccountCreation>> => {
  const rpc = ctx.options.networks.solanaRpc(network);
  const perMessage = await Promise.all(
    messages.map(async (message) => solana.accountCreations(rpc, network, signer, message)),
  );
  return perMessage.flat();
};

/* A dApp `solana-sign` message's lifetime — a recent blockhash or durable nonce the dApp chose —
   is the only thing binding the signature to a cluster, and the wallet never vetted it. Proven
   here, for every message, before anything is signed: a blockhash must live on this cluster and
   satisfy the same corroboration a wallet send does; a durable nonce must sit in a real nonce
   account still holding the message's value, confirmed by the second upstream where one exists.
   On a host-only list the primary already is trusted configuration; on a mainnet with no second
   upstream the build carries `reads-unverified` like every other gateway-bound read. */
export const bindDappSolana = async (
  ctx: RouteContext,
  network: string,
  messages: ReadonlyArray<Uint8Array>,
): Promise<ReadonlyArray<RequestCheckCode>> => {
  const info = ctx.options.networks.info(network);
  const rpc = ctx.options.networks.solanaRpc(network);
  const independent = ctx.options.networks.independentSolanaRpc(network);
  for (const message of messages) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each message binds in order.
    await bindDappMessage(info, rpc, independent, message);
  }
  return independent.kind === "unavailable" ? ["reads-unverified"] : [];
};

/** One dApp message's lifetime, bound like {@link bindDappSolana} describes. */
const bindDappMessage = async (
  info: NetworkInfo,
  rpc: SolanaRpc,
  independent: Independent<SolanaRpc>,
  message: Uint8Array,
): Promise<void> => {
  const durable = durableNonceOfMessage(new Uint8Array(message));
  if (durable === undefined) {
    const blockhash = getCompiledTransactionMessageDecoder().decode(message).lifetimeToken;
    /* The blockhash came from the dApp, not this wallet's build — the primary must know it on
       this cluster before any corroboration means anything. */
    const primaryValid = await solana.blockhashValid(rpc, blockhash);
    if (!primaryValid.valid) {
      throw new SolanaClusterBindingError(
        "blockhash-unknown",
        "the endpoint does not know the transaction's recent blockhash",
      );
    }
    await bindBlockhashToCluster(info, rpc, independent, blockhash);
    return;
  }
  if (durable.account === undefined) {
    throw new SolanaClusterBindingError(
      "nonce-account-in-lookup-table",
      "the nonce account resolves into a lookup table — its value cannot be verified",
    );
  }
  let nonce;
  try {
    nonce = await solana.nonceValue(rpc, durable.account);
  } catch (error) {
    /* An account that is not System-owned or not decodable is not a nonce account — the same
       refusal as one that does not exist. */
    if (error instanceof TypeError) {
      throw new SolanaClusterBindingError(
        "nonce-account-missing",
        "the transaction's nonce account is not a nonce account on this cluster",
      );
    }
    throw error;
  }
  if (nonce.value === undefined) {
    throw new SolanaClusterBindingError(
      "nonce-account-missing",
      "the transaction's nonce account is not a nonce account on this cluster",
    );
  }
  if (nonce.value !== durable.value) {
    throw new SolanaClusterBindingError(
      "nonce-mismatch",
      "the nonce account no longer holds the transaction's durable nonce",
    );
  }
  if (independent.kind === "available") {
    if ((await solana.genesisHash(rpc)) !== info.genesisHash) {
      throw new SolanaClusterBindingError(
        "genesis-mismatch",
        `the endpoint serves another chain than ${info.id}`,
      );
    }
    let hostGenesis: string | undefined;
    let hostNonce: { readonly value: string | undefined } | undefined;
    try {
      hostGenesis = await solana.genesisHash(independent.client);
      hostNonce = await solana.nonceValue(independent.client, durable.account);
    } catch {
      throw new SolanaClusterBindingError(
        "unconfirmed",
        "the host endpoint could not confirm the durable nonce",
      );
    }
    if (hostGenesis !== info.genesisHash) {
      throw new SolanaClusterBindingError(
        "genesis-mismatch",
        `the endpoint serves another chain than ${info.id}`,
      );
    }
    if (hostNonce === undefined || hostNonce.value !== durable.value) {
      throw new SolanaClusterBindingError(
        "unconfirmed",
        "the host endpoint could not confirm the durable nonce",
      );
    }
  } else if (independent.kind === "unavailable") {
    if (info.testnet) {
      throw new SolanaClusterBindingError(
        "testnet-gateway-only",
        gatewayOnlyBindingMessage(info, "durable nonce"),
      );
    }
    if ((await solana.genesisHash(rpc)) !== info.genesisHash) {
      throw new SolanaClusterBindingError(
        "genesis-mismatch",
        `the endpoint serves another chain than ${info.id}`,
      );
    }
  }
};

/**
 * What one endpoint's reads settle a poll to: an inclusion it observed, the `dropped` verdict it
 * claims — or nothing proven — plus whether the transaction can still land on its view, in which
 * case the wire keeps going out.
 */
type SolanaPollProof = {
  readonly poll: TxPoll | undefined;
  readonly rebroadcast: boolean;
};

/** A confirmed-or-better status entry settles the poll directly. */
const entrySettles = (entry: {
  readonly slot: number;
  readonly commitment: "processed" | "confirmed" | "finalized";
  readonly failed: boolean;
}): TxPoll => ({
  kind: "included",
  state: entry.failed ? "failed" : "confirmed",
  block: { height: entry.slot },
  final: entry.commitment === "finalized",
});

/* The durable-nonce drop proof, run against one client so the verdict's reads all come from the
   same upstream. A durable nonce never expires by height — the nonce account's current value is
   the proof. It is read at finalized before the status, so a value that advanced between the
   reads can never be finalised `dropped` by an answer a stale bank produced. A lookup-loaded
   account cannot be read back, so that transaction is only ever settled by landing. */
const proveDurableDrop = async (
  rpc: SolanaRpc,
  tx: TrackedTransaction,
  durable: NonNullable<TrackedTransaction["durableNonce"]>,
  hash: string,
): Promise<SolanaPollProof> => {
  const nonceAccount = durable.account;
  const nonce = nonceAccount === undefined ? undefined : await solana.nonceValue(rpc, nonceAccount);
  const status = await solana.signatureStatus(rpc, hash);
  const { entry } = status;
  if (entry !== undefined && (entry.failed || entry.commitment !== "processed")) {
    return { poll: entrySettles(entry), rebroadcast: false };
  }
  /* The nonce advanced (or the account is gone) and a bank at least as fresh as the finalized
     read has no entry at any commitment. A null status is not yet the drop: the status lookup
     only reaches back as far as the node's ledger, so a transaction that consumed the nonce
     long ago can still read absent. The nonce account's own signature history is the proof:
     ours listed settles the transaction from that entry; absent is `dropped` only when the
     listing provably reaches back before we submitted — an entry whose blockTime predates
     `submittedAt` by more than the clock-skew margin. A short, young or blockTime-less
     listing, or a failed read, proves nothing: keep tracking (never rebroadcast — the nonce
     is consumed). */
  if (
    nonce !== undefined &&
    nonce.value !== durable.value &&
    status.entry === undefined &&
    status.slot !== undefined &&
    nonce.slot !== undefined &&
    status.slot >= nonce.slot &&
    nonceAccount !== undefined
  ) {
    const history = await solana.signaturesForAddress(rpc, nonceAccount).catch(() => undefined);
    const ours = history?.find((e) => e.signature === hash);
    if (ours !== undefined) {
      return {
        poll: {
          kind: "included",
          state: ours.err === null || ours.err === undefined ? "confirmed" : "failed",
          block: { height: ours.slot },
          final: ours.confirmationStatus === "finalized",
        },
        rebroadcast: false,
      };
    }
    const coversWindow =
      history?.some(
        (e) =>
          e.blockTime !== undefined && e.blockTime * 1000 < tx.submittedAt - SOLANA_HISTORY_SKEW_MS,
      ) === true;
    return {
      poll: coversWindow ? { kind: "ended", state: "dropped" } : undefined,
      rebroadcast: false,
    };
  }
  /* Nothing proven — but a nonce that already moved is never rebroadcast onto. */
  const consumed = nonce !== undefined && nonce.value !== durable.value;
  return { poll: undefined, rebroadcast: !consumed };
};

/* The blockhash drop proof, run against one client. With a blockhash bound the tip is read first,
   then — only when the height alone says expired — the blockhash's own validity on the same
   endpoint, then the status: a transaction landing between the reads can never be finalised
   `dropped` by an answer a stale bank produced. The stored bound was read at request time —
   possibly from an endpoint behind the cluster — so it can sit below the blockhash's true expiry;
   `isBlockhashValid` is the authoritative check, and a raw that cannot be decoded proves
   nothing. */
const proveBlockhashDrop = async (
  rpc: SolanaRpc,
  tx: TrackedTransaction,
  hash: string,
): Promise<SolanaPollProof> => {
  const tip = tx.lastValidBlockHeight === undefined ? undefined : await solana.tip(rpc);
  const expired = tip !== undefined && tip.height > BigInt(tx.lastValidBlockHeight ?? 0);
  const validity = expired
    ? await (async () => {
        const blockhash = tx.raw === undefined ? undefined : lifetimeTokenOf(tx.raw);
        return blockhash === undefined ? undefined : solana.blockhashValid(rpc, blockhash);
      })()
    : undefined;
  const status = await solana.signatureStatus(rpc, hash);
  const { entry } = status;
  if (entry !== undefined && (entry.failed || entry.commitment !== "processed")) {
    return { poll: entrySettles(entry), rebroadcast: false };
  }
  if (!expired || tip === undefined) {
    return { poll: undefined, rebroadcast: true };
  }
  if (validity === undefined) {
    // the wire's blockhash cannot be read — the drop is not proven
    return { poll: undefined, rebroadcast: false };
  }
  const bankFloor =
    validity.slot !== undefined && validity.slot > tip.slot ? validity.slot : tip.slot;
  /* Invalid on this endpoint, no entry at any commitment, and a status bank at least as far
     along as the tip and the validity read: `dropped` claimed — once the node's ledger provably
     reaches back past the submission. `getSignatureStatuses` only searches what the node kept
     (Agave rpc/src/rpc.rs: with searchTransactionHistory it reads the blockstore then BigTable,
     so a node with neither the block nor BigTable depth answers `null` for a transaction that
     did land). `getFirstAvailableBlock`/`getBlockTime` is the matching coverage signal — the
     row itself carries no submission slot, only `submittedAt`, so the anchor is time like the
     durable proof's. Coverage unreadable or not reaching past the submission is not a drop: the
     row stays tracked and is not rebroadcast — a dead blockhash can only hit "already
     processed" or nothing. A still-valid one keeps the wire going out. */
  if (
    !validity.valid &&
    status.entry === undefined &&
    status.slot !== undefined &&
    status.slot >= bankFloor
  ) {
    const start = await solana.historyStart(rpc).catch(() => undefined);
    const covered = start !== undefined && start * 1000 < tx.submittedAt - SOLANA_HISTORY_SKEW_MS;
    return {
      poll: covered ? { kind: "ended", state: "dropped" } : undefined,
      rebroadcast: false,
    };
  }
  return { poll: undefined, rebroadcast: validity.valid };
};

/* A `dropped` claim from one upstream is only a claim. A second upstream re-runs the whole proof
   on its own pinned client: agreement ends the row `dropped`, an entry it surfaces settles the
   inclusion, an unfinished proof or a failed read keeps tracking. The corroborator has to be a
   different upstream than `primary` — when the poll's pin already landed on a host endpoint, the
   same picture must hold for a streak of consecutive polls spanning more than one processing
   age instead. */
const settleSolanaDrop = async (
  ctx: RouteContext,
  tx: TrackedTransaction,
  evidence: DropEvidence,
  prove: (rpc: SolanaRpc) => Promise<SolanaPollProof>,
  primary: PinnedSolanaRpc,
): Promise<TxPoll | undefined> => {
  const independent = ctx.options.networks.independentPinnedSolanaRpc(
    tx.network,
    primary.pinnedUrl(),
  );
  if (independent.kind === "available") {
    const theirs = await prove(independent.client).catch(() => undefined);
    evidence.delete(tx.id);
    return theirs?.poll;
  }
  if (corroborated(ctx.options.now(), evidence, tx.id, SOLANA_DROP_SPAN_MS)) {
    evidence.delete(tx.id);
    return { kind: "ended", state: "dropped" };
  }
  return undefined;
};

/** Returns the terminal state, `dropped` on blockhash expiry, or `undefined` to keep polling. */
export const pollSolana = async (
  ctx: RouteContext,
  tx: TrackedTransaction,
  evidence: DropEvidence,
): Promise<TxPoll | undefined> => {
  if (tx.hash === undefined) {
    return { kind: "ended", state: "failed" };
  }
  const { hash } = tx;
  /* Every read of one poll goes through one pinned upstream: a tip from one node mixed with a
     validity, status or nonce answer from another would "prove" a drop that neither node alone
     claims. */
  const rpc = ctx.options.networks.pinnedSolanaRpc(tx.network);
  try {
    if (tx.block !== undefined) {
      /* The finality recheck: the entry reports its commitment. No entry, or only a processed one,
         proves a reorg only when the answering bank is already at or past the persisted slot and
         the entry — if any — names a different one; a bank behind the slot proves nothing. */
      const status = await solana.signatureStatus(rpc, tx.hash);
      const { entry } = status;
      if (entry !== undefined && (entry.failed || entry.commitment !== "processed")) {
        return includedPoll(
          tx,
          entry.failed ? "failed" : "confirmed",
          { height: entry.slot },
          entry.commitment === "finalized",
        );
      }
      return status.slot !== undefined &&
        status.slot >= BigInt(tx.block.height) &&
        (entry === undefined || entry.slot !== tx.block.height)
        ? { kind: "reorged" }
        : undefined;
    }
    const durable = tx.durableNonce;
    const prove =
      durable === undefined
        ? async (r: SolanaRpc) => proveBlockhashDrop(r, tx, hash)
        : async (r: SolanaRpc) => proveDurableDrop(r, tx, durable, hash);
    const proof = await prove(rpc);
    if (proof.poll !== undefined) {
      if (proof.poll.kind === "ended" && proof.poll.state === "dropped") {
        return await settleSolanaDrop(ctx, tx, evidence, prove, rpc);
      }
      evidence.delete(tx.id);
      return proof.poll;
    }
    evidence.delete(tx.id);
    /* Never rebroadcast a dead blockhash or a consumed nonce — the wire only leaves while the
       transaction could still land. */
    if (proof.rebroadcast && tx.raw !== undefined && tx.rebroadcast !== false) {
      await solana.broadcast(rpc, base64.decode(tx.raw)).catch(() => "");
    }
    return undefined;
  } catch (error) {
    /* A failed read proves nothing — it also clears any streak the row had collected. */
    evidence.delete(tx.id);
    throw error;
  }
};

/**
 * Folds Token-2022 mint extensions into the decoded intent: a TransferFee mint shows the
 * recipient's net amount (amount − min(amount×bps/10000, maximum)); a TransferHook or
 * PermanentDelegate marks the intent `partial` with a warning. The mint's extension data is not
 * part of the message, so the route attaches what it fetched — decode alone cannot see it.
 */
export const token2022Intent = (
  intent: DisplayIntent,
  ext: MintExtensionSummary,
  mint: string,
  amount: bigint,
): DisplayIntent => {
  const warnings = [...intent.warnings];
  let { outflows } = intent;
  if (ext.transferFee !== undefined) {
    const net = netAfterTransferFee(
      amount,
      ext.transferFee.basisPoints,
      ext.transferFee.maximumFee,
    );
    const withheld = amount - net;
    warnings.push({
      kind: "token-2022-transfer-fee",
      message: `transfer fee withheld ${withheld.toString(10)} base units`,
    });
    outflows = outflows.map((o) =>
      o.amount.asset === mint ? { ...o, amount: { ...o.amount, amount: net.toString(10) } } : o,
    );
  }
  if (ext.transferHook !== undefined || ext.permanentDelegate !== undefined) {
    warnings.push({
      kind: "token-2022-extension",
      message: "mint carries a transfer-hook or permanent-delegate extension",
    });
    return { ...intent, outflows, warnings, verifiability: "partial" };
  }
  return { ...intent, outflows, warnings };
};

/** A table read on one endpoint — owner check plus the decoded address list, or a refusal. */
const readTable = async (rpc: SolanaRpc, table: string): Promise<ReadonlyArray<string>> => {
  const result = obj(
    await rpc.call("getAccountInfo", [table, { encoding: "base64", commitment: "confirmed" }]),
  );
  const value = obj(result?.["value"]);
  const raw = arr(value?.["data"]);
  const data = raw?.[0];
  if (typeof value?.["owner"] !== "string" || typeof data !== "string" || raw?.[1] !== "base64") {
    throw new ChainError("invalid-request", `the swap lookup table ${table} is not on chain`);
  }
  return readLookupTable(value["owner"], data);
};

type SwapReads = Pick<RouteContext["options"], "networks" | "now" | "jupiterFee">;

const swapInputs = async (
  reads: SwapReads,
  input: {
    readonly account: AccountRef;
    readonly network: string;
    readonly quote: JupiterBuild;
    readonly fee: PrepareParams["fee"];
  },
): Promise<PricingInputs> => {
  const { account, network, quote, fee } = input;
  const from = quote.taker;
  if (network !== SOLANA_MAINNET || quote.network !== network) {
    throw new ChainError("invalid-request", "Jupiter swaps are mainnet-only");
  }
  assertFreshJupiterQuote(quote, reads.now());
  const rpc = reads.networks.pinnedSolanaRpc(network);
  const independent = reads.networks.independentSolanaRpc(network);
  const instructions = jupiterInstructions(quote);
  const tables = [];
  for (const table of quote.lookupTables) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the first answer pins the upstream for the rest of the build
    const [addresses, other] = await Promise.all([
      readTable(rpc, table),
      independent.kind === "available" ? readTable(independent.client, table) : undefined,
    ]);
    if (
      other !== undefined &&
      (other.length !== addresses.length || other.some((a, i) => a !== addresses[i]))
    ) {
      throw new ChainError("invalid-request", "the endpoints disagree on a swap lookup table");
    }
    tables.push({ address: table, addresses });
  }

  const unsigned = await solana.build(rpc, network, from, {
    kind: "swap",
    instructions,
    lookupTables: tables,
  });
  return {
    account,
    network,
    from,
    fee,
    unsigned,
    rpc,
    independent,
    intentOf: (request) => {
      const intent = decodeSolana(request, from);
      assertJupiterIntent(quote, intent, from, reads.jupiterFee);
      return intent;
    },
  };
};

export const assertFreshJupiterQuote = (quote: JupiterBuild, now: number): void => {
  const age = now - quote.fetchedAt;
  if (!Number.isFinite(age) || age < 0 || age > QUOTE_MAX_AGE_MS) {
    throw new ChainError("invalid-request", "the swap quote is stale — fetch a fresh one");
  }
};

export const quoteSolanaSwap = async (
  reads: SwapReads,
  account: AccountRef,
  quote: JupiterBuild,
): Promise<JupiterSwapQuote> => {
  const { network } = quote;
  const inputs = await swapInputs(reads, { account, network, quote, fee: "normal" });
  const { request, maxFee, limit } = await priceUnsigned({ options: reads }, inputs);
  await solana.simulateUnits(inputs.rpc, request.message, limit);
  return { ...quote, networkFees: [{ network, units: maxFee }] };
};

export const prepareSolanaSwap = async (
  ctx: RouteContext,
  input: Extract<ChainRequestInput, { method: "solana-swap" }>,
): Promise<PreparedRequest> => {
  const { account, network, quote } = input;
  const from = await accountAddressOf(ctx, account, "solana.bip44-change", network);
  if (quote.taker !== from) {
    throw new ChainError("invalid-request", "the swap quote is for a different taker");
  }
  const inputs = await swapInputs(ctx.options, input);
  const prepared = await finishPrepared(ctx, { ...inputs, apis: ctx.options.chains });
  assertFreshJupiterQuote(quote, ctx.options.now());
  const maxFee = BigInt(prepared.intent.fee?.max.amount ?? "0");
  assertJupiterSimulation(quote, prepared.simulation, maxFee);
  const rerun = prepared.resimulate;
  const resimulate =
    rerun === undefined
      ? undefined
      : async () => {
          const outcome = await rerun();
          assertJupiterSimulation(quote, outcome, maxFee);
          return outcome;
        };
  return { ...prepared, ...(resimulate === undefined ? {} : { resimulate }) };
};

/** EVM route: native/ERC-20 send build → fee → decode → sign → broadcast, plus status poll. */
import {
  BaseError,
  RpcRequestError,
  encodeFunctionData,
  getAddress,
  isHex,
  keccak256,
  parseTransaction,
} from "viem";
import type { PublicClient } from "viem";
import { readContract } from "viem/actions";

import { ChainError } from "@qntx/wallet-chains";
import type { EvmTransaction, IntentWarning } from "@qntx/wallet-chains";
import {
  ALLOWANCE_HOLDER,
  EVM_DELEGATOR,
  MAX_UINT256,
  EVM_DELEGATION_PREFIX,
  EVM_NATIVE_ASSET,
  checksumEvmAddress,
  decodeEvm,
  encodeBatchExecute,
  networkChainId,
  LIDO_QUEUE,
  LIDO_STETH,
  ACROSS_SPOKEPOOLS,
  ACROSS_WRAPPED_NATIVE,
  CCTP_FORWARDERS,
  CCTP_MESSENGERS,
  CCTP_USDC,
  HYPERLIQUID_DOMAIN,
} from "@qntx/wallet-chains/evm";

import {
  ERC20_ABI,
  EvmChainAdapter,
  L1_SLOT_MS,
  checkedHex,
  evmRpcHex,
  l1FeeBound,
} from "../chains/evm.ts";
import type { EvmSimulationCall, EvmUnsignedTransaction, L1FeeRead } from "../chains/evm.ts";
import { evmNftBalances, evmNftOwner, evmNftStandard } from "../chains/nfts.ts";
import { PrepareRefusedError, PrivateBroadcastUnavailableError } from "../errors.ts";
import { UINT256_MAX, evmCustomFeeCap, isCustomFeeInput, validateEvmCustomFee } from "../fees.ts";
import type { BitcoinCustomFee, EvmCustomFee } from "../fees.ts";
import { PRIVATE_NETWORKS } from "../gateway/contract/index.ts";
import { LIDO_CHUNK_MAX, LIDO_CHUNK_MIN, LIDO_QUEUE_ABI, LIDO_STETH_ABI } from "../lido/index.ts";
import {
  collectChecks,
  exceedsNetworkCap,
  feesDiffer,
  feeReachesAmount,
  mergeEvmQuote,
} from "../requests/checks.ts";
import type { RequestCheckCode } from "../requests/checks.ts";
import type { RiskScanSubject } from "../requests/risk-scan.ts";
import { mergeRisk } from "../requests/risk.ts";
import type { RiskFinding } from "../requests/risk.ts";
import type { SimulationOutcome } from "../requests/simulation.ts";
import { NonceConflictError } from "../requests/types.ts";
import { assertBridgeSimulation } from "../swaps/bridge.ts";
import type { AcrossBridgeQuote } from "../swaps/bridge.ts";
import type { EvmApproval, QuoteNetworkFee, ZeroExSwapQuote } from "../swaps/index.ts";
import {
  ALLOWANCE_HOLDER_CODE_HASH,
  ApprovalExecution,
  EvmApprovalKind,
  QUOTE_MAX_AGE_MS,
  SETTLER_FEATURE,
  SETTLER_REGISTRY_ABI,
  SwapError,
  ZEROX_REGISTRY,
  assertEvmInput,
  quoteCallRequest,
  assertSwapIntent,
  assertSwapSimulation,
} from "../swaps/index.ts";
import { assertZeroExFee } from "../swaps/zerox.ts";
import {
  RESUBMIT_BASE_MS,
  RESUBMIT_MAX_MS,
  STUCK_AFTER_MS,
  STUCK_NOTE,
  submitSigned,
} from "./broadcast.ts";
import type { BroadcastVerdict } from "./broadcast.ts";
import { EvmNonces } from "./evm-nonces.ts";
import {
  PRIVATE_EXPIRED_NOTE,
  PRIVATE_EXPIRY_MS,
  PRIVATE_STATUS_MS,
  PRIVATE_UNDELIVERED_NOTE,
  RelayRpcError,
  RelayUnavailableError,
} from "./evm-private.ts";
import type { PrivateRelay } from "./evm-private.ts";
import { prepareRevokeIntent } from "./evm-revoke.ts";
import {
  accountAddressOf,
  awaitingFinality,
  EVM_BATCH_LIMIT,
  MAX_IN_FLIGHT_MESSAGE,
  minOverEndpoints,
  failTx,
  includedPoll,
  newId,
  replacementStaleReason,
} from "./route.ts";
import type {
  AccountRef,
  BroadcastChannel,
  ChainApis,
  ChainRequestInput,
  DelegationStatus,
  DisplayIntent,
  PrepareParams,
  PreparedQrSign,
  PreparedRequest,
  RouteContext,
  SendParams,
  SignedTransactionResult,
  SignParams,
  SignResult,
  TrackedTransaction,
  TxPoll,
} from "./route.ts";

/** Consecutive polls that must see the nonce mined without our receipt before the tx is settled. */
export const DROP_CONFIRMATIONS = 3;

/**
 * The node already holds this exact transaction: geth/reth/Erigon/Nethermind `already known`, Besu
 * `Known transaction`, OpenEthereum `Transaction already imported`, Erigon `existing txn with same
 * hash`.
 */
const EVM_HELD = /already known|known transaction|already imported|existing txn with same hash/i;

/**
 * Pool validation refusals: the transaction as signed did not enter the pool. Messages from geth
 * (core/error.go, core/txpool/errors.go), reth (rpc-eth-types), Erigon (txpoolcfg), Nethermind
 * (TxPoolErrorMessages) and Besu (RpcErrorType). Capacity errors (`txpool is full`, `account limit
 * exceeded`) are not here: they say nothing about the bytes, so they stay unknown.
 */
const EVM_REFUSED = new RegExp(
  [
    "nonce too (?:low|high|far in future)",
    "nonce has max value",
    "nonce gap too large",
    "insufficient funds",
    "exceeds account balance",
    "underpriced",
    "fee too low",
    "gas price below",
    "fee per gas less than block base fee",
    "intrinsic ?gas",
    "exceeds block gas limit",
    "gas limit (?:is )?too high",
    "gas limit reached",
    "transaction type not supported",
    "unsupported transaction type",
    "invalid transaction type",
    "invalid sender",
    "failed to recover sender",
    "invalid (?:transaction )?signature",
    "max priority fee per gas higher than max fee per gas",
    String.raw`higher than 2\^256-1`,
    "oversized data",
    "transaction too large",
    "rlptoolong",
    "not an eoa",
    "could not replace existing tx",
    "failed to decode signed transaction",
  ].join("|"),
  "i",
);

/** Pool verdict rules shared by the public node's and a private relay's JSON-RPC errors. */
const evmVerdictOf = (code: number, details: string): Exclude<BroadcastVerdict, "undelivered"> => {
  if (EVM_HELD.test(details)) {
    return "held";
  }
  return code === -32003 || EVM_REFUSED.test(details) ? "refused" : undefined;
};

/**
 * What a failed `eth_sendRawTransaction` says about the bytes. Only a JSON-RPC error the node
 * returned counts (EIP-1474 -32003 is "transaction rejected"); an HTTP failure, timeout or
 * transport error says nothing.
 */
export const evmBroadcastVerdict = (error: unknown): BroadcastVerdict => {
  const found = error instanceof BaseError ? error.walk((e) => e instanceof RpcRequestError) : null;
  return found instanceof RpcRequestError ? evmVerdictOf(found.code, found.details) : undefined;
};

/** The private relay's answer classified by the same pool-refusal rules as a public node's. */
export const privateVerdict = (error: unknown): BroadcastVerdict => {
  if (error instanceof RelayUnavailableError) {
    return "undelivered";
  }
  return error instanceof RelayRpcError ? evmVerdictOf(error.code, error.message) : undefined;
};

type Watch = {
  consumed: number;
  attempt: number;
  unknownSince: number | undefined;
  nextResubmit: number | undefined;
  statusAt: number | undefined;
};

const bump = (v: bigint): bigint => (v * 11n + 9n) / 10n;

type EvmInternalInput =
  | Extract<
      ChainRequestInput,
      {
        readonly method:
          | "evm-delegation"
          | "evm-batch"
          | "evm-approve"
          | "evm-revoke"
          | "evm-cctp"
          | "evm-nft-send"
          | "evm-lido";
      }
    >
  | (Extract<ChainRequestInput, { method: "evm-swap" | "evm-bridge" }> & QuoteSource);

type SwapTerms = Omit<ZeroExSwapQuote, "approval" | "networkFees">;
type BridgeTerms = Omit<AcrossBridgeQuote, "approval" | "networkFees">;
export type EvmQuoteTerms = SwapTerms | BridgeTerms;
type QuotePlan = { readonly approval: EvmApproval; readonly call: EvmSimulationCall };
type QuoteSource = {
  readonly account: AccountRef;
  readonly network: string;
  readonly guard: (network: string, destinationNetwork?: string) => void;
};

export type EvmRoute = {
  readonly quoteEvm: (
    ctx: RouteContext,
    source: QuoteSource,
    quote: EvmQuoteTerms,
  ) => Promise<{
    readonly approval: EvmApproval;
    readonly networkFees: ReadonlyArray<QuoteNetworkFee>;
  }>;
  readonly planQuote: (
    ctx: RouteContext,
    source: QuoteSource,
    quote: EvmQuoteTerms,
  ) => Promise<QuotePlan>;
  readonly prepare: (ctx: RouteContext, params: PrepareParams) => Promise<PreparedRequest>;
  /** The account's 7702 delegation state; `supported` follows the registry. */
  readonly delegationState: (
    ctx: RouteContext,
    network: string,
    from: string,
  ) => Promise<DelegationStatus>;
  readonly prepareEvmInternal: (
    ctx: RouteContext,
    input: EvmInternalInput,
  ) => Promise<PreparedRequest>;
  readonly prepareCall: (
    ctx: RouteContext,
    request: {
      readonly account: PrepareParams["account"];
      readonly network: string;
      readonly tx: {
        readonly to?: string;
        readonly value: string;
        readonly data: string;
        readonly gas: string;
      };
    },
    options?: { readonly expectedNonce?: number; readonly broadcast?: BroadcastChannel },
  ) => Promise<PreparedRequest>;
  /**
   * A scanned QR transaction: the request's own nonce and fees are signed unchanged and nothing is
   * broadcast — the counterpart sends the signed envelope itself.
   */
  readonly prepareQr: (
    ctx: RouteContext,
    request: {
      readonly account: PrepareParams["account"];
      readonly network: string;
      readonly tx: EvmTransaction;
    },
  ) => Promise<PreparedQrSign>;
  readonly poll: (ctx: RouteContext, tx: TrackedTransaction) => Promise<TxPoll | undefined>;
  readonly prepareReplace: (
    ctx: RouteContext,
    old: TrackedTransaction,
    mode: "speed-up" | "cancel",
    options?: {
      readonly fee?: EvmCustomFee | BitcoinCustomFee;
      readonly broadcast?: BroadcastChannel;
    },
  ) => Promise<PreparedRequest>;
  /**
   * Re-anchors the nonces of a transaction reloaded at unlock: held for a live one, recorded
   * consumed for one already in a block.
   */
  readonly resume: (tx: TrackedTransaction) => void;
  /**
   * A reorg returned the transaction to the pool: its consumed nonces are held again so a new send
   * can never take them while it retries. No-op without a build record.
   */
  readonly reopen: (tx: TrackedTransaction) => void;
  /**
   * A settled transaction frees its nonces: a receipt (its `block`) also records them consumed;
   * anything else may never have reached the network, so the nonce is simply reusable.
   */
  readonly settle: (tx: TrackedTransaction) => void;
  /** Frees the nonce of a relay-expired row while the tracker keeps watching its bytes. */
  readonly expire: (tx: TrackedTransaction) => void;
};

type EvmWire = {
  readonly evm: EvmChainAdapter;
  readonly client: PublicClient;
  /** Private channel for this submission; absent means the public endpoint broadcasts. */
  readonly relay?: PrivateRelay;
  readonly finalize: (signed: SignResult) => string;
  /** Nonce ownership shared by every transaction this route signs. */
  readonly nonces: EvmNonces;
  /** The nonces this transaction holds: its own, plus the authorization's for a 7702. */
  readonly held: ReadonlyArray<number>;
  /** A replacement shares its nonce with the live original instead of owning it alone. */
  readonly shared: boolean;
  /**
   * The chain count the build computed its nonce against (the original's nonce for a replacement):
   * `reserve` refuses to sign when a lower nonce is free again below the hold.
   */
  readonly base: number;
  /**
   * Last refusal before the signed bytes can leave: called after the signature and the `signed`
   * transition, before the nonce reserve and `commit` — its failure fails the row, never signs
   * again, and keeps the nonce free.
   */
  readonly beforeBroadcast?: (() => Promise<void>) | undefined;
};

const signSubmit = async (
  ctx: RouteContext,
  tx: TrackedTransaction,
  apis: ChainApis,
  request: SignParams["request"],
  verify: SignParams["verify"],
  account: { readonly from: string; readonly account: AccountRef; readonly max?: true },
  wire: EvmWire,
  commit: () => void,
): Promise<TrackedTransaction> => {
  let tracked = tx;
  let raw: string;
  try {
    const result = await apis.sign({ request, verify });
    tracked = await ctx.transition(tracked, { state: "signed" });
    /* The fee bound was read at prepare/approve: a slow signature lets it lapse — the check runs
       while the nonce is still unreserved and no byte has left. */
    await wire.beforeBroadcast?.();
    raw = wire.finalize(result);
    /* The nonce becomes this transaction's own in the same segment as the request's commit:
       an overlapping send can never sign it, a refused broadcast frees only this hold. */
    wire.nonces.reserve(tx.id, tx.network, account.from, wire.held, wire.shared, wire.base);
    try {
      commit();
    } catch (error) {
      wire.nonces.release(tx.id);
      throw error;
    }
  } catch (error) {
    await failTx(ctx, tracked, error);
    throw error;
  }
  const hash = keccak256(checkedHex(raw));
  const { evm, client, relay } = wire;
  let answeredRelay: string | undefined;
  return submitSigned(ctx, tracked, {
    id: hash,
    raw,
    record:
      relay === undefined ? { evm: account } : { evm: account, private: { status: "offered" } },
    hold: () => undefined,
    release: () => {
      wire.nonces.release(tx.id);
    },
    send: async () => {
      if (relay !== undefined) {
        const sent = await relay.send(raw);
        answeredRelay = sent.relay;
        return sent.hash.toLowerCase();
      }
      const reported = await evm.broadcast(client, raw);
      return reported.toLowerCase();
    },
    verdict: (error) => {
      if (error instanceof RelayRpcError) {
        answeredRelay ??= error.relay;
      }
      return relay === undefined ? evmBroadcastVerdict(error) : privateVerdict(error);
    },
    known: async () => evm.known(client, hash),
    ...(relay === undefined
      ? {}
      : {
          settled: () => ({
            private:
              answeredRelay === undefined
                ? { status: "offered" as const }
                : { status: "offered" as const, relay: answeredRelay },
          }),
          undelivered: {
            private: { status: "undelivered" as const },
            error: PRIVATE_UNDELIVERED_NOTE,
          },
        }),
  });
};

/** The unsigned transaction a persisted signed `raw` was built from. */
const rebuild = (
  old: TrackedTransaction,
  from: string,
  raw: string,
  chainId: number,
): EvmUnsignedTransaction => {
  if (!isHex(raw)) {
    throw new Error("build record is malformed");
  }
  const parsed = parseTransaction(raw);
  if (parsed.chainId !== chainId) {
    throw new Error("build record is for a different chain");
  }
  if (parsed.nonce !== old.nonce) {
    throw new Error("build record nonce does not match the transaction");
  }
  if (parsed.to === undefined || parsed.to === null || parsed.gas === undefined) {
    throw new Error("build record is incomplete");
  }
  const list = parsed.authorizationList;
  if (list !== undefined && list.length > 1) {
    throw new Error("build record authorization is unexpected");
  }
  let authorization: { readonly address: string } | undefined;
  const auth = list?.[0];
  if (auth !== undefined) {
    const address = checksumEvmAddress(auth.address);
    if (
      (address !== EVM_DELEGATOR.address &&
        address !== "0x0000000000000000000000000000000000000000") ||
      BigInt(auth.nonce) !== BigInt(parsed.nonce + 1)
    ) {
      throw new Error("build record authorization is unexpected");
    }
    authorization = { address };
  }
  return {
    family: "evm",
    network: old.network,
    from,
    to: checksumEvmAddress(parsed.to),
    value: parsed.value ?? 0n,
    data: parsed.data ?? "0x",
    nonce: parsed.nonce,
    gas: parsed.gas,
    ...("gasPrice" in parsed && parsed.gasPrice !== undefined ? { gasPrice: parsed.gasPrice } : {}),
    ...("maxFeePerGas" in parsed && parsed.maxFeePerGas !== undefined
      ? { maxFeePerGas: parsed.maxFeePerGas }
      : {}),
    ...("maxPriorityFeePerGas" in parsed && parsed.maxPriorityFeePerGas !== undefined
      ? { maxPriorityFeePerGas: parsed.maxPriorityFeePerGas }
      : {}),
    ...(authorization === undefined ? {} : { authorization }),
  };
};

/** Other tracked transactions with a hash at the same (network, sender, nonce). */
const sameNonce = (ctx: RouteContext, tx: TrackedTransaction, from: string): TrackedTransaction[] =>
  Object.values(ctx.txs()).filter(
    (t) =>
      t.id !== tx.id &&
      t.family === "evm" &&
      t.network === tx.network &&
      t.nonce === tx.nonce &&
      t.hash !== undefined &&
      t.evm?.from.toLowerCase() === from.toLowerCase(),
  );

/** The nonces an unsigned transaction owns: its own, plus the authorization's for a 7702. */
const heldNonces = (unsigned: EvmUnsignedTransaction): ReadonlyArray<number> =>
  unsigned.authorization === undefined ? [unsigned.nonce] : [unsigned.nonce, unsigned.nonce + 1];

/** The nonces a live transaction holds again at unlock; an unparsed record holds only its nonce. */
const heldNoncesOf = (tx: TrackedTransaction): ReadonlyArray<number> => {
  if (tx.raw !== undefined && isHex(tx.raw)) {
    try {
      const parsed = parseTransaction(tx.raw);
      if ((parsed.authorizationList?.length ?? 0) > 0) {
        return [tx.nonce, tx.nonce + 1];
      }
    } catch {
      return [tx.nonce];
    }
  }
  return [tx.nonce];
};

/** Resolves the channel before any chain read or build; private never degrades to public. */
const resolveChannel = (
  ctx: RouteContext,
  network: string,
  requested: BroadcastChannel | undefined,
): { readonly channel: BroadcastChannel; readonly relay?: PrivateRelay } => {
  const mainnet = (PRIVATE_NETWORKS as ReadonlyArray<string>).includes(network);
  const channel =
    requested ?? (mainnet ? (ctx.options.defaultBroadcast?.() ?? "public") : "public");
  if (channel === "public") {
    return { channel };
  }
  if (!mainnet) {
    throw new ChainError("invalid-request", "private broadcast is Ethereum mainnet only");
  }
  const relay = ctx.options.networks.privateRelay(network);
  if (relay === undefined) {
    throw new PrivateBroadcastUnavailableError(network);
  }
  return { channel, relay };
};

const evmApis = (ctx: RouteContext): ChainApis => ctx.options.chains;

/** The signer's EVM address for an HD account; throws when the account is imported or has none. */
const resolveFrom = async (
  ctx: RouteContext,
  account: PrepareParams["account"],
  network: string,
): Promise<string> => {
  return accountAddressOf(ctx, account, "evm.bip44", network);
};

const withL1Fee = (intent: DisplayIntent, l1: bigint | undefined): DisplayIntent =>
  l1 === undefined || intent.fee === undefined
    ? intent
    : {
        ...intent,
        fee: { ...intent.fee, l1Data: { asset: EVM_NATIVE_ASSET, amount: l1.toString(10) } },
      };

const erc20Allowance = async (
  client: Parameters<typeof readContract>[0],
  token: string,
  owner: string,
  spender: string,
): Promise<bigint> =>
  readContract(client, {
    address: getAddress(token),
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [getAddress(owner), getAddress(spender)],
  });

type EvmReads = ReturnType<RouteContext["options"]["networks"]["approvalClients"]>;

const verifiedRead = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ChainError) {
      throw error;
    }
    throw new SwapError(
      "unsupported",
      "approval-read-failed",
      "cannot verify the approval on this network",
    );
  }
};

const approvalReads = async (ctx: RouteContext, network: string): Promise<EvmReads> => {
  const reads = ctx.options.networks.approvalClients(network);
  if (reads.independent.kind === "unavailable") {
    throw new SwapError(
      "unsupported",
      "approval-read-failed",
      "an independent approval read is unavailable",
    );
  }
  const chainId = networkChainId(network);
  const verify = async (client: PublicClient) => {
    const id = await evmRpcHex(client, "eth_chainId", []);
    if (BigInt(id) !== BigInt(chainId)) {
      throw new SwapError(
        "unsupported",
        "approval-read-failed",
        "approval RPC is on a different network",
      );
    }
  };
  await verify(reads.primary);
  if (reads.independent.kind === "available") {
    await verify(reads.independent.client);
  }
  return reads;
};

const ordinaryReads = ({ options: { networks } }: RouteContext, network: string): EvmReads => ({
  primary: networks.client(network),
  independent: networks.independentClient(network),
});

/** Only callers that can accept a flagged estimate pass a flag sink. */
const readAllowance = async (
  { primary: client, independent }: EvmReads,
  token: string,
  owner: string,
  spender: string,
  flags?: Array<RequestCheckCode | undefined>,
): Promise<bigint> => {
  const primary = await erc20Allowance(client, token, owner, spender);
  if (independent.kind !== "available") {
    return primary;
  }
  let other: bigint;
  try {
    other = await erc20Allowance(independent.client, token, owner, spender);
  } catch (error) {
    if (flags === undefined) {
      throw error;
    }
    flags.push("reads-unverified");
    return primary;
  }
  if (primary !== other) {
    if (flags === undefined) {
      throw new SwapError(
        "unsupported",
        "approval-read-failed",
        "allowance differs between endpoints",
      );
    }
    flags.push("reads-unverified");
  }
  return primary < other ? primary : other;
};

type BuildIntent = Parameters<EvmChainAdapter["build"]>[3];

type ViemClient = Parameters<typeof readContract>[0];

const LIDO_ZERO = "0x0000000000000000000000000000000000000000";

const lidoJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown): unknown => (typeof x === "bigint" ? x.toString() : x));
const sameRead = (a: unknown, b: unknown): boolean => lidoJson(a) === lidoJson(b);

/**
 * A Lido read cross-checked on the independent endpoint: a successful disagreeing read refuses, a
 * failed independent read degrades to `reads-unverified`.
 */
const lidoRead = async <T>(
  ctx: RouteContext,
  network: string,
  flags: Array<RequestCheckCode | undefined>,
  mismatch: string,
  read: (client: ViemClient) => Promise<T>,
): Promise<T> => {
  const client = ctx.options.networks.client(network);
  const independent = ctx.options.networks.independentClient(network);
  const primary = await read(client);
  if (independent.kind === "available") {
    try {
      const other = await read(independent.client);
      if (!sameRead(primary, other)) {
        throw new ChainError("invalid-request", mismatch);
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

const queuePaused = async (
  ctx: RouteContext,
  network: string,
  flags: Array<RequestCheckCode | undefined>,
): Promise<void> => {
  const paused = await lidoRead(
    ctx,
    network,
    flags,
    "the queue's pause state differs between endpoints",
    async (c) =>
      readContract(c, {
        address: LIDO_QUEUE,
        abi: LIDO_QUEUE_ABI,
        functionName: "isPaused",
      }),
  );
  if (paused) {
    throw new ChainError("invalid-request", "the Lido withdrawal queue is paused");
  }
};

/** `amount` split into request chunks of ≤ 1000 ETH, every chunk ≥ 100 wei — refuses if impossible. */
const lidoChunks = (amount: bigint): ReadonlyArray<bigint> => {
  if (amount < LIDO_CHUNK_MIN) {
    throw new ChainError(
      "invalid-request",
      `a withdrawal request needs at least ${LIDO_CHUNK_MIN} wei`,
    );
  }
  const count = amount / LIDO_CHUNK_MAX + (amount % LIDO_CHUNK_MAX === 0n ? 0n : 1n);
  const chunks: bigint[] = [];
  let rest = amount;
  for (let i = 0n; i < count; i++) {
    const take = rest > LIDO_CHUNK_MAX ? LIDO_CHUNK_MAX : rest;
    chunks.push(take);
    rest -= take;
  }
  const last = chunks.at(-1);
  if (last !== undefined && last < LIDO_CHUNK_MIN && chunks.length > 1) {
    /* Rebalance: a lone sub-minimum tail borrows from the previous full chunk. */
    const prev = chunks.at(-2);
    if (prev !== undefined) {
      const borrow = LIDO_CHUNK_MIN - last;
      chunks[chunks.length - 2] = prev - borrow;
      chunks[chunks.length - 1] = last + borrow;
    }
  }
  return chunks;
};

/** The built request must decode to `stake` with exactly the expected Lido action (builder guard). */
const lidoApproveCall = (amount: bigint): { to: string; value: bigint; data: string } => ({
  to: LIDO_STETH,
  value: 0n,
  data: encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "approve",
    args: [LIDO_QUEUE, amount],
  }),
});

const assertLidoIntent = (
  action: Extract<ChainRequestInput, { method: "evm-lido" }>["action"],
  intent: ReturnType<typeof decodeEvm>,
): void => {
  const kind =
    action.kind === "stake"
      ? "lido-submit"
      : action.kind === "request"
        ? "lido-request"
        : "lido-claim";
  const staking = intent.staking ?? [];
  if (staking.length !== 1 || staking[0]?.kind !== kind) {
    throw new ChainError(
      "invalid-request",
      "the built transaction does not decode to the expected Lido action",
    );
  }
};

const prepareLidoIntent = async (
  ctx: RouteContext,
  input: Extract<ChainRequestInput, { method: "evm-lido" }>,
  from: string,
  flags: Array<RequestCheckCode | undefined>,
  stateOf: () => Promise<Awaited<ReturnType<EvmChainAdapter["delegation"]>>>,
): Promise<BuildIntent> => {
  const { action, network } = input;
  if (network !== "eip155:1") {
    throw new ChainError("invalid-request", "Lido staking is Ethereum mainnet only");
  }
  const read = async <T>(mismatch: string, fn: (client: ViemClient) => Promise<T>) =>
    lidoRead(ctx, network, flags, mismatch, fn);

  if (action.kind === "stake") {
    if (action.amount <= 0n) {
      throw new ChainError("invalid-request", "the stake amount must be positive");
    }
    const paused = await read("the staking pause state differs between endpoints", async (c) =>
      readContract(c, {
        address: LIDO_STETH,
        abi: LIDO_STETH_ABI,
        functionName: "isStakingPaused",
      }),
    );
    if (paused) {
      throw new ChainError("invalid-request", "Lido staking is paused");
    }
    const limit = await read("the stake limit differs between endpoints", async (c) =>
      readContract(c, {
        address: LIDO_STETH,
        abi: LIDO_STETH_ABI,
        functionName: "getCurrentStakeLimit",
      }),
    );
    if (action.amount > limit) {
      throw new ChainError(
        "invalid-request",
        `the stake exceeds the current limit of ${limit} wei`,
      );
    }
    return {
      kind: "call",
      to: LIDO_STETH,
      value: action.amount,
      data: encodeFunctionData({
        abi: LIDO_STETH_ABI,
        functionName: "submit",
        args: [LIDO_ZERO],
      }),
    };
  }

  if (action.kind === "request") {
    const chunks = lidoChunks(action.amount);
    await queuePaused(ctx, network, flags);
    const owner = getAddress(from);
    const data = encodeFunctionData({
      abi: LIDO_QUEUE_ABI,
      functionName: "requestWithdrawals",
      args: [chunks, owner],
    });
    const allowance = await readAllowance(
      ordinaryReads(ctx, network),
      LIDO_STETH,
      from,
      LIDO_QUEUE,
      flags,
    );
    if (allowance >= action.amount) {
      return { kind: "call", to: LIDO_QUEUE, value: 0n, data };
    }
    const state = await stateOf();
    if (state.kind !== "ours") {
      throw new ChainError("invalid-request", "approve the withdrawal queue for the amount first");
    }
    const calls = [
      ...(allowance === 0n ? [] : [lidoApproveCall(0n)]),
      lidoApproveCall(action.amount),
      { to: LIDO_QUEUE, value: 0n, data },
    ];
    return {
      kind: "call",
      to: from,
      value: 0n,
      data: encodeBatchExecute(
        calls.map((c) => ({ to: checksumEvmAddress(c.to), value: c.value, data: c.data })),
      ),
    };
  }

  const ids = [...new Set(action.requestIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (ids.length === 0) {
    throw new ChainError("invalid-request", "no withdrawal requests to claim");
  }
  await queuePaused(ctx, network, flags);
  const status = await read("the withdrawal status differs between endpoints", async (c) =>
    readContract(c, {
      address: LIDO_QUEUE,
      abi: LIDO_QUEUE_ABI,
      functionName: "getWithdrawalStatus",
      args: [ids],
    }),
  );
  for (const [i, entry] of status.entries()) {
    if (entry.owner.toLowerCase() !== from.toLowerCase()) {
      throw new ChainError(
        "invalid-request",
        `withdrawal request ${String(ids[i])} does not belong to this account`,
      );
    }
    if (!entry.isFinalized) {
      throw new ChainError(
        "invalid-request",
        `withdrawal request ${String(ids[i])} is not finalised`,
      );
    }
    if (entry.isClaimed) {
      throw new ChainError(
        "invalid-request",
        `withdrawal request ${String(ids[i])} is already claimed`,
      );
    }
  }
  const last = await read("the last checkpoint differs between endpoints", async (c) =>
    readContract(c, {
      address: LIDO_QUEUE,
      abi: LIDO_QUEUE_ABI,
      functionName: "getLastCheckpointIndex",
    }),
  );
  const hints = await read("the checkpoint hints differ between endpoints", async (c) =>
    readContract(c, {
      address: LIDO_QUEUE,
      abi: LIDO_QUEUE_ABI,
      functionName: "findCheckpointHints",
      args: [ids, 1n, last],
    }),
  );
  return {
    kind: "call",
    to: LIDO_QUEUE,
    value: 0n,
    data: encodeFunctionData({
      abi: LIDO_QUEUE_ABI,
      functionName: "claimWithdrawals",
      args: [ids, hints],
    }),
  };
};

const ACROSS_DEPOSIT_ABI = [
  {
    type: "function",
    name: "deposit",
    stateMutability: "payable",
    inputs: [
      { name: "depositor", type: "bytes32" },
      { name: "recipient", type: "bytes32" },
      { name: "inputToken", type: "bytes32" },
      { name: "outputToken", type: "bytes32" },
      { name: "inputAmount", type: "uint256" },
      { name: "outputAmount", type: "uint256" },
      { name: "destinationChainId", type: "uint256" },
      { name: "exclusiveRelayer", type: "bytes32" },
      { name: "quoteTimestamp", type: "uint32" },
      { name: "fillDeadline", type: "uint32" },
      { name: "exclusivityParameter", type: "uint32" },
      { name: "message", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

const pad32 = (address: string): `0x${string}` => `0x${address.slice(2).padStart(64, "0")}`;

const CCTP_DEPOSIT_ABI = [
  {
    type: "function",
    name: "depositForBurnWithHook",
    inputs: [
      { name: "amount", type: "uint256" },
      { name: "destinationDomain", type: "uint32" },
      { name: "mintRecipient", type: "bytes32" },
      { name: "burnToken", type: "address" },
      { name: "destinationCaller", type: "bytes32" },
      { name: "maxFee", type: "uint256" },
      { name: "minFinalityThreshold", type: "uint32" },
      { name: "hookData", type: "bytes" },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

/** The 56-byte `cctp-forward` hook the CctpForwarder reads (decoder layout: evm/cctp.ts). */
const cctpForwardHook = (recipient: string, dex: "perps" | "spot"): `0x${string}` =>
  `0x636374702d666f7277617264${"00".repeat(12)}0000000000000018${recipient
    .slice(2)
    .toLowerCase()}${dex === "perps" ? "00000000" : "ffffffff"}` as `0x${string}`;

/** The SpokePool `deposit` calldata built from a verified quote — the SDK data suffix is not used. */
const acrossDepositCall = (
  depositor: string,
  quote: BridgeTerms,
  destinationChainId: number,
): string =>
  encodeFunctionData({
    abi: ACROSS_DEPOSIT_ABI,
    functionName: "deposit",
    args: [
      pad32(depositor),
      pad32(depositor),
      pad32(quote.inputToken),
      pad32(quote.outputToken),
      quote.inputAmount,
      quote.outputAmount,
      BigInt(destinationChainId),
      pad32(quote.exclusiveRelayer),
      quote.quoteTimestamp,
      quote.fillDeadline,
      quote.exclusivityParameter,
      "0x",
    ],
  });

const erc20Approve = (spender: string, amount: bigint): string =>
  encodeFunctionData({
    abi: ERC20_ABI,
    functionName: "approve",
    args: [getAddress(spender), amount],
  });

/** Verify the Settler and return the registry head for the cross-check. */
const verifySettler = async (client: ViemClient, settler: string): Promise<string> => {
  let current: string;
  try {
    current = await readContract(client, {
      address: ZEROX_REGISTRY,
      abi: SETTLER_REGISTRY_ABI,
      functionName: "ownerOf",
      args: [SETTLER_FEATURE],
    });
  } catch {
    throw new ChainError("unsupported", "0x Settler is paused or unavailable");
  }
  /* `prev` may revert on the first deployment. Only rely on it for a non-current Settler. */
  if (settler.toLowerCase() !== current.toLowerCase()) {
    const previous = await readContract(client, {
      address: ZEROX_REGISTRY,
      abi: SETTLER_REGISTRY_ABI,
      functionName: "prev",
      args: [SETTLER_FEATURE],
    });
    if (settler.toLowerCase() !== previous.toLowerCase()) {
      throw new SwapError(
        "invalid-request",
        "unverified-spender",
        "the swap settles through an unrecognised Settler",
      );
    }
  }
  return current;
};

/* approve(spender, amount) — refuses an unlimited amount and the USDT-style nonzero reset. */
const prepareApproveIntent = async (
  ctx: RouteContext,
  input: Extract<ChainRequestInput, { method: "evm-approve" }>,
  from: string,
  flags: Array<RequestCheckCode | undefined>,
): Promise<BuildIntent> => {
  const { network, token, spender, amount } = input;
  if (typeof amount !== "bigint" || amount < 0n || amount > MAX_UINT256) {
    throw new ChainError("invalid-request", "the approval amount must be a uint256");
  }
  if (amount === MAX_UINT256) {
    throw new ChainError("invalid-request", "an unlimited approval is refused");
  }
  const quoted =
    spender.toLowerCase() === ALLOWANCE_HOLDER.toLowerCase() ||
    spender.toLowerCase() === ACROSS_SPOKEPOOLS[networkChainId(network)]?.toLowerCase();
  const current = quoted
    ? await verifiedRead(async () =>
        readAllowance(await approvalReads(ctx, network), token, from, spender),
      )
    : await readAllowance(ordinaryReads(ctx, network), token, from, spender, flags);
  if (current === amount) {
    throw new ChainError("invalid-request", "the allowance is already the requested amount");
  }
  if (current !== 0n && amount !== 0n) {
    throw new ChainError(
      "invalid-request",
      "reset the allowance to zero first — the token rejects a nonzero overwrite",
    );
  }
  return {
    kind: "call",
    to: token,
    value: 0n,
    data: erc20Approve(spender, amount),
  };
};

/* The built call must decode back to exactly the deposit: a USDC burn on the route's
   TokenMessengerV2 with the forwarder hook carrying the depositor and its dex — like the
   NFT guard, `decodeEvm` is the independent reader. */
const prepareCctpIntent = (
  input: Extract<ChainRequestInput, { method: "evm-cctp" }>,
  from: string,
): BuildIntent => {
  const chainId = networkChainId(input.network);
  const messenger = CCTP_MESSENGERS[chainId];
  const usdc = CCTP_USDC[chainId];
  const forwarder = CCTP_FORWARDERS[chainId];
  if (messenger === undefined || usdc === undefined || forwarder === undefined) {
    throw new ChainError("invalid-request", "no CCTP Hyperliquid route on this network");
  }
  if (input.amount <= 0n || input.maxFee <= 0n || input.maxFee >= input.amount) {
    throw new ChainError("invalid-request", "the deposit must exceed the Circle fee");
  }
  const data = encodeFunctionData({
    abi: CCTP_DEPOSIT_ABI,
    functionName: "depositForBurnWithHook",
    args: [
      input.amount,
      HYPERLIQUID_DOMAIN,
      pad32(forwarder),
      getAddress(usdc),
      pad32(forwarder),
      input.maxFee,
      1000,
      cctpForwardHook(from, input.dex),
    ],
  });
  const intent = decodeEvm(
    quoteCallRequest(input.network, input.account, { to: messenger, value: 0n, data }),
    from,
  );
  const deposit = intent.hyperliquidDeposit;
  const [outflow] = intent.outflows;
  if (
    deposit === undefined ||
    deposit.recipient.toLowerCase() !== from.toLowerCase() ||
    deposit.dex !== input.dex ||
    deposit.maxFee.amount !== input.maxFee.toString(10) ||
    outflow === undefined ||
    outflow.to.toLowerCase() !== messenger.toLowerCase() ||
    outflow.amount.amount !== input.amount.toString(10) ||
    !outflow.verified
  ) {
    throw new ChainError("invalid-request", "the built deposit does not decode to the request");
  }
  return { kind: "call", to: messenger, value: 0n, data };
};

/* The built call must decode back to exactly the send: one NFT outflow to the recipient
   with the right contract, id and unit count — like the bridge's quote-term guard. */
const guardNftCall = (
  input: Extract<ChainRequestInput, { method: "evm-nft-send" }>,
  from: string,
  to: string,
  items: ReadonlyArray<{ readonly tokenId: bigint; readonly amount: bigint }>,
  data: string,
): BuildIntent => {
  const intent = decodeEvm(
    quoteCallRequest(input.network, input.account, { to: input.contract, value: 0n, data }),
    from,
  );
  const matches =
    intent.summary === "transfer" &&
    intent.outflows.length === items.length &&
    items.every((item, i) => {
      const outflow = intent.outflows[i];
      return (
        outflow !== undefined &&
        outflow.to.toLowerCase() === to.toLowerCase() &&
        outflow.amount.asset.toLowerCase() === input.contract.toLowerCase() &&
        outflow.amount.tokenId === item.tokenId.toString(10) &&
        outflow.amount.amount === item.amount.toString(10)
      );
    });
  if (!matches) {
    throw new ChainError("invalid-request", "the built transfer does not decode to the send");
  }
  return { kind: "call", to: input.contract, value: 0n, data };
};

/* A cross-checked read on both endpoints: a successful disagreeing read refuses, a failed
   independent read degrades to `reads-unverified`. */
const nftRead = async <T>(
  ctx: RouteContext,
  network: string,
  read: (client: ViemClient) => Promise<T>,
  flags: Array<RequestCheckCode | undefined>,
  same: (a: T, b: T) => boolean = (a, b) => a === b,
): Promise<T> => {
  const primary = await read(ctx.options.networks.client(network));
  const independent = ctx.options.networks.independentClient(network);
  if (independent.kind === "available") {
    try {
      const other = await read(independent.client);
      if (!same(primary, other)) {
        throw new ChainError("invalid-request", "the two endpoints disagree on the NFT read");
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

/**
 * A fee `read` charges beyond `gasUsed × effectiveGasPrice` for `tx`, the larger of the primary and
 * independent reads per component (the chain charges it either way; the figure only drives display
 * and checks). Unknown when the primary read fails.
 */
const beyondGasRead = async (
  ctx: RouteContext,
  network: string,
  tx: EvmUnsignedTransaction,
  flags: Array<RequestCheckCode | undefined>,
  read: (client: PublicClient, tx: EvmUnsignedTransaction) => Promise<L1FeeRead>,
): Promise<L1FeeRead | undefined> => {
  const { networks } = ctx.options;
  let fee: L1FeeRead;
  try {
    fee = await read(networks.client(network), tx);
  } catch {
    flags.push("reads-unverified");
    return undefined;
  }
  const independent = networks.independentClient(network);
  if (independent.kind === "available") {
    try {
      const other = await read(independent.client, tx);
      flags.push(
        feesDiffer(fee.raw + fee.extra, other.raw + other.extra) ? "fee-mismatch" : undefined,
      );
      fee = {
        raw: other.raw > fee.raw ? other.raw : fee.raw,
        extra: other.extra > fee.extra ? other.extra : fee.extra,
      };
    } catch {
      flags.push("reads-unverified");
    }
  }
  return fee;
};

/**
 * The L1 charge a prepared transaction relies on: `shown` is what the intent's `l1Data` displays
 * and the worst-case fee check uses — the read bounded through three L1 updates (the two of the
 * inclusion window plus one of review headroom). `stale` re-reads the oracle at approval and
 * `beforeBroadcast` re-checks the bound before the signed bytes leave; both refuse when a rise the
 * shown maximum cannot cover is priced.
 */
type L1Quote = {
  readonly shown: bigint;
  readonly stale: () => Promise<string | undefined>;
  readonly beforeBroadcast: () => Promise<void>;
};

const l1Quote = async (
  ctx: RouteContext,
  network: string,
  tx: EvmUnsignedTransaction,
  flags: Array<RequestCheckCode | undefined>,
  read: (client: PublicClient, tx: EvmUnsignedTransaction) => Promise<L1FeeRead>,
): Promise<L1Quote | undefined> => {
  const initial = await beyondGasRead(ctx, network, tx, flags, read);
  if (initial === undefined) {
    return undefined;
  }
  const shown = l1FeeBound(initial.raw, 3) + initial.extra;
  /** The approval read `stale` stored; `beforeBroadcast` ages it and refreshes on a lapse. */
  let approval: { readonly raw: bigint; readonly extra: bigint; readonly at: number } | undefined;
  const reread = async () => {
    const fresh = await beyondGasRead(ctx, network, tx, [], read);
    return fresh === undefined ? undefined : { ...fresh, at: ctx.options.now() };
  };
  return {
    shown,
    stale: async () => {
      const fresh = await reread();
      if (fresh === undefined) {
        return "the L1 data fee could not be re-read — start over";
      }
      approval = fresh;
      /* The shown bound carries one headroom update beyond the two the approval needs. */
      return l1FeeBound(fresh.raw, 2) + fresh.extra > shown
        ? "the L1 data fee rose — start over"
        : undefined;
    },
    beforeBroadcast: async () => {
      /* The approval read covers two inclusion updates plus one per commenced L1 slot of age —
         once a full slot has passed, the shown bound's review headroom is spent and the fee is
         re-read. A missing approval (no stale check ran) always re-reads. */
      const held =
        approval !== undefined &&
        l1FeeBound(
          approval.raw,
          2 + Math.ceil(Math.max(ctx.options.now() - approval.at, 0) / L1_SLOT_MS),
        ) +
          approval.extra <=
          shown;
      if (held) {
        return;
      }
      const fresh = await reread();
      if (fresh === undefined || l1FeeBound(fresh.raw, 2) + fresh.extra > shown) {
        throw new ChainError("invalid-request", "the L1 data fee rose — start over");
      }
      approval = fresh;
    },
  };
};

/**
 * The network-reference checks of a custom fee, signed exactly as given: `fee-below-network` when
 * the fee cannot enter a block now — a 1559 `maxFeePerGas` under the next base fee (the higher of
 * the two endpoints) or a legacy `gasPrice` under the lower `eth_gasPrice` — and
 * `fee-above-network` past {@link FEE_CAP_MULTIPLIER} times the independent endpoint's `fast` quote
 * (the primary's when no independent endpoint is configured). A failed reference read degrades to
 * `reads-unverified`.
 */
const customEvmFeeChecks = async (
  ctx: RouteContext,
  network: string,
  pricing: "eip1559" | "legacy",
  custom: EvmCustomFee,
  flags: Array<RequestCheckCode | undefined>,
  adapter: EvmChainAdapter,
): Promise<void> => {
  const { networks } = ctx.options;
  const client = networks.client(network);
  const independent = networks.independentClient(network);
  const is1559 = "maxFeePerGas" in custom;
  const readFloor = async (c: PublicClient): Promise<bigint> => {
    if (is1559) {
      return adapter.nextBaseFee(c);
    }
    const quotes = await adapter.estimateFee(c, "legacy");
    return quotes[0]?.maxFeePerGas ?? 0n;
  };
  let floor: bigint | undefined;
  try {
    floor = await readFloor(client);
  } catch {
    flags.push("reads-unverified");
  }
  if (independent.kind === "available") {
    try {
      const other = await readFloor(independent.client);
      floor = floor === undefined || (is1559 ? other > floor : other < floor) ? other : floor;
    } catch {
      flags.push("reads-unverified");
    }
  }
  if (floor !== undefined && evmCustomFeeCap(custom) < floor) {
    flags.push("fee-below-network");
  }
  const reference = independent.kind === "available" ? independent.client : client;
  try {
    const quotes = await adapter.estimateFee(reference, pricing);
    const fast = quotes.find((q) => q.tier === "fast") ?? quotes[1];
    if (fast !== undefined && exceedsNetworkCap(evmCustomFeeCap(custom), fast.maxFeePerGas)) {
      flags.push("fee-above-network");
    }
  } catch {
    flags.push("reads-unverified");
  }
};

/** The replacement floor: each custom field must reach `bump` of the original's field. */
const assertReplacementFloor = (original: EvmUnsignedTransaction, custom: EvmCustomFee): void => {
  if ("gasPrice" in custom) {
    const floor = bump(original.gasPrice ?? 0n);
    if (custom.gasPrice < floor) {
      throw new ChainError(
        "invalid-request",
        `gasPrice is below the replacement floor of ${floor.toString(10)} wei`,
      );
    }
    return;
  }
  const maxFloor = bump(original.maxFeePerGas ?? 0n);
  if (custom.maxFeePerGas < maxFloor) {
    throw new ChainError(
      "invalid-request",
      `maxFeePerGas is below the replacement floor of ${maxFloor.toString(10)} wei`,
    );
  }
  const priorityFloor = bump(original.maxPriorityFeePerGas ?? 0n);
  if (custom.maxPriorityFeePerGas < priorityFloor) {
    throw new ChainError(
      "invalid-request",
      `maxPriorityFeePerGas is below the replacement floor of ${priorityFloor.toString(10)} wei`,
    );
  }
};

const swapCall = async (
  ctx: RouteContext,
  source: QuoteSource,
  quote: SwapTerms,
  reads: EvmReads,
): Promise<EvmSimulationCall> => {
  const { transaction: tx, allowanceTarget, taker } = quote;
  if (quote.network !== source.network) {
    throw new ChainError("invalid-request", "the quote is not for this account and network");
  }
  if (
    tx.to.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase() ||
    (allowanceTarget !== undefined &&
      allowanceTarget.toLowerCase() !== ALLOWANCE_HOLDER.toLowerCase())
  ) {
    throw new SwapError(
      "invalid-request",
      "unverified-spender",
      "the quoted target is not AllowanceHolder",
    );
  }
  const intent = decodeEvm(quoteCallRequest(source.network, source.account, tx), taker);
  const settler = assertSwapIntent(quote, intent, taker);
  assertZeroExFee(quote, intent.settlerFees ?? [], ctx.options.zeroxFee);
  const verify = async (client: PublicClient) => {
    const code = await evmRpcHex(client, "eth_getCode", [ALLOWANCE_HOLDER, "latest"]);
    if (keccak256(checkedHex(code)) !== ALLOWANCE_HOLDER_CODE_HASH) {
      throw new SwapError(
        "invalid-request",
        "unverified-spender",
        "the AllowanceHolder is not the expected contract",
      );
    }
    return verifySettler(client, settler);
  };
  const current = await verify(reads.primary);
  if (
    reads.independent.kind === "available" &&
    current !== (await verify(reads.independent.client))
  ) {
    throw new SwapError(
      "unsupported",
      "approval-read-failed",
      "the 0x registry differs between endpoints",
    );
  }
  return { to: ALLOWANCE_HOLDER, value: tx.value, data: tx.data };
};

const bridgeCall = (source: QuoteSource, quote: BridgeTerms): EvmSimulationCall => {
  const from = quote.taker;
  const origin = networkChainId(source.network);
  const destination = networkChainId(quote.destinationNetwork);
  const spokePool = ACROSS_SPOKEPOOLS[origin];
  if (
    origin === destination ||
    spokePool === undefined ||
    ACROSS_SPOKEPOOLS[destination] === undefined
  ) {
    throw new SwapError(
      "invalid-request",
      "invalid-quote",
      "the network pair does not support Across bridges",
    );
  }
  if (quote.spokePool.toLowerCase() !== spokePool.toLowerCase()) {
    throw new SwapError(
      "invalid-request",
      "unverified-spender",
      "the quote names a different SpokePool",
    );
  }
  /* Across deposits pay a nonnegative relay fee on a same-asset route. */
  if (quote.outputAmount <= 0n || quote.outputAmount > quote.inputAmount) {
    throw new SwapError(
      "invalid-request",
      "invalid-quote",
      "the quoted output amount is out of range",
    );
  }
  if (
    ![quote.quoteTimestamp, quote.fillDeadline, quote.exclusivityParameter].every(
      (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff,
    ) ||
    quote.fillDeadline <= quote.quoteTimestamp ||
    quote.fillDeadline - quote.quoteTimestamp > 7200
  ) {
    throw new SwapError(
      "invalid-request",
      "invalid-quote",
      "the quoted fill deadline is out of range",
    );
  }
  const native = quote.inputToken.toLowerCase() === ACROSS_WRAPPED_NATIVE[origin]?.toLowerCase();
  const call = {
    to: spokePool,
    value: native ? quote.inputAmount : 0n,
    data: acrossDepositCall(from, quote, destination),
  };
  const intent = decodeEvm(quoteCallRequest(source.network, source.account, call), from);
  const [outflow] = intent.outflows;
  if (
    intent.summary !== "bridge" ||
    intent.minimumReceived?.[0]?.to.toLowerCase() !== from.toLowerCase() ||
    intent.minimumReceived[0].amount.amount !== quote.outputAmount.toString(10) ||
    intent.minimumReceived[0].amount.asset.toLowerCase() !== quote.outputToken.toLowerCase() ||
    intent.bridge?.destinationNetwork !== quote.destinationNetwork ||
    intent.bridge.fillDeadline !== quote.fillDeadline ||
    intent.bridge.refundTo.toLowerCase() !== from.toLowerCase() ||
    outflow?.amount.asset.toLowerCase() !==
      (native ? EVM_NATIVE_ASSET : quote.inputToken.toLowerCase()) ||
    outflow.amount.amount !== quote.inputAmount.toString(10)
  ) {
    throw new ChainError("invalid-request", "the built deposit does not decode to the quote");
  }
  return call;
};

const assertQuoteFresh = (ctx: RouteContext, quote: EvmQuoteTerms): void => {
  const now = ctx.options.now();
  const age = now - quote.fetchedAt;
  if (!Number.isFinite(quote.fetchedAt) || !(age >= 0 && age <= QUOTE_MAX_AGE_MS)) {
    throw new SwapError("invalid-request", "invalid-quote", "the quote is stale — re-quote");
  }
  if (quote.provider === "across" && quote.fillDeadline * 1000 <= now) {
    throw new SwapError("invalid-request", "invalid-quote", "the quoted fill deadline has passed");
  }
};

const simulateLegGases = async (
  client: PublicClient,
  from: string,
  legs: ReadonlyArray<EvmSimulationCall>,
  minMainGas: bigint,
): Promise<bigint[]> => {
  const result: unknown = await client.transport.request({
    method: "eth_simulateV1",
    params: [
      {
        blockStateCalls: [
          {
            calls: legs.map(({ to, value, data }) => ({
              from,
              to: checksumEvmAddress(to),
              value: `0x${value.toString(16)}`,
              data,
            })),
          },
        ],
      },
      "latest",
    ],
  });
  const block: unknown = Array.isArray(result) ? result[0] : undefined;
  const calls: unknown =
    typeof block === "object" && block !== null && "calls" in block ? block.calls : undefined;
  if (!Array.isArray(calls) || calls.length !== legs.length) {
    throw new Error("sim");
  }
  return calls.map((entry: unknown, i) => {
    const ok =
      typeof entry === "object" && entry !== null && "status" in entry && "gasUsed" in entry;
    const gasUsed = ok ? entry.gasUsed : undefined;
    if (
      !ok ||
      entry.status !== "0x1" ||
      typeof gasUsed !== "string" ||
      !/^0x[0-9a-fA-F]+$/.test(gasUsed)
    ) {
      throw new Error("sim");
    }
    const used = BigInt(gasUsed);
    if (used <= 0n) {
      throw new Error("sim");
    }
    const buffered = (used * 12n + 9n) / 10n;
    const floor = i === legs.length - 1 ? minMainGas : 0n;
    return buffered > floor ? buffered : floor;
  });
};

const quoteLegs = ({ call, approval }: QuotePlan, from: string): EvmSimulationCall[] => {
  if (!("execution" in approval)) {
    return [call];
  }
  const approve = (amount: bigint): EvmSimulationCall => ({
    to: approval.token,
    value: 0n,
    data: erc20Approve(approval.spender, amount),
  });
  const approvals =
    approval.kind === EvmApprovalKind.ResetThenExact
      ? [approve(0n), approve(approval.required)]
      : [approve(approval.required)];
  return approval.execution === ApprovalExecution.Combined
    ? [{ to: from, value: 0n, data: encodeBatchExecute([...approvals, call]) }]
    : [...approvals, call];
};

const quoteIntent = (
  { call, approval }: QuotePlan,
  quote: ZeroExSwapQuote | AcrossBridgeQuote,
  from: string,
): BuildIntent => {
  const shown: Readonly<Record<string, unknown>> = quote.approval;
  const fields = Object.entries(approval);
  if (
    fields.length !== Object.keys(shown).length ||
    fields.some(([key, value]) => shown[key] !== value)
  ) {
    throw new SwapError("invalid-request", "invalid-quote", "approval steps changed — re-quote");
  }
  if (!("execution" in approval)) {
    return { kind: "call", ...call };
  }
  if (approval.execution === ApprovalExecution.Separate) {
    const target = quote.provider === "0x" ? "AllowanceHolder" : "the SpokePool";
    throw new ChainError("invalid-request", `approve ${target} first, then re-quote`);
  }
  const approve = (amount: bigint) => ({
    to: approval.token,
    value: 0n,
    data: erc20Approve(approval.spender, amount),
  });
  return {
    kind: "call",
    to: from,
    value: 0n,
    data: encodeBatchExecute([
      ...(approval.kind === EvmApprovalKind.ResetThenExact ? [approve(0n)] : []),
      approve(approval.required),
      call,
    ]),
  };
};

/** Per-controller route — nonce ownership and the per-tx poll state are engine state. */
export const createEvmRoute = (): EvmRoute => {
  const evm = new EvmChainAdapter();
  const nonces = new EvmNonces();
  const watching = new Map<string, Watch>();

  type PrepareSpec = {
    readonly account: PrepareParams["account"];
    readonly network: string;
    /** The resolved signer address. */
    readonly from: string;
    readonly intent: BuildIntent;
    readonly fee: PrepareParams["fee"];
    /** Native value moved; the worst-case fee reaching it is flagged. */
    readonly nativeValue: bigint | undefined;
    /**
     * App-pinned nonce: the transaction must carry exactly it. Refused before anything is built
     * when the sender's next free nonce differs — a signature at another nonce would broadcast a
     * transaction the caller cannot reconcile.
     */
    readonly expectedNonce?: number;
    /** The channel the caller asked for; absent resolves through the host default on mainnet. */
    readonly requested?: BroadcastChannel;
    /**
     * True when the transaction's execution depends on delegation the service cannot be trusted to
     * model.
     */
    readonly scanUnsupported?: boolean;
    /**
     * `"max"`: the amount is resolved from the chain at build time — the native balance less the
     * fixed fee and L1 bound (`native`), or the full token balance (`token`). The intent's value is
     * a placeholder the build replaces.
     */
    readonly max?: "native" | "token";
  };

  const l1Reader = (
    info: ReturnType<RouteContext["options"]["networks"]["info"]>,
  ): ((c: PublicClient, t: EvmUnsignedTransaction) => Promise<L1FeeRead>) | undefined => {
    const { feeModel } = info;
    if (feeModel?.kind === "op-stack") {
      return async (c, t) => evm.opStackFee(c, t, feeModel);
    }
    if (feeModel?.kind === "scroll") {
      return async (c, t) => evm.scrollL1Fee(c, t);
    }
    return undefined;
  };

  /** What the network's fee model charges beyond `gasUsed × effectiveGasPrice`, if anything. */
  const beyondGasFee = async (
    ctx: RouteContext,
    network: string,
    tx: EvmUnsignedTransaction,
    flags: Array<RequestCheckCode | undefined>,
  ): Promise<L1Quote | undefined> => {
    const read = l1Reader(ctx.options.networks.info(network));
    return read === undefined ? undefined : l1Quote(ctx, network, tx, flags, read);
  };

  const prepareSpec = async (ctx: RouteContext, spec: PrepareSpec): Promise<PreparedRequest> => {
    const channel = resolveChannel(ctx, spec.network, spec.requested);
    const { account, network, fee, from } = spec;
    const { networks } = ctx.options;
    const info = networks.info(network);
    const client = networks.client(network);
    const independent = networks.independentClient(network);
    const apis = evmApis(ctx);
    const pricing = info.feeModel?.pricing ?? "eip1559";
    /* A custom fee is validated before any network read: shape against the network's pricing,
       bounds against the uint256 range. */
    const custom = isCustomFeeInput(fee) ? validateEvmCustomFee(fee, pricing) : undefined;
    const flags: Array<RequestCheckCode | undefined> = [
      independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ];

    const primary = await evm.pendingCount(client, from);
    let chain = primary;
    let independentPending: number | undefined;
    if (independent.kind === "available") {
      try {
        const other = await evm.pendingCount(independent.client, from);
        independentPending = other;
        chain = Math.max(primary, other);
        flags.push(primary === other ? undefined : "nonce-mismatch");
      } catch {
        flags.push("reads-unverified");
      }
    }
    const nonce = nonces.next(network, from, chain);
    if (spec.expectedNonce !== undefined && nonce !== spec.expectedNonce) {
      throw new NonceConflictError(spec.expectedNonce, nonce);
    }
    /* A `"max"` build resolves its amount from the chain: the in-flight refusal comes first —
       the maximum computed against a balance a pending transaction is about to shrink would
       fail — then the decisive balance, the lower of the two endpoints (a lying endpoint can only
       make the user send less). */
    let maxBalance: bigint | undefined;
    if (spec.max !== undefined) {
      const confirmed = await evm.confirmedCount(client, from);
      let inFlight = nonce !== confirmed || primary !== confirmed;
      if (independent.kind === "available") {
        try {
          const otherConfirmed = await evm.confirmedCount(independent.client, from);
          if (nonce !== otherConfirmed || independentPending !== otherConfirmed) {
            inFlight = true;
          }
        } catch {
          flags.push("reads-unverified");
        }
      }
      if (inFlight) {
        throw new ChainError("invalid-request", MAX_IN_FLIGHT_MESSAGE);
      }
      if (spec.max === "native") {
        maxBalance = await minOverEndpoints(
          independent,
          client,
          async (c) => evm.balance(c, from),
          () => {
            flags.push("reads-unverified");
          },
        );
      } else {
        if (spec.intent.kind !== "erc20") {
          throw new Error("a token max needs an erc20 intent");
        }
        const { token } = spec.intent;
        maxBalance = await minOverEndpoints(
          independent,
          client,
          async (c) => evm.tokenBalance(c, token, from),
          () => {
            flags.push("reads-unverified");
          },
        );
        if (maxBalance === 0n) {
          throw new PrepareRefusedError(
            "insufficient-token-balance",
            "the token balance is zero — nothing to send",
          );
        }
      }
    }
    const buildIntent =
      maxBalance !== undefined && (spec.intent.kind === "native" || spec.intent.kind === "erc20")
        ? { ...spec.intent, value: maxBalance }
        : spec.intent;
    const unsigned = await evm.build(client, network, from, buildIntent, nonce);
    let feed: EvmUnsignedTransaction;
    if (custom === undefined) {
      const quotes = await evm.estimateFee(client, pricing);
      let quote = quotes.find((q) => q.tier === fee) ?? quotes[1];
      if (quote === undefined) {
        throw new PrepareRefusedError("no-fee-quote", "no fee quote");
      }
      if (independent.kind === "available") {
        try {
          const others = await evm.estimateFee(independent.client, pricing);
          const other = others.find((q) => q.tier === quote?.tier);
          if (other === undefined) {
            flags.push("reads-unverified");
          } else {
            const merged = mergeEvmQuote(quote, other);
            ({ quote } = merged);
            flags.push(
              merged.mismatch ? "fee-mismatch" : undefined,
              exceedsNetworkCap(quote.maxFeePerGas, other.maxFeePerGas)
                ? "fee-above-network"
                : undefined,
            );
          }
        } catch {
          flags.push("reads-unverified");
        }
      }
      feed = evm.applyFee(unsigned, quote);
    } else {
      /* Signed exactly as given: no merge with quotes, no fee-mismatch. */
      if (unsigned.gas * evmCustomFeeCap(custom) > UINT256_MAX) {
        throw new ChainError("invalid-request", "gas times the fee exceeds 2^256-1");
      }
      feed = evm.applyFee(unsigned, custom);
      await customEvmFeeChecks(ctx, network, pricing, custom, flags, evm);
    }
    const l1 = await beyondGasFee(ctx, network, feed, flags);
    /* The probe carries the whole balance — the largest value the transaction can take — so its
       L1 bound covers the final build; the amount is what the balance leaves after the fixed fee
       and that bound, and the probe's `stale`/`beforeBroadcast` re-reads are kept with it. */
    let maxResolved: bigint | undefined;
    if (spec.max === "native" && maxBalance !== undefined) {
      const worstFee = feed.gas * (feed.maxFeePerGas ?? feed.gasPrice ?? 0n) + (l1?.shown ?? 0n);
      const value = maxBalance - worstFee;
      if (value <= 0n) {
        throw new PrepareRefusedError(
          "insufficient-funds",
          "the balance does not cover the fee — nothing left to send",
        );
      }
      feed = { ...feed, value };
      maxResolved = value;
    }
    if (spec.max === "token" && maxBalance !== undefined) {
      maxResolved = maxBalance;
    }
    const nativeValue = spec.max === "native" ? feed.value : spec.nativeValue;
    if (
      nativeValue !== undefined &&
      feeReachesAmount(
        feed.gas * (feed.maxFeePerGas ?? feed.gasPrice ?? 0n) + (l1?.shown ?? 0n),
        nativeValue,
      )
    ) {
      flags.push("fee-exceeds-amount");
    }
    const request = evm.toSignRequest(feed, account, info.chainId);
    const intent = withL1Fee(decodeEvm(request, from), l1?.shown);
    const txId = newId(ctx.options.random);
    const simulated = { to: feed.to, value: feed.value, data: feed.data };
    const delegatedCode =
      feed.authorization?.address === EVM_DELEGATOR.address
        ? `${EVM_DELEGATION_PREFIX}${EVM_DELEGATOR.address.slice(2)}`
        : undefined;
    const simulation = await evm.simulate(
      client,
      info.chainId,
      from,
      simulated,
      ctx.options.setTimer,
      delegatedCode,
    );
    /* The scan carries exactly the simulation's subject — the minimum public content. A 7702
       authorization or a delegated-code simulation override scans as nothing the service can
       read, so it is declared unsupported rather than mis-scanned. */
    const scan =
      spec.scanUnsupported !== true &&
      feed.authorization === undefined &&
      delegatedCode === undefined
        ? ({
            kind: "evm" as const,
            from,
            ...(simulated.to === undefined ? {} : { to: simulated.to }),
            value: simulated.value.toString(),
            data: simulated.data,
          } satisfies RiskScanSubject)
        : ("unsupported" as const);

    const submit = async (
      verify: SendParams["verify"],
      commit: () => void,
    ): Promise<TrackedTransaction> => {
      let tx: TrackedTransaction = {
        id: txId,
        family: "evm",
        network,
        account: account.kind === "hd" ? account.walletId : account.keyId,
        hash: undefined,
        state: "draft",
        intent,
        nonce: unsigned.nonce,
        submittedAt: ctx.options.now(),
        error: undefined,
      };
      tx = await ctx.transition(tx, {});
      return signSubmit(
        ctx,
        tx,
        apis,
        request,
        verify,
        { from, account, ...(spec.max === "native" ? { max: true as const } : {}) },
        {
          evm,
          client,
          finalize: (signed) => evm.finalize(feed, signed),
          nonces,
          held: heldNonces(feed),
          ...(channel.relay === undefined ? {} : { relay: channel.relay }),
          shared: false,
          base: chain,
          beforeBroadcast: l1?.beforeBroadcast,
        },
        commit,
      );
    };

    return {
      txId,
      account,
      network,
      intent,
      signer: from,
      broadcast: channel.channel,
      checks: collectChecks(flags),
      simulation,
      scan,
      resimulate: async () =>
        evm.simulate(client, info.chainId, from, simulated, ctx.options.setTimer, delegatedCode),
      ...(spec.max === undefined || maxResolved === undefined
        ? {}
        : {
            maxAmount: maxResolved,
            maxChanged: async (): Promise<boolean> => {
              /* The build's fee is fixed; what can move is the balance and the counts. An
                 in-flight transaction appearing since the build is a refusal condition — the
                 rebuild refuses it. */
              const confirmedNow = await evm.confirmedCount(client, from);
              const pendingNow = await evm.pendingCount(client, from);
              let settled = nonce === confirmedNow && pendingNow === confirmedNow;
              if (independent.kind === "available") {
                try {
                  const otherConfirmed = await evm.confirmedCount(independent.client, from);
                  const otherPending = await evm.pendingCount(independent.client, from);
                  if (nonce !== otherConfirmed || otherPending !== otherConfirmed) {
                    settled = false;
                  }
                } catch {
                  /* An unreachable independent endpoint cannot confirm the counts — unchanged. */
                }
              }
              if (!settled) {
                return true;
              }
              if (spec.max === "token" && spec.intent.kind === "erc20") {
                const { token } = spec.intent;
                const balance = await minOverEndpoints(independent, client, async (c) =>
                  evm.tokenBalance(c, token, from),
                );
                return balance !== maxResolved;
              }
              const balance = await minOverEndpoints(independent, client, async (c) =>
                evm.balance(c, from),
              );
              const worstFee =
                feed.gas * (feed.maxFeePerGas ?? feed.gasPrice ?? 0n) + (l1?.shown ?? 0n);
              return balance - worstFee !== maxResolved;
            },
          }),
      staleReason: async () => {
        for (const held of heldNonces(feed)) {
          if (nonces.taken(network, from, held)) {
            return "nonce already used by a newer transaction — start over";
          }
        }
        /* A prepared-but-unsigned request does not hold its nonce: a lower nonce freed since the
           build makes this one a gap its signature would widen. */
        const gap = nonces.gap(network, from, chain, unsigned.nonce);
        if (gap !== undefined) {
          return `nonce ${String(gap)} is free again — an earlier transaction was not sent; start over`;
        }
        /* The L1 fee is re-read at approval: a rise the shown maximum cannot cover ends the
           request before anything is signed. */
        return l1?.stale();
      },
      submit,
      release: () => undefined,
    };
  };

  /**
   * A QR counterpart's own transaction: the bytes are signed unchanged — its nonce and fees are
   * never rebuilt — while the chain binding, nonce and fee cross-reads, L1 fee and simulation of a
   * dApp call all still apply. Nothing is tracked or broadcast; the signed envelope goes back to
   * the counterpart, which broadcasts it itself.
   */
  const prepareQr = async (
    ctx: RouteContext,
    request: {
      readonly account: PrepareParams["account"];
      readonly network: string;
      readonly tx: EvmTransaction;
    },
  ): Promise<PreparedQrSign> => {
    const { account, network, tx } = request;
    if (tx.type === "eip7702") {
      throw new ChainError("invalid-request", "an authorization transaction cannot be signed here");
    }
    if (tx.to === undefined) {
      throw new Error("contract creation is not supported");
    }
    const from = await resolveFrom(ctx, account, network);
    if (tx.data !== "0x" && tx.to.toLowerCase() === from.toLowerCase()) {
      throw new ChainError(
        "invalid-request",
        "dApp transactions calling your own account are refused",
      );
    }
    const { networks } = ctx.options;
    const info = networks.info(network);
    const client = networks.client(network);
    const independent = networks.independentClient(network);
    const apis = evmApis(ctx);
    const flags: Array<RequestCheckCode | undefined> = [
      independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ];

    const primary = await evm.pendingCount(client, from);
    let chain = primary;
    if (independent.kind === "available") {
      try {
        const other = await evm.pendingCount(independent.client, from);
        chain = Math.max(primary, other);
        flags.push(primary === other ? undefined : "nonce-mismatch");
      } catch {
        flags.push("reads-unverified");
      }
    }
    /* The request's own nonce is signed — a divergence from the next free one is a check, never
       a rewrite. */
    if (tx.nonce !== nonces.next(network, from, chain)) {
      flags.push("nonce-mismatch");
    }
    const pricing = info.feeModel?.pricing ?? "eip1559";
    const quotes = await evm.estimateFee(client, pricing);
    const quote = quotes.find((q) => q.tier === "normal") ?? quotes[1];
    if (quote === undefined) {
      throw new Error("no fee quote");
    }
    if (independent.kind === "available") {
      try {
        const others = await evm.estimateFee(independent.client, pricing);
        const other = others.find((q) => q.tier === quote.tier);
        if (other === undefined) {
          flags.push("reads-unverified");
        } else {
          const merged = mergeEvmQuote(quote, other);
          /* The endpoints disagreeing tells how trustworthy the request's own fee can be judged;
             the cap compares the request's fee against the independent quote. */
          flags.push(
            merged.mismatch ? "fee-mismatch" : undefined,
            exceedsNetworkCap(
              BigInt("maxFeePerGas" in tx ? tx.maxFeePerGas : tx.gasPrice),
              other.maxFeePerGas,
            )
              ? "fee-above-network"
              : undefined,
          );
        }
      } catch {
        flags.push("reads-unverified");
      }
    }
    const unsigned: EvmUnsignedTransaction = {
      family: "evm",
      network,
      from,
      to: tx.to,
      value: BigInt(tx.value),
      data: tx.data,
      nonce: tx.nonce,
      gas: BigInt(tx.gas),
      ...("maxFeePerGas" in tx
        ? {
            maxFeePerGas: BigInt(tx.maxFeePerGas),
            maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
          }
        : { gasPrice: BigInt(tx.gasPrice) }),
    };
    const l1 = await beyondGasFee(ctx, network, unsigned, flags);
    const { value } = unsigned;
    if (
      value > 0n &&
      feeReachesAmount(
        unsigned.gas * (unsigned.maxFeePerGas ?? unsigned.gasPrice ?? 0n) + (l1?.shown ?? 0n),
        value,
      )
    ) {
      flags.push("fee-exceeds-amount");
    }
    const signRequest: SignParams["request"] = {
      kind: "evm.transaction",
      network,
      account,
      tx,
    };
    const intent = withL1Fee(decodeEvm(signRequest, from), l1?.shown);
    const simulated = { to: unsigned.to, value: unsigned.value, data: unsigned.data };
    const simulation = await evm.simulate(
      client,
      info.chainId,
      from,
      simulated,
      ctx.options.setTimer,
    );
    const scan = {
      kind: "evm" as const,
      from,
      ...(simulated.to === undefined ? {} : { to: simulated.to }),
      value: simulated.value.toString(),
      data: simulated.data,
    } satisfies RiskScanSubject;

    const submit = async (
      verify: SendParams["verify"],
      commit: () => void,
    ): Promise<SignedTransactionResult> => {
      const result = await apis.sign({ request: signRequest, verify });
      if (result.kind !== "evm.transaction") {
        throw new Error("unexpected sign result for an evm transaction");
      }
      commit();
      return { kind: "evm.signed-transaction", signedTransaction: result.signedTransaction };
    };

    return {
      account,
      network,
      intent,
      signer: from,
      checks: collectChecks(flags),
      simulation,
      scan,
      resimulate: async () =>
        evm.simulate(client, info.chainId, from, simulated, ctx.options.setTimer),
      /* The L1 fee is re-read at approval: a rise the shown maximum cannot cover ends the
         request before anything is signed. */
      staleReason: async () => l1?.stale(),
      submit,
      release: () => undefined,
    };
  };

  /**
   * The shared 7702 precondition: the network supports it, both endpoints agree on the account's
   * delegation state and both endpoints serve a delegator whose runtime code hashes to the registry
   * value. An unavailable independent endpoint degrades to `reads-unverified`.
   */
  const delegationState = async (
    ctx: RouteContext,
    network: string,
    from: string,
    flags: Array<RequestCheckCode | undefined>,
    reads?: EvmReads,
  ): Promise<Awaited<ReturnType<EvmChainAdapter["delegation"]>>> => {
    const { networks } = ctx.options;
    const info = networks.info(network);
    if (info.delegatorCodeHash === undefined) {
      throw new ChainError("unsupported", "network does not support EIP-7702");
    }
    const hash = info.delegatorCodeHash;
    const { primary, independent } = reads ?? ordinaryReads(ctx, network);
    const state = await evm.delegation(primary, from);
    if (!(await evm.delegatorVerified(primary, hash))) {
      throw new ChainError("invalid-request", "delegator contract is not what the network expects");
    }
    if (independent.kind === "available") {
      const other = await evm.delegation(independent.client, from);
      const agree =
        state.kind === other.kind &&
        (other.kind !== "other" || state.kind !== "other" || other.address === state.address);
      if (!agree) {
        throw new ChainError("invalid-request", "delegation state differs between endpoints");
      }
      if (!(await evm.delegatorVerified(independent.client, hash))) {
        throw new ChainError(
          "invalid-request",
          "delegator contract is not what the network expects",
        );
      }
    } else if (reads === undefined) {
      flags.push("reads-unverified");
    }
    return state;
  };

  /**
   * The delegation state for the allowance-fallback paths: a network without EIP-7702 cannot run
   * the delegated approve batch, so it reads as "none" and the caller refuses with the existing
   * approve-first message instead of surfacing the 7702 error.
   */
  const delegationStateOrNone = async (
    ctx: RouteContext,
    network: string,
    from: string,
    flags: Array<RequestCheckCode | undefined>,
    reads?: EvmReads,
  ): Promise<Awaited<ReturnType<EvmChainAdapter["delegation"]>>> => {
    if (ctx.options.networks.info(network).delegatorCodeHash === undefined) {
      return { kind: "none" };
    }
    return delegationState(ctx, network, from, flags, reads);
  };

  const planQuoteWithReads = async (
    ctx: RouteContext,
    source: QuoteSource,
    quote: EvmQuoteTerms,
  ): Promise<{ readonly plan: QuotePlan; readonly reads: EvmReads }> => {
    const { network, account } = source;
    const required = quote.provider === "0x" ? quote.sellAmount : quote.inputAmount;
    assertEvmInput(required);
    assertQuoteFresh(ctx, quote);
    const result = await verifiedRead(async (): Promise<{ plan: QuotePlan; reads: EvmReads }> => {
      const reads = await approvalReads(ctx, network);
      const call =
        quote.provider === "0x"
          ? await swapCall(ctx, source, quote, reads)
          : bridgeCall(source, quote);
      if (call.value !== 0n) {
        return { reads, plan: { call, approval: { kind: EvmApprovalKind.Native, network } } };
      }
      const token = quote.provider === "0x" ? quote.sell : quote.inputToken;
      const terms = { network, token, spender: call.to, required };
      const current = await readAllowance(reads, token, quote.taker, call.to);
      if (current >= required) {
        return { reads, plan: { call, approval: { ...terms, kind: EvmApprovalKind.Sufficient } } };
      }
      if (required === MAX_UINT256) {
        throw new SwapError("invalid-request", "invalid-quote", "an unlimited approval is refused");
      }
      const state = await delegationStateOrNone(ctx, network, quote.taker, [], reads);
      return {
        reads,
        plan: {
          call,
          approval: {
            ...terms,
            kind: current === 0n ? EvmApprovalKind.Exact : EvmApprovalKind.ResetThenExact,
            execution:
              state.kind === "ours" ? ApprovalExecution.Combined : ApprovalExecution.Separate,
          },
        },
      };
    });
    source.guard(network, quote.provider === "across" ? quote.destinationNetwork : undefined);
    const from = await resolveFrom(ctx, account, network);
    if (quote.taker.toLowerCase() !== from.toLowerCase()) {
      throw new SwapError("invalid-request", "invalid-quote", "the quote is not for this account");
    }
    assertQuoteFresh(ctx, quote);
    return result;
  };

  const planQuote = async (
    ctx: RouteContext,
    source: QuoteSource,
    quote: EvmQuoteTerms,
  ): Promise<QuotePlan> => {
    const { plan } = await planQuoteWithReads(ctx, source, quote);
    return plan;
  };

  const quoteEvm: EvmRoute["quoteEvm"] = async (ctx, source, quote) => {
    const { plan, reads } = await planQuoteWithReads(ctx, source, quote);
    const { network } = source;
    const from = checksumEvmAddress(quote.taker);
    const info = ctx.options.networks.info(network);
    const pricing = info.feeModel?.pricing ?? "eip1559";
    const legs = quoteLegs(plan, from);
    const minMainGas = quote.provider === "0x" ? (quote.transaction.gas ?? 0n) : 0n;
    const readL1 = l1Reader(info);
    const normalFee = async (c: PublicClient) => {
      const tiers = await evm.estimateFee(c, pricing);
      return tiers.find((q) => q.tier === "normal");
    };
    let networkFees: QuoteNetworkFee[];
    try {
      let feeQuote = await normalFee(reads.primary);
      if (feeQuote !== undefined && reads.independent.kind === "available") {
        const other = await normalFee(reads.independent.client);
        if (other !== undefined) {
          ({ quote: feeQuote } = mergeEvmQuote(feeQuote, other));
        }
      }
      if (feeQuote === undefined) {
        throw new Error("no fee");
      }
      let unsignedLegs: EvmUnsignedTransaction[] = [];
      for (const [i, leg] of legs.entries()) {
        const minGas = i === legs.length - 1 && minMainGas > 0n ? minMainGas : undefined;
        try {
          unsignedLegs.push(
            // oxlint-disable-next-line eslint/no-await-in-loop -- stop at the first failing leg
            await evm.build(
              reads.primary,
              network,
              from,
              { kind: "call", ...leg, ...(minGas === undefined ? {} : { minGas }) },
              0,
            ),
          );
        } catch (error) {
          if (i === 0) {
            throw error;
          }
          // oxlint-disable-next-line eslint/no-await-in-loop -- fallback runs once and breaks out
          const gases = await simulateLegGases(reads.primary, from, legs, minMainGas);
          unsignedLegs = legs.map((l, j) => ({
            family: "evm",
            network,
            from,
            to: checksumEvmAddress(l.to),
            value: l.value,
            data: l.data,
            nonce: 0,
            gas: gases[j] ?? 0n,
          }));
          break;
        }
      }
      networkFees = await Promise.all(
        unsignedLegs.map(async (unsigned) => {
          const feed = evm.applyFee(unsigned, feeQuote);
          const execFee = feed.gas * (feed.maxFeePerGas ?? feed.gasPrice ?? 0n);
          let l1Fee = 0n;
          if (readL1 !== undefined) {
            const primary = await readL1(reads.primary, feed);
            const extra =
              reads.independent.kind === "available"
                ? await readL1(reads.independent.client, feed)
                : primary;
            l1Fee =
              l1FeeBound(extra.raw > primary.raw ? extra.raw : primary.raw, 3) +
              (extra.extra > primary.extra ? extra.extra : primary.extra);
          }
          return { network, units: execFee + l1Fee };
        }),
      );
    } catch {
      throw new SwapError("unsupported", "price-unavailable", "price unavailable");
    }
    source.guard(network, quote.provider === "across" ? quote.destinationNetwork : undefined);
    assertQuoteFresh(ctx, quote);
    return { approval: plan.approval, networkFees };
  };

  /**
   * `evm-delegation` (upgrade/revoke) and `evm-batch`: internal, group-scoped self-transactions —
   * the batch upgrades the account to the delegator when it is not already delegated to it.
   */
  const ERC721_ABI = [
    {
      type: "function",
      name: "ownerOf",
      stateMutability: "view",
      inputs: [{ name: "tokenId", type: "uint256" }],
      outputs: [{ name: "", type: "address" }],
    },
    {
      type: "function",
      name: "safeTransferFrom",
      stateMutability: "nonpayable",
      inputs: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "tokenId", type: "uint256" },
      ],
      outputs: [],
    },
  ] as const;
  const ERC1155_ABI = [
    {
      type: "function",
      name: "safeTransferFrom",
      stateMutability: "nonpayable",
      inputs: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "id", type: "uint256" },
        { name: "amount", type: "uint256" },
        { name: "data", type: "bytes" },
      ],
      outputs: [],
    },
    {
      type: "function",
      name: "safeBatchTransferFrom",
      stateMutability: "nonpayable",
      inputs: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "ids", type: "uint256[]" },
        { name: "amounts", type: "uint256[]" },
        { name: "data", type: "bytes" },
      ],
      outputs: [],
    },
  ] as const;

  /* `evm-nft-send`: the standard is read on both endpoints before any ownership check, so a
     gateway-listed item can never steer the build into a contract that is not an NFT. */
  const prepareNftSend = async (
    ctx: RouteContext,
    input: Extract<ChainRequestInput, { method: "evm-nft-send" }>,
    from: string,
    flags: Array<RequestCheckCode | undefined>,
  ): Promise<{
    readonly intent: BuildIntent;
    readonly risk: ReadonlyArray<RiskFinding>;
  }> => {
    const { network, contract, items, to } = input;
    if (items.length === 0) {
      throw new ChainError("invalid-request", "an NFT send needs at least one item");
    }
    if (items.length > EVM_BATCH_LIMIT) {
      throw new ChainError(
        "invalid-request",
        `an NFT send allows at most ${EVM_BATCH_LIMIT} items`,
      );
    }
    if (new Set(items.map((item) => item.tokenId)).size !== items.length) {
      throw new ChainError("invalid-request", "an NFT send cannot list an id twice");
    }
    if (items.some((item) => item.amount !== undefined && item.amount < 1n)) {
      throw new ChainError("invalid-request", "an NFT send needs at least one unit per item");
    }
    const standard = await nftRead(
      ctx,
      network,
      async (client) => evmNftStandard(client, contract),
      flags,
    );
    if (standard === "erc721") {
      const [item] = items;
      if (item === undefined || items.length !== 1 || (item.amount ?? 1n) !== 1n) {
        throw new ChainError("invalid-request", "an ERC-721 send transfers exactly one token once");
      }
      const owner = await nftRead(
        ctx,
        network,
        async (client) => evmNftOwner(client, contract, item.tokenId),
        flags,
      );
      if (owner === undefined || owner.toLowerCase() !== from.toLowerCase()) {
        throw new PrepareRefusedError("not-owned", "the account does not own the token");
      }
      return {
        intent: guardNftCall(
          input,
          from,
          to,
          [{ tokenId: item.tokenId, amount: 1n }],
          encodeFunctionData({
            abi: ERC721_ABI,
            functionName: "safeTransferFrom",
            args: [getAddress(from), getAddress(to), item.tokenId],
          }),
        ),
        risk:
          to.toLowerCase() === contract.toLowerCase()
            ? [{ code: "token-contract-recipient", level: "danger" }]
            : [],
      };
    }
    if (standard === undefined) {
      throw new PrepareRefusedError("not-nft", "the contract is neither ERC-721 nor ERC-1155");
    }
    const units = items.map((item) => ({
      tokenId: item.tokenId,
      amount: item.amount ?? 1n,
    }));
    const balances = await nftRead(
      ctx,
      network,
      async (client) =>
        evmNftBalances(
          client,
          contract,
          from,
          units.map((unit) => unit.tokenId),
        ),
      flags,
      (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
    );
    for (const [i, unit] of units.entries()) {
      const balance = balances[i] ?? 0n;
      if (balance === 0n) {
        throw new PrepareRefusedError("not-owned", `the account does not own id ${unit.tokenId}`);
      }
      if (balance < unit.amount) {
        throw new PrepareRefusedError(
          "insufficient-token-balance",
          `the account holds ${balance} of id ${unit.tokenId}, not ${unit.amount}`,
        );
      }
    }
    return {
      intent: guardNftCall(
        input,
        from,
        to,
        units,
        units.length === 1
          ? encodeFunctionData({
              abi: ERC1155_ABI,
              functionName: "safeTransferFrom",
              args: [
                getAddress(from),
                getAddress(to),
                units[0]?.tokenId ?? 0n,
                units[0]?.amount ?? 1n,
                "0x",
              ],
            })
          : encodeFunctionData({
              abi: ERC1155_ABI,
              functionName: "safeBatchTransferFrom",
              args: [
                getAddress(from),
                getAddress(to),
                units.map((unit) => unit.tokenId),
                units.map((unit) => unit.amount),
                "0x",
              ],
            }),
      ),
      risk:
        to.toLowerCase() === contract.toLowerCase()
          ? [{ code: "token-contract-recipient", level: "danger" }]
          : [],
    };
  };

  const prepareEvmInternal = async (
    ctx: RouteContext,
    input: EvmInternalInput,
  ): Promise<PreparedRequest> => {
    const { account, network, fee } = input;
    if (input.method === "evm-lido" && network !== "eip155:1") {
      throw new ChainError("invalid-request", "Lido staking is Ethereum mainnet only");
    }
    const from = await resolveFrom(ctx, account, network);
    const flags: Array<RequestCheckCode | undefined> = [];
    let intent: BuildIntent;
    let warnings: ReadonlyArray<IntentWarning> = [];
    let nftRisk: ReadonlyArray<RiskFinding> = [];
    if (input.method === "evm-delegation") {
      const state = await delegationState(ctx, network, from, flags);
      if (input.action === "upgrade" && state.kind === "ours") {
        throw new ChainError("invalid-request", "account is already delegated");
      }
      if (input.action === "revoke" && state.kind === "none") {
        throw new ChainError("invalid-request", "account has no delegation to revoke");
      }
      intent = {
        kind: "call",
        to: from,
        value: 0n,
        data: "0x",
        authorization: {
          address:
            input.action === "revoke"
              ? "0x0000000000000000000000000000000000000000"
              : EVM_DELEGATOR.address,
        },
      };
    } else if (input.method === "evm-approve") {
      intent = await prepareApproveIntent(ctx, input, from, flags);
    } else if (input.method === "evm-revoke") {
      intent = await prepareRevokeIntent(input, from, {
        crossRead: async <T>(read: (client: ViemClient) => Promise<T>) =>
          nftRead(ctx, input.network, read, flags),
        delegationState: async () => delegationState(ctx, network, from, flags),
      });
    } else if (input.method === "evm-cctp") {
      intent = prepareCctpIntent(input, from);
    } else if (input.method === "evm-swap" || input.method === "evm-bridge") {
      const { quote } = input;
      if (
        quote.provider !== (input.method === "evm-swap" ? "0x" : "across") ||
        quote.taker.toLowerCase() !== from.toLowerCase()
      ) {
        throw new ChainError("invalid-request", "the quote is not for this account or method");
      }
      const plan = await planQuote(ctx, input, quote);
      input.guard(network, quote.provider === "across" ? quote.destinationNetwork : undefined);
      intent = quoteIntent(plan, quote, from);
    } else if (input.method === "evm-nft-send") {
      const { intent: nftIntent, risk } = await prepareNftSend(ctx, input, from, flags);
      intent = nftIntent;
      nftRisk = risk;
    } else if (input.method === "evm-lido") {
      intent = await prepareLidoIntent(ctx, input, from, flags, async () =>
        delegationStateOrNone(ctx, network, from, flags),
      );
    } else {
      const state = await delegationState(ctx, network, from, flags);
      if (input.calls.length < 2) {
        throw new ChainError("invalid-request", "a batch needs at least two calls");
      }
      if (input.calls.length > EVM_BATCH_LIMIT) {
        throw new ChainError("invalid-request", `a batch allows at most ${EVM_BATCH_LIMIT} calls`);
      }
      const calls = input.calls.map((c) => ({
        to: checksumEvmAddress(c.to),
        value: c.value,
        data: c.data,
      }));
      if (calls.some((c) => c.to.toLowerCase() === from.toLowerCase())) {
        /* msg.sender == address(this) inside the delegator reaches its admin methods. */
        throw new ChainError("invalid-request", "a batch call to your own account is refused");
      }
      if (input.origin !== undefined && state.kind === "other") {
        /* A page may not replace a delegation the user set elsewhere — only the wallet may. */
        throw new ChainError("invalid-request", "the account is already delegated elsewhere");
      }
      if (state.kind === "other") {
        warnings = [
          {
            kind: "delegation-replaced",
            message: `this batch replaces an existing delegation to ${state.address}`,
          },
        ];
      }
      intent = {
        kind: "call",
        to: from,
        value: 0n,
        data: encodeBatchExecute(calls),
        ...(state.kind === "ours" ? {} : { authorization: { address: EVM_DELEGATOR.address } }),
      };
    }
    const prepared = await prepareSpec(ctx, {
      account,
      network,
      from,
      fee,
      intent,
      nativeValue: undefined,
      ...(input.broadcast === undefined ? {} : { requested: input.broadcast }),
      scanUnsupported: input.method === "evm-delegation" || input.method === "evm-batch",
    });
    if (input.method === "evm-lido") {
      assertLidoIntent(input.action, prepared.intent);
      return {
        ...prepared,
        checks: [...new Set([...prepared.checks, ...collectChecks(flags)])],
      };
    }
    if (input.method === "evm-swap" || input.method === "evm-bridge") {
      assertQuoteFresh(ctx, input.quote);
      /* The simulation is mandatory and must keep the quote's terms, now and at approval. */
      const gasCost = BigInt(prepared.intent.fee?.max.amount ?? "0");
      const checkSim = (outcome: SimulationOutcome | undefined) => {
        if (input.method === "evm-swap") {
          assertSwapSimulation(input.quote, outcome, gasCost);
        } else {
          assertBridgeSimulation(input.quote, outcome, gasCost);
        }
      };
      checkSim(prepared.simulation);
      const rerun = prepared.resimulate;
      const resimulate =
        rerun === undefined
          ? undefined
          : async () => {
              const outcome = await rerun();
              checkSim(outcome);
              return outcome;
            };
      return {
        ...prepared,
        ...(resimulate === undefined ? {} : { resimulate }),
        intent: { ...prepared.intent, warnings: [...prepared.intent.warnings, ...warnings] },
        checks: [...new Set([...prepared.checks, ...collectChecks(flags)])],
      };
    }
    return {
      ...prepared,
      intent: {
        ...prepared.intent,
        warnings: [...prepared.intent.warnings, ...warnings],
      },
      checks: [...new Set([...prepared.checks, ...collectChecks(flags)])],
      ...(nftRisk.length === 0 ? {} : { risk: mergeRisk(prepared.risk ?? [], nftRisk) }),
    };
  };

  const prepare = async (ctx: RouteContext, params: PrepareParams): Promise<PreparedRequest> => {
    const { to } = params;
    const max = params.amount === "max";
    return prepareSpec(ctx, {
      account: params.account,
      network: params.network,
      from: await resolveFrom(ctx, params.account, params.network),
      fee: params.fee,
      intent:
        params.token === undefined
          ? { kind: "native", to, value: max ? 0n : params.amount }
          : { kind: "erc20", token: params.token, to, value: max ? 0n : params.amount },
      nativeValue: max || params.token !== undefined ? undefined : params.amount,
      ...(max
        ? { max: params.token === undefined ? ("native" as const) : ("token" as const) }
        : {}),
      ...(params.broadcast === undefined ? {} : { requested: params.broadcast }),
    });
  };

  /**
   * A dApp transaction, already normalized: only `to`, `value` and `data` are kept; nonce and fees
   * are read again and the dApp's `gas` only raises the floor under our own estimate.
   */
  const prepareCall = async (
    ctx: RouteContext,
    request: {
      readonly account: PrepareParams["account"];
      readonly network: string;
      readonly tx: {
        readonly to?: string;
        readonly value: string;
        readonly data: string;
        readonly gas: string;
      };
    },
    options?: { readonly expectedNonce?: number; readonly broadcast?: BroadcastChannel },
  ): Promise<PreparedRequest> => {
    const { tx } = request;
    const expectedNonce = options?.expectedNonce;
    if (tx.to === undefined) {
      throw new Error("contract creation is not supported");
    }
    const value = BigInt(tx.value);
    const from = await resolveFrom(ctx, request.account, request.network);
    if (tx.data !== "0x" && tx.to.toLowerCase() === from.toLowerCase()) {
      throw new ChainError(
        "invalid-request",
        "dApp transactions calling your own account are refused",
      );
    }
    return prepareSpec(ctx, {
      account: request.account,
      network: request.network,
      from,
      fee: "normal",
      intent: { kind: "call", to: tx.to, value, data: tx.data, minGas: BigInt(tx.gas) },
      nativeValue: value > 0n ? value : undefined,
      ...(expectedNonce === undefined ? {} : { expectedNonce }),
      ...(options?.broadcast === undefined ? {} : { requested: options.broadcast }),
    });
  };

  /**
   * EVM speed-up/cancel — replaces a pending tx at the same nonce with a bumped fee (cancel = a
   * 0-value transfer to self). The fee is cross-checked and merged first, then the replacement
   * floor (+10% on both fee fields, never below the merged estimate) is applied on top, so a low
   * quote can never push the replacement under the node's replacement rule. A rejected signature
   * never reaches the network and leaves the original.
   */
  const prepareReplace = async (
    ctx: RouteContext,
    old: TrackedTransaction,
    mode: "speed-up" | "cancel",
    options?: {
      readonly fee?: EvmCustomFee | BitcoinCustomFee;
      readonly broadcast?: BroadcastChannel;
    },
  ): Promise<PreparedRequest> => {
    const fee = options?.fee;
    const channel = resolveChannel(
      ctx,
      old.network,
      options?.broadcast ?? (old.private === undefined ? "public" : "private"),
    );
    const record = old.evm;
    if (record === undefined || old.raw === undefined) {
      throw new Error("transaction has no build record — cannot replace");
    }
    const { networks } = ctx.options;
    const client = networks.client(old.network);
    const independent = networks.independentClient(old.network);
    const apis = ctx.options.chains;
    const { chainId, feeModel } = networks.info(old.network);
    const original = rebuild(old, record.from, old.raw, chainId);
    const { account } = record;
    const pricing = feeModel?.pricing ?? "eip1559";
    /* A custom replacement fee is validated before any network read: its shape follows the
       original transaction's type, and each field must reach the replacement floor — a node
       refuses an underpriced replacement. */
    const custom = isCustomFeeInput(fee)
      ? validateEvmCustomFee(fee, original.gasPrice === undefined ? "eip1559" : "legacy")
      : undefined;
    if (custom !== undefined) {
      assertReplacementFloor(original, custom);
      if (original.gas * evmCustomFeeCap(custom) > UINT256_MAX) {
        throw new ChainError("invalid-request", "gas times the fee exceeds 2^256-1");
      }
    }
    const flags: Array<RequestCheckCode | undefined> = [
      independent.kind === "unavailable" ? "reads-unverified" : undefined,
    ];
    let feeFields:
      | { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas?: bigint }
      | { readonly gasPrice: bigint };
    if (custom === undefined) {
      const estimates = await evm.estimateFee(client, pricing);
      let estimate = estimates.find((q) => q.tier === "fast") ?? estimates[1];
      if (estimate === undefined) {
        throw new PrepareRefusedError("no-fee-quote", "no fee quote");
      }
      let independentCap: bigint | undefined;
      if (independent.kind === "available") {
        try {
          const others = await evm.estimateFee(independent.client, pricing);
          const other = others.find((q) => q.tier === estimate?.tier);
          if (other === undefined) {
            flags.push("reads-unverified");
          } else {
            const merged = mergeEvmQuote(estimate, other);
            ({ quote: estimate } = merged);
            independentCap = other.maxFeePerGas;
            flags.push(merged.mismatch ? "fee-mismatch" : undefined);
          }
        } catch {
          flags.push("reads-unverified");
        }
      }
      const oldFee = original;
      const bumpedFee = bump(oldFee.maxFeePerGas ?? oldFee.gasPrice ?? 0n);
      const maxFeePerGas = bumpedFee > estimate.maxFeePerGas ? bumpedFee : estimate.maxFeePerGas;
      const priorityBump =
        oldFee.maxPriorityFeePerGas === undefined && estimate.maxPriorityFeePerGas === undefined
          ? undefined
          : bump(oldFee.maxPriorityFeePerGas ?? 0n) > (estimate.maxPriorityFeePerGas ?? 0n)
            ? bump(oldFee.maxPriorityFeePerGas ?? 0n)
            : (estimate.maxPriorityFeePerGas ?? 0n);
      // A legacy original stays legacy: its replacement fee is the single bumped gasPrice, not a
      // 1559 cap pair.
      feeFields =
        original.gasPrice === undefined
          ? priorityBump === undefined
            ? { maxFeePerGas }
            : { maxFeePerGas, maxPriorityFeePerGas: priorityBump }
          : { gasPrice: maxFeePerGas };
      if (independentCap !== undefined) {
        flags.push(
          exceedsNetworkCap(maxFeePerGas, independentCap) ? "fee-above-network" : undefined,
        );
      }
    } else {
      feeFields = { ...custom };
      await customEvmFeeChecks(ctx, old.network, pricing, custom, flags, evm);
    }
    let unsigned =
      mode === "cancel"
        ? {
            ...original,
            to: original.from,
            value: 0n,
            data: "0x" as const,
            gas: 21000n,
            authorization: undefined,
            ...feeFields,
          }
        : { ...original, ...feeFields };
    /* A native max speed-up stays inside what the original showed: the original value plus its
       worst-case execution and L1 fees. The probe carries the largest value still possible so the
       L1 oracle prices the final build's upper bound; the signed value is what the bumped fee
       leaves inside that commitment. */
    let maxBase:
      | { readonly committed: bigint; readonly budget: bigint; readonly cap: bigint }
      | undefined;
    if (mode === "speed-up" && record.max === true) {
      const cap = unsigned.maxFeePerGas ?? unsigned.gasPrice ?? 0n;
      const oldL1 = BigInt(old.intent?.fee?.l1Data?.amount ?? "0");
      const committed =
        original.value + original.gas * (original.maxFeePerGas ?? original.gasPrice ?? 0n) + oldL1;
      const balance = await minOverEndpoints(
        independent,
        client,
        async (c) => evm.balance(c, original.from),
        () => {
          flags.push("reads-unverified");
        },
      );
      maxBase = {
        committed,
        budget: committed < balance ? committed : balance,
        cap,
      };
      unsigned = { ...unsigned, value: maxBase.budget };
    }
    const l1 = await beyondGasFee(ctx, old.network, unsigned, flags);
    let maxBuild:
      | {
          readonly committed: bigint;
          readonly cap: bigint;
          readonly l1Shown: bigint;
          readonly value: bigint;
        }
      | undefined;
    if (maxBase !== undefined) {
      const l1Shown = l1?.shown ?? 0n;
      const value = maxBase.budget - unsigned.gas * maxBase.cap - l1Shown;
      if (value <= 0n) {
        throw new ChainError(
          "invalid-request",
          "the replacement fee consumes what the original max send committed — nothing left to send",
        );
      }
      unsigned = { ...unsigned, value };
      maxBuild = {
        committed: maxBase.committed,
        cap: maxBase.cap,
        l1Shown,
        value,
      };
      if (feeReachesAmount(unsigned.gas * maxBase.cap + l1Shown, value)) {
        flags.push("fee-exceeds-amount");
      }
    }
    const request = evm.toSignRequest(unsigned, account, chainId);
    const intent = withL1Fee(decodeEvm(request, original.from), l1?.shown);
    const txId = newId(ctx.options.random);

    const submit = async (
      verify: SendParams["verify"],
      commit: () => void,
    ): Promise<TrackedTransaction> => {
      let tx: TrackedTransaction = {
        id: txId,
        family: "evm",
        network: old.network,
        account: old.account,
        hash: undefined,
        state: "draft",
        intent,
        nonce: old.nonce,
        replaces: old.id,
        submittedAt: ctx.options.now(),
        error: undefined,
      };
      tx = await ctx.transition(tx, {});
      return signSubmit(
        ctx,
        tx,
        apis,
        request,
        verify,
        {
          from: record.from,
          account: record.account,
          ...(maxBuild === undefined ? {} : { max: true as const }),
        },
        {
          evm,
          client,
          finalize: (signed) => evm.finalize(unsigned, signed),
          nonces,
          held: heldNonces(unsigned),
          ...(channel.relay === undefined ? {} : { relay: channel.relay }),
          shared: true,
          base: old.nonce,
          beforeBroadcast: l1?.beforeBroadcast,
        },
        commit,
      );
    };

    return {
      txId,
      account,
      network: old.network,
      target: old.id,
      intent,
      broadcast: channel.channel,
      checks: collectChecks(flags),
      ...(maxBuild === undefined
        ? {}
        : {
            maxChanged: async (): Promise<boolean> => {
              const balance = await minOverEndpoints(independent, client, async (c) =>
                evm.balance(c, original.from),
              );
              const budget = maxBuild.committed < balance ? maxBuild.committed : balance;
              return budget - unsigned.gas * maxBuild.cap - maxBuild.l1Shown !== maxBuild.value;
            },
          }),
      staleReason: async () => replacementStaleReason(ctx, old.id) ?? l1?.stale(),
      submit,
      release: () => undefined,
    };
  };

  /**
   * A receipt settles inclusion; `final` compares its block against the endpoint's `finalized` tag
   * — a failing tag read answers `final: false` and is rechecked at the next poll.
   */
  const included = async (
    client: ReturnType<RouteContext["options"]["networks"]["client"]>,
    found: NonNullable<Awaited<ReturnType<typeof evm.receipt>>>,
  ): Promise<TxPoll> => ({
    kind: "included",
    state: found.failed ? "failed" : "confirmed",
    block: found.block,
    final: await evm
      .finalizedHeight(client)
      .then((height) => found.block.height <= height)
      .catch(() => false),
  });

  /**
   * The finality recheck for a transaction already in `tx.block`: the receipt confirms or moves its
   * block, a different hash at that height proves the reorg, and a lagging endpoint (same hash, or
   * no block that far) proves nothing. At most three reads; errors propagate.
   */
  const recheck = async (
    client: ReturnType<RouteContext["options"]["networks"]["client"]>,
    tx: TrackedTransaction & { readonly block: NonNullable<TrackedTransaction["block"]> },
  ): Promise<TxPoll | undefined> => {
    const found = await evm.receipt(client, tx.hash ?? "");
    if (found !== undefined) {
      return includedPoll(
        tx,
        found.failed ? "failed" : "confirmed",
        found.block,
        found.block.height <= (await evm.finalizedHeight(client)),
      );
    }
    const current = await evm.blockHashAt(client, tx.block.height);
    if (
      current !== undefined &&
      tx.block.hash !== undefined &&
      current.toLowerCase() !== tx.block.hash.toLowerCase()
    ) {
      return { kind: "reorged" };
    }
    return undefined;
  };

  const anyMined = async (
    ctx: RouteContext,
    tx: TrackedTransaction,
    siblings: TrackedTransaction[],
  ): Promise<boolean> => {
    const client = ctx.options.networks.client(tx.network);
    const mined = await Promise.all(
      siblings.map(async (t) =>
        t.hash === undefined ? false : (await evm.receipt(client, t.hash)) !== undefined,
      ),
    );
    return mined.some(Boolean);
  };

  /**
   * Returns `included` once the receipt lands, `reorged` when a confirmed transaction's block
   * leaves the chain, `ended` once the nonce is settled without our receipt, `waiting` while the
   * transaction cannot land yet — gap note, or `stuck` past `STUCK_AFTER_MS` — or `undefined` to
   * keep polling. While the node does not know the transaction it is rebroadcast with exponential
   * backoff.
   */
  const poll = async (ctx: RouteContext, tx: TrackedTransaction): Promise<TxPoll | undefined> => {
    if (tx.hash === undefined) {
      return { kind: "ended", state: "failed" };
    }
    const { hash } = tx;
    const client = ctx.options.networks.client(tx.network);
    if (tx.block !== undefined) {
      return recheck(client, { ...tx, block: tx.block });
    }
    const found = await evm.receipt(client, hash);
    if (found !== undefined) {
      watching.delete(tx.id);
      return included(client, found);
    }
    const record = tx.evm;
    const { raw } = tx;
    if (record === undefined || raw === undefined) {
      return undefined;
    }
    const watch: Watch = watching.get(tx.id) ?? {
      consumed: 0,
      attempt: 0,
      unknownSince: undefined,
      nextResubmit: undefined,
      statusAt: undefined,
    };
    watching.set(tx.id, watch);

    const confirmed = await evm.confirmedCount(client, record.from);
    if (confirmed > tx.nonce) {
      const late = await evm.receipt(client, hash);
      if (late !== undefined) {
        watching.delete(tx.id);
        return included(client, late);
      }
      watch.consumed += 1;
      if (watch.consumed < DROP_CONFIRMATIONS) {
        return undefined;
      }
      /* The nonce passed without our receipt — a pool eviction is only the likelier story, not
         proof. Before ending, the independent endpoint gets to hold the receipt instead: a copy
         found there keeps the row live, and a failing read proves nothing. */
      const independent = ctx.options.networks.independentClient(tx.network);
      if (independent.kind === "available") {
        let receipt: Awaited<ReturnType<typeof evm.receipt>>;
        try {
          receipt = await evm.receipt(independent.client, hash);
        } catch {
          return undefined;
        }
        if (receipt !== undefined) {
          watch.consumed = 0;
          return undefined;
        }
      }
      watching.delete(tx.id);
      return {
        kind: "ended",
        state: (await anyMined(ctx, tx, sameNonce(ctx, tx, record.from))) ? "replaced" : "dropped",
      };
    }
    watch.consumed = 0;

    /* A lower nonce free again means an earlier transaction never reached the network: this one
       cannot land until a send fills it. An external pool transaction at that nonce is not a
       gap — geth's pending count excludes queued gapped transactions but counts the ones that
       can execute — so when it is higher it is the gap's base instead. */
    let gap = nonces.gap(tx.network, record.from, confirmed, tx.nonce);
    if (gap !== undefined) {
      const pending = await evm.pendingCount(client, record.from);
      gap = nonces.gap(tx.network, record.from, Math.max(confirmed, pending), tx.nonce);
    }
    const note =
      gap === undefined
        ? undefined
        : `nonce ${String(gap)} below this transaction was never sent — the next send from this account fills it`;
    /* A gap note explains more than the stuck one, so it wins the error text while `stuck`
       marks the row either way. */
    const waiting = (stuck: boolean): TxPoll | undefined => {
      const error = note ?? (stuck ? STUCK_NOTE : undefined);
      return tx.error === error && (tx.stuck === true) === stuck
        ? undefined
        : { kind: "waiting", error, ...(stuck ? { stuck } : {}) };
    };

    const now = ctx.options.now();
    if (tx.private !== undefined && tx.private.status !== "offered") {
      /* Undelivered/expired rows keep the note that explains their nonce being free; only a
         nonce gap explains more. A live replacement must not wipe either — the original still
         ends only by its receipt or a consumed nonce. */
      const error = note ?? tx.error;
      return tx.error === error && tx.stuck === true
        ? undefined
        : { kind: "waiting", error, stuck: true };
    }

    if (tx.private !== undefined) {
      const relay = ctx.options.networks.privateRelay(tx.network);
      if (
        relay !== undefined &&
        (watch.statusAt === undefined || now - watch.statusAt >= PRIVATE_STATUS_MS)
      ) {
        watch.statusAt = now;
        let status: Awaited<ReturnType<PrivateRelay["status"]>>;
        try {
          status = await relay.status(hash, tx.private.relay);
        } catch {
          return undefined;
        }
        if (
          status === "failed" ||
          status === "cancelled" ||
          (status === "unknown" && now - tx.submittedAt >= PRIVATE_EXPIRY_MS)
        ) {
          return { kind: "expired", error: PRIVATE_EXPIRED_NOTE };
        }
      }
      /* A private row never asks a public node whether it knows the hash and never rebroadcasts:
         inclusion is proven by the receipt, offering by the relay, age by `submittedAt`. A live
         replacement shares the nonce either way — relay expiry must still release this row's own
         hold, or a private cancel pair could keep the nonce locked forever. */
      const replacerLive = sameNonce(ctx, tx, record.from).some(
        (t) => t.replaces === tx.id && (t.state === "submitted" || t.state === "pending"),
      );
      return replacerLive ? waiting(false) : waiting(now - tx.submittedAt >= STUCK_AFTER_MS);
    }

    const replacerLive = sameNonce(ctx, tx, record.from).some(
      (t) => t.replaces === tx.id && (t.state === "submitted" || t.state === "pending"),
    );
    if (replacerLive) {
      watch.unknownSince = undefined;
      watch.nextResubmit = undefined;
      watch.attempt = 0;
      return waiting(false);
    }

    if (await evm.known(client, hash)) {
      watch.unknownSince = undefined;
      watch.nextResubmit = undefined;
      watch.attempt = 0;
      return waiting(false);
    }
    // A row persisted stuck resumes already inside the window — restarting never un-marks it.
    watch.unknownSince ??= tx.stuck === true ? now - STUCK_AFTER_MS : now;
    let stuck = false;
    if (now - watch.unknownSince >= STUCK_AFTER_MS) {
      /* `stuck` needs every endpoint that can answer to not know the transaction: a copy on the
         independent endpoint — or its read failing — is not "the network never saw it". */
      const independent = ctx.options.networks.independentClient(tx.network);
      const elsewhere =
        independent.kind === "available" &&
        (await evm.known(independent.client, hash).catch(() => true));
      stuck = !elsewhere;
    }
    if (
      tx.private === undefined &&
      tx.rebroadcast !== false &&
      (watch.nextResubmit === undefined || now >= watch.nextResubmit)
    ) {
      await evm.broadcast(client, raw).catch(() => "");
      watch.nextResubmit = now + Math.min(RESUBMIT_BASE_MS * 2 ** watch.attempt, RESUBMIT_MAX_MS);
      watch.attempt += 1;
    }
    return waiting(stuck);
  };

  const readDelegationState = async (
    ctx: RouteContext,
    network: string,
    from: string,
  ): Promise<DelegationStatus> => {
    const info = ctx.options.networks.info(network);
    if (info.delegatorCodeHash === undefined) {
      return { supported: false, state: "none" };
    }
    const state = await evm.delegation(ctx.options.networks.client(network), from);
    return {
      supported: true,
      state: state.kind,
      ...(state.kind === "other" ? { address: state.address } : {}),
    };
  };

  return {
    prepare,
    prepareCall,
    prepareQr,
    delegationState: readDelegationState,
    quoteEvm,
    planQuote,
    prepareEvmInternal,
    poll,
    prepareReplace,
    resume: (tx) => {
      const record = tx.evm;
      if (record === undefined) {
        return;
      }
      if (awaitingFinality(tx)) {
        nonces.spend(tx.id, tx.network, record.from, heldNoncesOf(tx));
        return;
      }
      if (tx.private !== undefined && tx.private.status !== "offered") {
        return;
      }
      nonces.reserve(tx.id, tx.network, record.from, heldNoncesOf(tx), true, tx.nonce);
    },
    reopen: (tx) => {
      watching.delete(tx.id);
      const record = tx.evm;
      if (record === undefined) {
        return;
      }
      nonces.reopen(tx.id, tx.network, record.from, heldNoncesOf(tx));
    },
    settle: (tx) => {
      if (tx.block === undefined) {
        nonces.release(tx.id);
      } else {
        nonces.consume(tx.id);
      }
    },
    expire: (tx) => {
      nonces.release(tx.id);
    },
  };
};

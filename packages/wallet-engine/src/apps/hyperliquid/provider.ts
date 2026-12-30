import type { InfoConfig } from "@nktkas/hyperliquid/api/info";
import type { PublicClient } from "viem";
import * as z from "zod/mini";

import { WalletError } from "@qntx/wallet";
import type { VerifyFactor, Wallet } from "@qntx/wallet";
import { CCTP_FORWARDERS, CCTP_MESSENGERS, CCTP_USDC } from "@qntx/wallet-chains/evm";
import type { ChainsApi } from "@qntx/wallet/chains";
import { sessions } from "@qntx/wallet/sessions";

import { RequestEndedError } from "../spi.ts";
import type { AppContext, AppRequests, EngineLogger, EvmFee } from "../spi.ts";
import { createHyperliquidAccount } from "./account.ts";
import type { HyperliquidAccount } from "./account.ts";
import { createHyperliquidActions } from "./actions.ts";
import { createHyperliquidAgentRegistry } from "./agents.ts";
import type { HyperliquidAgentRegistry, HyperliquidGroup } from "./agents.ts";
import { createHyperliquidClock } from "./clock.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError, SESSION_ERRORS } from "./errors.ts";
import { createHyperliquidExchange } from "./exchange.ts";
import {
  depositCredit,
  fresh,
  HYPERLIQUID_DEPOSIT,
  HyperliquidCreditStatus,
  iris,
  qualifiedFunding,
  routeTerms,
  unavailable,
  word,
} from "./funding-evidence.ts";
import type {
  FundingEvidence,
  HyperliquidCredit,
  HyperliquidDepositInfo,
} from "./funding-evidence.ts";
import { createHyperliquidLive } from "./live.ts";
import type { HyperliquidLive } from "./live.ts";
import { createHyperliquidMarkets } from "./markets.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import { limitPrice, meetsMinimum, notional, roundSize, slippagePrice } from "./numbers.ts";
import type { HyperliquidMarket, OrderSide } from "./numbers.ts";
import type { HyperliquidSocket } from "./socket.ts";
import { createHyperliquidTrade } from "./trade.ts";
import type { HyperliquidTrade } from "./trade.ts";
import { createHyperliquidTransport } from "./transport.ts";
import type { HyperliquidTransportOptions } from "./transport.ts";
import { createHyperliquidUserSigned } from "./user-signed.ts";
import type { HyperliquidPendingAction, HyperliquidUserSigned } from "./user-signed.ts";

/** What a quote preview shows the interface: the wire-ready order and its value checks. */
export type HyperliquidQuotePreview = {
  /** The rounded price that would go on the wire (for a market order, the slippage cap). */
  readonly price: string;
  /** The rounded size that would go on the wire. */
  readonly size: string;
  /** `price` × `size` exactly. */
  readonly notional: string;
  /** Whether the order clears Hyperliquid's 10-quote minimum. */
  readonly meetsMinimum: boolean;
};

/** Pure order preview helpers — no I/O, safe to call on every render. */
export type HyperliquidQuote = {
  /** Preview a limit order: price rounded the user's way (buy down, sell up). */
  readonly limit: (params: {
    readonly price: string;
    readonly size: string;
    readonly side: OrderSide;
    readonly szDecimals: number;
    readonly market: HyperliquidMarket;
  }) => HyperliquidQuotePreview;
  /** Preview a market order: the IOC cap at `slippageBps` from `reference`. */
  readonly market: (params: {
    readonly reference: string;
    readonly size: string;
    readonly side: OrderSide;
    readonly slippageBps: number;
    readonly szDecimals: number;
    readonly market: HyperliquidMarket;
  }) => HyperliquidQuotePreview;
};

export type HyperliquidProvider = {
  readonly markets: HyperliquidMarkets;
  readonly account: HyperliquidAccount;
  readonly quote: HyperliquidQuote;
  /** The skew/nonce clock the transport feeds — exposed so callers can gate signing on it. */
  readonly clock: HyperliquidClock;
  /**
   * Ask an enabled group for the builder fee approval it declined or never gave — `invalid-input`
   * while the group is not `enabled` or no builder is configured.
   */
  readonly approveBuilder: (group: HyperliquidGroup) => Promise<void>;
  /**
   * Re-approves the group's enabled agent in the kernel after a lock: the kernel shows the
   * session's limits and remaining budget in its verification prompt and the session signs again
   * until the next lock. Trading answers `reopen-required` while the session is unopened.
   */
  readonly reopen: (group: HyperliquidGroup, verify: VerifyFactor) => Promise<void>;
  /**
   * L1 trading: every method signs the exact action it posts through `sessions(wallet).sign` with
   * the group's enabled, owner-verified agent, and reconciles an unknown order outcome by cloid.
   */
  readonly trade: HyperliquidTrade;
  /** Funding moves on the signature chain: the CCTP deposit into Hyperliquid. */
  readonly fund: HyperliquidFund;
  /**
   * Move balances the user-signed way — every method opens an approval request and posts the action
   * once the signature resolves.
   */
  readonly transfer: {
    /** Perp-account USDC → spot account of the same owner. */
    readonly toSpot: (group: HyperliquidGroup, amount: string) => Promise<HyperliquidPendingAction>;
    /** Spot-account USDC → perp account of the same owner. */
    readonly toPerp: (group: HyperliquidGroup, amount: string) => Promise<HyperliquidPendingAction>;
    /** Perp-account USDC to another address (`destination` lowercased). */
    readonly usdSend: (
      group: HyperliquidGroup,
      params: { readonly destination: string; readonly amount: string },
    ) => Promise<HyperliquidPendingAction>;
    /** A spot balance to another address — `token` is the `"NAME:0x<id>"` pair id. */
    readonly spotSend: (
      group: HyperliquidGroup,
      params: {
        readonly destination: string;
        readonly token: string;
        readonly amount: string;
      },
    ) => Promise<HyperliquidPendingAction>;
    /** Withdraw USDC to the owner's Arbitrum address — the bridge fee applies at the bridge. */
    readonly withdraw: (
      group: HyperliquidGroup,
      params: { readonly destination: string; readonly amount: string },
    ) => Promise<HyperliquidPendingAction>;
  };
  /**
   * Streaming views over the WebSocket transport — present only when the provider was built with a
   * `socket` (createApps always wires one). Market views need no unlocked wallet; user views
   * resolve the group to its owner and close on lock.
   */
  readonly live?: HyperliquidLive;
};

/** The eth_call selectors the deposit reads: localMinter(), burnLimitsPerMessage, allowance. */
const SEL_LOCAL_MINTER = "0xcb75c11c";
const SEL_BURN_LIMIT = "0xa56ec632";
const SEL_ALLOWANCE = "0xdd62ed3e";

const ethCallWord = async (
  client: PublicClient,
  to: string,
  data: string,
  tag = "latest",
): Promise<string> => {
  const result: unknown = await client.transport.request({
    method: "eth_call",
    params: [{ to, data }, tag],
  });
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(result)) {
    throw new HyperliquidError("unavailable", "the CCTP chain read answered malformed");
  }
  return result;
};

/** Reviewed perps terms. All monetary fields are bigint micro-USDC. */
export type HyperliquidDepositQuote = {
  readonly owner: string;
  readonly network: string;
  readonly amount: bigint;
  readonly minimum: bigint;
  readonly maxFee: bigint;
  readonly netMinimum: bigint;
  readonly burnLimit: bigint;
  /** Median observed finalized burn-to-credit interval, not attestation time. */
  readonly expectedSeconds: number;
};

/** Keep the engine transaction id even when the submission outcome is unknown. */
export type HyperliquidFundingRequest = HyperliquidPendingAction & { readonly txId: string };

/** One approval or one burn; submission is never proof of arrival. */
export type HyperliquidDeposit =
  | {
      readonly kind: "approval-required";
      /** The exact-amount USDC approve for the TokenMessengerV2. */
      readonly approval: HyperliquidFundingRequest;
    }
  | {
      readonly kind: "deposit";
      /** The `depositForBurnWithHook` transaction. */
      readonly deposit: HyperliquidFundingRequest;
    };

/** What the Iris forward-fee endpoint contributes: flat fee + the burn's bps minimum. */
const feeRows = z.array(
  z.object({
    finalityThreshold: z.int(),
    minimumFee: z.int().check(z.minimum(0), z.maximum(9999)),
    forwardFee: z.object({ high: z.int().check(z.minimum(0)) }),
  }),
);

const ceil = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;
const fetchMaxFee = async (options: HyperliquidProviderOptions, amount: bigint) => {
  const body = await iris(options, "burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true");
  const rows = feeRows.parse(body).filter((row) => row.finalityThreshold === 1000);
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    throw unavailable();
  }
  const b = BigInt(row.minimumFee);
  const h = BigInt(row.forwardFee.high);
  return {
    b,
    h,
    maxFee: h + ceil(amount * b, 10_000n),
    floor: ceil((h + 1n) * 10_000n, 10_000n - b),
  };
};

/** The per-message burn limit for this route's USDC — `localMinter` → `burnLimitsPerMessage`. */
const readBurnLimit = async (
  client: PublicClient,
  messenger: string,
  usdc: string,
): Promise<bigint> => {
  const minterWord = await ethCallWord(client, messenger, SEL_LOCAL_MINTER);
  const minter = minterWord.slice(26);
  if (!minterWord.startsWith(`0x${"0".repeat(24)}`) || BigInt(minterWord) === 0n) {
    throw new HyperliquidError("unavailable", "the messenger answered no local minter");
  }
  return BigInt(await ethCallWord(client, `0x${minter}`, `${SEL_BURN_LIMIT}${word(usdc)}`));
};

/** `allowance(owner, spender)` on the route's USDC. */
const readAllowance = async (
  client: PublicClient,
  route: HyperliquidDepositInfo,
  owner: string,
): Promise<bigint> => {
  const data = `${SEL_ALLOWANCE}${word(owner)}${word(route.tokenMessenger)}`;
  const latest = BigInt(await ethCallWord(client, route.usdc, data));
  const finalized = BigInt(await ethCallWord(client, route.usdc, data, "finalized"));
  if (latest !== finalized) {
    throw unavailable();
  }
  return latest;
};

/** Testnet-only USDC funding into the group's own perps account. */
export type HyperliquidFund = {
  /** The CCTP route constants for the provider's network. */
  readonly depositInfo: HyperliquidDepositInfo;
  /**
   * Read-only Testnet perps quote. Unavailable without independent eligibility, timing and
   * deployment evidence.
   */
  readonly quoteDeposit: (
    group: HyperliquidGroup,
    amount: bigint,
  ) => Promise<HyperliquidDepositQuote>;
  /** Check the original burn id once. Unknown or incomplete links remain Pending. */
  readonly depositCredit: (group: HyperliquidGroup, txId: string) => Promise<HyperliquidCredit>;
  /**
   * Use the last matching quote. At zero allowance approve exactly once, then explicitly continue
   * after finality. Any other non-exact allowance or changed terms require review.
   */
  readonly deposit: (
    group: HyperliquidGroup,
    params: {
      readonly amount: bigint;
      readonly fee: EvmFee;
      /** Only perps is supported. */
      readonly dex?: "perps" | "spot";
    },
  ) => Promise<HyperliquidDeposit>;
};

/**
 * Internal seams `createHyperliquidProvider` returns next to the public surface — the
 * `AppsController`'s enable flow needs them; they are deliberately off the `apps` entry's exports.
 */
export type HyperliquidProviderInternals = {
  /**
   * The kernel-agent registry `trade` uses — the controller drives `refresh`, `markEnabled`,
   * `reset`, and sees `markRejected` latch rejections from the exchange path.
   */
  readonly agents: HyperliquidAgentRegistry;
  readonly resetFunding: () => void;
  /**
   * Owner-signed actions (approvals, transfers, withdrawals) — the request pipeline signs the typed
   * data; `{requestId, outcome}` lets the host show the approval prompt.
   */
  readonly userSigned: HyperliquidUserSigned;
};

export type HyperliquidProviderOptions = Pick<
  HyperliquidTransportOptions,
  "network" | "fetch" | "setTimer" | "now" | "timeoutMs"
> & {
  /** The wallet the kernel signs L1 actions for — `sessions(wallet)`. */
  readonly wallet: Wallet;
  /**
   * The group's `evm.bip44` account on the signature chain — the apps context's account seam;
   * absent on a reads-only provider, whose enable/sign paths throw `not-enabled` first.
   */
  readonly account?: ChainsApi["account"];
  /** Randomness for cloids — the engine's injected source. */
  readonly random: (length: number) => Uint8Array;
  /** Owner mismatches and other anomalies are reported here, never secrets. */
  readonly logger: EngineLogger;
  /**
   * The request pipeline user-signed actions and the CCTP deposit go through — absent on a
   * reads-only provider, whose `transfer`/`fund`/`userSigned` throw `not-enabled`.
   */
  readonly requests?: AppRequests;
  readonly transactions?: AppContext["transactions"];
  /**
   * The chain clients `deposit` reads allowance and the CCTP burn limit through — absent on a
   * reads-only provider.
   */
  readonly networks?: { readonly client: (network: string) => PublicClient };
  /**
   * The builder the AppsController confirmed for this group — `order` actions carry `builder: {b,
   * f}` only while this returns one; never above the confirmed maximum.
   */
  readonly builderFor?: (
    group: HyperliquidGroup,
  ) => { readonly address: string; readonly feeRateTenthsBps: number } | undefined;
  /** The injected WebSocket transport live views stream over — absent on reads-only rigs. */
  readonly socket?: HyperliquidSocket;
};

const preview = (price: string, size: string, szDecimals: number): HyperliquidQuotePreview => {
  const roundedSize = roundSize(size, szDecimals);
  return {
    price,
    size: roundedSize,
    notional: notional(price, roundedSize),
    meetsMinimum: meetsMinimum(price, roundedSize),
  };
};

const accountOf = (options: HyperliquidProviderOptions): ChainsApi["account"] => {
  if (options.account === undefined) {
    throw new HyperliquidError("not-enabled", "this provider has no account api");
  }
  return options.account;
};

const invalid = (): HyperliquidError =>
  new HyperliquidError(
    "invalid-input",
    "review the Testnet perps route, exact allowance and deposit terms again",
  );

const terms = async (
  options: HyperliquidProviderOptions,
  reader: FundingEvidence,
  owner: string,
  amount: bigint,
) => {
  const route = HYPERLIQUID_DEPOSIT.Testnet;
  const observed = options.now();
  const client = options.networks?.client(route.network);
  if (client === undefined) {
    throw unavailable();
  }
  const [chain, fees, burnLimit, evidence] = await Promise.all([
    client.transport.request({ method: "eth_chainId" }),
    fetchMaxFee(options, amount),
    readBurnLimit(client, route.tokenMessenger, route.usdc),
    routeTerms(reader, owner, options.now),
  ]);
  const minimum = reader.policyFloor > fees.floor ? reader.policyFloor : fees.floor;
  if (
    chain !== "0x66eee" ||
    amount < minimum ||
    amount > burnLimit ||
    amount > evidence.remaining
  ) {
    throw invalid();
  }
  const quote: HyperliquidDepositQuote = Object.freeze({
    owner,
    network: route.network,
    amount,
    minimum,
    maxFee: fees.maxFee,
    netMinimum: amount - fees.maxFee,
    burnLimit,
    expectedSeconds: evidence.expectedSeconds,
  });
  return {
    quote,
    client,
    b: fees.b,
    h: fees.h,
    remaining: evidence.remaining,
    observed: Math.min(observed, evidence.observedAt),
  };
};

type Terms = Awaited<ReturnType<typeof terms>>;
type Review = { terms?: Terms; busy?: boolean; approval?: string };
const keyOf = (group: HyperliquidGroup): string => `${group.walletId}/${group.groupIndex}`;
const asFundingError = (error: unknown): HyperliquidError =>
  error instanceof HyperliquidError ? error : unavailable();

const createFunding = (
  options: HyperliquidProviderOptions,
  config: InfoConfig,
  ownerOf: HyperliquidAgentRegistry["owner"],
): { fund: HyperliquidFund; resetFunding: () => void } => {
  const route = HYPERLIQUID_DEPOSIT[options.network];
  const { requests, transactions } = options;
  const reviews = new Map<string, Review>();
  let generation = 0;
  const requireRoute = (): void => {
    if (
      options.network !== "Testnet" ||
      route.tokenMessenger !== CCTP_MESSENGERS[421614] ||
      route.usdc !== CCTP_USDC[421614] ||
      route.forwarder !== CCTP_FORWARDERS[421614]
    ) {
      throw invalid();
    }
    if (options.wallet.getSnapshot().vault.status !== "unlocked") {
      throw unavailable();
    }
  };
  const current = (group: HyperliquidGroup, review: Review): void => {
    requireRoute();
    if (reviews.get(keyOf(group)) !== review) {
      throw invalid();
    }
  };
  const read = async (group: HyperliquidGroup, amount: bigint, review: Review): Promise<Terms> => {
    current(group, review);
    if (typeof amount !== "bigint" || amount <= 0n || amount > 1_000_000_000n) {
      throw invalid();
    }
    const reader = qualifiedFunding();
    if (reader === undefined) {
      throw unavailable();
    }
    const owner = await ownerOf(group);
    current(group, review);
    const next = await terms(options, reader, owner, amount);
    current(group, review);
    if (!fresh(next.observed, options.now())) {
      throw unavailable();
    }
    return next;
  };
  const check = async (
    group: HyperliquidGroup,
    review: Review,
    previous: Terms,
  ): Promise<bigint> => {
    const { quote } = previous;
    const next = await read(group, quote.amount, review);
    if (
      next.quote.owner !== quote.owner ||
      next.quote.minimum !== quote.minimum ||
      next.quote.burnLimit !== quote.burnLimit ||
      next.quote.expectedSeconds !== quote.expectedSeconds ||
      next.b !== previous.b ||
      next.h !== previous.h ||
      next.remaining !== previous.remaining
    ) {
      throw invalid();
    }
    const allowance = await readAllowance(next.client, route, quote.owner);
    current(group, review);
    if (transactions === undefined || !fresh(next.observed, options.now())) {
      throw unavailable();
    }
    // An unconfirmed send survives the review and the process. Never open a second one
    // against the same allowance, even when latest already shows its effect.
    for (const tx of transactions.pending(group, route.network)) {
      if (
        tx.intent?.hyperliquidDeposit !== undefined ||
        tx.intent?.approvals.some(
          (change) =>
            change.kind === "allowance" &&
            change.spender.toLowerCase() === route.tokenMessenger.toLowerCase() &&
            change.amount.asset.toLowerCase() === route.usdc.toLowerCase(),
        ) === true
      ) {
        throw unavailable();
      }
    }
    if (review.approval !== undefined) {
      const approval = transactions.byId(group, route.network, review.approval);
      if (approval?.state !== "confirmed" || approval.final !== true || allowance === 0n) {
        throw unavailable();
      }
    }
    if (allowance !== 0n && allowance !== quote.amount) {
      throw invalid();
    }
    return allowance;
  };
  const deposit: HyperliquidFund["deposit"] = async (
    { walletId, groupIndex },
    { amount, fee, dex },
  ) => {
    const group = { walletId, groupIndex };
    const key = keyOf(group);
    const review = reviews.get(key);
    if (
      review?.terms === undefined ||
      amount !== review.terms.quote.amount ||
      (dex !== undefined && dex !== "perps")
    ) {
      throw invalid();
    }
    // A zero ceiling is quotable but the wallet's CCTP recognizer requires a positive maxFee.
    if (review.busy === true || requests === undefined || review.terms.quote.maxFee === 0n) {
      throw unavailable();
    }
    const previous = review.terms;
    review.busy = true;
    try {
      const allowance = await check(group, review, previous);
      const approval = allowance === 0n;
      const account = { kind: "hd", walletId, groupIndex, template: "evm.bip44" } as const;
      const common = { account, network: route.network, amount, fee };
      let reference: string | undefined;
      let failure: HyperliquidError | undefined;
      let accepted = false;
      const pending = await requests.prepare({
        ...common,
        ...(approval
          ? { method: "evm-approve" as const, token: route.usdc, spender: route.tokenMessenger }
          : { method: "evm-cctp" as const, dex: "perps" as const, maxFee: previous.quote.maxFee }),
        appGuard: {
          prepared: (id, signer) => {
            current(group, review);
            if (signer.toLowerCase() !== previous.quote.owner) {
              throw invalid();
            }
            reference = id;
          },
          revalidate: async () => {
            try {
              if ((await check(group, review, previous)) !== allowance) {
                throw invalid();
              }
              return () => current(group, review);
            } catch (error) {
              failure = asFundingError(error);
              throw failure;
            }
          },
          accepted: () => {
            accepted = true;
          },
        },
      });
      if (reference === undefined || reviews.get(key) !== review) {
        requests.reject(pending.id);
        throw unavailable();
      }
      const txId = reference;
      const outcome = async (): Promise<{ kind: "ok" } | { kind: "unknown" }> => {
        try {
          const result = await requests.outcome(pending.id);
          if (!("family" in result) || result.id !== txId) {
            throw unavailable();
          }
          if (approval) {
            review.approval = txId;
          }
          return accepted ? { kind: "ok" } : { kind: "unknown" };
        } catch (error) {
          if (error instanceof RequestEndedError) {
            if (error.stage === "rejected" || error.stage === "expired") {
              throw new HyperliquidError("approval-rejected", `the request was ${error.stage}`);
            }
            if (error.signed && error.stage === "invalidated") {
              return { kind: "unknown" };
            }
          }
          throw failure ?? (reviews.get(key) === review ? unavailable() : invalid());
        } finally {
          review.busy = false;
          if (reviews.get(key) === review && (!approval || review.approval === undefined)) {
            reviews.delete(key);
          }
        }
      };
      const action = { requestId: pending.id, txId, outcome: outcome() };
      return approval
        ? { kind: "approval-required", approval: action }
        : { kind: "deposit", deposit: action };
    } catch (error) {
      review.busy = false;
      if (
        reviews.get(key) === review &&
        error instanceof HyperliquidError &&
        error.category === "invalid-input"
      ) {
        reviews.delete(key);
      }
      throw asFundingError(error);
    }
  };
  return {
    resetFunding: () => {
      generation++;
      reviews.clear();
    },
    fund: {
      depositInfo: route,
      quoteDeposit: async ({ walletId, groupIndex }, amount) => {
        const group = { walletId, groupIndex };
        const review: Review = {};
        const key = keyOf(group);
        reviews.set(key, review);
        try {
          review.terms = await read(group, amount, review);
          return review.terms.quote;
        } catch (error) {
          if (reviews.get(key) === review) {
            reviews.delete(key);
          }
          throw asFundingError(error);
        }
      },
      deposit,
      depositCredit: async ({ walletId, groupIndex }, txId) => {
        requireRoute();
        const epoch = generation;
        if (transactions === undefined) {
          throw unavailable();
        }
        if (typeof txId !== "string") {
          throw invalid();
        }
        const group = { walletId, groupIndex };
        const tx = transactions.byId(group, route.network, txId);
        if (tx?.intent?.hyperliquidDeposit === undefined) {
          throw invalid();
        }
        const owner = await ownerOf(group).catch((error: unknown) => {
          throw asFundingError(error);
        });
        if (owner !== tx.evm?.from.toLowerCase() || epoch !== generation) {
          throw invalid();
        }
        const reader = qualifiedFunding();
        if (reader === undefined) {
          return { status: HyperliquidCreditStatus.Pending };
        }
        const result = await depositCredit(options, config, reader, owner, tx);
        requireRoute();
        if (epoch !== generation) {
          throw unavailable();
        }
        const latest = transactions.byId(group, route.network, txId);
        if (
          latest?.hash !== tx.hash ||
          latest?.state === "failed" ||
          latest?.state === "replaced"
        ) {
          return { status: HyperliquidCreditStatus.Pending };
        }
        return result;
      },
    },
  };
};

export function createHyperliquidProvider(
  options: HyperliquidProviderOptions,
): Omit<HyperliquidProvider, "approveBuilder"> & HyperliquidProviderInternals {
  const clock = createHyperliquidClock(options.now);
  const transport = createHyperliquidTransport({ ...options, clock });
  const config = { transport };
  const markets = createHyperliquidMarkets(config);
  const account = createHyperliquidAccount(config);
  const evmAddress = async (group: HyperliquidGroup): Promise<string> => {
    const derived = await accountOf(options)({
      walletId: group.walletId,
      groupIndex: group.groupIndex,
      template: "evm.bip44",
      network: HYPERLIQUID_DEPOSIT[options.network].network,
    });
    if (!("address" in derived)) {
      throw new HyperliquidError("unavailable", "the group has no EVM address");
    }
    return derived.address.toLowerCase();
  };
  const agents = createHyperliquidAgentRegistry({
    /* Deferred so a provider built for reads only does not need a live wallet object — the
       first agent or signing call resolves it. */
    agents: {
      list: async () => sessions(options.wallet).list(),
    },
    evmAddress,
    network: options.network,
    now: options.now,
    logger: options.logger,
  });
  const actions = createHyperliquidActions({
    markets,
    random: options.random,
    now: options.now,
  });
  const { requests } = options;
  const userSigned = createHyperliquidUserSigned({
    requests: requests ?? {
      prepare: () => {
        throw new HyperliquidError("not-enabled", "this provider has no request pipeline");
      },
      outcome: () => {
        throw new HyperliquidError("not-enabled", "this provider has no request pipeline");
      },
      reject: () => undefined,
    },
    transport,
    clock,
    markets,
    account,
    ownerOf: async (group) => agents.owner(group),
    network: options.network,
    now: options.now,
  });
  const exchange = createHyperliquidExchange({
    wallet: options.wallet,
    transport,
    clock,
    markets,
    account,
    registry: agents,
    now: options.now,
    setTimer: options.setTimer,
  });
  return {
    markets,
    account,
    quote: {
      limit: ({ price, size, side, szDecimals, market }) =>
        preview(limitPrice(price, side, szDecimals, market), size, szDecimals),
      market: ({ reference, size, side, slippageBps, szDecimals, market }) =>
        preview(slippagePrice(reference, side, slippageBps, szDecimals, market), size, szDecimals),
    },
    clock,
    trade: createHyperliquidTrade({
      actions,
      exchange,
      account,
      registry: agents,
      ...(options.builderFor === undefined ? {} : { builderFor: options.builderFor }),
    }),
    agents,
    reopen: async (group, verify) => {
      /* The registry already enforces owner-verified, enabled, unexpired — the kernel re-checks
         the rest: app lock on, limits intact, the factor verified against the recorded budget. */
      const agent = agents.require(group);
      try {
        await sessions(options.wallet).open(agent.address, verify);
      } catch (error) {
        const mapped = error instanceof WalletError ? SESSION_ERRORS[error.code] : undefined;
        throw new HyperliquidError(...(mapped ?? (["unavailable", "open failed"] as const)), error);
      }
    },
    userSigned,
    ...(options.socket === undefined
      ? {}
      : {
          live: createHyperliquidLive({
            socket: options.socket,
            transport,
            ownerOf: async (group) => agents.owner(group),
            now: options.now,
            setTimer: options.setTimer,
            random: options.random,
            wallet: options.wallet,
            sighted: exchange.sighted,
          }),
        }),
    transfer: {
      toSpot: async (group, amount) =>
        userSigned.usdClassTransfer(group, { amount, toPerp: false }),
      toPerp: async (group, amount) => userSigned.usdClassTransfer(group, { amount, toPerp: true }),
      usdSend: async (group, params) => userSigned.usdSend(group, params),
      spotSend: async (group, params) => userSigned.spotSend(group, params),
      withdraw: async (group, params) => userSigned.withdraw(group, params),
    },
    ...createFunding(options, config, evmAddress),
  };
}

import type { PublicClient } from "viem";

import type { VerifyFactor, Wallet } from "@qntx/wallet";
import type { ChainsApi } from "@qntx/wallet/chains";
import { sessions } from "@qntx/wallet/sessions";

import type { AppRequests, AppStorage, EngineLogger, EvmFee } from "../spi.ts";
import { createHyperliquidAccount } from "./account.ts";
import type { HyperliquidAccount } from "./account.ts";
import { createHyperliquidActions } from "./actions.ts";
import { createHyperliquidAgentRegistry } from "./agents.ts";
import type { HyperliquidAgentRegistry, HyperliquidGroup } from "./agents.ts";
import { createHyperliquidClock } from "./clock.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import { createHyperliquidExchange } from "./exchange.ts";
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
import {
  accountRef,
  invalid,
  isNonNegInt,
  isRecord,
  networks,
  sessionError,
  trackPending,
  unavailable,
} from "./wire.ts";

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

/**
 * The CCTP deposit: a `depositForBurnWithHook` on this chain's TokenMessengerV2 burns USDC and
 * Circle's CctpForwarder on HyperEVM (destination domain 19) mints it into the Hyperliquid account
 * — the legacy Bridge2 route is deprecated (docs §Deposits; research §H-1). Sources:
 *
 * - TokenMessengerV2 — https://developers.circle.com/cctp/references/contract-addresses
 * - USDC — https://developers.circle.com/stablecoins/usdc-contract-addresses
 * - CctpForwarder — https://developers.circle.com/cctp/references/hypercore-contract-addresses
 */
export type HyperliquidDepositInfo = {
  /** The CCTP TokenMessengerV2 the deposit burns USDC through. */
  readonly tokenMessenger: string;
  /** The USDC contract the deposit spends. */
  readonly usdc: string;
  /** Circle's CctpForwarder on HyperEVM — mint recipient and destination caller. */
  readonly forwarder: string;
  /** The signature chain, CAIP-2. */
  readonly network: string;
  /** The Hyperliquid CCTP destination domain. */
  readonly destinationDomain: number;
  /** The confirmed-finality threshold the deposit requests (Circle's Fast Transfer 1000). */
  readonly minFinalityThreshold: number;
  /** The hook's dex selector for the account the deposit funds. */
  readonly dex: "perps" | "spot";
};

export const HYPERLIQUID_DEPOSIT: Record<"Mainnet" | "Testnet", HyperliquidDepositInfo> = {
  Mainnet: networks.Mainnet.deposit,
  Testnet: networks.Testnet.deposit,
};

/** The eth_call selectors the deposit reads: localMinter(), burnLimitsPerMessage, allowance. */
const SEL_LOCAL_MINTER = "0xcb75c11c";
const SEL_BURN_LIMIT = "0xa56ec632";
const SEL_ALLOWANCE = "0xdd62ed3e";

const ethCallWord = async (client: PublicClient, to: string, data: string): Promise<string> => {
  const result: unknown = await client.transport.request({
    method: "eth_call",
    params: [{ to, data }, "latest"],
  });
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(result)) {
    unavailable("malformed CCTP read");
  }
  return result;
};

const word = (v: string): string => v.slice(2).toLowerCase().padStart(64, "0");

/**
 * The two-call CCTP deposit flow. When the messenger's USDC allowance is short, only the
 * exact-amount approve opens — the deposit call cannot be prepared yet (`eth_estimateGas` would
 * revert on-chain while the approval is unmined), so the host approves it and calls `deposit` again
 * once the approval confirmed; the re-read allowance then covers the amount and only the burn
 * request opens.
 */
export type HyperliquidDeposit =
  | {
      readonly kind: "approval-required";
      /** The exact-amount USDC approve for the TokenMessengerV2. */
      readonly approval: HyperliquidPendingAction;
    }
  | {
      readonly kind: "deposit";
      /** The `depositForBurnWithHook` transaction. */
      readonly deposit: HyperliquidPendingAction;
    };

/** What the Iris forward-fee endpoint contributes: flat fee + the burn's bps minimum. */
const fetchMaxFee = async (
  fetcher: typeof globalThis.fetch,
  url: string,
  amount: bigint,
): Promise<bigint> => {
  let body: unknown;
  try {
    const res = await fetcher(url);
    body = res.ok ? await res.json() : undefined;
  } catch {
    body = undefined;
  }
  if (Array.isArray(body)) {
    for (const row of body) {
      if (isRecord(row) && row["finalityThreshold"] === 1000) {
        const { minimumFee, forwardFee } = row;
        if (isNonNegInt(minimumFee) && isRecord(forwardFee) && isNonNegInt(forwardFee["high"])) {
          return BigInt(forwardFee["high"]) + (amount * BigInt(minimumFee) + 9999n) / 10_000n;
        }
        break;
      }
    }
  }
  return unavailable("malformed Circle fee");
};

export type HyperliquidFund = {
  /** The CCTP route constants for the provider's network. */
  readonly depositInfo: HyperliquidDepositInfo;
  /**
   * Fund the Hyperliquid account from the group's Arbitrum USDC through Circle's CCTP: an
   * exact-amount `approve` to the TokenMessengerV2 when the allowance is short, then a
   * `depositForBurnWithHook` routed to the CctpForwarder (domain 19, finality 1000). `amount` is
   * USDC base units (6 decimals); it must exceed the Circle fee and fit the per-message burn limit.
   * Both request outcomes are reported.
   */
  readonly deposit: (
    group: HyperliquidGroup,
    params: {
      readonly amount: bigint;
      readonly fee: EvmFee;
      /** Which Hyperliquid account the deposit funds — `depositInfo.dex` when omitted. */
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
  /**
   * Owner-signed actions (approvals, transfers, withdrawals) — the request pipeline signs the typed
   * data; `{requestId, outcome}` lets the host show the approval prompt.
   */
  readonly userSigned: HyperliquidUserSigned;
  /** End in-flight exchange sessions and late observers on lock. */
  readonly reset: () => void;
  /** Permanently close the exchange session and clear listeners. */
  readonly close: () => void;
};

export type HyperliquidProviderOptions = Pick<
  HyperliquidTransportOptions,
  "network" | "fetch" | "setTimer" | "now" | "timeoutMs"
> & {
  /** The wallet the kernel signs L1 actions for — `sessions(wallet)`. */
  readonly wallet: Wallet;
  /** Optional encrypted app storage for crash-recoverable pending order records. */
  readonly storage?: AppStorage;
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

function readOnly(): never {
  throw new HyperliquidError("not-enabled", "read-only provider");
}

export function createHyperliquidProvider(
  options: HyperliquidProviderOptions,
): Omit<HyperliquidProvider, "approveBuilder"> & HyperliquidProviderInternals {
  const clock = createHyperliquidClock(options.now);
  const transport = createHyperliquidTransport({ ...options, clock });
  const { network, now, wallet, requests, socket } = options;
  const { deposit: route, fees } = networks[network];
  const config = { transport };
  const markets = createHyperliquidMarkets(config);
  const account = createHyperliquidAccount(config);
  const agents = createHyperliquidAgentRegistry({
    /* Deferred so a provider built for reads only does not need a live wallet object — the
       first agent or signing call resolves it. */
    agents: {
      list: async () => sessions(wallet).list(),
    },
    evmAddress: async ({ walletId, groupIndex }) => {
      // The chain lookup is an exact request, not the signing account ref (no `kind`).
      const account = await (options.account ?? readOnly)({
        walletId,
        groupIndex,
        template: "evm.bip44",
        network: route.network,
      });
      return "address" in account ? account.address : unavailable("no EVM address");
    },
    network,
    now,
    logger: options.logger,
  });
  const ownerOf = agents.owner;
  const signing = { ...options, transport, clock, markets, ownerOf };
  const actions = createHyperliquidActions(signing);
  const userSigned = createHyperliquidUserSigned({
    ...signing,
    requests: requests ?? { prepare: readOnly, outcome: readOnly, reject: readOnly },
  });
  const exchange = createHyperliquidExchange({
    ...signing,
    registry: agents,
    network,
    storage: options.storage,
    coin: actions.coin,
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
      builderFor: options.builderFor,
    }),
    agents,
    reset: exchange.reset,
    close: exchange.close,
    reopen: async (group, verify) => {
      /* The registry already enforces owner-verified, enabled, unexpired — the kernel re-checks
         the rest: app lock on, limits intact, the factor verified against the recorded budget. */
      const agent = agents.require(group);
      try {
        await sessions(wallet).open(agent.address, verify);
      } catch (error) {
        throw sessionError(error);
      }
    },
    userSigned,
    ...(socket && {
      live: createHyperliquidLive({
        ...signing,
        socket,
        sighted: exchange.sighted,
      }),
    }),
    transfer: {
      toSpot: async (group, amount) =>
        userSigned.usdClassTransfer(group, { amount, toPerp: false }),
      toPerp: async (group, amount) => userSigned.usdClassTransfer(group, { amount, toPerp: true }),
      usdSend: userSigned.usdSend,
      spotSend: userSigned.spotSend,
      withdraw: userSigned.withdraw,
    },
    fund: {
      depositInfo: route,
      deposit: async (group, { amount, fee, dex }) => {
        if (requests === undefined || options.networks === undefined) {
          readOnly();
        }
        const { network, tokenMessenger: spender, usdc: token } = route;
        const client = options.networks.client(network);
        const owner = await ownerOf(group);
        /* The Circle fee bound is read before any request is opened: a deposit it would
           consume, or a fee answer we cannot parse, is refused with no prompt shown. */
        const maxFee = await fetchMaxFee(options.fetch, fees, amount);
        if (amount <= maxFee) {
          invalid("deposit must exceed fee");
        }
        // The minter address is the low 20 bytes of the checked 32-byte ABI word.
        const minter = await ethCallWord(client, spender, SEL_LOCAL_MINTER);
        const limit = BigInt(
          await ethCallWord(client, `0x${minter.slice(26)}`, SEL_BURN_LIMIT + word(token)),
        );
        if (amount > limit) {
          invalid("deposit above burn limit");
        }
        const common = { account: accountRef(group), network, amount, fee };
        /* An exact-amount approve only when the allowance is short — the pipeline itself
           refuses an overwrite of a nonzero allowance, so the read must come first. The deposit
           request is not prepared here: its estimateGas reverts on a real chain while the
           approval is unmined. The host calls `deposit` again after the approval confirmed. */
        const allowance = BigInt(
          await ethCallWord(client, token, SEL_ALLOWANCE + word(owner) + word(spender)),
        );
        const approve = allowance < amount;
        const pending = await requests.prepare(
          approve
            ? { ...common, method: "evm-approve", token, spender }
            : { ...common, method: "evm-cctp", dex: dex ?? route.dex, maxFee },
        );
        const action = trackPending(requests, pending, (result) => {
          if (!("family" in result)) {
            unavailable("missing transaction");
          }
          return { kind: "ok" };
        });
        return approve
          ? { kind: "approval-required", approval: action }
          : { kind: "deposit", deposit: action };
      },
    },
  };
}

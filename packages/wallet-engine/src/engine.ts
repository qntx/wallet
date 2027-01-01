/**
 * Composition root: wires the Wallet's lock state to the SparkController's lifecycle. Unlocked →
 * open the EngineStore and start every declared account; locked → abort event loops, close every
 * client, close the store and reset account state. Transitions are serialized on one promise chain,
 * so an unlock→lock flip can never overlap a still-opening store.
 */
import { base58 } from "@scure/base";
import { createStore } from "zustand/vanilla";

import type { Event } from "@qntx/nostr";
import type { LightningInvoice } from "@qntx/spark";
import { WalletError } from "@qntx/wallet";
import type { KeysApi, Wallet, HardwareDevice } from "@qntx/wallet";
import { ChainError } from "@qntx/wallet-chains";
import { bitcoinAddressFromXpub, bitcoinPubkeyFromXpub } from "@qntx/wallet-chains/bitcoin";
import { checksumEvmAddress, isEvmAddress } from "@qntx/wallet-chains/evm";
import { isSolanaAddress } from "@qntx/wallet-chains/solana";
import type { DeviceIo, LedgerDescriptorSource } from "@qntx/wallet/hardware";
import { nostr } from "@qntx/wallet/nostr";
import { sessions } from "@qntx/wallet/sessions";

import { AccountTreeController } from "./accounts/controller.ts";
import { WatchController } from "./accounts/watch.ts";
import type { WatchAccount } from "./accounts/watch.ts";
import { AddressBookController } from "./addresses/controller.ts";
import { ApprovalsController } from "./approvals/controller.ts";
import { AssetsController } from "./assets/controller.ts";
import type { AccountBalances } from "./assets/controller.ts";
import { BackupController } from "./backup/controller.ts";
import type { CloudStore } from "./backup/port.ts";
import { dappLanes } from "./chains/dapp-lanes.ts";
import { SolanaChainAdapter } from "./chains/solana.ts";
import { BITCOIN_CHAIN_IDS, BitcoinWalletHandler } from "./connect/bitcoin.ts";
import { ConnectionController } from "./connect/controller.ts";
import type { ConnectionAdmission } from "./connect/controller.ts";
import { Eip1193Handler } from "./connect/eip1193.ts";
import { Nip07Handler } from "./connect/nip07.ts";
import { operationStores } from "./connect/operations.ts";
import { SolanaWalletHandler, SOLANA_CHAIN_IDS } from "./connect/solana.ts";
import { TronWalletHandler } from "./connect/tron.ts";
import { WeblnHandler } from "./connect/webln.ts";
import type { EngineLogger } from "./events.ts";
import { gatewayFetch, gatewaySession } from "./gateway/client.ts";
import { tokenAssetId } from "./gateway/contract/index.ts";
import type { PushFamily } from "./gateway/contract/push.ts";
import { MAX_JUPITER_FEE_BPS, MAX_ZEROX_FEE_BPS } from "./gateway/contract/quotes.ts";
import { HistoryController } from "./history/controller.ts";
import type { HostController, ReadonlyStore } from "./host.ts";
import { lidoPosition } from "./lido/index.ts";
import type { LidoPosition } from "./lido/index.ts";
import { MetaSyncController } from "./meta/controller.ts";
import type { MetaSyncConfig } from "./meta/controller.ts";
import { lookupName, resolveName } from "./names/index.ts";
import type { NameResolution } from "./names/index.ts";
import { NetworkController } from "./networks/controller.ts";
import { networkById } from "./networks/registry.ts";
import { NftController } from "./nfts/controller.ts";
import { NotificationsController } from "./notifications/controller.ts";
import type { PushKeyStore } from "./notifications/controller.ts";
import { parsePayment } from "./payments/parse.ts";
import type { PaymentParse } from "./payments/parse.ts";
import { withdrawLnurl } from "./payments/pay.ts";
import type { WithdrawLnurlParams } from "./payments/pay.ts";
import { resolvePayment } from "./payments/resolve.ts";
import { transferPrefill } from "./payments/transfer.ts";
import type { TransferOptions, TransferPrefill } from "./payments/transfer.ts";
import type { TransferRequest } from "./payments/uri/types.ts";
import { prepareZap } from "./payments/zap.ts";
import type { PrepareZapParams, PreparedZap } from "./payments/zap.ts";
import { PhishingController } from "./phishing/controller.ts";
import { PricesController } from "./prices/controller.ts";
import { groupHoldings, heldAssets } from "./prices/holdings.ts";
import type { Holding } from "./prices/holdings.ts";
import { valueHoldings } from "./prices/valuation.ts";
import type { Valuation } from "./prices/valuation.ts";
import { RequestController } from "./requests/controller.ts";
import { gatewayRiskScan } from "./requests/risk-scan-gateway.ts";
import { knownAddresses } from "./requests/risk.ts";
import { SignersController } from "./signers/controller.ts";
import { SparkControllerError } from "./spark/errors.ts";
import type { SparkFacade } from "./spark/facade.ts";
import { SPARK_L1_NETWORK } from "./spark/l1.ts";
import type { SparkModule } from "./spark/module.ts";
import { unsupportedSpark } from "./spark/unsupported.ts";
import { stakePositions, stakeValidators } from "./staking/index.ts";
import type { StakePosition, StakeValidator } from "./staking/index.ts";
import type { EngineStore, PublicStore } from "./store/port.ts";
import type { AcrossBridgeQuote, AcrossBridgeStatus } from "./swaps/bridge.ts";
import type { SwapQuote } from "./swaps/index.ts";
import type { JupiterFeeConfig } from "./swaps/jupiter.ts";
import {
  fetchBridgeQuote,
  fetchBridgeStatus,
  fetchJupiterQuote,
  fetchSwapQuote,
} from "./swaps/quote.ts";
import type { ZeroExFeeConfig } from "./swaps/zerox.ts";
import { ownBitcoinTxids } from "./transactions/bitcoin.ts";
import { TransactionController } from "./transactions/controller.ts";
import type { EvmQuoteTerms } from "./transactions/evm.ts";
import { accountAddress } from "./transactions/route.ts";
import type { AccountRef, BroadcastChannel, DelegationStatus } from "./transactions/route.ts";
import { assertFreshJupiterQuote, quoteSolanaSwap } from "./transactions/solana.ts";
import { fetchLidoYield, readSolanaInflation, solanaValidatorApy } from "./yields/index.ts";

export type EngineOptions = {
  readonly wallet: Wallet;
  /**
   * Verifies events the engine checks itself (external-signer zap requests, relay metadata
   * documents). Required, with no default: `@qntx/nostr`'s own `verifyEvent` is bound to the
   * pure-JS noble backend — pass the host's native verifier, the same one given to the wallet.
   */
  readonly verifyEvent: (event: Event) => boolean;
  /**
   * The Spark module from `@qntx/wallet-engine/spark`; absent → lightning, spark and lnurl inputs
   * parse as unsupported, every Spark request method is refused at prepare, WebLN reports 4200, and
   * nothing Spark persisted is read, written or deleted.
   */
  readonly spark?: SparkModule;
  readonly fetch: typeof globalThis.fetch;
  readonly random: (length: number) => Uint8Array;
  readonly now: () => number;
  readonly logger: EngineLogger;
  readonly openStore: () => Promise<EngineStore>;
  /** The host surfaces a call bundle's status page — `wallet_showCallsStatus` triggers it. */
  readonly showCallsStatus: (request: {
    readonly origin: string;
    readonly txIds: ReadonlyArray<string>;
  }) => void;
  /**
   * Non-secret device data (the phishing list, the origins the user trusts), available while the
   * wallet is locked: a page can be opened before the first unlock.
   */
  readonly publicStore: PublicStore;
  /** Cloud file transport for the backup controller; absent → `unavailable`. */
  readonly cloud?: CloudStore;
  /**
   * Host endpoints per network (CAIP-2), ordered by preference, per family: EVM and Solana JSON-RPC
   * URLs, the Esplora base URL for Bitcoin, full-node HTTP base URLs for TRON.
   */
  readonly rpc?: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * The wallet gateway: tried first for the networks it serves (read at each unlock) unless a
   * network has custom endpoints. The engine draws per-session, per-scope client ids — sent only to
   * the gateway's origin — so requests cannot be joined across families or installs.
   */
  readonly gateway?: {
    readonly url: string;
    /**
     * CAIP-2 networks the gateway may be asked about. Absent → every network the gateway reports;
     * present → the gateway is used only for these: no request naming another network is sent to
     * it, and features on another network behave as without a gateway. `[]` means no network
     * (routes that name none keep working).
     */
    readonly networks?: ReadonlyArray<string>;
    /**
     * Opt in to the gateway's transaction risk scan: every scannable transaction request discloses
     * its minimum public content (the transaction kind, the parties and the call data or wire bytes
     * — never the nonce, gas, fees or any identifier) to the scan service, under the family scope's
     * client id. The verdict is add-only: it can add findings, never remove or gate.
     */
    readonly riskScan?: boolean;
  };
  /**
   * Read at prepare: the broadcast channel an `eip155:1` request naming no channel uses, dApp and
   * WalletConnect transactions included. Absent means `public`; it never applies off mainnet.
   */
  readonly defaultBroadcast?: () => BroadcastChannel;
  /** Automatic owns connections while unlocked. Manual requires an exclusive host claim. */
  readonly connectionAdmission?: ConnectionAdmission;
  /** Development builds: also accept `http://localhost` as a dApp origin. */
  readonly allowLocalhostOrigins?: boolean;
  /**
   * Non-production builds only: permit Jupiter swaps on the approved Solana devnet CAIP-2 cluster.
   * Defaults to `false`; release builds keep Jupiter mainnet-only.
   */
  readonly allowNonProdJupiter?: boolean;
  /**
   * The host's Jupiter platform fee: `bps` 1..1000 of the sell amount or of the route output, paid
   * into `owner`'s associated token account of the sell or buy mint — the first one that exists on
   * chain; when neither exists the swap is quoted and signed without a fee. Absent → a fee-bearing
   * Jupiter swap is refused.
   */
  readonly jupiterFee?: JupiterFeeConfig;
  /**
   * The host's 0x integrator fee: `bps` 1..1000 encoded into the swap's Settler actions as a ppm
   * share of the sell or buy token, paid to `recipient`. The engine sends both to the gateway,
   * which forwards them to 0x, and binds the quoted and the signed calldata to them — a quote whose
   * fee is missing, different or not the configured one is refused. Absent → a fee-bearing 0x swap
   * is refused.
   */
  readonly zeroxFee?: ZeroExFeeConfig;
  /**
   * Injected one-shot timer with `setTimeout` semantics (each call runs `fn` at most once); polling
   * loops re-arm it after every run. Defaults to setTimeout.
   */
  readonly setTimer?: (ms: number, fn: () => void) => () => void;
  /** Kind-30078 wallet-metadata sync; absent → no wallet metadata is synced. */
  readonly metaSync?: MetaSyncConfig;
  /**
   * Where the notification extension reads payload keys (iOS App Group keychain, Android app
   * storage). Absent → the extension cannot decrypt and shows the generic text; in-app
   * `notifications.receive` still works.
   */
  readonly pushKeys?: PushKeyStore;
  /**
   * The host's transport for a paired hardware device (Ledger APDUs, a Keystone QR channel). Absent
   * → hardware wallets cannot sign, verify addresses or fetch accounts here.
   */
  readonly deviceIo?: (device: HardwareDevice) => DeviceIo;
  /**
   * Ledger clear-signing descriptor source. The default queries Ledger's public CAL for the token
   * contract of an ERC-20 transfer/approve — that reveals the contract address and chain to Ledger.
   * Pass a bundle source to stay offline, or `async () => undefined` to disable descriptor use.
   */
  readonly ledgerDescriptors?: LedgerDescriptorSource;
};

export type { DeepReadonly, HostController, ReadonlyStore } from "./host.ts";

export type EngineStatus = {
  readonly status: "stopped" | "starting" | "started";
};

export type WalletEngine = {
  /** The engine's start state; `history` and `addressBook` are usable once it is `started`. */
  readonly status: ReadonlyStore<EngineStatus>;
  readonly networks: HostController<
    NetworkController,
    | "endpoints"
    | "info"
    | "enabled"
    | "client"
    | "independentClient"
    | "solanaRpc"
    | "esplora"
    | "addRpc"
    | "setEnabled"
    | "removeRpc"
  >;
  readonly assets: HostController<
    AssetsController,
    | "setVisible"
    | "refresh"
    | "refreshBitcoinGroup"
    | "isTracked"
    | "tokenMetadata"
    | "addToken"
    | "setTokenHidden"
  >;
  /** Spot prices of the held assets — display-only; nothing that builds or signs reads them. */
  readonly prices: HostController<
    PricesController,
    "setVisible" | "setCurrency" | "refresh" | "history"
  >;
  /**
   * Fiat valuation of the balances already in state, at the current quotes — exact decimals,
   * display-only. `group` covers the group's EVM and Solana addresses on every enabled network, its
   * Bitcoin accounts and its Spark balance; it reads no chain.
   */
  readonly portfolio: {
    readonly group: (group: {
      readonly walletId: string;
      readonly groupIndex: number;
    }) => Promise<Valuation>;
  };
  /** Tracked transactions and coin control; every send, replacement and dApp signature is a request. */
  readonly transactions: HostController<
    TransactionController,
    "txById" | "nextReceiveAddress" | "setUtxosFrozen" | "frozenUtxos" | "bitcoinFeeRates"
  >;
  readonly requests: HostController<
    RequestController,
    | "prepare"
    | "approve"
    | "reject"
    | "outcome"
    | "signLog"
    | "clearSignLog"
    | "quoteMaxSend"
    | "checkpoint"
  >;
  /**
   * External signers: at most one card/hardware operation at a time, its progress in `active`.
   * Every engine signature runs through its `apis` — the request's wallet custody decides whether
   * the vault signs directly or the signer runs first.
   */
  readonly signers: HostController<
    SignersController,
    "apis" | "cancel" | "verifyAddress" | "fetchAccounts"
  >;
  readonly addressBook: HostController<
    AddressBookController,
    "add" | "rename" | "setNote" | "remove"
  >;
  readonly history: HostController<HistoryController, "load" | "loadMore">;
  /**
   * The approvals inventory: loaded per account+network, every row corroborated on chain.
   * `exposure(key)` values the rows' exposure at current quotes — display-only.
   */
  readonly approvals: HostController<
    ApprovalsController,
    "load" | "unload" | "refresh" | "setVisible" | "revoke" | "revokeBatch"
  > & { readonly exposure: (key: string) => Valuation };
  /** NFT inventory — display-only gateway data; transfers go through requests. */
  readonly nfts: HostController<
    NftController,
    | "setVisible"
    | "load"
    | "loadMore"
    | "refresh"
    | "detail"
    | "collection"
    | "floor"
    | "setHidden"
    | "inscriptions"
  >;
  readonly notifications: HostController<
    NotificationsController,
    "setToken" | "enable" | "disable" | "receive"
  >;
  /** DApp sessions; `checkOrigin` and `invalidateOrigin` are what `createBrowserBridge` needs. */
  readonly connections: HostController<
    ConnectionController,
    | "admit"
    | "withdraw"
    | "checkOrigin"
    | "invalidateOrigin"
    | "session"
    | "pending"
    | "sessionAccounts"
    | "previewAccounts"
    | "previewConnection"
    | "nostrIdentity"
    | "isEnabled"
    | "approveConnection"
    | "rejectConnection"
    | "revoke"
    | "setCurrentNetwork"
    | "setTronNetwork"
    | "activeIdentity"
    | "setActiveIdentity"
    | "nostrPolicy"
    | "lightningPolicy"
    | "establishWalletConnect"
    | "authorize"
    | "touch"
  >;
  readonly eip1193: Pick<Eip1193Handler, "handle" | "subscribe">;
  readonly nip07: Pick<Nip07Handler, "handle">;
  readonly webln: Pick<WeblnHandler, "handle">;
  readonly solanaWallet: Pick<SolanaWalletHandler, "handle" | "subscribe">;
  readonly bitcoinWallet: Pick<BitcoinWalletHandler, "handle" | "subscribe">;
  readonly tronWallet: Pick<TronWalletHandler, "handle" | "subscribe">;
  /** The phishing list: lifecycle is independent of the lock state. */
  readonly phishing: HostController<PhishingController, "check" | "sync" | "trust" | "untrust">;
  /** Read and receive surface; every payment goes through `requests`. */
  readonly spark: SparkFacade;
  readonly accounts: HostController<
    AccountTreeController,
    | "imported"
    | "addGroup"
    | "addGroups"
    | "renameWallet"
    | "renameGroup"
    | "setHidden"
    | "onSelectedGroup"
    | "select"
    | "bind"
    | "unbind"
    | "bindingOf"
    | "discoverSpark"
    | "discoverGroups"
    | "refreshTotals"
  >;
  readonly watch: {
    readonly add: (input: {
      readonly family: "evm" | "solana" | "bitcoin" | "tron";
      readonly address: string;
      readonly name?: string;
      readonly qr?: {
        readonly fingerprint: string;
        readonly path: string;
        readonly xpub?: string;
      };
    }) => Promise<WatchAccount>;
    readonly rename: (id: string, name: string) => Promise<void>;
    readonly remove: (id: string) => Promise<void>;
    readonly list: () => ReadonlyArray<WatchAccount>;
    readonly assets: (id: string, network: string) => Promise<AccountBalances>;
  };
  readonly metaSync: HostController<MetaSyncController, "sync">;
  readonly backup: HostController<
    BackupController,
    "enable" | "disable" | "sync" | "list" | "restore"
  >;
  readonly zaps: {
    readonly prepare: (params: PrepareZapParams) => Promise<PreparedZap>;
  };
  readonly names: {
    /** Forward-resolves a name for a send on `network`; throws when it cannot resolve safely. */
    readonly resolve: (name: string, network: string) => Promise<NameResolution>;
    /** The verified primary name for `address` on `network`, if one exists. */
    readonly lookup: (address: string, network: string) => Promise<NameResolution | undefined>;
  };
  /** The account's EIP-7702 delegation state on `network`. */
  readonly delegation: (account: AccountRef, network: string) => Promise<DelegationStatus>;
  /**
   * A gateway Across bridge quote — display-only; `undefined` when the route has no liquidity.
   * `approval` binds the source SpokePool. Confirm one separate approval at a time and re-quote;
   * combined approvals run inside `evm-bridge`. `status` reads the Across deposit-status API.
   */
  readonly bridges: {
    readonly quote: (params: {
      readonly account: AccountRef;
      readonly network: string;
      readonly destinationNetwork: string;
      readonly inputToken: string;
      readonly outputToken: string;
      readonly amount: bigint;
      /** Highest relay fee accepted, in basis points of the input amount. */
      readonly maxFeeBps: number;
    }) => Promise<AcrossBridgeQuote | undefined>;
    readonly status: (params: {
      readonly network: string;
      readonly txHash: string;
    }) => Promise<AcrossBridgeStatus>;
  };
  /** Imported single private keys held in the vault — passthrough to `wallet.keys`. */
  readonly keys: KeysApi;
  /**
   * A gateway swap quote (0x on EVM, Jupiter on Solana) bound to the request's tokens, amount and
   * slippage; `undefined` when the quote has no liquidity. A 0x quote includes the verified
   * AllowanceHolder `approval` and per-leg `networkFees`. Jupiter quotes include one estimated
   * network fee in lamports from unsigned simulation, without opening a request. Unavailable
   * pricing is `unsupported`; an invalid build or failed simulation is `invalid-request`.
   */
  readonly swaps: {
    readonly quote: (params: {
      readonly account: AccountRef;
      readonly network: string;
      readonly sell: string;
      readonly buy: string;
      readonly amount: bigint;
      readonly slippageBps: number;
    }) => Promise<SwapQuote | undefined>;
  };
  /** Lido liquid staking on Ethereum mainnet — stETH balance and withdrawal requests. */
  readonly lido: {
    readonly position: (account: AccountRef) => Promise<LidoPosition>;
  };
  /** Solana staking reads — the account's stake positions and the current validator set. */
  readonly staking: {
    readonly positions: (
      account: AccountRef,
      network: string,
    ) => Promise<ReadonlyArray<StakePosition>>;
    readonly validators: (network: string) => Promise<ReadonlyArray<StakeValidator>>;
  };
  readonly payments: {
    readonly parse: (input: string) => PaymentParse;
    readonly resolve: (
      input: string,
      options?: { readonly signal?: AbortSignal },
    ) => Promise<PaymentParse>;
    /** Receives funds from an LNURL-withdraw service; needs no verification factor. */
    readonly withdrawLnurl: (
      params: WithdrawLnurlParams,
    ) => Promise<{ readonly kind: "lnurl-withdraw"; readonly invoice: LightningInvoice }>;
    /**
     * Validates a parsed transfer request against the network rails and returns a `send` pre-fill —
     * the host adds the fee (and the amount when the URI did not declare one) and calls
     * `requests.prepare`. Reads the chain only for token metadata.
     */
    readonly transfer: (
      request: TransferRequest,
      options: TransferOptions,
    ) => Promise<TransferPrefill>;
  };
  /**
   * Stops the engine while the wallet may stay unlocked. Idempotent and final: the engine never
   * starts again and its controllers answer as locked.
   */
  readonly destroy: () => Promise<void>;
};

const defaultSetTimer = (ms: number, fn: () => void): (() => void) => {
  const id = setTimeout(fn, ms);
  return () => {
    clearTimeout(id);
  };
};

type WatchGroupAddresses = (
  group: { readonly walletId: string; readonly groupIndex: number },
  family: "evm" | "solana" | "tron",
) => Promise<
  ReadonlyArray<{
    readonly network: string;
    readonly address: string;
    readonly confirmed: boolean;
  }>
>;

/**
 * The address set a push subscription watches on one family: every group's confirmed addresses. An
 * address a device-unconfirmed entry serves is never subscribed — subscribing it would have the
 * gateway report that key's incoming transfers as the wallet's own (and learn the address), for
 * material no trusted screen ever showed. One group waiting on its signer must not blind the
 * family's readable groups: the status stays `device-required` only when nothing can be watched.
 */
export const pushAddresses = async (
  options: {
    readonly accounts: Pick<AccountTreeController, "getState">;
    readonly groupAddresses: WatchGroupAddresses;
  },
  walletId: string,
  family: PushFamily,
): Promise<ReadonlyArray<string>> => {
  // A bitcoin receive chain needs a gap-limit policy; the gateway has no watcher either.
  if (family === "bitcoin") {
    return [];
  }
  const out: string[] = [];
  let deviceNeeded = false;
  for (const group of options.accounts.getState().groups[walletId] ?? []) {
    let derived: ReadonlyArray<{
      readonly network: string;
      readonly address: string;
      readonly confirmed: boolean;
    }>;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- groups derive serially, like portfolio
      derived = await options.groupAddresses({ walletId, groupIndex: group.index }, family);
    } catch (error) {
      if (error instanceof WalletError && error.code === "device-required") {
        deviceNeeded = true;
        continue;
      }
      throw error;
    }
    for (const { address, confirmed } of derived) {
      if (confirmed) {
        out.push(address);
      }
    }
  }
  if (out.length === 0 && deviceNeeded) {
    throw new WalletError("device-required", "every group's path lives on the device");
  }
  return out;
};

export function createWalletEngine(options: EngineOptions): WalletEngine {
  if (options.jupiterFee !== undefined) {
    const { bps, owner } = options.jupiterFee;
    if (!Number.isInteger(bps) || bps < 1 || bps > MAX_JUPITER_FEE_BPS) {
      throw new Error(`jupiterFee.bps must be an integer between 1 and ${MAX_JUPITER_FEE_BPS}`);
    }
    if (!isSolanaAddress(owner)) {
      throw new Error("jupiterFee.owner must be a Solana address");
    }
  }
  if (options.gateway?.networks !== undefined) {
    const seen = new Set<string>();
    for (const id of options.gateway.networks) {
      if (networkById(id) === undefined) {
        throw new Error(`gateway.networks: ${id} is not a known network`);
      }
      if (seen.has(id)) {
        throw new Error(`gateway.networks: ${id} is listed twice`);
      }
      seen.add(id);
    }
  }
  if (options.zeroxFee !== undefined) {
    const { bps, recipient } = options.zeroxFee;
    if (!Number.isInteger(bps) || bps < 1 || bps > MAX_ZEROX_FEE_BPS) {
      throw new Error(`zeroxFee.bps must be an integer between 1 and ${MAX_ZEROX_FEE_BPS}`);
    }
    if (!isEvmAddress(recipient)) {
      throw new Error("zeroxFee.recipient must be an EVM address");
    }
  }
  const zeroxFee =
    options.zeroxFee === undefined
      ? undefined
      : { bps: options.zeroxFee.bps, recipient: checksumEvmAddress(options.zeroxFee.recipient) };
  const setTimer = options.setTimer ?? defaultSetTimer;
  const gateway =
    options.gateway === undefined ? undefined : gatewaySession(options.gateway.url, options.random);

  // The one EngineStore per unlock session, opened by `transition` and closed by `stop`; every
  // controller receives this accessor instead of opening its own.
  let store: EngineStore | undefined;
  // oxlint-disable-next-line typescript/require-await -- the openStore option requires an async accessor
  const sessionStore = async (): Promise<EngineStore> => {
    if (store === undefined) {
      throw new Error("the engine store is closed");
    }
    return store;
  };

  const phishing = new PhishingController({
    publicStore: options.publicStore,
    gateway,
    fetch: options.fetch,
    now: options.now,
    setTimer,
    logger: options.logger,
  });
  const startPhishing = async (): Promise<void> => {
    try {
      await phishing.init();
    } catch (error) {
      options.logger.warn("phishing list failed to start", error);
    }
  };
  void startPhishing();
  const backup = new BackupController({
    wallet: options.wallet,
    cloud: options.cloud,
    now: options.now,
    logger: options.logger,
  });

  const networks = new NetworkController({
    fetch: options.fetch,
    rpc: options.rpc ?? {},
    openStore: sessionStore,
    logger: options.logger,
    gateway,
    gatewayNetworks:
      options.gateway?.networks === undefined ? undefined : new Set(options.gateway.networks),
    setTimer,
    random: options.random,
    now: options.now,
  });

  const sparkLane =
    options.spark === undefined
      ? undefined
      : {
          controller: options.spark.controller({
            wallet: options.wallet,
            fetch: options.fetch,
            now: options.now,
            logger: options.logger,
            setTimer,
            l1: (network) => networks.esplora(SPARK_L1_NETWORK[network] ?? ""),
          }),
          network: options.spark.network,
          weblnAlias: options.spark.weblnAlias,
          lightningMaxFee: options.spark.lightningMaxFee,
        };
  const controller = sparkLane?.controller;

  const assets = new AssetsController({
    networks,
    // Deferred like every other account seam here — resolving the api at construction would
    // validate the wallet before any balance read needs it.
    chains: {
      account: async (params) => signers.apis.account(params),
    },
    ownBitcoinTxids: () => ownBitcoinTxids(transactions.getState().txs),
    openStore: sessionStore,
    setTimer,
    logger: options.logger,
    gateway,
    fetch: options.fetch,
    now: options.now,
  });

  const prices = new PricesController({
    gateway,
    networks,
    fetch: options.fetch,
    openStore: sessionStore,
    setTimer,
    now: options.now,
    logger: options.logger,
    held: () =>
      heldAssets(
        assets.getState().balances,
        sparkLane === undefined
          ? undefined
          : { accounts: sparkLane.controller.getState().accounts, network: sparkLane.network },
      ),
    onHeldChange: (listener) => {
      const offAssets = assets.store.subscribe(listener);
      const offSpark = sparkLane?.controller.store.subscribe(listener);
      return () => {
        offAssets();
        offSpark?.();
      };
    },
  });

  const signers = new SignersController({
    wallet: options.wallet,
    deviceIo: options.deviceIo,
    /* The tree is constructed below — the thunk resolves at call time: a fetch can only run
       once init wired everything. */
    recheck: async (walletId, groupIndex, family) =>
      accounts.recheckFamily(walletId, groupIndex, family),
    networks: { enabled: (family) => networks.enabled(family) },
    random: options.random,
    logger: options.logger,
    fetch: options.fetch,
    ...(options.ledgerDescriptors === undefined
      ? {}
      : { ledgerDescriptors: options.ledgerDescriptors }),
  });

  const swapReads = {
    networks,
    now: options.now,
    ...(options.jupiterFee === undefined ? {} : { jupiterFee: options.jupiterFee }),
    ...(options.allowNonProdJupiter === undefined
      ? {}
      : { allowNonProdJupiter: options.allowNonProdJupiter }),
  };
  const transactions = new TransactionController({
    ...swapReads,
    wallet: options.wallet,
    chains: signers.apis,
    ...(zeroxFee === undefined ? {} : { zeroxFee }),
    /* The tree is constructed below; the check runs at call time. */
    isWalletIncomplete: (walletId) =>
      accounts.getState().wallets.find((w) => w.walletId === walletId)?.state === "incomplete",
    openStore: sessionStore,
    random: options.random,
    setTimer,
    logger: options.logger,
    ...(options.defaultBroadcast === undefined
      ? {}
      : { defaultBroadcast: options.defaultBroadcast }),
  });

  const addressBook = new AddressBookController({
    openStore: sessionStore,
    random: options.random,
    now: options.now,
    logger: options.logger,
  });

  const history = new HistoryController({
    networks,
    // Deferred like every other account seam here — resolving the api at construction would
    // validate the wallet before any history read needs it.
    chains: {
      account: async (params) => signers.apis.account(params),
    },
    ...(sparkLane === undefined ? {} : { spark: sparkLane }),
    signers,
    transactions,
    addressBook,
    gateway:
      gateway === undefined
        ? undefined
        : { url: gateway.url, fetch: gatewayFetch(options.fetch, gateway) },
    openStore: sessionStore,
    setTimer,
    now: options.now,
    logger: options.logger,
  });

  const approvals = new ApprovalsController({
    networks,
    transactions,
    gateway,
    fetch: options.fetch,
    openStore: sessionStore,
    setTimer,
    now: options.now,
    logger: options.logger,
    addressOf: async (account, network) => transactions.addressOf(account, network),
    known: (family) =>
      knownAddresses(
        Object.values(addressBook.getState().entries),
        Object.values(transactions.getState().txs),
        family,
      ),
    tokenMetadata: async (network, address) => assets.tokenMetadata(network, address),
    /* Internal requests — `requests` is constructed below; the thunk only runs at call time. */
    prepare: async (input) => requests.prepare(input),
    sessions: async (owner) => {
      try {
        const list = await sessions(options.wallet).list();
        return list
          .filter((session) => session.owner.toLowerCase() === owner.toLowerCase())
          .map((session) => ({
            address: session.address,
            scheme: session.scheme,
            name: session.name,
            validUntil: session.validUntil,
            supported: session.supported,
          }));
      } catch (error) {
        options.logger.warn("listing session keys for approvals failed", error);
        return [];
      }
    },
  });

  const nfts = new NftController({
    networks,
    gateway,
    fetch: options.fetch,
    openStore: sessionStore,
    setTimer,
    now: options.now,
    logger: options.logger,
    balances: () => assets.getState().balances,
    activity: () => ({
      entries: Object.values(history.getState().groups).flatMap((group) => group.entries),
      txs: Object.values(transactions.getState().txs),
    }),
    onActivityChange: (listener) => {
      const offHistory = history.store.subscribe(listener);
      const offTxs = transactions.store.subscribe(listener);
      return () => {
        offHistory();
        offTxs();
      };
    },
    onConfirmed: (listener) =>
      transactions.store.subscribe((state, previous) => {
        for (const tx of Object.values(state.txs)) {
          if (tx.state === "confirmed" && previous.txs[tx.id]?.state !== "confirmed") {
            listener(tx);
          }
        }
      }),
  });

  const accounts = new AccountTreeController({
    wallet: options.wallet,
    ...(sparkLane === undefined ? {} : { spark: sparkLane }),
    networks,
    // Deferred like every other account seam here — resolving the api at construction would
    // validate the wallet before any discovery check needs it.
    chains: {
      account: async (params) => signers.apis.account(params),
    },
    logger: options.logger,
    now: options.now,
    setTimer,
  });
  const watch = new WatchController({
    random: options.random,
    now: options.now,
    logger: options.logger,
    /* "Own" covers only the HD groups' derived EVM, Solana and Bitcoin (payment/ordinals)
       addresses — derived on demand since the tree stores only group indexes. Deliberately
       not the balances-state keys: a removed watch account's address can still appear
       there, and treating it as own would block re-adding it. */
    ownAddresses: async () => {
      const reads = Object.entries(accounts.getState().groups).flatMap(([walletId, groups]) =>
        groups.flatMap((group) =>
          (
            [
              ["evm.bip44", "evm"],
              ["solana.bip44-change", "solana"],
              ["tron.bip44", "tron"],
              ["btc.bip84", "bitcoin"],
              ["btc.bip86", "bitcoin"],
            ] as const
          ).flatMap(([template, family]) =>
            networks.enabled(family).map(async (network) => {
              try {
                const account = await signers.apis.account({
                  walletId,
                  groupIndex: group.index,
                  template,
                  network,
                });
                return "address" in account ? account.address : undefined;
              } catch {
                /* a family the group has no account on is not a collision */
                return undefined;
              }
            }),
          ),
        ),
      );
      const derived = await Promise.all(reads);
      return derived.filter((a) => a !== undefined);
    },
  });

  const requests = new RequestController({
    phishing,
    blindSigning: () => options.wallet.getSnapshot().blindSigning,
    recheckConnection: (origin) => {
      connections.session(origin);
    },
    tokens: {
      metadata: async (network, address) => assets.tokenMetadata(network, address),
      add: async (network, address, provenance) => assets.addToken(network, address, provenance),
    },
    simulateSolana: async (account, network, message) =>
      new SolanaChainAdapter().simulate(
        networks.solanaRpc(network),
        network,
        account.address,
        message,
        setTimer,
      ),
    transactions,
    addressBook,
    openStore: sessionStore,
    ...(controller === undefined ? {} : { spark: controller }),
    nostrSign: async (ref, event) => nostr(options.wallet).signer(ref).signEvent(event),
    ...dappLanes({ signers, networks, transactions }),
    ...(gateway !== undefined && options.gateway?.riskScan === true
      ? {
          riskScan: gatewayRiskScan({
            gateway: { url: gateway.url, fetch: gatewayFetch(options.fetch, gateway) },
            setTimer,
            withinBound: (network) => networks.withinGatewayBound(network),
          }),
        }
      : {}),
    fetch: options.fetch,
    random: options.random,
    now: options.now,
    setTimer,
    logger: options.logger,
  });

  const metaSync = new MetaSyncController({
    wallet: options.wallet,
    accounts,
    addressBook,
    nostr: { syncSigner: (walletId) => nostr(options.wallet).syncSigner(walletId) },
    metaSync: options.metaSync,
    logger: options.logger,
    now: options.now,
    setTimer,
    verifyEvent: options.verifyEvent,
  });

  const bitcoinAccount = async (
    group: { readonly walletId: string; readonly groupIndex: number },
    network: string,
    purpose: "payment" | "ordinals",
  ): Promise<{ address: string; publicKey: Uint8Array }> => {
    const template = purpose === "payment" ? "btc.bip84" : "btc.bip86";
    const account = await signers.apis.account({ ...group, template, network });
    if (!("xpub" in account) || account.xpub === undefined) {
      throw new Error("no Bitcoin account for the group");
    }
    return {
      address: bitcoinAddressFromXpub(account.xpub, template, network, 0, 0),
      publicKey: bitcoinPubkeyFromXpub(account.xpub, template, network, 0, 0),
    };
  };
  /** An imported ref's stored address from `wallet.keys` — family must match or it is refused. */
  const importedAddressOf = async (
    account: Extract<AccountRef, { kind: "imported" }>,
    family: "evm" | "solana",
  ): Promise<string> => {
    if (account.family !== family) {
      throw new Error(`an imported ${account.family} key cannot sign on a ${family} network`);
    }
    const keys = await options.wallet.keys.list();
    const key = keys.find((entry) => entry.keyId === account.keyId);
    if (key === undefined) {
      throw new Error("the imported key is not in the vault");
    }
    return key.address;
  };
  const evmQuoteGateway = (...route: string[]) =>
    route.every((network) => networks.withinGatewayBound(network)) ? gateway : undefined;
  const quoteEvm = async <T extends EvmQuoteTerms>(
    params: {
      readonly account: AccountRef;
      readonly network: string;
      readonly destinationNetwork?: string;
    },
    fetchTerms: () => Promise<T | undefined>,
  ) => {
    if (destroyed) {
      throw new ChainError("invalid-request", "account changed — re-quote");
    }
    return transactions.quoteEvm(params, fetchTerms);
  };
  const evmAddressOf = async (account: AccountRef, network: string): Promise<string> => {
    if (account.kind === "imported") {
      return importedAddressOf(account, "evm");
    }
    const resolved = await signers.apis.account({
      walletId: account.walletId,
      groupIndex: account.groupIndex,
      template: "evm.bip44",
      network,
    });
    return accountAddress(resolved);
  };
  const solanaAddressOf = async (account: AccountRef, network: string): Promise<string> => {
    if (account.kind === "imported") {
      return importedAddressOf(account, "solana");
    }
    const resolved = await signers.apis.account({
      walletId: account.walletId,
      groupIndex: account.groupIndex,
      template: "solana.bip44-change",
      network,
    });
    return accountAddress(resolved);
  };
  /** The group's address on the family's networks, or none when the group has no such account. */
  const groupAddresses = async (
    group: { readonly walletId: string; readonly groupIndex: number },
    family: "evm" | "solana" | "tron",
  ): Promise<
    ReadonlyArray<{
      readonly network: string;
      readonly address: string;
      readonly confirmed: boolean;
    }>
  > => {
    const enabled = networks.enabled(family);
    const [first] = enabled;
    if (
      first === undefined ||
      accounts.getState().wallets.find((w) => w.walletId === group.walletId)?.state === "incomplete"
    ) {
      return [];
    }
    const template =
      family === "evm"
        ? ("evm.bip44" as const)
        : family === "solana"
          ? ("solana.bip44-change" as const)
          : ("tron.bip44" as const);
    try {
      // One derivation serves every network of the family: the address does not depend on it.
      const account = await signers.apis.account({
        ...group,
        template,
        network: first,
      });
      return "address" in account
        ? enabled.map((network) => ({
            network,
            address: account.address,
            confirmed: account.confirmed,
          }))
        : [];
    } catch (error) {
      // Hardware groups without a pinned path need the device — surface it, don't swallow.
      if (error instanceof WalletError && error.code === "device-required") {
        throw error;
      }
      return [];
    }
  };
  /**
   * The bitcoin network payment parsing validates against: the Spark L1 network with the module,
   * else mainnet when enabled, else the first enabled bitcoin network, else mainnet.
   */
  const parseBitcoinNetwork = (): string => {
    if (options.spark !== undefined) {
      return SPARK_L1_NETWORK[options.spark.network] ?? "bip122:000000000019d6689c085ae165831e93";
    }
    const mainnet = "bip122:000000000019d6689c085ae165831e93";
    const enabled = networks.enabled("bitcoin");
    return enabled.includes(mainnet) ? mainnet : (enabled[0] ?? mainnet);
  };
  const notifications = new NotificationsController({
    gateway:
      options.gateway === undefined
        ? undefined
        : { url: options.gateway.url, fetch: gatewayFetch(options.fetch, gateway) },
    openStore: sessionStore,
    random: options.random,
    now: options.now,
    setTimer,
    logger: options.logger,
    keys: options.pushKeys,
    accounts,
    networks,
    transactions,
    signers,
    addresses: async (walletId, family) =>
      pushAddresses({ accounts, groupAddresses }, walletId, family),
    reconcile: async (event) => {
      const loaded = history.getState().groups;
      await Promise.all([
        ...(accounts.getState().groups[event.walletId] ?? [])
          .filter((group) => loaded[`${event.walletId}:${group.index}`] !== undefined)
          .map(async (group) =>
            history.load({ walletId: event.walletId, groupIndex: group.index }),
          ),
        event.family === "bitcoin"
          ? Promise.resolve()
          : assets.refresh(event.address, event.network),
      ]);
    },
  });
  const connections = new ConnectionController({
    ...(options.connectionAdmission === undefined
      ? {}
      : { connectionAdmission: options.connectionAdmission }),
    phishing,
    setTimer,
    openStore: sessionStore,
    random: options.random,
    now: options.now,
    logger: options.logger,
    allowLocalhost: options.allowLocalhostOrigins ?? false,
    selectedGroup: () => accounts.getState().selected ?? undefined,
    onSelectedGroup: accounts.onSelectedGroup,
    invalidateAll: () => {
      transactions.invalidateQuotes();
      requests.invalidateAll();
    },
    evmAddress: async (group, network) => {
      const account = await signers.apis.account({
        ...group,
        template: "evm.bip44",
        network,
      });
      if (!("address" in account)) {
        throw new Error("no EVM address for the group");
      }
      return account.address;
    },
    solanaAddress: async (group, network) => {
      const account = await signers.apis.account({
        ...group,
        template: "solana.bip44-change",
        network,
      });
      if (!("address" in account)) {
        throw new Error("no Solana address for the group");
      }
      return account.address;
    },
    tronAddress: async (group, network) => {
      const account = await signers.apis.account({
        ...group,
        template: "tron.bip44",
        network,
      });
      if (!("address" in account)) {
        throw new Error("no TRON address for the group");
      }
      return account.address;
    },
    bitcoinAddress: async (group, network, purpose) => {
      const { address } = await bitcoinAccount(group, network, purpose);
      return address;
    },
    enabledNetworks: () => [
      ...networks.enabled("evm"),
      ...networks.enabled("solana"),
      ...networks.enabled("tron"),
      ...networks.enabled("bitcoin"),
    ],
    canEnableNetwork: (network) =>
      networkById(network)?.family === "evm" && networks.endpoints(network).length > 0,
    enableNetwork: async (network) => networks.setEnabled(network, true),
    nostrPubkey: async (ref) => nostr(options.wallet).signer(ref).getPublicKey(),
    invalidate: (origin) => {
      requests.invalidateOrigin(origin);
    },
  });
  operationStores.set(connections, sessionStore);
  const eip1193 = new Eip1193Handler({
    connections,
    requests,
    networks,
    defaultNetwork: () => networks.enabled("evm")[0] ?? "eip155:1",
    isTracked: (network, address) => assets.isTracked(network, address),
    delegationState: async (account, network) => transactions.delegationState(account, network),
    batches: {
      record: async (record) => transactions.recordBatch(record),
      get: (origin, id) => transactions.batchById(origin, id),
    },
    txById: (id) => transactions.txById(id),
    showCallsStatus: options.showCallsStatus,
    now: options.now,
    random: options.random,
  });
  const nip07 = new Nip07Handler({
    connections,
    requests,
    signerFor: (ref) => nostr(options.wallet).signer(ref),
  });
  const webln = new WeblnHandler({
    connections,
    requests,
    ...(sparkLane === undefined
      ? {}
      : {
          lightning: {
            spark: sparkLane.controller,
            network: sparkLane.network,
            alias: sparkLane.weblnAlias,
            maxFee: sparkLane.lightningMaxFee,
          },
        }),
    now: options.now,
    sleep: async (ms) => {
      await new Promise<void>((resolve) => {
        setTimer(ms, resolve);
      });
    },
  });
  const solanaWallet = new SolanaWalletHandler({
    connections,
    requests,
    solanaAccount: async (group, network) => {
      const account = await signers.apis.account({
        ...group,
        template: "solana.bip44-change",
        network,
      });
      if (!("address" in account)) {
        throw new Error("no Solana account for the group");
      }
      // A Solana address is the base58 of the ed25519 public key itself.
      return { address: account.address, publicKey: base58.decode(account.address) };
    },
    solanaNetwork: () => networks.enabled("solana")[0] ?? SOLANA_CHAIN_IDS["solana:mainnet"] ?? "",
  });

  const bitcoinWallet = new BitcoinWalletHandler({
    connections,
    requests,
    bitcoinAccount,
    bitcoinNetwork: () => {
      const enabled = networks.enabled("bitcoin");
      const mainnet = BITCOIN_CHAIN_IDS["bitcoin:mainnet"] ?? "";
      return enabled.includes(mainnet) ? mainnet : (enabled[0] ?? mainnet);
    },
  });

  const tronWallet = new TronWalletHandler({
    connections,
    requests,
    transactions,
    tronNetworks: () => networks.enabled("tron"),
    tronNetwork: () => {
      const enabled = networks.enabled("tron");
      return enabled.includes("tron:728126428")
        ? "tron:728126428"
        : (enabled[0] ?? "tron:728126428");
    },
    isTracked: (network, address) => assets.isTracked(network, address),
  });

  // The transition chain: every status change queues behind the previous one, so a late lock
  // always observes the snapshot left by a settled unlock (and vice versa).
  let chain: Promise<void> = Promise.resolve();
  let started = false;
  let destroyed = false;
  let destroyPromise: Promise<void> | undefined;
  const status = createStore<EngineStatus>(() => ({ status: "stopped" }));
  const setStatus = (next: EngineStatus["status"]): void => {
    if (status.getState().status !== next) {
      status.setState({ status: next });
    }
  };

  const detachSelection = accounts.onSelectedGroup(() => {
    transactions.invalidateQuotes();
    requests.invalidateAll();
  });

  const stop = async (): Promise<void> => {
    setStatus("stopped");
    started = false;
    const drained = connections.destroy();
    requests.lock();
    addressBook.lock();
    watch.lock();
    transactions.lock();
    history.lock();
    approvals.lock();
    nfts.lock();
    notifications.lock();
    prices.lock();
    signers.lock();
    assets.lock();
    networks.lock();
    // Lock: cancel sync write-backs, tree → locked, spark.setAccounts([]), totals flush.
    await metaSync.lock();
    await accounts.lock();
    await drained;
    await controller?.lockAll();
    controller?.setStore(undefined);
    const s = store;
    store = undefined;
    await s?.close();
  };

  let unlockGeneration = 0;
  const transition = async (unlocked: boolean, generation: number): Promise<void> => {
    if (destroyed || (unlocked && generation !== unlockGeneration)) {
      return;
    }
    if (unlocked && !started) {
      started = true;
      setStatus("starting");
      try {
        store = await options.openStore();
      } catch (error) {
        // No store, no clients — reset so the next status event retries cleanly.
        started = false;
        store = undefined;
        setStatus("stopped");
        options.logger.warn("engine store failed to open", error);
        return;
      }
      try {
        controller?.setStore(store);
        backup.setStore(store);
        accounts.setStore(store);
        watch.setStore(store);
        backup.trigger(); // reconcile — never awaited on the transition chain
        // Load + reconcile + drive the selected account through spark.setAccounts.
        await accounts.init();
        await watch.init();
        await controller?.init();
        // Pull → merge → maybe publish for every wallet with a group-0 identity.
        await addressBook.init();
        // Relay pulls are unbounded: meta sync starts in the background so a slow relay cannot
        // delay transaction recovery or the request pipeline. Its generation drops a pull that
        // a lock overtakes.
        // oxlint-disable-next-line promise/prefer-await-to-then -- background start, not on the chain
        void metaSync.init().catch((error: unknown) => {
          options.logger.warn("meta sync start failed", error);
        });
        await networks.init();
        await assets.init();
        await prices.init();
        await transactions.init();
        await signers.init();
        await history.init();
        await approvals.init();
        await nfts.init();
        await notifications.init();
        await requests.init();
        if (destroyed || generation !== unlockGeneration) {
          return;
        }
        await connections.init();
        setStatus("started");
      } catch (error) {
        // A start that fails mid-sequence leaves the same state as a lock: torn down, store
        // closed, started false — so the next wallet status event retries the whole start.
        options.logger.warn("engine start failed", error);
        await stop();
      }
    } else if (!unlocked && started) {
      await stop();
    }
  };

  const snapshotListener = (): void => {
    if (destroyed) {
      return;
    }
    // Every snapshot change while unlocked nudges the reconcile; the lock transition is
    // handled inside transition() and bumps the backup generation.
    if (options.wallet.getSnapshot().vault.status === "unlocked") {
      backup.trigger();
      accounts.reconcile();
      metaSync.reconcile();
    } else {
      transactions.invalidateQuotes();
      unlockGeneration += 1;
      backup.lock();
    }
  };

  const schedule = (): void => {
    const unlocked = options.wallet.getSnapshot().vault.status === "unlocked";
    if (!unlocked) {
      unlockGeneration += 1;
      connections.lock();
    }
    const generation = unlockGeneration;
    const previous = chain;
    chain = (async () => {
      try {
        await previous;
        await transition(unlocked, generation);
      } catch (error) {
        options.logger.warn("engine lock transition failed", error);
      }
    })();
  };
  const detachWallet = options.wallet.subscribe(() => {
    schedule();
    snapshotListener();
  });
  // oxlint-disable-next-line typescript/promise-function-async -- every call returns the same memoized promise.
  const destroy = (): Promise<void> => {
    destroyPromise ??= (async () => {
      destroyed = true;
      connections.lock();
      transactions.invalidateQuotes();
      detachWallet();
      detachSelection();
      backup.lock();
      const previous = chain;
      chain = (async () => {
        try {
          await previous;
          if (started) {
            await stop();
          }
        } catch (error) {
          options.logger.warn("engine destroy failed", error);
        }
      })();
      await chain;
      await phishing.destroy();
    })();
    return destroyPromise;
  };
  const jupiterQuote: WalletEngine["swaps"]["quote"] = async (params) => {
    const { network, account } = params;
    const generation = unlockGeneration;
    const { selected } = accounts.getState();
    const assertCurrent = (): void => {
      if (
        destroyed ||
        generation !== unlockGeneration ||
        selected !== accounts.getState().selected ||
        options.wallet.getSnapshot().vault.status !== "unlocked"
      ) {
        throw new ChainError(
          "invalid-request",
          "the wallet selection changed — fetch a fresh quote",
        );
      }
    };
    if (destroyed) {
      assertCurrent();
    }
    try {
      const build = await fetchJupiterQuote(
        {
          fetch: options.fetch,
          gateway: networks.withinGatewayBound(network) ? gateway : undefined,
          address: async (ref, id) => transactions.addressOf(ref, id),
          now: options.now,
          solanaRpc: networks.solanaRpc(network),
          jupiterFee: swapReads.jupiterFee,
          allowNonProd: swapReads.allowNonProdJupiter === true,
        },
        params,
      );
      assertCurrent();
      if (build === undefined) {
        return undefined;
      }
      const quote = await quoteSolanaSwap(swapReads, account, build);
      assertCurrent();
      if ((await transactions.addressOf(account, network)) !== build.taker) {
        throw new ChainError("invalid-request", "the swap taker changed — fetch a fresh quote");
      }
      assertCurrent();
      assertFreshJupiterQuote(quote, options.now());
      return quote;
    } catch (error) {
      if (error instanceof ChainError || error instanceof WalletError) {
        throw error;
      }
      throw new ChainError("unsupported", "Jupiter pricing is unavailable");
    }
  };
  schedule();
  return {
    status,
    networks,
    assets,
    prices,
    portfolio: {
      group: async (group) => {
        const [evm, solana, tron] = await Promise.all([
          groupAddresses(group, "evm"),
          groupAddresses(group, "solana"),
          groupAddresses(group, "tron"),
        ]);
        const holdings = groupHoldings({
          balances: assets.getState().balances,
          ...(sparkLane === undefined
            ? {}
            : {
                spark: {
                  accounts: sparkLane.controller.getState().accounts,
                  network: sparkLane.network,
                },
              }),
          group,
          addresses: [...evm, ...solana, ...tron],
          bitcoin: networks.enabled("bitcoin"),
        });
        return valueHoldings(holdings, prices.getState(), options.now());
      },
    },
    transactions,
    requests,
    signers,
    history,
    approvals: {
      getState: () => approvals.getState(),
      store: approvals.store,
      load: async (account, network) => approvals.load(account, network),
      unload: (key) => approvals.unload(key),
      refresh: async (key) => approvals.refresh(key),
      setVisible: (visible) => approvals.setVisible(visible),
      revoke: async (key, rowId, fee) => approvals.revoke(key, rowId, fee),
      revokeBatch: async (key, rowIds, fee) => approvals.revokeBatch(key, rowIds, fee),
      /* The rows' fiat exposure at current quotes — display-only, like every valuation. */
      exposure: (key: string): Valuation => {
        const rows = approvals.getState().views[key]?.rows ?? [];
        const holdings: Holding[] = rows.flatMap((row) => {
          if (
            (row.kind === "erc20" ||
              row.kind === "trc20" ||
              row.kind === "permit2" ||
              row.kind === "spl-delegate") &&
            row.exposure !== undefined &&
            row.token.decimals !== undefined
          ) {
            return [
              {
                key: row.id,
                network: row.network,
                asset: tokenAssetId(row.network, row.token.address),
                symbol: row.token.symbol ?? "?",
                decimals: row.token.decimals,
                amount: BigInt(row.exposure),
              },
            ];
          }
          return [];
        });
        return valueHoldings(holdings, prices.getState(), options.now());
      },
    },
    nfts,
    notifications,
    watch: {
      add: async (input) => watch.add(input),
      rename: async (id, name) => watch.rename(id, name),
      remove: async (id) => watch.remove(id),
      list: () => watch.list(),
      /* The same per-address balance read the HD accounts use — the controller refreshes a
         plain address, so a watch account's stored address plugs straight in. */
      assets: async (id, network) => {
        const account = watch.getState().accounts[id];
        if (account === undefined) {
          throw new Error("no such watch account");
        }
        return assets.refresh(account.address, network);
      },
    },
    addressBook,
    connections,
    eip1193,
    nip07,
    webln,
    solanaWallet,
    bitcoinWallet,
    tronWallet,
    spark: controller ?? unsupportedSpark(),
    accounts,
    metaSync,
    backup,
    zaps: {
      prepare: async (params) => {
        if (options.spark === undefined) {
          throw new SparkControllerError("unsupported", "Spark is not enabled on this engine");
        }
        return prepareZap(params, {
          fetch: options.fetch,
          now: options.now,
          verifyEvent: options.verifyEvent,
        });
      },
    },
    payments: {
      parse: (input) =>
        parsePayment(input, {
          ...(options.spark === undefined ? {} : { spark: options.spark.network }),
          bitcoin: parseBitcoinNetwork(),
          now: options.now(),
        }),
      resolve: async (input, resolveOptions) =>
        resolvePayment(input, {
          ...(options.spark === undefined ? {} : { spark: options.spark.network }),
          bitcoin: parseBitcoinNetwork(),
          now: options.now(),
          fetch: options.fetch,
          ...(resolveOptions?.signal === undefined ? {} : { signal: resolveOptions.signal }),
        }),
      withdrawLnurl: async (params) => {
        if (controller === undefined) {
          throw new SparkControllerError("unsupported", "Spark is not enabled on this engine");
        }
        return withdrawLnurl({ spark: controller, fetch: options.fetch }, params);
      },
      transfer: async (request, transferOptions) =>
        transferPrefill({ networks, assets }, request, transferOptions),
    },
    names: {
      resolve: async (name, network) => resolveName(networks, name, network),
      lookup: async (address, network) => lookupName(networks, address, network),
    },
    delegation: async (account: AccountRef, network: string) =>
      transactions.delegationState(account, network),
    bridges: {
      quote: async (params) =>
        quoteEvm(params, async () =>
          fetchBridgeQuote(
            {
              fetch: options.fetch,
              gateway: evmQuoteGateway(params.network, params.destinationNetwork),
              address: evmAddressOf,
              now: options.now,
            },
            params,
          ),
        ),
      status: async (params) => {
        const status = await fetchBridgeStatus({ fetch: options.fetch }, params);
        if (status.status !== "pending") {
          return status;
        }
        const needle = params.txHash.toLowerCase();
        const tracked = Object.values(transactions.getState().txs).find(
          (tx) =>
            tx.network === params.network &&
            tx.hash?.toLowerCase() === needle &&
            tx.bridge !== undefined,
        );
        if (tracked?.bridge === undefined) {
          return status;
        }
        return {
          ...status,
          delayed: options.now() - tracked.submittedAt > tracked.bridge.expectedFillTimeSec * 1000,
        };
      },
    },
    keys: {
      import: async (family, secret) => options.wallet.keys.import(family, secret),
      list: async () => options.wallet.keys.list(),
      remove: async (keyId, verify) => options.wallet.keys.remove(keyId, verify),
      export: async (keyId, verify) => options.wallet.keys.export(keyId, verify),
    },
    swaps: {
      quote: async (params) =>
        params.network.startsWith("solana:")
          ? jupiterQuote(params)
          : quoteEvm(params, async () =>
              fetchSwapQuote(
                {
                  fetch: options.fetch,
                  gateway: evmQuoteGateway(params.network),
                  address: evmAddressOf,
                  now: options.now,
                  zeroxFee,
                },
                params,
              ),
            ),
    },
    staking: {
      positions: async (account, network) =>
        stakePositions(networks.solanaRpc(network), await solanaAddressOf(account, network)),
      validators: async (network) => {
        const rpc = networks.solanaRpc(network);
        const [stakes, inflation] = await Promise.all([
          stakeValidators(rpc),
          readSolanaInflation(rpc, options.now),
        ]);
        // oxlint-disable-next-line oxc/no-map-spread -- validator rows stay immutable; attach copy-on-write
        return stakes.validators.map((validator) => {
          const apy =
            inflation === undefined
              ? undefined
              : solanaValidatorApy(inflation, Number(stakes.totalStake), validator.commissionBps);
          return apy === undefined ? validator : { ...validator, apy };
        });
      },
    },
    lido: {
      position: async (account) => {
        const addressP = evmAddressOf(account, "eip155:1");
        const aprP = fetchLidoYield({
          gateway: networks.withinGatewayBound("eip155:1") ? gateway : undefined,
          fetch: options.fetch,
          setTimer,
          now: options.now,
          logger: options.logger,
        });
        const address = await addressP;
        const [position, apr] = await Promise.all([
          lidoPosition(networks.client("eip155:1"), address),
          aprP,
        ]);
        return apr === undefined ? position : { ...position, apr };
      },
    },
    phishing,
    destroy,
  };
}

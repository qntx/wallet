import { bytesToHex } from "@noble/hashes/utils.js";
import { base58 } from "@scure/base";
import { Transaction } from "@scure/btc-signer";

/**
 * Request pipeline for internal sends, speed-ups, cancellations and CPFP: `prepare` builds,
 * estimates and cross-checks without signing; `approve(id, method, options)` is the only way to
 * sign, and only for a live, unexpired request of the right method; locking invalidates everything
 * that has not finished. The unsigned content stays in a private table, never in the state
 * snapshot, and cannot change after prepare.
 */
import type { Event, UnsignedEvent } from "@qntx/nostr";
import { WalletError } from "@qntx/wallet";
import type { NostrKeyRef } from "@qntx/wallet";
import { ChainError, isBlindIntent, messageBlindReason, parseSignIn } from "@qntx/wallet-chains";
import type { MessageContent, SignInParse, SignRequest } from "@qntx/wallet-chains";
import { decodeBitcoinPsbt } from "@qntx/wallet-chains/bitcoin";
import { checksumEvmAddress, evmTokenTable, lookupEvmToken } from "@qntx/wallet-chains/evm";
import {
  decodeSolana,
  decodeSolanaTransaction,
  normalizeSolana,
  parseCompiledMessage,
  SOLANA_NATIVE_ASSET,
} from "@qntx/wallet-chains/solana";
import { isTronAddress, lookupTronToken, tronTokenTable } from "@qntx/wallet-chains/tron";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

import type { AddressBookController } from "../addresses/controller.ts";
import { normalizeAddress } from "../addresses/normalize.ts";
import type { TokenProvenance } from "../assets/controller.ts";
import { unsignedSolanaWire } from "../chains/solana-wire.ts";
import type { SolanaAccountCreation } from "../chains/solana.ts";
import type { TronFeeQuote } from "../chains/tron.ts";
import { internalError, invalidParams, unauthorized } from "../connect/errors.ts";
import { canRememberNostrKind } from "../connect/nostr-policy.ts";
import type { NostrDecryptConsent, NostrSignConsent } from "../connect/nostr-policy.ts";
import type { SignInFields } from "../connect/siws.ts";
import { utf8Text } from "../connect/text.ts";
import { Controller } from "../controller.ts";
import { TOKEN_SYMBOL_MAX, isAscii, safeDecimals, safeDisplayText } from "../display.ts";
import { errorMessage } from "../errors.ts";
import type { EngineLogger } from "../events.ts";
import { RISK_SCAN_TRANSACTION_MAX_BYTES } from "../gateway/contract/risk-scan-limits.ts";
import { networkById } from "../networks/registry.ts";
import { feeCheck } from "../payments/action.ts";
import type { PreparedSparkAction, SparkDisplay, SparkResult } from "../payments/action.ts";
import { preparePay } from "../payments/pay.ts";
import type { PayParams } from "../payments/pay.ts";
import { prepareZapAction } from "../payments/zap.ts";
import type { PreparedZap } from "../payments/zap.ts";
import type { PhishingController } from "../phishing/controller.ts";
import { PHISHING_BLOCKED_MESSAGE } from "../phishing/status.ts";
import type { PhishingStatus } from "../phishing/status.ts";
import type { SparkController } from "../spark/controller.ts";
import { SparkControllerError } from "../spark/errors.ts";
import { SPARK_L1_NETWORK } from "../spark/l1.ts";
import type { EngineStore } from "../store/port.ts";
import type { TransactionController } from "../transactions/controller.ts";
import type {
  AccountRef,
  BitcoinBuildSummary,
  BroadcastChannel,
  ChainRequestInput,
  DisplayIntent,
  PrepareParams,
  PreparedRequest,
  SendParams,
  SignatureResult,
  SignedTransactionResult,
  TrackedTransaction,
} from "../transactions/route.ts";
import { newRequestId } from "../transactions/route.ts";
import { collectChecks, feeReachesAmount } from "./checks.ts";
import type { RequestCheckCode } from "./checks.ts";
import { addServiceRisk, scanRisk } from "./risk-scan.ts";
import type { RiskScanOutcome, RiskScanner, RiskScanSubject } from "./risk-scan.ts";
import {
  assessApprovals,
  assessBitcoinPsbts,
  assessPermits,
  assessSafe,
  assessSeaport,
  assessSignIn,
  assessRecipients,
  assessIntentRecipients,
  assessWarnings,
  comparable,
  assessSimulation,
  impersonatesBuiltIn,
  impersonatesTronToken,
  knownAddresses,
  mergeRisk,
  originFindings,
} from "./risk.ts";
import type { RiskFinding } from "./risk.ts";
import { createSignLog } from "./sign-log.ts";
import type { SignLog, SignLogEntry, SignLogOutcome } from "./sign-log.ts";
import { simulationChanged } from "./simulation.ts";
import type { SimulationOutcome } from "./simulation.ts";
import { nextStage } from "./stage.ts";
import type { RequestEvent, RequestStage } from "./stage.ts";
import {
  InvalidTokenError,
  OriginBusyError,
  RequestEndedError,
  SignInOriginError,
  dappOf,
  dappUrl,
  isAppOrigin,
} from "./types.ts";
import type {
  AppOrigin,
  BitcoinAccount,
  BitcoinGroup,
  BitcoinPsbtInput,
  ChainRequestMethod,
  DappOrigin,
  PreparedBitcoinPsbt,
  QrOrigin,
  RequestMethod,
  RequestOrigin,
  SolanaAccount,
} from "./types.ts";

export {
  InvalidTokenError,
  NonceConflictError,
  OriginBusyError,
  RequestEndedError,
  SignInOriginError,
} from "./types.ts";
export type {
  AppOrigin,
  BitcoinAccount,
  BitcoinGroup,
  BrowserOrigin,
  DappOrigin,
  MiniAppOrigin,
  QrOrigin,
  RequestMethod,
  RequestOrigin,
  SolanaAccount,
  WalletConnectOrigin,
  WalletConnectVerify,
} from "./types.ts";

export type { RequestCheckCode } from "./checks.ts";
export type { RiskFinding } from "./risk.ts";
export type { SignLogEntry, SignLogOutcome } from "./sign-log.ts";
export type { SignatureResult, SignedTransactionResult } from "../transactions/route.ts";
export type { SparkDisplay, SparkResult } from "../payments/action.ts";

/** A Spark, Lightning (including LNURL-pay and lightning addresses) or cooperative-exit payment. */
export type PayInput = { readonly method: "pay"; readonly origin?: DappOrigin } & PayParams;

/** A prepared zap; its invoice was fetched by `engine.zaps.prepare` and is paid as-is. */
export type ZapInput = {
  readonly method: "zap";
  readonly account: SparkAccountRef;
  readonly zap: PreparedZap;
  readonly maxFeeSats: number;
};

/**
 * A dApp's EVM request: a transaction (rebuilt here with fresh nonce and fees), a personal message
 * or EIP-712 typed data.
 */
export type EvmSignInput = {
  readonly method: "evm-sign";
  /** A page asking for the signature; a QR request carries a QrOrigin; absent means the wallet. */
  readonly origin?: DappOrigin | QrOrigin;
  readonly account: AccountRef;
  readonly network: string;
  readonly request: SignRequest;
  /**
   * App requests with an `evm.transaction` only: the nonce the transaction must carry. `prepare`
   * refuses with a `NonceConflictError` before anything is shown when the sender's next free nonce
   * differs, and rejects with a plain validation error when `nonce` is set on any other request
   * kind, on a request with a dApp or no app origin, or is not a safe non-negative integer.
   */
  readonly nonce?: number;
  /** Broadcast channel for an `evm.transaction` request; refused on message and typed-data kinds. */
  readonly broadcast?: BroadcastChannel;
};

/**
 * A dApp's TRON request: a transaction whose exact `raw_data` bytes are validated and signed
 * unchanged, a TIP-191 message or TIP-712 typed data.
 */
export type TronSignInput = {
  readonly method: "tron-sign";
  /** A page asking for the signature; a QR request carries a QrOrigin; absent means the wallet. */
  readonly origin?: DappOrigin | QrOrigin;
  readonly account: AccountRef;
  readonly network: string;
  readonly request: SignRequest;
};

/**
 * Funds the wallet's own Spark account from a bitcoin account of the same wallet; the transaction
 * pays the account's static deposit address and is claimed by its deposit claimer once the operator
 * lists it.
 */
export type SparkDepositInput = {
  readonly method: "spark-deposit";
  readonly account: SparkAccountRef;
  readonly from: AccountRef;
  readonly amountSats: number | "max";
  readonly fee: PrepareParams["fee"];
  /** Bitcoin outpoints this deposit explicitly spends — the opt-in for inscription-protected coins. */
  readonly inputs?: ReadonlyArray<string>;
};

/** A cooperative exit to the group's own next unused `btc.bip84` receive address. */
export type SparkExitInput = {
  readonly method: "spark-exit";
  readonly account: SparkAccountRef;
  readonly amountSats: number;
  readonly maxFeeSats: number;
  readonly speed?: "FAST" | "MEDIUM" | "SLOW";
};

/** Refunds one unclaimed static-deposit UTXO to a bitcoin address through the L1 chain. */
export type SparkDepositRefundInput = {
  readonly method: "spark-deposit-refund";
  readonly account: SparkAccountRef;
  readonly txid: string;
  readonly vout: number;
  readonly address: string;
  readonly fee?: "slow" | "normal" | "fast";
};

/** Advances one leaf's stored unilateral exit by one package broadcast/bump or by its final sweep. */
export type SparkUnilateralExitInput = {
  readonly method: "spark-unilateral-exit";
  readonly account: SparkAccountRef;
  readonly leafId: string;
  readonly fee?: "slow" | "normal" | "fast";
};

/**
 * A NIP-07 `signEvent` that the policy sends through the pipeline: no factor on approval (Nostr
 * events are not per-event verifiable, WD-065); the display is the kind, a short content preview
 * and the tag count — the sign log records kind and event id only.
 */
export type NostrSignInput = {
  readonly method: "nostr-sign";
  readonly origin: DappOrigin;
  /** The active identity — the signer the page's pubkey must match. */
  readonly ref: NostrKeyRef;
  readonly event: UnsignedEvent;
};

/**
 * A NIP-07 `nip04.decrypt` / `nip44.decrypt` consent request: no factor; ciphertext and plaintext
 * never enter `PendingRequest.display` or the sign log.
 */
export type NostrDecryptInput = {
  readonly method: "nostr-decrypt";
  readonly origin: DappOrigin;
  readonly ref: NostrKeyRef;
  readonly scheme: "nip04" | "nip44";
  readonly peer: string;
  readonly ciphertext: string;
};

/**
 * A WebLN `makeInvoice` confirmation: no factor (it only asks the user to confirm generating an
 * invoice — WD-065 does not apply; the factor-free rule mirrors `nostr-sign`), `display` carries
 * the requested amount and memo.
 */
export type WeblnInvoiceInput = {
  readonly method: "webln-invoice";
  readonly origin: DappOrigin;
  readonly ref: SparkAccountRef;
  readonly amountSats: number;
  readonly memo?: string;
};

/**
 * A dApp's `wallet_watchAsset`: confirm adding an ERC-20 token to the tracked list. No factor;
 * `symbol` and `decimals` are read on-chain by the pipeline, never taken from the page.
 */
export type WatchAssetInput = {
  readonly method: "watch-asset";
  readonly origin: DappOrigin;
  readonly account: AccountRef;
  readonly network: string;
  readonly address: string;
  /** Optional page-claimed symbol, checked against the on-chain contract symbol. */
  readonly symbol?: string;
};

/**
 * A dApp's Solana request: one `solana-sign` covers a batch of transactions (signed sequentially —
 * each prompts) or a `solana.message` raw-message signature.
 */
export type SolanaSignInput = {
  readonly method: "solana-sign";
  readonly origin: DappOrigin | QrOrigin;
  readonly account: SolanaAccount;
  readonly network: string;
  readonly request:
    | {
        readonly kind: "transactions";
        /** Serialized transactions as the Wallet Standard passes them. */
        readonly transactions: ReadonlyArray<Uint8Array>;
        readonly send: boolean;
      }
    | {
        readonly kind: "message";
        readonly message: Uint8Array;
        /** Set for a Sign In With Solana request; `message` is its text. */
        readonly signIn?: SignInFields;
      };
};

/**
 * A dApp's Bitcoin request: a BIP-322 simple message signature, or a batch of PSBTs signed one
 * after another under one approval (`send` also finalizes and broadcasts each).
 */
export type BitcoinSignInput =
  | {
      readonly method: "bitcoin-sign";
      readonly origin: DappOrigin;
      readonly account: BitcoinAccount;
      readonly network: string;
      readonly request: { readonly kind: "message"; readonly message: string };
    }
  | {
      readonly method: "bitcoin-sign";
      readonly origin: DappOrigin | QrOrigin;
      readonly account: BitcoinGroup;
      readonly network: string;
      readonly request: {
        readonly kind: "psbt";
        readonly psbts: ReadonlyArray<BitcoinPsbtInput>;
        readonly send: boolean;
      };
    };

export type RequestInput =
  | ChainRequestInput
  | PayInput
  | ZapInput
  | EvmSignInput
  | TronSignInput
  | NostrSignInput
  | NostrDecryptInput
  | WeblnInvoiceInput
  | WatchAssetInput
  | SolanaSignInput
  | BitcoinSignInput
  | SparkDepositInput
  | SparkExitInput
  | SparkDepositRefundInput
  | SparkUnilateralExitInput;

/**
 * What `amount: "max"` resolves to for a send, quoted without creating a request — read-only:
 * nothing is reserved, persisted or signed. `send` only; Spark `pay`/`spark-deposit` max are out of
 * scope.
 */
export type MaxSendQuote = {
  /** What `amount: "max"` resolves to for these params, in the asset's base units. */
  readonly amount: bigint;
  /** Exactly the fee value `PendingRequest.display` carries for the same build. */
  readonly fee: DisplayIntent["fee"];
  /**
   * The build's checks, assembled as `prepare` assembles them — no simulation, risk scan or
   * phishing result.
   */
  readonly checks: ReadonlyArray<RequestCheckCode>;
  /** TRON only — the value `PendingRequest.tronFee` carries for the same build. */
  readonly tronFee?: TronFeeQuote;
};

/** `approve` of a `nostr-sign` request: the signed event. */
export type NostrSignResult = {
  readonly kind: "nostr.event";
  readonly event: Event;
};

/**
 * `nostr-sign` display: the kind, a content preview, the tag count, and whether consent can be
 * remembered.
 */
export type NostrDisplay = {
  readonly kind: "nostr.event";
  readonly eventKind: number;
  readonly preview: string;
  readonly tagCount: number;
  readonly rememberable: boolean;
};

/** `approve` of a `nostr-decrypt` request: the decrypted plaintext. */
export type NostrDecryptResult = {
  readonly kind: "nostr.decrypt";
  readonly plaintext: string;
};

/** `nostr-decrypt` display: protocol metadata only — never ciphertext or plaintext. */
export type NostrDecryptDisplay = {
  readonly kind: "nostr.decrypt";
  readonly scheme: "nip04" | "nip44";
  readonly peer: string;
  readonly maxConsent: "session";
};

/** `approve` of a `webln-invoice` request: the created invoice's BOLT11 payment request. */
export type WeblnInvoiceResult = {
  readonly kind: "lightning.invoice";
  readonly paymentRequest: string;
};

/** `solana-sign` display: each transaction's decode (fee payer + transfers) or the raw message. */
export type SolanaDisplay = {
  readonly kind: "solana.sign";
  readonly send: boolean;
  readonly count: number;
  readonly transactions: ReadonlyArray<DisplayIntent>;
  /** A message request's content — text, or raw bytes when it is not UTF-8. */
  readonly message?: MessageContent;
  readonly signIn?: SignInFields;
};

/** `approve` of a `solana-sign` request: the signatures (or signed transactions) per input. */
export type SolanaSignResult =
  | {
      readonly kind: "solana.transactions";
      readonly send: boolean;
      readonly signatures?: ReadonlyArray<string>;
      readonly signedTransactions?: ReadonlyArray<Uint8Array>;
      /** Where the batch stopped; `signatures` holds exactly the ids that went out. */
      readonly stopped?: {
        readonly index: number;
        readonly reason: "refused" | "not-sent";
        readonly error: string;
      };
    }
  | { readonly kind: "solana.message"; readonly signature: Uint8Array };

/** `bitcoin-sign` display: the message text, or each PSBT's decode. */
export type BitcoinDisplay = {
  readonly kind: "bitcoin.sign";
  readonly message?: MessageContent;
  readonly psbts?: ReadonlyArray<DisplayIntent>;
  readonly send?: boolean;
};

/**
 * `approve` of a `bitcoin-sign` request: the BIP-322 simple signature (base64 of the witness), or
 * the signed PSBTs and, when sent, their txids.
 */
export type BitcoinSignResult =
  | { readonly kind: "bitcoin.message"; readonly signature: string }
  | {
      readonly kind: "bitcoin.psbts";
      readonly signedPsbts: ReadonlyArray<Uint8Array>;
      readonly txids: ReadonlyArray<string>;
      /** Where the batch stopped; `txids` holds exactly the ids that went out. */
      readonly stopped?: {
        readonly index: number;
        readonly reason: "refused" | "not-sent";
        readonly error: string;
      };
    };

/** `approve` of a `watch-asset` request: the token was added. */
export type TokenWatchResult = { readonly kind: "token.watch" };

/** `watch-asset` display: the token as read on-chain; `verified` means it is in the built-in table. */
export type TokenWatchDisplay = {
  readonly kind: "token.watch";
  readonly network: string;
  readonly address: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly verified: boolean;
};

/** `webln-invoice` display: the requested amount and memo. */
export type LightningInvoiceDisplay = {
  readonly kind: "lightning.invoice";
  readonly amountSats: number;
  readonly memo?: string;
};

const BLIND_SIGNING_DISABLED_MESSAGE = "blind signing is turned off for this vault";

/** `approve` refused a blind request for a vault whose owner has not allowed blind signing. */
export class BlindSigningDisabledError extends Error {
  constructor() {
    super(BLIND_SIGNING_DISABLED_MESSAGE);
    this.name = "BlindSigningDisabledError";
  }
}

/**
 * The max recomputed at approval differs from what the prepared request carries: the request was
 * rebuilt under the same id and is back at `awaiting-approval` — review the new amount and approve
 * again.
 */
export class AmountChangedError extends Error {
  constructor() {
    super("the maximum amount changed while the request waited — review it again");
    this.name = "AmountChangedError";
  }
}

/**
 * The approval-time re-simulation differs from the prepared outcome; the request went back to
 * `awaiting-approval` with the fresh result and stays approvable.
 */
export class SimulationChangedError extends Error {
  constructor() {
    super("the simulation changed while the request waited — review it again");
    this.name = "SimulationChangedError";
  }
}

/**
 * What the user must have confirmed for a request to be approved: its `danger` findings and every
 * recorded check. The host passes back the codes it showed, so a finding that appeared after the
 * approval screen was drawn is never confirmed unseen.
 */
export type RequestAcknowledgement = {
  readonly risk: ReadonlyArray<RiskFinding["code"]>;
  readonly checks: ReadonlyArray<RequestCheckCode>;
};

export type ApproveOptions = {
  /** The factor for requests that sign with a secret; requests that do not take none. */
  readonly verify?: SendParams["verify"];
  /** Required, and exact, whenever {@link requiredAcknowledgement} is not empty. */
  readonly acknowledged?: RequestAcknowledgement;
  /**
   * Optional consent scope for `nostr-sign` (`once`/`always`) or `nostr-decrypt`
   * (`once`/`session`).
   */
  readonly consent?: NostrSignConsent | NostrDecryptConsent;
};

/** The acknowledgement `approve` requires for the request as it stands now. */
export const requiredAcknowledgement = (
  request: Pick<PendingRequest, "risk" | "checks">,
): RequestAcknowledgement => ({
  risk: request.risk.filter((finding) => finding.level === "danger").map((finding) => finding.code),
  checks: request.checks,
});

const sameCodes = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  const codes = new Set(a);
  return codes.size === new Set(b).size && b.every((code) => codes.has(code));
};

const NOTHING_ACKNOWLEDGED: RequestAcknowledgement = { risk: [], checks: [] };

const acknowledges = (
  request: Pick<PendingRequest, "risk" | "checks">,
  acknowledged: RequestAcknowledgement | undefined,
): boolean => {
  const required = requiredAcknowledgement(request);
  const given = acknowledged ?? NOTHING_ACKNOWLEDGED;
  return sameCodes(required.risk, given.risk) && sameCodes(required.checks, given.checks);
};

/**
 * `approve` was called without confirming exactly the request's current danger findings and checks.
 * The request stays `awaiting-approval`; `required` is what to show and pass back.
 */
export class AcknowledgementRequiredError extends Error {
  readonly required: RequestAcknowledgement;

  constructor(required: RequestAcknowledgement) {
    super("the request has findings the user has not acknowledged");
    this.name = "AcknowledgementRequiredError";
    this.required = required;
  }
}

function assertAcknowledged(
  request: Pick<PendingRequest, "risk" | "checks">,
  acknowledged: RequestAcknowledgement | undefined,
): void {
  if (!acknowledges(request, acknowledged)) {
    throw new AcknowledgementRequiredError(requiredAcknowledgement(request));
  }
}

export type { RequestStage } from "./stage.ts";

export type PendingRequest = {
  readonly id: string;
  readonly origin: RequestOrigin;
  /** Only supplied to the synchronous app review check. Never published or persisted. */
  readonly appTypedData?: {
    readonly signer: string;
    readonly source: string;
    /** Bind this approval to its owning flow during the synchronous review. */
    readonly cancelOn: (signal: AbortSignal) => void;
  };
  readonly method: RequestMethod;
  readonly account:
    | AccountRef
    | SparkAccountRef
    | NostrKeyRef
    | SolanaAccount
    | BitcoinAccount
    | BitcoinGroup;
  readonly network: string;
  readonly stage: RequestStage;
  /** Decoded locally from the exact content that will be signed; `family` tells the shapes apart. */
  readonly display:
    | DisplayIntent
    | SparkDisplay
    | NostrDisplay
    | NostrDecryptDisplay
    | LightningInvoiceDisplay
    | TokenWatchDisplay
    | SolanaDisplay
    | BitcoinDisplay;
  /** `unverifiable` as soon as any check is recorded; `approve` requires each to be acknowledged. */
  readonly verification: "verified" | "unverifiable";
  readonly checks: ReadonlyArray<RequestCheckCode>;
  /**
   * Recipient risk; independent of `verification`. `approve` requires each `danger` to be
   * acknowledged.
   */
  readonly risk: ReadonlyArray<RiskFinding>;
  /** Present for simulated requests: sends and dApp transactions; absent otherwise. */
  readonly simulation?: SimulationOutcome;
  /** The risk scan's outcome — present iff scanning is enabled and the request is scannable. */
  readonly riskScan?: RiskScanOutcome;
  /** The TRON fee quote a tron send built — bandwidth, activation and energy detail. */
  readonly tronFee?: TronFeeQuote;
  /**
   * The accounts a Solana transaction creates with the signer's lamports, with each rent — present
   * only when the list is non-empty.
   */
  readonly solana?: { readonly accountCreations: ReadonlyArray<SolanaAccountCreation> };
  /**
   * The Bitcoin build summary — present on Bitcoin sends, replacements (speed-up/cancel) and CPFP
   * children; display-only.
   */
  readonly bitcoin?: BitcoinBuildSummary;
  /** When `simulation` was produced (ms); one older than {@link RESIMULATE_AFTER_MS} re-runs. */
  readonly simulatedAt?: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** The resolved broadcast channel of an EVM transaction request. */
  readonly broadcast?: BroadcastChannel;
  /**
   * The transaction being replaced or accelerated; absent for a plain send and for a CPFP whose
   * parent is untracked.
   */
  readonly target?: string;
  /** The tracked transaction once submitted. */
  readonly txId?: string;
  readonly error?: string;
};

export type RequestControllerState = {
  readonly requests: Record<string, PendingRequest>;
};

export type RequestControllerOptions = {
  readonly transactions: TransactionController;
  /** The full controller: its payment methods are reachable only through this pipeline. */
  /**
   * The Spark controller; absent → every Spark method (`pay`, `zap`, `webln-invoice`,
   * `spark-deposit`, `spark-exit`, `spark-deposit-refund`, `spark-unilateral-exit`) is refused at
   * prepare, before any I/O.
   */
  readonly spark?: SparkController;
  readonly addressBook: AddressBookController;
  /** The session EngineStore — the engine opens it once per unlock and closes it on lock. */
  readonly openStore: () => Promise<EngineStore>;
  readonly fetch: typeof globalThis.fetch;
  readonly random: (n: number) => Uint8Array;
  readonly now: () => number;
  readonly setTimer: (ms: number, fn: () => unknown) => () => void;
  readonly logger: EngineLogger;
  /** Signs a Nostr event for `nostr-sign` — `nostr(wallet).signer(ref).signEvent`. */
  readonly nostrSign: (ref: NostrKeyRef, event: UnsignedEvent) => Promise<Event>;
  /** Decrypts a NIP-04 or NIP-44 payload after explicit user consent. */
  readonly nostrDecrypt?: (
    ref: NostrKeyRef,
    scheme: "nip04" | "nip44",
    peer: string,
    ciphertext: string,
  ) => Promise<string>;
  /** Persists eligible signing-kind consent or grants in-memory session decryption consent. */
  readonly nostrConsent?: {
    readonly rememberKind: (origin: string, ref: NostrKeyRef, kind: number) => Promise<void>;
    readonly grantSessionDecrypt: (origin: string, ref: NostrKeyRef) => void;
  };
  readonly phishing: Pick<PhishingController, "check">;
  /** Sweep idle grants at effect boundaries even when the platform suspended timers. */
  readonly recheckConnection?: (origin: string) => void;
  /** Reads a token's metadata and adds it to the tracked list, for `watch-asset`. */
  readonly tokens: {
    readonly metadata: (
      network: string,
      address: string,
    ) => Promise<{ readonly symbol: string; readonly decimals: number }>;
    readonly add: (network: string, address: string, provenance?: TokenProvenance) => Promise<void>;
  };
  /**
   * The vault's blind-signing setting (`WalletSnapshot.blindSigning`); `approve` refuses a blind
   * request while it is off, and the kernel enforces it again.
   */
  readonly blindSigning: () => boolean;
  /**
   * The scanner for `network`, or `undefined` when that network is not scanned; absent, no request
   * is scanned. A scan never throws and never gates: its outcome only adds findings.
   */
  readonly riskScan?: (network: string) => RiskScanner | undefined;
  /** Simulates one `solana-sign` transaction for display; failures are the caller's `unavailable`. */
  readonly simulateSolana: (
    account: SolanaAccount,
    network: string,
    message: Uint8Array,
  ) => Promise<SimulationOutcome>;
  /** Signs/broadcasts a `solana-sign` request — `chains.sign` per tx, then the Solana adapter. */
  readonly solanaSign: (
    account: { readonly walletId: string; readonly groupIndex: number; readonly address: string },
    network: string,
    request: SolanaSignInput["request"],
    verify: SendParams["verify"],
    commit: () => void,
  ) => Promise<SolanaSignResult>;
  /** Signs a `bitcoin-sign` message — `chains.sign` with the account's template. */
  readonly bitcoinSign: (
    account: BitcoinAccount,
    network: string,
    request: { readonly kind: "message"; readonly message: string },
    verify: SendParams["verify"],
  ) => Promise<BitcoinSignResult>;
  /** Adds the group's derivation data to a dApp's PSBTs; refuses inputs that are not its own. */
  readonly bitcoinPrepare: (
    account: BitcoinGroup,
    network: string,
    psbts: ReadonlyArray<BitcoinPsbtInput>,
  ) => Promise<ReadonlyArray<PreparedBitcoinPsbt>>;
  /** Signs (and with `send` broadcasts) the prepared PSBTs. */
  readonly bitcoinSignPsbts: (
    account: BitcoinGroup,
    network: string,
    prepared: ReadonlyArray<PreparedBitcoinPsbt>,
    send: boolean,
    verify: SendParams["verify"],
    commit: () => void,
  ) => Promise<BitcoinSignResult>;
};

/** Requests expire this long after creation. */
export const REQUEST_TTL_MS = 10 * 60 * 1000;

/** A simulation older than this is re-run at approval before any signing. */
export const RESIMULATE_AFTER_MS = 60_000;

/** What approval needs from a prepared request, whichever kind it is. */
type Run =
  | {
      /** A funds or signature request needs the unlock factor at `submit`. */
      readonly factor: "required";
      /** The tracked transaction `submit` creates (chain requests only). */
      readonly txId?: string;
      readonly staleReason: () => string | undefined | Promise<string | undefined>;
      /** Present on a `"max"` build — see `PreparedRequest.maxChanged`. */
      readonly maxChanged?: () => Promise<boolean>;
      /**
       * `commit` moves the request to `signed` — the point of no return. Call it immediately (no
       * await in between) before anything is broadcast or sent; it throws when the request was
       * invalidated, and then nothing may be sent.
       */
      readonly submit: (
        verify: SendParams["verify"],
        commit: () => void,
      ) => Promise<
        | TrackedTransaction
        | SparkResult
        | SignatureResult
        | SignedTransactionResult
        | SolanaSignResult
        | BitcoinSignResult
      >;
      readonly release: () => void;
    }
  | {
      /** `nostr-sign` is not per-event verifiable (WD-065) — `submit` takes no factor. */
      readonly factor: "none";
      readonly txId?: string;
      readonly staleReason: () => string | undefined | Promise<string | undefined>;
      readonly maxChanged?: () => Promise<boolean>;
      readonly submit: (
        consent?: NostrSignConsent | NostrDecryptConsent,
        assertSigning?: () => void,
      ) => Promise<NostrSignResult | NostrDecryptResult | WeblnInvoiceResult | TokenWatchResult>;
      readonly release: () => void;
    };

/**
 * An approval-time re-simulation: the intent the fresh outcome is assessed against, the request's
 * own checks and risk without the last simulation's findings, and the re-run itself.
 */
type Resimulation = {
  readonly intent: Pick<DisplayIntent, "outflows" | "verifiability">;
  readonly checks: ReadonlyArray<RequestCheckCode>;
  readonly risk: ReadonlyArray<RiskFinding>;
  readonly run: () => Promise<SimulationOutcome>;
};

type Built = {
  readonly signer?: string;
  readonly account:
    | AccountRef
    | SparkAccountRef
    | NostrKeyRef
    | SolanaAccount
    | BitcoinAccount
    | BitcoinGroup;
  readonly network: string;
  readonly display:
    | DisplayIntent
    | SparkDisplay
    | NostrDisplay
    | NostrDecryptDisplay
    | LightningInvoiceDisplay
    | TokenWatchDisplay
    | SolanaDisplay
    | BitcoinDisplay;
  readonly checks: ReadonlyArray<RequestCheckCode>;
  readonly risk: ReadonlyArray<RiskFinding>;
  readonly simulation?: SimulationOutcome;
  readonly broadcast?: BroadcastChannel;
  /** The scan subject a built transaction offers the risk service; `"unsupported"` scans as such. */
  readonly scan?: RiskScanSubject | "unsupported";
  /** The TRON fee quote — set only by a tron send build. */
  readonly tronFee?: TronFeeQuote;
  /** Solana account creations — set only by a solana build whose message creates accounts. */
  readonly solana?: { readonly accountCreations: ReadonlyArray<SolanaAccountCreation> };
  /** The Bitcoin build summary — set only by a bitcoin build. */
  readonly bitcoin?: BitcoinBuildSummary;
  /** Present when `simulation` can be re-run at approval. */
  readonly resimulation?: Resimulation;
  readonly run: Run;
};

/** What an approved request resolves with, whichever kind it is. */
export type RequestResult =
  | TrackedTransaction
  | SparkResult
  | SignatureResult
  | SignedTransactionResult
  | NostrSignResult
  | NostrDecryptResult
  | WeblnInvoiceResult
  | TokenWatchResult
  | SolanaSignResult
  | BitcoinSignResult;

type Settler = {
  readonly promise: Promise<RequestResult>;
  readonly resolve: (value: RequestResult) => void;
  readonly reject: (error: Error) => void;
};

type TypedRequest = Extract<SignRequest, { kind: "evm.typed-data" }>;

const sameAccount = (a: AccountRef, b: TypedRequest["account"]): boolean =>
  a.kind === "hd"
    ? b.kind === "hd" &&
      a.walletId === b.walletId &&
      a.groupIndex === b.groupIndex &&
      a.template === b.template
    : b.kind === "imported" && a.keyId === b.keyId && a.family === b.family;

/** Never let an app retain a writable reference to the signing account or replace reviewed bytes. */
const snapshotTyped = (source: EvmSignInput, request: TypedRequest) => {
  const account = Object.freeze({ ...source.account });
  const { network, typedData } = request;
  const input: EvmSignInput = {
    ...source,
    account,
    network,
    request: Object.freeze({ kind: "evm.typed-data", account, network, typedData }),
  };
  const assertUnchanged = (): void => {
    const live = source.request;
    if (
      source.method !== "evm-sign" ||
      live.kind !== "evm.typed-data" ||
      source.network !== network ||
      live.network !== network ||
      live.typedData !== typedData ||
      !sameAccount(account, source.account) ||
      !sameAccount(account, live.account)
    ) {
      throw new WalletError("invalid-input", "the app signing request changed");
    }
  };
  return { input, typedData, assertUnchanged };
};

type Entry = {
  readonly prepared: Run;
  readonly assertUnchanged?: () => void;
  readonly stopTimer: () => void;
  readonly resimulation?: Resimulation;
  /** The input and app the request was built from — a `"max"` rebuild re-runs `build` with them. */
  readonly input: RequestInput;
  readonly app?: AppOrigin;
};

const originKey = (origin: DappOrigin): string => `origin:${origin.origin}`;

/** The one busy key every QR request claims — a signer handles a single scanned request at once. */
const QR_BUSY_KEY = "origin:qr";

/**
 * The decoded intents a display carries: a solana batch's per-transaction decodes, a bitcoin
 * batch's per-PSBT decodes, the single intent of every other decoded display — none for the
 * non-intent displays (spark, nostr, invoice, token watch).
 */
const displayIntents = (display: Built["display"]): ReadonlyArray<DisplayIntent> => {
  if ("warnings" in display) {
    return [display];
  }
  if (display.kind === "solana.sign") {
    return display.transactions;
  }
  if (display.kind === "bitcoin.sign") {
    return display.psbts ?? [];
  }
  return [];
};

/** A message request's content: its UTF-8 text with any sign-in parse, else the raw bytes. */
const messageContent = (message: Uint8Array, signIn: SignInParse | undefined): MessageContent => {
  const text = utf8Text(message);
  if (text === undefined) {
    return { kind: "bytes", hex: `0x${bytesToHex(message)}` };
  }
  return signIn === undefined ? { kind: "text", text } : { kind: "text", text, signIn };
};

const solanaIntent = (
  account: SolanaAccount,
  network: string,
  message: Uint8Array,
): DisplayIntent => {
  const request = normalizeSolana(
    {
      kind: "solana.transaction",
      network,
      account: {
        kind: "hd",
        walletId: account.walletId,
        groupIndex: account.groupIndex,
        template: "solana.bip44-change",
      },
      message,
    },
    account.address,
  );
  if (request.kind !== "solana.transaction") {
    throw new Error("not a transaction");
  }
  return decodeSolana(request, account.address, undefined);
};

/** The transaction's declared lamport outflows are swallowed whole by its maximum fee. */
const feeExceedsLamports = (intent: DisplayIntent): boolean => {
  if (intent.fee === undefined) {
    return false;
  }
  const lamports = intent.outflows
    .filter((f) => f.amount.asset === SOLANA_NATIVE_ASSET)
    .reduce((a, f) => a + BigInt(f.amount.amount), 0n);
  return lamports > 0n && feeReachesAmount(BigInt(intent.fee.max.amount), lamports);
};

/** Nothing declared and nothing checkable: what a transaction that did not decode counts as. */
const OPAQUE_INTENT: Pick<DisplayIntent, "outflows" | "verifiability"> = {
  outflows: [],
  verifiability: "opaque",
};

/** A single Solana message as the scan subject; a wire the contract cannot carry is unsupported. */
const solanaScanSubject = (message: Uint8Array): RiskScanSubject | "unsupported" => {
  const wire = unsignedSolanaWire(message);
  const [feePayer] = parseCompiledMessage(message).staticAccounts;
  return wire.length > RISK_SCAN_TRANSACTION_MAX_BYTES || feePayer === undefined
    ? "unsupported"
    : { kind: "solana", from: feePayer, transaction: base58.encode(wire) };
};

/**
 * Merges a simulation's assessment into a built request and keeps the pre-simulation checks, risk
 * and intent on `resimulation`, so an approval-time re-run assesses the same way.
 */
const withSimulation = (
  built: Built,
  intent: Pick<DisplayIntent, "outflows" | "verifiability">,
  simulation: SimulationOutcome | undefined,
  resimulate?: () => Promise<SimulationOutcome>,
): Built => {
  if (simulation === undefined) {
    return built;
  }
  const assessed = assessSimulation(intent, simulation);
  return {
    ...built,
    checks: collectChecks([...built.checks, ...assessed.checks]),
    risk: mergeRisk(built.risk, assessed.risk),
    simulation,
    ...(resimulate === undefined
      ? {}
      : {
          resimulation: {
            intent,
            checks: built.checks,
            risk: built.risk,
            run: resimulate,
          },
        }),
  };
};

/**
 * The checks `prepare` assembles for a chain build: a partial decode flag plus the route's own — no
 * simulation, risk scan or phishing result. Shared by the build paths and `quoteMaxSend`.
 */
const routeChecks = (
  prepared: Pick<PreparedRequest, "intent" | "checks">,
): ReadonlyArray<RequestCheckCode> =>
  collectChecks([
    prepared.intent.verifiability === "full" ? undefined : "decode-partial",
    ...prepared.checks,
  ]);

/** The input's external origin — a dApp's or a scanned QR request's — when it carries one. */
const signOriginOf = (input: RequestInput): DappOrigin | QrOrigin | undefined =>
  "origin" in input ? input.origin : undefined;

/** Terminal events and the stage and sign-log outcome each maps to. */
const END_OUTCOMES = {
  reject: "rejected",
  fail: "failed",
  expire: "expired",
  invalidate: "invalidated",
} as const satisfies Partial<Record<RequestEvent, SignLogOutcome>>;

type EndEvent = keyof typeof END_OUTCOMES;

/** The `RequestEndedError` stage for a request that can no longer proceed. */
const endedStage = (request: PendingRequest | undefined): RequestEndedError["stage"] => {
  switch (request?.stage) {
    case "rejected":
    case "failed":
    case "expired":
    case "invalidated":
      return request.stage;
    default:
      return "invalidated";
  }
};

/** A `prepare` still building: invalidation voids it so it never reaches the state. */
type Preparing = {
  readonly origin: DappOrigin | undefined;
  voided: boolean;
};

const transactionVsize = (bytes: Uint8Array): number => {
  const tx = Transaction.fromRaw(bytes, {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  const total = tx.toBytes(true, true).length;
  const base = tx.toBytes(true, false).length;
  return Math.ceil((base * 3 + total) / 4);
};

export class RequestController extends Controller<RequestControllerState> {
  private readonly options: RequestControllerOptions;
  private readonly entries = new Map<string, Entry>();
  private readonly log: SignLog;
  private readonly settlers = new Map<string, Settler>();
  /** Original transaction id → the unfinished request replacing or accelerating it. */
  private readonly targets = new Map<string, string>();
  /** Requests still being built, request id → the prepare in flight. */
  private readonly preparing = new Map<string, Preparing>();
  private generation = 0;
  private locked = true;

  constructor(options: RequestControllerOptions) {
    super({ name: "requests", defaultState: () => ({ requests: {} }) });
    this.options = options;
    this.log = createSignLog(options.logger);
  }

  async init(): Promise<void> {
    this.generation += 1;
    this.locked = false;
    for (const preparing of this.preparing.values()) {
      preparing.voided = true;
    }
    this.preparing.clear();
    this.entries.clear();
    this.targets.clear();
    this.settlers.clear();
    this.update(() => ({ requests: {} }));
    this.log.open(await this.options.openStore());
  }

  async destroy(): Promise<void> {
    this.lock();
    await Promise.resolve();
  }

  /** Capture before asynchronous app preflight. The returned check rejects even a switch back. */
  readonly checkpoint = (): (() => void) => {
    const { generation } = this;
    return () => {
      if (generation !== this.generation) {
        throw new RequestEndedError("invalidated", "the request session changed", false);
      }
    };
  };

  /** Locking is not consent: every unfinished request becomes `invalidated` and frees its resources. */
  lock(): void {
    this.locked = true;
    this.invalidateAll();
    this.log.close();
  }

  /**
   * Locking, unlocking and switching account group void every unfinished request (requests.mdx
   * invariant 1).
   */
  invalidateAll(): void {
    this.generation += 1;
    for (const preparing of this.preparing.values()) {
      preparing.voided = true;
    }
    for (const [id, request] of Object.entries(this.getState().requests)) {
      if (nextStage(request.stage, "invalidate") !== undefined) {
        this.end(id, "invalidate");
      }
    }
  }

  /** A page navigated away, was revoked or changed network: its unfinished requests are void. */
  invalidateOrigin(origin: string): void {
    for (const preparing of this.preparing.values()) {
      if (preparing.origin?.origin === origin) {
        preparing.voided = true;
      }
    }
    for (const [id, request] of Object.entries(this.getState().requests)) {
      if (
        nextStage(request.stage, "invalidate") !== undefined &&
        dappOf(request.origin)?.origin === origin
      ) {
        this.end(id, "invalidate");
      }
    }
  }

  /** The signature record, newest first. */
  async signLog(): Promise<ReadonlyArray<SignLogEntry>> {
    return this.log.list();
  }

  async clearSignLog(): Promise<void> {
    await this.log.clear();
  }

  /** Only an app may check the assembled request synchronously before it becomes approvable. */
  async prepare(
    source: RequestInput,
    app?: AppOrigin,
    check?: (request: PendingRequest) => void,
  ): Promise<PendingRequest> {
    if (this.locked) {
      throw new WalletError("locked", "requests require an unlocked vault");
    }
    if (check !== undefined && app === undefined) {
      throw new Error("only an app can check a request before publication");
    }
    const snapshot =
      check !== undefined &&
      source.method === "evm-sign" &&
      source.request.kind === "evm.typed-data"
        ? snapshotTyped(source, source.request)
        : undefined;
    const input = snapshot?.input ?? source;
    if (app !== undefined && !isAppOrigin(app)) {
      throw new Error("an app request needs a well-formed app id");
    }
    const id = newRequestId(this.options.random);
    // A transaction can have one unfinished replacement at a time; claimed synchronously so two
    // concurrent prepares cannot both pass.
    const target =
      "txId" in input
        ? input.txId
        : input.method === "cpfp"
          ? this.options.transactions.txByHash(input.network, input.txid)?.id
          : undefined;
    const origin = signOriginOf(input);
    if (app !== undefined && origin !== undefined) {
      throw new Error("an app request cannot carry a dApp origin");
    }
    if (
      origin !== undefined &&
      origin.kind !== "qr" &&
      ((input.method === "send" && input.amount === "max") ||
        (input.method === "pay" && (input.amountSats === "max" || input.token?.amount === "max")) ||
        (input.method === "spark-deposit" && input.amountSats === "max"))
    ) {
      throw new Error("a dApp request cannot ask for the maximum amount");
    }
    /* A pinned nonce only makes sense on an app's transaction: it pins what its signer must
       broadcast — refusing before any claim keeps a dApp or internal caller from pinning one. */
    if ("nonce" in input && input.nonce !== undefined) {
      if (!Number.isSafeInteger(input.nonce) || input.nonce < 0) {
        throw new Error("a request nonce is a safe non-negative integer");
      }
      if (
        app === undefined ||
        input.method !== "evm-sign" ||
        input.request.kind !== "evm.transaction"
      ) {
        throw new Error("a pinned nonce is only valid on an app request for an EVM transaction");
      }
    }
    if (
      input.method === "evm-sign" &&
      input.broadcast !== undefined &&
      input.request.kind !== "evm.transaction"
    ) {
      throw new ChainError("invalid-request", "a broadcast channel is only valid on a transaction");
    }
    /* A QR origin is not a page — no phishing check applies to it. */
    const originStatus =
      origin === undefined || origin.kind === "qr"
        ? "clear"
        : this.options.phishing.check(dappUrl(origin));
    if (originStatus === "blocked") {
      throw new Error(PHISHING_BLOCKED_MESSAGE);
    }
    if (origin !== undefined) {
      /* A QR request claims the one shared qr busy key — only one scanned request may be in
         flight; a dApp origin keys on its own origin so each page gets one request. */
      const key = origin.kind === "qr" ? QR_BUSY_KEY : originKey(origin);
      if (this.targets.has(key)) {
        throw new OriginBusyError(origin.kind === "qr" ? "qr" : origin.origin);
      }
      this.targets.set(key, id);
    }
    if (target !== undefined) {
      if (this.targets.has(target)) {
        throw new Error(`transaction ${target} already has an unfinished replacement request`);
      }
      this.targets.set(target, id);
    }
    const preparing: Preparing = {
      origin: origin !== undefined && origin.kind !== "qr" ? origin : undefined,
      voided: false,
    };
    this.preparing.set(id, preparing);
    let built: Built | undefined;
    let request: PendingRequest;
    let owner: AbortSignal | undefined;
    let resimulation: Resimulation | undefined;
    try {
      built = await this.build(input, id, app);
      const scanOutcome = await this.scan(built);
      this.recheck(origin);
      const createdAt = this.options.now();
      const assembled = this.assemble(built, origin, originStatus, scanOutcome);
      ({ resimulation } = assembled);
      const { checks } = assembled;
      request = {
        id,
        origin: origin ?? app ?? { kind: "internal" },
        method: input.method,
        account: built.account,
        network: built.network,
        ...(target === undefined ? {} : { target }),
        stage: "awaiting-approval",
        display: built.display,
        verification: assembled.verification,
        checks,
        risk: assembled.risk,
        ...(scanOutcome === undefined ? {} : { riskScan: scanOutcome }),
        ...(built.simulation === undefined
          ? {}
          : { simulation: built.simulation, simulatedAt: createdAt }),
        ...(built.tronFee === undefined ? {} : { tronFee: built.tronFee }),
        ...(built.solana === undefined ? {} : { solana: built.solana }),
        ...(built.bitcoin === undefined ? {} : { bitcoin: built.bitcoin }),
        ...(built.broadcast === undefined ? {} : { broadcast: built.broadcast }),
        createdAt,
        expiresAt: createdAt + REQUEST_TTL_MS,
      };
      if (!preparing.voided) {
        snapshot?.assertUnchanged();
        // Compare the private snapshot directly; no source or derived review data enters state.
        check?.(
          snapshot === undefined || built.signer === undefined
            ? request
            : {
                ...request,
                appTypedData: {
                  signer: built.signer,
                  source: snapshot.typedData,
                  cancelOn: (signal) => {
                    owner = signal;
                  },
                },
              },
        );
      }
      if (preparing.voided || owner?.aborted === true) {
        throw new RequestEndedError(
          "invalidated",
          "the request was invalidated while it was being prepared",
          false,
        );
      }
    } catch (error) {
      this.unclaim(id);
      built?.run.release();
      if (check !== undefined && error instanceof ChainError) {
        throw new WalletError("invalid-input", "the app signing request is invalid");
      }
      throw error;
    } finally {
      this.preparing.delete(id);
    }
    const stopTimer = this.options.setTimer(REQUEST_TTL_MS, () => {
      if (this.getState().requests[id]?.stage === "awaiting-approval") {
        this.end(id, "expire");
      }
    });
    // Subscribe before the first notification, even if an adapter delays returning the id.
    const signal = owner;
    const cancel = () => {
      this.end(id, "reject");
    };
    signal?.addEventListener("abort", cancel, { once: true });
    this.entries.set(id, {
      prepared: built.run,
      ...(snapshot === undefined ? {} : { assertUnchanged: snapshot.assertUnchanged }),
      stopTimer: () => {
        signal?.removeEventListener("abort", cancel);
        stopTimer();
      },
      ...(resimulation === undefined ? {} : { resimulation }),
      input,
      ...(app === undefined ? {} : { app }),
    });
    this.openSettler(id);
    this.put(request);
    return request;
  }

  /**
   * Read-only: what `amount: "max"` resolves to for these params, without creating a request —
   * nothing is reserved, persisted or signed, no id is allocated and no timer or settler opens. The
   * typed refusals are exactly those `prepare` raises for the same max send (they come from the
   * same code); `fee`, `checks` and `tronFee` are what the request would display, except `checks`
   * carries no simulation, risk scan or phishing result. `send` only — Spark `pay`/`spark-deposit`
   * max are out of scope — and internal: there is no origin.
   */
  async quoteMaxSend(
    params: Omit<
      Extract<RequestInput, { readonly method: "send" }>,
      "amount" | "method" | "origin"
    >,
  ): Promise<MaxSendQuote> {
    if (this.locked) {
      throw new Error("requests require an unlocked vault");
    }
    const quote = await this.options.transactions.quoteMaxSend(params);
    return {
      amount: quote.amount,
      fee: quote.intent.fee,
      checks: routeChecks(quote),
      ...(quote.tronFee === undefined ? {} : { tronFee: quote.tronFee }),
    };
  }

  /**
   * Resolves with what `approve` returned, or rejects with `RequestEndedError` when the request
   * ends any other way — how a dApp's pending call learns the outcome.
   */
  async outcome(id: string): Promise<RequestResult> {
    const settler = this.settlers.get(id);
    if (settler === undefined) {
      throw new Error(`unknown request ${id}`);
    }
    return settler.promise;
  }

  private openSettler(id: string): void {
    const holder: { resolve?: Settler["resolve"]; reject?: Settler["reject"] } = {};
    const promise = new Promise<RequestResult>((resolve, reject) => {
      holder.resolve = resolve;
      holder.reject = reject;
    });
    // The caller may never ask; marking it observed keeps a rejection from surfacing.
    void Promise.allSettled([promise]);
    this.settlers.set(id, {
      promise,
      resolve: (value) => holder.resolve?.(value),
      reject: (error) => holder.reject?.(error),
    });
  }

  private settle(id: string, result: RequestResult | Error): void {
    const settler = this.settlers.get(id);
    if (settler === undefined) {
      return;
    }
    if (result instanceof Error) {
      settler.reject(result);
    } else {
      settler.resolve(result);
    }
  }

  /** The Spark controller, or a prepare-time refusal on a Spark-less engine. */
  private mustSpark(): SparkController {
    const { spark } = this.options;
    if (spark === undefined) {
      throw new SparkControllerError("unsupported", "Spark is not enabled on this engine");
    }
    return spark;
  }

  /** The bitcoin network `account`'s Spark network settles on; any other pairing is refused. */
  private l1Network(account: SparkAccountRef): string {
    const network = SPARK_L1_NETWORK[account.network] as string | undefined;
    if (network === undefined) {
      throw new Error(`unknown Spark network ${account.network}`);
    }
    return network;
  }

  private sparkBuilt(
    spark: SparkController,
    account: SparkAccountRef,
    action: PreparedSparkAction,
    self?: string,
  ): Built {
    return {
      account,
      network: action.display.network,
      display: action.display,
      checks: collectChecks(action.checks),
      risk: this.sparkRisk(action.display, self),
      run: {
        factor: "required",
        staleReason: (): string | undefined | Promise<string | undefined> =>
          action.staleReason(this.options.now()),
        ...(action.maxChanged === undefined ? {} : { maxChanged: action.maxChanged }),
        submit: async (verify, commit) => action.execute(spark, verify, commit),
        release: () => undefined,
      },
    };
  }

  private async simulateOne(
    account: SolanaAccount,
    network: string,
    message: Uint8Array,
  ): Promise<SimulationOutcome> {
    try {
      return await this.options.simulateSolana(account, network, message);
    } catch (error) {
      return { status: "unavailable", error: errorMessage(error) };
    }
  }

  /**
   * The checks/risk assembly a build produces — shared by `prepare` and the approval-time `"max"`
   * rebuild so both assess the same way: the origin's phishing/verify findings and the decoder
   * warnings of the display merge over the build's own.
   */
  private assemble(
    built: Built,
    origin: DappOrigin | QrOrigin | undefined,
    originStatus: PhishingStatus,
    scanOutcome: RiskScanOutcome | undefined,
  ): {
    readonly verification: "verified" | "unverifiable";
    readonly checks: ReadonlyArray<RequestCheckCode>;
    readonly risk: ReadonlyArray<RiskFinding>;
    readonly resimulation?: Resimulation;
  } {
    const findings =
      origin === undefined || origin.kind === "qr" ? [] : originFindings(origin, originStatus);
    /* Decoder warnings become risk findings for every origin — internal, dApp and app alike. */
    const warningFindings = assessWarnings(displayIntents(built.display));
    const service = scanOutcome === undefined ? [] : scanRisk(scanOutcome);
    const { checks } = built;
    return {
      verification: checks.length > 0 ? "unverifiable" : "verified",
      checks,
      risk: addServiceRisk(mergeRisk(mergeRisk(built.risk, findings), warningFindings), service),
      ...(built.resimulation === undefined
        ? {}
        : {
            resimulation: {
              ...built.resimulation,
              risk: addServiceRisk(
                mergeRisk(mergeRisk(built.resimulation.risk, findings), warningFindings),
                service,
              ),
            },
          }),
    };
  }

  /**
   * The opt-in service scan of one build, `undefined` when scanning is off or the build offers no
   * subject. It never throws and never gates — its outcome only adds findings.
   */
  private async scan(built: Built): Promise<RiskScanOutcome | undefined> {
    const scanner = built.scan === undefined ? undefined : this.options.riskScan?.(built.network);
    if (scanner === undefined || built.scan === undefined) {
      return undefined;
    }
    if (built.scan === "unsupported") {
      return { status: "unchecked", reason: "unsupported" };
    }
    try {
      return await scanner(built.scan);
    } catch {
      /* The scan option is contractually total, but the add-only invariant cannot depend on one
         injected implementation never throwing. */
      return { status: "unchecked", reason: "unavailable" };
    }
  }

  private async build(input: RequestInput, id: string, app?: AppOrigin): Promise<Built> {
    if (input.method === "pay" || input.method === "zap") {
      const spark = this.mustSpark();
      const action: PreparedSparkAction =
        input.method === "pay"
          ? await preparePay(
              {
                fetch: this.options.fetch,
                now: this.options.now,
                requestId: id,
                spark,
              },
              input,
            )
          : prepareZapAction(input.account, input.zap, {
              maxFeeSats: input.maxFeeSats,
              now: this.options.now,
              requestId: id,
            });
      return this.sparkBuilt(spark, input.account, action);
    }
    if (input.method === "spark-deposit") {
      const spark = this.mustSpark();
      const l1 = this.l1Network(input.account);
      if (input.from.kind !== "hd" || input.from.walletId !== input.account.walletId) {
        throw new Error("a Spark deposit must come from the same wallet");
      }
      const to = await spark.depositAddress(input.account);
      const prepared = await this.options.transactions.prepareSend(
        {
          account: input.from,
          network: l1,
          to,
          amount: input.amountSats === "max" ? "max" : BigInt(input.amountSats),
          fee: input.fee,
          ...(input.inputs === undefined ? {} : { inputs: input.inputs }),
        },
        id,
        {
          walletId: input.account.walletId,
          groupIndex: input.account.groupIndex,
          network: input.account.network,
        },
      );
      return {
        account: prepared.account,
        network: prepared.network,
        display: prepared.intent,
        checks: routeChecks(prepared),
        risk: [],
        run: { ...prepared, factor: "required" },
        ...(prepared.bitcoin === undefined ? {} : { bitcoin: prepared.bitcoin }),
      };
    }
    if (input.method === "spark-exit") {
      const spark = this.mustSpark();
      const l1 = this.l1Network(input.account);
      const { address } = await this.options.transactions.nextReceiveAddress(
        input.account.walletId,
        input.account.groupIndex,
        l1,
      );
      const action = await preparePay(
        {
          fetch: this.options.fetch,
          now: this.options.now,
          requestId: id,
          spark,
        },
        {
          account: input.account,
          option: { kind: "bitcoin", address, network: l1 },
          amountSats: input.amountSats,
          maxFeeSats: input.maxFeeSats,
          ...(input.speed === undefined ? {} : { speed: input.speed }),
        },
      );
      return this.sparkBuilt(spark, input.account, action, address);
    }
    if (input.method === "spark-deposit-refund") {
      const spark = this.mustSpark();
      const quote = await spark.quoteDepositRefund(input.account, {
        txid: input.txid,
        vout: input.vout,
        address: input.address,
        ...(input.fee === undefined ? {} : { fee: input.fee }),
      });
      const display: SparkDisplay = {
        family: "spark",
        network: input.account.network,
        kind: "deposit-refund",
        amountSats: quote.amountSats,
        feeSats: quote.feeSats,
        receiver: input.address,
        outpoint: `${input.txid}:${input.vout}`,
      };
      const action: PreparedSparkAction = {
        display,
        checks: feeCheck(quote.amountSats, quote.feeSats),
        staleReason: () => undefined,
        execute: async (spark, verify, commit) => {
          const refund = await spark.refundDeposit(input.account, {
            txid: input.txid,
            vout: input.vout,
            address: input.address,
            feeRateSatPerVbyte: quote.feeRateSatPerVbyte,
            amountSats: quote.amountSats,
            feeSats: quote.feeSats,
            verify,
            commit,
          });
          return { kind: "deposit-refund", txid: refund.txid };
        },
      };
      return this.sparkBuilt(spark, input.account, action);
    }
    if (input.method === "spark-unilateral-exit") {
      const spark = this.mustSpark();
      const l1 = this.l1Network(input.account);
      const step = await spark.unilateralExitStep(input.account, input.leafId);
      const plans = await spark.planUnilateralExit(input.account, {
        leafIds: [input.leafId],
        ...(input.fee === undefined ? {} : { fee: input.fee }),
      });
      const [plan] = plans;
      if (plan === undefined) {
        throw new Error("unilateral exit plan is missing");
      }
      const rate = await spark.unilateralExitFeeRate(input.account, input.fee ?? "normal");
      if (step.kind === "broadcast") {
        const live = Object.values(this.options.transactions.getState().txs).find(
          (tx) =>
            tx.sparkExit?.leafId === input.leafId &&
            tx.sparkExit.parentTxid === step.txid &&
            (tx.state === "submitted" || tx.state === "pending"),
        );
        if (live === undefined && plan.transactions[step.index]?.status.state === "mempool") {
          throw new Error("the exit transaction is already in mempool and is not ours");
        }
        const prepared = await this.options.transactions.prepareAnchorChild(
          {
            walletId: input.account.walletId,
            groupIndex: input.account.groupIndex,
            network: l1,
            parent: step.parent,
            ...(input.fee === undefined ? {} : { fee: input.fee }),
            ...(live === undefined ? {} : { replaces: live.id }),
            sparkExit: {
              walletId: input.account.walletId,
              groupIndex: input.account.groupIndex,
              network: input.account.network,
              leafId: input.leafId,
              parentTxid: step.txid,
              parent: bytesToHex(step.parent),
            },
          },
          id,
        );
        const feeSats = Number(prepared.intent.fee?.max.amount ?? "0");
        const receiver = prepared.changeAddress ?? "";
        const currentEstimate = Math.ceil(rate * (transactionVsize(step.parent) + 151));
        const remainingFees = Math.max(0, plan.estimatedFeeSats - currentEstimate);
        const display: SparkDisplay = {
          family: "spark",
          network: input.account.network,
          kind: "unilateral-exit",
          step: live === undefined ? "broadcast" : "bump",
          leafId: input.leafId,
          amountSats: plan.amountSats,
          feeSats,
          receiver,
          transaction: { txid: step.txid, index: step.index, count: plan.transactions.length },
          remaining: { blocks: plan.blocksRemaining, feeSats: remainingFees },
          child: prepared.intent,
        };
        return {
          account: prepared.account,
          network: prepared.network,
          display,
          checks: collectChecks([
            ...routeChecks(prepared),
            ...feeCheck(plan.amountSats, feeSats + remainingFees),
          ]),
          risk: [],
          run: {
            factor: "required",
            staleReason: async () => {
              const routeStale = await prepared.staleReason();
              if (routeStale !== undefined) {
                return routeStale;
              }
              const now = await spark
                .unilateralExitStep(input.account, input.leafId)
                .catch(() => undefined);
              return now?.kind === "broadcast" && now.txid === step.txid
                ? undefined
                : "the unilateral exit advanced — start over";
            },
            submit: async (verify, commit) => {
              await spark.ensureUnilateralExitRecord(input.account, input.leafId);
              const sent = await prepared.submit(verify, commit);
              void spark.tickUnilateralExits(input.account);
              return {
                kind: "unilateral-exit",
                step: live === undefined ? "broadcast" : "bump",
                txid: sent.hash ?? sent.id,
              };
            },
            release: prepared.release,
          },
        };
      }
      const fresh = await this.options.transactions.nextReceiveAddress(
        input.account.walletId,
        input.account.groupIndex,
        l1,
      );
      const quote = await spark.quoteExitSweep(input.account, input.leafId, {
        address: fresh.address,
        ...(input.fee === undefined ? {} : { fee: input.fee }),
      });
      const { address, feeRateSatPerVbyte: sweepRate, feeSats, amountSats } = quote;
      const display: SparkDisplay = {
        family: "spark",
        network: input.account.network,
        kind: "unilateral-exit",
        step: "sweep",
        leafId: input.leafId,
        amountSats,
        feeSats,
        receiver: address,
        transaction: {
          txid: step.refundTxid,
          index: plan.transactions.length - 1,
          count: plan.transactions.length,
        },
        remaining: { blocks: 0, feeSats },
      };
      const action: PreparedSparkAction = {
        display,
        checks: feeCheck(amountSats, feeSats),
        staleReason: async () => {
          const now = await spark
            .unilateralExitStep(input.account, input.leafId)
            .catch(() => undefined);
          return now?.kind === "sweep" && now.refundTxid === step.refundTxid
            ? undefined
            : "the unilateral exit advanced — start over";
        },
        execute: async (spark, verify, commit) => {
          const swept = await spark.sweepExit(input.account, {
            leafId: input.leafId,
            refundTxid: quote.refundTxid,
            refundHex: quote.refundHex,
            valueSats: quote.valueSats,
            address,
            feeRateSatPerVbyte: sweepRate,
            verify,
            commit,
          });
          return { kind: "unilateral-exit", step: "sweep", txid: swept.txid };
        },
      };
      return this.sparkBuilt(spark, input.account, action, address);
    }
    if (input.method === "evm-sign") {
      const { kind } = input.request;
      if (input.origin !== undefined && kind === "evm.fiat24-session") {
        throw new Error("a dApp cannot sign a fiat24 session");
      }
      if (app !== undefined) {
        if (
          kind !== "evm.transaction" &&
          kind !== "evm.typed-data" &&
          kind !== "evm.fiat24-session"
        ) {
          throw new Error("an app request cannot sign that kind");
        }
      } else if (input.origin === undefined && kind !== "evm.typed-data") {
        throw new Error("an internal request can only sign typed data");
      }
      /* A QR transaction keeps the counterpart's own nonce and fees and never broadcasts —
         prepareQrEvm signs the bytes as-is; messages and typed data share the dApp path. */
      const prepared =
        input.origin?.kind === "qr" && input.request.kind === "evm.transaction"
          ? await this.options.transactions.prepareQrEvm(input.account, input.request)
          : await this.options.transactions.prepareDapp(
              input.account,
              input.request,
              input.nonce === undefined && input.broadcast === undefined
                ? undefined
                : {
                    ...(input.nonce === undefined ? {} : { nonce: input.nonce }),
                    ...(input.broadcast === undefined ? {} : { broadcast: input.broadcast }),
                  },
            );
      const isTransaction = input.request.kind === "evm.transaction";
      const signInRisk =
        input.origin !== undefined &&
        "signer" in prepared &&
        prepared.intent.message?.kind === "text"
          ? this.signInRisk(prepared.intent.message.signIn, input.origin, prepared.signer, "evm")
          : [];
      const blindRisk = this.blindRisk(prepared.intent);
      const { message } = prepared.intent;
      const permitRisk =
        message?.kind === "typed-data" ? assessPermits(prepared.intent, this.options.now()) : [];
      const orderRisk =
        message?.kind === "typed-data" && "signer" in prepared
          ? [...assessSeaport(message.seaport, prepared.signer), ...assessSafe(message.safe)]
          : [];
      const recipientRisk = isTransaction
        ? []
        : this.recipientRisk(prepared.intent, prepared.signer);
      const built: Built = {
        account: prepared.account,
        network: prepared.network,
        display: prepared.intent,
        ...(app !== undefined && kind === "evm.typed-data" ? { signer: prepared.signer } : {}),
        checks: collectChecks([
          isTransaction && prepared.intent.verifiability !== "full" ? "decode-partial" : undefined,
          message?.kind === "typed-data" &&
          (message.fields !== undefined || message.order !== undefined)
            ? "decode-partial"
            : undefined,
          ...prepared.checks,
        ]),
        risk: isTransaction
          ? this.chainRisk(prepared.intent, prepared.signer)
          : mergeRisk(
              mergeRisk(mergeRisk(signInRisk, permitRisk), orderRisk),
              mergeRisk(recipientRisk, blindRisk),
            ),
        run: { ...prepared, factor: "required" },
        ...("broadcast" in prepared && prepared.broadcast !== undefined
          ? { broadcast: prepared.broadcast }
          : {}),
        ...(isTransaction && prepared.scan !== undefined ? { scan: prepared.scan } : {}),
      };
      return isTransaction
        ? withSimulation(built, prepared.intent, prepared.simulation, prepared.resimulate)
        : built;
    }
    if (input.method === "tron-sign") {
      if (input.origin === undefined && input.request.kind !== "tron.typed-data") {
        throw new Error("an internal request can only sign typed data");
      }
      /* A QR TRON transaction is signed for the counterpart to broadcast — the same validation
         runs, only the tracked observation path is skipped. */
      const prepared = await this.options.transactions.prepareDappTron(
        input.account,
        input.request,
        input.origin?.kind === "qr" ? { broadcast: false } : undefined,
      );
      const isTransaction = input.request.kind === "tron.transaction";
      const signInRisk =
        input.origin !== undefined &&
        "signer" in prepared &&
        prepared.intent.message?.kind === "text"
          ? this.signInRisk(prepared.intent.message.signIn, input.origin, prepared.signer, "tron")
          : [];
      const blindRisk = this.blindRisk(prepared.intent);
      const { message } = prepared.intent;
      const permitRisk =
        message?.kind === "typed-data" ? assessPermits(prepared.intent, this.options.now()) : [];
      const recipientRisk = isTransaction
        ? []
        : this.recipientRisk(prepared.intent, prepared.signer);
      const built: Built = {
        account: prepared.account,
        network: prepared.network,
        display: prepared.intent,
        checks: collectChecks([
          isTransaction && prepared.intent.verifiability !== "full" ? "decode-partial" : undefined,
          message?.kind === "typed-data" && message.fields !== undefined
            ? "decode-partial"
            : undefined,
          ...prepared.checks,
        ]),
        risk: isTransaction
          ? mergeRisk(this.chainRisk(prepared.intent, prepared.signer), prepared.risk ?? [])
          : mergeRisk(mergeRisk(signInRisk, permitRisk), mergeRisk(recipientRisk, blindRisk)),
        run: { ...prepared, factor: "required" },
        ...(prepared.tronFee === undefined ? {} : { tronFee: prepared.tronFee }),
        ...(prepared.solana === undefined ? {} : { solana: prepared.solana }),
      };
      return isTransaction
        ? withSimulation(built, prepared.intent, prepared.simulation, prepared.resimulate)
        : built;
    }
    if (input.method === "solana-sign") {
      /* A QR counterpart broadcasts the signed wire itself — send is not its option. */
      if (
        input.origin.kind === "qr" &&
        input.request.kind === "transactions" &&
        input.request.send
      ) {
        throw new Error("a QR request cannot ask the wallet to broadcast");
      }
      const txs =
        input.request.kind === "transactions"
          ? input.request.transactions.map(
              (wire) => decodeSolanaTransaction(wire, input.account.address).message,
            )
          : [];
      /* Every lifetime the dApp chose binds to this session's cluster before the Built — and
         with it the prompt — exists. A message that cannot be proven ends the request here. */
      const binding =
        input.request.kind === "transactions"
          ? await this.options.transactions.bindDappSolana(input.network, txs)
          : [];
      const accountCreations =
        input.request.kind === "transactions"
          ? await this.options.transactions.dappSolanaAccountCreations(
              input.network,
              input.account.address,
              txs,
            )
          : [];
      const [only] = txs;
      const intents = txs.map((tx) => solanaIntent(input.account, input.network, tx));
      const [decoded] = intents;
      const signIn =
        input.request.kind === "message" && input.request.signIn === undefined
          ? parseSignIn(utf8Text(input.request.message) ?? "", "solana")
          : undefined;
      const message =
        input.request.kind === "message"
          ? messageContent(input.request.message, signIn)
          : undefined;
      const messageBlind = message === undefined ? undefined : messageBlindReason(message);
      const scan =
        input.request.kind === "transactions"
          ? txs.length === 1 && only !== undefined
            ? solanaScanSubject(only)
            : "unsupported"
          : undefined;
      const built: Built = {
        account: input.account,
        network: input.network,
        display: {
          kind: "solana.sign" as const,
          send: input.request.kind === "transactions" ? input.request.send : false,
          count: txs.length === 0 ? 1 : txs.length,
          transactions: intents,
          ...(message === undefined ? {} : { message }),
          ...(input.request.kind === "message" && input.request.signIn !== undefined
            ? { signIn: input.request.signIn }
            : {}),
        },
        checks: collectChecks([
          intents.some((intent) => intent.verifiability === "opaque")
            ? "decode-partial"
            : undefined,
          ...(intents.some(feeExceedsLamports) ? (["fee-exceeds-amount"] as const) : []),
          ...binding,
        ]),
        risk: mergeRisk(
          mergeRisk(
            this.signInRisk(signIn, input.origin, input.account.address, "solana"),
            [
              ...(message === undefined
                ? []
                : [messageBlind === undefined ? {} : { blind: messageBlind }]),
              ...intents,
            ].flatMap((intent) => this.blindRisk(intent)),
          ),
          mergeRisk(
            intents.flatMap((intent) => assessApprovals(intent)),
            intents.flatMap((intent) => this.recipientRisk(intent, input.account.address)),
          ),
        ),
        run: {
          factor: "required",
          staleReason: () => undefined,
          submit: async (verify, commit) =>
            this.options.solanaSign(input.account, input.network, input.request, verify, commit),
          release: () => undefined,
        },
        ...(scan === undefined ? {} : { scan }),
        ...(accountCreations.length === 0 ? {} : { solana: { accountCreations } }),
      };
      if (only === undefined) {
        return built;
      }
      const single = txs.length === 1;
      const simulation: SimulationOutcome = single
        ? await this.simulateOne(input.account, input.network, only)
        : { status: "unavailable", error: "batch" };
      return withSimulation(
        built,
        decoded ?? OPAQUE_INTENT,
        simulation,
        single ? async () => this.simulateOne(input.account, input.network, only) : undefined,
      );
    }
    if (input.method === "bitcoin-sign" && input.request.kind === "psbt") {
      const { psbts, send } = input.request;
      /* A QR counterpart broadcasts the finalized transaction itself — send is not its option. */
      if (input.origin.kind === "qr" && send) {
        throw new Error("a QR request cannot ask the wallet to broadcast");
      }
      const prepared = await this.options.bitcoinPrepare(input.account, input.network, psbts);
      const intents = prepared.map(({ request, own }) => decodeBitcoinPsbt(request, own));
      return {
        account: input.account,
        network: input.network,
        display: { kind: "bitcoin.sign" as const, psbts: intents, send },
        checks: collectChecks(
          intents.some((i) => i.verifiability !== "full") ? ["decode-partial"] : [],
        ),
        risk: mergeRisk(
          mergeRisk(
            assessBitcoinPsbts(prepared.flatMap((p) => p.inputs)),
            intents.flatMap((intent) => this.blindRisk(intent)),
          ),
          intents.flatMap((intent) => this.recipientRisk(intent, undefined)),
        ),
        run: {
          factor: "required",
          staleReason: () => undefined,
          submit: async (verify, commit) =>
            this.options.bitcoinSignPsbts(
              input.account,
              input.network,
              prepared,
              send,
              verify,
              commit,
            ),
          release: () => undefined,
        },
      };
    }
    if (input.method === "bitcoin-sign") {
      const { request, account } = input;
      if (request.kind !== "message" || !("address" in account)) {
        throw new Error("unreachable bitcoin-sign request");
      }
      return {
        account,
        network: input.network,
        display: {
          kind: "bitcoin.sign" as const,
          message: { kind: "text" as const, text: request.message },
        },
        checks: [],
        risk: [],
        run: {
          factor: "required",
          staleReason: () => undefined,
          submit: async (verify) =>
            this.options.bitcoinSign(account, input.network, request, verify),
          release: () => undefined,
        },
      };
    }
    if (input.method === "webln-invoice") {
      const spark = this.mustSpark();
      return this.factorFree(
        input.ref,
        "",
        {
          kind: "lightning.invoice",
          amountSats: input.amountSats,
          ...(input.memo === undefined ? {} : { memo: input.memo }),
        },
        async () => {
          const invoice = await spark.createInvoice(input.ref, {
            amountSats: input.amountSats,
            ...(input.memo === undefined ? {} : { memo: input.memo }),
          });
          return { kind: "lightning.invoice" as const, paymentRequest: invoice.invoice };
        },
      );
    }
    if (input.method === "watch-asset") {
      const tron = networkById(input.network)?.family === "tron";
      if (tron && !isTronAddress(input.address)) {
        throw new InvalidTokenError(`${input.address} is not a TRC-20 address`);
      }
      const address = tron ? input.address : checksumEvmAddress(input.address);
      let metadata: { readonly symbol: string; readonly decimals: number };
      try {
        metadata = await this.options.tokens.metadata(input.network, address);
      } catch (error) {
        if (error instanceof TypeError) {
          throw new InvalidTokenError(error.message);
        }
        throw error;
      }
      const symbol = safeDisplayText(metadata.symbol, TOKEN_SYMBOL_MAX);
      const decimals = safeDecimals(metadata.decimals);
      if (symbol === undefined) {
        throw new InvalidTokenError("the token symbol cannot be displayed safely");
      }
      if (decimals === undefined) {
        throw new InvalidTokenError("the token decimals are out of range");
      }
      if (input.symbol !== undefined && input.symbol.trim() !== symbol) {
        throw new InvalidTokenError("token symbol mismatch");
      }
      const impersonated = tron
        ? impersonatesTronToken(input.network, address, symbol)
        : impersonatesBuiltIn(Number(input.network.slice("eip155:".length)), address, symbol);
      return this.factorFree(
        input.account,
        input.network,
        {
          kind: "token.watch",
          network: input.network,
          address,
          symbol,
          decimals,
          verified: tron
            ? lookupTronToken(tronTokenTable, input.network, address) !== undefined
            : lookupEvmToken(
                evmTokenTable,
                Number(input.network.slice("eip155:".length)),
                address,
              ) !== undefined,
        },
        async () => {
          await this.options.tokens.add(input.network, address, {
            kind: "website",
            origin: dappUrl(input.origin),
          });
          return { kind: "token.watch" as const };
        },
        [
          ...(impersonated
            ? [{ code: "token-impersonation" as const, level: "danger" as const }]
            : []),
          ...(isAscii(symbol)
            ? []
            : [{ code: "token-symbol-unicode" as const, level: "warning" as const }]),
        ],
      );
    }
    if (input.method === "nostr-sign") {
      return this.factorFree(
        input.ref,
        "",
        {
          kind: "nostr.event",
          eventKind: input.event.kind,
          preview: input.event.content.slice(0, 280),
          tagCount: input.event.tags.length,
          rememberable: canRememberNostrKind(input.origin.kind, input.event.kind),
        },
        async (consent, assertSigning) => {
          if (consent === "always") {
            const store = this.options.nostrConsent;
            if (store === undefined) {
              throw internalError("consent unavailable");
            }
            await store.rememberKind(input.origin.origin, input.ref, input.event.kind);
            assertSigning?.();
          }
          return {
            kind: "nostr.event" as const,
            event: await this.options.nostrSign(input.ref, input.event),
          };
        },
      );
    }
    if (input.method === "nostr-decrypt") {
      const decrypt = this.options.nostrDecrypt;
      if (decrypt === undefined) {
        throw unauthorized();
      }
      return this.factorFree(
        input.ref,
        "",
        { kind: "nostr.decrypt", scheme: input.scheme, peer: input.peer, maxConsent: "session" },
        async (consent, assertSigning) => {
          const plaintext = await decrypt(input.ref, input.scheme, input.peer, input.ciphertext);
          assertSigning?.();
          if (consent === "session") {
            const store = this.options.nostrConsent;
            if (store === undefined) {
              throw internalError("consent unavailable");
            }
            store.grantSessionDecrypt(input.origin.origin, input.ref);
          }
          return { kind: "nostr.decrypt" as const, plaintext };
        },
      );
    }
    const internal =
      input.method === "evm-delegation" ||
      input.method === "evm-batch" ||
      input.method === "evm-approve" ||
      input.method === "evm-revoke" ||
      input.method === "evm-cctp" ||
      input.method === "evm-swap" ||
      input.method === "evm-nft-send" ||
      input.method === "evm-bridge" ||
      input.method === "evm-lido" ||
      input.method === "solana-stake" ||
      input.method === "solana-revoke" ||
      input.method === "solana-swap" ||
      input.method === "solana-nft-send" ||
      input.method === "tron-stake" ||
      input.method === "tron-approve";
    if (
      input.broadcast === "private" &&
      (input.method === "solana-stake" ||
        input.method === "solana-revoke" ||
        input.method === "solana-swap" ||
        input.method === "solana-nft-send" ||
        input.method === "tron-stake" ||
        input.method === "tron-approve" ||
        input.method === "cpfp")
    ) {
      throw new ChainError("invalid-request", "private broadcast is Ethereum mainnet only");
    }
    const prepared =
      input.method === "send"
        ? await this.options.transactions.prepareSend(input, id)
        : input.method === "solana-stake"
          ? await this.options.transactions.prepareSolanaStake(input, id)
          : input.method === "solana-revoke"
            ? await this.options.transactions.prepareSolanaRevoke(input, id)
            : input.method === "tron-stake"
              ? await this.options.transactions.prepareTronStake(input, id)
              : input.method === "tron-approve"
                ? await this.options.transactions.prepareTronApprove(input, id)
                : input.method === "solana-swap"
                  ? await this.options.transactions.prepareSolanaSwap(input, id)
                  : input.method === "solana-nft-send"
                    ? await this.options.transactions.prepareSolanaNftSend(input, id)
                    : internal
                      ? await this.options.transactions.prepareEvmInternal(input, id)
                      : input.method === "cpfp"
                        ? await this.options.transactions.prepareCpfp(input, id)
                        : await this.options.transactions.prepareReplacement(input, id);
    const built: Built = {
      account: prepared.account,
      network: prepared.network,
      display: prepared.intent,
      checks: routeChecks(prepared),
      risk:
        input.method === "send" || internal
          ? mergeRisk(this.chainRisk(prepared.intent, prepared.signer), prepared.risk ?? [])
          : this.blindRisk(prepared.intent),
      run: { ...prepared, factor: "required" },
      ...(prepared.broadcast === undefined ? {} : { broadcast: prepared.broadcast }),
      ...(prepared.scan === undefined ? {} : { scan: prepared.scan }),
      ...(prepared.tronFee === undefined ? {} : { tronFee: prepared.tronFee }),
      ...(prepared.solana === undefined ? {} : { solana: prepared.solana }),
      ...(prepared.bitcoin === undefined ? {} : { bitcoin: prepared.bitcoin }),
    };
    return input.method === "send" || internal
      ? withSimulation(built, prepared.intent, prepared.simulation, prepared.resimulate)
      : built;
  }

  /**
   * Signs and submits a request. Anything but a live, unexpired request of this method throws
   * before any signing; a stale build (nonce taken, blockhash expired) fails without signing. So
   * does a request with `danger` findings or checks unless `options.acknowledged` names exactly
   * those — including the ones a re-simulation at approval adds ({@link requiredAcknowledgement}).
   */
  async approve(
    id: string,
    method: ChainRequestMethod | "spark-deposit",
    options?: ApproveOptions,
  ): Promise<TrackedTransaction>;
  async approve(
    id: string,
    method: "pay" | "zap" | "spark-exit" | "spark-deposit-refund" | "spark-unilateral-exit",
    options?: ApproveOptions,
  ): Promise<SparkResult>;
  async approve(
    id: string,
    method: "evm-sign" | "tron-sign",
    options?: ApproveOptions,
  ): Promise<TrackedTransaction | SignatureResult | SignedTransactionResult>;
  async approve(
    id: string,
    method: "nostr-sign",
    options?: ApproveOptions,
  ): Promise<NostrSignResult>;
  async approve(
    id: string,
    method: "nostr-decrypt",
    options?: ApproveOptions,
  ): Promise<NostrDecryptResult>;
  async approve(
    id: string,
    method: "webln-invoice",
    options?: ApproveOptions,
  ): Promise<WeblnInvoiceResult>;
  async approve(
    id: string,
    method: "watch-asset",
    options?: ApproveOptions,
  ): Promise<TokenWatchResult>;
  async approve(
    id: string,
    method: "solana-sign",
    options?: ApproveOptions,
  ): Promise<SolanaSignResult>;
  async approve(
    id: string,
    method: "bitcoin-sign",
    options?: ApproveOptions,
  ): Promise<BitcoinSignResult>;
  async approve(
    id: string,
    method: RequestMethod,
    options: ApproveOptions = {},
  ): Promise<RequestResult> {
    const request = this.getState().requests[id];
    if (request === undefined) {
      throw new Error(`unknown request ${id}`);
    }
    if (request.method !== method) {
      throw new Error(`request ${id} is a ${request.method} request, not ${method}`);
    }
    const entry = this.entries.get(id);
    if (request.stage !== "awaiting-approval" || entry === undefined) {
      throw new Error(`request ${id} is ${request.stage}, not awaiting approval`);
    }
    if (this.options.now() >= request.expiresAt) {
      this.end(id, "expire");
      throw new Error(`request ${id} expired`);
    }
    const dapp = dappOf(request.origin);
    if (dapp !== undefined && this.options.phishing.check(dappUrl(dapp)) === "blocked") {
      this.end(id, "fail", PHISHING_BLOCKED_MESSAGE);
      throw new Error(PHISHING_BLOCKED_MESSAGE);
    }
    if (request.risk.some((f) => f.code === "blind-signing") && !this.options.blindSigning()) {
      throw new BlindSigningDisabledError();
    }
    assertAcknowledged(request, options.acknowledged);
    if (options.consent !== undefined) {
      if (method === "nostr-decrypt") {
        if (options.consent !== "once" && options.consent !== "session") {
          throw invalidParams("decrypt consent cannot persist");
        }
      } else if (
        method !== "nostr-sign" ||
        (options.consent !== "once" && options.consent !== "always")
      ) {
        throw invalidParams("invalid consent");
      } else if (
        options.consent === "always" &&
        !(
          "kind" in request.display &&
          request.display.kind === "nostr.event" &&
          request.display.rememberable
        )
      ) {
        throw invalidParams("kind cannot be remembered");
      }
    }
    // Before the first await, so a second `approve` cannot reach the checks below while this one
    // runs.
    this.transition(id, "approve");

    let stale: string | undefined;
    try {
      stale = await entry.prepared.staleReason();
    } catch (error) {
      stale = errorMessage(error);
    }
    this.assertSigning(id);
    if (stale !== undefined) {
      this.end(id, "fail", stale);
      throw new Error(stale);
    }
    if (entry.prepared.maxChanged !== undefined) {
      let changed: boolean;
      try {
        changed = await entry.prepared.maxChanged();
      } catch (error) {
        const message = errorMessage(error);
        this.end(id, "fail", message);
        throw error;
      }
      this.assertSigning(id);
      if (changed) {
        /* The max moved: rebuild the request as a whole under the same id. The release comes
           first — Bitcoin reservations key on the request id, so releasing after the rebuild
           would free the new build's inputs. */
        entry.prepared.release();
        let rebuilt: Built;
        let rescanned: RiskScanOutcome | undefined;
        try {
          rebuilt = await this.build(entry.input, id, entry.app);
          /* A verdict covers the bytes it scanned: the rebuilt transaction is scanned afresh. */
          rescanned = await this.scan(rebuilt);
        } catch (error) {
          const message = errorMessage(error);
          this.end(id, "fail", message);
          throw error;
        }
        try {
          this.assertSigning(id);
        } catch (error) {
          rebuilt.run.release();
          throw error;
        }
        const origin = signOriginOf(entry.input);
        const originStatus =
          origin === undefined || origin.kind === "qr"
            ? "clear"
            : this.options.phishing.check(dappUrl(origin));
        const assembled = this.assemble(rebuilt, origin, originStatus, rescanned);
        const now = this.options.now();
        this.entries.set(id, {
          prepared: rebuilt.run,
          stopTimer: entry.stopTimer,
          input: entry.input,
          ...(entry.app === undefined ? {} : { app: entry.app }),
          ...(assembled.resimulation === undefined ? {} : { resimulation: assembled.resimulation }),
        });
        const current = this.requireRequest(id);
        const {
          simulation: _simulation,
          simulatedAt: _simulatedAt,
          tronFee: _tronFee,
          solana: _solana,
          bitcoin: _bitcoin,
          riskScan: _riskScan,
          ...rest
        } = current;
        this.put({
          ...rest,
          account: rebuilt.account,
          network: rebuilt.network,
          display: rebuilt.display,
          verification: assembled.verification,
          checks: assembled.checks,
          risk: assembled.risk,
          ...(rescanned === undefined ? {} : { riskScan: rescanned }),
          ...(rebuilt.simulation === undefined
            ? {}
            : { simulation: rebuilt.simulation, simulatedAt: now }),
          ...(rebuilt.tronFee === undefined ? {} : { tronFee: rebuilt.tronFee }),
          ...(rebuilt.solana === undefined ? {} : { solana: rebuilt.solana }),
          ...(rebuilt.bitcoin === undefined ? {} : { bitcoin: rebuilt.bitcoin }),
        });
        this.transition(id, "review");
        throw new AmountChangedError();
      }
    }
    const { resimulation } = entry;
    if (
      resimulation !== undefined &&
      request.simulatedAt !== undefined &&
      this.options.now() - request.simulatedAt >= RESIMULATE_AFTER_MS
    ) {
      let outcome: SimulationOutcome;
      try {
        outcome = await resimulation.run();
      } catch (error) {
        outcome = { status: "unavailable", error: errorMessage(error) };
      }
      this.assertSigning(id);
      const assessed = assessSimulation(resimulation.intent, outcome);
      const checks = collectChecks([...resimulation.checks, ...assessed.checks]);
      const risk = mergeRisk(resimulation.risk, assessed.risk);
      const refresh = (): void => {
        this.put({
          ...this.requireRequest(id),
          simulation: outcome,
          simulatedAt: this.options.now(),
          verification: checks.length > 0 ? "unverifiable" : "verified",
          checks,
          risk,
        });
      };
      if (request.simulation !== undefined && simulationChanged(request.simulation, outcome)) {
        this.transition(id, "review");
        refresh();
        throw new SimulationChangedError();
      }
      if (!acknowledges({ checks, risk }, options.acknowledged)) {
        this.transition(id, "review");
        refresh();
        throw new AcknowledgementRequiredError(requiredAcknowledgement({ checks, risk }));
      }
      refresh();
    }
    this.recheck(dapp);
    if (dapp !== undefined) {
      this.assertSigning(id);
    }
    try {
      entry.assertUnchanged?.();
      const result =
        entry.prepared.factor === "none"
          ? await entry.prepared.submit(options.consent, () => {
              this.assertSigning(id);
            })
          : await entry.prepared.submit(this.requireVerify(options.verify), () => {
              this.commit(id);
            });
      entry.assertUnchanged?.();
      this.commit(id);
      entry.stopTimer();
      this.entries.delete(id);
      this.unclaim(id);
      const current = this.getState().requests[id];
      if (current !== undefined && nextStage(current.stage, "complete") === "submitted") {
        const done: PendingRequest = {
          ...current,
          stage: "submitted",
          ...("id" in result ? { txId: result.id } : {}),
        };
        this.put(done);
        this.record(done, "submitted", undefined, result);
      }
      this.settle(id, result);
      return result;
    } catch (error) {
      this.end(
        id,
        this.getState().requests[id]?.stage === "signed"
          ? "fail"
          : this.failureEvent(entry.prepared, error),
        errorMessage(error),
      );
      throw error;
    }
  }

  /**
   * A cancelled or refused verification is `reject`; anything after it is `fail`. Chain requests
   * record which step failed on the tracked transaction; for Spark, the approval round is the only
   * source of `WalletError`.
   */
  private failureEvent(run: Run, error: unknown): "reject" | "fail" {
    if (run.txId === undefined) {
      return error instanceof WalletError ? "reject" : "fail";
    }
    return this.options.transactions.getState().txs[run.txId]?.state === "rejected"
      ? "reject"
      : "fail";
  }

  reject(id: string): void {
    const request = this.getState().requests[id];
    if (request === undefined) {
      throw new Error(`unknown request ${id}`);
    }
    if (nextStage(request.stage, "reject") === undefined) {
      throw new Error(`request ${id} is ${request.stage}, not awaiting approval`);
    }
    this.end(id, "reject");
  }

  /** `approve` for a factor-required run: a missing factor is invalid input. */
  private requireVerify(verify: SendParams["verify"] | undefined): SendParams["verify"] {
    if (verify === undefined) {
      throw new WalletError("invalid-input", "a verification factor is required");
    }
    return verify;
  }

  private factorFree(
    account: NostrKeyRef | SparkAccountRef | AccountRef,
    network: string,
    display: PendingRequest["display"],
    submit: Extract<Run, { factor: "none" }>["submit"],
    risk: ReadonlyArray<RiskFinding> = [],
  ): Built {
    return {
      account,
      network,
      display,
      checks: [],
      risk,
      run: { factor: "none", staleReason: () => undefined, submit, release: () => undefined },
    };
  }

  private requireRequest(id: string): PendingRequest {
    const request = this.getState().requests[id];
    if (request === undefined) {
      throw new Error(`unknown request ${id}`);
    }
    return request;
  }

  private put(request: PendingRequest): void {
    this.update((s) => ({ ...s, requests: { ...s.requests, [request.id]: request } }));
  }

  private unclaim(requestId: string): void {
    for (const [target, holder] of this.targets) {
      if (holder === requestId) {
        this.targets.delete(target);
      }
    }
  }

  /**
   * Applies a terminal event: the request ends in the stage `event` maps to and frees what it
   * reserved. A no-op when the event cannot happen in the current stage, so a terminal stage, its
   * sign-log record and its settlement each happen exactly once.
   */
  private end(id: string, event: EndEvent, error?: string): boolean {
    const request = this.getState().requests[id];
    const stage = request === undefined ? undefined : nextStage(request.stage, event);
    if (request === undefined || stage === undefined) {
      return false;
    }
    this.unclaim(id);
    const entry = this.entries.get(id);
    if (entry !== undefined) {
      entry.stopTimer();
      this.entries.delete(id);
      try {
        entry.prepared.release();
      } catch (releaseError) {
        this.options.logger.warn("request release failed", releaseError);
      }
    }
    const ended: PendingRequest = {
      ...request,
      stage,
      ...(error === undefined ? {} : { error }),
    };
    this.put(ended);
    this.record(ended, END_OUTCOMES[event], error);
    this.settle(
      id,
      new RequestEndedError(
        END_OUTCOMES[event],
        error,
        request.stage === "signed" || request.stage === "submitted",
      ),
    );
    return true;
  }

  /** Applies `event` to `id`'s stage; returns the new stage, `undefined` when it cannot happen. */
  private transition(id: string, event: RequestEvent): RequestStage | undefined {
    const request = this.getState().requests[id];
    const stage = request === undefined ? undefined : nextStage(request.stage, event);
    if (request === undefined || stage === undefined) {
      return undefined;
    }
    if (stage !== request.stage) {
      this.put({ ...request, stage });
    }
    return stage;
  }

  /** `approve` resumes after each await here: the request must still be `signing`. */
  private assertSigning(id: string): void {
    const request = this.getState().requests[id];
    if (request?.stage === "signing") {
      return;
    }
    throw new RequestEndedError(
      endedStage(request),
      `request ${id} is ${request?.stage ?? "gone"}`,
      request?.stage === "signed" || request?.stage === "submitted",
    );
  }

  /**
   * `signing` → `signed` — the point of no return: the signature exists and is being returned or
   * broadcast, so invalidation no longer applies. Idempotent while `signed`; throws otherwise.
   */
  private recheck(origin: RequestOrigin | undefined): void {
    if (origin === undefined) {
      return;
    }
    const dapp = dappOf(origin);
    if (dapp !== undefined) {
      this.options.recheckConnection?.(dapp.origin);
    }
  }

  private commit(id: string): void {
    const pending = this.getState().requests[id];
    if (pending?.stage === "signing") {
      this.recheck(pending.origin);
    }
    if (this.transition(id, "commit") === undefined) {
      const request = this.getState().requests[id];
      throw new RequestEndedError(
        endedStage(request),
        `request ${id} is ${request?.stage ?? "gone"}`,
        request?.stage === "signed" || request?.stage === "submitted",
      );
    }
  }

  /** Appends the final stage to the signature record; a failed write is a warning, not an error. */
  private record(
    request: PendingRequest,
    outcome: SignLogOutcome,
    error?: string,
    result?: RequestResult,
  ): void {
    const { display } = request;
    const eventId =
      result !== undefined && "kind" in result && result.kind === "nostr.event"
        ? result.event.id
        : undefined;
    const summary =
      "kind" in display && display.kind === "nostr.event"
        ? `nostr kind ${display.eventKind}${eventId === undefined ? "" : ` ${eventId}`}`
        : "kind" in display && display.kind === "nostr.decrypt"
          ? `nostr ${display.scheme} decrypt`
          : "kind" in display && display.kind === "token.watch"
            ? `watch token ${display.symbol}`
            : "kind" in display && display.kind === "lightning.invoice"
              ? `lightning invoice ${display.amountSats} sats`
              : "kind" in display && display.kind === "bitcoin.sign"
                ? display.psbts === undefined
                  ? "bitcoin message"
                  : display.send === true
                    ? "bitcoin send"
                    : `bitcoin psbt ${String(display.psbts.length)}`
                : "kind" in display && display.kind === "solana.sign"
                  ? display.signIn === undefined
                    ? display.transactions.length === 0
                      ? display.message?.kind === "bytes"
                        ? "blind message"
                        : display.message?.kind === "text" &&
                            display.message.signIn?.status === "valid"
                          ? `sign-in ${display.message.signIn.fields.domain}`
                          : "solana message"
                      : `solana ${display.send ? "send" : "sign"} ${String(display.count)} tx`
                    : `solana sign-in ${display.signIn.domain}`
                  : "summary" in display
                    ? display.message?.kind === "bytes"
                      ? "blind message"
                      : display.message?.kind === "text" &&
                          display.message.signIn?.status === "valid"
                        ? `sign-in ${display.message.signIn.fields.domain}`
                        : display.message?.kind === "typed-data" &&
                            display.message.seaport !== undefined
                          ? "seaport order"
                          : display.message?.kind === "typed-data" &&
                              display.message.safe !== undefined
                            ? `safe tx ${display.message.safe.nonce}`
                            : display.message?.kind === "typed-data" &&
                                display.approvals[0]?.kind === "allowance"
                              ? `permit ${display.approvals[0].amount.symbol ?? display.approvals[0].amount.asset}`
                              : display.summary
                    : "kind" in display && display.kind === "unilateral-exit"
                      ? `unilateral-exit ${display.step} ${display.leafId}`
                      : "kind" in display && display.kind === "token"
                        ? `token ${display.amount} ${display.tokenIdentifier}`
                        : `${display.kind} ${display.amountSats}`;
    const entry: SignLogEntry = {
      id: request.id,
      at: this.options.now(),
      origin: request.origin,
      method: request.method,
      account: request.account,
      network: request.network,
      summary,
      verification: request.verification,
      checks: request.checks,
      risk: request.risk,
      outcome,
      ...(error === undefined ? {} : { error }),
    };
    void this.appendLog(entry);
  }

  private async appendLog(entry: SignLogEntry): Promise<void> {
    try {
      await this.log.append(entry);
    } catch (error) {
      this.options.logger.warn("sign log write failed", error);
    }
  }

  /**
   * Addresses the wallet already knows for a family: contacts, plus recipients of tracked chain
   * sends (Spark payments are not tracked).
   */
  private knownAddresses(family: string): ReadonlyArray<string> {
    return knownAddresses(
      Object.values(this.options.addressBook.getState().entries),
      family === "spark" ? [] : Object.values(this.options.transactions.getState().txs),
      family,
    );
  }

  /**
   * A decoder-marked blind request carries one danger; `approve` refuses it while the setting is
   * off.
   */
  private blindRisk(intent: Pick<DisplayIntent, "blind">): ReadonlyArray<RiskFinding> {
    return isBlindIntent(intent) ? [{ code: "blind-signing", level: "danger" }] : [];
  }

  /** Risk of a Sign-In with X message; a message for another domain throws `SignInOriginError`. */
  private signInRisk(
    signIn: SignInParse | undefined,
    origin: DappOrigin | QrOrigin,
    signer: string,
    family: "evm" | "solana" | "tron",
  ): ReadonlyArray<RiskFinding> {
    if (signIn === undefined) {
      return [];
    }
    /* A QR request carries no verifiable page domain: the sign-in's domain claim is display-only,
       so the domain check cannot run — the host must surface the unverifiable domain and the
       user must acknowledge it, matching what a refused dApp origin would have cost. */
    if (origin.kind === "qr") {
      return [{ code: "qr-sign-in-unverified", level: "danger" }];
    }
    const assessed = assessSignIn({
      signIn,
      origin: dappUrl(origin),
      signer,
      family,
      now: this.options.now(),
    });
    if (assessed.reject !== undefined) {
      throw new SignInOriginError(assessed.reject);
    }
    return assessed.risk;
  }

  /** Every recipient the decoded intent names, minus the signer — the one rule for all requests. */
  private recipientRisk(
    intent: DisplayIntent,
    self: string | undefined,
  ): ReadonlyArray<RiskFinding> {
    return assessIntentRecipients(intent, self, this.knownAddresses(intent.family));
  }

  private chainRisk(intent: DisplayIntent, self: string | undefined): ReadonlyArray<RiskFinding> {
    return mergeRisk(
      mergeRisk(this.recipientRisk(intent, self), assessApprovals(intent)),
      this.blindRisk(intent),
    );
  }

  /**
   * Sats/token transfers name a Spark receiver and exits a bitcoin one — both assessed. Lightning
   * names a payee public key, which no address book holds, so it is not assessed.
   */
  private sparkRisk(display: SparkDisplay, self?: string): ReadonlyArray<RiskFinding> {
    if (display.kind === "lightning") {
      return [];
    }
    const family =
      display.kind === "exit" || display.kind === "deposit-refund" ? "bitcoin" : "spark";
    const receiver = normalizeAddress(family, display.receiver) ?? display.receiver;
    // A spark-exit pays the wallet's own fresh receive address — self is never a recipient.
    if (self !== undefined && comparable(family, receiver) === comparable(family, self)) {
      return [];
    }
    return assessRecipients(family, [receiver], this.knownAddresses(family));
  }
}

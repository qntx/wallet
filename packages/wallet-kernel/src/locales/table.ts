/**
 * The shape of one locale's kernel prompt table: every piece of wording the kernel puts in front of
 * the user, as a closed record of strings and template functions. A table holds only wording — the
 * renderers decide which facts are shown and in what order; a translator cannot change them. Slices
 * import types only; no slice carries runtime code.
 */
import type {
  IntentSummary,
  IntentWarningKind,
  MessageTextHazard,
  TronResource,
} from "@qntx/wallet-chains";
import type { DeviceDisplay, SparkApprovalSummary } from "@qntx/wallet/protocol";

import type { KeystorePrompt } from "../platform.ts";

export type CorePromptKind =
  | "unlock"
  | "create"
  | "export-mnemonic"
  | "export-private-key"
  | "delete-wallet"
  | "remove-private-key"
  | "backup"
  | "disable-backup"
  | "manage-factors"
  | "app-lock"
  | "enable-blind-signing"
  | "disable-blind-signing"
  | "reset";

/** Verification kinds for card operations — the card namespace of `core`. */
export type CardPromptKind =
  | "card-add"
  | "card-change-access"
  | "card-erase"
  | "card-create"
  | "card-transfer"
  | "card-reseal"
  | "card-forget-access";

/**
 * Verification kinds for hardware-signer operations that change what the vault trusts: pairing pins
 * a claimed device's keys; an accounts fetch merges keys for paths the pin does not serve.
 * `hardware-accounts` names the account group the fetch serves.
 */
export type HardwarePromptKind = "hardware-pair" | "hardware-accounts";

export type BackupPasswordLabel = "choose" | "again" | "mismatch" | "short" | "enter";

export type CardOpName =
  | "status"
  | "add"
  | "accounts"
  | "health"
  | "change-access"
  | "erase"
  | "create"
  | "transfer"
  | "reseal"
  | "sign";

/**
 * The `chain.exportAccount` prompt's text. The prompt is rendered from the requested nodes — one
 * row each — so the verification names every scope the export discloses: the first row frames the
 * share, `evmAccount` states the wallet-wide EVM disclosure, `leaf` and `btcAccount` name the
 * account and template each xpub or public key covers.
 */
export type ExportAccountText = {
  readonly title: string;
  readonly share: (groupIndex: number) => string;
  /** The danger row one unconfirmed device entry adds, ahead of every node row. */
  readonly unconfirmed: (path: string) => string;
  readonly evmAccount: (path: string) => string;
  readonly leaf: (family: "EVM" | "TRON" | "Solana", groupIndex: number, path: string) => string;
  readonly btcAccount: (
    template: string,
    network: string,
    groupIndex: number,
    path: string,
  ) => string;
  readonly btcTemplate: Readonly<
    Record<"btc.bip44" | "btc.bip49" | "btc.bip84" | "btc.bip86", string>
  >;
};

/**
 * The chain prompt's wording. Amounts reach the table pre-formatted by the renderer — the table
 * never formats a number or picks a unit. Stake actions are one key per kind; the renderer keeps
 * the action switch, renders amounts itself, computes the TRON lock hours and joins the vote and
 * request-id lists.
 */
export type ChainText = {
  readonly titles: Readonly<Record<IntentSummary, string>>;
  readonly blindTitle: string;
  readonly blindBytes: string;
  readonly textHazard: Readonly<Record<MessageTextHazard, string>>;
  readonly bytesData: (hex: string) => string;
  readonly bytesLength: (bytes: number) => string;
  readonly otherOutflows: string;
  readonly unverifiedEffects: string;
  readonly externalInputs: string;
  readonly solanaPrograms: (ids: string) => string;
  readonly solanaProgramsWarning: string;
  readonly solanaLookupTable: string;
  readonly programAuthority: (program: string, sol: boolean) => string;
  readonly programAuthorityAccounts: (program: string, items: ReadonlyArray<string>) => string;
  readonly programAuthorityYours: (symbol: string, address: string) => string;
  readonly programAuthorityMaybeYours: (address: string) => string;
  readonly programAuthorityUnbounded: (program: string) => string;
  readonly tokenFunction: (symbol: string, address: string) => string;
  readonly accountCode: string;
  readonly callContract: (address: string, selector: string) => string;
  readonly deployContract: (address: string) => string;
  readonly signInTitle: string;
  readonly signInTo: (domain: string) => string;
  readonly signInAccount: (address: string) => string;
  readonly signInUri: (uri: string) => string;
  readonly signInMalformed: string;
  readonly messageHeading: string;
  readonly omitted: (count: number) => string;
  readonly typedApp: (name: string) => string;
  readonly typedContract: (address: string) => string;
  readonly typedType: (name: string) => string;
  readonly typedUnverified: string;
  readonly typedField: (path: string, value: string) => string;
  readonly typedCommitment: string;
  readonly typedVariant: string;
  readonly typedOversize: string;
  readonly orderGive: (amount: string) => string;
  readonly orderReceive: (recipient: string, amount: string) => string;
  readonly anyTokenOf: (token: string) => string;
  readonly tokenInSet: (token: string, root: string) => string;
  readonly zoneRestriction: (zone: string) => string;
  readonly moreItems: (count: number) => string;
  readonly moreLines: (count: number) => string;
  readonly orderHeader: (name: string, maker: string) => string;
  readonly orderGiveAtMost: (amount: string) => string;
  readonly orderReceiveAtLeast: (recipient: string, amount: string) => string;
  readonly orderExpiry: (date: string) => string;
  readonly orderNoExpiry: string;
  readonly orderPartialFill: string;
  readonly orderAllowedSender: (suffix: string) => string;
  readonly orderExclusiveFiller: (filler: string) => string;
  readonly safeTransaction: (safe: string, nonce: string) => string;
  readonly safeDelegatecall: (target: string) => string;
  readonly safeRefund: (receiver: string | undefined, amount: string, price: string) => string;
  readonly send: (amount: string, to: string) => string;
  readonly sendTokenAccount: (amount: string, tokenAccount: string, to: string) => string;
  readonly sendToOwner: (amount: string, owner: string, tokenAccount: string) => string;
  readonly sendOwnUnusual: (amount: string, to: string, path: string) => string;
  readonly burn: (amount: string) => string;
  readonly burnTokenAccount: (amount: string, account: string) => string;
  readonly allow: (spender: string, amount: string) => string;
  readonly unlimited: (asset: string) => string;
  readonly revoke: (spender: string, asset: string) => string;
  readonly increase: (spender: string, amount: string) => string;
  readonly decrease: (spender: string, amount: string) => string;
  readonly takeOnce: (spender: string, amount: string) => string;
  readonly viaPermit2: string;
  readonly viaAllowanceHolder: string;
  readonly receiveMin: (amount: string, to: string) => string;
  readonly platformFee: (bps: number, account: string) => string;
  readonly settlerFee: (bps: string, asset: string, recipient: string) => string;
  readonly receiveMinTokenAccount: (amount: string, tokenAccount: string) => string;
  readonly hyperliquidDeposit: (amount: string, dex: string, recipient: string) => string;
  readonly hyperliquidFee: (amount: string) => string;
  readonly until: (date: string) => string;
  readonly operatorAllow: (spender: string, asset: string) => string;
  readonly operatorRevoke: (spender: string, asset: string) => string;
  readonly maxFee: (fee: string) => string;
  readonly feeUnknown: string;
  readonly networkLine: (label: string) => string;
  readonly unknownEvmChain: (chainId: number) => string;
  readonly unverifiedToken: (amount: string, asset: string) => string;
  readonly delegateTo: (name: string, version: string) => string;
  readonly revokeDelegation: string;
  readonly stakeCreate: (account: string, amount: string) => string;
  readonly stakeDelegate: (account: string, validator: string) => string;
  readonly stakeDeactivate: (account: string) => string;
  readonly stakeWithdraw: (amount: string, account: string, to: string) => string;
  readonly stakeSplit: (amount: string, account: string, to: string) => string;
  readonly lidoSubmit: (amount: string, receive: string) => string;
  readonly lidoRequest: (amount: string, owner: string) => string;
  /** `ids` is the request ids joined with ", " by the renderer. */
  readonly lidoClaim: (ids: string) => string;
  /** `resource` is the already-looked-up `tronResource` string. */
  readonly tronFreeze: (amount: string, resource: string) => string;
  readonly tronUnfreeze: (amount: string, resource: string) => string;
  /** `lock` is "", `tronLockDefault` or `tronLock(...)`, already rendered. */
  readonly tronDelegateResource: (
    resource: string,
    amount: string,
    receiver: string,
    lock: string,
  ) => string;
  readonly tronLockDefault: string;
  readonly tronLock: (blocks: string, hours: string) => string;
  readonly tronUndelegateResource: (resource: string, amount: string, receiver: string) => string;
  readonly tronWithdrawUnfrozen: string;
  readonly tronCancelUnfreeze: string;
  readonly tronClaimRewards: string;
  readonly tronVoteHeader: string;
  readonly tronVote: (count: string, witness: string) => string;
  readonly tronTakeover: (addresses: ReadonlyArray<string>) => string;
  readonly tronContract: (name: string) => string;
  readonly tronField: string;
  readonly tronPermissionKind: Readonly<Record<"owner" | "witness" | "active", string>>;
  readonly tronPermission: (
    kind: string,
    name: string,
    threshold: string,
    keys: ReadonlyArray<{ readonly address: string; readonly weight: string }>,
    operations?: ReadonlyArray<string>,
  ) => string;
  readonly tronPermissionId: (id: number) => string;
  readonly memoHeading: string;
  readonly memoData: (hex: string) => string;
  readonly memoLength: (n: number) => string;
  readonly tronExpires: (datetime: string) => string;
  readonly tronFeeLimit: (fee: string) => string;
  readonly tronBandwidthFee: string;
  readonly tronResource: Readonly<Record<TronResource, string>>;
  readonly warnings: Readonly<Record<IntentWarningKind, (message: string) => string>>;
  readonly bridgeLine: (
    network: string,
    amount: string,
    to: string,
    deadline: string,
    refundTo: string,
  ) => string;
  readonly stakeAuthority: (account: string, role: string, authority: string) => string;
  readonly stakeRole: Readonly<Record<"staker" | "withdrawer", string>>;
  readonly hlChain: Readonly<Record<"Mainnet" | "Testnet", string>>;
  readonly hlUsdSend: (amount: string, destination: string) => string;
  readonly hlWithdraw: (amount: string, destination: string) => string;
  readonly hlWithdrawFee: string;
  readonly hlSpotSend: (amount: string, token: string, destination: string) => string;
  readonly hlTokenId: string;
  readonly hlClassTransfer: (amount: string, toPerp: boolean) => string;
  readonly hlDex: (dex: string) => string;
  readonly hlSendAsset: (
    amount: string,
    token: string,
    sourceDex: string,
    destination: string,
    destinationDex: string,
  ) => string;
  readonly hlSubAccount: (address: string) => string;
  readonly hlStakeDeposit: (hype: string) => string;
  readonly hlStakeWithdraw: (hype: string) => string;
  readonly hlDelegate: (hype: string, validator: string) => string;
  readonly hlUndelegate: (hype: string, validator: string) => string;
  readonly hlApproveAgent: (agent: string, name: string | undefined) => string;
  readonly hlAgentExpiry: (date: string) => string;
  readonly hlAgentNoExpiry: string;
  readonly hlAgentHeld: string;
  readonly hlAgentNotHeld: string;
  readonly hlAgentPowers: string;
  readonly hlBuilderFee: (builder: string, rate: string) => string;
  readonly pmOrderTitle: string;
  readonly pmExchange: (name: string, address: string) => string;
  readonly pmProxyFunds: (maker: string) => string;
  readonly pmSafeFunds: (maker: string) => string;
  readonly pmDepositFunds: (maker: string) => string;
  readonly pmBuyShares: (shares: string, tokenId: string) => string;
  readonly pmPayMax: (pusd: string, price: string) => string;
  readonly pmSellShares: (shares: string, tokenId: string) => string;
  readonly pmReceiveMin: (pusd: string, price: string) => string;
  readonly pmFeeSetAtMatch: string;
  readonly pmBuilder: (hex: string) => string;
  readonly pmMetadata: (hex: string) => string;
  readonly pmAuthFor: (address: string) => string;
  readonly pmAuthTime: (date: string) => string;
  readonly pmAuthNonce: (nonce: string) => string;
  readonly pmAuthScope: string;
  readonly pmBatchHeader: (wallet: string, nonce: string, deadline: string) => string;
  readonly pmReceiveAt: (
    amount: string,
    to: string,
    recipient: "self" | "signer" | "other",
  ) => string;
  readonly pmRedeemWhole: (system: string, conditionId: string) => string;
  readonly pmRedeemShares: (
    shares: string,
    outcome: string,
    system: string,
    conditionId: string,
  ) => string;
  readonly pmRedeemPayout: string;
  readonly pmMergeShares: (amount: string, system: string, conditionId: string) => string;
  readonly polymarketFunction: string;
  readonly authAnyone: string;
  readonly authOnlyRecipient: (to: string) => string;
  readonly authWindow: (after?: string, before?: string) => string;
  readonly authCancel: (nonce: string) => string;
  readonly morphoGrant: (x: string) => string;
  readonly morphoRevoke: (x: string) => string;
  readonly aaveCredit: (x: string, amount: string) => string;
  readonly aaveRevoke: (x: string, asset: string) => string;
  readonly authorityUnverified: (c: string) => string;
  readonly snapshotAlias: (x: string) => string;
  readonly signatureDeadline: (date: string) => string;
  readonly fcAddKey: (key: string, fid: string) => string;
  readonly fcKeyRequest: (fid: string, key: string) => string;
  readonly fiat24SendToAccount: (amount: string, account: string) => string;
  readonly fiat24Spender: Readonly<Record<"card" | "deposit", string>>;
  readonly fiat24Function: string;
  readonly fiat24ReceiveAtRate: (symbol: string) => string;
  readonly fiat24ExactOut: (amount: string, pay: string) => string;
  readonly fiat24Payout: (amount: string) => string;
  readonly fiat24PayoutPayee: (payee: string) => string;
  readonly fiat24PayoutPurpose: (purposeId: string) => string;
  readonly fiat24PayoutReference: (ref: string) => string;
  readonly fiat24OpenAccount: (account: string) => string;
  readonly fiat24Grant: string;
  readonly fiat24SessionTitle: string;
  readonly fiat24SessionBearer: (date: string) => string;
  readonly fiat24SessionPower: string;
  readonly fiat24SessionSigns: (message: string) => string;
  readonly clearApproval: (asset: string, id: string) => string;
  readonly delegateRevoked: (account: string) => string;
};

/** The spark.approve prompt's wording. */
export type SparkText = {
  readonly titles: Readonly<Record<SparkApprovalSummary["kind"], string>>;
  readonly send: (sats: number, to: string) => string;
  readonly pay: (sats: number, hash: string) => string;
  readonly payOpen: (hash: string) => string;
  readonly withdraw: (sats: number, address: string) => string;
  readonly maxFee: (maxFee: number) => string;
  readonly sendToken: (amount: string, token: string, to: string) => string;
};

/**
 * The card surface's wording: reader prompts and secure-input labels. `name` arguments are the
 * already-looked-up `opName` string; `base` in `lastAttempt`/`attemptsLeft` is the access-code ask
 * they extend.
 */
export type CardText = {
  readonly opName: Readonly<Record<CardOpName, string>>;
  readonly tapRetry: (name: string) => string;
  readonly tapRetryCard: (name: string, card: string) => string;
  readonly tapHold: (name: string) => string;
  readonly tapHoldCard: (name: string, card: string) => string;
  readonly accessCode: string;
  readonly accessCodeCard: (card: string) => string;
  readonly lastAttempt: (base: string) => string;
  readonly attemptsLeft: (base: string, remaining: number) => string;
  readonly newAccessCode: string;
  readonly confirmShort: string;
  readonly confirmAgain: string;
  readonly shortId: string;
  readonly signAny: string;
  readonly signCard: (card: string) => string;
  readonly tampered: string;
  readonly unchanged: string;
};

/** The hyperliquid-l1-agent session approval's wording; cap lines keep their assembly logic. */
export type HyperliquidAgentText = {
  readonly title: string;
  readonly agent: (name: string, scope: string) => string;
  readonly validUntil: (day: string) => string;
  readonly budget: (notional: string) => string;
  readonly leverage: (max: string) => string;
  readonly capPerp: string;
  readonly capSpot: string;
  readonly sells: string;
  readonly remaining: (left: string) => string;
};

export type PromptTable = {
  readonly core: Readonly<Record<CorePromptKind, KeystorePrompt>>;
  readonly card: Readonly<Record<CardPromptKind, (cards: string) => KeystorePrompt>>;
  readonly hardware: Readonly<
    Record<HardwarePromptKind, (device: string, groupIndex: number) => KeystorePrompt>
  >;
  readonly exportAccount: ExportAccountText;
  readonly backupPassword: Readonly<Record<BackupPasswordLabel, string>>;
  readonly backupCredentialName: string;
  readonly sessionApprovalCode: (code: string) => string;
  readonly chain: ChainText;
  readonly spark: SparkText;
  readonly device: Readonly<Record<DeviceDisplay, string>>;
  readonly cardText: CardText;
  readonly hyperliquidAgent: HyperliquidAgentText;
};

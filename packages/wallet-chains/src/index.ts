/**
 * @qntx/wallet-chains — shared chain semantics for the wallet. Types here are wire-safe: values
 * crossing the main↔kernel protocol are Uint8Array, safe integers, strings, booleans, arrays and
 * plain objects. Quantities are canonical `0x` hex (lowercase, no leading zeros, `0x0` for zero),
 * token amounts are decimal strings of the smallest unit.
 */

import { hasHiddenCharacters, isEncodedBytes } from "./display.ts";
import { parseSignIn } from "./sign-in.ts";
import type { SignInParse } from "./sign-in.ts";

export { displayExcerpt, hasHiddenCharacters, isEncodedBytes } from "./display.ts";
export { MEMO_MAX_BYTES, memoBytes } from "./memo.ts";
export type { DisplayExcerpt } from "./display.ts";
export { parseSignIn } from "./sign-in.ts";
export type { SignInClaim, SignInParse } from "./sign-in.ts";
export { NETWORK_EXPLORERS } from "./explorers.ts";
export type { NetworkExplorer } from "./explorers.ts";

export type ChainFamily = "evm" | "solana" | "bitcoin" | "tron";

/** BIP-32/SLIP-10 indices, >= 2^31 hardened; `[]` = the key itself. */
export type KeyPath = ReadonlyArray<number>;

export type TaskKey = { readonly path: KeyPath; readonly publicKey: Uint8Array };

export type EcdsaTask = {
  readonly scheme: "ecdsa-secp256k1";
  readonly path: KeyPath;
  /** 33-byte compressed public key the signature must verify under. */
  readonly publicKey: Uint8Array;
  /** 32-byte digest. */
  readonly digest: Uint8Array;
};

export type Bip340Task = {
  readonly scheme: "bip340";
  readonly path: KeyPath;
  /** 32-byte x-only output key Q the signature verifies under. */
  readonly publicKey: Uint8Array;
  /** 32-byte message. */
  readonly message: Uint8Array;
  /** 32-byte scalar tweak the signer adds to its key: Q = P + t·G. */
  readonly tweak: Uint8Array;
};

export type Ed25519Task = {
  readonly scheme: "ed25519";
  readonly path: KeyPath;
  /** 32-byte public key. */
  readonly publicKey: Uint8Array;
  readonly message: Uint8Array;
};

export type SignTask = EcdsaTask | Bip340Task | Ed25519Task;
export type SignScheme = SignTask["scheme"];

/** An assemble result: the final artefact, or the next plan a dependent signature requires. */
export type Assembled<A, P> =
  | { readonly kind: "signed"; readonly artefact: A }
  | { readonly kind: "next"; readonly plan: P };

export type AccountRef =
  | {
      readonly kind: "hd";
      readonly walletId: string;
      readonly groupIndex: number;
      readonly template: string;
    }
  | { readonly kind: "imported"; readonly keyId: string; readonly family: ChainFamily };

/** The BIP-44/49/84/86 account-level templates a bitcoin.psbt input may sign under. */
export type BitcoinTemplate = "btc.bip44" | "btc.bip49" | "btc.bip84" | "btc.bip86";

export type SignRequest =
  | {
      readonly kind: "bitcoin.psbt";
      readonly network: string;
      /** The wallet group whose keys sign; each signed input names its template. */
      readonly account: {
        readonly kind: "hd";
        readonly walletId: string;
        readonly groupIndex: number;
      };
      /** Who built this request — only "internal" requests may raise the change mark. */
      readonly origin: "internal" | "external";
      readonly psbt: Uint8Array;
      /** Inputs to sign — non-empty, unique, ascending by index, in range; each with its template. */
      readonly sign: ReadonlyArray<{ readonly index: number; readonly template: BitcoinTemplate }>;
    }
  | {
      readonly kind: "bitcoin.message";
      readonly network: string;
      readonly account: AccountRef;
      readonly address: string;
      readonly message: string;
      readonly format: "bip322-simple" | "legacy";
      /** Account change chain and index the address is derived at (0 = receive, 1 = change). */
      readonly change: 0 | 1;
      readonly index: number;
    }
  | {
      readonly kind: "solana.transaction";
      readonly network: string;
      readonly account: AccountRef;
      /** Compiled wire message (legacy or v0). */
      readonly message: Uint8Array;
      readonly lookupTables?: ReadonlyArray<{
        readonly address: string;
        readonly addresses: ReadonlyArray<string>;
      }>;
    }
  | {
      readonly kind: "solana.message";
      readonly network: string;
      readonly account: AccountRef;
      readonly message: Uint8Array;
      /** Only "raw" exists in this layer; offchain formats land with C7. */
      readonly format: "raw";
    }
  | {
      readonly kind: "evm.transaction";
      readonly network: string;
      readonly account: AccountRef;
      readonly tx: EvmTransaction;
    }
  | {
      readonly kind: "evm.personal-message";
      readonly network: string;
      readonly account: AccountRef;
      readonly message: Uint8Array;
    }
  /* A Fiat24 session grant the wallet builds itself — the signed text is derived from these
     fields, never supplied. `tokenId` decimal; `deadline` Unix seconds. */
  | {
      readonly kind: "evm.fiat24-session";
      readonly network: string;
      readonly account: AccountRef;
      readonly tokenId: string;
      readonly deadline: number;
    }
  | {
      readonly kind: "evm.typed-data";
      readonly network: string;
      readonly account: AccountRef;
      readonly typedData: string;
    }
  | {
      readonly kind: "tron.transaction";
      readonly network: string;
      readonly account: AccountRef;
      /** `Transaction.raw` wire bytes — the only thing a TRON signature authorises. */
      readonly rawData: Uint8Array;
    }
  | {
      readonly kind: "tron.message";
      readonly network: string;
      readonly account: AccountRef;
      readonly message: Uint8Array;
    }
  | {
      readonly kind: "tron.typed-data";
      readonly network: string;
      readonly account: AccountRef;
      /** Canonical TIP-712 JSON (types incl. EIP712Domain, primaryType, domain, message). */
      readonly typedData: string;
    };

export type EvmAccessListEntry = {
  readonly address: string;
  readonly storageKeys: ReadonlyArray<string>;
};

type EvmTransactionBase = {
  readonly chainId: number;
  readonly nonce: number;
  readonly gas: string;
  readonly value: string;
  readonly data: string;
  readonly to?: string;
};

/**
 * A complete transaction — every field the signer needs is present; `to` absent means contract
 * creation.
 */
export type EvmTransaction =
  | (EvmTransactionBase & { readonly type: "legacy"; readonly gasPrice: string })
  | (EvmTransactionBase & {
      readonly type: "eip2930";
      readonly gasPrice: string;
      readonly accessList: ReadonlyArray<EvmAccessListEntry>;
    })
  | (EvmTransactionBase & {
      readonly type: "eip1559";
      readonly accessList: ReadonlyArray<EvmAccessListEntry>;
      readonly maxFeePerGas: string;
      readonly maxPriorityFeePerGas: string;
    })
  | (Omit<EvmTransactionBase, "to"> & {
      readonly type: "eip7702";
      readonly to: string;
      readonly accessList: ReadonlyArray<EvmAccessListEntry>;
      readonly maxFeePerGas: string;
      readonly maxPriorityFeePerGas: string;
      /**
       * One self-sponsored authorization: its chain id is the transaction's chain id and its nonce
       * is `tx.nonce + 1`, so multi-tuple or nonce-mismatched authorizations are unrepresentable.
       * The zero address revokes an existing delegation.
       */
      readonly authorization: { readonly address: string };
    });

export type Verifiability = "full" | "partial" | "opaque";

/** Why a request is blind: the signer can neither show it nor bound what it authorises. */
export type BlindReason =
  // message content that is not readable text: non-UTF-8 bytes, or text with a hazard —
  // digest-length (32 bytes), hidden characters, or an encoded-bytes rendering; also a
  // typed-data document with a hidden character in a string value
  | "message-bytes"
  // unclaimed typed data carrying a hash or raw-bytes leaf the signature does not name
  | "typed-data-commitment"
  // typed data a recognised family claims, in a shape the decoder does not recognise
  | "typed-data-variant"
  // typed data that cannot be shown in full: an unrecognised document over the leaf budget, or a
  // recognised Seaport order with more offer or consideration items than the prompt shows
  | "typed-data-oversize"
  | "token-function" // an unrecognised function of a built-in-table token
  | "account-code" // calldata to the signing account itself (its own, possibly delegated, code)
  | "safe-delegatecall" // a Safe delegatecall to anything but canonical MultiSendCallOnly entries
  | "safe-refund-unbounded" // a SafeTx with gasPrice > 0: the refund total depends on executor gas
  // an undecoded instruction of a core Solana program (System, Token, Token-2022, Stake, Associated
  // Token) that the signer takes part in
  | "core-instruction"
  // an undecoded program outside the family table receives the signer, and the accounts it can act
  // on cannot be listed — writable addresses loaded from lookup tables, or more than
  // PROGRAM_AUTHORITY_ACCOUNTS
  | "program-authority"
  // an account the decoded Solana intent names to the user — recipient, owner, authority,
  // delegate, mint, stake or vote account — resolves through caller-supplied lookup-table
  // contents the signer cannot verify
  | "lookup-table-account"
  // a TRON contract type the wallet does not describe (unsupported or unknown enum value)
  | "tron-contract"
  // TRON raw/contract/value fields the decoder cannot bound, or an enum out of the modeled range
  | "tron-field"
  // a TRON permission update: decoded in full, but it hands account control to other keys
  | "tron-permission-update"
  // a call to a chain's CCTP TokenMessengerV2 that is not a fully described Hyperliquid
  // deposit — an unrecognised burn or hook could send the minted USDC anywhere
  | "cctp-destination"
  // an undecoded call of a Fiat24 contract, or a Fiat24-specific selector sent to any
  // other contract or network
  | "fiat24-function"
  // a Fiat24 account access grant presented as a raw personal message — the wallet signs
  // grants only from the structured request it builds itself
  | "fiat24-session-grant"
  // an undecoded or off-shape call of a pinned Polymarket ramp, collateral adapter or V2 Router
  | "polymarket-function";

/** One leaf of an unrecognised typed-data document, as a display line. */
export type TypedDataLeaf = { readonly path: string; readonly value: string };

export type IntentSummary =
  | "transfer"
  | "approve"
  | "contract-call"
  | "swap"
  | "message"
  | "authorization"
  | "batch"
  | "stake"
  | "bridge"
  | "payout";

export type AssetAmount = {
  readonly asset: string;
  readonly amount: string;
  readonly decimals?: number;
  readonly symbol?: string;
  /** NFT flows only: the decimal token id; `amount` is then the unit count. */
  readonly tokenId?: string;
};

export type AssetFlow = {
  readonly to: string;
  readonly amount: AssetAmount;
  readonly verified: boolean;
  /**
   * The output is provably unspendable (a Bitcoin script that starts with OP_RETURN or exceeds the
   * 10,000-byte script limit): `amount` is destroyed and `to` is the script hex.
   */
  readonly burn?: true;
  /**
   * A Solana unchecked `Transfer` — the instruction names no mint: the asset is whatever token the
   * SPL account holds, `amount.asset` is that account and the amount is in its base units.
   */
  readonly tokenAccount?: string;
  /**
   * The Fiat24 ledger destination the call names when `to` is a cash-token contract: `account` —
   * the ERC-721 id whose holder when the transaction runs receives the funds; `payee` — the payee
   * id whose bank account Fiat24 picks off-chain.
   */
  readonly fiat24?: { readonly account: string } | { readonly payee: string };
  /**
   * A Solana `transferChecked` whose destination token account (`to`) the same signed message
   * creates through the Associated Token Account program for this mint and token program: the
   * program enforces the derivation, so `to` is provably the associated token account of `owner`.
   */
  readonly owner?: string;
  /**
   * The output is provably on one of the account's own keys but at a path the wallet does not
   * discover (e.g. `m/84'/0'/0'/1/2147483646`): the funds are the user's, yet this wallet may never
   * display them — `to` is the decoded address and `ownPath` the derivation path text.
   */
  readonly ownPath?: string;
  /** The ENS or SNS name the recipient was resolved from; attached by the engine, never decoded. */
  readonly name?: string;
};

export type ApprovalChange =
  | {
      /** A fungible-token allowance: on the token itself, or on Permit2 when `via` is "permit2". */
      readonly kind: "allowance";
      readonly spender: string;
      /** The token and amount (base units); symbol/decimals when the token is in the built-in table. */
      readonly amount: AssetAmount;
      /**
       * `set`: the allowance becomes `amount`; `increase`/`decrease`: it changes by `amount`;
       * `transfer`: a one-time right to take up to `amount` before `expiration` (Permit2
       * SignatureTransfer).
       */
      readonly change: "set" | "increase" | "decrease" | "transfer";
      /** `amount` is the type's maximum (uint256; uint160 for Permit2). */
      readonly unlimited: boolean;
      /** Unix seconds after which the allowance lapses (Permit2), when it has one. */
      readonly expiration?: number;
      readonly via?: "permit2" | "allowance-holder";
      /** The spender is a Fiat24 contract: its card authorisation or top-up/exchange deposit. */
      readonly fiat24Spender?: "card" | "deposit";
      /** The token is in the built-in table. */
      readonly verified: boolean;
    }
  | {
      /** ERC-721/1155 `setApprovalForAll`: `spender` may move every token of `asset`. */
      readonly kind: "operator";
      readonly asset: string;
      readonly spender: string;
      /** `false` revokes. */
      readonly approved: boolean;
      readonly verified: false;
    }
  | {
      /**
       * A Solana stake account's staker or withdrawer role handed to a key other than the signer —
       * by an `Authorize`/`AuthorizeChecked` instruction, or by `Initialize` naming a non-signer.
       */
      readonly kind: "stake-authority";
      /** The stake account the role applies to. */
      readonly account: string;
      readonly role: "staker" | "withdrawer";
      /** The key receiving the role. */
      readonly authority: string;
      readonly verified: false;
    }
  | {
      /**
       * `approve(address(0), value)`: names no spender — clears ERC-721 token `value`'s approval;
       * on an ERC-20 it only touches the zero address's allowance, which no key can spend. Grants
       * nothing.
       */
      readonly kind: "approval-cleared";
      readonly asset: string;
      readonly value: string;
      readonly verified: false;
    }
  | {
      /** SPL `Revoke`: the token account's delegate loses its allowance. Grants nothing. */
      readonly kind: "delegate-revoked";
      /** The token account whose delegate is removed. */
      readonly account: string;
      readonly verified: false;
    };

/** The TRON resource a freeze/delegate acts on (ResourceCode 0/1/2). */
export type TronResource = "bandwidth" | "energy" | "tron-power";

/** A decoded TRON account permission; `operations` is the 32-byte bitmap hex, actives only. */
export type TronPermission = {
  readonly type: "owner" | "witness" | "active";
  readonly id: number;
  readonly name: string;
  /** Decimal string. */
  readonly threshold: string;
  readonly parentId: number;
  readonly operations?: string;
  readonly keys: ReadonlyArray<{ readonly address: string; readonly weight: string }>;
};

/** One staking operation shown on the signing surface. */
export type StakeAction =
  | { readonly kind: "create"; readonly account: string; readonly lamports: string }
  | { readonly kind: "delegate"; readonly account: string; readonly validator: string }
  | { readonly kind: "deactivate"; readonly account: string }
  | {
      readonly kind: "withdraw";
      readonly account: string;
      readonly to: string;
      readonly lamports: string;
    }
  /** Stake `Split`: `lamports` of `account` move to the new stake account `to`. */
  | {
      readonly kind: "split";
      readonly account: string;
      readonly to: string;
      readonly lamports: string;
    }
  /** Lido `submit` on Ethereum mainnet: ETH in, approximately `receive` stETH back. */
  | { readonly kind: "lido-submit"; readonly amount: AssetAmount; readonly receive: AssetAmount }
  /** Lido withdrawal request on Ethereum mainnet; `owner` gets the claim NFT. */
  | {
      readonly kind: "lido-request";
      readonly token: string;
      readonly amount: AssetAmount;
      readonly owner: string;
    }
  /** Lido claim of finalised withdrawal requests on Ethereum mainnet (ETH to the caller). */
  | { readonly kind: "lido-claim"; readonly requestIds: ReadonlyArray<string> }
  /** FreezeBalanceV2 / UnfreezeBalanceV2. */
  | {
      readonly kind: "tron-freeze" | "tron-unfreeze";
      readonly amount: AssetAmount;
      readonly resource: TronResource;
    }
  /** DelegateResourceContract; `lock` present only when the lock flag is set. */
  | {
      readonly kind: "tron-delegate";
      readonly receiver: string;
      readonly amount: AssetAmount;
      readonly resource: TronResource;
      readonly lock?: { readonly blocks: string };
    }
  /** UnDelegateResourceContract. */
  | {
      readonly kind: "tron-undelegate";
      readonly receiver: string;
      readonly amount: AssetAmount;
      readonly resource: TronResource;
    }
  | { readonly kind: "tron-withdraw-unfrozen" }
  | { readonly kind: "tron-cancel-unfreeze" }
  /** WithdrawBalanceContract — claims the SR-voting reward balance. */
  | { readonly kind: "tron-claim-rewards" }
  | {
      readonly kind: "tron-vote";
      readonly votes: ReadonlyArray<{ readonly witness: string; readonly count: string }>;
    };

/** The closed set of warnings the prompt knows how to render. */
export type IntentWarningKind =
  | "stake-lockup"
  | "sighash-single-anyonecanpay"
  | "permit2-witness"
  | "delegation-replaced"
  | "token-2022-transfer-fee"
  | "token-2022-extension"
  | "fiat24-internal-account"
  | "fiat24-card-pull"
  | "fiat24-unlimited-approval"
  | "fiat24-issuer-rate"
  | "fiat24-exact-out-unbounded"
  | "fiat24-payee-offchain"
  | "fiat24-swap-quote"
  | "fiat24-account-link"
  | "fiat24-account-move"
  | "fiat24-account-burn"
  | "unusual-own-output"
  | "unconfirmed-signer-output";

export type IntentWarning = {
  readonly kind: IntentWarningKind;
  readonly message: string;
  /** "danger" marks a warning for a risk the prompt words itself must carry (callers may escalate). */
  readonly level?: "danger";
};

/**
 * A fee payout a recognised 0x taker-Settler swap encodes as a BASIC action: `ppm` parts per
 * million of the Settler's balance of `asset` at that action (1e6 = all), paid to `recipient`.
 * `asset` is the native asset id or a checksummed ERC-20 address; `symbol` is the built-in token
 * table's symbol, absent for an unlisted token; `recipient` is checksummed.
 */
export type SettlerFee = {
  readonly asset: string;
  readonly symbol?: string;
  readonly ppm: number;
  readonly recipient: string;
};

/** A Fiat24 cash token — the four issuers' ERC-20s all carry two decimals. */
export type Fiat24Token = { readonly asset: string; readonly symbol: string; readonly decimals: 2 };

/** What a recognized call into a Fiat24 contract does, beyond its flows. */
export type Fiat24Action =
  | { readonly kind: "exchange"; readonly side: "exact-in"; readonly receive: Fiat24Token }
  | {
      readonly kind: "exchange";
      readonly side: "exact-out";
      readonly pay: Fiat24Token;
      readonly receive: AssetAmount;
    }
  | {
      readonly kind: "payout";
      readonly contactId: string;
      readonly purposeId?: string;
      readonly ref?: string;
    }
  | { readonly kind: "top-up"; readonly receive: Fiat24Token }
  | {
      readonly kind: "open-account";
      readonly account: string;
      /** `mintByClient` only: the token burned at the issuer-set price, bounded by allowance. */
      readonly burn?: Fiat24Token;
    }
  | { readonly kind: "session-grant"; readonly account: string; readonly deadline: number };

/**
 * A recognized Polymarket collateral or position call on Polygon (evm/polymarket-calls.ts): a
 * ramp's exact 1:1 conversion between USDC.e/USDC and pUSD, or a redeem/merge of a CTF or V2 binary
 * position. Amounts are base-unit decimal strings; addresses EIP-55.
 */
export type PolymarketCall =
  | {
      readonly kind: "wrap" | "unwrap";
      /** What `_to` receives: pUSD for a wrap, the unwrapped asset for an unwrap. */
      readonly receive: AssetAmount;
      readonly to: string;
      /** `self` — the executing wallet; `signer` — the signing account; `other` — anything else. */
      readonly recipient: "self" | "signer" | "other";
    }
  | {
      readonly kind: "redeem";
      readonly system: "ctf" | "v2";
      readonly negRisk: boolean;
      /** Lowercase hex: bytes32 for CTF, bytes31 for V2. */
      readonly conditionId: string;
      readonly outcomes: ReadonlyArray<0 | 1>;
      /** V2 only, base units; a CTF redeem always takes the whole balance, so it carries none. */
      readonly shares?: string;
    }
  | {
      readonly kind: "merge";
      readonly system: "ctf" | "v2";
      readonly negRisk: boolean;
      readonly conditionId: string;
      /** Base units burned of each outcome — the exact pUSD amount minted to the caller. */
      readonly amount: string;
    };

/** One item a Seaport order offers or requests; recognized from EIP-712 `itemType` 0–5. */
export type SeaportItem = {
  readonly kind: "native" | "erc20" | "erc721" | "erc1155" | "erc721-criteria" | "erc1155-criteria";
  /** The item's contract (EIP-55 checksummed; the zero address for `native`). */
  readonly token: string;
  /** `identifierOrCriteria` as a decimal string; a criteria root for the criteria kinds. */
  readonly identifier: string;
  readonly startAmount: AssetAmount;
  readonly endAmount: AssetAmount;
};

/** A recognized Seaport `OrderComponents` message. */
export type SeaportOrder = {
  readonly offerer: string;
  readonly zone: string;
  readonly startTime: number | undefined;
  readonly endTime: number | undefined;
  readonly offer: ReadonlyArray<SeaportItem>;
  readonly consideration: ReadonlyArray<SeaportItem & { readonly recipient: string }>;
};

/** A recognised off-chain order: what it can take from the maker and the least each recipient gets. */
export type OffchainOrder = {
  readonly protocol: "1inch" | "uniswapx" | "cow" | "0x";
  /** Whose funds the order spends (EIP-55). */
  readonly maker: string;
  /** The most the order can take from the maker. */
  readonly give: AssetAmount;
  /** The least each recipient receives when the order fills in full. */
  readonly receive: ReadonlyArray<{ readonly recipient: string; readonly amount: AssetAmount }>;
  /** Unix seconds after which it cannot fill; absent when it never expires. */
  readonly expiry?: number;
  /** It may fill in parts at the same rate. */
  readonly partialFill: boolean;
  /** 1inch: only a taker whose address ends with these 10 bytes (`0x` + 20 hex) may fill. */
  readonly allowedSender?: string;
  /** UniswapX: the filler with exclusive rights before decay starts. */
  readonly exclusiveFiller?: string;
};

/** A recognized Safe `SafeTx` message. */
export type SafeTransaction = {
  readonly safe: string;
  /** The Safe nonce as a decimal string. */
  readonly nonce: string;
  readonly operation: "call" | "delegatecall";
  readonly to: string;
  /** Wei, decimal. */
  readonly value: string;
  readonly data: string;
  /** The inner call(s) decoded with the transaction rules (no fee); one per MultiSend entry. */
  readonly calls: ReadonlyArray<DisplayIntent>;
  /**
   * The gas refund the Safe pays when `gasPrice` is not zero: `(gasUsed + baseGas) × gasPrice` of
   * the gas token, where `gasUsed` is at most `safeTxGas` for the call plus the call's own
   * overhead, which the executor can raise — so the total is not bounded by the signed fields.
   */
  readonly refund?: {
    /** `refundReceiver`; absent when it is the zero address, which pays whoever executes. */
    readonly receiver?: string;
    /** The price per gas unit, in the gas token (the native asset for the zero address). */
    readonly gasPrice: AssetAmount;
    /** `(baseGas + safeTxGas) × gasPrice`: the refund before the call's overhead gas. */
    readonly amount: AssetAmount;
  };
};

/** The Hyperliquid environment a user-signed action targets (`hyperliquidChain`). */
export type HyperliquidChain = "Mainnet" | "Testnet";

/**
 * A recognized Hyperliquid user-signed action (EIP-712 `HyperliquidSignTransaction` domain). The
 * signable shapes and field lists are nktkas's `…Types` constants (`src/api/exchange/_methods/*.ts`
 * in @nktkas/hyperliquid); amounts are the exact decimal strings signed, addresses EIP-55
 * checksummed.
 */
export type HyperliquidAction =
  | {
      readonly kind: "usd-send" | "withdraw";
      readonly chain: HyperliquidChain;
      readonly destination: string;
      readonly amount: string;
    }
  | {
      readonly kind: "spot-send";
      readonly chain: HyperliquidChain;
      readonly destination: string;
      /** `NAME:0x<tokenId>` — the name is requester text the signature does not verify on-chain. */
      readonly token: string;
      readonly amount: string;
    }
  | {
      readonly kind: "usd-class-transfer";
      readonly chain: HyperliquidChain;
      readonly amount: string;
      /** `true` moves spot → perps, `false` perps → spot. */
      readonly toPerp: boolean;
    }
  | {
      readonly kind: "send-asset";
      readonly chain: HyperliquidChain;
      readonly destination: string;
      /** `""` is perps, `"spot"` spot, otherwise a builder DEX name. */
      readonly sourceDex: string;
      readonly destinationDex: string;
      readonly token: string;
      readonly amount: string;
      /** Absent when the signed `fromSubAccount` is the empty string. */
      readonly fromSubAccount?: string;
    }
  | {
      readonly kind: "staking-deposit" | "staking-withdraw";
      readonly chain: HyperliquidChain;
      /** HYPE amount in wei (8 decimals), decimal string. */
      readonly wei: string;
    }
  | {
      readonly kind: "token-delegate";
      readonly chain: HyperliquidChain;
      readonly validator: string;
      readonly wei: string;
      readonly undelegate: boolean;
    }
  | {
      readonly kind: "approve-agent";
      readonly chain: HyperliquidChain;
      readonly agent: string;
      /** The agent name with any ` valid_until <ms>` suffix stripped; `""` is an unnamed agent. */
      readonly name: string;
      /** Milliseconds since epoch the agent's authority ends, when the name carries one. */
      readonly validUntil?: number;
    }
  | {
      readonly kind: "approve-builder-fee";
      readonly chain: HyperliquidChain;
      readonly builder: string;
      /** The signed percent string, e.g. `"0.1%"`. */
      readonly maxFeeRate: string;
    };

/**
 * A recognized Polymarket typed-data request: a CLOB order (EOA, proxy, Safe or the ERC-7739
 * deposit-wallet envelope), the CLOB L1 auth signature, or a deposit-wallet call batch. Every
 * alternative is produced only by the exact document shapes in `evm/polymarket.ts`.
 */
export type PolymarketContent =
  | {
      readonly kind: "order";
      /** The allow-listed exchange the order verifies against. */
      readonly exchange: {
        readonly address: string;
        readonly name: string;
        readonly version: "2" | "3";
      };
      readonly side: "buy" | "sell";
      /** The outcome token id, decimal string. */
      readonly tokenId: string;
      /** The order's funding address and signer, EIP-55. */
      readonly maker: string;
      readonly signer: string;
      /** Whose funds the order commits: the account, its CREATE2 proxy/Safe, or a deposit wallet. */
      readonly wallet: "account" | "proxy" | "safe" | "deposit-wallet";
      /**
       * What the order gives up: BUY pays pUSD `makerAmount`, SELL pays `makerAmount` outcome
       * shares (asset = the market's outcome-token contract, `tokenId` set).
       */
      readonly give: AssetAmount;
      /** What the order receives at minimum: BUY shares `takerAmount`, SELL pUSD `takerAmount`. */
      readonly receive: AssetAmount;
      /** PUSD base units per whole share, rounded down; `exact` false when it does not divide. */
      readonly price: { readonly amount: string; readonly exact: boolean };
      /** Signed bytes32 values shown verbatim, only when not zero; lowercase hex. */
      readonly builder?: string;
      readonly metadata?: string;
    }
  | {
      readonly kind: "auth";
      /** The account the credentials are derived for, EIP-55. */
      readonly address: string;
      /** Unix seconds. */
      readonly timestamp: number;
      readonly nonce: string;
    }
  | {
      readonly kind: "batch";
      /** The deposit wallet the batch executes on, EIP-55. */
      readonly wallet: string;
      readonly nonce: string;
      /** Unix seconds after which the batch lapses (uint48). */
      readonly deadline: number;
      /** The decoded call intents; empty when the batch is blind (oversize). */
      readonly calls: ReadonlyArray<DisplayIntent>;
    };

/**
 * A recognised EIP-3009 authorization signed to the token contract itself by its
 * `from`/`authorizer`.
 */
export type TokenAuthorization =
  | {
      readonly kind: "transfer" | "receive";
      readonly to: string;
      /** Asset = the token contract (domain.verifyingContract); symbol/decimals when listed. */
      readonly amount: AssetAmount;
      /** Unix seconds; valid only strictly after it (0 = at once). */
      readonly validAfter: number;
      /** Unix seconds; valid only strictly before it; absent when ≥ 2^48. */
      readonly validBefore?: number;
    }
  | {
      readonly kind: "cancel";
      readonly token: string;
      /** Bytes32, lowercase hex */ readonly nonce: string;
    };

/** Typed data that hands the signer's account authority to someone else. */
export type AccountAuthority =
  | {
      readonly kind: "morpho";
      readonly contract: string;
      readonly verified: boolean;
      readonly authorized: string;
      readonly grant: boolean;
      readonly deadline?: number;
    }
  | {
      readonly kind: "aave-credit";
      readonly contract: string;
      readonly verified: boolean;
      readonly delegatee: string;
      readonly amount: AssetAmount;
      readonly unlimited: boolean;
      readonly deadline?: number;
    }
  | { readonly kind: "snapshot-alias"; readonly alias: string };

/** A Farcaster signer-key document: adding a key to the signer's account, or an app's key request. */
export type FarcasterKey = {
  readonly kind: "add" | "request";
  readonly key: string;
  readonly requestFid: string;
  readonly deadline?: number;
};

/** The EIP-712 domain fields a wallet shows. */
export type TypedDataDomain = {
  readonly name?: string;
  readonly version?: string;
  readonly chainId?: number;
  /** EIP-55 checksummed. */
  readonly verifyingContract?: string;
  readonly salt?: string;
};

/** What a message request signs. */
export type MessageContent =
  | { readonly kind: "text"; readonly text: string; readonly signIn?: SignInParse }
  | { readonly kind: "bytes"; readonly hex: string }
  | {
      readonly kind: "typed-data";
      readonly primaryType: string;
      readonly domain: TypedDataDomain;
      readonly data: Readonly<Record<string, unknown>>;
      /** A recognized Seaport order; only the exact `OrderComponents` shape populates it. */
      readonly seaport?: SeaportOrder;
      /** A recognised off-chain order (1inch LOP, UniswapX permit-witness, CoW GPv2). */
      readonly order?: OffchainOrder;
      /** A recognized Safe transaction; only the exact `SafeTx` shape populates it. */
      readonly safe?: SafeTransaction;
      /** A recognized Hyperliquid user-signed action under the `HyperliquidSignTransaction` domain. */
      readonly hyperliquid?: HyperliquidAction;
      /** A recognized Polymarket order, CLOB auth signature or deposit-wallet batch. */
      readonly polymarket?: PolymarketContent;
      /** A recognized EIP-3009 authorization signed to the token contract itself. */
      readonly authorization?: TokenAuthorization;
      /** A recognized document handing the signer's account authority to someone else. */
      readonly authority?: AccountAuthority;
      /** A recognized Farcaster signer-key document. */
      readonly farcaster?: FarcasterKey;
      /**
       * Every leaf of an unrecognised document that fits the display budget; absent for a
       * recognized shape and for one too large to show in full. Present even when the document is
       * blind (`typed-data-commitment`), so the prompt can still show the leaves it signs.
       */
      readonly fields?: ReadonlyArray<TypedDataLeaf>;
    };

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const utf8Encode = new TextEncoder();

const bytesContent = (bytes: Uint8Array): MessageContent => ({
  kind: "bytes",
  hex: `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`,
});

/**
 * Strict UTF-8 text with any sign-in recognition for `family`, else the raw bytes as hex — every
 * valid UTF-8 input is text, including 32-byte and hidden-character texts (`messageTextHazard` says
 * which of those is blind); only a message that fails UTF-8 decoding is bytes.
 */
export const messageContent = (
  bytes: Uint8Array,
  family: "evm" | "solana" | "tron",
): MessageContent => {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return bytesContent(bytes);
  }
  const signIn = parseSignIn(text, family);
  return signIn === undefined ? { kind: "text", text } : { kind: "text", text, signIn };
};

export type DisplayIntent = {
  readonly family: ChainFamily;
  readonly network: string;
  readonly summary: IntentSummary;
  readonly outflows: ReadonlyArray<AssetFlow>;
  readonly approvals: ReadonlyArray<ApprovalChange>;
  /**
   * The minimums the settlement contracts enforce on-chain for recognised swaps — each
   * `minAmountOut` a Settler requires its own balance to reach before paying the recipient, not an
   * estimate. Present only when non-empty; a batch concatenates its calls' lists like the others.
   */
  readonly minimumReceived?: ReadonlyArray<{
    readonly to: string;
    readonly amount: AssetAmount;
    /**
     * The instruction names no mint for what the destination account receives — the amount is in
     * that SPL account's base units, like `AssetFlow.tokenAccount`.
     */
    readonly tokenAccount?: string;
  }>;
  /**
   * `l1Data`: an upper bound the engine computes — the L1 data fee estimate times the fee model's
   * safety margin, in the gas token, plus the operator fee at the full gas limit — charged on top
   * of `max`; not decodable from the transaction, so the kernel's own decode never sets it.
   */
  readonly fee: { readonly max: AssetAmount; readonly l1Data?: AssetAmount } | undefined;
  /**
   * Recognized Solana stake operations — create, delegate, deactivate, withdraw — one per
   * instruction, in order. Present only when non-empty.
   */
  readonly staking?: ReadonlyArray<StakeAction>;
  /**
   * A recognized Across SpokePool deposit: the calldata-stated destination chain, the fill deadline
   * after which an unfilled deposit refunds `refundTo` on this chain.
   */
  readonly bridge?: {
    readonly destinationNetwork: string;
    readonly fillDeadline: number;
    readonly refundTo: string;
  };
  /**
   * A fully described CCTP Hyperliquid deposit: the forward-hook recipient (always the signer), the
   * perps or spot account it funds, and the largest Circle fee the call permits.
   */
  readonly hyperliquidDeposit?: {
    readonly recipient: string;
    readonly dex: "perps" | "spot";
    readonly maxFee: AssetAmount;
  };
  /** A recognized Fiat24 action the generic lines cannot describe (exchange, payout, …). */
  readonly fiat24?: Fiat24Action;
  /**
   * Jupiter platform fees the decoded swap instructions charge: `bps` of the sell amount or of the
   * route output, paid into `account`, a token account of one of the pair's mints (the program
   * picks the side by that account's mint); "" when the account resolves through a lookup table.
   * Present only when non-empty.
   */
  readonly platformFees?: ReadonlyArray<{ readonly bps: number; readonly account: string }>;
  /**
   * The fee payouts a recognised 0x taker-Settler swap encodes in its actions — the integrator's
   * and 0x's own, indistinguishable on chain — each a ppm share of the Settler's token balance at
   * that action, in action order. Present only when non-empty; a batch concatenates its calls'
   * lists like `minimumReceived`.
   */
  readonly settlerFees?: ReadonlyArray<SettlerFee>;
  /** A recognized Polymarket collateral/position call (wrap/unwrap, redeem, merge). */
  readonly polymarket?: PolymarketCall;
  readonly warnings: ReadonlyArray<IntentWarning>;
  /** What a message request signs; absent for transactions. */
  readonly message?: MessageContent;
  readonly verifiability: Verifiability;
  /** Present iff the transaction carries an EIP-7702 authorization. */
  readonly delegation?:
    | {
        readonly kind: "set";
        readonly delegator: string;
        readonly name: string;
        readonly version: string;
      }
    | { readonly kind: "revoke" };
  /** The decoded inner calls of a recognized ERC-7821 batch execute. */
  readonly calls?: ReadonlyArray<DisplayIntent>;
  /** The contract an EVM call with calldata runs: the callee, or the address a creation deploys. */
  readonly contract?: {
    readonly address: string;
    readonly created: boolean;
    /** `data`'s first four bytes (all of it when shorter); absent on a creation. */
    readonly selector?: string;
    /** The built-in token table's symbol, when the callee is a listed token. */
    readonly symbol?: string;
  };
  /**
   * Solana only: the program ids of instructions the decoder does not recognise, de-duplicated in
   * first-appearance order; present iff non-empty (so iff a Solana transaction is `opaque`).
   */
  readonly programs?: ReadonlyArray<string>;
  /**
   * Solana only: the undecoded programs outside the family table that receive the signer — what
   * each can move with its authority; present iff non-empty.
   */
  readonly programAuthority?: ReadonlyArray<ProgramAuthority>;
  /**
   * Solana only: the transaction's SPL Memos in instruction order, text when the bytes are UTF-8
   * without hidden characters and hex otherwise (the same rule as TRON's memo); present iff the
   * transaction carries at least one memo.
   */
  readonly solana?: {
    readonly memos: ReadonlyArray<
      | { readonly kind: "text"; readonly text: string }
      | { readonly kind: "bytes"; readonly hex: string }
    >;
  };
  /** TRON transaction fields the prompt shows on every request. */
  readonly tron?: {
    readonly contractType: string;
    /** Unix ms. */
    readonly expiration: number;
    /** Present only when the contract's Permission_id is non-zero. */
    readonly permissionId?: number;
    readonly memo?:
      | { readonly kind: "text"; readonly text: string }
      | { readonly kind: "bytes"; readonly hex: string };
    /** Full permission content of an AccountPermissionUpdateContract. */
    readonly permissionUpdate?: {
      readonly owner: TronPermission;
      readonly witness?: TronPermission;
      readonly actives: ReadonlyArray<TronPermission>;
    };
  };
  /** Why the request is blind — the signer can neither show it nor bound what it authorises. */
  readonly blind?: BlindReason;
};

/**
 * A request is blind exactly when the decoder set `blind` — what the prompt prints does not bound
 * what the signature authorises. A request the decoder can describe in full but not verify (an
 * `opaque` call, an unrecognised but fully listed typed-data document whose leaves are readable
 * values) is not blind; one whose every leaf is a commitment, or which a decoded family claims in
 * an unrecognised shape, is.
 */
export const isBlindIntent = (intent: Pick<DisplayIntent, "blind">): boolean =>
  intent.blind !== undefined;

export type MessageTextHazard = "digest-length" | "hidden-characters" | "encoded-bytes";

/**
 * Why text `text` cannot be read as what the signature authorises, in precedence order: a UTF-8
 * length of exactly 32 bytes is a digest — Safe's eth_sign path (`v > 30`) and EIP-191 digest
 * verifiers sign `"\x19Ethereum Signed Message:\n32" ‖ digest`, and only a 32-byte message has that
 * preimage, so no display can tell a 32-byte text from a digest that happens to be UTF-8; a
 * deceptive code point means what the owner reads is not what was signed; and an encoded-bytes
 * rendering shows the encoding, not the bytes it encodes.
 */
export const messageTextHazard = (text: string): MessageTextHazard | undefined => {
  if (utf8Encode.encode(text).length === 32) {
    return "digest-length";
  }
  if (hasHiddenCharacters(text)) {
    return "hidden-characters";
  }
  if (isEncodedBytes(text)) {
    return "encoded-bytes";
  }
  return undefined;
};

/**
 * Why a message is blind. `bytes` always is — no prompt can show it. `text` is blind when it
 * carries a `messageTextHazard`. Checking the content again here gives callers that build `{ kind:
 * "text" }` themselves the same verdict.
 */
export const messageBlindReason = (message: MessageContent): BlindReason | undefined =>
  message.kind === "bytes"
    ? "message-bytes"
    : message.kind === "text" && messageTextHazard(message.text) !== undefined
      ? "message-bytes"
      : undefined;

/**
 * An undecoded Solana program outside the family table that receives the signer, and the writable
 * accounts it can reach with that signature.
 */
export type ProgramAuthority = {
  readonly program: string;
  /** The signer is writable in the message: the program can move all of its SOL. */
  readonly sol: boolean;
  /** The instruction's writable accounts other than the signer, first-appearance order. */
  readonly accounts: ReadonlyArray<{
    readonly address: string;
    /** Set when the account is provably the signer's ATA (Token or Token-2022) for a listed mint. */
    readonly token?: { readonly mint: string; readonly symbol: string };
  }>;
};

export { ChainError } from "./errors.ts";
export type { ChainErrorCode } from "./errors.ts";

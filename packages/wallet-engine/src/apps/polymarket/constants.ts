/**
 * Polymarket hosts (docs.polymarket.com getting-started/api.md; research.md §5). Every request goes
 * to one of these over the injected fetch — nothing else is a valid base.
 */

/** Gamma API — market/event metadata (events, markets, search). */
export const GAMMA_HOST = "https://gamma-api.polymarket.com";

/** CLOB REST — order book, prices, fees, server time, L2-authenticated trading. */
export const CLOB_HOST = "https://clob.polymarket.com";

/** Data API v2 — positions, activity, resolutions, approvals. */
export const DATA_HOST = "https://data-api.polymarket.com";

/** Relayer — deposit-wallet deploy, batched approvals, Safe transactions. */
export const RELAYER_HOST = "https://relayer-v2.polymarket.com";

/** Market-channel WebSocket (`/ws/market`) — book/price/trade events. */
export const MARKET_WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";

/** User-channel WebSocket (`/ws/user`) — authenticated order/trade events (asyncapi user.json). */
export const USER_WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/user";

/* ----------------------------------------------------- account derivation --- */

/**
 * Deposit-wallet CREATE2 factory — every deposit wallet is `CREATE2(factory, keccak256(
 * abi.encode(factory, bytes32(signer))), initCodeHash)` (docs trading/wallets-auth.md §Derive a
 * Deposit Wallet Address + resources/contracts.md).
 */
export const DEPOSIT_WALLET_FACTORY: `0x${string}` = "0x00000000000Fb5C9ADea0298D729A0CB3823Cc07";

/** The beacon the current deposit-wallet proxy template points at (resources/contracts.md). */
export const DEPOSIT_WALLET_BEACON: `0x${string}` = "0x7A18EDfe055488A3128f01F563e5B479D92ffc3a";

/**
 * The UUPS implementation the pre-beacon deposit-wallet template points at (wallets deployed before
 * 2026-06-29 — resources/contracts.md; `@polymarket/client@0.18.0` walletDerivation).
 */
export const DEPOSIT_WALLET_IMPLEMENTATION: `0x${string}` =
  "0x58CA52ebe0DadfdF531Cde7062e76746de4Db1eB";

/** The Safe proxy factory legacy accounts deployed through (resources/contracts.md). */
export const SAFE_FACTORY: `0x${string}` = "0xaacFeEa03eb1561C4e67d661e40682Bd20E3541b";

/**
 * Keccak256 of the Safe proxy init code Polymarket deployed legacy accounts with
 * (`@polymarket/client@0.18.0` `walletDerivation.safeInitCodeHash` — checked on-chain, research.md
 * §1a).
 */
export const SAFE_INIT_CODE_HASH: `0x${string}` =
  "0x2bce2127ff07fb632d16c8347c4ebf501f4841168bed00d9e6ef715ddb6fcecf";

/* ------------------------------------------------------------ exchanges --- */

/** The signature chain every Polymarket exchange domain commits to (docs §Order Domain). */
export const EXCHANGE_CHAIN_ID = 137;

/** The shared EIP-712 domain name of the CTF exchanges (docs §Order Domain). */
export const CTF_EXCHANGE_NAME = "Polymarket CTF Exchange";

/** CTF Exchange v2 — non-neg-risk V1 markets (docs §Order Domain; contracts.md). */
export const CTF_EXCHANGE_V2: `0x${string}` = "0xE111180000d2663C0091e4f400237545B87B996B";

/** CTF Exchange v2 — neg-risk V1 markets (docs §Order Domain; contracts.md). */
export const NEG_RISK_EXCHANGE_V2: `0x${string}` = "0xe2222d279d744050d28e00520010520000310F59";

/** CTF Exchange v3 — `version: "v2"` markets (docs §Order Domain; contracts.md). */
export const CTF_EXCHANGE_V3: `0x${string}` = "0xe3333700cA9d93003F00f0F71f8515005F6c00Aa";

/* ------------------------------------------------------ token contracts --- */

/** PUSD — the 6-decimal collateral every approval batch approves first (concepts/pusd.md). */
export const PUSD: `0x${string}` = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB";

/** PositionManager — V2 outcome-token ledger (trading/wallets-auth.md §Set Up Trading Approvals). */
export const POSITION_MANAGER: `0x${string}` = "0x006F54F7f9A22e0000CC2AB60031000000ae9fEF";

/** Conditional Tokens — V1 outcome-token ledger (trading/wallets-auth.md; contracts.md). */
export const CONDITIONAL_TOKENS: `0x${string}` = "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045";

/** Neg Risk Adapter — converts/merges neg-risk positions (trading/wallets-auth.md; contracts.md). */
export const NEG_RISK_ADAPTER: `0x${string}` = "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296";

/**
 * USDC.e — bridged USDC on Polygon PoS, the standard CTF markets' underlying collateral
 * (resources/contracts.md; read on chain at block 98198965).
 */
export const USDC_E: `0x${string}` = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";

/** Native USDC on Polygon PoS (resources/contracts.md; read on chain at block 98198965). */
export const USDC: `0x${string}` = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";

/**
 * CollateralOnramp — wraps USDC/USDC.e into pUSD 1:1 (resources/contracts.md; read on chain at
 * block 98198965).
 */
export const COLLATERAL_ONRAMP: `0x${string}` = "0x93070a847efEf7F70739046A929D47a521F5B8ee";

/**
 * CollateralOfframp — unwraps pUSD back to USDC/USDC.e 1:1 (resources/contracts.md; read on chain
 * at block 98198965).
 */
export const COLLATERAL_OFFRAMP: `0x${string}` = "0x2957922Eb93258b93368531d39fAcCA3B4dC5854";

/**
 * CtfCollateralAdapter — pUSD-collateralized redeem/merge for standard CTF positions
 * (resources/contracts.md; read on chain at block 98198965).
 */
export const CTF_COLLATERAL_ADAPTER: `0x${string}` = "0xAdA100Db00Ca00073811820692005400218FcE1f";

/**
 * NegRiskCtfCollateralAdapter — the same for neg-risk CTF positions (resources/contracts.md; read
 * on chain at block 98198965).
 */
export const NEG_RISK_CTF_COLLATERAL_ADAPTER: `0x${string}` =
  "0xadA2005600Dec949baf300f4C6120000bDB6eAab";

/**
 * The V2 Router — redeem/merge for `version: "v2"` positions (resources/contracts.md; read on chain
 * at block 98198965).
 */
export const ROUTER: `0x${string}` = "0x12121212006e4CD160D18e3f00711DA5c3372600";

/**
 * The V2 binary module — `getResult` oracle for module-1 conditions (resources/contracts.md; read
 * on chain at block 98198965).
 */
export const BINARY_MODULE: `0x${string}` = "0x1000008dD9001B968442c1000017eaE6E0dA00Ba";

/**
 * The V2 neg-risk module — `getResult` oracle for module-2 conditions (resources/contracts.md; read
 * on chain at block 98198965).
 */
export const NEG_RISK_MODULE: `0x${string}` = "0x200000900045e3B6259600682756002200028933";

/**
 * Wrapped collateral — the neg-risk CTF positions' underlying collateral token
 * (resources/contracts.md; read on chain at block 98198965).
 */
export const WRAPPED_COLLATERAL: `0x${string}` = "0x3A3BD7bb9528E159577F7C2e685CC81A765002E2";

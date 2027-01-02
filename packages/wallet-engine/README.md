# @qntx/wallet-engine

App-side controllers over a [`@qntx/wallet`](https://www.npmjs.com/package/@qntx/wallet) `Wallet`:
the account tree, Spark payments, zaps, encrypted metadata sync and cloud backup. Controllers
expose read-only Zustand stores; every I/O dependency (`fetch`, randomness, clock, storage,
relays, cloud) is injected. The engine never holds signing keys — every wallet-owned outflow goes
through the enclave's per-operation approval.

Peer dependencies: `@qntx/wallet` (the exact release — engine and wallet must agree on the
protocol), `@qntx/wallet-chains` (exact), `@qntx/spark` and `@qntx/nostr`. The exact ranges are
this package's `peerDependencies`.

```bash
npm install @qntx/wallet-engine @qntx/wallet @qntx/wallet-worker @qntx/wallet-chains @qntx/spark @qntx/nostr
```

```ts
import { verifyEvent } from "@qntx/nostr";
import type { Wallet } from "@qntx/wallet";
import { createWalletEngine } from "@qntx/wallet-engine";
import { openIndexedDbEngineStore, openIndexedDbPublicStore } from "@qntx/wallet-engine/idb";
import { createSparkModule } from "@qntx/wallet-engine/spark";

// From your wallet setup — createWebWallet / createNodeWallet / createNativeWallet.
declare const wallet: Wallet;
declare const showCallsSheet: (origin: string, txIds: ReadonlyArray<string>) => void;

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const engine = createWalletEngine({
  wallet, // from createWebWallet / createNodeWallet / createNativeWallet
  verifyEvent, // the host's native verifier, the same one given to the wallet
  // Omit `spark` for an engine without lightning: no Spark client is ever constructed.
  spark: createSparkModule({
    network: "mainnet",
    weblnAlias: "Example",
    lightningMaxFee: (amountSats) => Math.max(10, Math.floor(amountSats / 100)),
    depositMaxFee: (amountSats) => Math.max(100, Math.floor(amountSats / 50)),
  }),
  fetch: globalThis.fetch.bind(globalThis),
  random,
  now: () => Date.now(),
  logger: { warn: (message, error) => console.warn(message, error) },
  openStore: async () =>
    openIndexedDbEngineStore({
      name: "app-engine",
      dataKey: await wallet.dataKeys.get("wallet-db"),
      random,
    }),
  showCallsStatus: ({ origin, txIds }) => showCallsSheet(origin, txIds),
  publicStore: await openIndexedDbPublicStore({ name: "app-public" }),
});
```

`EngineOptions.gateway: { url }` is the wallet gateway: tried first for RPC and Esplora on the
networks it serves, and the only source of prices, swap and bridge quotes and EVM history. The
engine sends it a fresh `x-client-id` per session and per scope.

`EngineOptions.gateway.networks` bounds which networks the gateway may be asked about. Absent, every
network the gateway reports is used. Present, the gateway's served and private-broadcast sets are
intersected with it, and no request naming a network outside it — in its path, query or body — is
sent to the gateway: on such a network every feature behaves as it does with no gateway configured.
That covers endpoint choice on `/v1/rpc`, `/v1/esplora` and `/v1/tron` and everything driven by it
(derivation, polling, transfer validation, EVM and TRON history, TRON approvals), `/v1/private/*`,
the per-network data routes `/v1/nfts/*`, `/v1/approvals/:caip2`, `/v1/risk/transaction/:caip2` and
`/v1/tokens/:caip2`, TRON token discovery, swap and bridge quotes (both bridge ends must be inside),
prices and price history (assets on other networks are left out of the batch and stay unpriced), the
Lido APR (`eip155:1`), and push subscriptions and transaction watches (only bounded networks are
subscribed). `[]` means the gateway is asked about no network; routes that name none — the networks
probe, the phishing list, eligibility and push capabilities — keep working.

`engine.networks.getState().gateway` reports the observed gateway state for the session:
`unconfigured` when no gateway is configured; `unknown` while locked or before the probe settles;
`active` with the bounded served network list, sorted; or `unavailable` with `reason` —
`unreachable` when the probe fetch throws or times out, `refused` for a non-2xx answer (with
`httpStatus`), and `incompatible` for a non-JSON or schema-incompatible answer. It is session state
and is never persisted.

For tests only, `@qntx/wallet-engine/gateway/testing` exports an in-memory fixture implementing the
same wire contract. It holds no keys and performs no network I/O; route behavior is scripted by the
test.

```ts
import { createGatewayFixture } from "@qntx/wallet-engine/gateway/testing";

const gateway = createGatewayFixture({
  networks: { served: ["eip155:11155111"] },
  rpc: () => "0xaa36a7",
});
const response = await gateway(
  new Request("https://gateway.test/v1/networks", {
    headers: { "x-client-id": "0123456789abcdef0123456789abcdef" },
  }),
);
```

`EngineOptions.gateway.riskScan` is off by default. Setting it to `true` opts every scannable
transaction request into the gateway's vendor risk scan before the approval prompt. The scan is
display-only and add-only: a verdict can add `risk-service-malicious`,
`risk-service-flagged-address` or `risk-service-suspicious` findings, never remove or reorder a
local finding, never change the bytes to sign, and never approve or refuse by itself. A verdict
covers the bytes it scanned: a `"max"` send rebuilt at approval because its amount moved is
scanned again, and the new outcome replaces the old one. A scan that
is unavailable, malformed or does not answer inside 5 s adds the visible `risk-unchecked` warning
instead; a clean scan adds nothing, and so does a request the service does not cover (an uncovered
network, a Solana batch, an EIP-7702 delegation), whose `PendingRequest.riskScan` reads
`{ status: "unchecked", reason: "unsupported" }` for a host that wants to label it. Enabling it discloses the minimum
transaction content needed for the scan — EVM `from`/`to`/`value`/`data`, Solana the fee payer and
zero-signature wire — to the scan provider through the gateway. It never sends typed data,
messages, page origin or a user identifier upstream; EVM nonce, gas and fee fields are outside the
scan subject, while a Solana wire necessarily carries the blockhash and compute-budget instructions
that are part of the exact transaction. The gateway request itself travels under the same
per-session family client id as that family's RPC traffic. Typed-data and message signatures are
not scanned.

`EngineOptions.ledgerDescriptors` is the Ledger clear-signing descriptor source. The default asks
Ledger's CAL through the engine's `fetch` — without an origin token that covers only ERC-20
transfer/approve (`/tokens` is public); typed-data and generic-calldata descriptors need a CAL
partner origin token (`calDescriptorSource({ fetch, originToken, targetDevice })`). Every lookup
reveals the token contract, chain and selector context to Ledger. Pass
`bundleDescriptorSource(bundle, { mode, targetDevice })` to stay offline, or
`async () => undefined` to disable descriptors; when the source fails the engine signs without
them and the blind-signing rule applies unchanged.

`EngineOptions.jupiterFee: { bps, owner }` makes the host's Jupiter swaps carry a platform fee:
`bps` (integer 1–1000, validated at construction) of the sell amount when the fee is paid in the
sell mint, or of the route output when it is paid in the buy mint — Jupiter picks the side by the
fee account's mint — paid into `owner`'s associated token account. At quote time the engine looks
up the candidates — the owner's ATAs of the buy mint first, then the sell mint, each under Token
then Token-2022 — in one `getMultipleAccounts` call and picks the first that exists on chain under
its own program; when none exists the swap is quoted without a fee (the skip rule — the engine
never creates the account, and an account existing under the wrong program is ignored). The fee is
bound end to end: a gateway or Jupiter answer that charges a different bps, pays a different token
account, adds a fee to a fee-less request or drops a requested one is refused when the quote is
fetched, and the check runs again against the decoded instruction when the transaction is
prepared. Without `jupiterFee` a fee-bearing Jupiter answer is refused.
`JupiterSwapQuote.fees.platform` reports the charged fee — the engine asset id of the fee mint,
the bps, the account, and a display-only `amount` at the quoted price (exact for a sell-mint fee —
the user loses exactly the sell amount; back-computed from the post-fee `outAmount` for a
buy-mint fee) — and the approval prompt shows the row. Deploy the gateway before engines that set
`jupiterFee`: an old gateway silently drops the unknown query keys, Jupiter builds without the
fee, and the engine refuses every quote.

`EngineOptions.zeroxFee: { bps, recipient }` makes the host's 0x swaps carry an integrator fee:
`bps` (integer 1–1000 — the cap 0x documents for `swapFeeBps` — validated at construction) of the
Settler's balance of the sell or buy token, paid to `recipient`. Unlike Jupiter's the fee is not a
separate account the API names: it is a payout action inside the swap calldata itself, so the
engine reads the terms out of the bytes — every exact-shape payout action, at most one integrator
payout besides 0x's own (0x's collector payouts are display-only) — and binds them end to end: a
quote whose calldata charges a different recipient or share (exactly `bps × 100` ppm), charges a
second integrator, drops a configured fee or adds an unconfigured one, or pays it in a token that
is neither swapped token is refused when the quote is fetched, and the check runs again against
the re-decoded calldata when the transaction is prepared. A swap whose payouts hide inside a
SELECT candidate — which candidate runs is decided on chain — or whose Settler predates the ppm
switch does not decode as a swap at all. `ZeroExSwapQuote.fees.integrator` reports the charged
fee — the engine asset id of the fee token, the bps, the recipient, and a display-only `amount`
(the bytes fix a share, not an amount) — and the approval prompt shows every payout row, 0x's own
included. Without `zeroxFee` a fee-bearing answer is refused. Deploy the gateway before engines
that set `zeroxFee`: an old gateway silently drops the unknown query keys, the calldata charges
nothing, and the engine refuses every quote because the configured fee is missing.

The engine follows the wallet's lock state: unlocking opens the encrypted `EngineStore` and starts
the selected account group; locking flushes pending writes, closes every Spark client, stops
polling, and ignores late results from the old session. Transaction and request state stays
readable until the next unlock reloads it.

## Surface

Each controller member is a `HostController<…>` facade: the host methods listed for it plus a
read-only `store` (`getState`, `getInitialState`, `subscribe` — use it with zustand's `useStore`).
Lifecycle, wiring between controllers and `setState` stay inside the engine. Name a member's type
as `WalletEngine["spark"]`; every type in these signatures (`AccountRef`, `TrackedTransaction`,
`PrepareParams`, `RequestResult`, the request displays, `SparkTokenBalance`, …) is exported from
the package root.

- `engine.networks` — configured chain networks (`enabled`, `info`, `endpoints`), their read
  clients (`client`, `solanaRpc`, `esplora`) and custom RPC endpoints (`addRpc`, `removeRpc`).
  `setEnabled` turns a built-in network off — persisted in state `disabled`, out of `enabled`,
  every read refused exactly like a network without endpoints — and back on.
- `engine.assets` — token and balance reads per account. A Bitcoin balance counts outputs
  protected as possible inscription or rune carriers in `protected`, apart from `native`; user
  freezes are not part of the balance (a frozen coin still counts in `native`).
- `engine.prices` — fiat spot prices and valuations, display-only.
  `setVisible` gates polling on app visibility; `setCurrency` switches the persisted quote
  currency and refetches. `history({ asset, currency, range })` reads one asset's series for
  range `1d`, `1w`, `1m` or `1y` and resolves `PriceHistory`: `points` or `unavailable` with
  reason `unsupported`, `unpriced`, `no-gateway`, `unavailable`, `rate-limited` or
  `invalid-response`. History is display-only.
- `engine.portfolio` — `portfolio.group({ walletId, groupIndex })` values one account group:
  a `Valuation` with an exact decimal `total`, a `stale` flag and the `unpriced` holding count.
- `engine.transactions` — tracked transactions (`store`, `txById`) and coin control; it builds,
  signs and records nothing itself — sends, replacements and dApp signatures go through
  `requests`. A broadcast whose outcome is unknown resolves `submitted` and the engine
  rebroadcasts the same signed bytes — never re-send it. Inclusion is not finality: a
  transaction in a block carries `block` (hash and height — EVM block number, Bitcoin height,
  Solana slot) and stays tracked at a low frequency until `final` — EVM `finalized` tag, six
  Bitcoin confirmations, Solana `finalized` commitment. A reorg returns it to `submitted`
  (polling and rebroadcast resume) and a `final` transaction is never polled again. An Ethereum
  mainnet row sent through a private relay carries `private` (`offered`, `undelivered` or
  `expired`); it is never rebroadcast publicly. Coin control: `setUtxosFrozen` / `frozenUtxos`
  persist per-account freezes, and `inputs` on a send picks the outpoints (naming a UTXO protected
  as a possible inscription carrier is the opt-in to spend it). `bitcoinFeeRates(network)`
  returns the cross-checked `slow`/`normal`/`fast` sat/vB rates a Bitcoin send prepare builds at —
  a display-only reference for fee UIs. A Bitcoin pending request (send,
  speed-up/cancel replacement or CPFP child) carries `bitcoin`, a `BitcoinBuildSummary` — every
  input's outpoint, value and ownership, the change outputs, the estimated vsize and the exact
  fee rate — display-only.
- `engine.requests` — every wallet-owned outflow becomes a request here (`prepare`, `approve`,
  `reject`, `outcome`, the sign log).
  `approve(id, method, { verify, acknowledged })` — `requiredAcknowledgement(request)` returns
  the `danger` findings and checks the host must have shown; approving without them throws
  `AcknowledgementRequiredError`. If a re-simulation changes the outcome at approval it throws
  `SimulationChangedError` and the request stays approvable. A blind request throws
  `BlindSigningDisabledError` — enable `wallet.vault.setBlindSigning` and approve it again.
  Sends take `amount: "max"` (so do the `spark`/`bitcoin` pay options and `spark-deposit`; a dApp
  origin is refused), and approval re-reads the balance behind a maximum: when it moved, the
  request is rebuilt under the same id back at `awaiting-approval` with the new amount in its
  display and `approve` throws `AmountChangedError` — confirm the new amount and approve again.
  Per chain: EVM sends the balance minus the exact fee ceiling and L1-data bound (the unused
  ceiling is refunded after inclusion — the EVM cannot send "everything"); Bitcoin sweeps the
  free spendable outputs — or the named `inputs`, coin control as with a fixed send — into one
  output with no change, refused under the recipient's dust limit; Solana drains the fee payer to
  zero unless a token or stake account depends on it, then keeps the rent-exempt minimum plus one
  signature fee, and refuses a nonexistent recipient below its rent-exempt minimum; TRON sends
  the liquid balance minus the expected burn; Spark sends the balance, or the balance minus the
  converged exit quote on the `bitcoin` option. Lightning, LNURL and spark-invoice payments
  refuse `"max"`, and an account-model chain refuses while an earlier transaction from the same
  account is unconfirmed. `quoteMaxSend(params)` resolves what `amount: "max"` would send for
  the same params — read-only: it creates no request, reserves no output, change address or
  nonce, persists and signs nothing, and raises exactly the typed refusals a `prepare` of the
  same maximum send raises (they come from the same code), so a host can show the amount for a
  fee tier and recompute on a tier change. Its `amount`, `fee` and — TRON only — `tronFee` are
  what the request would display; `checks` are the build's own, without any simulation, risk
  scan or phishing result. `send` only — Spark `pay`/`spark-deposit` maxima are out of scope —
  and internal: there is no origin. EVM and Bitcoin sends also take a custom `fee` instead of a tier —
  `{ maxFeePerGas, maxPriorityFeePerGas }` on eip1559 networks, `{ gasPrice }` on legacy ones
  (`1 … 2²⁵⁶−1` wei, priority at most the cap), `{ satPerVbyte }` (an integer `1 … 10 000`) on
  Bitcoin — signed exactly as given, checked `fee-below-network` (under the next base fee, the
  node's `eth_gasPrice` or the economy estimate) and `fee-above-network` (past twice the `fast`
  quote); a speed-up/cancel takes the same custom value at or above the replacement floor, an
  underpriced one refused. Solana and TRON refuse a custom fee object.
  Every recipient a decoded intent names — outflows, the settlement terms
  (`minimumReceived`, bridge refunds, Hyperliquid deposits, staking withdrawals and
  delegations), typed-data order/consideration/Safe/Hyperliquid destinations and any
  nested calls — is assessed against the contacts and paid history, except the signer
  itself: an unseen recipient warns `first-recipient`, a lookalike of a known address
  raises `address-poisoning`.
- `engine.history` — one newest-first activity list per account group
  (state keyed `${walletId}:${groupIndex}`). `load`/`loadMore` page backwards while `hasMore`;
  entries carry `verified`, `origin` and `flags`; `truncated` lists the networks whose provider
  left unpagable gaps.
- `engine.approvals` — the standing-authority inventory (`load`, `unload`, `refresh`,
  `setVisible`, `exposure`) and revocations (`revoke`, `revokeBatch`); see
  [Approvals](#approvals).
- `engine.nfts` — an owner's NFT inventory on one network from the gateway (`load`/`loadMore`
  page it, `refresh` re-reads the loaded pages, `detail`/`collection`/`floor` answer one item,
  collection or its marketplace floors). Inventory data is display-only — a send never builds
  from it. Media are `NftMedia` descriptors with an `active` flag: render them as images or in a
  sandbox that runs no script, never as documents. Flagged items (`spam` non-empty) are `hidden`
  by default; `setHidden(network, id, "hidden" | "shown" | undefined)` persists the override.
  `inscriptions(group, network)` lists the Bitcoin UTXOs the spend path already protects as
  possible inscription carriers — read-only. NFT sends go through `requests`: `evm-nft-send`
  takes `{ contract, items: [{ tokenId, amount? }], to }` — one entry for ERC-721, up to
  `EVM_BATCH_LIMIT` distinct ids for one ERC-1155 batch — and `solana-nft-send` takes
  `{ asset, to }` where `asset` is a Metaplex Core asset or an SPL NFT mint. Preparation
  re-reads ownership from chain and a refusal throws `PrepareRefusedError` with a `reason`
  (`not-nft`, `not-owned`, `insufficient-token-balance`, `programmable`, `frozen`, `not-found`).
- `engine.addressBook` — contacts, synced through `metaSync`.
- `engine.connections` — dApp sessions and trusted origins; pass it to `createBrowserBridge` and
  `createMiniAppBridge` (`checkOrigin`, `invalidateOrigin`).
- `engine.eip1193`, `engine.nip07`, `engine.webln`, `engine.solanaWallet`,
  `engine.bitcoinWallet`, `engine.tronWallet` — the injected provider handlers for each wallet
  standard (`handle`, and `subscribe` where the standard has events).
- `engine.phishing` — the phishing list (`check`, `sync`, `trust`, `untrust`); its lifecycle is
  independent of the lock state.
- `engine.spark` — Spark reads and receives, with token balances (`SparkAccountState.tokens`); it
  has no send method — every payment, token sends included, goes through `requests`. Token sends
  are `pay` with `token` and resolve `"token"`. Every payment is recorded before it is sent; a
  `pending` result carries that record (`SparkPaymentRecord`) when the commit response was lost —
  show it in flight, never failed, and never pay again. The engine reconciles open records against
  the Spark operator (after unlock, then on a backed-off poll) and lists them in
  `SparkAccountState.payments` and in `engine.history` until they settle or fail. Cooperative
  exits take `amountSats` (what arrives at the Bitcoin address, the debit adds the quoted fee)
  and require `maxFeeSats`. L1 receives use the account's reusable static deposit address
  (`engine.spark.depositAddress`); the engine scans the operator's unclaimed-UTXO listing,
  reports it in `SparkAccountState.deposits` and claims each UTXO automatically when the SSP fee
  is within `depositMaxFee`. A UTXO whose quote exceeds that cap stays listed with
  `errorCategory`; after the user consents to the fee, `engine.spark.claimDeposit(ref, { txid,
  vout, maxFeeSats })` claims it. A UTXO the SSP will not claim is refunded to any L1 address with a
  `spark-deposit-refund` request (`quoteDepositRefund` quotes it). Unilateral exit needs no
  operator: `engine.spark.planUnilateralExit` shows each leaf's transactions, effective timelocks,
  remaining blocks and fees from the persisted exit chains; each signable step is a
  `spark-unilateral-exit` request (CPFP package broadcast or bump funded by the group's confirmed
  `btc.bip84` coins, then the refund sweep to its own receive address), and
  `SparkAccountState.exits` tracks confirmations and timelocks across restarts.
- `engine.accounts` — wallets and account groups, selection, names,
  hidden groups, Spark group discovery and social identity bindings.
- `engine.watch` — watch-only accounts: `add`, `rename`, `remove`, `list` and per-network
  `assets`.
- `engine.metaSync` — NIP-78 (kind 30078) metadata documents, NIP-44 encrypted to the wallet's
  group-0 Nostr identity; pull before publish. Merge is not plain per-entry LWW: a record's
  identity is immutable, deletes are terminal, and remote stamps too far in the future are
  refused.
- `engine.backup` — cloud backup over an injected `CloudStore`. The backup password is
  Argon2id-stretched, needs at least 12 characters and must reach zxcvbn's top score — rate a
  draft with `backupPasswordStrength(password)`, a refused one throws `weak-password`. A
  restore adopts the file's backup key only on a React Native kernel passkey restore; every
  other restore leaves backup off until it is enabled again.
- `engine.zaps` — `prepare` only: signs the NIP-57 request with any `NostrSigner` and fetches the
  invoice; the invoice itself is paid through `requests` like any other outflow.
- `engine.names` — `resolve` forward-resolves a recipient name for a send network and `lookup`
  returns a verified primary name for display. EVM uses ENS (mainnet or Sepolia resolution, ENSIP-19
  coin types); Solana mainnet uses SNS `.sns`. Decisive reads are cross-checked against the
  independent endpoint, disagreements are refused and unavailable corroboration is flagged.
  ENS CCIP-Read is bounded to HTTPS gateways, eight fetches, ten seconds and 256 KiB. Unicode and
  mixed-script names add `name-unicode`/`name-mixed-script` findings; named send and NFT recipients
  are resolved again at approval and a changed answer fails before signing.
- `engine.delegation` — an account's EIP-7702 delegation state on a network.
- `engine.bridges` — gateway Across bridge `quote`/`status`, display-only; `quote` requires
  `maxFeeBps` (relay-fee ceiling in bps of input) and exposes `expectedFillTimeSec`, persisted on
  submitted transactions (`TrackedTransaction.bridge`) so `status` reports `delayed` on pending
  deposits even after a restart. Testnet origins query `testnet.across.to` and mixed
  test/production pairs are refused.
- `engine.keys` — imported single private keys held in the vault; passthrough to `wallet.keys`.
- `engine.swaps` — gateway swap quotes (0x on EVM, Jupiter on Solana), display-only.
  Jupiter quotes include exact lamport `networkFees` before review and without signing; Solana
  Devnet requires `EngineOptions.allowNonProdJupiter: true` (default `false`).
  For 0x and Across, check `quote.approval` and `quote.networkFees` before opening a review.
  `networkFees` holds one normal-tier source-network fee entry per leg (including L1 rollup fees
  when applicable); Across quotes also carry `fees.relay`. `Native` and `Sufficient`
  need no approval. With `ApprovalExecution.Separate`, prepare just one `evm-approve` for the
  quoted network, token and spender: `0n` for `ResetThenExact`, otherwise `required`. Wait for
  confirmation and re-quote after each step. With `Combined`, prepare `evm-swap` or `evm-bridge`
  directly: the already delegated account runs the approvals and final call together. If the steps
  change, get a fresh quote and review it. Configure a host RPC to corroborate gateway reads.
- `engine.lido` — Lido liquid staking on Ethereum mainnet: stETH position and withdrawal
  requests. `position` carries `apr` when Lido's seven-day SMA is available through the gateway
  and fresh (never older than 72 h); unavailable or stale input leaves it absent, never zero.
- `engine.staking` — Solana stake positions and the current validator set. `positions` scans all
  100 creatable `stake:0..99` seeds in at most 10 batched `getMultipleAccounts` calls; `validators`
  decodes `bigint` activated stakes and integer `0..100` commissions, rejecting malformed vote
  accounts or truncated batches with `ChainError("invalid-request")`. Validators carry
  `commissionBps` and optional `apy`: the chain-derived inflation yield net of commission,
  excluding validator performance, MEV/Jito tips and block fees. Vote credits are not used
  because post-Alpenglow `epochCredits` records reward lamports with changed/split semantics and
  SIMD-0701 renames it. A real 100% commission yields `apy.percent` `"0.00"`; missing or guarded
  inputs leave `apy` absent.
- `engine.payments` — `parse` (pure, never throws), `resolve` (LNURL lookups), `transfer` (a
  parsed URI → a validated `send` pre-fill), `withdrawLnurl`; `buildPaymentUri` builds the
  inverse of `parse`. See [Payment-request URIs](#payment-request-uris).
- `engine.destroy` — finally stops listening to the wallet and the phishing-list refresh;
  idempotent, while the wallet itself may stay unlocked.

Transaction tracking: a send whose outcome is unknown is never declared `dropped` by a timer.
On EVM a transaction ends on its own receipt, on its nonce being consumed without its receipt
(cross-checked against the host endpoint), or on a replacement; on Bitcoin only on inclusion or
on one of its inputs being spent by another confirmed transaction. When no endpoint has known a
transaction for thirty minutes the row turns `stuck: true` — still `submitted`, still holding its
nonce or inputs, polled at the finality interval — and the host should offer `speed-up` /
`cancel`. A row recovered from a broadcast whose outcome never settled carries
`rebroadcast: false`: watched, never resent. TRON and Solana keep proof-based expiry (chain
expiration, blockhash / durable-nonce validity), and neither trusts one upstream's word for an
absence: every read of a poll is pinned to a single upstream (the gateway is pinned to one
provider once it answers), and `dropped` is reached only when a configured host endpoint's own
pinned client proves the same drop, or — without one — after three consecutive matching polls.
On Solana the streak must span more than one blockhash processing age (~60 seconds): a
blockhash transaction is `dropped` only when its blockhash is past its last valid height, the
status ledger holds no entry, and the status bank is no older than the reads that expired it;
a durable-nonce transaction only when the nonce account has provably moved past the submitted
nonce (a status bank behind the nonce read proves nothing) and the account's signature
history covers the window since submission without listing the transaction — a trimmed
ledger can make a landed send read absent.

A `cpfp` request bumps any unconfirmed Bitcoin transaction whose outputs the account owns —
the wallet's own send, named by its hash exactly like an incoming payment somebody else sent —
with a child spending owned outputs of the parent back to the account's change. For a parent
that is not a tracked own send, automatic selection skips inscription-protected outputs (the
same rule as a send: taproot, or at most 20_000 sats) and the build refuses `input-frozen` when
all owned outputs are protected; the optional `inputs` names the exact parent outpoints to spend
and is the explicit opt-in for protected outputs, like a send's `inputs`. Named outputs must be
outputs of `txid` the account owns, unfrozen and unheld, and an empty or duplicated list is
`invalid-request`; a tracked own send still spends all its own outputs. `txid` is the parent's
on-chain id; `fee` is the target _package_ rate (parent + child) as a tier or a custom
`{ satPerVbyte }`, and the child's own fee is what the package rate minus the parent's fee
leaves. A tracked parent's fee and vsize come from its build record; an untracked one is read
off both endpoints, which must agree exactly or the build is refused — a child of an incoming
payment therefore carries no `parentId` and its request no `target`. A confirmed parent, an
output the scan never saw (`input-unknown`), an all-frozen (`input-frozen`) or an
already-reserved parent output (`input-held`, as a second concurrent child of the same parent)
refuse before any build, and a child fee that would leave the change output below the dust
limit is `insufficient-funds`.

Private broadcast (Ethereum mainnet): a mainnet EVM request can use `broadcast: "private"` to send
through the gateway's MEV-protected relays instead of a public node. The signed transaction does
not enter the public mempool before inclusion. It is not hidden from the parties carrying it: the
gateway, the answering relay — Flashbots Protect first, MEV Blocker as backup — and the builders
the relay shares it with can see it, and Flashbots' fast mode shares the full transaction without
its signature with TEE searchers. Both relay endpoints are never-revert endpoints: a transaction
that would revert is not included and costs nothing.

The host chooses the channel per request with `broadcast`; `EngineOptions.defaultBroadcast` can
make mainnet requests that name no channel private by default, and `PendingRequest.broadcast`
shows what was resolved. Speed-ups and cancels inherit the original's channel unless the host
overrides them. Private broadcast is Ethereum mainnet only, needs a gateway that advertised the
network in `/v1/networks`, and never degrades to a public broadcast by itself: without that
channel preparation throws `PrivateBroadcastUnavailableError` before any chain read.

A private row's `private.status` is the relay lifecycle, not the chain outcome. `offered` means a
relay accepted the bytes or the gateway could not prove they were not accepted. `undelivered`
means every relay provably refused them: approval throws `PrivateBroadcastUndeliveredError`, the
nonce is free immediately, and the submitted row stays watched because only the chain can settle
those exact bytes. `expired` means the relay no longer offers the transaction and it was not
included — the nonce is free and the next send reuses it — while the row stays watched for a late
receipt or a consumed nonce. Neither status is a public-mempool verdict, and a private row is
never rebroadcast to a public node.

A public speed-up of a private transaction publishes the replacement transaction — including the
trade or interaction it carries — to the public mempool. A public cancel is the usual zero-value
self-transfer at the same nonce: it publishes no original calldata, but once included it consumes
the nonce and the original can never land.

Chain binding on the gateway path: when the gateway serves a TRON or Solana network, the value
that binds the signed bytes to the chain — TRON's reference block, Solana's recent blockhash —
must be confirmed by a host endpoint, and the answering node must report the configured
network's genesis. A gateway-only testnet send is refused rather than signed on one
party's word — a binding taken from the mainnet would produce a signature valid on the
mainnet — while a gateway-only mainnet send builds flagged `reads-unverified`: a wrong-chain
binding makes the signature invalid on the mainnet and nothing of more value can move.

L1 data fees on OP Stack and Scroll move with the L1's own fee market, so the `l1Data` amount an
intent displays is a bound, not the raw oracle read: the read plus three L1 price updates of at
most ×9/8 (two for the inclusion window, one of review headroom). Approval re-reads the oracle
before signing, and broadcast re-reads it again whenever the signature took longer than one
12 s L1 slot; when the current price outgrows what the shown maximum covers the request ends
(`the L1 data fee rose — start over`) — the host re-prepares and the user approves the new bound.

The engine store from `@qntx/wallet-engine/idb` names rows by a keyed hash of the collection and
key, authenticates every value it reads back (a row that fails authentication reads as absent),
and rebuilds a database keyed by another data key empty.

## Payment-request URIs

A scanned or pasted payment URI is **untrusted input**: always go through
`engine.payments.parse` (pure — it never throws and never touches the network; anything over
2048 characters is malformed) and never build a send from the string yourself. What the parser
returns:

| Input                                                  | Result                                                                                                                                                                                                    |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bitcoin:` BIP-21, bare bitcoin address                | with Spark a `request` (its on-chain leg on `PaymentRequest.onchain`); without Spark a `transfer`                                                                                                         |
| `ethereum:` EIP-681                                    | `transfer` (native or token `/transfer`); a function call — anything but `pay-`/`transfer` — is `unsupported`/`ethereum-call`                                                                             |
| `solana:` Solana Pay transfer                          | `transfer` — amount, spl-token, references, label/message/memo; a transaction request is `unsupported`/`solana-transaction-request`                                                                       |
| `tron:`                                                | `transfer` — the de-facto form Edge popularised (`tron:<address>?amount&label&message`); **there is no TRON URI standard** — this follows `edge-currency-accountbased/src/tron/TronTools.ts` (`310a7626`) |
| bolt11 / `lightning:`, LNURL, lightning address, Spark | `request`/lightning kinds with Spark, `unsupported` without                                                                                                                                               |

EIP-681 strictness, by design: a hex target must be exactly 40 hex digits and mixed-case hex must
match EIP-55 (uniform-case is accepted and output checksummed — note both spec examples fail this
as written); values are exact integers even in scientific notation (`2.014e18`); gas parameters
are validated and dropped; ENS names parse but resolve in the send pipeline, never in the parser.
Solana Pay strictness: recipients/references/mints must be base58 addresses, native amounts carry
at most 9 fraction digits, duplicates and decode errors are malformed, unknown keys are ignored —
the reference implementation's own rules.

`engine.payments.transfer(request, { account, network, token? })` validates a parsed transfer
against the family/network rails (a chainless request accepts any enabled network of its family),
reads token metadata on-chain — ERC-20/TRC-20 contracts, SPL mints owned by the Token or
Token-2022 program — scales exact-decimal amounts and returns the `send` pre-fill plus
`{ symbol, decimals, listed }` and findings (`token-unlisted` warns). It fails with a
`PaymentTransferError` reason: `family-mismatch`, `network-mismatch`, `network-disabled`,
`token-not-allowed` (a token override only applies to a `tron:` URI's unspecified asset),
`token-unreadable`, `amount-precision`. Nothing prepares or signs — the host adds the fee (and
the amount when the URI declared none) and calls `requests.prepare`. Solana sends carry the
URI's memo (SPL Memo v2 immediately before the transfer, shown verbatim in the approval prompt)
and up to eight references. `buildPaymentUri(spec)` builds each format so its output round-trips
through the parser, throwing `PaymentError`/`invalid-input` on bad input.

## Running without Spark

`createWalletEngine` takes no Spark wiring of its own: the lane is one
`spark?: SparkModule` built by `createSparkModule({ network, depositMaxFee, lightningMaxFee,
weblnAlias, apis? })` from `@qntx/wallet-engine/spark` — the only entry that bundles the Spark
client. An engine constructed without it simply has no lightning: bolt11/LNURL/Spark inputs parse
as `unsupported`, every Spark request method refuses with `SparkControllerError`/`unsupported`
before any I/O, `engine.spark`'s members throw the same, WebLN answers `ProviderError` 4200, and
no operator or SSP host is ever contacted — while any persisted Spark records and account-tree
totals are preserved byte-for-byte for a later engine that has the module. The bundle difference
is measurable: size-check (dependencies external) measures the root entry at 185 966 B gzip and
the `/spark` entry at 15 424 B; a host bundle of `createWalletEngine` with every dependency
bundled (Bun minify, measured on this branch) drops from 2 574 623 B / 882 991 B gzip with
`createSparkModule` to 2 255 379 B / 798 818 B gzip without it. See MIGRATION §44.

## Driving `@qntx/spark` directly

`engine.requests` owns payment idempotency: it derives one transfer id per request, writes the
payment record before the commit call, resumes a retry under the same id, refuses a second payment
to the same receiver and amount while an earlier one is unresolved, and settles open records only
from the Spark operator's own answer (after unlock, then on a backed-off poll). A host that drives
a `SparkClient` from `@qntx/spark` itself (for example over the `@qntx/wallet/spark` proxy signer)
gets none of this; idempotency is then the host's job:

- Generate the `transferId` (a UUIDv7) before `transfers.send`, `lightning.pay`,
  `invoices.pay` or `withdrawals.cooperativeExit`, and persist it together with the receiver and
  amount before the call.
- When the call throws or the app dies before the answer, the payment may have committed. Retry
  only with the same `transferId`; never send again under a new id while the outcome is unknown.
- Settle the record from the operator: `transfers.history` (sats transfers, exits) or
  `lightning.sendStatus` (Lightning). Show it in flight until then, never failed.
- One `spark.approve` covers one outflow; a double tap must not call `approve` and the send twice.

## TRON

The engine serves TRON mainnet (`tron:728126428`) and the Shasta (`tron:2494104990`) and Nile
(`tron:3448148188`) testnets: TRX, TRC-10 and TRC-20 sends, staking operations, TRC-20
approvals, balances and resources, fiat prices, and history.

Host `rpc` entries are full-node HTTP base URLs — the engine appends the `/wallet/*` and
`/walletsolidity/*` paths itself and reads both heads on the same base:

```text
createWalletEngine({
  // …
  rpc: {
    "tron:728126428": ["https://api.trongrid.io"],
    "tron:3448148188": ["https://nile.trongrid.io"],
  },
});
```

When the gateway serves the network it is tried first (route `POST /v1/tron/:caip2/*`, an
allow-list of node-API paths plus the TronGrid indexer feeds); every decisive read is still
cross-checked against a second provider before anything is built or signed, and a
`reads-unverified` flag marks a prepare whose cross-check could not run. Two reads are binding
rather than flaggable: the reference block — what binds the signed bytes to the chain — must be
confirmed by a host endpoint when the gateway serves the network — on a testnet a gateway-only
TRON send is refused, on a mainnet it proceeds flagged `reads-unverified`; and the answering
node itself must report the network's genesis block, so a gateway provider on another chain is
refused before anything is signed.

Request methods are `send`, `tron-stake` and `tron-approve`. A TRON `send` takes the token as a
TRC-10 decimal id or a TRC-20 `T…` address and an optional `memo` (1–256 UTF-8 bytes, no line
breaks or hidden characters — it becomes `raw_data.data` and costs the chain's flat memo fee,
quoted as `tronFee.memo`); `tron-stake` carries one action — `freeze`,
`unfreeze`, `withdraw-expired`, `cancel-unfreeze`, `delegate` (with an optional `lockBlocks`),
`undelegate`, `vote` or `claim-rewards` — checked against the java-tron actuator rules before
signing; `tron-approve` builds the TRC-20 `approve` call (amount `0n` revokes). A pending request
carries `tronFee`, a `TronFeeQuote` with the expected and maximum burn, the bandwidth source
(`staked`/`free`/`burn`/`activation-staked`/`activation-fee`), energy details for contract
calls, the activation charge for a first send to an absent account, and warnings
(`recipient-not-activated`, `token-recipient-empty`).

A Solana request whose message creates accounts the signer funds — an associated token account
creation or a System CreateAccount it pays for — carries `solana.accountCreations`: each created
account, its owner (the ATA's wallet, or the program a CreateAccount assigns), the mint for token
accounts, the owning program and the rent-exempt minimum the creation costs, read at prepare;
creations of accounts that already exist on chain are not listed.

A built TRON request is fresh for 20 seconds before its `expiration`: approve with less left — or
after the reference block left the solidified chain — and the route rebuilds the same contract on
a fresh head before signing, never signing stale bytes; a rebuild whose fee bound grows is refused
instead. DApp-built transactions get no rebuild: under 20 seconds they are refused and the dApp
must build again.

Select `tron` in the [in-app browser](#in-app-browser) and pass `tron: engine.tronWallet` to
expose `window.tron`, `window.tronLink` and `window.tronWeb`, installed immutable in the top
frame only and announced over TIP-6963.
`tronWeb` covers what real dApps call: `defaultAddress`, `ready`, `trx.sign`,
`trx.signMessageV2`, `_signTypedData`/`signTypedData`, `trx.sendRawTransaction`,
`getBlockByNumber(0)` (the network genesis), `addressChanged` and the node setters as no-ops;
every other member — `transactionBuilder`, `utils`, `event`, `plugin`, the rest of `trx` — is a
refusal that rejects with code `4200` rather than a wrong answer, and there are no `isTronLink`
flags. `trx.sign` on a hex string is refused: a digest is signed with `signMessageV2`, and
multi-signature is not offered.

A dApp transaction is signed only when it can be shown exactly: `raw_data` must bind the session's
own account as owner, a single modeled contract, `Permission_id` 0, an `expiration` between 20
seconds and 24 hours out, and a reference block proven on the chain (full node or, within its
head, the solidity node, cross-checked against the independent endpoint when one is configured);
the page's `txID` must be sha256 of `raw_data` and a supplied `raw_data` JSON must re-encode to the
same bytes. The wallet never broadcasts a dApp transaction itself — approve creates a `submitted`
entry carrying `tron.dappSignature` and no `raw`, so the poll can only observe: when the dApp's
broadcast lands the entry goes `confirmed`/`final`, and if the head passes `expiration` with no
inclusion it is `dropped`. `trx.sendRawTransaction` hands the wallet-signed bytes back through
`submitDappTron` — the signature must match the observed entry's — for the one wallet broadcast.
`tron_signMessageV2` signs TIP-191 bytes, `tron_signTypedData` a TIP-712 document the page
supplies as `domain`/`types`/`message`, and `wallet_watchAsset` accepts TRC-20 only.

Tracking follows the chain's own rule: the signed bytes bind to the solidified head and stay
`submitted` — rebroadcast as needed — until the solidified node reports them (solidified
inclusion is `final`, a failed receipt is `failed`) or its timestamp passes the transaction's
`expiration`, which is `dropped`. A poll never trusts one upstream's word for an absence: every
read of a poll is pinned to a single upstream (the gateway is pinned to one provider once it
answers), and `dropped` or `reorged` is reached only when a configured host endpoint agrees, or
— without one — after three consecutive matching polls spanning more than one solidification
period (~57 seconds). Broadcast answers the node does not classify are never guessed: only a
definite refusal fails a request.

History is display-only indexer data: the gateway's TronGrid feeds, verified entry by entry on
the node (the raw data hash must equal the txid and every claimed leg must decode to the claim)
— an entry the node contradicts is flagged `chain-mismatch`, one it cannot prove stays
unverified.

Not offered: `AccountPermissionUpdate` (multi-sig/permission changes).

## Approvals

`engine.approvals.load(account, network)` returns a view key; `ApprovalsState.views[key]` is one
`ApprovalsView` — every standing authority the account holds over that network, as rows:

- EVM: ERC-20 allowances, Permit2 allowances (amount and expiration), ERC-721 and ERC-1155
  operators, ERC-721 single-token approvals, and the account's own EIP-7702 delegation.
- Solana: SPL delegates, foreign close authorities, mint freeze authorities and Token-2022
  permanent delegates, and stake account authorities.
- TRON: TRC-20 allowances and the account's permission keys.

Kernel session keys that may sign for the owner are linked in `view.sessions`, not listed as
rows — a session key is revoked through the app that owns it, not through `revoke`.

**Trust.** A row is never shown on a discovery source's word. Sources — the gateway's
`POST /v1/approvals/:caip2` (an EVM `eth_getLogs` scan; a TRON indexer where one exists) and the
engine's own recorded transactions — yield candidate keys only. Every candidate is then read on
chain at `view.at.height` on the primary endpoint and cross-checked on the independent one: a
candidate the chain does not confirm is `dropped`, a disagreement between the endpoints hides the
row and counts it in `disputed`, a candidate that could not be read is `unread`, and a row
confirmed on only one upstream carries `verified: false`. `view.sources` lists each source's
status and the height it answered at. `view.exhaustive` names the kinds the chain itself
enumerates (the EVM delegation, Solana token-account delegates, close and mint authorities, TRON
permissions); every other kind is a _known_ approval — indexers can miss a spender, so label those
lists accordingly. Discovered candidate keys persist in the session store (collection
`approvals`), so an approval outlives the source that found it; keys no longer confirmed on chain
are pruned.

**Risk and exposure.** Rows carry `risk` flags — `unlimited`, `eoa-spender`, `spender-no-code`,
`address-poisoning`, `foreign-delegation` — and an `exposure` naming what the spender can take
right now. `engine.approvals.exposure(key)` values the view's exposures at current quotes. Both
are display-only; nothing about them changes what a request may do.

**Freshness.** A loaded view re-reads every `APPROVALS_POLL_MS` while `setVisible(true)` — gate it
on the approvals screen being shown — on `refresh(key)`, and after a transaction carrying an
approval intent confirms on the network; that re-read answers at the confirming block or later,
never from before it.

**Revoking.** `engine.approvals.revoke(key, rowId, fee?)` prepares an ordinary request through the
request pipeline — approve it like any other. The request's display intent describes a revocation
(an allowance set to 0, a Permit2 lockdown, an operator cleared, a delegation removed), never a
grant, and the builder re-reads the chain before building: when nothing is left to revoke the
prepare is refused. `revokeBatch(key, rowIds, fee?)` puts several rows in one transaction — EVM
rows (`erc20`, `permit2`, `operator`, `nft`; up to `EVM_BATCH_LIMIT`) only on an account already
delegated to the wallet's delegator, the batch a single self-call with no authorization, or
several `spl-delegate` rows (up to 10). Rows with `revoke: "none"` — a foreign close authority, a
mint authority, a stake authority, a TRON permission key — cannot be removed from this wallet.
Prepare one revocation request at a time: nonces are reserved at commit, so a second prepared
request would go stale. A row is never removed optimistically; it disappears when the chain read
after inclusion no longer shows it. Authorities an app's venue holds outside the approvals
inventory — the Hyperliquid builder-fee approval on HyperCore — are listed by
`AppsController.authorities` (see [Writing an app provider](#writing-an-app-provider)).

## Writing an app provider

An app provider is an `AppDefinition<Id, Api, D>`: a small factory the host lists in
`createApps({ apps: […] })`. `tests/migration/app-provider.ts` is a complete example — a
`"example-notes"` provider that registers a per-group handle — importing only the public
package entries.

```text
export const exampleNotes = (
  config,
): AppDefinition<"example-notes", ExampleNotesApi, ExampleNotesDetail> => ({
  id: "example-notes", // ^[a-z][a-z0-9-]{1,31}$
  enableWhen: ["available"],
  create: (context) => ({ api, provider }),
});
```

- `id` is validated at `createApps` — it must match `^[a-z][a-z0-9-]{1,31}$` — and so is
  `enableWhen`: the eligibility answers under which `enable`/`renew` may start. `"blocked"` is
  never allowed, and an unknown, error or absent answer refuses too (eligibility fails closed).
- `create(context)` runs once per `createApps` and returns `{ api, provider, unlock?, lock?,
  close? }`. `api` is whatever the host calls (`apps["example-notes"]`); `provider` is the
  lifecycle contract below; the hooks fire on vault unlock, lock and teardown.

**Group state.** The controller owns `AppGroupBase` — `status`, `termsAcknowledged`,
`requestId`, `error` — and merges the app's detail `D` flat on top:
`AppGroupState<D> = AppGroupBase & Partial<D>`. `D` must satisfy `AppDetail`: a detail key may
not redefine a controller field. A `flow.write({ … })` patch may carry `undefined` to clear a
field; `termsAcknowledged` is the host's alone — providers cannot write it. The controller
persists only that flag per group and never reads detail; the eligibility overlay rewrites
`disabled` ↔ `unavailable` only, so an enabled group stays enabled when a region blocks.

**Provider.** `{ error, groups, reconcile, enable, renew, disable, cancel }`:

- `error(category, message)` maps the controller's categories (`"unavailable"`,
  `"unlock-required"`, `"busy"`, `"invalid-input"`) to the app's own error class.
- `groups` lists the groups that may hold state (usually `context.storage.groups`).
- `reconcile(group, flow)` derives status from app storage after unlock — it owns what a reload
  cannot prove.
- `enable(group, flow)`/`renew` run the enabling flow under `enableWhen`;
  `disable(group, options, flow)` (`options.revoke` for server-side revocation) and
  `cancel(group, flow)` (reject a pending `requestId`, then reconcile) are never gated.
- Every provider method receives an `AppFlow<D>`: `flow.current()` is the live group state,
  `flow.write(patch)` merges it, `flow.stale()` reports the flow lost the group. Only one flow
  per group + app runs at a time — a second call throws `busy` — and a lock or a newer flow
  silently drops a stale write.

**Context.** `create` receives an `AppContext<D>` with injected I/O — `requests`, `networks`,
`fetch`, `now`, `setTimer`, `random`, `logger`, `socket`, `storage` — so a provider touches no
globals. Requests it opens are stamped `{ kind: "app", id }`; an app cannot choose its origin.
`storage` is the `apps.<id>` collection of the store the host supplies: group-scoped keys
(`get`/`put`/`delete(group, name)`), closed while the vault is locked, pruned with deleted
wallets. `context.availability()` is the app's value under the last ready eligibility answer —
it outlives a lock, so market views keep working — `context.groupState(group)` is the live
`AppGroupState<D>` (`undefined` while locked or absent), and `context.flow(group, run)` runs an
api action under the same unlock and busy guards the provider methods get.

**Signing.** An app signs only through the request pipeline — requests attributed to it with
origin `{ kind: "app", id }`, approved by the user and decoded by the kernel — or through a
kernel session scheme; it never holds a private key. Credentials that cannot authorize moving
value (API keys, HMAC secrets, bearer tokens) may live in `storage`.

**Inside this repo** providers live under `src/apps/<app>/` and may import only
`src/apps/spi.ts` — enforced by the check-boundaries `app-provider-spi` rule, type-only edges
included. Every runtime value the SPI re-exports is also a public export of
`@qntx/wallet-engine` or `@qntx/wallet-engine/apps`, so an external provider loses nothing;
`createAppSocketCore` is the one exception and stays in-tree until the providers leave the
package.

A provider may also expose `authorities(group)`: the standing authorities its venue holds over
the group's funds outside the kernel's session keys — the Hyperliquid builder-fee approval on
HyperCore, Polymarket's trading approvals on the deposit wallet, Fiat24's owner-EOA allowances.
`AppsController.authorities(group)` collects every app's rows — display-only, one
`{ app, error }` row per failed read.

## Hyperliquid

`@qntx/wallet-engine/apps` is a separate entry point: the `AppsController` and the composition
host apps build on. Each provider ships in its own sub-entry —
`@qntx/wallet-engine/apps/hyperliquid`, `@qntx/wallet-engine/apps/polymarket` — so a host bundles
only the apps it lists.

```ts
import type { Wallet } from "@qntx/wallet";
import type { WalletEngine } from "@qntx/wallet-engine";
import { createApps } from "@qntx/wallet-engine/apps";
import type { AppSocket } from "@qntx/wallet-engine/apps";
import { hyperliquid } from "@qntx/wallet-engine/apps/hyperliquid";
import { polymarket } from "@qntx/wallet-engine/apps/polymarket";
import type { PolymarketBuilder } from "@qntx/wallet-engine/apps/polymarket";
import { openIndexedDbEngineStore } from "@qntx/wallet-engine/idb";

// The engine and wallet from the examples above; the sign oracle is your server endpoint.
declare const engine: WalletEngine;
declare const wallet: Wallet;
declare const random: (length: number) => Uint8Array;
declare const myBuilderEndpoint: PolymarketBuilder["submit"];

const dataKey = await wallet.dataKeys.get("app-apps");
const apps = await createApps({
  wallet, // the same Wallet the engine was built on
  account: engine.signers.apis.account, // the one signing seam — every custody answers it
  requests: engine.requests, // user-signed actions open approval requests here
  networks: engine.networks, // chain reads (the Hyperliquid CCTP deposit's allowance/burn limit)
  fetch: globalThis.fetch.bind(globalThis),
  now: () => Date.now(),
  setTimer: (ms, fn) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
  random,
  logger: { warn: (m, e) => console.warn(m, e) },
  openStore: async () => openIndexedDbEngineStore({ name: "app-apps", dataKey, random }),
  // a separate EngineStore from the engine's own
  socket: (url) => new WebSocket(url) as AppSocket, // browser, RN or Node ≥ 22 — one socket for all views
  gateway: { url: "https://api.example.com" },
  // the wallet gateway — /v1/eligibility is fetched here
  apps: [
    hyperliquid({
      network: "Mainnet", // or "Testnet"
      agentName: "my-app", // ^[A-Za-z0-9._-]{1,16}$ — part of the kernel's agent binding
      builder: { address: "0x…", feeRateTenthsBps: 10 }, // optional builder fee — see below
    }),
    polymarket({
      builder: { code: "0x…", submit: myBuilderEndpoint }, // Host-authenticated relayer callback — see below
    }),
  ],
});
await apps.destroy();
```

`apps.controller` is a `HostController<AppsState>` (the usual `store` facade) with
`acknowledgeTerms`, `enable`, `renew`, `disable`, `cancel` and
`refreshEligibility`; the providers are `apps.hyperliquid` and `apps.polymarket`. A group's
entry in the controller's `groups` map is typed by the listed app —
`HyperliquidGroupState` for Hyperliquid, `PolymarketGroupState` for Polymarket. The full
composition — engine, apps, approvals, orders, live views — is in `tests/migration/hyperliquid.ts`
and `tests/migration/polymarket.ts`.

### Enabling

Each account group enables the app once: `acknowledgeTerms(group, "hyperliquid")` records the
terms acknowledgement, then `enable(group, "hyperliquid")` creates a kernel-held agent key and
opens an `ApproveAgent` approval request on `engine.requests`. The group's
`HyperliquidGroupState` tells the host what to show:

- `status: "enabling"` — a flow is running; `step` narrows it
  (`"approve-agent"`, `"verify"`, `"approve-builder"`) and `requestId` names the request to render.
  A flow interrupted by a lock or a reload resumes where it stopped on the next unlock.
- `status: "enabled"` — trades sign with `agent` (address, `validUntil`); `renewalDue`, written
  once the group is enabled, is true when the 180-day validity window is close enough that a
  host should offer `renew`.
- `status: "needs-reauthorization"` — the agent is gone, expired or rejected by Hyperliquid;
  `renew` re-authorizes.
- `status: "unavailable"` — eligibility says the app is blocked in this jurisdiction. The
  overlay only ever covers `disabled`; an enabled group stays enabled so the user can still
  disable it.
- `status: "disabled"` — nothing enabled.

`enable` and `renew` throw `HyperliquidError("unavailable")` unless the gateway's eligibility
answer is `ready` and reports the app `available` — an unanswered or malformed check refuses too.
`disable` (delete the agent, `revoke: true` to also unapprove it on Hyperliquid) and `cancel`
(abort a running flow) are never gated. Call `apps.controller.refreshEligibility()` on foreground;
unlock already refreshes.

On iOS the agent's limits are approved on the kernel's secure-input view — Face ID shows no text —
so the host must mount `SecureInput` (`@qntx/wallet-native/secure-input`) wherever `enable`,
`renew`, a `sessions.open` reopen or `disable({ revoke: true })` can run; without one the calls
answer `unsupported`.

**Eligibility is display-only — it is not a security boundary.** The platforms enforce their own
restrictions; the gateway answer only decides what the UI offers.

### Trading

`apps.hyperliquid` is platform-neutral: `markets` (meta, mids, perp/spot asset lookup),
`account` (clearinghouse, spot, orders, fills), `quote` (price/size rounding and previews),
`clock` (the skew/nonce clock), `trade` (signed L1 actions), `fund` and `transfer` (user-signed),
`live` (WebSocket views).

- `quote.limit`/`quote.market` build a preview — wire price, size, notional, minimum-check. For a
  market order the preview's price is the slippage cap the exchange will fill against;
  `trade.place` requires `slippageBps` (there is no default — the host must show the computed
  cap it is about to sign).
- `trade.place`/`close` answer `{ outcomes, price }`; each outcome is `resting`, `filled`,
  `rejected` or `unknown` per provider-generated cloid. **Never re-place an unknown order.**
  An `unknownOid` read cannot rule out a committed order.
- After unlocking, call `await trade.recover(group)` on the original network. With persistent
  storage the engine retains up to 64 legs across locks and restarts. Recovery checks once,
  without signing or re-sending, and returns pending legs plus newly proven outcomes. Update
  the same operation by `id` and `leg`; resolved legs leave the next read. A numeric `cancel`
  needs a canceled status for that oid, not just a missing order or a partial fill.
- `trade.corrections.subscribe` reports `{ group, cloid, outcome }` for late order results.
  The engine checks every 10 s for ten minutes; live `openOrders` and `fills` frames trigger
  reads, not verdicts. Lock stops these observers, not recovery. A correction and a recovery
  row describe the same order, not two fills.
- `trade.modify`/`batchModify` resolve either input to an open numeric oid and valid cloid or
  refuse with `invalid-input` before signing. The replacement keeps the cloid, so a cloid
  lookup can still show the canceled original (`originalOid`). Look for the new oid in the
  recovered outcome or `openOrders`; recovery verifies the replacement's terms. `cancel`/
  `cancelByCloid`/`cancelAll`/`twapCancel`/`setLeverage`/`adjustMargin`/`close` round out the
  action set.

### Live views

`live.book`, `live.trades`, `live.candles` for markets and `live.account`, `live.spotState`,
`live.openOrders`, `live.fills` for a group (resolved to its owner, closed on lock). A view's
`LiveState` is `{ status: "connecting" | "live" | "stale", data, updatedAt }`: data only renders
as `live` after a post-confirmation snapshot; any disconnect flips to `stale` — keep the data
visible but marked, never as live.

### Funding

`fund.quoteDeposit(group, { amount, dex? })` quotes the CCTP minimum, Circle forward fee, net
minimum, burn limit, expected arrival time, and allowance before any approval opens.
`fund.deposit(group, { amount, fee, dex? })` prepares the CCTP deposit — a USDC
`depositForBurnWithHook` on Arbitrum's TokenMessengerV2 that Circle's CctpForwarder mints on
HyperEVM into the Hyperliquid account (destination domain 19, confirmed finality;
`HYPERLIQUID_DEPOSIT` has the contracts per network and `dex` defaults to `"perps"`). It refuses
deposits below the CCTP minimum or above the on-chain per-message burn limit before opening an
approval. It is a two-call flow: when the messenger's USDC allowance is short the result is
`approval-required` carrying only an exact-amount approve request (the burn call cannot be
prepared while the approval is unmined — its `eth_estimateGas` reverts); the host approves it and
calls `deposit` again, and the re-read allowance then yields the `deposit` variant carrying the
burn request. `fund.depositStatus(group, { burnTxHash, minAmount, since })` distinguishes an
unconfirmed or confirmed Arbitrum burn (`pending`) from a confirmed Hyperliquid ledger credit
(`credited`).
`transfer.{toPerp,toSpot}` move USDC between the owner's spot and perp accounts, `usdSend`/
`spotSend` send to another address, `transfer.quoteWithdraw(group, { destination, amount })`
quotes the venue fee, net amount and arrival estimate before signing, `transfer.withdraw` persists
the pending nonce before dispatch (refusing blind re-signing across restart), and
`transfer.withdrawStatus(group)` tracks settlement until the venue ledger entry and Arbitrum
credit confirm. Every action opens an approval request: the returned `HyperliquidPendingAction`
carries the `requestId` to render and an `outcome` promise (`ok`, or `unknown` — may have
committed).

### Builder fees

An optional `hyperliquid({ builder })` attaches `{ b, f }` to signed order actions — but only
after the user approved it on Hyperliquid (`approveBuilderFee` runs inside enable when configured)
and this session confirmed `maxBuilderFee` still covers it. Declining the approval still finishes
`enabled` with `builder: "declined"` (orders carry no builder); the decline persists across
unlock, renew and re-enable until `apps.hyperliquid.approveBuilder(group)` obtains an
approval. There is no default fee, the attached rate is never above the approved one, and
`feeRateTenthsBps` is 1–100 (tenths of a basis point, 0.1–10 bp). Calling `disable` with
`revoke: true` confirms remote removal of both the trading agent and any active builder fee
authority (`maxFeeRate: "0%"`); if either remains unconfirmed, it throws
`HyperliquidError("incomplete-revocation")` with `remaining: { agent, builderFee }` while keeping
`step: "revoke"` so a retry finishes the remaining authority without repeating a confirmed step.

### Scope

Not offered: `always_place` modifies (a failed cancel must not create duplicate exposure), cancel
`fast` (no current effect and trigger-cancel restrictions), builder `s` (would pay an address the
approval never showed), vaults/sub-accounts (metering and prompts cover the owner account only),
`twapOrder` and trailing stops (priceless or unbounded notional cannot be metered),
`scheduleCancel` (spans assets outside the allow-list), `noop` (not a metered trading action),
`reserveRequestWeight` (an unmetered value transfer), `sendAsset` (no trading-UI need), HIP-3
DEXes, unified-account abstraction, HyperEVM transfers (arbitrary calldata), referral codes, and
staking, outcome, multi-sig or deployment actions (outside the trading UI and not metered).

### Security

> An unlocked agent and a compromised main runtime can place, modify and cancel any order,
> change leverage, adjust isolated margin and trade for sub-accounts or
> vaults — including filling against an attacker's resting orders at extreme prices in an
> illiquid market, which "trades" funds to the attacker; it can attach a builder fee up to the
> rate the main account approved. It cannot withdraw, transfer or deposit into vaults: the
> kernel does not sign those actions. The window is the unlocked period plus at most 60 seconds —
> each agent signature carries an `expiresAfter` at most 60 s after it was made and Hyperliquid
> rejects the action afterwards. Both bounds are on the device clock (the kernel has no trusted
> time): `assertClock()` refuses to sign when the device is more than 5 s off Hyperliquid's server
> time, but a compromised main runtime can skip that check, so a device clock running S ahead
> stretches the window by S (Hyperliquid accepts nonces up to a day ahead); actions already submitted keep their effects (resting
> orders); deleting the local agent does not revoke it on Hyperliquid (it stays
> valid until `validUntil`), but nothing can sign with it again.

## Polymarket

Polymarket support lives under `apps.polymarket` when `createApps` lists `polymarket(config)` from
`@qntx/wallet-engine/apps/polymarket`. The provider trades from the account's **deposit wallet** —
a Polymarket smart contract wallet the relayer deploys to a deterministic CREATE2 address derived
from the group's `evm.bip44` signer. Everything else is discovered, not persisted: credentials
live in the engine's encrypted apps store, deployment is proven on-chain (relayer answers are
hints only), approvals from the Data API.

```text
const apps = createApps({
  wallet,
  requests,
  networks,
  fetch,
  now,
  setTimer,
  random,
  logger,
  openStore,
  socket,
  gateway: { url },
  apps: [
    polymarket({
      // The host's authenticated relayer callback — see "Builder signing" below.
      builder: {
        code: "0x…", // optional attribution written into orders; absent = zero code
        submit: async ({ method, path, body }) => postToYourBuilderEndpoint({ method, path, body }),
      },
    }),
  ],
});
```

### Account model

Enablement resolves exactly one wallet per group: the beacon or UUPS deposit-wallet candidate,
preferring a deployed one. An account that only ever had the legacy Polymarket **Safe** reports
`needs-migration` — it is displayed read-only and no trading path runs for it (the Safe cannot be
upgraded by the relayer). Trading directly from the owner EOA is not offered: Polymarket allows
EOA orders only for allow-listed accounts, and the deposit wallet covers everyone else.

`account.locate(group)` returns `{ signer, wallet, kind, deployed, legacySafe? }`; a deposit wallet
that coexists with a deployed Safe surfaces `legacySafe` for display.

`locate` never trusts the unauthenticated relayer's `/deployed` answer: it reads `eth_getCode` on
all three CREATE2 candidates over the Polygon RPC — cross-checked byte-for-byte against the host
endpoint when the gateway serves the network — requires a deposit wallet's code to equal the
template's expected runtime exactly (the Safe's CREATE2 address already commits to its init-code
hash, so any code proves it), and then insists every relayer hint agree. Any disagreement, or a
deposit-wallet-shaped candidate carrying other code, is `PolymarketError("deployment-mismatch")`
and nothing is chosen; a host endpoint that cannot answer fails closed with `unavailable`. A
deposit — or any trading path — therefore never targets a wallet the chain does not prove.

### What works without a builder

| Capability                                                                           | Without a builder                                    | Why                                                                               |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| Market data, search, book, history, positions/trades/value (Gamma/CLOB/Data, public) | works                                                | no authentication                                                                 |
| Locating an existing deposit wallet (derivations + `eth_getCode`, relayer as hint)   | works                                                | public reads                                                                      |
| Deploying the deposit wallet                                                         | `builder-required`                                   | relayer `WALLET-CREATE` only accepts builder credentials                          |
| `ClobAuth` → L2 credentials                                                          | works                                                | the CLOB does not require a builder                                               |
| The 8-call approvals batch, withdraw, redeem, merge                                  | `builder-required`                                   | all are relayer `WALLET` transactions                                             |
| Placing/cancelling orders                                                            | works when the wallet is already deployed + approved | the CLOB needs only L2 + the order signature; `builder` field zero = unattributed |
| Deposit (EOA → deposit-wallet pUSD)                                                  | works                                                | an ordinary Polygon transaction, user pays POL gas                                |

For market details, read `apps.polymarket.markets.market(slug)`. Display `market.disputed` even
when `market.terms` is absent. Render `terms.rules`, `terms.resolutionSource` and `terms.category`
as plain text, not HTML or links. Use `terms.eventId` and `terms.eventSlug` for the verified parent.
Incomplete venue facts omit `terms`; a conflicting parent rejects with `malformed`.

### Builder signing

Relayer submissions go through the host's authenticated server worker: `builder.submit` receives
`{ method, path, body }` and returns `{ transactionID, state }` — no `POLY_BUILDER_*` headers or
builder secrets ever reach the client (passing them in config is rejected synchronously). The host
endpoint must authenticate its caller and restrict `path` to `/submit`. A 10-second callback
timeout leaves submission uncertain: reconcile deployment or batch status rather than resending.

### Enablement

`enable` runs five steps — `locate-wallet` → `deploy-wallet` (only when undeployed; builder
required) → `credentials` (one `ClobAuth` typed-data signature serves `POST /auth/api-key` and, if
needed, `GET /auth/derive-api-key`) → `approvals` (only the rows the Data API reports missing from
a fixed 8-call table, signed as one `DepositWallet` `Batch` and submitted through the relayer) →
`verify` — each writing `{ step, requestId, error }` so a lock or crash resumes without repeating
finished work. Statuses: `disabled`, `enabling`, `enabled`, `needs-reauthorization`,
`needs-migration`, `unavailable`. `renew` does not apply — CLOB credentials do not expire.
`disable({ revoke: true })` requires `"OK"` from `DELETE /auth/api-key` to confirm key revocation.
It atomically replaces the local credential with a non-secret recovery marker before contacting
the CLOB, revokes active allowances and operators through a `DepositWallet` batch and checks
each approval again on-chain. If the store refuses the transition, no revoke is dispatched.
Canceling enablement before the key creation request preserves the previous revocation state.
Even after repeated cancellations, an instance deleting the key can record confirmation as long
as it still owns the pending deletion. It never repeats the DELETE or overwrites a replacement key.
Once key creation is dispatched, the previous key's deletion no longer proves revocation. If saving the
new key fails, a full revoke needs fresh `ClobAuth` approval to derive it in memory, just as after
a local-only disable. A pending approval batch remains unconfirmed until it settles or expires.
On partial failure the engine keeps `status: "disabled"` and `step: "revoke"` and throws
`PolymarketError("incomplete-revocation")` naming `remaining: { apiKey, approvals }` so a retry
finishes only what remains. Always pass `revoke: true` to cut off the key server-side too.

Eligibility: `enable` accepts `available` **and** `close-only` jurisdictions (close-only users need
credentials to sell and withdraw); `blocked` and unknown/error answers fail closed with
`PolymarketError("blocked")`.

### Credential custody

The `apiKey`/`secret`/`passphrase` the CLOB answers are written into the app's encrypted
collection on the session store (`apps.polymarket`, key `<walletId>/<groupIndex>/eip155:137`,
encrypted under the data key the host's `openStore` holds) — unavailable while locked, pruned when
the wallet is deleted, cleared on `disable`, and never surfaced in controller state, snapshots,
logs, or error strings. Every later authenticated request is HMAC'd by the engine itself
(`l2Headers`) with a ±30 s timestamp window, after checking the stored `owner` still equals the
group's `evm.bip44` signer. The authenticated `/ws/user` channel receives the same credentials in
its subscription frame for live order/trade events. Residual risk: a compromised main runtime
while the wallet is unlocked can read the CLOB credentials: it can cancel orders and read private
CLOB data (orders, trades) until the user disables Polymarket with revoke (server-side
`DELETE /auth/api-key`). It cannot place orders — every order needs a signature the kernel decodes
and the user approves — and cannot move funds (no CLOB path withdraws or transfers).

### Trading

`trade.place` covers limit `GTC`/`GTD` (with `postOnly`) and market `FOK`/`FAK` orders. Rounding is
directional — price to the tick in the user's favour, size down to the 2-decimal grid — so the
signed order is never worse than the requested limit, and a market quote's shown worst-price bound
is the signed bound. `PolymarketQuote.fees` reports exact integer/decimal `platform` and `builder`
fee estimates separately by execution `role` (`"maker"` / `"taker"`), always marked `unsigned: true`
and `signed: false` because the V2 order struct carries no fee field. Host-configured
`builder.fees` (`{ makerBps, takerBps }`, integers `0..1000`) require a non-zero `builder.code`.
The platform estimate uses the token's CLOB market curve. A crossing limit prices taker fills
at each executable book price and any resting shares at the limit with maker rates. `role` and
`bps` describe the initial execution; fee amounts include both parts. Price improvement does not
change the signed limit amounts.
`GET /fee-rate` is an unsigned hint; values outside `0..1000` bps reject with `malformed`.
`trade.place` refuses applicable nonzero unsigned platform rates before building an order, even
within `maxPlatformFeeBps` (default `0`). Only `postOnly` orders exclude taker exposure. GTD `expiration` and
the displayed fee fields are **unsigned** and shown as such. `orderId` is the order's EIP-712 hash,
known before approval.

Outcomes: `resting`, `matched`, `delayed`, `unmatched`, `rejected` (classified reason), `canceled`,
and `unknown`. An `unknown` — timeout, network error, 5xx, or an answer that cannot be tied to the
hash — is reconciled by reads at 0/+2 s/+5 s and **never re-posted**: a V2 order has no expiry, so
a lost-but-valid order could still be submitted by whoever holds it. An order no reconcile read
saw is **not** proven absent, so the engine attempts `DELETE /order` by id before resolving — the
attempt's result rides the outcome as `cancel` — and registers the id for the late reconcile:
`trade.corrections` re-asks `order` every 10 s for 10 minutes and emits the eventual status once.
`unknown` means the order may or may not exist — it MUST NOT be blindly re-placed, because a
later-landing first order plus the retry is a duplicate position. After authorization and clock
checks but before dispatching `POST /order`, the engine persists the hash in encrypted storage
(`apps.polymarket`, key `<walletId>/<groupIndex>/orders`). If the session ends or credentials
change before the HTTP handoff, the engine refuses the send and clears that unsent reservation
when storage is available. After a restart call `await trade.recover(group)` to reconcile
persisted hashes by `GET /data/order/{id}` with zero re-signing or duplicate posts. If the hash is
already pending or the group has 64 unresolved orders, dispatch fails with `busy` rather than
replacing recovery records. Recover those orders first. Recovery removes resolved hashes together
only after completing every lookup. Negative, malformed or excessive fills remain unresolved.
A `canceled` outcome or correction carries `making`, the row's `size_matched`: `making` > "0" is a partial fill taken
before the cancel landed, so only the unfilled remainder is free to re-place — and
`unknown.cancel.kind === "canceled"` only says the defensive DELETE removed the _remaining_ size,
never that nothing filled. Cancels
(`cancel`, `cancelMany` ≤ 500, `cancelAll`, `cancelMarket`) are never eligibility-gated.

### Close-only

BUY orders — and BUY quotes — are refused (`close-only`) when the gateway reports the app
`close-only`/`blocked`, when eligibility is unknown, or when the account's own `closed_only` flag
is set (a failed check fails closed). SELLs, cancels, withdrawals, redeem and merge are always
allowed — exits of the user's own funds are never eligibility-gated.

### Funding

`fund.deposit(group, { amount, fee, asset? })` moves collateral into the located **deployed**
deposit wallet; it is not eligibility-gated (a deposit opens nothing). The asset defaults to
`"pUSD"` — an ordinary described `send` of pUSD from the owner EOA, the owner paying POL gas. For
`"USDC.e"`/`"USDC"` the deposit wraps through the CollateralOnramp 1:1: the engine reads the
onramp's per-asset `paused` flag on chain (`unavailable` while paused — native USDC is paused as
of block 98 198 965; USDC.e is the live asset) and the owner's allowance. A sufficient allowance
returns `{ kind: "deposit" }` carrying the `wrap(asset, depositWallet, amount)` transaction; a
zero allowance returns `{ kind: "approval-required" }` with an exact-amount approval, and a short
non-zero allowance returns the zero-reset approval first (the pipeline refuses a non-zero
overwrite) — the host calls `deposit` again once the approval confirms.

`fund.withdraw(group, { amount, asset? })` moves collateral back out through the relayer — builder
required, amount bounded by the wallet's on-chain pUSD balance. pUSD is a one-call `Batch`,
`pUSD.transfer(owner)`; `"USDC.e"`/`"USDC"` pay out unwrapped as `[pUSD.approve(CollateralOfframp,
amount), Offramp.unwrap(asset, owner, amount)]` — the exact approval is consumed inside the same
batch, so no allowance outlives it. Either way **the destination is always the owner's own EOA**,
so a lost submit (outcome `unknown`) can never strand funds anywhere else, and a user retry is
safe. Cross-chain bridging is out of scope for this lane.

### Redeem and merge

`trade.redeem(group, { conditionId })` and `trade.merge(group, { conditionId, amount? })` close
positions out into pUSD — one market per call, binary outcomes only. Everything is decided from
chain reads, never the Gamma/CLOB APIs: the position system itself comes from balances — CTF
standard (position ids keyed on USDC.e collateral), CTF neg-risk (keyed on the wrapped collateral
token), or V2 (only when the condition id is V2-shaped: trailing byte zero, first byte the module
id 1 binary / 2 neg-risk). Exactly one system may hold a non-zero balance — none is
`invalid-input` ("nothing held"), more than one is `unavailable` rather than a guess.

Redeem requires the on-chain resolution (CTF `payoutDenominator` non-zero; V2 a binary
`getResult`); merge requires `min(outcome0, outcome1)` non-zero and the amount within it
(defaulting to the full matched pair). The returned `preview` carries the system, neg-risk flag,
per-outcome shares and the chain-computed pUSD `payout` — CTF per-position integer division at the
current resolution, V2 the PositionManager's own `getPayout` per outcome. **The signature does not
bind the redeem payout**: the adapter pays whatever the oracle resolution implies at execution
time (always to the deposit wallet), and the kernel prompt says so — the preview is what the host
shows beside it. The ERC-1155 operator approval the adapters/Router need is bracketed inside the
same batch (`setApprovalForAll(true)` … ops … `setApprovalForAll(false)`) — but only when the
chain shows no standing approval; a standing one is left untouched.

Redeem and merge are never eligibility-gated: they are exits of the user's own funds and follow
the same jurisdiction rule as SELL — they proceed under `close-only`, under `blocked`, and while
eligibility is unknown.

### Relayer operations and restart

Withdraw, redeem, merge, approve and revoke reserve one shared relayer lane before reading the
deposit wallet's on-chain `nonce()`. A competing batch gets `busy` before approval. An unreadable
reservation blocks dispatch with `malformed`. The encrypted reservation records its owner, kind,
wallet, nonce, deadline and creation time before requesting a signature;
`relay.reconcile(group)` decides that record from chain facts alone. Checking for pending approvals
during revocation leaves unrelated results for the caller:

- no record → `none`;
- the wallet nonce moved past the record's → `settled` (the batch executed), dropped;
- the 600-second deadline passed with the nonce unchanged → `expired` (it can never execute),
  dropped;
- otherwise `pending` — and any new batch is refused `PolymarketError("busy")`
  until reconcile settles it.

A lost submit is never auto-resubmitted: the outcome resolves `unknown` and the record stays for
the next reconcile. A relayer `rejected` answer is definitive — the record is dropped and the
error rethrown.

### Isolated test routes

Pass `testRoute` (`PolymarketTestRouteConfig`) to run Polymarket end-to-end against an isolated
non-production `eip155:80002` venue without contacting production hosts or sharing credentials.
Supply all six host URLs (`gamma`, `clob`, `data`, `relayer`, `marketWs`, `userWs`) and the test
`depositWalletFactory`, `depositWalletBeacon`, `depositWalletImplementation` and `safeFactory`.
`conditionalTokens` defaults to the SDK's Amoy contract. Venue HTTP requests reject redirects.
The engine checks the configuration and RPCs before dispatch: mixing any `*.polymarket.com` host, production
factory/contract address, production Polygon RPC URL, or `eip155:137` network aborts with
`PolymarketError("invalid-input")`. Test routes namespace credentials, relay records, and order
recovery hashes under `test:<scope>:*`, omit ExchangeV3 approval rows when V3 is absent, and verify
the test RPC reports `eth_chainId` `0x13882`.

### What the live checklist still owes

The relayer's acceptance of these new targets (the CollateralOfframp, the collateral adapters, the
V2 Router and the operator brackets) is unverified until the live run in
`docs/polymarket-live-checklist.md` completes — the engine's batches are byte-exact against the
official SDK vectors, but the relayer's target policy is server-side.

### Live views

`live.book(assetId)` streams the public market channel (`custom_feature_enabled` for
best-bid/ask and resolution events): a `book` snapshot turns the view `live`, `price_change`
deltas apply only on top of it (size `"0"` removes the level), and every disconnect marks the view
`stale` while keeping the last data. `live.account(group)` streams the authenticated user channel
(`/ws/user`): the group's credentials go out as the first frame, order events upsert/remove the
open-orders list and trade events debounce into a REST re-read. A disconnect keeps the data as
`stale` and falls back to a 10 s REST poll (`source: "poll"`) until the socket reconnects and the
view returns to `live`/`stream`; a lock or a missing-credential stop closes the view for good.

## Fiat24

Fiat24 support lives under `apps.fiat24` when `createApps` lists `fiat24(config)` from
`@qntx/wallet-engine/apps/fiat24`. The provider is built on the `@qntx/fiat24` SDK (Arbitrum One
only): the account read and the resumable flows run over a viem client built from
`engine.networks` — with an independent endpoint configured every pinned read must agree on both
sides, and the SDK's own deployment check stays on, so a drifted deployment reports the typed
status `contract-changed` rather than signing against unexpected code. The REST API is optional:
`fiat24({ fetch })` is for `api.fiat24.com` only.

```text
import { fiat24 } from "@qntx/wallet-engine/apps/fiat24";

const apps = createApps({
  /* … the same options as above … */
  apps: [fiat24({ fetch: fiat24Fetch })], // see "The REST api" — omit for a chain-only build
});
```

- `account(group)` reads the group's account once: `no-account`, an `AccountStatus` (or `stale`
  for a failed read), or `contract-changed`. `live(group)` is the same read as a store facade,
  polled every 15 s (`FIAT24_POLL_MS`) while `setVisible(true)` and unlocked.
- `flows` is `start` / `advance` / `list` / `discard` / `payoutSettlement` over the SDK's
  resumable transfer, exchange, payout, top-up, onboarding and card flows. Advances are
  serialised per group, `start` refuses `flow-unresolved` while another flow could still send,
  and an entry that no longer decodes lists as `{ id, invalid: true }` — `discard` is the only
  way out of it, so have the user check the account's activity first.
- `session(group)` is the secured reads (`profile`, `cards`, `cardDisplayToken`,
  `transactions`) through a lazy SDK session. `api` is the unauthenticated reads (`rates`,
  `paymentPurposes`, `countries`, `countryCities`, `banks`, `bankByIban`, `kycUrl`).

**Every SDK write is exactly one `{ kind: "app", id: "fiat24" }` request** on `engine.requests`:
transactions are `evm-sign` `evm.transaction` requests at the SDK-chosen nonce (the engine pins
it — `prepare` fails with `NonceConflictError` if the sender's next nonce moved on), and session
grants are `evm.fiat24-session` requests. A `Fiat24Flow.refusal` on a returned entry says why a
send did not happen. Reconcile — on unlock and every 15 s while visible — only ever advances
records in `sending`/`submitted`/`unknown`, which the SDK resolves by polling receipts and
nonces; it can never sign or broadcast.

**Persistence.** Flow states persist as `encodeFlowState` text in the app's EngineStore
collection — pseudonymous chain fields only, no PII. Payout drafts hold unverified payee data
and stay in memory. Session grants are bearer credentials held only in memory; lock, disable and
wallet removal end them (disable also rejects the group's still-open requests).

**Jurisdiction.** `enable` needs an eligibility answer of `available` or `close-only` — a
restricted jurisdiction still gets the read surface to wind positions down — and onboarding and
top-up refuse when the chain reports the feature `unavailable`.

### The REST api

`api.fiat24.com` sends no CORS headers and the gateway does not proxy it, so the host owns the
transport:

- **React Native:** inject the platform `fetch`, uninstrumented — exclude `api.fiat24.com` from
  logging/Sentry interceptors, disable its HTTP cache, and note RN's fetch follows redirects
  whatever `redirect` says; inject one that does not if that matters.
- **Web:** inject a `fetch` that sends the request to a host proxy for `https://api.fiat24.com`.
  The proxy sees the session grant headers, which are a bearer credential for the account until
  their deadline — treat them accordingly.

Without `fetch` the chain flows still work — transfers, exchanges, top-ups, payouts to a saved
contact, and onboarding up to KYC — while the secured and public REST reads, a bank or Swiss-QR
payout draft's verify step, a card flow's API write, and the onboarding `tourist`/`kyc` steps
throw `Fiat24AppError("api-unavailable")`.

### Security

Residual risks a host must state, from the SDK's README: exact-in FX and top-up have no on-chain
minimum output (the issuer's rate can move between the flow's quote check and inclusion); a
payout's payee is bound off-chain — the signed transaction carries only the contact id and
reference, and Fiat24 resolves the recipient; and a single EOA owns the ProxyAdmin of every
Fiat24 proxy (it can pause, re-wire and upgrade the deployment, which is why writes fail closed
with `contract-changed`). See the [SDK README](https://github.com/qntx/fiat24#residual-risks) for
the full list.

### EIP-5792 bundles

`wallet_sendCalls` reserves the bundle ID for the origin before the first approval. A second
submission of the same ID fails with `5720`, including while approval is pending. Use
`wallet_getCallsStatus` with the original ID rather than resubmitting after an interruption.
Each sequential call requires separate approval; its hash is saved before the next prompt.
Status stays pending (`100`) during approval. After rejection or restart, a reservation with no
submitted calls reports `400`. If a transaction row is missing, the saved hash lets the wallet
look up its receipt: pending until mined, then confirmed (`200`) or reverted (`500`) for an atomic
bundle. A confirmed prefix with unsent calls reports partial failure (`600`). Another origin or
an ungranted account receives `5730`.

## WalletConnect

`@qntx/wallet-engine/walletconnect` is a separate entry point: the wallet side of WalletConnect
v2 (Reown WalletKit + the sign client). It needs four optional peer dependencies — install them
yourself: `@reown/walletkit`, `@walletconnect/core`, `@walletconnect/types`,
`@walletconnect/utils` (exact pins in `peerDependencies`). No other entry imports them, so a
host that never pairs pays nothing — the SDK and its relay transport live only in this entry's
bundle.

All four packages are under the **WalletConnect Community License Agreement** (Reown, Inc.,
release date 20 August 2025 — see `LICENSE.md` in each installed package). Reading the license:
downloading, installing, integrating or using the packages makes you a Licensee bound by it.
Use for education/non-commercial research and for developing your own apps and wallets is
royalty-free, subject to the limited-commercial-use rule: above **500 monthly active users or
2,500,000 monthly RPC calls** you must pay for a commercial licence. Modifications are allowed
but every modification or derivative work is assigned to Reown (you keep a licence to use it
only in conjunction with the packages while the licence is in effect, must mark changed files,
and must hand Reown the source/binary on request); your own app stays yours. Distribution
requires the notice "Portions © 2025 Reown, Inc. All Rights Reserved" and a copy of the
licence, and as a material condition all use must connect to the proprietary Reown gateway
infrastructure and the WalletConnect messaging protocol.

WalletConnect peers are ordinary dApp origins
keyed `walletconnect:<session topic>`: their sessions live in `engine.connections` alongside
browser sessions, and every `session_request` runs through the same handlers and request pipeline
the in-app browser uses, so the approval UI and risk checks are unchanged.

```ts
import type { Wallet } from "@qntx/wallet";
import type { WalletEngine } from "@qntx/wallet-engine";
import { createWalletConnect } from "@qntx/wallet-engine/walletconnect";
import type { WalletConnectStorage } from "@qntx/wallet-engine/walletconnect";

declare const projectId: string;
declare const storage: WalletConnectStorage;
declare const wallet: Wallet;
declare const engine: WalletEngine;

const walletConnect = await createWalletConnect({
  projectId, // from the Reown dashboard — see the checklist below
  metadata: {
    name: "my wallet",
    description: "…",
    url: "https://wallet.example",
    icons: ["https://wallet.example/icon.png"],
    redirect: { native: "mywallet://", universal: "https://wallet.example/wc" },
  },
  methods: { eip155: ["personal_sign", "eth_sendTransaction"] }, // only these operations
  storage, // WalletConnectStorage — a host-provided key-value store, required
  wallet, // the same Wallet the engine was built on
  engine, // the WalletEngine
  now: () => Date.now(),
  logger: { warn: (m, e) => console.warn(m, e) },
});
await walletConnect.dispose();
```

`walletConnect.getState().proposals` lists open proposals (peer name/url — self-declared, display
only — Verify status, risk findings, offerable networks). `approve(id, { networks, acknowledged })`
grants a subset of the offered networks and returns the `ConnectionSession`; `reject(id)` answers
USER_REJECTED. Danger findings must be passed back in `acknowledged` or `approve` throws
`"unacknowledged"`. `pair(uri)` accepts a `wc:` URI. The engine stores the grant, while the SDK
persists the peer session in the host's store.

### Storage

`storage` is mandatory (`WalletConnectStorage`: `getKeys`/`getEntries`/`getItem`/`setItem`/
`removeItem`, JSON values). The SDK persists sessions, pairings, keys and pending requests there;
give it durable, encrypted storage scoped to one wallet. Return `undefined` for a missing key and
reject failed reads rather than treating unreadable data as missing.

- **Web:** an encrypted IndexedDB-backed key-value store the host provides.
- **React Native:** `import "@walletconnect/react-native-compat"` as the **first** import of the
  app entry — before anything that transitively loads the SDK. Its peer dependencies:
  `@react-native-async-storage/async-storage`, `@react-native-community/netinfo`,
  `react-native-get-random-values`, `expo-application`. Encrypt values before writing to AsyncStorage.

### Globals WalletKit needs

| Global                                                   | Web                                                    | React Native              |
| -------------------------------------------------------- | ------------------------------------------------------ | ------------------------- |
| `WebSocket` (captured once at module load)               | built-in                                               | built-in                  |
| `fetch` (Verify, telemetry off, Echo only if registered) | built-in                                               | built-in                  |
| `crypto.getRandomValues`, `crypto.randomUUID`            | built-in                                               | via `react-native-compat` |
| `TextEncoder`/`TextDecoder`, `atob`/`btoa`               | built-in                                               | via `react-native-compat` |
| `URL`                                                    | built-in                                               | via `react-native-compat` |
| `navigator.product`, `NetInfo`                           | n/a                                                    | via `react-native-compat` |
| `window`/`document`/`localStorage`                       | dApp-side branches only — the wallet never enters them | n/a                       |

### Deep links

A scanned QR or pasted `wc:` URI goes `engine.payments.parse(text)` → `{ kind: "walletconnect",
uri }` → `walletConnect.pair(uri)` — parse only pairs the `walletconnect` result. On mobile,
register the app's universal link (iOS) / scheme (Android) for `wc:` URIs and set
`metadata.redirect` so dApps can return to the wallet.

### Namespaces and methods

Omit `methods` to serve the table below. When supplied, only listed methods of listed namespaces
are offered on enabled networks. Unsupported required operations are rejected before approval;
optional ones are omitted. Reopening with a narrower policy ends incompatible sessions.

| Namespace | Methods                                                                                                                                                                                                                                       | Events                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `eip155`  | `personal_sign`, `eth_signTypedData_v4`, `eth_sendTransaction`, `wallet_sendCalls`, `wallet_getCallsStatus`, `wallet_showCallsStatus`, `wallet_getCapabilities`, `wallet_watchAsset`, `wallet_switchEthereumChain`, `wallet_addEthereumChain` | `accountsChanged`, `chainChanged`                            |
| `solana`  | `solana_signMessage`, `solana_signTransaction`, `solana_signAllTransactions`, `solana_signAndSendTransaction`                                                                                                                                 | `accountsChanged`, `chainChanged`                            |
| `bip122`  | `getAccountAddresses`, `signMessage`, `signPsbt`, `sendTransfer`                                                                                                                                                                              | `accountsChanged`, `chainChanged`, `bip122_addressesChanged` |

Limits: `eth_sign`/`eth_signTypedData`(v1/v3)/`eth_signTransaction` are never approved (the
injected provider refuses them too); BIP-322 is the only `signMessage` protocol (`ecdsa`/absent →
4200); `sendTransfer` refuses `memo` (no OP_RETURN); `solana_signAndSendTransaction` ignores
`sendOptions` — the engine broadcasts with its own settings; bip122 sessions advertise only the
payment address (the ordinal address comes back from `getAccountAddresses`). A proposal's embedded
`requests.authentication`/`requests.walletPay` are ignored — approval proceeds without them.

### Verify, phishing, lifecycle

Each proposal carries a WalletConnect Verify result plus the engine's phishing check on the
peer's metadata origin: `isScam` and `INVALID` are `danger` findings (`verify-threat`,
`verify-mismatch`) that block approval unless acknowledged; `UNKNOWN` is neutral. A peer on the
phishing deny list is rejected outright.

A proposal that arrives while the vault is locked is held and judged on unlock; an expired one is
dropped. Session requests requeue on a mid-approval lock, except one-click auth, which is refused.
Pending requests, sessions and pairings survive restarts via `storage`. The engine reserves request
IDs in its encrypted store before dispatch and saves the answer before relay delivery. A matching
redelivery after restart returns that answer without signing again. If the outcome is unknown,
check transaction status rather than retrying. Start a new session when the receipt limit is reached
(500 requests or 4 MiB per session). Sessions expire with the
WalletConnect TTL and reconcile against the connection store; revoking the origin or a dApp
disconnect deletes both.

### One-click auth

`session_authenticate` requests are validated (peer URL, domain = peer host, SIWE URI = peer
origin, every recap chain on the session's network), signed as a SIWE `personal-message` through
the ordinary `evm-sign` pipeline — the existing sign-in parse and risk display apply — and settled
as a Cacao. When the recap carries eip155 methods the auth also creates the session; without
methods it stays an auth.

### Switching wallets

Await `walletConnect.dispose()` before opening another client. Only one client can start, run or
drain at a time (`busy`). Reuse its sealed store for recovery; use a separate store for another
wallet. A retired client rejects operations with `disposed`. If startup, storage or teardown fails
(`unavailable`), restart the runtime before trying again. Telemetry is always off.

### Host checklist

- `projectId` from the [Reown dashboard](https://dashboard.reown.com) — not a secret, but configure
  the project's allowed domains/bundle ids there.
- **License:** WalletConnect is under the WalletConnect Community License — Reown's relay is
  mandatory and the free tier covers ≤ 500 MAU and ≤ 2.5 M relay RPC calls/month. Take a
  commercial licence before a public release above that, and never patch or fork the SDK (§1c).
- Register the deep link / universal link and set `metadata.redirect`.
- On RN, `react-native-compat` must be the first import.
- Upgrade `@reown/walletkit` only together with the `@walletconnect/*` packages — WalletKit pins
  core/utils/types exactly.

## QR signer

`@qntx/wallet-engine/qr` is a separate entry: the wallet side of UR QR signing. Two roles share
the entry — a phone wallet **answers** the sign requests a watch-only wallet displays as animated
QR frames, and our Web wallet **asks**: it holds no keys and emits the requests the phone signs.
The whole exchange is UR over frames: `qrFrames` emits the fountain parts, `createQrScanner`
receives them inside byte/frame/deadline bounds.

### Signing for a watch-only wallet

The flow is: scan the counterpart's frames into `createQrScanner({ kind: "request" })` (its
progress ratio is the UI's progress) → `readQrRequest` decodes the payload and re-checks it →
`qrSigner({ engine, wallet }).prepare(request, account)` binds it and opens an ordinary engine
request at `awaiting-approval` → the user verifies the decoded intent and approves →
`respond(id)` waits for the pipeline outcome and encodes the signature as the UR response → the
host shows `qrFrames(payload)` until the desktop has the parts. `prepare` and `respond` belong to
one `qrSigner` instance — `respond` refuses a request another instance prepared.

A QR request is one more origin in the existing pipeline — the account's own backend signs: a
vault key in the kernel, or a hardware wallet through `EngineOptions.devices` (the device
exchanges inside `signing` are the tap cadence; nothing signs before approval, and the
counterpart is never told which kind of signer answered). Cancellation and timeout exist at
every hop: a frame budget and scan deadline in the scanner, rejection or expiry in the pipeline,
abort through the device io's signal. A lost device mid-flow ends `failed` with no payload and
nothing half-signed.

### The watch-only side

`readQrExport` reads the phone's `crypto-multi-accounts` export into `QrLink`s (one per family,
strict path shapes, a bitcoin account by its xpub); `watch.add({ ..., qr })` stores a watch
account pinned to that fingerprint/path/xpub — it signs only through frames and never reaches an
`AccountRef`. `qrSignRequest` writes the request our own `readQrRequest` accepts and `prepare`
binds, refusing what the phone would refuse with the same codes (no EIP-7702, no contract
creation, a solana message whose required signers exclude the link, a PSBT with no input under
the link).
`readQrSignature` verifies the answer cryptographically — sender recovery for EVM/TRON, ed25519
for Solana, same-content plus a new under-link signature for a PSBT — before handing it back.

The scanned export is the trust root of the whole exchange: a malicious export replaces every
address the watch wallet will ever show, so the user must compare the first receive address the
watch wallet derives against the phone's own account screen before trusting anything it signs
for.

### Counterparts

| Counterpart                    | Export                       | Request               | Response            | Verified                                                                                      |
| ------------------------------ | ---------------------------- | --------------------- | ------------------- | --------------------------------------------------------------------------------------------- |
| MetaMask / Rabby               | crypto-hdkey, crypto-account | eth-sign-request      | eth-signature       | Differential against the keyring's `@keystonehq/*` codecs; not verified against the app       |
| BlueWallet / Sparrow / Nunchuk | crypto-account               | crypto-psbt           | crypto-psbt         | Differential at BlueWallet's exact codec pin; Sparrow is source-read only; Nunchuk unverified |
| Keystone-compatible JS         | crypto-multi-accounts        | sol/tron-sign-request | sol/tron-signature  | Differential against Keystone Rust 1.0.9 and firmware goldens                                 |
| qntx Web wallet                | crypto-multi-accounts        | all families above    | matching signatures | End to end in Node: two wallets exchanging only frames                                        |

### Binding

A request signs only when it binds to the account and to an enabled network:

- EVM: the chain id of the transaction or the typed-data domain must be an enabled network;
  EIP-7702, contract creation and self-calls are refused; nonce and fee are signed as sent and
  the recovered signer is re-checked on the response.
- Solana: the request carries no cluster — it binds to the first enabled cluster whose blockhash
  check accepts the message (mainnet first), else refused.
- TRON: the TaPoS reference block must prove out on an enabled network, else refused.
- Bitcoin: coin type picks mainnet or the single enabled testnet; single-sig templates only —
  multisig (witnessScript, redeemScript, taproot-leaf scripts) is refused.

The account must also match: fingerprint, keypath and — where the type carries it — the address
must equal the pinned account (EVM case-insensitive, TRON/Solana exact), else `account-mismatch`.
Solana and Bitcoin QR requests are sign-only: `send` is refused and broadcasting stays with the
watch wallet — every response is a signature or an envelope/PSBT the counterpart broadcasts.
A sign-in message over QR carries no verifiable page domain: where a dApp claiming a foreign
domain is refused, the QR path prepares with a `qr-sign-in-unverified` danger finding the host
must surface and the user must acknowledge to approve.

### Export and inspection

`qrSigner.exportAccount` reports what a form `discloses` (`evm-all-addresses`,
`account-addresses`, `single-addresses`) — the UI should say so before showing the QR.
`inspectQrRequest(request)` decodes the display intent and the digests a signing device would
show; it proves what the scanned bytes mean, not that the desktop sent the same bytes to the
device — compare the digest on the device. Only digests a primary source says the device
renders carry a `shownBy` label (Ledger app-ethereum ≥ 1.14 the transaction hash, ≥ 1.18 the
EIP-712 domain and message hashes; Ledger app-solana the message hash) — a digest with no
source is still listed, unlabelled, as the protocol value.
`inspectQrRequest` reports `displays`: one decoded intent per output encoding the request
permits, each labelled by the networks that encoding serves. A PSBT carries no declared
network, so its derivations' coin types decide — `0'` is mainnet; `1'` is ambiguous between the
`tb1…` test networks (testnet and signet share the prefix — one display, labelled by both) and
regtest's `bcrt1…`, so it yields two displays; mixed or missing coin types fail with
`network-ambiguous`, the same refusal `bindQrRequest` raises, rather than show outputs on a
guessed network.

### Limits

- A phone is not an air-gapped device: it is online; the QR path removes the cable and the
  pairing, not the attack surface.
- Multisig is not supported — single-sig PSBT templates only.
- Device digests: `shownBy` lists which device's screen actually displays each digest
  (`ledger-ethereum`, `ledger-solana`); `tron-txid`, `tron-message-digest` and the digests on
  the bitcoin path ship `shownBy: []` — unverified, treat them as display-only.

## React Native hosts

The engine runs on the RN main runtime (Hermes) with no polyfills. Verified on 2026-11-02 in an
iOS simulator Release build and on 2026-11-03 in an Android API 30 emulator Release build (both
RN 0.88.0, Expo 58, Hermes), with and without `react-native-quick-crypto`'s `install()`, using a
hardware-factor wallet: engine
creation, the gateway's `/v1/networks`, a Sepolia balance read, a send request prepared and
rejected, signet and Solana devnet reads through the gateway, `payments.parse`, and a lock that
invalidates open requests.

What the host must provide:

- `random`: a CSPRNG, injected as an option. Hermes has no `crypto.getRandomValues`, so use a native
  source such as `react-native-quick-crypto`'s `randomBytes`:
  `random: (n) => new Uint8Array(randomBytes(n))`.
- Nothing else. `globalThis.crypto`, `crypto.subtle` and `Buffer` are all absent in that run and
  not needed; `fetch`, `TextEncoder`, `URL`, `AbortSignal.timeout` and `structuredClone` are built in.

A host that already calls `install()` from `react-native-quick-crypto` (as Meowl does) also works;
the same smoke passes with those globals installed.

### In-app browser

Pass the same list to the page installer and the host bridge. The bridge independently rejects
omitted providers, even if a page sends messages directly. TRON, Nostr and WebLN require explicit
selection (`tron`, `nostr`, `webln`) and the corresponding handler (`tron`, `nip07`, `webln`).
The bridge refuses `eth_sign` and legacy typed-data signing methods before dispatch.
NIP-07 `nip04.decrypt` and `nip44.decrypt` prompt through `nostr-decrypt` with at most in-memory
`"session"` consent (never persisted); `nostr-sign` remembers `"always"` only for eligible
non-sensitive kinds, never `0`, `3`, `5`, `10002`, or replaceable/ephemeral/addressable events.

```ts
import type { WalletEngine } from "@qntx/wallet-engine";
import { createBrowserBridge, injectedScript } from "@qntx/wallet-engine/connect";
import type { ProviderInfo } from "@qntx/wallet-engine/connect";

declare const engine: WalletEngine, info: ProviderInfo;
declare const inject: (script: string) => void;
const providers = ["eip1193", "solana", "bitcoin"] as const;
const script = injectedScript(info, providers);
const bridge = createBrowserBridge({
  providers,
  eip1193: engine.eip1193,
  solana: engine.solanaWallet,
  bitcoin: engine.bitcoinWallet,
  connections: engine.connections,
  inject,
  now: Date.now,
});
```

Call `bridge.navigated(topUrl)` on top-level navigation. Pass
`bridge.message({ origin: nativeEvent.url, isMainFrame: nativeEvent.isMainFrame }, nativeEvent.data)`
using **trusted sending-frame metadata**, never fields from the page payload or the top URL.
The injected provider and bridge only serve the top-level document. Same-origin subframes are
also refused. If the host cannot supply both frame facts (including Android's
`addJavascriptInterface` fallback), do not enable the bridge.

### Mini-apps

A mini-app is a third-party web origin the host embeds directly — an iframe on the web, a WebView
on React Native — outside the in-app browser. `createMiniAppBridge` binds one mounted app for its
lifetime: the app's identity is the origin the host observed at mount (`app.url`, a serialized
http(s) origin), never anything inside the app's messages, and its session is keyed
`miniapp:<origin>` — completely separate from the browser grant for the same origin, so a mini-app
starts with no accounts and its grant does not extend to the browser. `developer` and `listed` are
the host registry's statements: display-only facts, never verified by the wallet and never sent to
the kernel. Render the developer as "per <host> registry", never render a verified badge — the
only mark the engine adds is the `miniapp-unlisted` warning finding on the connection prompt and
every request of an unlisted app. `PendingConnection.risk` and each pipeline request's `risk`
carry it.

Never call `injectedScript` for a mini-app — the bridge delivers messages itself. On the web:

```ts
import { createMiniAppBridge } from "@qntx/wallet-engine/connect";
import type { MiniAppBridge, MiniAppBridgeOptions } from "@qntx/wallet-engine/connect";

declare const handlers: Omit<MiniAppBridgeOptions, "app" | "post" | "now">;
declare const iframe: HTMLIFrameElement;

const bridge: MiniAppBridge = createMiniAppBridge({
  ...handlers,
  app: { url: "https://miniapp.example", developer: "Example Inc", listed: true },
  now: () => Date.now(),
  post: (data, targetOrigin) => iframe.contentWindow?.postMessage(data, targetOrigin),
});

window.addEventListener("message", (event) => {
  // Route by the frame that sent the message, pass the observed origin, and pass only strings.
  if (event.source === iframe.contentWindow && typeof event.data === "string") {
    bridge.message({ origin: event.origin, isMainFrame: true }, event.data);
  }
});
```

On React Native the host drives `react-native-webview` (13.13.5 or later): `onMessage` passes the
sending frame's `nativeEvent.url` and `nativeEvent.isMainFrame` alongside the string data (non-main
frames are dropped immediately), `onLoadStart` reports navigation, and delivery dispatches a
`MessageEvent` with `event.source === null` only when `window.location.origin === targetOrigin`.
Pass an optional `host` handler to `createMiniAppBridge` to serve `provider: "host"` requests and
`host:back` / `host:visibilityChanged` / `host:accountChanged` events:

```ts
import { createMiniAppBridge, miniAppDeliveryScript } from "@qntx/wallet-engine/connect";
import type { MiniAppBridge, MiniAppBridgeOptions } from "@qntx/wallet-engine/connect";

declare const handlers: Omit<MiniAppBridgeOptions, "app" | "post" | "now">;
declare const webview: { injectJavaScript(script: string): void } | undefined;

const bridge: MiniAppBridge = createMiniAppBridge({
  ...handlers,
  app: { url: "https://miniapp.example", listed: false },
  now: () => Date.now(),
  post: (data, targetOrigin) => {
    webview?.injectJavaScript(miniAppDeliveryScript(data, targetOrigin));
  },
});

// <WebView onMessage={(event) => bridge.message({ origin: event.nativeEvent.url, isMainFrame: event.nativeEvent.isMainFrame }, event.nativeEvent.data)}
//          onLoadStart={(event) => bridge.navigated(event.nativeEvent.url)} … />
// and on unmount: bridge.dispose()
```

`navigated` voids the app's pending connection and pipeline requests and retires its document
when the frame leaves the mounted origin (the grant itself survives, as for a browser reload),
and every reply is posted with `targetOrigin` set to the mounted origin, so a navigated-away
document receives nothing further. On the web a cross-origin navigation inside the
iframe is not observable — the browser gives no event for it — so the residual there is the
departed document's pending requests lingering until answered or expired.

The wire between a mini-app and the bridge is the public protocol of
`@qntx/wallet-engine/connect/protocol`: version-1 envelopes (`qntx: 1`) carrying strictly
increasing ids per document, byte-exact vectors in `vectors/connect-protocol.json`. The
compatibility rule: within a version the envelope is frozen — field set, types, provider and
event sets; any change to them is a new version, and messages of a version the host does not
accept are dropped without reply. A mini-app SDK must accept replies only from its host
(`window.parent` with the expected host origin on the web,
`event.source === null && event.origin === location.origin` in a WebView), validate them with
`parseReply`, and match the `doc` it sent its requests under.

## License

MIT OR Apache-2.0

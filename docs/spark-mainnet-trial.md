# Spark mainnet small-value trial

The hosted-regtest nightly (`.github/workflows/spark-regtest.yml`) proves the Spark flows against
Lightspark's regtest operators. It cannot prove mainnet: different operators, a real SSP, real
fees and real block times. Run this checklist on mainnet once before real funds go live, and again
after any change to `@qntx/spark` or to the engine's `spark/` code. Use a fresh wallet that holds at
most what you are willing to lose (suggested: 20 000 sats in total).

Record for every row: date, build (`@qntx/wallet*` version and commit), platform, the amounts,
every fee charged, and the transfer, payment-request or bitcoin txid. Any row that fails stops the
trial; file the evidence with the row number.

## Setup

- [ ] Host built with `sparkNetwork: "mainnet"`, the production `lightningMaxFee` and
      `depositMaxFee` policies, and a persistent engine store (not the memory store).
- [ ] Create a new mnemonic wallet (write the words down — row 8 needs them) and unlock. The
      Spark account reaches `status: "ready"` with `balanceSats: 0`.
- [ ] A second device (or a second host install with an empty store) is available for row 8.

## 1. Receive

- [ ] Spark: another Spark wallet pays `engine.spark.receiveAddress(ref)` 2 000 sats. The balance
      rises by exactly 2 000 without a restart; the entry appears in `recent` and `engine.history`.
- [ ] Lightning: `engine.spark.createInvoice(ref, { amountSats: 2 000 })`, paid from an external
      Lightning wallet. Balance rises by exactly 2 000.
- [ ] L1 static deposit: an external bitcoin wallet sends 10 000 sats to
      `engine.spark.depositAddress(ref)`. Within a few minutes of the operator's confirmation
      threshold the UTXO shows in `SparkAccountState.deposits`, then disappears and the balance
      rises by `10 000 − fee`. Record the fee against `depositMaxFee(10 000)`.
- [ ] Send a second, smaller deposit to the same address: it is claimed the same way (the static
      address is reusable).
- [ ] Lock the wallet before a deposit confirms, unlock after: it is still claimed.

## 2. Pay

- [ ] Lightning: pay an external 1 000-sat invoice through `engine.requests.prepare({ method:
      "pay", … })` and `approve`. The prompt shows the invoice amount and payment hash; the fee
      charged is within `maxFeeSats`; the payer wallet shows the preimage.
- [ ] Spark address: pay 1 000 sats to another Spark wallet. Received exactly once.
- [ ] Tap approve twice quickly on one request: exactly one payment.
- [ ] Kill the app right after approving a payment and reopen: the payment shows in flight
      (`SparkAccountState.payments`), then settles; it is never shown failed and never paid twice.

## 3. Zap

- [ ] Zap a note of a Nostr profile whose lightning address is served by a real LNURL server, with
      `engine.zaps.prepare` and a `zap` request. The zap receipt (kind 9735) published by the recipient's server validates with
      `validateZapReceipt` and names the zapped event; the amount matches.

## 4. Cooperative exit

- [ ] `spark-exit` of 5 000 sats, `speed: "SLOW"`. The prompt shows the destination (the group's
      own `btc.bip84` receive address), the amount and the quoted fee. The bitcoin transaction
      confirms paying exactly 5 000 sats to that address; the Spark debit is 5 000 + the quoted
      fee.

## 5. Unilateral exit

Run it through the engine, on an account holding one leaf whose exit is worth its fees: check
`engine.spark.planUnilateralExit(ref)` first — at mainnet fee rates a deep leaf (the regtest
recordings carry 14 transactions per leaf) can cost more than it is worth (`economical: false`).
Fund the group's `btc.bip84` account with one confirmed UTXO of ~20 000 sats for the CPFP fees.

- [ ] Note the plan: transaction count, each effective timelock (split nodes 0, the leaf node and
      the refund carry block locks), `blocksRemaining`, `estimatedFeeSats`.
- [ ] Disconnect the operators (block their hosts) and relaunch: the plan is unchanged — it is
      built from the persisted exit chains only.
- [ ] For each step `SparkAccountState.exits[leafId].status` reports `ready`, prepare
      `{ method: "spark-unilateral-exit", account, leafId }` and approve. The kernel's bitcoin
      prompt shows the CPFP child's fee; the package (`[exit tx, child]`) is accepted by
      `/txs/package` and confirms within a few blocks. Record each child txid and fee.
- [ ] While one package is unconfirmed, raise the fee tier and prepare again: the step is `bump`,
      the replacement child spends the same input and the old one leaves the mempool.
- [ ] Kill the app during a timelock wait and relaunch: the status resumes (`waiting-timelock`
      with the same `readyHeight`), nothing is re-signed.
- [ ] Confirm every package lands before its `deadlineHeight` (after it the operators' watchtower
      may publish the direct variant; a refund variant is still swept, an intermediate one is
      `blocked` and needs the operators).
- [ ] After the refund confirms the step is `sweep`: the kernel's Spark prompt names the sats that
      arrive, the fee cap and the group's own `btc.bip84` receive address; the sweep confirms and
      the status is `done`. Record the total fees and the elapsed blocks.

## 5b. Static-deposit refund

- [ ] Send a deposit below the SSP's claim minimum (or set `depositMaxFee` to 0 for the run) to
      `engine.spark.depositAddress(ref)`; it stays in `SparkAccountState.deposits`.
- [ ] Prepare `{ method: "spark-deposit-refund", account, txid, vout, address }` to an address of
      another wallet: the display and the kernel prompt show the amount that arrives, the fee and
      the destination. Approve twice quickly: one refund transaction.
- [ ] Kill the app right after approving and relaunch: the same refund txid is (re)broadcast, it
      confirms, and the deposit leaves `deposits` once the operator stops listing it.

## 6. Restore on a second device

- [ ] On the second device import the same mnemonic (`wallets.importMnemonic`). The Spark balance
      equals the first device's; `recent` lists the history from rows 1–5.
- [ ] Pay 500 sats from the second device; the first device's balance follows after its next sync.
- [ ] Payment notes, exit-chain records and unilateral-exit progress are per device (engine
      store): confirm the second device rebuilt its exit chains on the first sync
      (`planUnilateralExit` works there too).

## Close

- [ ] Exit the remaining balance cooperatively to a wallet you control and record the final fee.

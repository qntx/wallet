# Polymarket live checklist — collateral, withdraw, redeem, merge

The Polymarket flows `fund.deposit` (pUSD, USDC.e), `fund.withdraw` (pUSD, unwrapped to USDC.e),
`trade.redeem`, `trade.merge` and `relay.reconcile` are proven on a Polygon fork (block 98 198 965,
`packages/wallet-engine/tests/polymarket-fork.test.ts`): the kernel-signed `Batch` executes on the
real `DepositWallet`, collateral adapters, Router, ramps and pUSD contracts. The fork cannot prove
what the Polymarket relayer and CLOB do with those batches. This machine's region is refused by
Polymarket, so the rows below were **not** run. Run them once, from a region Polymarket permits,
before the flows are offered to users, and again after any change to `apps/polymarket/` or to
`@qntx/wallet-chains/src/evm/polymarket-calls.ts`.

Use a fresh wallet holding at most what you are willing to lose (suggested: 30 USDC.e and 1 POL on
Polygon). Record for every row: date, build (`@qntx/wallet-engine` version and commit), the amounts,
the request's rendered prompt (en), the relayer `transactionID`, its final state and the Polygon
transaction hash. Any row that fails stops the run; file the evidence with the row number.

## Setup

- [ ] Host built with a Remote Builder Signing endpoint (`polymarket({ builder })`) and a persistent
      engine store. Eligibility for `polymarket` reads `available`.
- [ ] `apps.enable` for group 0 reaches `enabled`: the deposit wallet is deployed and the 8 trading
      approvals confirmed. Note the deposit wallet address from `account.locate`.

## Collateral

1. [ ] `fund.deposit({ asset: "USDC.e", amount: 20_000_000 })` → `approval-required`; the prompt
       approves exactly 20 USDC.e to `CollateralOnramp 0x93070a84…B8ee`. After it confirms, the second
       call returns `deposit`; its prompt sends 20 USDC.e to pUSD `0xC011…2DFB` and receives 20 pUSD at
       the deposit wallet. After it confirms: owner USDC.e −20, wallet pUSD +20, owner allowance to the
       Onramp 0.
2. [ ] `fund.deposit({ asset: "USDC", … })` answers `unavailable` while `CollateralOnramp.paused(USDC)`
       is true (check `paused` on Polygonscan first; if Polymarket has unpaused it, run row 1 with USDC
       instead and record that).
3. [ ] `fund.withdraw({ asset: "USDC.e", amount: 5_000_000 })`: the prompt shows the batch header, an
       exact 5 pUSD approval to `CollateralOfframp 0x2957…5854` and "receive 5 USDC.e at <owner> (your
       account)". **The relayer accepts the batch** (this is the first unverified fact: the relayer's
       target policy for the Offramp) and it reaches `STATE_CONFIRMED`; outcome `ok`. Owner USDC.e +5,
       wallet pUSD −5, wallet allowance to the Offramp 0.
4. [ ] `fund.withdraw({ amount: 1_000_000 })` (pUSD) confirms; owner pUSD +1.

## Positions

5. [ ] Buy ≥ 5 shares on a short-dated standard CTF market (`version: "v1"`, `negRisk: false`) and
       on a short-dated V2 binary market (`version: "v2"`); wait for both to resolve.
6. [ ] `trade.redeem({ conditionId })` on the CTF market: the prompt names the condition, "CTF",
       the whole outcome 0 and 1 balance, the payout-set-by-resolution line, and — when the wallet had
       no standing approval — `setApprovalForAll(CtfCollateralAdapter 0xAdA1…cE1f, true)` before and
       `false` after. **The relayer accepts the operator bracket and the adapter call.** pUSD credited
       equals `preview.payout`; `isApprovedForAll(wallet, adapter)` is false afterwards.
7. [ ] `trade.redeem` on the V2 market: one `Router.redeem` per non-zero outcome with the shares
       shown; the bracket targets `PositionManager` / `Router 0x1212…2600`. pUSD credited equals
       `preview.payout`.
8. [ ] On a neg-risk CTF market (`negRisk: true`): buy YES and NO (≥ 2 each), then `trade.merge({
       conditionId })`: the prompt merges `min(YES, NO)` into the same pUSD amount through
       `NegRiskCtfCollateralAdapter 0xadA2…eAab`; pUSD credited equals the amount. After resolution,
       redeem any remainder (row 6 again, neg-risk adapter).
9. [ ] In a `close-only` jurisdiction (or with the gateway eligibility forced to `close-only` on a
       staging gateway): redeem and merge are allowed; they are also allowed with `blocked`, since
       exits of the user's own funds are never eligibility-gated.

## Idempotency and restart

10. [ ] Start `fund.withdraw`, approve, and kill the app before the outcome resolves. Relaunch and
        unlock: `relay.reconcile(group)` answers `pending` until the batch lands or its deadline (600 s)
        passes, then `settled` (wallet nonce moved) or `expired` (nonce unchanged) exactly once, then
        `none`. A second `withdraw` while `pending` answers `busy`.
11. [ ] Run `trade.redeem` twice on the same market back to back: the second either answers
        `invalid-input` (nothing left) or, if built before the first landed, carries the same batch
        nonce — only one of the two executes (check the relayer states).

## Record and close

- [ ] Record the relayer's error text for any refusal; if the relayer rejects a target, file it
      against `apps/polymarket/` with the row number — the engine must then not offer that flow.
- [ ] Withdraw the remaining pUSD (row 4) so the test wallet ends empty.

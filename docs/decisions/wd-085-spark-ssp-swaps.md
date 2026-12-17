---
title: Contain unapproved Spark SSP leaf swaps
description: Spark leaf swaps are a named protected-operation exception while their signer-reported input total stays within a fixed kernel budget — a containment control, not an executable-amount bound.
type: decision
owner: qntx/wallet
status: current
reviewed: 2026-12-18
id: WD-085
decided: 2026-12-17
---

## Context

Every Spark outflow is expected to pass protected-operation verification. Leaf swaps are the one
operational exception: `@qntx/spark` performs them inside leaf optimization and before sends when
the wallet does not hold exact leaf denominations. Leaf optimization can run several sequential
swaps, a send can perform one inside its leaf selection, and the leaf shape that causes a swap is
an implementation detail of the tree, not a meaningful action a person can review each time.

The signer boundary fixes who a swap pays, not how much it can move. The SSP identity is bound
when the signer is constructed, the signer rejects mixed SSP and non-SSP receivers in one
package, and it classifies a transfer whose receivers are all that bound SSP as a `swap`. The
receiver of such an outflow is therefore the configured SSP, not a caller-chosen key. Two
signer-visible limits qualify the amount side:

- The reported `totalSats` is the per-leaf maximum of refund-share prevouts the signer recorded
  before the package was signed. A refund share binds only its leaf and refund transaction, and
  the V2 package signature binds only the transfer id and key-tweak package — never
  `leaves_to_send` — so a signed package can be paired with shares recorded later, in another
  session, or evicted from the record. The operators verify whichever jobs are submitted, not the
  shares the signer recorded when it computed `totalSats`.
- Under the pinned `@qntx/spark` 0.5.2, an all-SSP package whose leaves were all marked
  service-authorized — by passing an earlier `signFrost` batch classified `lightning` or `exit` —
  emits no outflow at all, so the kernel check never runs on it. The marker persists for the
  signer's lifetime (the kernel's per-account signer pool lives for the unlock session) and is
  tied to neither the approval's TTL nor its amount. qntx/spark#129 removes the marker; this
  record's pin predates it.

The signer-visible swap record contains only the primary transfer id and its input total. The
SSP's counter-transfer amount and any declared fee are not visible before the primary signature.
Although the current client requests a zero-fee swap and detects a mispriced counter-transfer
after claiming it, that post-claim check is not a preventive authorization control.

## Decision

Spark SSP leaf swaps are a named exception to fresh protected-operation verification within a
fixed kernel budget, applied to signer-classified `swap` outflows.

A `swap` outflow whose reported input total is at most **20 000 sats** may pass without a new
prompt. One above 20 000 sats requires a normal single-use Spark transfer approval whose receiver
is the bound SSP identity and whose approved amount covers the reported input total; without that
approval the signature is refused with `approval-required`.

This is a containment and budget control, adopted for the small-value mainnet-trial scope. It is
**not** an executable-amount bound: the value a signed package can move is not capped at the
reported total (see the residual risk below). The budget is per swap event — not a lifetime,
per-session or rolling cumulative loss limit.

## What the check still prevents

- **Honest-caller overshoot.** Honest flows sign refund shares with the leaf's real prevout, so
  the reported total is honest and the budget catches engine bugs, leaf-selection errors and
  naive hosts.
- **Single-call abuse.** A caller that simply submits its real jobs gets an honest outflow and
  the budget enforces. Every known bypass needs deliberate sequencing — knowing the internals and
  choreographing several calls — rather than one API call.
- **Honest wallet versus misbehaving SSP**, the primary trial-scope threat. When the caller is
  honest the recorded prevouts are real, so an SSP that misprices or short-changes an unapproved
  swap can take at most 20 000 sats of input value per swap before approval is required.

## Residual risk (accepted, tracked)

A deliberately sequencing caller can move more than the budgeted figure. The proven chains:

- **Service-authorized suppression (pinned 0.5.2 only).** A caller holding any lightning approval
  submits an HTLC refund job claiming a 1-sat prevout for a high-value leaf — the lightning
  budget is checked against caller-claimed batch prevouts — and the leaf's pubkey enters
  `serviceAuthorized`. A later full-value SSP transfer of that leaf then signs with no `swap`
  event and no bound, even after the approval expires. Demonstrated at this head: a 1 000 000-sat
  SSP transfer signed with zero authorization calls (qntx/wallet#617 independent review F1;
  PoC `poc-service-authorized`). Reachable non-adversarially too: leaves marked by a real
  lightning or exit attempt that did not complete are later swappable at full value without the
  over-bound check.
- **Share re-pairing (protocol-level; survives qntx/spark#129).** The V2 package signature does
  not bind the refund jobs, so an authorized low-value package signature pairs with a high-value
  share. Three demonstrated variants (qntx/spark#129 independent review F1, PoCs A/B/C): a
  same-session share minted after the package — a second pending `prepareTransfer` of the same
  leaf to the SSP re-whitelists an SSP-paying refund and needs no authorization; a share minted
  by an earlier signer instance; and FIFO eviction, where 4 096 later recorded keys drop the
  leaf's high-value record so a 1-sat share yields `totalSats = 1`.
- **Same mechanism on plain `transfer` outflows.** An approved "1 sat to R" transfer can likewise
  execute at full leaf value to R, because the approved amount is signer-derived the same way.
  The residual is not swap-specific; this record's exception stays scoped to swaps, and the
  evidence-layer remediation below covers both.
- **Repetition.** The budget is per swap event, so repeated in-bound swaps repeat the exposure.
- **Unverified assumption.** Neither review tested whether operators accept a re-paired package
  (same transfer id and key-tweak package, different `leaves_to_send`) against a live SO. The
  gap's exploitability rests on that acceptance; the docs amendment is warranted either way.

The recorded figure's authenticity itself relies on the operators rejecting a refund share whose
prevout understates the real leaf value — the taproot sighash commits the prevout amount. An
understated share can poison the record but cannot execute. Ordinary transfer approvals already
rely on the same assumption; the signer does not authenticate the amount by itself.

## Planned remediation

1. **Kernel leaf-set pairing** — prerequisite for bumping `@qntx/spark` to any post-#129 release,
   where lightning sends and cooperative exits emit a second `swap` event at full input value and
   would otherwise fail the over-bound branch. A `swap` whose prepared leaf set is covered by a
   live lightning/exit approval's spent-leaf set is charged to that approval instead of needing a
   separate SSP approval.
2. **Kernel evidence layer** — a persisted per-leaf max-prevout record keyed by signing pubkey,
   a consumed-leaf gate on `spark.signFrost` after package signing, and the swap budget computed
   from kernel records rather than `outflow.totalSats`. This turns the figure into a real bound
   within one vault's lifetime. Remaining residuals: shares signed on another device or before a
   vault reset, and inflation DoS (garbage high prevouts can only raise records, wedging a leaf
   into always-approval).
3. **Upstream payload binding** — engage `buildonspark/spark` to bind `leaves_to_send` (or a
   `TransferManifest`) into the signed payload for `start_transfer_v2` and
   `initiate_swap_primary_transfer`; manifest-bound payloads already ship for preimage swaps.
   File and track the issue; this closes the gap at the protocol layer.

## Consequences

- Honest zero-fee leaf optimization and pre-send leaf reshaping within 20 000 sats keep their
  current no-prompt behavior.
- A misbehaving SSP facing an honest caller can misprice or short-change an unapproved swap by at
  most 20 000 sats of input value per swap before normal approval is required; a caller
  exploiting the residual paths above is not capped by this control.
- The current engine does not pre-approve SSP transfers. An automatic swap over 20 000 sats
  therefore fails closed unless a host deliberately obtains the matching SSP transfer approval.
- A cumulative invariant is not claimed. The kernel cannot securely credit inbound
  counter-transfers against outbound swaps at the current signer boundary: the inbound transfer
  id, sender and amount are not signer-visible as one authenticated bundle, and treating every
  later claim or renewal as repayment would let fabricated or unrelated self-payments reset the
  exposure.
- The existing post-claim validation in `@qntx/spark` remains detective evidence of mispricing.
  It is not a substitute for the kernel check.

## Alternatives

- **Prompt for every swap.** Rejected. Leaf optimization can run several swaps in one operation,
  and pre-send swaps arise inside a payment after its leaf selection. The person cannot usefully
  review leaf-denomination transformations, so the prompt would be repetitive and blind rather
  than protective. After the post-#129 pin every lightning send and coop exit would also emit a
  `swap` event; leaf-set pairing covers those under the service approval the user already gave.
- **Leave swaps unbounded.** Rejected. It would let a misbehaving SSP take the whole input of any
  swap without a protected-operation decision. The containment value above is real even though
  the bound is not.
- **Fail closed on every swap.** Rejected as the primary path. Under the post-#129 signer it
  makes every lightning pay and coop exit above 20 000 sats fail without pairing work that is
  needed anyway, and in-bound standalone prompts would be blind and false-assuring. It remains
  the fallback if the evidence layer is rejected as too complex.
- **A session-key allowance.** Rejected for this flow. A session approval cannot express the
  later leaf shape, and the signer-visible swap carries no target amounts or fee field against
  which a session limit could be verified.
- **Cumulative accounting at the kernel.** Rejected at the current protocol boundary for the
  correlation reason in the consequences. Durable cumulative accounting needs the payload binding
  tracked under remediation, or equivalent signer-visible evidence.
- **Wait for the upstream amount binding before shipping any check.** Rejected. The check is
  strictly better than the base's unconditional pass as containment; upstream binding is tracked
  as a follow-up rather than a blocker.

## Evidence

- `packages/wallet-kernel/src/modules/spark/index.ts` implements the check as
  `SPARK_SWAP_UNAPPROVED_MAX_SATS` and matches over-bound swaps only against a transfer approval
  to the network's bound SSP identity.
- `packages/wallet-kernel/tests/spark-approval.test.ts` proves the within-bound no-prompt path,
  the over-bound approval requirement, aggregate multi-leaf accounting, single-use approval
  consumption, receiver and amount mismatch refusals, mispriced-refund accounting, package-tamper
  refusal, and unchanged send approval behavior after a pre-send swap.
- `qntx/spark` `packages/spark/src/signer/outflow.ts` derives the `swap` outflow inside the
  signer, uses the maximum signed prevout amount per leaf, rejects mixed SSP/non-SSP receivers,
  and binds the receiver classification to the SSP identity configured at signer construction.
- `qntx/spark` `packages/spark/src/core/hashing/statements.ts` computes the V2 package digest
  from the transfer id and key-tweak package only; `proto/spark/spark.proto` shows refund jobs
  outside the digest and `UserSignedTxSigningJob` carrying no transfer binding.
- `qntx/spark` `packages/spark/src/transfer/swap.ts` requests fee `0` but validates the SSP fee,
  claimed total and target coverage only after the counter-transfer is claimed.
- `docs/spark-mainnet-trial.md` scopes Spark mainnet use to a small-value trial and suggests a
  wallet holding at most 20 000 sats. No protocol constant exists for this kernel budget; the
  trial wallet ceiling is the smallest documented product value that covers the largest input
  total the trial is willing to put at risk in one swap.
- Independent reviews recording the residual: qntx/wallet#617 review (F1 suppression bypass,
  F2 caller-claimed lightning prevouts, N1 amount-authenticity assumption; PoC
  `poc-service-authorized` run at this head) and qntx/spark#129 review (F1 re-pairing gap,
  PoCs A/B/C; delta review at `bb5d979`).

## History

- 2026-12-17: Decided and implemented in the wallet kernel.
- 2026-12-18: Amended after independent review (reviewer-required option (a)): restated as a
  containment control over signer-classified `swap` outflows rather than an executable-amount
  bound; recorded the service-authorized suppression and share re-pairing residuals, the
  `transfer`-outflow generalization and the planned remediation.

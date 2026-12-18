---
title: Contain unapproved Spark SSP leaf swaps
description: Spark leaf swaps are a named protected-operation exception while their kernel-recorded input total stays within a fixed budget — a real executable-amount bound within one vault's lifetime.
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
fixed kernel budget, applied to the kernel's own leaf-set accounting rather than the
signer-reported `swap` outflow.

The kernel persists a `spark-leaf` vault record per signing public key: the largest prevout any
issued share claimed (`max`) and whether a signed transfer package consumed the leaf. At
`spark.signIdentity` for a `transfer-package`, the kernel computes the package total as Σ `max`
over the leaf set recorded at `spark.prepareTransfer` — `outflow.totalSats` is never consulted.
An all-SSP leaf set whose kernel total is at most **20 000 sats** may pass without a new prompt;
one above it needs either a service approval that already charged those exact leaves (lightning
or coop exit — the pairing that keeps post-#129 service flows working) or a normal single-use
transfer approval to the bound SSP identity covering the kernel total. Service pairing is
cumulative per approval: a package pairs only while Σ `max` over every leaf ever charged to the
approval — not only the package's own leaves — stays within its budget, so splitting the outflow
across packages cannot multiply what one approval routes. The paired approval and its cumulative
bound are re-checked inside the consume commit's CAS retry, closing the cross-instance window
the same way as the per-package bound. Otherwise the signature
is refused with `approval-required`. Once a leaf is consumed, a later `spark.signFrost` for it
may claim at most the `max` recorded at consumption: a valid share carries the leaf's real
value, which is exactly what the package's authorization already accounted for, so a higher
claim is always the re-pairing path. An honest resend or renewal re-signs the same prevout and
passes. Both checks re-run against the committed image inside the evidence commit's CAS retry,
so a concurrent kernel instance cannot slip a share or a package total past a stale gate.

Within one vault's lifetime this **is** an executable-amount bound: every valid share records
its true leaf value (operators reject understated shares — verified live, probe E4), records
are durable and unbounded, and a consumed leaf cannot be re-signed into a different receiver
above what its consuming package was authorized for. Cross-device and vault-reset shares
remain invisible to the table — that residual is accepted below. The budget is per swap
event — not a lifetime, per-session or rolling cumulative loss limit.

## What the check still prevents

- **Honest-caller overshoot.** Honest flows sign refund shares with the leaf's real prevout, so
  the recorded total is honest and the budget catches engine bugs, leaf-selection errors and
  naive hosts.
- **Single-call abuse.** A caller that simply submits its real jobs gets an honest total and
  the budget enforces.
- **Honest wallet versus misbehaving SSP**, the primary trial-scope threat. An SSP that
  misprices or short-changes an unapproved swap can take at most 20 000 sats of input value per
  swap before approval is required — except leaves already charged to an earlier lightning or
  exit approval, whose exposure is bounded cumulatively by that approval's own budget across
  every package paired to it, then falls back to the same per-swap ceiling once the budget is
  spent (the Repetition residual below).
- **Deliberate re-pairing.** The proven chains below now fail closed: the recorded table and
  the consumed-leaf gate hold across sessions and do not depend on signer-internal bookkeeping.

## Residual risk (accepted, tracked)

The chains proven by the independent reviews and confirmed live (re-pairing accepted by SOs —
probe E1/E2/E5) are closed at the kernel within one vault's lifetime:

- **Service-authorized suppression (pinned 0.5.2) — closed.** Demonstrated at `59a405d9`: a
  1 000 000-sat SSP transfer signed with zero authorization calls (qntx/wallet#617 independent
  review F1; PoC `poc-service-authorized`). The kernel now gates every `transfer-package`
  signature on its own persisted leaf set before the signer runs, so a suppressed `swap` event
  can no longer skip the check; leaves a real service approval charged are paired to that
  approval's cumulative budget instead of passing unbounded.
- **Pairing budget reuse — closed.** The delta reviewer's D4 probe showed per-package pairing
  letting one 30 500-sat approval route 90 000 sats to the SSP in three packages. Pairing now
  bounds the cumulative recorded value of every leaf charged to the approval — a charged leaf
  reserves its recorded `max` against the budget whether or not a package ever carries it, and
  a caller-claimed low charge re-prices the moment a real share raises the record. Retries and
  renewals re-pair freely (the charged set is unchanged); the approval's 60 s TTL bounds the
  window, and lock disposes the in-memory approval.
- **Share re-pairing PoCs A/B/C — closed.** A second pending `prepareTransfer` of a consumed
  leaf (A) hits the consumed-leaf claim bound; a share minted by an earlier signer instance (B)
  is bounded because `spark-leaf` records persist in the vault; FIFO eviction (C) is defeated
  because the kernel table is durable and has no size cap. Kernel-level regression tests replay
  each chain in `spark-approval.test.ts`.
- **Same mechanism on plain `transfer` outflows — closed the same way.** The pre-sign gate
  computes per-receiver totals from recorded maxima for every leaf set, not only all-SSP ones,
  so an approved "1 sat to R" can no longer carry a leaf whose recorded value exceeds it.
- **Cross-device / vault reset — open.** Records live in the vault image; a share signed on
  another device, or signed before a vault reset, is invisible to this table. Within the
  nonce-retention window an attacker controlling hosts on two devices sharing one account can
  still re-pair. Full closure needs the upstream payload binding below.
- **Wallet delete + re-import — open.** The record ids key on `walletId`, which is
  seed-deterministic: deleting the wallet and re-importing the same mnemonic recreates the
  account under the same id while `walletDeleteOps` removed the leaf records, so the table
  starts empty and consumed leaves mint fresh shares until their packages re-sign. A card
  import keeps the same wallet alive and is exempt — the records survive it by design.
- **Inflation DoS — open, safe direction.** Garbage-high prevouts permanently raise records;
  an attacker can wedge a leaf into always-requiring-approval but cannot widen what it moves.
- **Repetition — open.** The 20 000-sat budget is per swap event; repeated in-bound swaps
  repeat the exposure by design. A `transfer` approval does not pin the destination for
  in-bound values either: a leaf a 15 000-sat approved transfer consumed can still route to
  the SSP under the unapproved ceiling — containment covers it, the approval's receiver does
  not.
- **Charged-but-unused leaves reserve budget — accepted cost.** The cumulative pairing bound
  counts every leaf charged to a service approval at its recorded value, consumed or not. A
  send whose charged leaves go unused (the package was never signed, the SO rejected it)
  still holds them against the budget until the approval expires — fail-closed; the host
  re-approves rather than the kernel reasoning about refunds.
- **E6b griefing — open, separate finding.** The live probe also showed a package accepted
  whose receiver cannot decrypt the key-tweak cipher (unclaimable leaf). Orthogonal to this
  bound; tracked upstream.

The recorded figure's authenticity relies on the operators rejecting a refund share whose
prevout understates the real leaf value — the taproot sighash commits the prevout amount, and
the live probe confirmed rejection (`InvalidSignatureShare`, E4). An understated share can
poison the record but cannot execute. Ordinary transfer approvals already rely on the same
assumption; the signer does not authenticate the amount by itself.

## Remediation status

1. **Kernel leaf-set pairing — landed, cumulative.** A `swap` package whose leaf set ⊆ a live
   lightning/exit approval's charged-leaf set is covered by that approval while the cumulative
   recorded value charged to it — Σ `max` over every charged leaf, re-priced as real shares
   land — stays within its budget, re-checked on the committed image inside the consume CAS.
   No separate SSP approval needed, and no per-package multiplication of the budget. This
   keeps every lightning send and coop exit working when the pin moves to a post-#129 signer
   that emits the second `swap` event at full input value.
2. **Kernel evidence layer — landed.** `packages/wallet-kernel/src/modules/spark/evidence.ts`
   persists `spark-leaf` records (`max` + `consumed`) per signing pubkey; `spark.signFrost`
   raises `max` after every issued share and refuses a consumed leaf's claim above the `max`
   recorded at consumption; `spark.signIdentity` gates every transfer package on the kernel
   leaf set and marks its leaves consumed after a successful signature. Requests run
   sequentially within one kernel instance, and the gate and marks re-run on the committed
   image inside the evidence commit's CAS retry, so no share can interleave between a
   package's authorization and its consumption marking.
3. **Upstream payload binding — open.** Engage `buildonspark/spark` to bind `leaves_to_send`
   (or a `TransferManifest`) into the signed payload for `start_transfer_v2` and
   `initiate_swap_primary_transfer`; manifest-bound payloads already ship for preimage swaps.
   File and track the issue; this closes the cross-device residual at the protocol layer.

## Consequences

- Honest zero-fee leaf optimization and pre-send leaf reshaping within 20 000 sats keep their
  current no-prompt behavior.
- A misbehaving SSP facing an honest caller can misprice or short-change an unapproved swap by at
  most 20 000 sats of input value per swap before normal approval is required — a real bound
  within the vault's lifetime now, not only a reported figure. The remaining uncapped callers
  are cross-device and post-vault-reset, both needing shares this vault never saw.
- The current engine does not pre-approve SSP transfers. An automatic swap over 20 000 sats
  therefore fails closed unless a host deliberately obtains the matching SSP transfer approval,
  or a service approval already charged that exact leaf set.
- `spark-leaf` records grow monotonically and are never evicted; a corrupted or tampered record
  fails the vault's header/body validation and marks the vault corrupted like any other owned
  record.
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

- `packages/wallet-kernel/src/modules/spark/evidence.ts` implements the persisted `spark-leaf`
  record layer (`max` + `consumed`, sealed bodies, strict public headers, monotone merges).
- `packages/wallet-kernel/src/modules/spark/index.ts` wires the gates: `SPARK_SWAP_UNAPPROVED_MAX_SATS`,
  the `spark.signFrost` consumed-leaf and max-recording path, the `spark.signIdentity`
  transfer-package gate, the `spark.prepareTransfer` leaf-set registry, and service-approval
  pairing inside `authorize`.
- `packages/wallet-kernel/tests/spark-approval.test.ts` proves the within-bound no-prompt path,
  the over-bound approval requirement, aggregate multi-leaf accounting, single-use approval
  consumption, receiver and amount mismatch refusals, mispriced-refund accounting, package-tamper
  refusal, unchanged send approval behavior after a pre-send swap, and the new evidence-layer
  suite: same-session re-pair refused (PoC A), cross-session re-pair refused after signer-pool
  reset (PoC B), swap-primary blocking, unprepared-package fail-closed, service-approval pairing
  for lightning and coop exit, and pairing refusal for leaves outside the charged set.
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
  `poc-service-authorized` run at `59a405d9`) and qntx/spark#129 review (F1 re-pairing gap,
  PoCs A/B/C; delta review at `bb5d979`).
- Live re-pairing probe on the local SO stack (verdict: accepted — E1/E2/E5, including
  cross-session and swap-primary; understated share rejected at FROST aggregation — E4; E6b
  griefing finding): `spark-repair-live-test` report in the review workspace.

## History

- 2026-12-17: Decided and implemented in the wallet kernel.
- 2026-12-18: Amended after independent review (reviewer-required option (a)): restated as a
  containment control over signer-classified `swap` outflows rather than an executable-amount
  bound; recorded the service-authorized suppression and share re-pairing residuals, the
  `transfer`-outflow generalization and the planned remediation.
- 2026-12-18: Evidence layer landed (kernel-local, no `@qntx/spark` change): persisted
  `spark-leaf` records, the consumed-leaf share gate, per-package leaf-set pairing to service
  approvals, and the swap total computed from kernel records. The live re-pairing probe
  confirmed operator acceptance (E1/E2/E5), so the closed chains were real gaps, not theory.
  The bound is restated as real within one vault's lifetime; cross-device/vault-reset remains
  the accepted residual pending upstream payload binding.
- 2026-12-18: Hardened after a second independent review (qntx/wallet#618). The consumed-leaf
  gate moved from the stale recorded `max` to the incoming claim: a share on a consumed leaf
  may claim at most the `max` recorded at consumption — closing the understate-then-real
  bypass that let a 1-sat-claim record launder a 100 000-sat re-sign — while keeping honest
  resends (same prevout) working. The gate and the package bound re-run inside the evidence
  commit's CAS retry against the reloaded image, closing the cross-instance window; the
  consume commit materializes its key list so a conflict retry cannot skip the marks; and
  wallet delete + re-import is named as a table-reset residual.
- 2026-12-18: Hardened again after the delta review (qntx/wallet#618). Service pairing is now
  cumulative per approval — Σ recorded `max` over every leaf ever charged to the approval
  must fit its budget, re-checked inside the consume CAS — closing the N-package reuse probe
  (90 000 sats under one 30 500-sat approval). `spark.prepareTransfer` rejects leaf sets
  whose entries resolve to one signing key, so kernel and SO leaf-set accounting can no
  longer disagree.

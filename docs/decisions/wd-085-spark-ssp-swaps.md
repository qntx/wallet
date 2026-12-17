---
title: Bound unapproved Spark SSP leaf swaps
description: Spark leaf swaps are a named protected-operation exception only while their worst-case value shortfall stays within a fixed kernel bound.
type: decision
owner: qntx/wallet
status: current
reviewed: 2026-12-17
id: WD-085
decided: 2026-12-17
---

## Context

Every Spark outflow is expected to pass protected-operation verification. Leaf swaps are the one
operational exception: `@qntx/spark` performs them inside leaf optimization and before sends when
the wallet does not hold exact leaf denominations. Leaf optimization can run several sequential
swaps, a send can perform one inside its leaf selection, and the leaf shape that causes a swap is
an implementation detail of the tree, not a meaningful action a person can review each time.

The signer boundary still gives a hard guarantee. The SSP identity is bound when the signer is
constructed. The signer derives every outflow itself, rejects mixed SSP and non-SSP receivers in
one package, and classifies a transfer whose receivers are all that bound SSP as a `swap`. The
receiver of such an outflow is therefore the configured SSP, not a caller-chosen key.

The signer-visible swap record contains only the primary transfer id and its input total. The
SSP's counter-transfer amount and any declared fee are not visible before the primary signature.
Although the current client requests a zero-fee swap and detects a mispriced counter-transfer
after claiming it, that post-claim check is not a preventive authorization control. At signing
time the worst-case value shortfall is consequently the whole input total.

## Decision

Spark SSP leaf swaps are a named exception to fresh protected-operation verification only within
a fixed kernel bound.

The kernel treats the signer-derived swap input total as the worst-case value shortfall. A swap
whose input total is at most **20 000 sats** may pass without a new prompt. A swap whose input
total is above 20 000 sats requires a normal single-use Spark transfer approval whose receiver is
the bound SSP identity and whose approved amount covers the whole input total; without that
approval the signature is refused with `approval-required`.

The bound is per swap. It is not a lifetime, per-session or rolling cumulative loss limit.

## Consequences

- Honest zero-fee leaf optimization and pre-send leaf reshaping within 20 000 sats keep their
  current no-prompt behavior.
- A misbehaving SSP can misprice or short-change an unapproved swap by at most 20 000 sats of
  input value per swap before normal approval is required. Because the bound is per swap, repeated
  swaps can repeat that exposure; this record does not hide that residual risk.
- The current engine does not pre-approve SSP transfers. An automatic swap over 20 000 sats
  therefore fails closed unless a host deliberately obtains the matching SSP transfer approval.
- A cumulative invariant is not claimed. The kernel cannot securely credit inbound
  counter-transfers against outbound swaps at the current signer boundary: the inbound transfer id,
  sender and amount are not signer-visible as one authenticated bundle, and treating every later
  claim or renewal as repayment would let fabricated or unrelated self-payments reset the exposure.
- The existing post-claim validation in `@qntx/spark` remains detective evidence of mispricing.
  It is not a substitute for the kernel bound.

## Alternatives

- **Prompt for every swap.** Rejected. Leaf optimization can run several swaps in one operation,
  and pre-send swaps arise inside a payment after its leaf selection. The person cannot usefully
  review leaf-denomination transformations, so the prompt would be repetitive and blind rather
  than protective.
- **Leave swaps unbounded.** Rejected. It would let a misbehaving SSP take the whole input of any
  swap without a protected-operation decision.
- **A session-key allowance.** Rejected for this flow. A session approval cannot express the later
  leaf shape, and the signer-visible swap carries no target amounts or fee field against which a
  session limit could be verified.
- **Cumulative accounting at the kernel.** Rejected at the current protocol boundary for the
  correlation reason in the consequences. Durable cumulative accounting needs protocol evidence
  that binds the primary transfer, the SSP counter-transfer and its amount before the kernel
  signs, or equivalent signer-visible evidence.

## Evidence

- `packages/wallet-kernel/src/modules/spark/index.ts` implements the bound as
  `SPARK_SWAP_UNAPPROVED_MAX_SATS` and matches over-bound swaps only against a transfer approval
  to the network's bound SSP identity.
- `packages/wallet-kernel/tests/spark-approval.test.ts` proves the within-bound no-prompt path,
  the over-bound approval requirement, aggregate multi-leaf accounting, single-use approval
  consumption, receiver and amount mismatch refusals, mispriced-refund accounting, package-tamper
  refusal, and unchanged send approval behavior after a pre-send swap.
- `qntx/spark` `packages/spark/src/signer/outflow.ts` derives the `swap` outflow inside the signer,
  uses the maximum signed prevout amount per leaf, rejects mixed SSP/non-SSP receivers, and binds
  the receiver classification to the SSP identity configured at signer construction.
- `qntx/spark` `packages/spark/src/transfer/swap.ts` requests fee `0` but validates the SSP fee,
  claimed total and target coverage only after the counter-transfer is claimed.
- `docs/spark-mainnet-trial.md` scopes Spark mainnet use to a small-value trial and suggests a
  wallet holding at most 20 000 sats. No protocol constant exists for this kernel bound; the
  trial wallet ceiling is the smallest documented product value that covers the largest input
  total the trial is willing to put at risk in one swap.

## History

- 2026-12-17: Decided and implemented in the wallet kernel.

import type { IRequestTransport } from "@nktkas/hyperliquid";

import { WalletError } from "@qntx/wallet";
import type { Wallet } from "@qntx/wallet";
import type { HyperliquidL1Action, HyperliquidNetwork } from "@qntx/wallet/protocol";
import { sessions } from "@qntx/wallet/sessions";

import type { AppStorage, SetTimer } from "../spi.ts";
import type { HyperliquidAgent, HyperliquidAgentRegistry, HyperliquidGroup } from "./agents.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError, SESSION_ERRORS } from "./errors.ts";
import { HyperliquidRecoveryKind, checkSession, createLedger, keyOf, prepare } from "./ledger.ts";
import type { Ledger, Leg, Scope } from "./ledger.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import { createRecovery } from "./recovery.ts";
import type { HyperliquidRecovery, Recovery } from "./recovery.ts";
import {
  acknowledged,
  agentRejection,
  cancelStatusOutcome,
  orderStatusOutcome,
  rejection,
  singleStatus,
  statusesOf,
} from "./responses.ts";
import type {
  HyperliquidActionOutcome,
  HyperliquidCancelOutcome,
  HyperliquidOrderOutcome,
} from "./responses.ts";

export type {
  HyperliquidActionOutcome,
  HyperliquidCancelOutcome,
  HyperliquidOrderOutcome,
  HyperliquidOutcomeCorrection,
  HyperliquidRejectReason,
} from "./responses.ts";

type Submission = Scope & {
  readonly agent: HyperliquidAgent;
  readonly originalTimes?: ReadonlyArray<number | undefined>;
};
type Dispatch<T> = (scope: Submission, action: HyperliquidL1Action) => Promise<T>;
export type HyperliquidExchange = Pick<Recovery, "sighted" | "corrections" | "reset" | "close"> & {
  readonly begin: (group: HyperliquidGroup) => Submission;
  readonly order: Dispatch<ReadonlyArray<HyperliquidOrderOutcome>>;
  readonly cancel: Dispatch<ReadonlyArray<HyperliquidCancelOutcome>>;
  readonly action: Dispatch<HyperliquidActionOutcome>;
  readonly recover: (group: HyperliquidGroup) => Promise<ReadonlyArray<HyperliquidRecovery>>;
};

async function settle(ledger: Ledger, done: ReadonlySet<string>): Promise<boolean> {
  if (done.size === 0) {
    return true;
  }
  try {
    const snapshot = await ledger.read();
    const pending = snapshot.legs.filter((row) => !done.has(keyOf(row)));
    return pending.length + done.size === snapshot.legs.length && (await snapshot.replace(pending));
  } catch {
    // Dispatch already happened. A failed cleanup leaves the durable identities recoverable.
    return false;
  }
}

export function createHyperliquidExchange(options: {
  readonly wallet: Wallet;
  readonly transport: IRequestTransport;
  readonly clock: HyperliquidClock;
  readonly markets: HyperliquidMarkets;
  readonly registry: HyperliquidAgentRegistry;
  readonly network: HyperliquidNetwork;
  readonly storage: AppStorage | undefined;
  readonly random: (length: number) => Uint8Array;
  readonly coin: (asset: number) => string;
  readonly now: () => number;
  readonly setTimer: SetTimer;
}): HyperliquidExchange {
  const recovery = createRecovery(options);
  let session = new AbortController();
  let unsubscribe: (() => void) | undefined;
  const reset = () => {
    session.abort();
    recovery.reset();
    unsubscribe?.();
    unsubscribe = undefined;
  };
  let closed = false;
  const current = () => {
    const locked = () => options.wallet.getSnapshot().vault.status !== "unlocked";
    if (closed || locked()) {
      throw new HyperliquidError("unlock-required", "vault locked");
    }
    if (session.signal.aborted) {
      session = new AbortController();
    }
    unsubscribe ??= options.wallet.subscribe(() => {
      if (locked()) {
        reset();
      }
    });
    return session.signal;
  };
  const begin = ({ walletId, groupIndex }: HyperliquidGroup): Submission => {
    const signal = current();
    const group = { walletId, groupIndex };
    const agent = options.registry.require(group);
    return { group, agent, master: agent.owner, signal };
  };
  const check = (scope: Submission) => {
    checkSession(scope.signal);
    const { agent } = begin(scope.group);
    if (agent.owner !== scope.master || agent.address !== scope.agent.address) {
      throw new HyperliquidError("not-enabled", "trading agent changed");
    }
  };

  const sign = async (
    agent: HyperliquidAgent,
    action: HyperliquidL1Action,
    nonce: number,
    expiresAfter: number,
  ): Promise<{ readonly r: string; readonly s: string; readonly v: number }> => {
    let signature: Uint8Array;
    try {
      signature = await sessions(options.wallet).sign({
        scheme: "hyperliquid-l1-agent",
        address: agent.address,
        params: { action, nonce, expiresAfter },
      });
    } catch (error) {
      if (error instanceof WalletError) {
        if (
          error.code === "not-found" ||
          (error.code === "invalid-input" && options.now() >= agent.validUntil)
        ) {
          options.registry.markRejected(agent.address);
          throw new HyperliquidError("reauthorization-required", "the agent is gone", error);
        }
        /* `invalid-input` while the agent still looks valid is a nonce-window or malformed-action
           rejection — a clock fault or a builder bug, never an agent fault worth latching. */
        if (error.code === "invalid-input") {
          throw new HyperliquidError("invalid-input", "kernel rejected", error);
        }
        /* `approval-required` means the lock cleared the opened mark — the host re-approves
           with `reopen`, never by re-enabling. */
        const mapped = SESSION_ERRORS[error.code];
        if (mapped) {
          throw new HyperliquidError(mapped[0], mapped[1], error);
        }
      }
      throw new HyperliquidError("unavailable", "the wallet failed to sign", error);
    }
    if (signature.length !== 65) {
      throw new HyperliquidError("unavailable", "the kernel returned a malformed signature");
    }
    const hex = Array.from(signature, (b) => b.toString(16).padStart(2, "0")).join("");
    // r‖s‖v with v already 27/28 — Signature.toBytes emits 27 + yParity (evm/sign.ts:40).
    return { r: `0x${hex.slice(0, 64)}`, s: `0x${hex.slice(64, 128)}`, v: signature[64] ?? 27 };
  };
  const execute = async (scope: Submission, action: HyperliquidL1Action) => {
    check(scope);
    if (options.clock.skew() === undefined) {
      await options.markets.mids();
    }
    options.clock.assertSkew();
    const { agent, signal } = scope;
    const nonce = options.clock.nextNonce(agent.address);
    const submitted = options.now();
    const expiresAfter = submitted + 15_000;
    const tracked =
      action.type === "order" ||
      action.type === "modify" ||
      action.type === "batchModify" ||
      action.type === "cancel";
    const ledger = tracked ? createLedger(options.storage, options.network, scope) : undefined;
    const plan =
      ledger &&
      (await prepare(ledger, action, {
        coin: options.coin,
        random: options.random,
        nonce,
        submitted,
        deadline: expiresAfter,
        originalTimes: scope.originalTimes,
      }));
    check(scope);
    const signature = await sign(agent, action, nonce, expiresAfter);
    check(scope);
    await plan?.commit();
    check(scope);
    const legs = plan?.added ?? [];
    const finish = async (
      answers: ReadonlyArray<
        HyperliquidOrderOutcome | HyperliquidCancelOutcome | HyperliquidActionOutcome
      >,
    ): Promise<boolean> => {
      if (!ledger || signal.aborted) {
        return !signal.aborted;
      }
      const done = new Set(legs.filter((leg) => answers[leg.leg]?.kind !== "unknown").map(keyOf));
      const settled = await settle(ledger, done);
      for (const leg of legs) {
        if (answers.length > 0 && (!settled || !done.has(keyOf(leg)))) {
          recovery.observe(scope, ledger, leg);
        }
      }
      return settled;
    };
    let body: unknown;
    try {
      body = await options.transport.request(
        "exchange",
        { action, nonce, signature, expiresAfter },
        signal,
      );
    } catch (error) {
      if (!(error instanceof HyperliquidError)) {
        throw error;
      }
      // Even a timeout can have committed. Only a venue read may resolve the missing statuses.
    }
    const message = rejection(body);
    if (message !== undefined) {
      await finish([]);
      if (agentRejection(message, agent.address)) {
        if (!signal.aborted) {
          options.registry.markRejected(agent.address);
        }
        throw new HyperliquidError("reauthorization-required", message);
      }
      throw new HyperliquidError("rejected", message);
    }
    return { legs, body, finish };
  };

  const order = async (
    scope: Submission,
    action: HyperliquidL1Action,
  ): Promise<ReadonlyArray<HyperliquidOrderOutcome>> => {
    const { body, legs, finish } = await execute(scope, action);
    const entries = statusesOf(body, legs.length, "order");
    const answer = async (leg: Leg): Promise<HyperliquidOrderOutcome> => {
      if (leg.kind === HyperliquidRecoveryKind.Cancel) {
        throw new HyperliquidError("invalid-input", "not an order");
      }
      const direct = orderStatusOutcome(entries?.[leg.leg], leg);
      if (direct) {
        return direct;
      }
      return leg.kind === HyperliquidRecoveryKind.Place
        ? recovery.immediate(scope, leg)
        : { kind: "unknown", cloid: leg.cloid };
    };
    const answers = await Promise.all(legs.map(answer));
    return (await finish(answers))
      ? answers
      : answers.map(({ cloid }) => ({ kind: "unknown", cloid }));
  };
  return {
    begin,
    order,
    cancel: async (
      scope: Submission,
      action: HyperliquidL1Action,
    ): Promise<ReadonlyArray<HyperliquidCancelOutcome>> => {
      const { body, finish } = await execute(scope, action);
      const count =
        action.type === "cancel" || action.type === "cancelByCloid" ? action.cancels.length : 0;
      const entries = statusesOf(body, count, "cancel");
      const answers = Array.from({ length: count }, (_, index) =>
        cancelStatusOutcome(entries?.[index]),
      );
      return (await finish(answers)) ? answers : answers.map(() => ({ kind: "unknown" }));
    },
    action: async (
      scope: Submission,
      action: HyperliquidL1Action,
    ): Promise<HyperliquidActionOutcome> => {
      const { body, finish } = await execute(scope, action);
      if (action.type === "modify") {
        const answer: HyperliquidActionOutcome = { kind: acknowledged(body) ? "ok" : "unknown" };
        return (await finish([answer])) ? answer : { kind: "unknown" };
      }
      return singleStatus(body) ?? { kind: "ok" };
    },
    recover: async ({ walletId, groupIndex }: HyperliquidGroup) => {
      const signal = current();
      const group = { walletId, groupIndex };
      const master = await options.registry.owner(group);
      const scope = { group, master, signal };
      return recovery.recover(scope, createLedger(options.storage, options.network, scope));
    },
    corrections: recovery.corrections,
    sighted: recovery.sighted,
    reset,
    close: () => {
      closed = true;
      reset();
      recovery.close();
    },
  };
}

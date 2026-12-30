import type { IRequestTransport } from "@nktkas/hyperliquid";

import type { SetTimer } from "../spi.ts";
import { MAX_SKEW_MS } from "./clock.ts";
import { probe } from "./evidence.ts";
import { HyperliquidRecoveryKind, busy, checkSession, keyOf } from "./ledger.ts";
import type { Ledger, Leg, OrderLeg, Scope } from "./ledger.ts";
import { difference } from "./numbers.ts";
import { statusReason } from "./responses.ts";
import type {
  HyperliquidCancelOutcome,
  HyperliquidOrderOutcome,
  HyperliquidOutcomeCorrection,
} from "./responses.ts";

/** One leg of an interrupted submission. Only a modification's outcome can name its replacement oid. */
export type HyperliquidRecovery = {
  /** Provider-generated 128-bit operation id, shared by all its legs. */
  readonly id: string;
  /** Zero-based wire index. */
  readonly leg: number;
} & (
  | {
      readonly kind: typeof HyperliquidRecoveryKind.Place;
      readonly cloid: string;
      readonly outcome: HyperliquidOrderOutcome;
    }
  | {
      readonly kind: typeof HyperliquidRecoveryKind.Modify;
      readonly originalOid: number;
      readonly cloid: string;
      readonly outcome: HyperliquidOrderOutcome;
    }
  | {
      readonly kind: typeof HyperliquidRecoveryKind.Cancel;
      readonly originalOid: number;
      readonly outcome: HyperliquidCancelOutcome;
    }
);

function outcome(leg: OrderLeg): HyperliquidOrderOutcome {
  const { cloid, evidence } = leg;
  if (!evidence) {
    return { kind: "unknown", cloid };
  }
  const { oid, status, remaining } = evidence;
  const filled = difference(leg.size, remaining);
  if (status === "open" || status === "triggered") {
    return { kind: "resting", oid, cloid, ...(filled === "0" ? {} : { filledSz: filled }) };
  }
  return filled === "0"
    ? { kind: "rejected", cloid, reason: statusReason(status), message: status }
    : { kind: "filled", oid, cloid, totalSz: filled };
}

function report(row: Leg): HyperliquidRecovery {
  const { kind, id, leg } = row;
  switch (kind) {
    case HyperliquidRecoveryKind.Cancel:
      return {
        kind,
        id,
        leg,
        originalOid: row.originalOid,
        outcome: { kind: row.evidence ? "cancelled" : "unknown" },
      };
    case HyperliquidRecoveryKind.Place:
      return { kind, id, leg, cloid: row.cloid, outcome: outcome(row) };
    default:
      return {
        kind,
        id,
        leg,
        cloid: row.cloid,
        originalOid: row.originalOid,
        outcome: outcome(row),
      };
  }
}

type Observer = {
  readonly scope: Scope;
  readonly ledger: Ledger;
  readonly leg: Leg;
  readonly until: number;
  reading: boolean;
};

export type Recovery = {
  readonly immediate: (scope: Scope, leg: OrderLeg) => Promise<HyperliquidOrderOutcome>;
  readonly observe: (scope: Scope, ledger: Ledger, leg: Leg) => void;
  readonly recover: (scope: Scope, ledger: Ledger) => Promise<ReadonlyArray<HyperliquidRecovery>>;
  readonly sighted: (user: string, frame: unknown) => void;
  readonly corrections: {
    readonly subscribe: (
      listener: (correction: HyperliquidOutcomeCorrection) => void,
    ) => () => void;
  };
  readonly reset: () => void;
  readonly close: () => void;
};

export function createRecovery(options: {
  readonly transport: IRequestTransport;
  readonly now: () => number;
  readonly setTimer: SetTimer;
}): Recovery {
  const listeners = new Set<(correction: HyperliquidOutcomeCorrection) => void>();
  const observers = new Map<string, Observer>();
  let cancel: (() => void) | undefined;
  const forget = (row: Leg) => {
    observers.delete(keyOf(row));
    if (observers.size === 0) {
      cancel?.();
      cancel = undefined;
    }
  };
  const late = async (entry: Observer): Promise<void> => {
    const { leg, scope, ledger, until } = entry;
    const key = keyOf(leg);
    if (entry.reading || scope.signal.aborted) {
      return;
    }
    if (options.now() >= until) {
      forget(leg);
      return;
    }
    entry.reading = true;
    try {
      const { legs, replace } = await ledger.read();
      const current = legs.find((row) => keyOf(row) === key);
      if (!current || current.evidence !== undefined) {
        forget(leg);
        return;
      }
      const answer = await probe(options.transport, scope, current);
      if (answer.evidence === undefined || options.now() >= until || observers.get(key) !== entry) {
        return;
      }
      if (!(await replace(legs.map((row) => (row === current ? answer : row))))) {
        return;
      }
      forget(leg);
      if (answer.kind !== HyperliquidRecoveryKind.Cancel && !scope.signal.aborted) {
        const correction = { group: scope.group, cloid: answer.cloid, outcome: outcome(answer) };
        for (const listener of listeners) {
          listener(correction);
        }
      }
    } catch {
      // A failed conditional write is not a correction. Keep the bounded observer for the next beat.
      if (options.now() >= until) {
        forget(leg);
      }
    } finally {
      entry.reading = false;
    }
  };
  const schedule = (): void => {
    if (cancel !== undefined || observers.size === 0) {
      return;
    }
    const stop = options.setTimer(10_000, () => {
      void (async () => {
        const round = [...observers.values()];
        for (const entry of round) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one venue probe at a time.
          await late(entry);
        }
        if (cancel === stop) {
          cancel = undefined;
          schedule();
        }
      })();
    });
    cancel = stop;
  };
  const pause = async (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      const finish = () => {
        stop();
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const stop = options.setTimer(1000, finish);
      signal.addEventListener("abort", finish, { once: true });
    });
  const immediate = async (scope: Scope, leg: OrderLeg): Promise<HyperliquidOrderOutcome> => {
    const until = leg.deadline + MAX_SKEW_MS + 2000;
    while (!scope.signal.aborted && options.now() <= until) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- bounded sequential status reads.
      const answer = await probe(options.transport, scope, leg);
      if (
        answer.kind !== HyperliquidRecoveryKind.Cancel &&
        answer.evidence &&
        !scope.signal.aborted
      ) {
        return outcome(answer);
      }
      if (!scope.signal.aborted && options.now() <= until) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- poll at most once per second.
        await pause(scope.signal);
      }
    }
    return { kind: "unknown", cloid: leg.cloid };
  };
  return {
    immediate,
    observe: (scope: Scope, ledger: Ledger, leg: Leg) => {
      if (!scope.signal.aborted) {
        observers.set(keyOf(leg), {
          scope,
          ledger,
          leg,
          until: options.now() + 600_000,
          reading: false,
        });
        schedule();
      }
    },
    sighted: (user: string, frame: unknown) => {
      if (typeof frame !== "object" || !frame) {
        return;
      }
      const items: unknown =
        "orders" in frame ? frame.orders : "fills" in frame ? frame.fills : undefined;
      if (!Array.isArray(items)) {
        return;
      }
      const cloids = new Set<string>();
      const oids = new Set<number>();
      const rows: ReadonlyArray<unknown> = items;
      for (const item of rows.slice(0, 2000)) {
        if (typeof item === "object" && item) {
          if ("cloid" in item && typeof item.cloid === "string") {
            cloids.add(item.cloid.toLowerCase());
          }
          if ("oid" in item && typeof item.oid === "number") {
            oids.add(item.oid);
          }
        }
      }
      for (const entry of observers.values()) {
        const { leg, scope } = entry;
        if (
          scope.master === user.toLowerCase() &&
          (leg.kind === HyperliquidRecoveryKind.Cancel
            ? oids.has(leg.originalOid)
            : cloids.has(leg.cloid))
        ) {
          void late(entry);
        }
      }
    },
    corrections: {
      subscribe: (listener: (correction: HyperliquidOutcomeCorrection) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    close: () => {
      listeners.clear();
    },
    reset: () => {
      cancel?.();
      cancel = undefined;
      observers.clear();
    },
    recover: async (scope: Scope, ledger: Ledger): Promise<ReadonlyArray<HyperliquidRecovery>> => {
      const { legs, replace } = await ledger.read();
      const answers: Leg[] = [];
      for (const leg of legs) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- recovery has no polling or fan-out.
        answers.push(await probe(options.transport, scope, leg));
      }
      checkSession(scope.signal);
      const pending = answers.filter((row) => row.evidence === undefined);
      if (pending.length !== answers.length && !(await replace(pending))) {
        // A competing reader can already have consumed the same terminal legs.
        const current = await ledger.read();
        if (current.legs.length === 0) {
          return [];
        }
        throw busy();
      }
      for (const row of answers) {
        if (row.evidence !== undefined) {
          forget(row);
        }
      }
      return answers.map(report);
    },
  };
}

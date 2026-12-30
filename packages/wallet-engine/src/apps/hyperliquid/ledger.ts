import * as z from "zod/mini";

import type {
  HyperliquidL1Action,
  HyperliquidL1Order,
  HyperliquidNetwork,
} from "@qntx/wallet/protocol";

import { EngineStoreError } from "../spi.ts";
import type { AppStorage } from "../spi.ts";
import { cloidOf } from "./actions.ts";
import type { HyperliquidGroup } from "./agents.ts";
import { HyperliquidError } from "./errors.ts";
import { difference } from "./numbers.ts";
import type { HyperliquidCancelOutcome, HyperliquidOrderOutcome } from "./responses.ts";

/** The signed operation, not the current state of the order. */
export const HyperliquidRecoveryKind = {
  Place: "place",
  Modify: "modify",
  Cancel: "cancel",
} as const;
/** Discriminant shared by the three recovery variants. */
export type HyperliquidRecoveryKind =
  (typeof HyperliquidRecoveryKind)[keyof typeof HyperliquidRecoveryKind];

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

const CAPACITY = 64;
const MAX_BYTES = 128 * 1024;
export const integer = z.int().check(z.nonnegative());
export const decimal = z.string().check(z.maxLength(80), z.regex(/^\d+(?:\.\d+)?$/u));
export const positive = decimal.check(z.refine((value) => /[1-9]/u.test(value)));
const hex = z.string().check(z.regex(/^0x[0-9a-f]{32}$/u));
const common = {
  id: hex,
  leg: integer.check(z.lt(CAPACITY)),
  asset: integer,
  coin: z.string().check(z.minLength(1), z.maxLength(128)),
  nonce: integer,
  submitted: integer,
  deadline: integer,
};
export const venueStatus = z.enum([
  "open",
  "triggered",
  "filled",
  "canceled",
  "rejected",
  "marginCanceled",
  "vaultWithdrawalCanceled",
  "openInterestCapCanceled",
  "selfTradeCanceled",
  "reduceOnlyCanceled",
  "siblingFilledCanceled",
  "delistedCanceled",
  "liquidatedCanceled",
  "outcomeSettledCanceled",
  "scheduledCancel",
  "internalCancel",
  "tickRejected",
  "minTradeNtlRejected",
  "perpMarginRejected",
  "reduceOnlyRejected",
  "badAloPxRejected",
  "iocCancelRejected",
  "badTriggerPxRejected",
  "marketOrderNoLiquidityRejected",
  "positionIncreaseAtOpenInterestCapRejected",
  "positionFlipAtOpenInterestCapRejected",
  "tooAggressiveAtOpenInterestCapRejected",
  "openInterestIncreaseRejected",
  "insufficientSpotBalanceRejected",
  "oracleRejected",
  "perpMaxPositionRejected",
  "tooManyOpenOrdersRejected",
]);
const evidence = z.strictObject({ oid: integer, status: venueStatus, remaining: decimal });
const terms = {
  ...common,
  cloid: hex,
  side: z.enum(["B", "A"]),
  price: positive,
  size: positive,
  reduceOnly: z.boolean(),
  execution: z.union([
    z.strictObject({ tif: z.enum(["Gtc", "Ioc", "Alo"]) }),
    z.strictObject({ triggerPx: positive, isMarket: z.boolean(), tpsl: z.enum(["tp", "sl"]) }),
  ]),
  evidence: z.optional(evidence),
};
const legSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...terms, kind: z.literal(HyperliquidRecoveryKind.Place) }),
  z.strictObject({
    ...terms,
    kind: z.literal(HyperliquidRecoveryKind.Modify),
    originalOid: integer,
    originalTime: z.optional(integer),
  }),
  z.strictObject({
    ...common,
    kind: z.literal(HyperliquidRecoveryKind.Cancel),
    originalOid: integer,
    evidence: z.optional(z.literal("canceled")),
  }),
]);
export type Leg = z.infer<typeof legSchema>;
export type OrderLeg = Exclude<Leg, { kind: typeof HyperliquidRecoveryKind.Cancel }>;
const schema = z.strictObject({
  format: z.literal(1),
  walletId: z.string(),
  groupIndex: integer,
  network: z.enum(["Mainnet", "Testnet"]),
  master: z.string().check(z.regex(/^0x[0-9a-f]{40}$/u)),
  legs: z.array(legSchema).check(z.maxLength(CAPACITY)),
});

export type Scope = {
  readonly group: HyperliquidGroup;
  readonly master: string;
  readonly signal: AbortSignal;
};
export const checkSession = (signal: AbortSignal): void => {
  if (signal.aborted) {
    throw new HyperliquidError("unlock-required", "the trading session ended");
  }
};
export const busy = (): HyperliquidError =>
  new HyperliquidError("busy", "pending trades changed or reached capacity");
const unavailable = (): HyperliquidError =>
  new HyperliquidError("unavailable", "trade recovery storage unavailable");
export const keyOf = (leg: Leg): string => `${leg.id}/${leg.leg}`;

/** A contradictory venue status cannot prove a fill, even after a restart. */
export function filledSize(
  size: string,
  { status, remaining }: z.infer<typeof evidence>,
): string | undefined {
  const empty = !/[1-9]/u.test(remaining);
  if ((status === "open" && empty) || (status === "filled" && !empty)) {
    return undefined;
  }
  const filled = difference(size, remaining);
  return filled.startsWith("-") ? undefined : filled;
}

const consistent = (legs: ReadonlyArray<Leg>): boolean => {
  const keys = new Set<string>();
  const oids = new Set<number>();
  const cloids = new Set<string>();
  for (const leg of legs) {
    if (keys.has(keyOf(leg)) || leg.deadline <= leg.submitted) {
      return false;
    }
    keys.add(keyOf(leg));
    if (leg.evidence !== undefined) {
      if (
        (leg.kind === HyperliquidRecoveryKind.Modify && leg.evidence.oid === leg.originalOid) ||
        (leg.kind !== HyperliquidRecoveryKind.Cancel &&
          filledSize(leg.size, leg.evidence) === undefined)
      ) {
        return false;
      }
      continue;
    }
    if (leg.kind !== HyperliquidRecoveryKind.Place) {
      if (oids.has(leg.originalOid)) {
        return false;
      }
      oids.add(leg.originalOid);
    }
    if (leg.kind !== HyperliquidRecoveryKind.Cancel) {
      if (cloids.has(leg.cloid)) {
        return false;
      }
      cloids.add(leg.cloid);
    }
  }
  return true;
};

export type Ledger = {
  readonly read: () => Promise<{
    readonly legs: ReadonlyArray<Leg>;
    readonly replace: (next: ReadonlyArray<Leg>) => Promise<boolean>;
  }>;
};

export function createLedger(
  storage: AppStorage | undefined,
  network: HyperliquidNetwork,
  scope: Scope,
): Ledger {
  if (!storage) {
    throw unavailable();
  }
  const { group, master, signal } = scope;
  const name = `orders/${network}/${master}`;
  const guarded = async <T>(run: () => Promise<T>): Promise<T> => {
    checkSession(signal);
    try {
      const result = await run();
      checkSession(signal);
      return result;
    } catch (error) {
      if (error instanceof HyperliquidError) {
        throw error;
      }
      if (signal.aborted || (error instanceof EngineStoreError && error.code === "closed")) {
        throw new HyperliquidError("unlock-required", "trade recovery is locked");
      }
      throw unavailable();
    }
  };
  const read = async () => {
    const raw = await guarded(async () => storage.get(group, name));
    const legs = await guarded(async () => {
      if (raw && raw.length > MAX_BYTES) {
        throw unavailable();
      }
      const record =
        raw === undefined
          ? undefined
          : schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
      if (
        record &&
        (record.walletId !== group.walletId ||
          record.groupIndex !== group.groupIndex ||
          record.network !== network ||
          record.master !== master ||
          !consistent(record.legs))
      ) {
        throw unavailable();
      }
      // Ordinary get deliberately hides failed authentication, including apparent absence.
      if (!(await storage.compareExchange(group, name, raw, raw))) {
        throw busy();
      }
      return record?.legs ?? [];
    });
    const replace = async (next: ReadonlyArray<Leg>): Promise<boolean> => {
      const bytes =
        next.length === 0
          ? undefined
          : new TextEncoder().encode(
              JSON.stringify({ format: 1, ...group, network, master, legs: next }),
            );
      if (bytes && bytes.length > MAX_BYTES) {
        throw busy();
      }
      return guarded(async () => storage.compareExchange(group, name, raw, bytes));
    };
    return { legs, replace };
  };
  return { read };
}

const parse = (value: unknown): Leg => {
  const result = legSchema.safeParse(value);
  if (!result.success) {
    throw new HyperliquidError("invalid-input", "invalid order identity");
  }
  return result.data;
};

/** Build and check the complete prospective write before spending the signing budget. */
export async function prepare(
  ledger: Ledger,
  action: HyperliquidL1Action,
  options: {
    readonly random: (length: number) => Uint8Array;
    readonly coin: (asset: number) => string;
    readonly submitted: number;
    readonly nonce: number;
    readonly deadline: number;
    readonly originalTimes: ReadonlyArray<number | undefined> | undefined;
  },
): Promise<{ readonly added: ReadonlyArray<Leg>; readonly commit: () => Promise<void> }> {
  const { nonce, submitted, deadline } = options;
  const id = cloidOf(options.random);
  const base = (asset: number, leg: number) => ({
    id,
    leg,
    nonce,
    submitted,
    deadline,
    asset,
    coin: options.coin(asset),
  });
  const order = (wire: HyperliquidL1Order, leg: number, oid?: number | string) =>
    parse({
      ...base(wire.a, leg),
      cloid: wire.c,
      side: wire.b ? "B" : "A",
      price: wire.p,
      size: wire.s,
      reduceOnly: wire.r,
      execution: "limit" in wire.t ? wire.t.limit : wire.t.trigger,
      ...(oid === undefined
        ? { kind: HyperliquidRecoveryKind.Place }
        : {
            kind: HyperliquidRecoveryKind.Modify,
            originalOid: oid,
            originalTime: options.originalTimes?.[leg],
          }),
    });
  let added: Leg[];
  switch (action.type) {
    case "order":
      added = action.orders.map((wire, index) => order(wire, index));
      break;
    case "modify":
      added = [order(action.order, 0, action.oid)];
      break;
    case "batchModify":
      added = action.modifies.map((item, index) => order(item.order, index, item.oid));
      break;
    case "cancel":
      if (action.cancels.length > CAPACITY) {
        throw busy();
      }
      added = action.cancels.map(({ a, o }, index) =>
        parse({
          ...base(a, index),
          kind: HyperliquidRecoveryKind.Cancel,
          originalOid: o,
        }),
      );
      break;
    default:
      throw new HyperliquidError("invalid-input", "not an order operation");
  }
  const { legs, replace } = await ledger.read();
  const next = [...legs, ...added];
  if (next.length > CAPACITY || !consistent(next) || legs.some((leg) => leg.id === id)) {
    throw busy();
  }
  return {
    added,
    commit: async () => {
      if (!(await replace(next))) {
        throw busy();
      }
    },
  };
}

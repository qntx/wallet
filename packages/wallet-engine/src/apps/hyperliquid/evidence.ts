import type { IRequestTransport } from "@nktkas/hyperliquid";
import { frontendOpenOrders, historicalOrders, userFills } from "@nktkas/hyperliquid/api/info";
import * as z from "zod/mini";

import { formatDecimal, parseDecimal } from "../spi.ts";
import { readOrderStatus } from "./account.ts";
import type { HyperliquidAccount } from "./account.ts";
import { isCloid } from "./actions.ts";
import { MAX_SKEW_MS } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import { HyperliquidRecoveryKind, checkSession, decimal, integer, venueStatus } from "./ledger.ts";
import type { Leg, OrderLeg, Scope } from "./ledger.ts";

const identity = { owner: z.optional(z.string()), user: z.optional(z.string()) };
const owned = (value: { owner?: string | undefined; user?: string | undefined }, master: string) =>
  (value.owner === undefined || value.owner.toLowerCase() === master) &&
  (value.user === undefined || value.user.toLowerCase() === master);
const reference = z.object({
  ...identity,
  oid: integer,
  coin: z.string(),
  cloid: z.nullish(z.string()),
  timestamp: z.optional(integer),
});
const references = z.array(reference).check(z.maxLength(2000));
const orderSchema = z.extend(reference, {
  side: z.enum(["B", "A"]),
  limitPx: decimal,
  origSz: decimal,
  sz: decimal,
  reduceOnly: z.boolean(),
  isTrigger: z.boolean(),
  triggerPx: z.optional(decimal),
  orderType: z.optional(z.string()),
  tif: z.nullish(z.string()),
});
type Order = z.infer<typeof orderSchema>;
const statusOf = <T extends z.ZodMiniType>(order: T) =>
  z.object({
    ...identity,
    status: z.literal("order"),
    order: z.object({ ...identity, order, status: venueStatus }),
  });
const statusSchema = statusOf(orderSchema);
const referenceStatus = statusOf(reference);
const bound = (result: z.infer<typeof referenceStatus>, master: string): boolean =>
  owned(result, master) && owned(result.order, master) && owned(result.order.order, master);

/** After an earlier modify a cloid status can still refer to its canceled predecessor. */
export async function original(
  account: HyperliquidAccount,
  scope: Scope,
  coin: string,
  oid: number | string,
): Promise<{ oid: number; cloid: string; timestamp: number | undefined }> {
  if (typeof oid === "string" ? !isCloid(oid) : !integer.safeParse(oid).success) {
    throw new HyperliquidError(
      "invalid-input",
      typeof oid === "string" ? "not a cloid" : "invalid oid",
    );
  }
  const { master: user, signal } = scope;
  const lookup = async (key: number | string) => {
    const result = referenceStatus.safeParse(await account.orderStatus({ user, oid: key }));
    checkSession(signal);
    if (!result.success) {
      throw new HyperliquidError("invalid-input", `order ${oid} is not open`);
    }
    const { order, status } = result.data.order;
    const cloid = order.cloid?.toLowerCase();
    if (status !== "open" && !(status === "canceled" && typeof key === "string")) {
      throw new HyperliquidError("invalid-input", `order ${oid} is not open`);
    }
    if (cloid === undefined || !isCloid(cloid)) {
      throw new HyperliquidError("invalid-input", `order ${oid} has a malformed cloid`);
    }
    if (
      !bound(result.data, user) ||
      order.coin !== coin ||
      (typeof oid === "string" && cloid !== oid) ||
      (typeof key === "number" && order.oid !== key)
    ) {
      throw new HyperliquidError("invalid-input", "unbound order identity");
    }
    return { oid: order.oid, cloid, status, timestamp: order.timestamp };
  };
  let found = await lookup(oid);
  if (found.status === "canceled") {
    const rows = references.safeParse(await account.openOrders({ user }));
    checkSession(signal);
    const open = rows.data?.filter(
      (row) => owned(row, user) && row.coin === coin && row.cloid?.toLowerCase() === oid,
    );
    const current = open?.[0];
    if (!current || open?.length !== 1 || current.oid === found.oid) {
      throw new HyperliquidError("invalid-input", "no unique open order");
    }
    found = await lookup(current.oid);
  }
  return { oid: found.oid, cloid: found.cloid, timestamp: found.timestamp };
}
const list = z.array(orderSchema).check(z.maxLength(2000));
const history = z.array(z.object({ ...identity, order: orderSchema })).check(z.maxLength(2000));
const fillsSchema = z
  .array(
    z.object({
      ...identity,
      oid: integer,
      tid: integer,
      coin: z.string(),
      side: z.enum(["B", "A"]),
      sz: decimal,
    }),
  )
  .check(z.maxLength(2000));

const canonical = (value: string) => formatDecimal(parseDecimal(value));
const matches = (order: Order, leg: OrderLeg, master: string): boolean => {
  if (
    !owned(order, master) ||
    order.cloid?.toLowerCase() !== leg.cloid ||
    order.coin !== leg.coin ||
    order.side !== leg.side ||
    order.reduceOnly !== leg.reduceOnly ||
    canonical(order.limitPx) !== leg.price ||
    canonical(order.origSz) !== leg.size
  ) {
    return false;
  }
  if (
    leg.kind === HyperliquidRecoveryKind.Modify &&
    (order.oid === leg.originalOid ||
      order.timestamp === undefined ||
      (leg.originalTime !== undefined && order.timestamp <= leg.originalTime) ||
      order.timestamp < leg.submitted - MAX_SKEW_MS ||
      order.timestamp > leg.deadline + MAX_SKEW_MS)
  ) {
    return false;
  }
  const spec = leg.execution;
  if ("tif" in spec) {
    return !order.isTrigger && order.tif === spec.tif;
  }
  const type = `${spec.tpsl === "tp" ? "Take Profit" : "Stop"} ${spec.isMarket ? "Market" : "Limit"}`;
  return (
    order.isTrigger &&
    order.triggerPx !== undefined &&
    canonical(order.triggerPx) === spec.triggerPx &&
    order.orderType === type
  );
};

/** A cloid can still point to the canceled original. Only a unique new oid is a lookup key. */
async function replacement(
  transport: IRequestTransport,
  scope: Scope,
  leg: OrderLeg,
): Promise<number | undefined> {
  const { master: user, signal } = scope;
  const open = list.parse(await frontendOpenOrders({ transport }, { user }, signal));
  checkSession(signal);
  const past = history.parse(await historicalOrders({ transport }, { user }, signal));
  const orders = [...open, ...past.map((item) => item.order)];
  const candidate = orders.find((order) => matches(order, leg, user));
  if (!candidate || past.some((item) => item.order.oid === candidate.oid && !owned(item, user))) {
    return undefined;
  }
  // The same oid cannot name two revisions, even if one view would match in isolation.
  for (const order of orders) {
    if ((order.oid === candidate.oid) !== matches(order, leg, user)) {
      return undefined;
    }
  }
  return candidate.oid;
}

/** Exact subtraction at the venue's decimal scale, also used to sum unique trades. */
export function difference(size: string, remaining: string): string {
  const a = parseDecimal(size);
  const b = parseDecimal(remaining);
  const scale = Math.max(a.scale, b.scale);
  return formatDecimal({
    units: a.units * 10n ** BigInt(scale - a.scale) - b.units * 10n ** BigInt(scale - b.scale),
    scale,
  });
}

async function confirmsFill(
  transport: IRequestTransport,
  scope: Scope,
  order: Order,
  filled: string,
): Promise<boolean> {
  const fills = fillsSchema.parse(
    await userFills({ transport }, { user: scope.master }, scope.signal),
  );
  const seen = new Map<number, string>();
  let remaining = filled;
  for (const fill of fills) {
    if (fill.oid !== order.oid) {
      continue;
    }
    if (!owned(fill, scope.master) || fill.coin !== order.coin || fill.side !== order.side) {
      return false;
    }
    const size = canonical(fill.sz);
    const prior = seen.get(fill.tid);
    if (prior !== undefined && prior !== size) {
      return false;
    }
    if (prior === undefined) {
      remaining = difference(remaining, size);
      seen.set(fill.tid, size);
    }
  }
  return remaining === "0";
}

/** A failed or ambiguous info read is never evidence that a signed action failed. */
export async function probe(transport: IRequestTransport, scope: Scope, leg: Leg): Promise<Leg> {
  if (leg.evidence !== undefined || scope.signal.aborted) {
    return leg;
  }
  const { master: user, signal } = scope;
  try {
    const oid =
      leg.kind === HyperliquidRecoveryKind.Place
        ? leg.cloid
        : leg.kind === HyperliquidRecoveryKind.Cancel
          ? leg.originalOid
          : await replacement(transport, scope, leg);
    if (oid === undefined || signal.aborted) {
      return leg;
    }
    const data = await readOrderStatus({ transport }, { user, oid }, signal);
    if (leg.kind === HyperliquidRecoveryKind.Cancel) {
      const result = referenceStatus.parse(data);
      const { order, status } = result.order;
      return bound(result, user) &&
        status === "canceled" &&
        order.coin === leg.coin &&
        order.oid === leg.originalOid
        ? { ...leg, evidence: "canceled" }
        : leg;
    }
    const result = statusSchema.parse(data);
    const { order, status } = result.order;
    if (
      !owned(result, user) ||
      !owned(result.order, user) ||
      (typeof oid === "number" && order.oid !== oid) ||
      !matches(order, leg, user)
    ) {
      return leg;
    }
    const filled = difference(leg.size, order.sz);
    if (filled.startsWith("-") || (status === "filled" && canonical(order.sz) !== "0")) {
      return leg;
    }
    if (leg.kind === HyperliquidRecoveryKind.Modify && filled !== "0") {
      checkSession(signal);
      if (!(await confirmsFill(transport, scope, order, filled))) {
        return leg;
      }
    }
    return { ...leg, evidence: { oid: order.oid, status, remaining: order.sz } };
  } catch {
    return leg;
  }
}

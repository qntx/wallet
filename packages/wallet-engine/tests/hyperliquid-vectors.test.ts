import { readFileSync } from "node:fs";

/**
 * Builder parity with the phase-1 signing vectors: for every `l1` case whose action the builders
 * can express, equivalent inputs must yield the exact same wire object — key order included, so the
 * comparison is `JSON.stringify`. The builders always mint a cloid (`random(16)`); `c` is stripped
 * from both sides of the compare and asserted byte-equal whenever the vector carries one.
 */
import { hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vite-plus/test";

import { createHyperliquidActions } from "../src/apps/hyperliquid/actions.ts";
import type { HyperliquidActions } from "../src/apps/hyperliquid/actions.ts";
import type { HyperliquidMarkets } from "../src/apps/hyperliquid/markets.ts";
import type { RequestInput } from "../src/requests/controller.ts";
import { manualTimer, world } from "./apps-helpers.ts";

type WireOrder = {
  readonly a: number;
  readonly b: boolean;
  readonly p: string;
  readonly s: string;
  readonly r: boolean;
  readonly t:
    | { readonly limit: { readonly tif: string } }
    | {
        readonly trigger: {
          readonly isMarket: boolean;
          readonly triggerPx: string;
          readonly tpsl: "tp" | "sl";
        };
      };
  readonly c?: string;
};

type WireAction = Record<string, unknown> & { readonly type: string };

const VECTORS = JSON.parse(
  readFileSync(new URL("../../../vectors/chains/hyperliquid.json", import.meta.url), "utf8"),
) as { l1: ReadonlyArray<{ name: string; action: WireAction }> };

/** A fake main-DEX meta: index i is "COINi" with generous decimals, no spot pairs. */
const stubMarkets = (): HyperliquidMarkets => {
  const universe = Array.from({ length: 16 }, (_, i) => ({
    name: `COIN${i}`,
    szDecimals: 4,
    maxLeverage: 50,
    onlyIsolated: false,
  }));
  return {
    perps: async () => Promise.resolve([{ universe }, []]),
    spot: async () => Promise.resolve([{ universe: [], tokens: [] }, []]),
    mids: async () => Promise.resolve({}),
  } as unknown as HyperliquidMarkets;
};

const builders = (cloidBytes?: Uint8Array): HyperliquidActions =>
  createHyperliquidActions({
    markets: stubMarkets(),
    random: (length) => cloidBytes?.slice(0, length) ?? new Uint8Array(length).fill(0),
    now: () => 0,
  });

const stripC = (action: unknown): unknown => {
  if (typeof action !== "object" || action === null || !("orders" in action)) {
    return action;
  }
  const { orders, ...rest } = action as { orders: ReadonlyArray<Record<string, unknown>> };
  return {
    ...rest,
    orders: orders.map(({ c: _c, ...order }) => order),
  };
};

const orderParams = (order: WireOrder) => ({
  coin: `COIN${order.a}`,
  side: order.b ? ("buy" as const) : ("sell" as const),
  size: order.s,
  reduceOnly: order.r,
  order:
    "limit" in order.t
      ? {
          kind: "limit" as const,
          price: order.p,
          tif: order.t.limit.tif as "Gtc" | "Ioc" | "Alo",
        }
      : {
          kind: "trigger" as const,
          tpsl: order.t.trigger.tpsl,
          triggerPx: order.t.trigger.triggerPx,
          market: order.t.trigger.isMarket,
          price: order.p,
        },
});

const equivalent = async (action: WireAction, actions: HyperliquidActions): Promise<unknown> => {
  switch (action.type) {
    case "order": {
      const orders = action["orders"] as ReadonlyArray<WireOrder>;
      const grouping = action["grouping"] as string;
      if (orders.length !== 1 || grouping !== "na" || "builder" in action) {
        return undefined; // attached children / builder fees are built differently
      }
      const [wire] = orders;
      if (wire === undefined || ("limit" in wire.t && wire.t.limit.tif === "FrontendMarket")) {
        return undefined;
      }
      const built = await actions.place(orderParams(wire));
      return built.action;
    }
    case "cancel": {
      if ("f" in action) {
        return undefined; // the fast-cancel flag is unused by the builders
      }
      const cancels = action["cancels"] as ReadonlyArray<{ a: number; o: number }>;
      return actions.cancel(cancels.map((item) => ({ coin: `COIN${item.a}`, oid: item.o })));
    }
    case "cancelByCloid": {
      const cancels = action["cancels"] as ReadonlyArray<{ asset: number; cloid: string }>;
      return actions.cancelByCloid(
        cancels.map((item) => ({ coin: `COIN${item.asset}`, cloid: item.cloid })),
      );
    }
    case "modify": {
      const order = action["order"] as WireOrder;
      return actions.modify({
        oid: action["oid"] as number | string,
        ...orderParams(order),
        ...(order.c === undefined ? {} : { cloid: order.c }),
      });
    }
    case "batchModify": {
      const modifies = action["modifies"] as ReadonlyArray<{
        oid: number | string;
        order: WireOrder;
      }>;
      return actions.batchModify(
        modifies.map((item) => ({
          oid: item.oid,
          ...orderParams(item.order),
          ...(item.order.c === undefined ? {} : { cloid: item.order.c }),
        })),
      );
    }
    case "updateLeverage":
      return actions.setLeverage({
        coin: `COIN${action["asset"] as number}`,
        leverage: action["leverage"] as number,
        marginMode: action["isCross"] === true ? "cross" : "isolated",
      });

    case "updateIsolatedMargin": {
      const ntli = action["ntli"] as number;
      return actions.adjustMargin({
        coin: `COIN${action["asset"] as number}`,
        amount: (ntli / 1_000_000).toString(),
      });
    }
    case "twapCancel":
      return actions.twapCancel({
        coin: `COIN${action["a"] as number}`,
        twapId: action["t"] as number,
      });

    default:
      return undefined;
  }
};

/** Build and compare one vector — returns how the case was counted. */
const checkVector = async (
  vector: (typeof VECTORS.l1)[number],
): Promise<"compared" | "skipped"> => {
  const cloid = (vector.action["orders"] as ReadonlyArray<WireOrder> | undefined)?.[0]?.c;
  const actions = builders(cloid === undefined ? undefined : hexToBytes(cloid.slice(2)));
  const built = await equivalent(vector.action, actions);
  if (built === undefined) {
    return "skipped";
  }
  expect(JSON.stringify(stripC(built)), `${vector.name} built a different wire action`).toBe(
    JSON.stringify(stripC(vector.action)),
  );
  if (cloid !== undefined) {
    const { orders } = built as { orders: ReadonlyArray<{ c?: string }> };
    expect(orders[0]?.c, `${vector.name} minted a different cloid`).toBe(cloid);
  }
  return "compared";
};

describe("hyperliquid action builders vs phase-1 vectors", () => {
  it("every expressible vector builds the exact same wire action", async () => {
    let compared = 0;
    for (const vector of VECTORS.l1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential cases keep failures attributable.
      const outcome = await checkVector(vector);
      compared += Number(outcome === "compared");
    }
    // Coverage is asserted, not the count: every case is compared or deliberately out.
    expect(compared).toBeGreaterThan(0);
  });
});

// @spec WE-HL-DOMAINS
const replaceTyped =
  (from: string | RegExp, to: string, network?: string) =>
  (input: RequestInput): RequestInput => {
    if (input.method !== "evm-sign" || input.request.kind !== "evm.typed-data") {
      throw new Error("expected typed data");
    }
    const typedData = input.request.typedData.replace(from, to);
    expect(typedData).not.toBe(input.request.typedData);
    return {
      ...input,
      network: network ?? input.network,
      request: { ...input.request, network: network ?? input.network, typedData },
    };
  };

const withOtherGroup = (input: RequestInput, nestedOnly = false): RequestInput => {
  if (
    input.method !== "evm-sign" ||
    input.request.kind !== "evm.typed-data" ||
    input.account.kind !== "hd"
  ) {
    throw new Error("expected HD typed data");
  }
  const account = { ...input.account, groupIndex: 1 };
  return {
    ...input,
    account: nestedOnly ? input.account : account,
    request: { ...input.request, account },
  };
};

const mutateTypedData = (input: RequestInput | undefined): void => {
  if (input?.method !== "evm-sign" || input.request.kind !== "evm.typed-data") {
    throw new Error("expected typed data");
  }
  Object.assign(input.request, { typedData: "{}" });
};

it.each([false, true])(
  "requires_recognized_trading_domains_with_blind_signing (blind: %s)",
  async (blind) => {
    const OTHER = `0x${"12".repeat(20)}`;
    const ZERO = `0x${"00".repeat(20)}`;

    const w = await world(0, {
      timers: manualTimer(1_700_000_000_000),
      requestOptions: () => ({ blindSigning: () => blind }),
    });
    const sign = vi.spyOn(w.signers.apis, "sign");
    const prepare = w.requests.prepare.bind(w.requests);
    let change = (input: RequestInput) => input;
    let current: RequestInput | undefined;
    w.requests.prepare = async (input, ...rest) => {
      current = change(input);
      const pending = await prepare(current, ...rest);
      w.requests.reject(pending.id);
      return pending;
    };

    try {
      const withdraw = async () =>
        w.provider.transfer.withdraw(w.group, { destination: OTHER, amount: "25" });

      const valid = await withdraw();
      await expect(valid.outcome).rejects.toMatchObject({ category: "approval-rejected" });

      const before = w.requests.getState();
      const mutations = [
        replaceTyped("HyperliquidSignTransaction", "AnotherVenue"),
        replaceTyped('"domain":{', `"domain":{"salt":"0x${"00".repeat(32)}",`),
        replaceTyped('"version":"1"', '"version":"2"'),
        replaceTyped("421614", "42161"),
        replaceTyped("421614", "42161", "eip155:42161"),
        replaceTyped(ZERO, OTHER),
        replaceTyped(/:Withdraw/g, ":UsdSend"),
        replaceTyped(/:Withdraw/g, ":Unknown"),
        replaceTyped(/:Withdraw/g, ":ConvertToMultiSigUser"),
        replaceTyped("Testnet", "Mainnet"),
        withOtherGroup,
        (input: RequestInput) => withOtherGroup(input, true),
      ];
      for (const mutate of mutations) {
        change = mutate;
        // oxlint-disable-next-line eslint/no-await-in-loop -- isolate each domain mutation.
        await expect(withdraw()).rejects.toMatchObject({ category: "invalid-input" });
      }
      expect(w.requests.getState()).toBe(before);

      change = (input) => input;
      w.requests.prepare = async (input, ...rest) => {
        current = input;
        return prepare(current, ...rest);
      };
      const pending = await withdraw();
      mutateTypedData(current);
      await expect(w.approve(pending.requestId)).rejects.toMatchObject({ code: "invalid-input" });
      await expect(pending.outcome).rejects.toMatchObject({ category: "approval-rejected" });
      expect(sign).not.toHaveBeenCalled();
      expect(w.posted.filter((row) => row.endpoint === "exchange")).toHaveLength(0);
    } finally {
      await w.destroy();
    }
  },
);

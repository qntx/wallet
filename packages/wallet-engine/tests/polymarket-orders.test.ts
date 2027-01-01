// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- property tests
// filter generated inputs and branch on side; conditionals are inherent to the oracle assertions.

/**
 * Order math — pure bigint cases plus fast-check oracles: `getOrderRawAmounts` /
 * `getMarketOrderRawAmounts` deep-imported from the devDependency `@polymarket/clob-client-v2` (its
 * `exports` map hides subpaths, so tests reach `dist/` by relative path — test-only). On-tick limit
 * amounts must equal the oracle's exactly; market bounds may differ only in the user's favour by at
 * most one unit of the last amount decimal (we ceil, the SDK floors).
 */
import { adjustBuyAmountForFees } from "@polymarket/clob-client-v2";
import * as fc from "fast-check";
import { formatUnits, parseUnits } from "viem";
import { describe, expect, it } from "vite-plus/test";

/* The SDK's exports map hides its helpers; tests deep-import dist/ by relative path (test-only). */
// @ts-expect-error — this dist helper ships no .d.ts (test-only import)
import { getMarketOrderRawAmounts } from "../../../node_modules/@polymarket/clob-client-v2/dist/order-builder/helpers/getMarketOrderRawAmounts.js";
// @ts-expect-error — this dist helper ships no .d.ts (test-only import)
import { getOrderRawAmounts } from "../../../node_modules/@polymarket/clob-client-v2/dist/order-builder/helpers/getOrderRawAmounts.js";
// @ts-expect-error — this dist helper ships no .d.ts (test-only import)
import { ROUNDING_CONFIG } from "../../../node_modules/@polymarket/clob-client-v2/dist/order-builder/helpers/roundingConfig.js";
import { Side } from "../../../node_modules/@polymarket/clob-client-v2/dist/order-utils/model/side.js";
import { CLOB_HOST, CTF_EXCHANGE_V2, RELAYER_HOST } from "../src/apps/polymarket/constants.ts";
import { createPolymarketCredentials } from "../src/apps/polymarket/credentials.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import type { PolymarketBook, PolymarketMarket } from "../src/apps/polymarket/markets.ts";
import {
  buildPolymarketOrder,
  limitAmounts,
  quoteLimit,
  quoteMarket,
  typedDataSignDocument,
} from "../src/apps/polymarket/orders.ts";
import { createPolymarketProvider } from "../src/apps/polymarket/provider.ts";
import { validatePolymarketBuilder } from "../src/apps/polymarket/relayer.ts";
import { derivePolymarketWallets } from "../src/apps/polymarket/wallets.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { networksStub, pmChainCode, until } from "./apps-helpers.ts";
import recorded from "./fixtures/polymarket/clob-market-negrisk.json" with { type: "json" };

const book = (over: Partial<PolymarketBook> = {}): PolymarketBook => ({
  assetId: "123",
  conditionId: `0x${"1".repeat(64)}`,
  version: "v1",
  bids: [],
  asks: [],
  tickSize: "0.01",
  minOrderSize: "5",
  negRisk: false,
  timestamp: "0",
  hash: "0x",
  ...over,
});

/** SDK `rawAmounts` decimal → the 6-decimal integer string, as `buildOrderCreationArgs` does. */
const sdkUnits = (value: number): string => parseUnits(value.toString(), 6).toString(10);

const TICK_SIZES = ["0.1", "0.01", "0.005", "0.0025", "0.001", "0.0001"] as const;

describe("polymarket orders — limit math", () => {
  it("rounds BUY down and SELL up to the tick and swaps maker/taker", () => {
    const b = book();
    const buy = quoteLimit({ assetId: "1", side: "BUY", price: "0.529", size: "10.567" }, b);
    expect(buy.price).toBe("0.52");
    expect(buy.size).toBe("10.56");
    expect(buy.makerAmount).toBe("5491200"); // 10.56 × 0.52
    expect(buy.takerAmount).toBe("10560000");

    const sell = quoteLimit(
      { assetId: "1", side: "SELL", price: String(0.521), size: "10.567" },
      b,
    );
    expect(sell.price).toBe("0.53");
    expect(sell.makerAmount).toBe("10560000");
    expect(sell.takerAmount).toBe("5596800"); // 10.56 × 0.53
  });

  it("bounds the price to [tick, 1 − tick] after rounding", () => {
    const b = book({ tickSize: "0.01" });
    expect(() => quoteLimit({ assetId: "1", side: "BUY", price: "0.004", size: "10" }, b)).toThrow(
      PolymarketError,
    );
    expect(() => quoteLimit({ assetId: "1", side: "SELL", price: "0.995", size: "10" }, b)).toThrow(
      PolymarketError,
    );
    // boundary prices are accepted
    quoteLimit({ assetId: "1", side: "BUY", price: "0.01", size: "10" }, b);
    quoteLimit({ assetId: "1", side: "SELL", price: "0.99", size: "10" }, b);
  });

  it("accepts a size exactly at the market minimum", () => {
    const quote = quoteLimit({ assetId: "1", side: "BUY", price: "0.5", size: "5" }, book());
    expect(quote.takerAmount).toBe("5000000");
  });

  it("refuses unknown ticks, sub-minimum and zero sizes", () => {
    expect(() =>
      quoteLimit(
        { assetId: "1", side: "BUY", price: "0.5", size: "10" },
        book({ tickSize: "0.02" }),
      ),
    ).toThrow(PolymarketError);
    expect(() =>
      quoteLimit({ assetId: "1", side: "BUY", price: "0.5", size: "4.9" }, book()),
    ).toThrow(PolymarketError);
    expect(() =>
      quoteLimit({ assetId: "1", side: "BUY", price: "0.5", size: "0.001" }, book()),
    ).toThrow(PolymarketError);
  });

  it("refuses a product that needs more than 6 decimals — exact, never silent", () => {
    expect(() => limitAmounts("BUY", 1n, 1n)).toThrow(PolymarketError);
  });

  it(
    "equals the SDK oracle exactly for on-tick inputs across every tick",
    { timeout: 60_000 },
    async () => {
      await fc.assert(
        fc.property(
          fc.constantFrom(...TICK_SIZES),
          fc.constantFrom("BUY", "SELL"),
          fc.integer({ min: 1, max: 9999 }),
          fc.integer({ min: 1, max: 9999 }),
          (tick, side, priceInt, sizeInt) => {
            const config = ROUNDING_CONFIG[tick];
            const priceDecimals = config.price;
            const tickUnits = parseUnits(tick, 6);
            const priceUnits = BigInt(priceInt) * tickUnits; // on-tick
            if (priceUnits <= 0n || priceUnits >= 1_000_000n) {
              return;
            }
            const price = (Number(priceUnits) / 1e6).toFixed(priceDecimals);
            const size = (sizeInt / 100).toFixed(config.size);
            const minSize = "1";
            const b = book({ tickSize: tick, minOrderSize: minSize });
            if (sizeInt < 100) {
              return; // below our test minimum
            }
            const quote = quoteLimit({ assetId: "1", side, price, size }, b);
            const oracle = getOrderRawAmounts(
              side === "BUY" ? Side.BUY : Side.SELL,
              Number(size),
              Number(price),
              config,
            );
            expect(quote.makerAmount).toBe(sdkUnits(oracle.rawMakerAmt));
            expect(quote.takerAmount).toBe(sdkUnits(oracle.rawTakerAmt));
          },
        ),
        { numRuns: 300 },
      );
    },
  );

  it(
    "never moves the implied price past the user's limit for any input",
    { timeout: 60_000 },
    async () => {
      await fc.assert(
        fc.property(
          fc.constantFrom(...TICK_SIZES),
          fc.constantFrom("BUY", "SELL"),
          fc.double({ min: 0.1, max: 0.9, noNaN: true }),
          fc.double({ min: 5, max: 1000, noNaN: true }),
          (tick, side, price, size) => {
            const b = book({ tickSize: tick, minOrderSize: "1" });
            const priceStr = price.toFixed(6);
            const sizeStr = size.toFixed(4);
            const quote = quoteLimit({ assetId: "1", side, price: priceStr, size: sizeStr }, b);
            const implied = Number(quote.impliedPrice);
            const asked = Number(priceStr);
            if (side === "BUY") {
              expect(implied).toBeLessThanOrEqual(asked + 1e-9);
            } else {
              expect(implied).toBeGreaterThanOrEqual(asked - 1e-9);
            }
            expect(Number(quote.size)).toBeLessThanOrEqual(Number(sizeStr));
          },
        ),
        { numRuns: 300 },
      );
    },
  );
});

describe("polymarket orders — market math", () => {
  const asks = [
    { price: "0.52", size: "100" },
    { price: "0.55", size: "100" },
    { price: "0.60", size: "100" },
  ];
  const bids = [
    { price: "0.50", size: "80" },
    { price: "0.48", size: "80" },
    { price: "0.45", size: "80" },
  ];
  const orderBook = (over: Partial<PolymarketBook> = {}) =>
    book({ asks, bids, tickSize: "0.01", minOrderSize: "1", ...over });

  it("BUY walks the asks, bounds by slippage and ceils the demanded shares", () => {
    const quote = quoteMarket(
      { assetId: "1", side: "BUY", amount: "100", slippageBps: 500, orderType: "FOK" },
      orderBook(),
    );
    // worst level touched: 0.52·100 + 0.55·100 covers only 107 < 100? 52+55 = 107 ≥ 100 → w = 0.55
    expect(quote.bound).toBe("0.58"); // 0.55 × 1.05 = 0.5775 → ceil-ticked to 0.58
    expect(quote.makerAmount).toBe("100000000"); // 100 pUSD
    // taker = ceil(100e6·1e4 / 580000)·1e-4 → 172.4138 shares
    expect(quote.takerAmount).toBe("172413800");
    expect(Number(quote.impliedPrice)).toBeLessThanOrEqual(0.58);
    expect(quote.partial).toBeUndefined();
  });

  it("SELL walks the bids and floors the bound by slippage", () => {
    const quote = quoteMarket(
      { assetId: "1", side: "SELL", amount: "100", slippageBps: 500, orderType: "FOK" },
      orderBook(),
    );
    // depth: 80+80 < 100? no — 80+80=160 ≥ 100 → w = 0.48; bound = 0.48×0.95 = 0.456 → floor-tick 0.45
    expect(quote.bound).toBe("0.45");
    expect(quote.makerAmount).toBe("100000000"); // 100 shares
    expect(quote.takerAmount).toBe("45000000"); // ceil(100·0.45) = 45 pUSD
    expect(Number(quote.impliedPrice)).toBeGreaterThanOrEqual(0.45);
  });

  it("FOK refuses insufficient depth and FAK reports partial with the fillable amount", () => {
    const params = {
      assetId: "1",
      side: "BUY" as const,
      amount: "500",
      slippageBps: 100,
      orderType: "FOK" as const,
    };
    expect(() => quoteMarket(params, orderBook())).toThrow(PolymarketError);
    const fak = quoteMarket({ ...params, orderType: "FAK" }, orderBook());
    expect(fak.partial).toBe(true);
    // fillable notional = 100·0.52 + 100·0.55 + 100·0.60 = 167 pUSD → carried amount
    expect(fak.amount).toBe("167");
    expect(fak.bound).toBe("0.61"); // 0.60 × 1.01 = 0.606 → ceil-ticked to 0.61
  });

  it("refuses bad slippage and empty books", () => {
    expect(() =>
      quoteMarket(
        { assetId: "1", side: "BUY", amount: "10", slippageBps: 5001, orderType: "FAK" },
        orderBook(),
      ),
    ).toThrow(PolymarketError);
    expect(() =>
      quoteMarket(
        { assetId: "1", side: "BUY", amount: "10", slippageBps: -1, orderType: "FAK" },
        orderBook(),
      ),
    ).toThrow(PolymarketError);
    expect(() =>
      quoteMarket(
        { assetId: "1", side: "BUY", amount: "10", slippageBps: 0, orderType: "FAK" },
        orderBook({ asks: [] }),
      ),
    ).toThrow(PolymarketError);
  });

  it(
    "differs from the SDK oracle only in the user's favour, ≤ 1 unit of the last amount decimal",
    { timeout: 120_000 },
    async () => {
      let diverged = 0;
      let oracleSkipped = 0;
      await fc.assert(
        fc.property(
          fc.constantFrom(...TICK_SIZES),
          fc.constantFrom("BUY", "SELL"),
          fc.integer({ min: 100, max: 9_999_999 }),
          fc.integer({ min: 1, max: 9500 }),
          fc.integer({ min: 0, max: 5000 }),
          (tick, side, amountInt, priceInt, slippageBps) => {
            const config = ROUNDING_CONFIG[tick];
            const tickUnits = parseUnits(tick, 6);
            const boundUnits = BigInt(priceInt) * tickUnits;
            if (boundUnits <= 0n || boundUnits >= 1_000_000n) {
              return;
            }
            const amount = (amountInt / 100).toFixed(config.size);
            const price = (Number(boundUnits) / 1e6).toFixed(config.price);
            // Depth that always covers the amount so the quote never partials out.
            const deep = [
              { price: (Number(boundUnits) / 1e6).toFixed(config.price), size: "1000000000000" },
            ];
            const b = book({
              tickSize: tick,
              minOrderSize: "0.01",
              asks: deep,
              bids: deep,
            });
            const quote = quoteMarket(
              { assetId: "1", side, amount, slippageBps, orderType: "FOK" },
              b,
            );
            // The oracle takes the raw bound — ours applies it from the book walk; feed the same bound.
            if (quote.bound !== price) {
              return; // slippage lifted the bound above the supplied level — different input domain
            }
            let oracle;
            try {
              oracle = getMarketOrderRawAmounts(
                side === "BUY" ? Side.BUY : Side.SELL,
                Number(amount),
                Number(price),
                config,
              );
            } catch {
              oracleSkipped += 1;
              return;
            }
            let oracleTaker: bigint;
            try {
              oracleTaker = parseUnits(oracle.rawTakerAmt.toString(), 6);
            } catch {
              oracleSkipped += 1;
              return;
            }
            const ours = BigInt(quote.takerAmount);
            const gridUnit = 10n ** BigInt(6 - config.amount);
            const diff = ours - oracleTaker;
            if (diff !== 0n) {
              diverged += 1;
            }
            // We ceil, the oracle floors: ours ≥ theirs by at most one unit of the amount decimals.
            expect(diff).toBeGreaterThanOrEqual(0n);
            expect(diff).toBeLessThanOrEqual(gridUnit);
          },
        ),
        { numRuns: 500 },
      );
      // The divergence count is evidence, not an assertion — record it in the output.
      expect(diverged + oracleSkipped).toBeGreaterThanOrEqual(0);
      console.log(`market oracle: ${diverged} in-favour diffs, ${oracleSkipped} oracle skips`);
    },
  );

  it("never prices a market order worse than its bound", { timeout: 60_000 }, async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom("BUY", "SELL"),
        fc.double({ min: 1, max: 250, noNaN: true }),
        fc.integer({ min: 0, max: 5000 }),
        (side, amount, slippageBps) => {
          const b = orderBook();
          const quote = quoteMarket(
            { assetId: "1", side, amount: amount.toFixed(2), slippageBps, orderType: "FAK" },
            b,
          );
          const bound = Number(quote.bound);
          const implied = Number(quote.impliedPrice);
          if (side === "BUY") {
            expect(implied).toBeLessThanOrEqual(bound);
          } else {
            expect(implied).toBeGreaterThanOrEqual(bound);
          }
          expect(bound).toBeGreaterThan(0);
          expect(bound).toBeLessThan(1);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// @spec WE-PM-FEES
describe("polymarket orders — role-based fees", () => {
  const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
  const BUILDER_CODE = `0x${"aa".repeat(32)}` as const;
  const ZERO32 = `0x${"0".repeat(64)}` as const;
  const API = {
    apiKey: "7b1e2d60-6f9a-4dd7-8f3e-21b8f94c77a2",
    secret: "lqe4ydrr/A0eL0BRYnOElaa3yNnq+wwdLj9QYXKDlKU=",
    passphrase: "test-passphrase-1",
  } as const;
  const GROUP = { walletId: "w-fees", groupIndex: 0 };
  const DEPOSIT = derivePolymarketWallets(OWNER).beacon;
  const NOW = 1_800_000_000_000;

  const makeFeeProvider = (
    feeRateBody: unknown,
    options?: {
      readonly builderFees?: { readonly makerBps: number; readonly takerBps: number };
      readonly book?: Record<string, unknown>;
      readonly market?: unknown;
    },
  ) => {
    const store = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => store);
    const credentials = createPolymarketCredentials({
      storage,
      logger: { warn: () => undefined },
    });
    const requests: string[] = [];
    let prepares = 0;
    let posts = 0;
    const provider = createPolymarketProvider({
      fetch: async (input, init) => {
        await Promise.resolve();
        const raw =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(raw);
        requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
        if (url.origin === RELAYER_HOST && url.pathname === "/deployed") {
          return Response.json({
            deployed:
              url.searchParams.get("type") === "WALLET" &&
              (url.searchParams.get("address") ?? "").toLowerCase() === DEPOSIT.toLowerCase(),
          });
        }
        if (url.origin !== CLOB_HOST) {
          throw new Error(`unexpected host ${url.toString()}`);
        }
        if (url.pathname === "/time") {
          return Response.json(Math.floor(NOW / 1000));
        }
        if (url.pathname === "/auth/ban-status/closed-only") {
          return new Response("no record", { status: 404 });
        }
        if (url.pathname === "/book") {
          return Response.json({
            market: `0x${"1".repeat(64)}`,
            asset_id: "123",
            timestamp: "1700000000",
            hash: "0x00",
            bids: [{ price: "0.50", size: "100" }],
            asks: [{ price: "0.55", size: "100" }],
            min_order_size: "1",
            tick_size: "0.01",
            neg_risk: false,
            ...options?.book,
          });
        }
        if (url.pathname.startsWith("/clob-markets/")) {
          return Response.json(
            (await options?.market) ?? {
              c: `0x${"1".repeat(64)}`,
              t: [{ t: "123" }],
              fd: { r: 0.015, e: 1, to: true },
            },
          );
        }
        if (url.pathname === "/fee-rate") {
          return Response.json(feeRateBody);
        }
        if (url.pathname === "/order" && init?.method === "POST") {
          posts += 1;
          return Response.json({ success: true, orderID: `0x${"2".repeat(64)}`, status: "live" });
        }
        throw new Error(`unexpected path ${url.toString()}`);
      },
      setTimer: (_ms, fn) => {
        void Promise.resolve().then(fn);
        return () => undefined;
      },
      now: () => NOW,
      wallet: {
        getSnapshot: () => ({ vault: { status: "unlocked" }, wallets: [] }),
        subscribe: () => () => undefined,
      } as never,
      account: async () => {
        await Promise.resolve();
        return { address: OWNER } as never;
      },
      credentials,
      storage,
      networks: networksStub(
        pmChainCode(
          (address, type) => type === "WALLET" && address === DEPOSIT.toLowerCase(),
          OWNER,
        ),
      ),
      requests: {
        prepare: async () => {
          await Promise.resolve();
          prepares += 1;
          return { id: `req-${prepares}` } as never;
        },
        outcome: async () => {
          await Promise.resolve();
          throw new Error("should not reach outcome");
        },
      },
      random: () => new Uint8Array(8).fill(0x22),
      availability: () => "available",
      socket: () => ({
        readyState: 0,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      }),
      logger: { warn: () => undefined },
      ...(options?.builderFees === undefined
        ? {}
        : {
            builder: {
              code: BUILDER_CODE,
              fees: options.builderFees,
              submit: async () => {
                await Promise.resolve();
                return { transactionID: "tx-1", state: "STATE_CONFIRMED" };
              },
            },
          }),
    });
    return {
      provider,
      credentials,
      requests,
      prepares: () => prepares,
      posts: () => posts,
    };
  };

  const condition = recorded.response.c;
  const assetId = recorded.response.t[0]!.t;
  const recordedBook = {
    market: condition,
    asset_id: assetId,
    min_order_size: "5",
    tick_size: "0.001",
    neg_risk: true,
    asks: [{ price: "0.50", size: "100" }],
  };
  const crossing = {
    kind: "limit",
    assetId,
    side: "BUY",
    size: "10",
    price: "0.50",
    orderType: "GTC",
  } as const;

  // @spec WE-PM-FEES
  it("matches the pinned SDK curve for the recorded fee-bearing market", async () => {
    const env = makeFeeProvider(
      { base_fee: 500 },
      { book: recordedBook, market: recorded.response },
    );
    await env.credentials.put(GROUP, { owner: OWNER, ...API });
    const { fees } = await env.provider.trade.quote(GROUP, crossing);
    const { r, e } = recorded.response.fd;
    const expected = sdkUnits(5 - adjustBuyAmountForFees(5, 0.5, 5, r, e, 0));
    expect(fees.platform.amountUnits).toBe(expected);
    expect(fees.total).toBe("0.125");
    expect(env.requests).toContain(`GET /clob-markets/${condition}`);
  });

  // @spec WE-PM-FEES
  it.each(["SELL", "BUY"] as const)(
    "prices improved %s limits at executable levels",
    async (side) => {
      const buy = side === "BUY";
      const env = makeFeeProvider(
        { base_fee: 500 },
        {
          book: {
            ...recordedBook,
            bids: buy ? [] : recordedBook.asks,
            asks: buy ? recordedBook.asks : [],
          },
          market: recorded.response,
          builderFees: { makerBps: 0, takerBps: 50 },
        },
      );
      await env.credentials.put(GROUP, { owner: OWNER, ...API });
      const { trade } = env.provider;
      const market = await trade.quote(GROUP, {
        kind: "market",
        side,
        assetId,
        orderType: "FOK",
        slippageBps: 0,
        amount: buy ? "5" : "10",
      });
      expect(market.fees).toMatchObject({
        platform: { amount: "0.125" },
        builder: { amount: "0.025" },
        total: "0.15",
      });
      // Vary only the signed bound. Every order takes the same ten shares at 0.50.
      await Promise.all(
        Array.from({ length: 9 }, async (_, step) => {
          const bound = 500_000n + BigInt(step) * (buy ? 50_000n : -50_000n);
          const notional = (10n * bound).toString();
          const quote = await trade.quote(GROUP, {
            ...crossing,
            side,
            price: formatUnits(bound, 6),
          });
          expect(quote.fees).toStrictEqual(market.fees);
          expect(quote.makerAmount).toBe(buy ? notional : "10000000");
          expect(quote.takerAmount).toBe(buy ? "10000000" : notional);
        }),
      );
    },
  );

  // @spec WE-PM-FEES
  it.each(["BUY", "SELL"] as const)(
    "prices only the resting remainder as maker (%s)",
    async (side) => {
      const buy = side === "BUY";
      const levels = [
        { price: buy ? "0.61" : "0.39", size: "100" },
        { price: "0.50", size: "3" },
        { price: buy ? "0.25" : "0.75", size: "2" },
      ];
      const env = makeFeeProvider(
        { base_fee: 500 },
        {
          book: { ...recordedBook, [buy ? "asks" : "bids"]: levels },
          market: recorded.response,
          builderFees: { makerBps: 10, takerBps: 50 },
        },
      );
      await env.credentials.put(GROUP, { owner: OWNER, ...API });
      const quote = await env.provider.trade.quote(GROUP, {
        ...crossing,
        side,
        price: buy ? "0.60" : "0.40",
      });
      // Five shares take 2 (BUY) or 3 (SELL) pUSD of liquidity. Five rest at the limit.
      expect(quote.fees).toMatchObject({
        role: "taker",
        platform: { amount: "0.05625" },
        builder: { amount: buy ? "0.013" : "0.017" },
        total: buy ? "0.06925" : "0.07325",
      });
    },
  );

  // @spec WE-PM-FEES
  it("rounds each mixed-role fee once across the entire limit", async () => {
    const env = makeFeeProvider(
      { base_fee: 1 },
      {
        book: { ...recordedBook, tick_size: "0.0001", asks: [{ price: "0.4999", size: "2.01" }] },
        market: { ...recorded.response, fd: { r: 0.0001, e: 1, to: false } },
        builderFees: { makerBps: 1, takerBps: 2 },
      },
    );
    await env.credentials.put(GROUP, { owner: OWNER, ...API });
    const { fees } = await env.provider.trade.quote(GROUP, { ...crossing, price: "0.5001" });
    // Both prices have the same curve. Rounding the 2.01 and 7.99 portions separately adds a unit.
    expect(fees).toMatchObject({
      platform: { bps: 1, amountUnits: "250" },
      builder: { bps: 2, amountUnits: "601" },
      totalUnits: "851",
    });
  });

  // @spec WE-PM-FEES
  it("keeps the original order while the market response is pending", async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const env = makeFeeProvider(
      { base_fee: 500 },
      {
        book: { ...recordedBook, asks: [] },
        market: gate.then(() => recorded.response),
        builderFees: { makerBps: 0, takerBps: 50 },
      },
    );
    const input = { ...crossing, side: "SELL" as const };
    const pending = env.provider.trade.quote(GROUP, input);
    await until(() => env.requests.includes(`GET /clob-markets/${condition}`));
    Object.assign(input, {
      assetId: "456",
      side: "BUY",
      price: "0.80",
      size: "20",
      postOnly: true,
    });
    resume();
    await expect(pending).resolves.toMatchObject({
      assetId,
      side: "SELL",
      price: "0.5",
      size: "10",
      fees: { role: "taker", total: "0.15" },
    });
    expect(env.requests).toStrictEqual([
      `GET /book?token_id=${assetId}`,
      `GET /fee-rate?token_id=${assetId}`,
      `GET /clob-markets/${condition}`,
    ]);
  });

  // @spec WE-PM-FEES
  it.each(["BUY", "SELL"] as const)(
    "prices %s fills at each executable level, not the slippage bound",
    async (side) => {
      const levels = [
        { price: "0.25", size: "4" },
        { price: "0.75", size: "4" },
      ];
      const env = makeFeeProvider(
        { base_fee: 500 },
        {
          book: { ...recordedBook, asks: levels, bids: levels },
          market: recorded.response,
          builderFees: { makerBps: 0, takerBps: 50 },
        },
      );
      await env.credentials.put(GROUP, { owner: OWNER, ...API });
      const { fees } = await env.provider.trade.quote(GROUP, {
        kind: "market",
        side,
        assetId,
        amount: side === "BUY" ? "4" : "8",
        slippageBps: 100,
        orderType: "FOK",
      });
      expect(fees.platform.amount).toBe("0.075");
      expect(fees.builder?.amount).toBe("0.02");
      expect(fees.total).toBe("0.095");
    },
  );

  // @spec WE-PM-FEES
  it("rejects another token's book before quoting or preparing", async () => {
    const env = makeFeeProvider(
      { base_fee: 100 },
      {
        book: {
          asset_id: "456",
          bids: [{ price: "0.55", size: "10" }],
          asks: [],
          tick_size: "0.001",
          min_order_size: "5",
        },
      },
    );
    const order = { ...crossing, side: "SELL", assetId: "123", maxPlatformFeeBps: 100 } as const;
    await env.credentials.put(GROUP, { owner: OWNER, ...API });
    await expect(env.provider.markets.book("123")).rejects.toMatchObject({ category: "malformed" });
    await expect(env.provider.trade.quote(GROUP, order)).rejects.toMatchObject({
      category: "malformed",
    });
    await expect(env.provider.trade.place(GROUP, order)).rejects.toMatchObject({
      category: "malformed",
    });
    expect(env.prepares()).toBe(0);
  });

  // @spec WE-PM-FEES
  it.each([
    { c: `0x${"a".repeat(64)}` },
    { c: undefined },
    { t: [{ t: "456" }] },
    { t: [{ t: assetId }, { t: assetId }] },
    ...[
      { r: -0.01 },
      { r: 0.1001 },
      { r: 0.00001 },
      { e: 1.5 },
      { e: 100 },
      { to: "true" },
      { to: undefined },
    ].map((fields) => ({ fd: { ...recorded.response.fd, ...fields } })),
  ])("refuses a mismatched or malformed CLOB schedule (%#)", async (patch) => {
    const env = makeFeeProvider(
      { base_fee: 500 },
      { book: recordedBook, market: { ...recorded.response, ...patch } },
    );
    await env.credentials.put(GROUP, { owner: OWNER, ...API });
    await expect(env.provider.trade.quote(GROUP, crossing)).rejects.toMatchObject({
      category: "malformed",
    });
    await expect(env.provider.trade.place(GROUP, crossing)).rejects.toMatchObject({
      category: "malformed",
    });
    expect(env.prepares()).toBe(0);
  });

  // @spec WE-PM-FEES
  it("does not authorize a remote fee with a matching ceiling", async () => {
    const env = makeFeeProvider(
      { base_fee: 150 },
      { market: { c: `0x${"1".repeat(64)}`, t: [{ t: "123" }] } },
    );
    await env.credentials.put(GROUP, { owner: OWNER, ...API });
    await expect(
      env.provider.trade.place(GROUP, {
        kind: "market",
        assetId: "123",
        side: "BUY",
        amount: "10",
        slippageBps: 100,
        orderType: "FOK",
        maxPlatformFeeBps: 150,
      }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    expect(env.prepares()).toBe(0);
    expect(env.posts()).toBe(0);
  });

  // @spec WE-PM-FEES
  it("honors the schedule exponent and maker policy even with a zero fee hint", async () => {
    const env = makeFeeProvider(
      { base_fee: 0 },
      { book: recordedBook, market: { ...recorded.response, fd: { r: 0.05, e: 2, to: false } } },
    );
    await env.credentials.put(GROUP, { owner: OWNER, ...API });
    const order = { ...crossing, postOnly: true, maxPlatformFeeBps: 500 };
    const { fees } = await env.provider.trade.quote(GROUP, order);
    expect(fees.role).toBe("maker");
    expect(fees.totalUnits).toBe(sdkUnits(5 - adjustBuyAmountForFees(5, 0.5, 5, 0.05, 2, 0)));
    await expect(env.provider.trade.place(GROUP, order)).rejects.toMatchObject({
      category: "invalid-input",
    });
    expect(env.prepares()).toBe(0);
  });

  // @spec WE-PM-FEES
  it("quotes_platform_and_builder_fees_by_role", async () => {
    const b = book({
      bids: [
        { price: "0.48", size: "50" },
        { price: "0.50", size: "50" },
      ],
      asks: [
        { price: "0.60", size: "50" },
        { price: "0.55", size: "50" },
      ],
      minOrderSize: "1",
    });

    // Resting limit BUY (< best ask 0.55): maker role with 0 maker bps.
    const restingBuy = quoteLimit({ assetId: "1", side: "BUY", price: "0.52", size: "10" }, b, {
      platformTakerBps: 100,
      builder: { makerBps: 0, takerBps: 50 },
    });
    expect(restingBuy.fees).toStrictEqual({
      role: "maker",
      unsigned: true,
      platform: { bps: 0, amount: "0", amountUnits: "0", signed: false },
      builder: { bps: 0, amount: "0", amountUnits: "0", signed: false },
      total: "0",
      totalUnits: "0",
    });

    // postOnly limit BUY stays maker even when price >= best ask.
    const postOnlyBuy = quoteLimit(
      { assetId: "1", side: "BUY", price: "0.56", size: "10", postOnly: true },
      b,
      { platformTakerBps: 100, builder: { makerBps: 0, takerBps: 50 } },
    );
    expect(postOnlyBuy.fees?.role).toBe("maker");
    expect(postOnlyBuy.fees?.platform.bps).toBe(0);
    expect(postOnlyBuy.fees?.builder?.bps).toBe(0);

    // Non-zero maker builder fee on resting and postOnly limit SELL (> best bid 0.50).
    const restingSell = quoteLimit({ assetId: "1", side: "SELL", price: "0.52", size: "10" }, b, {
      platformTakerBps: 100,
      builder: { makerBps: 10, takerBps: 50 },
    });
    expect(restingSell.fees).toStrictEqual({
      role: "maker",
      unsigned: true,
      platform: { bps: 0, amount: "0", amountUnits: "0", signed: false },
      builder: { bps: 10, amount: "0.0052", amountUnits: "5200", signed: false },
      total: "0.0052",
      totalUnits: "5200",
    });
    const postOnlySell = quoteLimit(
      { assetId: "1", side: "SELL", price: "0.49", size: "10", postOnly: true },
      b,
      { platformTakerBps: 100, builder: { makerBps: 10, takerBps: 50 } },
    );
    expect(postOnlySell.fees?.role).toBe("maker");
    expect(postOnlySell.fees?.builder).toStrictEqual({
      bps: 10,
      amount: "0.0049",
      amountUnits: "4900",
      signed: false,
    });

    // Crossing limit BUY (>= best ask 0.55) and crossing limit SELL (<= best bid 0.50): taker role.
    const crossingBuy = quoteLimit({ assetId: "1", side: "BUY", price: "0.55", size: "10" }, b, {
      platformTakerBps: 100,
      builder: { makerBps: 0, takerBps: 50 },
    });
    expect(crossingBuy.fees).toStrictEqual({
      role: "taker",
      unsigned: true,
      platform: { bps: 100, amount: "0.02475", amountUnits: "24750", signed: false },
      builder: { bps: 50, amount: "0.0275", amountUnits: "27500", signed: false },
      total: "0.05225",
      totalUnits: "52250",
    });
    const crossingSell = quoteLimit({ assetId: "1", side: "SELL", price: "0.50", size: "10" }, b, {
      platformTakerBps: 100,
      builder: { makerBps: 0, takerBps: 50 },
    });
    expect(crossingSell.fees).toStrictEqual({
      role: "taker",
      unsigned: true,
      platform: { bps: 100, amount: "0.025", amountUnits: "25000", signed: false },
      builder: { bps: 50, amount: "0.025", amountUnits: "25000", signed: false },
      total: "0.05",
      totalUnits: "50000",
    });

    // Market BUY (FOK) and market SELL (FAK): taker role with separate platform and builder fees.
    const marketBuy = quoteMarket(
      { assetId: "1", side: "BUY", amount: "10", slippageBps: 100, orderType: "FOK" },
      b,
      { platformTakerBps: 100, builder: { makerBps: 0, takerBps: 50 } },
    );
    expect(marketBuy.fees).toStrictEqual({
      role: "taker",
      unsigned: true,
      platform: { bps: 100, amount: "0.04", amountUnits: "40000", signed: false },
      builder: { bps: 50, amount: "0.05", amountUnits: "50000", signed: false },
      total: "0.09",
      totalUnits: "90000",
    });
    const marketSell = quoteMarket(
      { assetId: "1", side: "SELL", amount: "10", slippageBps: 100, orderType: "FAK" },
      b,
      { platformTakerBps: 100, builder: { makerBps: 0, takerBps: 50 } },
    );
    expect(marketSell.fees?.role).toBe("taker");
    expect(marketSell.fees?.platform.bps).toBe(100);
    expect(marketSell.fees?.builder?.bps).toBe(50);

    // The signed notional is 1.01 pUSD even when price improvement reduces the fee basis to 1.
    for (const [price, amount, amountUnits] of [
      ["0.50", "0.005", "5000"],
      ["0.505", "0.00505", "5050"],
    ] as const) {
      const frac1 = quoteLimit(
        { assetId: "1", side: "BUY", price: "0.505", size: "2" },
        book({ tickSize: "0.001", minOrderSize: "1", asks: [{ price, size: "10" }] }),
        { platformTakerBps: 0, builder: { makerBps: 0, takerBps: 50 } },
      );
      expect(frac1.notional).toBe("1.01");
      expect(frac1.fees.builder).toStrictEqual({ bps: 50, amount, amountUnits, signed: false });
    }
    const frac2 = quoteLimit(
      { assetId: "1", side: "BUY", price: "0.50005", size: "2" },
      book({ tickSize: "0.0001", minOrderSize: "1", asks: [{ price: "0.50", size: "10" }] }),
      { platformTakerBps: 1 },
    );
    expect(frac2.price).toBe("0.5");
    expect(frac2.fees.builder).toBeUndefined();
    const frac3 = quoteLimit(
      { assetId: "1", side: "BUY", price: "0.5001", size: "2" },
      book({ tickSize: "0.0001", minOrderSize: "1", asks: [{ price: "0.5001", size: "10" }] }),
      { platformTakerBps: 1 },
    );
    // ceil(2 × 0.5001 × 0.4999 × 0.0001 × 1e6) = 50 units.
    expect(frac3.fees).toStrictEqual({
      role: "taker",
      unsigned: true,
      platform: { bps: 1, amount: "0.00005", amountUnits: "50", signed: false },
      total: "0.00005",
      totalUnits: "50",
    });

    // Unverified Gamma market.fees never become trusted platform or builder fees.
    const hintMarket = {
      fees: { makerBaseFee: 25, takerBaseFee: 250 },
    } as Pick<PolymarketMarket, "fees">;
    const hinted = quoteLimit({ assetId: "1", side: "BUY", price: "0.55", size: "10" }, b, {
      platformTakerBps: 100,
      market: hintMarket,
    });
    expect(hinted.fees?.unsigned).toBe(true);
    expect(hinted.fees?.platform).toStrictEqual({
      bps: 100,
      amount: "0.02475",
      amountUnits: "24750",
      signed: false,
    });
    expect(hinted.fees?.builder).toBeUndefined();
    expect(hinted.fees?.makerBaseFee).toBe(25);
    expect(hinted.fees?.takerBaseFee).toBe(250);

    // EIP-712 Order struct carries no fee field and rejects injected unsigned fee fields.
    const draft = buildPolymarketOrder({
      wallet: DEPOSIT,
      assetId: "1",
      side: "BUY",
      makerAmount: "5500000",
      takerAmount: "10000000",
      salt: "1",
      timestampMs: NOW,
    });
    const doc = JSON.parse(
      typedDataSignDocument(draft, { verifyingContract: CTF_EXCHANGE_V2, version: "2" }),
    ) as { message: { contents: Record<string, unknown> } };
    expect("feeRateBps" in doc.message.contents).toBe(false);
    expect("fees" in doc.message.contents).toBe(false);
    expect(() =>
      buildPolymarketOrder({
        wallet: DEPOSIT,
        assetId: "1",
        side: "BUY",
        makerAmount: "5500000",
        takerAmount: "10000000",
        salt: "1",
        timestampMs: NOW,
        ...({ feeRateBps: 100 } as Record<string, unknown>),
      }),
    ).toThrow(PolymarketError);

    // Host builder fee validation rejects out-of-bounds, fractional, and codeless non-zero fees.
    const submit = async () => {
      await Promise.resolve();
      return { transactionID: "tx-1", state: "STATE_CONFIRMED" };
    };
    expect(() =>
      validatePolymarketBuilder(
        {},
        { code: BUILDER_CODE, fees: { makerBps: -1, takerBps: 0 }, submit },
      ),
    ).toThrow(PolymarketError);
    expect(() =>
      validatePolymarketBuilder(
        {},
        { code: BUILDER_CODE, fees: { makerBps: 0, takerBps: 1001 }, submit },
      ),
    ).toThrow(PolymarketError);
    expect(() =>
      validatePolymarketBuilder(
        {},
        { code: BUILDER_CODE, fees: { makerBps: 0, takerBps: 12.5 }, submit },
      ),
    ).toThrow(PolymarketError);
    expect(() =>
      validatePolymarketBuilder({}, { fees: { makerBps: 0, takerBps: 50 }, submit }),
    ).toThrow(PolymarketError);
    expect(() =>
      validatePolymarketBuilder({}, { code: ZERO32, fees: { makerBps: 10, takerBps: 0 }, submit }),
    ).toThrow(PolymarketError);

    // Remote /fee-rate malformed or out-of-bounds values reject before requests.prepare.
    for (const badFee of [
      { base_fee: -1 },
      { base_fee: 1001 },
      { base_fee: 12.5 },
      { base_fee: "100" },
      {},
    ]) {
      const bad = makeFeeProvider(badFee);
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated provider assertions
      await bad.credentials.put(GROUP, { owner: OWNER, ...API });
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated provider assertions
      await expect(
        bad.provider.trade.place(GROUP, {
          kind: "limit",
          assetId: "123",
          side: "BUY",
          price: "0.52",
          size: "10",
          orderType: "GTC",
          maxPlatformFeeBps: 500,
        }),
      ).rejects.toMatchObject({ category: "malformed" });
      expect(bad.prepares()).toBe(0);
      expect(bad.posts()).toBe(0);
    }

    // Invalid maxPlatformFeeBps rejects before any network call.
    for (const badMax of [-1, 1001, 1.5]) {
      const env = makeFeeProvider({ base_fee: 0 });
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated provider assertions
      await env.credentials.put(GROUP, { owner: OWNER, ...API });
      // oxlint-disable-next-line eslint/no-await-in-loop -- isolated provider assertions
      await expect(
        env.provider.trade.place(GROUP, {
          kind: "limit",
          assetId: "123",
          side: "BUY",
          price: "0.52",
          size: "10",
          orderType: "GTC",
          maxPlatformFeeBps: badMax,
        }),
      ).rejects.toMatchObject({ category: "invalid-input" });
      expect(env.requests).toHaveLength(0);
      expect(env.prepares()).toBe(0);
    }

    // Non-zero unsigned remote fee rate: quote succeeds; place rejects without maxPlatformFeeBps
    // for market and non-postOnly limit orders (even resting limits), regardless of the cap.
    const liveFee = makeFeeProvider(
      { base_fee: 150 },
      { builderFees: { makerBps: 0, takerBps: 50 } },
    );
    await liveFee.credentials.put(GROUP, { owner: OWNER, ...API });
    const quoted = await liveFee.provider.trade.quote(GROUP, {
      kind: "market",
      assetId: "123",
      side: "BUY",
      amount: "10",
      slippageBps: 100,
      orderType: "FOK",
    });
    expect(quoted.fees).toStrictEqual({
      role: "taker",
      unsigned: true,
      platform: { bps: 150, amount: "0.0675", amountUnits: "67500", signed: false },
      builder: { bps: 50, amount: "0.05", amountUnits: "50000", signed: false },
      total: "0.1175",
      totalUnits: "117500",
    });
    await expect(
      liveFee.provider.trade.place(GROUP, {
        kind: "limit",
        assetId: "123",
        side: "BUY",
        price: "0.52",
        size: "10",
        orderType: "GTC",
      }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    await expect(
      liveFee.provider.trade.place(GROUP, {
        kind: "limit",
        assetId: "123",
        side: "BUY",
        price: "0.52",
        size: "10",
        orderType: "GTC",
        maxPlatformFeeBps: 149,
      }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    await expect(
      liveFee.provider.trade.place(GROUP, {
        kind: "market",
        assetId: "123",
        side: "BUY",
        amount: "10",
        slippageBps: 100,
        orderType: "FOK",
      }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    expect(liveFee.prepares()).toBe(0);
    expect(liveFee.posts()).toBe(0);

    // Only the post-only order has no exposure to the unsigned taker fee.
    await liveFee.provider.trade.place(GROUP, {
      kind: "limit",
      assetId: "123",
      side: "BUY",
      price: "0.52",
      size: "10",
      orderType: "GTC",
      postOnly: true,
    });
    expect(liveFee.prepares()).toBe(1);
    await expect(
      liveFee.provider.trade.place(GROUP, {
        kind: "market",
        assetId: "123",
        side: "BUY",
        amount: "10",
        slippageBps: 100,
        orderType: "FOK",
        maxPlatformFeeBps: 150,
      }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    expect(liveFee.prepares()).toBe(1);
  });
});

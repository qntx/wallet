import { TransportError } from "@nktkas/hyperliquid";
import * as exchange from "@nktkas/hyperliquid/api/exchange";
import * as sdk from "@nktkas/hyperliquid/api/info";
import {
  l2Book,
  candle as subCandle,
  clearinghouseState,
  openOrders,
  userFills,
  trades,
  spotState,
} from "@nktkas/hyperliquid/api/subscription";
import { expect, it, vi } from "vite-plus/test";

import { createHyperliquidAccount } from "../src/apps/hyperliquid/account.ts";
import { createHyperliquidClock } from "../src/apps/hyperliquid/clock.ts";
import { HyperliquidError } from "../src/apps/hyperliquid/errors.ts";
import { createHyperliquidMarkets } from "../src/apps/hyperliquid/markets.ts";
import { createHyperliquidSocket } from "../src/apps/hyperliquid/socket.ts";
import type { AppSocket, HyperliquidSocket } from "../src/apps/hyperliquid/socket.ts";
import { createHyperliquidUserSigned } from "../src/apps/hyperliquid/user-signed.ts";
import {
  hasOnlyKeys,
  info,
  isCloid,
  isDecimal,
  isHex40,
  isNonNegInt,
  isPositiveDecimal,
  isRecord,
  readNumber,
  readString,
  subscribe,
} from "../src/apps/hyperliquid/wire.ts";

const user = `0x${"aB".repeat(20)}`;
const builder = `0x${"Bc".repeat(20)}`;
const coin = "BTC";
const dex = "xyz";
const candle = { coin, interval: "1h", startTime: "42", endTime: 100 } as const;
const book = { coin, nSigFigs: 5, mantissa: 2 } as const;
const stop = new Error("captured at dispatch");
const request = vi.fn(async (_endpoint: string, _payload: unknown): Promise<never> => {
  return Promise.reject(stop);
});
const config = { transport: { isTestnet: false, request } };
const markets = createHyperliquidMarkets(config);
const account = createHyperliquidAccount(config);

async function reads(): Promise<void> {
  const pairs = [
    [markets.perps({ dex }), sdk.metaAndAssetCtxs(config, { dex })],
    [markets.spot(), sdk.spotMetaAndAssetCtxs(config)],
    [markets.book(book), sdk.l2Book(config, book)],
    [markets.book({ coin }), sdk.l2Book(config, { coin })],
    ...([2, 3, 4, 5, null] as const).map((nSigFigs) => [
      markets.book({ coin, nSigFigs, mantissa: null }),
      sdk.l2Book(config, { coin, nSigFigs, mantissa: null }),
    ]),
    [markets.candles(candle), sdk.candleSnapshot(config, candle)],
    [markets.trades({ coin }), sdk.recentTrades(config, { coin })],
    [markets.fundingHistory(candle), sdk.fundingHistory(config, candle)],
    [markets.predictedFundings(), sdk.predictedFundings(config)],
    [markets.mids(), sdk.allMids(config)],
    [account.state({ user, dex }), sdk.clearinghouseState(config, { user, dex })],
    [account.spot({ user }), sdk.spotClearinghouseState(config, { user })],
    [account.openOrders({ user }), sdk.frontendOpenOrders(config, { user })],
    [
      account.fills({ user, aggregateByTime: true }),
      sdk.userFills(config, { user, aggregateByTime: true }),
    ],
    [account.funding({ user }), sdk.userFunding(config, { user })],
    [
      account.funding({ user, startTime: "0", endTime: null }),
      sdk.userFunding(config, { user, startTime: "0", endTime: null }),
    ],
    [account.portfolio(user), sdk.portfolio(config, { user })],
    [account.rateLimit(user), sdk.userRateLimit(config, { user })],
    [account.fees(user), sdk.userFees(config, { user })],
    ...[0, "123", `0x${"af".repeat(16)}`].map((oid) => [
      account.orderStatus({ user, oid }),
      sdk.orderStatus(config, { user, oid }),
    ]),
    [account.extraAgents(user), sdk.extraAgents(config, { user })],
    [account.maxBuilderFee(user, builder), sdk.maxBuilderFee(config, { user, builder })],
    [account.role(user), sdk.userRole(config, { user })],
    [info(config, "historicalOrders", { user }), sdk.historicalOrders(config, { user })],
  ];
  await Promise.all(pairs.flat().map(async (p) => expect(p).rejects.toBe(stop)));
  const { calls } = request.mock;
  expect(calls).toHaveLength(pairs.length * 2);
  for (const i of pairs.keys()) {
    expect(calls[2 * i]?.slice(0, 2)).toStrictEqual(calls[2 * i + 1]?.slice(0, 2));
  }
  request.mockClear();
}

const socketRig = () => {
  const sent: string[] = [];
  const ws: AppSocket & { readyState: number } = {
    readyState: 0,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => sent.push(data),
    close: () => undefined,
  };
  const socket = createHyperliquidSocket({
    network: "Mainnet",
    socket: () => ws,
    random: () => new Uint8Array(1),
    setTimer: () => () => undefined,
  });
  return { socket, sent, ws };
};

it("aborting one pending subscriber leaves the shared confirmation intact", async () => {
  const { socket, ws, sent } = socketRig();
  const payload = { type: "trades", coin };
  const controller = new AbortController();
  const first = socket.subscribe("trades", payload, () => undefined, { signal: controller.signal });
  const second = socket.subscribe("trades", payload, () => undefined);
  ws.readyState = 1;
  ws.onopen?.();
  controller.abort();
  ws.onmessage?.({
    data: JSON.stringify({ channel: "subscriptionResponse", data: { subscription: payload } }),
  });
  await expect(first).rejects.toBeInstanceOf(TransportError);
  const active = await second;
  await active.unsubscribe();
  expect(sent.map((s) => JSON.parse(s).method)).toStrictEqual(["subscribe", "unsubscribe"]);
  socket.close();
});

async function frames(
  start: (transport: HyperliquidSocket, listener: (event: unknown) => void) => Promise<unknown>,
  samples: unknown[],
) {
  const { socket, sent, ws } = socketRig();
  const received: unknown[] = [];
  const pending = start(socket, (event) => received.push(event));
  ws.onopen?.();
  const { subscription } = JSON.parse(sent[0]!);
  const push = (channel: string, data: unknown) =>
    ws.onmessage?.({ data: JSON.stringify({ channel, data }) });
  push("subscriptionResponse", { subscription });
  await pending;
  for (const sample of samples) {
    push(subscription.type, sample);
  }
  socket.close();
  return { subscription, received };
}

async function channels(): Promise<void> {
  const subscriptions = {
    l2Book,
    candle: subCandle,
    clearinghouseState,
    openOrders,
    userFills,
    trades,
    spotState,
  };
  const other = { coin: "ETH" };
  const owner = user.toLowerCase();
  const accounts = [
    { user: owner, dex: "" },
    { user: owner, dex },
    { user: builder, dex: "" },
  ];
  const cases = [
    ["l2Book", { coin }, [{ coin }, other]],
    ["l2Book", { ...book, fast: true }, [{ coin }, other]],
    ["trades", { coin }, [[{ coin }], [other], [], { coin }]],
    [
      "candle",
      { coin, interval: "1h" },
      [
        { s: coin, i: "1h" },
        { s: coin, i: "1m" },
        { s: "ETH", i: "1h" },
      ],
    ],
    ["clearinghouseState", { user }, accounts],
    ["spotState", { user }, accounts],
    ["spotState", { user, ignorePortfolioMargin: true }, accounts],
    ["openOrders", { user, dex }, accounts],
    ["userFills", { user }, accounts],
    ["userFills", { user, aggregateByTime: true }, accounts],
  ] as const;
  await Promise.all(
    cases.map(async ([type, params, samples]) => {
      const actual = await frames(
        async (t, listener) => subscribe(t, type, params, listener),
        [...samples],
      );
      const expected = await frames(
        async (transport, listener) =>
          subscriptions[type]({ transport }, { user, coin, interval: "1h", ...params }, listener),
        [...samples],
      );
      expect(actual).toStrictEqual(expected);
    }),
  );
}

async function invalid(): Promise<void> {
  const { socket } = socketRig();
  const dispatch = vi.spyOn(socket, "subscribe");
  const listen = () => undefined;
  const badNumbers = [-1, 1.2, Number.NaN, 2 ** 53, "-1", "", "0x1"];
  const calls = [
    ...["0xabc", `0x${"g".repeat(40)}`, `${user}0`].flatMap((bad) => [
      account.state({ user: bad }),
      account.maxBuilderFee(user, bad),
      info(config, "historicalOrders", { user: bad }),
      subscribe(socket, "openOrders", { user: bad }, listen),
    ]),
    ...badNumbers.flatMap((n) => [
      account.orderStatus({ user, oid: n }),
      markets.candles({ ...candle, startTime: n }),
      markets.fundingHistory({ coin, startTime: 0, endTime: n }),
      account.funding({ user, startTime: n }),
    ]),
    ...["A".repeat(32), "a".repeat(31), "g".repeat(32)].map(async (hex) =>
      account.orderStatus({ user, oid: `0x${hex}` }),
    ),
    ...[{ coin: "" }, { coin: 3 }, { coin, nSigFigs: 6 }, { coin, mantissa: 3 }].flatMap((bad) => [
      info(config, "l2Book", bad),
      subscribe(socket, "l2Book", bad, listen),
    ]),
    ...["2m", "constructor", "1Y"].flatMap((interval) => [
      info(config, "candleSnapshot", { ...candle, interval }),
      subscribe(socket, "candle", { coin, interval }, listen),
    ]),
    info(config, "userFills", { user, aggregateByTime: 1 }),
    subscribe(socket, "userFills", { user, aggregateByTime: "false" }, listen),
    subscribe(socket, "clearinghouseState", { user, dex: 1 }, listen),
  ];
  socket.close();
  await Promise.all(
    calls.map(async (call) => {
      await expect(call).rejects.toBeInstanceOf(HyperliquidError);
      await expect(call).rejects.toMatchObject({ category: "invalid-input" });
    }),
  );
  expect(dispatch).not.toHaveBeenCalled();
  await expect(subscribe(socket, "trades", { coin }, listen)).rejects.toBeInstanceOf(
    TransportError,
  );
}

async function signing(): Promise<void> {
  const now = () => 1000;
  const clock = createHyperliquidClock(now);
  clock.record(500, 1000, 1000);
  const docs: string[] = [];
  const actions = createHyperliquidUserSigned({
    ...config,
    network: "Mainnet",
    clock,
    markets,
    ownerOf: async () => Promise.resolve(user),
    requests: {
      prepare: async (input) => {
        if (input.method === "evm-sign" && input.request.kind === "evm.typed-data") {
          docs.push(input.request.typedData);
        }
        return Promise.reject(stop);
      },
      outcome: async () => Promise.reject(stop),
      reject: () => undefined,
    },
  });
  const group = { walletId: "w", groupIndex: 0 };
  const send = { destination: user, amount: "2" };
  await Promise.all(
    [
      actions.approveAgent(group, { agentAddress: user, agentName: "agent" }),
      actions.approveBuilderFee(group, { builder, maxFeeRate: "0.01%" }),
      actions.usdClassTransfer(group, { amount: "2", toPerp: true }),
      actions.usdSend(group, send),
      actions.spotSend(group, { ...send, token: "token" }),
      actions.withdraw(group, send),
    ].map(async (p) => expect(p).rejects.toBe(stop)),
  );
  expect(
    docs.map((doc) => {
      const { primaryType, types } = JSON.parse(doc);
      return { [primaryType]: types[primaryType] };
    }),
  ).toStrictEqual([
    exchange.ApproveAgentTypes,
    exchange.ApproveBuilderFeeTypes,
    exchange.UsdClassTransferTypes,
    exchange.UsdSendTypes,
    exchange.SpotSendTypes,
    exchange.Withdraw3Types,
  ]);
}

it("matches @nktkas/hyperliquid wire payloads, filters, and EIP-712 types while rejecting invalid inputs", async () => {
  await reads();
  await channels();
  await invalid();
  expect(request).not.toHaveBeenCalled();
  await signing();
});

it("validates shared primitives strictly for downstream callers", () => {
  expect(isRecord({})).toBe(true);
  expect(isRecord([])).toBe(false);
  expect(isRecord(null)).toBe(false);
  expect(isNonNegInt(0)).toBe(true);
  expect(isNonNegInt(-1)).toBe(false);
  expect(isNonNegInt(1.5)).toBe(false);
  expect(isNonNegInt(2 ** 53)).toBe(false);
  expect(isDecimal("0")).toBe(true);
  expect(isDecimal("12.34")).toBe(true);
  expect(isDecimal("-1")).toBe(false);
  expect(isDecimal(".5")).toBe(false);
  expect(isDecimal("1.")).toBe(false);
  expect(isPositiveDecimal("0")).toBe(false);
  expect(isPositiveDecimal("0.00")).toBe(false);
  expect(isPositiveDecimal("0.01")).toBe(true);
  expect(isHex40(user)).toBe(true);
  expect(isHex40("0x123")).toBe(false);
  expect(isCloid(`0x${"af".repeat(16)}`)).toBe(true);
  expect(isCloid(`0x${"AF".repeat(16)}`)).toBe(false);
  expect(hasOnlyKeys({ a: 1, b: 2 }, ["a", "b", "c"])).toBe(true);
  expect(hasOnlyKeys({ a: 1, d: 2 }, ["a", "b"])).toBe(false);
  expect(readString("ok")).toBe("ok");
  expect(readString(1)).toBeUndefined();
  expect(readNumber(42)).toBe(42);
  expect(readNumber(Number.NaN)).toBeUndefined();
  expect(readNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
});

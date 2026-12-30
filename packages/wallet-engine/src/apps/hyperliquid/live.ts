import type { ISubscription } from "@nktkas/hyperliquid";
import type { CandleSnapshotResponse, RecentTradesResponse } from "@nktkas/hyperliquid/api/info";
import type {
  L2BookEvent,
  OpenOrdersEvent,
  SpotStateEvent,
  UserFillsEvent,
  ClearinghouseStateEvent,
  CandleParameters,
} from "@nktkas/hyperliquid/api/subscription";

import type { Wallet } from "@qntx/wallet";

import type { SetTimer } from "../spi.ts";
import type { HyperliquidGroup } from "./agents.ts";
import type { HyperliquidSocket } from "./socket.ts";
import { payloadContains } from "./socket.ts";
import type { createHyperliquidTransport } from "./transport.ts";
import { info, intervalMs, subscribe } from "./wire.ts";
import type { Events } from "./wire.ts";

/** What a live view reports — `data` is kept while `stale`, never while absent. */
export type LiveState<T> = {
  readonly status: "connecting" | "live" | "stale";
  readonly data: T | undefined;
  readonly updatedAt: number | undefined;
};

export type LiveView<T> = {
  readonly getState: () => LiveState<T>;
  /** Listener on every state change; returns an unsubscribe. */
  readonly subscribe: (listener: (state: LiveState<T>) => void) => () => void;
  /**
   * Drops the subscription and never updates again. Market views keep their last state; account
   * views (`account`, `spotState`, `openOrders`, `fills`) report `stale` with no data.
   */
  readonly close: () => Promise<void>;
};

export type HyperliquidLive = {
  /** Full L2 book — every `l2Book` frame is a complete snapshot and replaces `data`. */
  readonly book: (
    coin: string,
    // oxlint-disable-next-line typescript/no-restricted-types -- the SDK's parameter type is `| null`
    params?: { readonly nSigFigs?: 2 | 3 | 4 | 5 | null },
  ) => LiveView<L2BookEvent>;
  /** Trades over an HTTP snapshot, deduplicated by `tid`, newest first, capped at 100. */
  readonly trades: (coin: string) => LiveView<RecentTradesResponse>;
  /** Candles — `candle` frames upserted by `t` over an HTTP `candleSnapshot` window. */
  readonly candles: (
    coin: string,
    interval: CandleParameters["interval"],
  ) => LiveView<CandleSnapshotResponse>;
  /** Full margin state — every `clearinghouseState` frame replaces `data`. */
  readonly account: (group: HyperliquidGroup) => LiveView<ClearinghouseStateEvent>;
  /** Full spot state — every `spotState` frame replaces `data`. */
  readonly spotState: (group: HyperliquidGroup) => LiveView<SpotStateEvent>;
  /** Full open-orders state — every `openOrders` frame replaces `data`. */
  readonly openOrders: (group: HyperliquidGroup) => LiveView<OpenOrdersEvent>;
  /** The first `isSnapshot` replaces the fills; later frames prepend deduplicated by `tid`. */
  readonly fills: (group: HyperliquidGroup) => LiveView<UserFillsEvent["fills"]>;
};

export type HyperliquidLiveOptions = {
  readonly socket: HyperliquidSocket;
  readonly transport: ReturnType<typeof createHyperliquidTransport>;
  readonly ownerOf: (group: HyperliquidGroup) => Promise<string>;
  readonly now: () => number;
  readonly setTimer: SetTimer;
  readonly random: (length: number) => Uint8Array;
  readonly wallet: Wallet;
  readonly sighted?: (user: string, entry: OpenOrdersEvent | UserFillsEvent) => void;
};

const dedupeByTid = <T extends { readonly tid: number }>(list: T[]): T[] => {
  const seen = new Set<number>();
  return list.filter(({ tid }) => {
    if (seen.has(tid)) {
      return false;
    }
    seen.add(tid);
    return true;
  });
};

const replace = <T>(message: T) => message;

export function createHyperliquidLive(options: HyperliquidLiveOptions): HyperliquidLive {
  const { socket, ownerOf, now, setTimer, random, wallet } = options;

  // A confirmation opens a new snapshot generation. Buffer deltas until its HTTP read lands;
  // never let an earlier read replace data after a reconnect, close or lock.
  const view = <K extends keyof Events, T>(
    channel: K,
    source: { group: HyperliquidGroup } | { coin: string; interval?: string; nSigFigs?: unknown },
    reduce: (message: Events[K], current: T | undefined, user: string) => T | undefined,
    snapshot?: () => Promise<T>,
  ): LiveView<T> => {
    const listeners = new Set<(state: LiveState<T>) => void>();
    let state: LiveState<T> = { status: "connecting", data: undefined, updatedAt: undefined };
    let closed = false;
    let generation = 0;
    let sub: ISubscription | undefined;
    let user = "";
    let params: unknown;
    const buffered: Array<Events[K]> = [];
    const emit = (next: LiveState<T>): void => {
      state = next;
      for (const listener of listeners) {
        listener(state);
      }
    };
    const live = (data: T): void => emit({ status: "live", data, updatedAt: now() });
    const stale = (): void => {
      generation += 1;
      if (!closed) {
        emit({ ...state, status: "stale" });
      }
    };
    const confirmed = async (): Promise<void> => {
      const gen = ++generation;
      buffered.length = 0;
      emit({ ...state, status: "connecting" });
      if (!snapshot) {
        return;
      }
      for (let attempt = 0; ; attempt += 1) {
        if (gen !== generation) {
          return;
        }
        let data: T;
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- retry one snapshot at a time.
          data = await snapshot();
        } catch {
          if (gen !== generation) {
            return;
          }
          const delay = Math.min(30000, 500 * 2 ** attempt);
          // oxlint-disable-next-line eslint/no-await-in-loop -- back off before the next fetch.
          await new Promise<void>((resolve) => {
            setTimer(delay + Math.floor(((random(1)[0] ?? 0) / 256) * delay), resolve);
          });
          continue;
        }
        if (gen !== generation) {
          return;
        }
        for (const message of buffered.splice(0)) {
          data = reduce(message, data, user) ?? data;
        }
        live(data);
        return;
      }
    };
    const offConfirmed = socket.onConfirmed((type, payload) => {
      if (type === channel && payloadContains(params, payload)) {
        void confirmed();
      }
    });
    const offStatus = socket.onStatus((next) => {
      if (next === "closed") {
        stale();
      }
    });
    const started = (async () => {
      try {
        if ("group" in source) {
          user = await ownerOf(source.group);
          params = { user };
        } else {
          params = source;
        }
        sub = await subscribe(
          socket,
          channel,
          params,
          (message) => {
            if (closed) {
              return;
            }
            if (snapshot && state.status !== "live") {
              buffered.push(message);
              return;
            }
            const data = reduce(message, state.data, user);
            if (data !== undefined) {
              live(data);
            }
          },
          stale,
        );
      } catch {
        stale();
      }
    })();
    let offLock: (() => void) | undefined;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      generation += 1;
      offConfirmed();
      offStatus();
      offLock?.();
      if ("group" in source) {
        emit({ status: "stale", data: undefined, updatedAt: undefined });
      } else if (state.status !== "stale") {
        emit({ ...state, status: "stale" });
      }
      await started;
      await sub?.unsubscribe();
    };
    if ("group" in source) {
      const lock = (): void => {
        if (wallet.getSnapshot().vault.status !== "unlocked") {
          void close();
        }
      };
      offLock = wallet.subscribe(lock);
      lock();
    }
    return {
      getState: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      close,
    };
  };

  return {
    book: (coin, params) => view("l2Book", { coin, nSigFigs: params?.nSigFigs ?? null }, replace),
    trades: (coin) =>
      view<"trades", RecentTradesResponse>(
        "trades",
        { coin },
        (batch, current) =>
          dedupeByTid([...[...batch].reverse(), ...(current ?? [])]).slice(0, 100),
        async () =>
          dedupeByTid(await info<RecentTradesResponse>(options, "recentTrades", { coin })).slice(
            0,
            100,
          ),
      ),
    candles: (coin, interval) =>
      view<"candle", CandleSnapshotResponse>(
        "candle",
        { coin, interval },
        (message, current) =>
          [...(current ?? []).filter((c) => c.t !== message.t), message].sort((a, b) => a.t - b.t),
        async () => {
          const endTime = now();
          return info(options, "candleSnapshot", {
            coin,
            interval,
            startTime: Math.max(0, endTime - intervalMs(interval) * 200),
            endTime,
          });
        },
      ),
    account: (group) => view("clearinghouseState", { group }, replace),
    spotState: (group) => view("spotState", { group }, replace),
    openOrders: (group) =>
      view("openOrders", { group }, (message, _, user) => {
        options.sighted?.(user, message);
        return message;
      }),
    fills: (group) =>
      view<"userFills", UserFillsEvent["fills"]>(
        "userFills",
        { group },
        (message, current, user) => {
          options.sighted?.(user, message);
          if (message.isSnapshot === true) {
            return dedupeByTid(message.fills);
          }
          return current && dedupeByTid([...message.fills, ...current]);
        },
      ),
  };
}

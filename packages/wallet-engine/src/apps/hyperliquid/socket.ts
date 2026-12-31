/** Hyperliquid's subscription protocol over the reconnecting apps socket core. */
import { TransportError } from "@nktkas/hyperliquid";
import type { ISubscription, ISubscriptionTransport } from "@nktkas/hyperliquid";

import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import { createAppSocketCore } from "../spi.ts";
import type { AppSocket, AppSocketStatus, SetTimer } from "../spi.ts";
import { isRecord, networks, readRecord, readString, watch } from "./wire.ts";

export type { AppSocket } from "../spi.ts";
export type HyperliquidSocketOptions = {
  readonly network: HyperliquidNetwork;
  readonly socket: (url: string) => AppSocket;
  readonly setTimer: SetTimer;
  readonly random: (length: number) => Uint8Array;
};
export type HyperliquidSocketStatus = AppSocketStatus;
export type HyperliquidSocket = ISubscriptionTransport & {
  readonly isTestnet: boolean;
  /** Current connection status. */
  readonly status: () => HyperliquidSocketStatus;
  /** Subscribe to status transitions; returns an unsubscribe. */
  readonly onStatus: (listener: (status: HyperliquidSocketStatus) => void) => () => void;
  /** Each initial confirmation and re-confirmation after reconnect, with the subscribed payload. */
  readonly onConfirmed: (listener: (channel: string, payload: unknown) => void) => () => void;
  /** Ends every subscription and prevents reconnects. */
  readonly close: () => void;
};

const fold = (v: unknown) =>
  typeof v === "string" && /^0x[\da-f]+$/i.test(v) ? v.toLowerCase() : v;
// JSON walks nested records and arrays. fromEntries keeps __proto__ an own data key.
const normalize = (_key: string, v: unknown) =>
  isRecord(v)
    ? Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, v[k]]),
      )
    : fold(v);
/** Number of matching leaves, or -1 for a mismatch. Arrays must match in length too. */
export function specificity(subset: unknown, echo: unknown): number {
  if (Array.isArray(subset)) {
    if (!Array.isArray(echo) || subset.length !== echo.length) {
      return -1;
    }
  } else if (!isRecord(subset)) {
    return fold(subset) === fold(echo) ? 1 : -1;
  } else if (!isRecord(echo)) {
    return -1;
  }
  let count = 0;
  const values = new Map<string, unknown>(Object.entries(echo));
  for (const [key, value] of Object.entries(subset)) {
    const score = specificity(value, values.get(key));
    if (score < 0) {
      return -1;
    }
    count += score;
  }
  return count;
}
function parse(raw: string) {
  try {
    return readRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
const userOf = (payload: unknown) => readString(readRecord(payload)?.["user"])?.toLowerCase();

type Subscriber = {
  event: (event: CustomEvent<never>) => void;
  confirm: () => void;
  fail: (error: TransportError) => void;
};
type Entry = {
  channel: string;
  payload: unknown;
  listeners: Set<Subscriber>;
  confirmed: boolean;
  cancel: () => void;
};
export function createHyperliquidSocket(options: HyperliquidSocketOptions): HyperliquidSocket {
  const entries = new Map<string, Entry>();
  const confirmed = new Set<(channel: string, payload: unknown) => void>();
  const send = (method: "subscribe" | "unsubscribe", subscription: unknown): void =>
    core.send(JSON.stringify({ method, subscription }));
  const fail = (id: string, message: string): void => {
    const entry = entries.get(id);
    if (!entry) {
      return;
    }
    entries.delete(id);
    entry.cancel();
    const error = new TransportError(message);
    for (const sub of entry.listeners) {
      sub.fail(error);
    }
  };
  const onMessage = (raw: string): void => {
    const frame = parse(raw);
    if (!frame) {
      return;
    }
    const { channel, data } = frame;
    if (channel === "subscriptionResponse") {
      const echo = readRecord(data)?.["subscription"];
      // More specific pending payloads win when the echo includes server defaults.
      let entry: Entry | undefined;
      let best = -1;
      for (const candidate of entries.values()) {
        if (candidate.confirmed) {
          continue;
        }
        const score = specificity(candidate.payload, echo);
        if (score > best) {
          best = score;
          entry = candidate;
        }
      }
      if (entry) {
        entry.cancel();
        entry.confirmed = true;
        for (const sub of entry.listeners) {
          sub.confirm();
        }
        for (const listener of confirmed) {
          listener(entry.channel, entry.payload);
        }
      }
      return;
    }
    if (channel === "error") {
      const text = readString(data) ?? JSON.stringify(data ?? "");
      for (const [id, entry] of entries) {
        if (
          !entry.confirmed &&
          (/Already subscribed|Invalid subscription/.test(text) ||
            text.includes(id.slice(entry.channel.length + 1)))
        ) {
          fail(id, text);
          break;
        }
      }
      return;
    }
    for (const entry of entries.values()) {
      if (entry.channel === channel && entry.confirmed) {
        // The SDK interface names a DOM event but non-DOM hosts only supply detail.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- heterogeneous SDK listeners consume only detail.
        const event = { detail: data } as CustomEvent<never>;
        for (const sub of entry.listeners) {
          sub.event(event);
        }
      }
    }
  };
  const core = createAppSocketCore({
    ...options,
    url: networks[options.network].ws,
    heartbeat: {
      intervalMs: 30000,
      pongTimeoutMs: 10000,
      ping: JSON.stringify({ method: "ping" }),
      isPong: (raw) => parse(raw)?.["channel"] === "pong",
    },
    onMessage,
    onOpen: () => {
      for (const entry of entries.values()) {
        entry.confirmed = false;
        send("subscribe", entry.payload);
      }
    },
    onUserClose: () => {
      for (const id of entries.keys()) {
        fail(id, "socket closed");
      }
    },
  });
  return {
    isTestnet: options.network === "Testnet",
    status: core.status,
    onStatus: core.onStatus,
    close: core.close,
    onConfirmed: (listener) => watch(confirmed, listener),
    subscribe: async <T>(
      channel: string,
      payload: unknown,
      event: (data: CustomEvent<T>) => void,
      call?: { signal?: AbortSignal; onError?: (error: TransportError) => void },
    ): Promise<ISubscription> => {
      const signal = call?.signal;
      if (core.closedByUser() || signal?.aborted === true) {
        throw new TransportError("subscription closed");
      }
      const id = `${channel}:${JSON.stringify(payload, normalize)}`;
      const existing = entries.get(id);
      if (!existing) {
        if (entries.size >= 1000) {
          throw new TransportError("1000-subscription limit");
        }
        const users = new Set([userOf(payload)]);
        for (const entry of entries.values()) {
          users.add(userOf(entry.payload));
        }
        users.delete(undefined);
        if (users.size > 10) {
          throw new TransportError("10-user limit");
        }
      }
      const entry: Entry = existing ?? {
        channel,
        payload,
        confirmed: false,
        listeners: new Set(),
        cancel: options.setTimer(10000, () => fail(id, "subscription timeout")),
      };
      // Every caller owns a listener and a separate confirmation promise, even on a shared id.
      return new Promise((resolve, reject) => {
        let pending = true;
        const abort = () => sub.fail(new TransportError("subscription aborted"));
        const remove = () => {
          signal?.removeEventListener("abort", abort);
          if (
            entry.listeners.delete(sub) &&
            entry.listeners.size === 0 &&
            entries.get(id) === entry
          ) {
            entries.delete(id);
            entry.cancel();
            if (core.readyState() === 1) {
              send("unsubscribe", entry.payload);
            }
          }
        };
        const sub: Subscriber = {
          event,
          confirm: () => {
            pending = false;
            resolve({
              unsubscribe: async () => {
                remove();
                await Promise.resolve();
              },
            });
          },
          fail: (error) => {
            remove();
            if (pending) {
              reject(error);
            } else {
              call?.onError?.(error);
            }
          },
        };
        signal?.addEventListener("abort", abort);
        entry.listeners.add(sub);
        if (entry.confirmed) {
          sub.confirm();
        }
        if (!existing) {
          entries.set(id, entry);
          core.connect();
          if (core.readyState() === 1) {
            send("subscribe", payload);
          }
        }
      });
    },
  };
}

import type { IRequestTransport } from "@nktkas/hyperliquid";

import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

import { timeoutSignal } from "../spi.ts";
import type { SetTimer } from "../spi.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import { networks } from "./wire.ts";

export const REQUEST_TIMEOUT_MS = 10_000;

export type HyperliquidTransportOptions = {
  readonly network: HyperliquidNetwork;
  readonly fetch: typeof globalThis.fetch;
  readonly setTimer: SetTimer;
  readonly now: () => number;
  readonly clock: HyperliquidClock;
  readonly timeoutMs?: number;
};

/**
 * The SDK `IRequestTransport` over the injected `fetch` — never the global one — with a timeout on
 * the injected timer. Every response's `Date` header feeds the clock. A deadline miss surfaces as
 * `HyperliquidError("timeout")`, never a generic network error: an /exchange post that timed out
 * may still have committed.
 */
export function createHyperliquidTransport(
  options: HyperliquidTransportOptions,
): IRequestTransport {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const base = networks[options.network].http;
  return {
    isTestnet: options.network === "Testnet",
    request: async <T>(endpoint: "info" | "exchange", payload: unknown, signal?: AbortSignal) => {
      const requestStart = options.now();
      const bound = timeoutSignal(timeoutMs, options.setTimer);
      signal?.addEventListener("abort", bound.abort);
      const post = `POST /${endpoint}`;
      try {
        const response = await options.fetch(`${base}/${endpoint}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: bound.signal,
        });
        const serverMs = Date.parse(response.headers.get("date") ?? "");
        if (Number.isFinite(serverMs)) {
          options.clock.record(serverMs, requestStart, options.now());
        }
        if (!response.ok) {
          throw new HyperliquidError("unavailable", `${post} answered ${response.status}`);
        }
        try {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- IRequestTransport<T> passes the parsed JSON through to its caller
          return (await response.json()) as T;
        } catch (error) {
          throw new HyperliquidError("network", `${post} answered non-JSON`, error);
        }
      } catch (error) {
        if (error instanceof HyperliquidError) {
          throw error;
        }
        const category = bound.signal.aborted && signal?.aborted !== true ? "timeout" : "network";
        throw new HyperliquidError(category, `${post} failed`, error);
      } finally {
        bound.cancel();
        signal?.removeEventListener("abort", bound.abort);
      }
    },
  };
}

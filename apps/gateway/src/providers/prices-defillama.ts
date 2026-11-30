import * as z from "zod/mini";

import { parseWith } from "@qntx/wallet-engine/gateway/contract";
import type { FiatCurrency, PriceHistoryRange } from "@qntx/wallet-engine/gateway/contract";

import { requestCost } from "../budget/costs.ts";
import type { ResolvedProvider } from "../types.ts";
import { ProviderFailure } from "./forward.ts";
import type { UpstreamResponse } from "./forward.ts";
import { PRICE_HISTORY_RANGE, providerHistoryJson } from "./price-history.ts";
import type { PriceHistorySource, RawSeries } from "./price-history.ts";
import type { PriceTarget } from "./prices-assets.ts";
import { providerJson } from "./prices.ts";
import type { PriceSource, RawQuote } from "./prices.ts";

export const DEFILLAMA_API = "https://coins.llama.fi";

/**
 * DefiLlama's own score for a price; below this the quote is dropped. Every recorded answer, the
 * `coingecko:` keys and chain tokens alike, scored 0.999 — a thin DEX-derived price scores lower.
 */
export const MIN_DEFILLAMA_CONFIDENCE = 0.9;

const currentPrices = z.object({
  coins: z.record(
    z.string(),
    z.object({ price: z.number(), timestamp: z.number(), confidence: z.optional(z.number()) }),
  ),
});

const percentages = z.object({ coins: z.record(z.string(), z.number()) });

const parsed = async <S extends z.ZodMiniType>(
  schema: S,
  response: UpstreamResponse,
): Promise<z.output<S>> => {
  const body = parseWith(schema, await providerJson(response));
  if (body === undefined) {
    throw new ProviderFailure("malformed", false);
  }
  return body;
};

/**
 * DefiLlama's keyless coins API, the fallback: USD only, one `/prices/current` and one
 * `/percentage` call for the whole batch. It prices major coins from CoinGecko itself, so it covers
 * an outage of the primary, not a wrong answer from it; its own value is the long tail CoinGecko
 * lacks (HyperEVM tokens among them).
 */
export const defillamaSource = (provider: ResolvedProvider): PriceSource => ({
  provider,
  serves: (currency) => currency === "usd",
  quote: async (send, _currency, targets) => {
    const keys = [...new Set([...targets.values()].map((target) => target.defillama))].join(",");
    const cost = requestCost(provider.costs);
    // Both calls are one answer — a refusal on either discards nothing another paid for.
    const [current, change] = await Promise.all([
      send({ url: `${DEFILLAMA_API}/prices/current/${keys}`, cost }).then(async (response) =>
        parsed(currentPrices, response),
      ),
      send({ url: `${DEFILLAMA_API}/percentage/${keys}?period=24h`, cost }).then(async (response) =>
        parsed(percentages, response),
      ),
    ]);
    return new Map(
      [...targets].flatMap(([asset, { defillama }]): Array<readonly [string, RawQuote]> => {
        const entry = current.coins[defillama];
        if (entry === undefined || (entry.confidence ?? 0) < MIN_DEFILLAMA_CONFIDENCE) {
          return [];
        }
        return [
          [
            asset,
            {
              price: entry.price,
              change24h: change.coins[defillama],
              updatedAtSeconds: entry.timestamp,
            },
          ],
        ];
      }),
    );
  },
});

const chart = z.object({
  coins: z.record(
    z.string(),
    z.object({
      confidence: z.optional(z.number()),
      prices: z.array(z.object({ timestamp: z.number(), price: z.number() })),
    }),
  ),
});

/**
 * DefiLlama's keyless chart endpoint, the USD-only fallback. `end` is the gateway clock, the
 * span/period rows the provider's ≤500-point shape for each range.
 */
export const defillamaHistorySource = (provider: ResolvedProvider): PriceHistorySource => ({
  provider,
  serves: (currency) => currency === "usd",
  history: async (
    send,
    _currency: FiatCurrency,
    target: PriceTarget,
    range: PriceHistoryRange,
    now: number,
  ): Promise<RawSeries | undefined> => {
    const bounds = PRICE_HISTORY_RANGE[range];
    const key = target.defillama;
    const end = Math.floor(now / 1000);
    const response = await send({
      url: `${DEFILLAMA_API}/chart/${key}?end=${end}&span=${bounds.defillamaSpan}&period=${bounds.defillamaPeriod}`,
      cost: requestCost(provider.costs),
    });
    const body = parseWith(chart, await providerHistoryJson(response));
    if (body === undefined) {
      throw new ProviderFailure("malformed", false);
    }
    const entry = body.coins[key];
    if (entry === undefined || (entry.confidence ?? 0) < MIN_DEFILLAMA_CONFIDENCE) {
      return undefined;
    }
    return entry.prices.map((point) => ({ at: point.timestamp * 1000, price: point.price }));
  },
});

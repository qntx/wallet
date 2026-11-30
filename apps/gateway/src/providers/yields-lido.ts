import * as z from "zod/mini";

import {
  YIELD_MAX_AGE_MS,
  accepts,
  lidoYieldResponse,
  parseWith,
} from "@qntx/wallet-engine/gateway/contract";
import type { LidoYieldResponse } from "@qntx/wallet-engine/gateway/contract";

import { requestCost } from "../budget/costs.ts";
import type { EdgeCache, ResolvedProvider } from "../types.ts";
import type { Forwarder, Meter } from "./forward.ts";
import { ProviderFailure } from "./forward.ts";
import { MAX_CLOCK_SKEW_MS, providerJson } from "./prices.ts";

export const LIDO_API = "https://eth-api.lido.fi/v1/protocol/steth/apr/sma";
export const LIDO_PROVIDER = { id: "lido", url: LIDO_API };
export const LIDO_CACHE_SECONDS = 3600;
export const LIDO_CACHE_KEY = "lido";

const STETH_ADDRESS = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84";

const finite = (value: number): boolean => Number.isFinite(value);

const lidoAnswer = z.object({
  data: z.object({
    aprs: z
      .array(z.strictObject({ timeUnix: z.number().check(z.int(), z.positive()), apr: z.number() }))
      .check(
        z.minLength(1),
        z.maxLength(31),
        z.refine((rows) =>
          rows.every(
            (row, index) => index === 0 || row.timeUnix > (rows[index - 1]?.timeUnix ?? 0),
          ),
        ),
        z.refine((rows) => rows.every((row) => finite(row.apr) && row.apr > 0 && row.apr < 100)),
      ),
    smaApr: z.number().check(z.refine(finite)),
  }),
  meta: z.strictObject({
    symbol: z.string(),
    address: z.string(),
    chainId: z.number().check(z.int()),
  }),
});

/** Whether `at` is a believable answer time under the gateway clock. */
export const yieldTimeValid = (at: number, now: number): boolean =>
  at <= now + MAX_CLOCK_SKEW_MS && now - at <= YIELD_MAX_AGE_MS;

/**
 * Lido's SMA answer as the contract yield, or `undefined` for anything untrusted: the wrong
 * chain/token, no ordered daily rows, APRs outside (0, 100), an SMA outside their min/max, or a
 * newest row in the future or older than 72 h.
 */
export function normalizeLidoYield(body: unknown, now: number): LidoYieldResponse | undefined {
  const parsed = parseWith(lidoAnswer, body);
  if (parsed === undefined) {
    return undefined;
  }
  if (parsed.meta.chainId !== 1 || parsed.meta.address.toLowerCase() !== STETH_ADDRESS) {
    return undefined;
  }
  const values = parsed.data.aprs.map((row) => row.apr);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const { smaApr } = parsed.data;
  if (smaApr <= 0 || smaApr >= 100 || smaApr < min || smaApr > max) {
    return undefined;
  }
  const at = (parsed.data.aprs.at(-1)?.timeUnix ?? 0) * 1000;
  if (!Number.isSafeInteger(at) || at <= 0 || !yieldTimeValid(at, now)) {
    return undefined;
  }
  const answer = { apr: smaApr.toFixed(2), at };
  return accepts(lidoYieldResponse, answer) ? answer : undefined;
}

const cachedEntry = z.object({
  expiresAt: z.number(),
  answer: lidoYieldResponse,
});

export type LidoYieldDeps = {
  readonly forwarder: Forwarder;
  readonly provider: ResolvedProvider;
  readonly cache: EdgeCache;
  readonly now: () => number;
  readonly log: (line: string) => void;
};

async function readCached(
  deps: LidoYieldDeps,
  now: number,
): Promise<LidoYieldResponse | undefined> {
  try {
    const raw = await deps.cache.get(LIDO_CACHE_KEY);
    if (raw === undefined) {
      return undefined;
    }
    const entry = parseWith(cachedEntry, JSON.parse(raw));
    if (entry === undefined || entry.expiresAt <= now || !yieldTimeValid(entry.answer.at, now)) {
      return undefined;
    }
    return entry.answer;
  } catch {
    deps.log(JSON.stringify({ event: "yield-cache-failure", op: "get" }));
    return undefined;
  }
}

async function writeCached(
  deps: LidoYieldDeps,
  answer: LidoYieldResponse,
  now: number,
): Promise<void> {
  try {
    await deps.cache.put(
      LIDO_CACHE_KEY,
      JSON.stringify({ answer, expiresAt: now + LIDO_CACHE_SECONDS * 1000 }),
      LIDO_CACHE_SECONDS,
    );
  } catch {
    deps.log(JSON.stringify({ event: "yield-cache-failure", op: "put" }));
  }
}

/**
 * Reads Lido's stETH SMA APR, cache first; a malformed, stale or failed upstream answer is never
 * cached and ends as the forwarder's 503, while a refused share charge keeps its own status.
 */
export async function queryLidoYield(
  deps: LidoYieldDeps,
  meter: Meter,
): Promise<LidoYieldResponse> {
  const now = deps.now();
  const cached = await readCached(deps, now);
  if (cached !== undefined) {
    return cached;
  }
  const { value } = await deps.forwarder.run(
    [deps.provider],
    async (send) => {
      const response = await send({ url: LIDO_API, cost: requestCost(deps.provider.costs) });
      const answer = normalizeLidoYield(await providerJson(response), now);
      if (answer === undefined) {
        throw new ProviderFailure("malformed", false);
      }
      return answer;
    },
    { meter },
  );
  await writeCached(deps, value, now);
  return value;
}

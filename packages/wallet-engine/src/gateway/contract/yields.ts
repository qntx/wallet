import * as z from "zod/mini";

import { endpoint } from "./endpoint.ts";

/** A percent with exactly two decimals, 0.00 through 99.99 — never a binary float on the wire. */
export const yieldPercent = z.string().check(z.regex(/^(?:0|[1-9][0-9]?)\.[0-9]{2}$/));

/** The longest a Lido SMA answer may have aged before it is no answer at all. */
export const YIELD_MAX_AGE_MS = 72 * 60 * 60 * 1000;

/** Lido's stETH SMA APR and the time of the newest daily row it averages, Unix ms. */
export const lidoYieldResponse = z.strictObject({
  apr: yieldPercent.check(z.refine((apr) => apr !== "0.00")),
  at: z.number().check(z.int(), z.positive()),
});

/** `GET /v1/yields/lido` — service-scoped, keyless upstream data carrying no request input. */
export const lidoYield = endpoint("GET", "/v1/yields/lido", z.undefined(), lidoYieldResponse);

export type LidoYieldResponse = z.infer<typeof lidoYieldResponse>;

import { Hono } from "hono";

import { PROVIDERS_HEADER, lidoYield } from "@qntx/wallet-engine/gateway/contract";

import type { RateLimitVariables } from "../middleware/rate-limit.ts";
import { queryLidoYield } from "../providers/yields-lido.ts";
import type { LidoYieldDeps } from "../providers/yields-lido.ts";

/**
 * `GET /v1/yields/lido` — Lido's stETH SMA APR. The answer is shared upstream data, but the edge
 * cache is internal and the route itself is `no-store`; every upstream call is share-billed.
 */
export function yieldsRoutes(deps: LidoYieldDeps): Hono<{ Variables: RateLimitVariables }> {
  return new Hono<{ Variables: RateLimitVariables }>().get(lidoYield.path, async (c) => {
    const answer = await queryLidoYield(deps, c.get("meter"));
    return c.json(answer, 200, {
      "cache-control": "no-store",
      [PROVIDERS_HEADER]: "lido",
    });
  });
}

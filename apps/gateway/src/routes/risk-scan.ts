import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";

import {
  PROVIDERS_HEADER,
  riskScan,
  riskScanRequest,
  riskScanResponse,
} from "@qntx/wallet-engine/gateway/contract";
import type { RiskScanResponse } from "@qntx/wallet-engine/gateway/contract";

import { limitBody } from "../middleware/body-limit.ts";
import type { ClientIdVariables } from "../middleware/client-id.ts";
import { GatewayHttpError } from "../middleware/errors.ts";
import { resolveNetwork } from "../middleware/network.ts";
import type { NetworkVariables, ResolvedNetwork } from "../middleware/network.ts";
import type { RateLimitVariables } from "../middleware/rate-limit.ts";
import type { Forwarder } from "../providers/forward.ts";
import type { RiskScanner } from "../providers/risk.ts";
import type { EdgeCache } from "../types.ts";

/** Calldata is capped at 64 KiB of hex — the body cap carries it plus framing, twice over. */
const MAX_BODY_BYTES = 160 * 1024;

/** A scan verdict is reused for one minute; failures are never cached. */
const CACHE_TTL_SECONDS = 60;

type Deps = {
  readonly forwarder: Forwarder;
  readonly served: ReadonlyMap<string, ResolvedNetwork>;
  readonly cache: EdgeCache;
  readonly scanners: ReadonlyArray<RiskScanner>;
  readonly log: (line: string) => void;
};

type Variables = ClientIdVariables & NetworkVariables & RateLimitVariables;

const hexSha256 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** A cache failure degrades to a miss — the upstream answers instead. */
const readCached = async (
  cache: EdgeCache,
  key: string,
  log: (line: string) => void,
): Promise<RiskScanResponse | undefined> => {
  try {
    const raw = await cache.get(key);
    if (raw === undefined) {
      return undefined;
    }
    // A corrupt entry — or one written by another version — is a miss, never served.
    const parsed = riskScanResponse.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    log(JSON.stringify({ event: "risk-scan-cache-failure", error: String(error) }));
    return undefined;
  }
};

const writeCached = async (
  cache: EdgeCache,
  key: string,
  value: RiskScanResponse,
  log: (line: string) => void,
): Promise<void> => {
  try {
    await cache.put(key, JSON.stringify(value), CACHE_TTL_SECONDS);
  } catch (error) {
    log(JSON.stringify({ event: "risk-scan-cache-failure", error: String(error) }));
  }
};

/**
 * `POST /v1/risk/transaction/:caip2` — an optional vendor scan of a transaction's minimum public
 * content. No scanner covering the network (or none configured) is a permanent `unsupported`,
 * answered before any upstream call. Verdicts cache per client id — the id is per session and
 * family, so an entry is only ever served back to the session that asked.
 */
export function riskScanRoutes({
  forwarder,
  served,
  cache,
  scanners,
  log,
}: Deps): Hono<{ Variables: Variables }> {
  const routes = new Hono<{ Variables: Variables }>();
  routes.post(
    riskScan.path,
    limitBody(MAX_BODY_BYTES),
    resolveNetwork(served, ["evm", "solana"]),
    sValidator("json", riskScanRequest, (result) => {
      if (!result.success) {
        throw new GatewayHttpError(400, "invalid-request");
      }
    }),
    async (c) => {
      const network = c.get("network");
      const body = c.req.valid("json");
      if (body.kind !== network.family) {
        throw new GatewayHttpError(400, "invalid-request");
      }
      const scanner = scanners.find((candidate) => candidate.covers(network));
      if (scanner === undefined) {
        throw new GatewayHttpError(404, "unsupported");
      }
      // The client id keys the cache, never the upstream: nothing client-identifying is forwarded.
      const canonical =
        body.kind === "evm"
          ? JSON.stringify({
              kind: body.kind,
              from: body.from,
              ...(body.to === undefined ? {} : { to: body.to }),
              value: body.value,
              data: body.data,
            })
          : JSON.stringify({
              kind: body.kind,
              from: body.from,
              transaction: body.transaction,
            });
      const key = await hexSha256(
        `${c.get("clientId")}\n${scanner.provider.id}\n${network.id}\n${canonical}`,
      );
      const hit = await readCached(cache, key, log);
      if (hit !== undefined) {
        return c.json(hit, 200, {
          [PROVIDERS_HEADER]: hit.provider,
          "cache-control": "private, no-store",
        });
      }
      const { value, providerId } = await forwarder.run(
        [scanner.provider],
        async (send) => scanner.scan(send, network, body),
        { meter: c.get("meter") },
      );
      const response: RiskScanResponse = { provider: providerId, findings: value };
      await writeCached(cache, key, response, log);
      return c.json(response, 200, {
        [PROVIDERS_HEADER]: providerId,
        "cache-control": "private, no-store",
      });
    },
  );
  return routes;
}

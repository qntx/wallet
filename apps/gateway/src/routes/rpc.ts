import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";
import * as z from "zod/mini";

import {
  PROVIDERS_HEADER,
  PROVIDER_PIN_HEADER,
  accepts,
  containsBroadcast,
  evmRpcRequest,
  rpc,
  rpcRequest,
  rpcResponse,
  solanaRpcRequest,
} from "@qntx/wallet-engine/gateway/contract";

import { rpcCost } from "../budget/costs.ts";
import { limitBody } from "../middleware/body-limit.ts";
import { GatewayHttpError } from "../middleware/errors.ts";
import { resolveNetwork } from "../middleware/network.ts";
import type { NetworkVariables, ResolvedNetwork } from "../middleware/network.ts";
import type { RateLimitVariables } from "../middleware/rate-limit.ts";
import type { Forwarder } from "../providers/forward.ts";
import { ProviderFailure, REFUSED_STATUSES, REQUEST_ERROR_STATUSES } from "../providers/forward.ts";
import { memo } from "../providers/memo.ts";
import type { ResolvedProvider } from "../types.ts";

/** Well above the largest raw transaction a node relays (128 kB of bytes, hex-encoded) in a batch. */
const MAX_BODY_BYTES = 512 * 1024;

/**
 * ~10x the largest ordinary response measured (0.84 MB of eth_getBlockReceipts); parsed it peaks
 * near 30 MB, leaving headroom for concurrent requests under the 128 MB isolate limit.
 */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** DRPC's decline body is small; the cap only keeps a hostile 400 from becoming an 8 MB read. */
const DECLINE_MAX_BYTES = 4096;

/** The JSON-RPC method-not-found code by which a provider declines a method outright. */
const METHOD_NOT_FOUND = -32601;

/** Negative-decline memory per isolate: bounded because a declining body can be megabytes. */
export const UNSUPPORTED_MEMO_ENTRIES = 256;
export const UNSUPPORTED_MEMO_MS = 10 * 60_000;

/** The -32601 shape after the contract response schema has already accepted the body. */
const methodNotFound = z.object({
  error: z.object({ code: z.literal(METHOD_NOT_FOUND), message: z.string() }),
});

type Unsupported = { readonly code: typeof METHOD_NOT_FOUND; readonly message: string };
type RpcAnswer = { readonly text: string; readonly declined: boolean };

type Deps = {
  readonly forwarder: Forwarder;
  readonly served: ReadonlyMap<string, ResolvedNetwork>;
  readonly now: () => number;
};

/** `POST /v1/rpc/:caip2` — allow-listed JSON-RPC 2.0 (single or batch) for EVM and Solana. */
export function rpcRoutes({
  forwarder,
  served,
  now,
}: Deps): Hono<{ Variables: NetworkVariables & RateLimitVariables }> {
  const unsupported = memo<Unsupported>(UNSUPPORTED_MEMO_ENTRIES, UNSUPPORTED_MEMO_MS, now);
  const routes = new Hono<{ Variables: NetworkVariables & RateLimitVariables }>();
  routes.post(
    rpc.path,
    limitBody(MAX_BODY_BYTES),
    resolveNetwork(served, ["evm", "solana"]),
    sValidator("json", rpcRequest, (result) => {
      if (!result.success) {
        throw new GatewayHttpError(400, "invalid-request");
      }
    }),
    async (c) => {
      const network = c.get("network");
      const body = c.req.valid("json");
      const allowed = network.family === "evm" ? evmRpcRequest : solanaRpcRequest;
      if (!accepts(allowed, body)) {
        throw new GatewayHttpError(400, "invalid-request");
      }
      const pin = c.req.header(PROVIDER_PIN_HEADER);
      const providers =
        pin === undefined
          ? network.providers
          : network.providers.filter((provider) => provider.id === pin);
      if (providers.length === 0) {
        throw new GatewayHttpError(400, "invalid-request");
      }
      // The request paid one unit up front; a batch's remaining calls pay one unit each. The
      // provider's own price (compute units) is metered per upstream call by the forwarder.
      await c.get("charge")((Array.isArray(body) ? body.length : 1) - 1);
      const payload = JSON.stringify(body);
      const single = Array.isArray(body) ? undefined : body;
      const memoKey = (provider: ResolvedProvider): string =>
        `${network.id}|${provider.id}|${provider.url}|${single?.method ?? ""}`;
      const remember = (provider: ResolvedProvider, parsed: unknown): boolean => {
        const decline = z.safeParse(methodNotFound, parsed);
        if (!decline.success) {
          return false;
        }
        unsupported.set(memoKey(provider), {
          code: METHOD_NOT_FOUND,
          message: decline.data.error.message.slice(0, 256),
        });
        return true;
      };
      // Only a single non-broadcast call may fail a method over: a batch is one wholesale answer,
      // and retrying a broadcast can relay the same transaction twice.
      const decline =
        single === undefined || containsBroadcast(body)
          ? undefined
          : {
              is: (answer: RpcAnswer) => answer.declined,
              recall: (provider: ResolvedProvider): RpcAnswer | undefined => {
                const remembered = unsupported.get(memoKey(provider));
                if (remembered === undefined) {
                  return undefined;
                }
                return {
                  text: JSON.stringify({
                    jsonrpc: "2.0",
                    id: single.id,
                    error: remembered,
                  }),
                  declined: true,
                };
              },
            };

      const { value, providerId } = await forwarder.run(
        providers,
        async (send, provider): Promise<RpcAnswer> => {
          const response = await send({
            url: provider.url,
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
            cost: rpcCost(provider.costs, body),
          });
          if (!response.ok) {
            if (decline !== undefined && response.status === 400) {
              const text = await response.text(DECLINE_MAX_BYTES);
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = undefined;
              }
              if (
                parsed !== undefined &&
                accepts(rpcResponse, parsed) &&
                remember(provider, parsed)
              ) {
                return { text, declined: true };
              }
            }
            if (REQUEST_ERROR_STATUSES.has(response.status)) {
              // The upstream rejected the request itself; its body is never forwarded.
              throw new GatewayHttpError(400, "invalid-request");
            }
            throw new ProviderFailure(
              `status-${response.status}`,
              REFUSED_STATUSES.has(response.status),
            );
          }
          const text = await response.text(MAX_RESPONSE_BYTES);
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          // A JSON-RPC error object is a valid answer; only a malformed body is a provider failure.
          if (!accepts(rpcResponse, parsed)) {
            throw new ProviderFailure("malformed", false);
          }
          return { text, declined: decline !== undefined && remember(provider, parsed) };
        },
        {
          meter: c.get("meter"),
          broadcast: containsBroadcast(body),
          ...(decline === undefined ? {} : { decline }),
        },
      );

      return c.body(value.text, 200, {
        "content-type": "application/json",
        [PROVIDERS_HEADER]: providerId,
      });
    },
  );
  return routes;
}

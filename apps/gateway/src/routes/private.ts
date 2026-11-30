import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";
import * as z from "zod/mini";

import {
  PROVIDERS_HEADER,
  accepts,
  jsonRpcResponse,
  privateSend,
  privateSendRequest,
  privateStatus,
  privateStatusRequest,
  hash32,
} from "@qntx/wallet-engine/gateway/contract";
import type { RelayStatus } from "@qntx/wallet-engine/gateway/contract";

import { requestCost } from "../budget/costs.ts";
import { limitBody } from "../middleware/body-limit.ts";
import { GatewayHttpError } from "../middleware/errors.ts";
import { resolveNetwork } from "../middleware/network.ts";
import type { NetworkVariables, ResolvedNetwork } from "../middleware/network.ts";
import type { RateLimitVariables } from "../middleware/rate-limit.ts";
import { ResponseTooLarge } from "../providers/body.ts";
import type { Forwarder } from "../providers/forward.ts";
import { ProviderFailure, REFUSED_STATUSES, REQUEST_ERROR_STATUSES } from "../providers/forward.ts";
import type { ResolvedPrivateRelay } from "../providers/private.ts";

/**
 * One raw transaction at most: the largest node-relayed transaction is 128 kB of bytes,
 * hex-encoded.
 */
const MAX_SEND_BODY_BYTES = 256 * 1024;
/**
 * A JSON-RPC send answer is a hash or an error object; 64 KiB leaves every legitimately long
 * detail.
 */
const MAX_SEND_RESPONSE_BYTES = 64 * 1024;
/** The relay status document is small; hostile or proxy pages die at this cap. */
const MAX_STATUS_RESPONSE_BYTES = 16 * 1024;

type Deps = {
  readonly forwarder: Forwarder;
  readonly served: ReadonlyMap<string, ResolvedNetwork>;
  readonly relays: ReadonlyMap<string, ReadonlyArray<ResolvedPrivateRelay>>;
};

const relaysFor = (
  c: { readonly get: (key: "network") => ResolvedNetwork },
  relays: Deps["relays"],
): ReadonlyArray<ResolvedPrivateRelay> => {
  const network = c.get("network");
  const configured = relays.get(network.id) ?? [];
  if (configured.length === 0) {
    throw new GatewayHttpError(404, "unsupported");
  }
  return configured;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const textOrMalformed = async (
  response: { readonly text: (maxBytes: number) => Promise<string> },
  maxBytes: number,
): Promise<string> => {
  try {
    return await response.text(maxBytes);
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      throw new ProviderFailure("malformed", false);
    }
    throw error;
  }
};

const relayStatusSchema = z.looseObject({
  status: z.enum(["PENDING", "INCLUDED", "FAILED", "CANCELLED", "UNKNOWN"]),
  hash: z.string(),
});

const CONTRACT_STATUS: Record<
  "PENDING" | "INCLUDED" | "FAILED" | "CANCELLED" | "UNKNOWN",
  RelayStatus
> = {
  PENDING: "pending",
  INCLUDED: "included",
  FAILED: "failed",
  CANCELLED: "cancelled",
  UNKNOWN: "unknown",
};

const statusRank = (status: RelayStatus): number =>
  status === "included" ? 4 : status === "pending" ? 3 : status === "unknown" ? 1 : 2;

const mergeStatus = (current: RelayStatus | undefined, next: RelayStatus): RelayStatus =>
  current !== undefined && statusRank(current) >= statusRank(next) ? current : next;

/** `POST /v1/private/:caip2/send` and `/status` — private relay broadcast and stateless status. */
export function privateRoutes({
  forwarder,
  served,
  relays,
}: Deps): Hono<{ Variables: NetworkVariables & RateLimitVariables }> {
  const routes = new Hono<{ Variables: NetworkVariables & RateLimitVariables }>();

  routes.post(
    privateSend.path,
    limitBody(MAX_SEND_BODY_BYTES),
    resolveNetwork(served, ["evm"]),
    sValidator("json", privateSendRequest, (result) => {
      if (!result.success) {
        throw new GatewayHttpError(400, "invalid-request");
      }
    }),
    async (c) => {
      const configured = relaysFor(c, relays);
      const body = c.req.valid("json");
      const payload = JSON.stringify(body);
      const { value, providerId } = await forwarder.run(
        configured,
        async (send, relay) => {
          const response = await send({
            url: relay.url,
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
            cost: requestCost(relay.costs),
          });
          if (!response.ok) {
            if (REQUEST_ERROR_STATUSES.has(response.status)) {
              throw new GatewayHttpError(400, "invalid-request");
            }
            throw new ProviderFailure(
              `status-${response.status}`,
              REFUSED_STATUSES.has(response.status),
            );
          }
          const text = await textOrMalformed(response, MAX_SEND_RESPONSE_BYTES);
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          if (!accepts(jsonRpcResponse, parsed)) {
            throw new ProviderFailure("malformed", false);
          }
          if (
            isObject(parsed) &&
            "result" in parsed &&
            (typeof parsed["result"] !== "string" || !accepts(hash32, parsed["result"]))
          ) {
            throw new ProviderFailure("malformed", false);
          }
          return text;
        },
        { meter: c.get("meter"), broadcast: true },
      );
      return c.body(value, 200, {
        "content-type": "application/json",
        [PROVIDERS_HEADER]: providerId,
      });
    },
  );

  routes.post(
    privateStatus.path,
    limitBody(1024),
    resolveNetwork(served, ["evm"]),
    sValidator("json", privateStatusRequest, (result) => {
      if (!result.success) {
        throw new GatewayHttpError(400, "invalid-request");
      }
    }),
    async (c) => {
      const configured = relaysFor(c, relays);
      const request = c.req.valid("json");
      const selected =
        request.relay === undefined
          ? configured
          : configured.filter((relay) => relay.id === request.relay);
      if (selected.length === 0) {
        throw new GatewayHttpError(400, "invalid-request");
      }
      await c.get("charge")(selected.length - 1);
      let merged: RelayStatus = "unknown";
      for (const relay of selected) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- relay status is read sequentially so one failure cannot mask an earlier inclusion
        const { value } = await forwarder.run(
          [relay],
          async (send) => {
            const response = await send({
              url: relay.statusUrl.replace("<hash>", request.hash),
              cost: requestCost(relay.costs),
            });
            if (!response.ok) {
              throw new ProviderFailure(`status-${response.status}`, false);
            }
            const text = await textOrMalformed(response, MAX_STATUS_RESPONSE_BYTES);
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = undefined;
            }
            const status = z.safeParse(relayStatusSchema, parsed);
            if (!status.success) {
              throw new ProviderFailure("malformed", false);
            }
            const answer = status.data;
            if (
              answer.status !== "UNKNOWN" &&
              answer.hash.toLowerCase() !== request.hash.toLowerCase()
            ) {
              throw new ProviderFailure("malformed", false);
            }
            return CONTRACT_STATUS[answer.status];
          },
          { meter: c.get("meter") },
        );
        merged = mergeStatus(merged, value);
      }
      return c.json({ status: merged });
    },
  );
  return routes;
}

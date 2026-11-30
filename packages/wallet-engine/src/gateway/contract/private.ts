import * as z from "zod/mini";

import { endpoint } from "./endpoint.ts";
import { jsonRpcRequestId, jsonRpcResponse, hash32, hexData } from "./rpc.ts";

/** Networks a private broadcast can serve — Ethereum mainnet only: neither relay serves another. */
export const PRIVATE_NETWORKS = ["eip155:1"] as const;

/** A configured private relay's id — provider ids are short lowercase slugs. */
export const relayId = z.string().check(z.regex(/^[a-z0-9-]{1,32}$/));

/**
 * Exactly one `eth_sendRawTransaction` call. Protect refuses JSON-RPC batches, and broadcasting
 * anything but raw signed bytes is outside the private channel.
 */
export const privateSendRequest = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: jsonRpcRequestId,
  method: z.literal("eth_sendRawTransaction"),
  params: z.tuple([hexData]),
});

export const privateSend = endpoint(
  "POST",
  "/v1/private/:caip2/send",
  privateSendRequest,
  jsonRpcResponse,
);

export const RELAY_STATUSES = ["pending", "included", "failed", "cancelled", "unknown"] as const;
export type RelayStatus = (typeof RELAY_STATUSES)[number];

/** A relay status read: absent `relay` asks every configured relay and merges their answers. */
export const privateStatusRequest = z.strictObject({
  hash: hash32,
  relay: z.optional(relayId),
});

export const privateStatusResponse = z.strictObject({ status: z.enum(RELAY_STATUSES) });

export const privateStatus = endpoint(
  "POST",
  "/v1/private/:caip2/status",
  privateStatusRequest,
  privateStatusResponse,
);

/** The private-send URL path for one network. */
export const privateSendPath = (caip2: string): string => privateSend.path.replace(":caip2", caip2);

/** The private-status URL path for one network. */
export const privateStatusPath = (caip2: string): string =>
  privateStatus.path.replace(":caip2", caip2);

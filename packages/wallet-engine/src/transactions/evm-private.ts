/**
 * The engine's side of the gateway private-broadcast routes. No retry and no public fallback live
 * here: the gateway's failover rule decides whether bytes provably never reached a relay, and an
 * unclear answer is tracked rather than sent anywhere else.
 */
import {
  PROVIDERS_HEADER,
  accepts,
  gatewayError,
  hash32,
  jsonRpcResponse,
  parseWith,
  privateSendPath,
  privateStatusPath,
  privateStatusResponse,
} from "../gateway/contract/index.ts";
import type { GatewayErrorCode, RelayStatus } from "../gateway/contract/index.ts";
import { timeoutSignal } from "../timer.ts";
import type { SetTimer } from "../timer.ts";

export const PRIVATE_SEND_TIMEOUT_MS = 30_000;
export const PRIVATE_STATUS_TIMEOUT_MS = 15_000;
/** Relay status is read at most this often per transaction — one slot. */
export const PRIVATE_STATUS_MS = 12_000;
/** Ten minutes: fifty blocks, twice Flashbots' documented 25-block inclusion window. */
export const PRIVATE_EXPIRY_MS = 600_000;

export const PRIVATE_UNDELIVERED_NOTE =
  "no private relay received this transaction — nothing reached the public mempool; send it again";
export const PRIVATE_EXPIRED_NOTE =
  "the private relay no longer offers this transaction and it was not included — its nonce is free and the next transaction from this account reuses it";

/** The relay answered a JSON-RPC error: it saw the bytes and refused or could not classify them. */
export class RelayRpcError extends Error {
  readonly code: number;
  readonly relay: string | undefined;

  constructor(code: number, message: string, relay: string | undefined) {
    super(message);
    this.name = "RelayRpcError";
    this.code = code;
    this.relay = relay;
  }
}

/** The gateway's own typed refusal proved no relay received the bytes: the nonce was never offered. */
export class RelayUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayUnavailableError";
  }
}

/**
 * The gateway's own refusals before any relay call: only these, with their typed body, prove
 * non-delivery.
 */
const UNDELIVERED: ReadonlyMap<number, ReadonlyArray<GatewayErrorCode>> = new Map([
  [503, ["unavailable"]],
  [429, ["rate-limited"]],
  [413, ["too-costly", "invalid-request"]],
]);

export type PrivateRelay = {
  /** Sends raw signed bytes; resolves only with the relay-reported hash and the answering relay id. */
  readonly send: (raw: string) => Promise<{ readonly hash: string; readonly relay: string }>;
  /** Reads the merged relay status, or one relay's when `relay` is given. */
  readonly status: (hash: string, relay?: string) => Promise<RelayStatus>;
};

/** One private channel to `network` through one gateway base URL. */
export const createPrivateRelay = (options: {
  readonly gateway: string;
  readonly network: string;
  readonly fetch: typeof globalThis.fetch;
  readonly setTimer: SetTimer;
}): PrivateRelay => {
  const base = options.gateway.replace(/\/+$/, "");
  return {
    send: async (raw) => {
      const bound = timeoutSignal(PRIVATE_SEND_TIMEOUT_MS, options.setTimer);
      try {
        const response = await options.fetch(`${base}${privateSendPath(options.network)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_sendRawTransaction",
            params: [raw],
          }),
          signal: bound.signal,
        });
        const relay = response.headers.get(PROVIDERS_HEADER) ?? undefined;
        const undelivered = UNDELIVERED.get(response.status);
        if (undelivered !== undefined) {
          let body: unknown;
          try {
            body = await response.json();
          } catch {
            body = undefined;
          }
          const parsed = parseWith(gatewayError, body);
          if (parsed !== undefined && undelivered.includes(parsed.error)) {
            throw new RelayUnavailableError(
              `private broadcast unavailable: HTTP ${response.status}`,
            );
          }
        }
        if (!response.ok) {
          throw new Error(`private broadcast failed: HTTP ${response.status}`);
        }
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new Error("private broadcast returned a malformed response");
        }
        const parsed = parseWith(jsonRpcResponse, body);
        if (parsed === undefined) {
          throw new Error("private broadcast returned a malformed response");
        }
        if ("error" in parsed) {
          throw new RelayRpcError(parsed.error.code, parsed.error.message, relay);
        }
        if (typeof parsed.result !== "string" || !accepts(hash32, parsed.result)) {
          throw new Error("private broadcast returned a malformed transaction hash");
        }
        if (relay === undefined) {
          throw new Error("private broadcast answer did not name its relay");
        }
        return { hash: parsed.result.toLowerCase(), relay };
      } finally {
        bound.cancel();
      }
    },
    status: async (hash, relay) => {
      const bound = timeoutSignal(PRIVATE_STATUS_TIMEOUT_MS, options.setTimer);
      try {
        const response = await options.fetch(`${base}${privateStatusPath(options.network)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(relay === undefined ? { hash } : { hash, relay }),
          signal: bound.signal,
        });
        if (!response.ok) {
          throw new Error(`private status failed: HTTP ${response.status}`);
        }
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new Error("private status returned a malformed response");
        }
        const parsed = parseWith(privateStatusResponse, body);
        if (parsed === undefined) {
          throw new Error("private status returned a malformed response");
        }
        return parsed.status;
      } finally {
        bound.cancel();
      }
    },
  };
};

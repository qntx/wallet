import * as z from "zod/mini";

import type { UpstreamAuth } from "../types.ts";
import { readCapped } from "./body.ts";
import { UPSTREAM_TIMEOUT_MS } from "./forward.ts";

const TOKEN_URL =
  "https://login.blockstream.com/realms/blockstream-public/protocol/openid-connect/token";

/** The token JSON is ~1 kB; 64 KiB leaves generous headroom. */
const TOKEN_MAX_BYTES = 64 * 1024;

const tokenResponse = z.object({
  access_token: z.string().check(z.minLength(1)),
  expires_in: z.number().check(z.int(), z.positive()),
  token_type: z.string().check(z.refine((v) => v.toLowerCase() === "bearer")),
});

/** A constant bearer token — e.g. `Authorization: Bearer <key>`. */
export const bearer = (token: string): UpstreamAuth => {
  const resolved = Promise.resolve({ authorization: `Bearer ${token}` });
  return async () => resolved;
};

/** A constant header — e.g. `Drpc-Key: <key>`. */
export const header = (name: string, value: string): UpstreamAuth => {
  const resolved = Promise.resolve({ [name]: value });
  return async () => resolved;
};

/**
 * Blockstream Enterprise OAuth client-credentials token, cached per isolate until 30 s before its
 * `expires_in` elapses; concurrent callers share one in-flight fetch. A failed or malformed
 * response clears the slot so the next call retries. Errors never carry secret or token text.
 */
export const blockstreamAuth = (options: {
  readonly fetch: typeof globalThis.fetch;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly now: () => number;
}): UpstreamAuth => {
  const { fetch, clientId, clientSecret, now } = options;
  let inFlight: Promise<Readonly<Record<string, string>>> | undefined;
  let cached:
    | { readonly headers: Readonly<Record<string, string>>; readonly expiresAt: number }
    | undefined;
  return async () => {
    if (cached !== undefined && now() < cached.expiresAt - 30_000) {
      return cached.headers;
    }
    inFlight ??= (async () => {
      try {
        const body = new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "client_credentials",
          scope: "openid",
        });
        const response = await fetch(TOKEN_URL, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new Error(`blockstream token request failed with status ${response.status}`);
        }
        const parsed = tokenResponse.safeParse(
          JSON.parse(await readCapped(response, TOKEN_MAX_BYTES)),
        );
        if (!parsed.success) {
          throw new Error("blockstream token response is malformed");
        }
        cached = {
          headers: { authorization: `Bearer ${parsed.data.access_token}` },
          expiresAt: now() + parsed.data.expires_in * 1000,
        };
        return cached.headers;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
};

const GOPLUS_TOKEN_URL = "https://api.gopluslabs.io/api/v1/token";

const goplusTokenResponse = z.object({
  code: z.number(),
  result: z.union([
    z.object({
      access_token: z.string().check(z.minLength(1)),
      expires_in: z.number().check(z.int(), z.positive()),
    }),
    z.null(),
  ]),
});

const sha1Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/**
 * GoPlus access token, cached per isolate until 30 s before its `expires_in` elapses; concurrent
 * callers share one in-flight fetch, and a failed or malformed response clears the slot so the next
 * call retries. `sign` is SHA-1 over `app_key ‖ time ‖ app_secret`, the secret never leaves the
 * signing input. Errors never carry secret or token text.
 */
export const goplusAuth = (options: {
  readonly fetch: typeof globalThis.fetch;
  readonly appKey: string;
  readonly appSecret: string;
  readonly now: () => number;
}): UpstreamAuth => {
  const { fetch, appKey, appSecret, now } = options;
  let inFlight: Promise<Readonly<Record<string, string>>> | undefined;
  let cached:
    | { readonly headers: Readonly<Record<string, string>>; readonly expiresAt: number }
    | undefined;
  return async () => {
    if (cached !== undefined && now() < cached.expiresAt - 30_000) {
      return cached.headers;
    }
    inFlight ??= (async () => {
      try {
        const time = Math.floor(now() / 1000);
        const response = await fetch(GOPLUS_TOKEN_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            app_key: appKey,
            sign: await sha1Hex(`${appKey}${String(time)}${appSecret}`),
            time,
          }),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new Error(`goplus token request failed with status ${response.status}`);
        }
        const parsed = goplusTokenResponse.safeParse(
          JSON.parse(await readCapped(response, TOKEN_MAX_BYTES)),
        );
        if (!parsed.success || parsed.data.code !== 1 || parsed.data.result === null) {
          throw new Error("goplus token response is malformed");
        }
        cached = {
          headers: { authorization: `Bearer ${parsed.data.result.access_token}` },
          expiresAt: now() + parsed.data.result.expires_in * 1000,
        };
        return cached.headers;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
};

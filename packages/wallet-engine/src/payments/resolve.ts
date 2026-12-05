import { resolveLnurl } from "@qntx/spark/lnurl";

import { PaymentError } from "./errors.ts";
import { parsePayment } from "./parse.ts";
import type { PaymentParse, ParseOptions } from "./parse.ts";

export type ResolveOptions = ParseOptions & {
  readonly fetch: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
};

/**
 * `parsePayment` plus LNURL dereferencing: an `lnurl` result is fetched and turned into a concrete
 * `lnurl-pay` / `lnurl-withdraw` request (`tag=login` endpoints report as unsupported). Network
 * failures throw `PaymentError("network")` — remote error bodies never enter the message. A caller
 * abort rejects with the signal's reason.
 */
export async function resolvePayment(
  input: string,
  options: ResolveOptions,
): Promise<PaymentParse> {
  const parsed = parsePayment(input, options);
  if (parsed.kind !== "lnurl") {
    return parsed;
  }
  const { signal } = options;
  signal?.throwIfAborted();
  const fetch: typeof globalThis.fetch =
    signal === undefined
      ? options.fetch
      : async (input, init) =>
          options.fetch(input, {
            ...init,
            signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
          });
  let resolved;
  try {
    resolved = await resolveLnurl(parsed.url, { fetch });
  } catch {
    signal?.throwIfAborted();
    throw new PaymentError("network", "lnurl: resolution failed");
  }
  if (resolved.tag === "payRequest") {
    return {
      kind: "request",
      request: {
        options: [
          {
            kind: "lnurl-pay",
            request: resolved,
            ...(parsed.address === undefined ? {} : { address: parsed.address }),
          },
        ],
      },
    };
  }
  if (resolved.tag === "withdrawRequest") {
    return {
      kind: "request",
      request: { options: [{ kind: "lnurl-withdraw", request: resolved }] },
    };
  }
  return { kind: "unsupported", format: "lnurl-auth" };
}

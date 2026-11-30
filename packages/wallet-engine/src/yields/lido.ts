import type { EngineLogger } from "../events.ts";
import { gatewayFetch } from "../gateway/client.ts";
import type { GatewayConfig } from "../gateway/client.ts";
import { YIELD_MAX_AGE_MS, lidoYield, parseWith } from "../gateway/contract/index.ts";
import { timeoutSignal } from "../timer.ts";
import type { SetTimer } from "../timer.ts";
import type { DisplayYield } from "./types.ts";

const FETCH_TIMEOUT_MS = 30_000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Lido's display APR through the gateway, or `undefined` for any failure or untrusted answer. */
export const fetchLidoYield = async (deps: {
  readonly gateway: GatewayConfig | undefined;
  readonly fetch: typeof globalThis.fetch;
  readonly setTimer: SetTimer;
  readonly now: () => number;
  readonly logger: EngineLogger;
}): Promise<DisplayYield | undefined> => {
  if (deps.gateway === undefined) {
    return undefined;
  }
  const bound = timeoutSignal(FETCH_TIMEOUT_MS, deps.setTimer);
  try {
    const res = await gatewayFetch(deps.fetch, deps.gateway)(
      `${deps.gateway.url.replace(/\/+$/, "")}${lidoYield.path}`,
      { signal: bound.signal },
    );
    if (!res.ok) {
      return undefined;
    }
    const body = parseWith(lidoYield.response, await res.json());
    const now = deps.now();
    if (body === undefined || body.at > now + CLOCK_SKEW_MS || now - body.at > YIELD_MAX_AGE_MS) {
      return undefined;
    }
    return { percent: body.apr, at: body.at };
  } catch (error) {
    deps.logger.warn("lido yield fetch failed", error);
    return undefined;
  } finally {
    bound.cancel();
  }
};

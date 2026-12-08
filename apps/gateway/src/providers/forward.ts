import {
  BrokenCircuitError,
  ConsecutiveBreaker,
  TaskCancelledError,
  TimeoutStrategy,
  circuitBreaker,
  handleWhen,
  timeout,
  wrap,
} from "cockatiel";

import { GatewayHttpError } from "../middleware/errors.ts";
import type { ProviderBudget, ResolvedProvider, Send } from "../types.ts";
import { ResponseTooLarge, readCapped } from "./body.ts";

export const UPSTREAM_TIMEOUT_MS = 10_000;
export const BREAKER_FAILURES = 5;
export const BREAKER_HALF_OPEN_MS = 30_000;
export const UNAVAILABLE_RETRY_AFTER_SECONDS = 30;
export const PROBE_TIMEOUT_MS = 3000;
/** A probe verdict is reused for this long, so a burst of timeouts on one provider costs one probe. */
export const PROBE_VERDICT_MS = 10_000;
/** A 429 parks its account at most this long; an absent or unparseable `Retry-After` means 5 s. */
export const COOLDOWN_MAX_SECONDS = 30;
export const COOLDOWN_DEFAULT_SECONDS = 5;

/** Statuses a JSON-RPC upstream answers when the request itself is wrong: the caller's own 400. */
export const REQUEST_ERROR_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

/** Statuses where the provider refused the call before processing it (a broadcast may fail over). */
export const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/**
 * A failed attempt that is never a provider outage: a refusal (401/403, `refused`), a 429 (the
 * account parks itself and the walk fails over), a spent budget, a share-limit refusal (`share`), a
 * parked account, a timeout the provider disproved by answering its probe, a malformed body, an
 * upstream JSON-RPC error, or a status the attempt does not serve. The breaker never counts these —
 * every one is an answer a client can provoke with its own input, or a wait the provider announced
 * itself.
 */
// oxlint-disable-next-line unicorn/custom-error-definition -- a marker type, not a generic Error
export class ProviderFailure extends Error {
  readonly reason: string;
  readonly refused: boolean;
  /** How long the caller should wait, when the failure is a spent budget or a cool-down. */
  readonly retryAfterSeconds: number | undefined;
  /**
   * Set when the refusal came from the request's own share of this provider's account — a
   * provider-local refusal the walk can move past, surfaced only when every provider fails so.
   */
  readonly share: "rate-limited" | "too-costly" | undefined;

  constructor(
    reason: string,
    refused: boolean,
    retryAfterSeconds?: number,
    share?: "rate-limited" | "too-costly",
  ) {
    super(reason);
    this.name = "ProviderFailure";
    this.reason = reason;
    this.refused = refused;
    this.retryAfterSeconds = retryAfterSeconds;
    this.share = share;
  }
}

/**
 * A provider-wide failure observed by {@link Send}: transport, 5xx, a failed auth lookup — or a
 * timed-out attempt whose probe also failed, which is what a dead provider looks like. Only `send`
 * and the probe verdict construct it and only it counts against the breaker, so no attempt can make
 * a request-specific answer (or its own slowness) open the breaker every client shares.
 */
// oxlint-disable-next-line unicorn/custom-error-definition -- a marker type, not a generic Error
class ProviderOutage extends Error {
  readonly reason: string;
  readonly refused: boolean;

  constructor(reason: string, refused: boolean) {
    super(reason);
    this.name = "ProviderOutage";
    this.reason = reason;
    this.refused = refused;
  }
}

export type Forwarded<T> = { readonly value: T; readonly providerId: string };

/** The share limiter's answer for one call: admitted, or refused with its reason and wait. */
export type MeterDecision =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "rate-limited" | "too-costly";
      readonly retryAfterSeconds?: number;
    };

/**
 * Bills `units` of `account`'s own metering unit to the client's share of that account, before the
 * call it pays for is sent. A refusal is provider-local — another provider's account may still
 * admit the client — so it returns a decision rather than throwing; the forwarder surfaces the
 * refusal only when every provider refuses the same way.
 */
export type Meter = (account: string, units: number) => Promise<MeterDecision>;

/**
 * An answer by which a provider declines the request outright — it cannot serve the method at all
 * (JSON-RPC -32601). The walk moves on to the next provider; the call was made, so it is charged
 * like any other, but it says nothing about the provider's health, so it never counts against the
 * breaker. It is the answer when no later provider serves.
 */
export type Decline<T> = {
  /** Whether the provider's answer declines the request. */
  readonly is: (value: T) => boolean;
  /** The decline remembered for `provider`, answered without calling it again; undefined otherwise. */
  readonly recall: (provider: ResolvedProvider) => T | undefined;
};

export type ForwardOptions<T = unknown> = {
  /** Required: every upstream call passes its share charge first. */
  readonly meter: Meter;
  /**
   * The call relays a signed transaction. Retrying it on another provider can broadcast the same
   * transaction twice, so failover is allowed only when the failed attempt provably never reached
   * the provider: its breaker was open, or it refused the call (`refused`). Any other failure stops
   * the walk with a 502 outcome-unknown.
   */
  readonly broadcast?: boolean;
  /** A decline the attempt can mark: never a breaker outage, answered when no provider serves. */
  readonly decline?: Decline<T>;
};

export type Forwarder = {
  /**
   * Runs `attempt` against each provider in order, skipping any whose breaker is open or whose
   * account is cooling down; `attempt` reaches its provider only through `send`. A returned value
   * ends the walk; a failed attempt cancels its other in-flight calls. An outage or a
   * {@link ProviderFailure} moves on to the next provider — a share-limit refusal included, because
   * nothing was sent — while a `GatewayHttpError` or a {@link ResponseTooLarge} is the request's own
   * answer (a 400 for the latter) and ends the walk. A remembered decline skips its provider
   * untouched, and a fresh one fails over charged but uncounted; when the walk runs out after one,
   * the last decline is the answer. Otherwise, when every provider failed by a share refusal the
   * caller gets its own refusal back (429/413); any other mix gets a 503 with the shortest
   * announced wait. Only outages count against the shared breaker — and a timeout only becomes one
   * when the provider's probe also fails.
   */
  run: <T>(
    providers: ReadonlyArray<ResolvedProvider>,
    attempt: (send: Send, provider: ResolvedProvider) => Promise<T>,
    options: ForwardOptions<T>,
  ) => Promise<Forwarded<T>>;
};

const counted = (error: unknown): boolean => error instanceof ProviderOutage;

/** Whether the provider provably never processed the attempt, so a broadcast may fail over. */
const refused = (error: unknown): boolean =>
  error instanceof BrokenCircuitError ||
  ((error instanceof ProviderOutage || error instanceof ProviderFailure) && error.refused);

/** The failure class of one attempt — logged, never returned to the caller. */
const failureReason = (error: unknown): string => {
  if (error instanceof ProviderOutage || error instanceof ProviderFailure) {
    return error.reason;
  }
  if (error instanceof TaskCancelledError) {
    return "timeout";
  }
  if (error instanceof BrokenCircuitError) {
    return "breaker-open";
  }
  if (error instanceof ResponseTooLarge) {
    return "too-large";
  }
  return error instanceof GatewayHttpError ? "rejected" : "error";
};

/** Delta-seconds only; an HTTP-date or anything unparseable counts as absent. */
// oxlint-disable-next-line typescript/no-restricted-types -- Headers.get returns null
const parseRetryAfter = (header: string | null): number | undefined =>
  header !== null && /^\d+$/.test(header) ? Math.trunc(Number(header)) : undefined;

/** Probes never touch the client share: they answer for the provider, not for the request. */
const probeMeter: Meter = async () => {
  await Promise.resolve();
  return { ok: true };
};

/**
 * Server-initiated calls (the push receipt checks) carry no client — there is no share to charge,
 * so the meter admits every call. The provider account still pays: `send` bills `PROVIDER_BUDGET`
 * and the breaker/cool-down apply exactly as for a client call.
 */
export const SERVICE_METER: Meter = probeMeter;

/** Per-isolate account cool-down state the forwarder consults before metering. */
type Throttle = {
  /** Whole seconds left on the account's cool-down; 0 when callable (expired entries dropped). */
  readonly remaining: (account: string) => number;
  /** Parks the account for `seconds`, logging once when a fresh cool-down starts. */
  readonly park: (account: string, seconds: number) => void;
};

const sendTo =
  (
    fetch: typeof globalThis.fetch,
    provider: ResolvedProvider,
    meter: Meter,
    budget: ProviderBudget,
    signal: AbortSignal,
    throttle: Throttle,
  ): Send =>
  async (request) => {
    const cooled = throttle.remaining(provider.account);
    if (cooled > 0) {
      // The account itself announced the wait: the client is never charged for a skipped call.
      throw new ProviderFailure("cooling-down", true, cooled);
    }
    // Every upstream call bills at least one unit: a zero-cost method row is a gap, and the share
    // limiter and the account budget both charge this floor.
    const cost = Math.max(1, request.cost);
    // The client pays its share of the provider account before the call exists: a refused
    // charge sends nothing, so it is safe to fail over — provider-local, never an outage.
    const charge = await meter(provider.account, cost);
    if (!charge.ok) {
      throw new ProviderFailure(
        `share-${charge.reason}`,
        true,
        charge.retryAfterSeconds,
        charge.reason,
      );
    }
    // Then the account's shared quota: a refusal fails over — never a breaker outage, and the
    // account's known wait time reaches the client when every provider is out of budget.
    const decision = await budget.take(provider.account, cost);
    if (!decision.ok) {
      throw new ProviderFailure("budget", true, decision.retryAfterSeconds);
    }
    let auth: Readonly<Record<string, string>>;
    try {
      auth = (await provider.auth?.()) ?? {};
    } catch {
      // Nothing was sent: the provider's account is unusable, not the request.
      throw new ProviderOutage("auth", true);
    }
    let response: Response;
    try {
      response = await fetch(request.url, {
        method: request.method ?? "GET",
        headers: { ...request.headers, ...auth },
        ...(request.body === undefined ? {} : { body: request.body }),
        signal:
          request.bodyDeadlineMs === undefined
            ? signal
            : AbortSignal.any([signal, AbortSignal.timeout(request.bodyDeadlineMs)]),
      });
    } catch {
      throw new ProviderOutage("transport", false);
    }
    if (response.status === 429) {
      const seconds = Math.min(
        parseRetryAfter(response.headers.get("retry-after")) ?? COOLDOWN_DEFAULT_SECONDS,
        COOLDOWN_MAX_SECONDS,
      );
      await response.body?.cancel().catch(() => undefined);
      // The account itself is throttled (Alchemy bills per account, across networks): park every
      // provider of it and fail over — a refusal before processing, never an outage.
      throttle.park(provider.account, seconds);
      throw new ProviderFailure("status-429", true, seconds);
    }
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderOutage(`status-${response.status}`, false);
    }
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      text: async (maxBytes) => {
        try {
          return await readCapped(response, maxBytes);
        } catch (error) {
          if (error instanceof ResponseTooLarge) {
            throw error;
          }
          throw new ProviderOutage("transport", false);
        }
      },
      body: response.body,
    };
  };

/**
 * The one path from a route to an upstream. Policies are kept per provider id for the life of the
 * isolate, so breaker state accumulates. `log` receives one JSON line per failed attempt, per
 * breaker transition, and once when every provider of a run fails — observability for attacks,
 * quota exhaustion and upstream outages.
 */
export function createForwarder(
  fetch: typeof globalThis.fetch,
  log: (line: string) => void,
  deps: { readonly budget: ProviderBudget; readonly now?: () => number },
): Forwarder {
  const now = deps.now ?? Date.now;
  const policies = new Map<string, ReturnType<typeof makePolicy>>();
  const policyFor = (provider: ResolvedProvider): ReturnType<typeof makePolicy> => {
    const key = `${provider.id}|${provider.url}`;
    const existing = policies.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created = makePolicy(log, provider);
    policies.set(key, created);
    return created;
  };

  /** Accounts a 429 parked, until ms epoch — per isolate; other isolates cool on their own 429s. */
  const cooldowns = new Map<string, number>();
  const throttle: Throttle = {
    remaining: (account) => {
      const until = cooldowns.get(account);
      if (until === undefined) {
        return 0;
      }
      const remaining = Math.ceil((until - now()) / 1000);
      if (remaining <= 0) {
        cooldowns.delete(account);
        return 0;
      }
      return remaining;
    },
    park: (account, seconds) => {
      const already = throttle.remaining(account) > 0;
      cooldowns.set(account, now() + seconds * 1000);
      if (!already) {
        log(JSON.stringify({ event: "upstream-throttled", account, retryAfter: seconds }));
      }
    },
  };

  /** Latest probe verdict per provider (keyed like the policies); in-flight probes single-flight. */
  const probeVerdicts = new Map<string, { readonly at: number; readonly failed: boolean }>();
  const probeFlights = new Map<string, Promise<boolean>>();

  /**
   * Whether the provider's probe proves it dead after an attempt timed out. A provider without a
   * probe reports healthy — its timeout is its own slowness and never counts.
   */
  const probeFailed = async (provider: ResolvedProvider): Promise<boolean> => {
    const { probe } = provider;
    if (probe === undefined) {
      return false;
    }
    const key = `${provider.id}|${provider.url}`;
    const cached = probeVerdicts.get(key);
    if (cached !== undefined && now() - cached.at < PROBE_VERDICT_MS) {
      return cached.failed;
    }
    const flying = probeFlights.get(key);
    if (flying !== undefined) {
      return flying;
    }
    const flight = (async (): Promise<boolean> => {
      try {
        // The probe runs through the provider's own policy, so its transport error, 5xx or own
        // timeout is the ONE outage the attempt's timeout stands for; a ProviderFailure (cooling
        // account, spent budget, a probe-side 429) counts nothing.
        const response = await policyFor(provider).execute(async ({ signal }) =>
          sendTo(
            fetch,
            provider,
            probeMeter,
            deps.budget,
            AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
            throttle,
          )(probe),
        );
        // Any answer under 500 is a live provider.
        await response.body?.cancel().catch(() => undefined);
        return false;
      } catch (error) {
        return error instanceof ProviderOutage;
      }
    })();
    probeFlights.set(key, flight);
    try {
      const failed = await flight;
      probeVerdicts.set(key, { at: now(), failed });
      return failed;
    } finally {
      probeFlights.delete(key);
    }
  };

  /**
   * What a timed-out attempt means for the breaker: the probe failing is one outage (a dead
   * provider), the probe answering — or the provider having no probe — is the provider's own
   * slowness, a failure that fails over but counts nothing.
   */
  const classifyTimeout = async (
    provider: ResolvedProvider,
  ): Promise<ProviderFailure | ProviderOutage> =>
    (await probeFailed(provider))
      ? new ProviderOutage("probe", false)
      : new ProviderFailure("timeout", false);

  return {
    async run<T>(
      providers: ReadonlyArray<ResolvedProvider>,
      attempt: (send: Send, provider: ResolvedProvider) => Promise<T>,
      options: ForwardOptions<T>,
    ): Promise<Forwarded<T>> {
      // The shortest announced wait among budget refusals and cool-downs: when every provider
      // failed it replaces the fixed 30 s `Retry-After` on the 503. A spent cap announces hours,
      // so the default only applies when no failure announced a wait at all.
      let retryAfter: number | undefined;
      // Share refusals are provider-local: the client gets its own refusal back only when every
      // provider failed by one — 429 when any refusal was a spent share, 413 when every one was
      // an oversized charge. Any other failure in the mix keeps the 503.
      let shareRefusals = 0;
      let sawShareRateLimited = false;
      let shareRetryAfter = Number.POSITIVE_INFINITY;
      let sawOtherFailure = false;
      // The last decline in provider order: it outranks every failure when no provider serves.
      let declined: Forwarded<T> | undefined;
      const from = async (index: number): Promise<Forwarded<T>> => {
        const provider = providers[index];
        if (provider === undefined) {
          if (declined !== undefined) {
            return declined;
          }
          log(
            JSON.stringify({
              event: "all-providers-failed",
              providers: providers.map((p) => p.id),
            }),
          );
          if (shareRefusals > 0 && !sawOtherFailure) {
            if (sawShareRateLimited) {
              throw new GatewayHttpError(429, "rate-limited", Math.max(1, shareRetryAfter));
            }
            throw new GatewayHttpError(413, "too-costly");
          }
          throw new GatewayHttpError(
            503,
            "unavailable",
            Math.max(1, retryAfter ?? UNAVAILABLE_RETRY_AFTER_SECONDS),
          );
        }
        const recalled = options.decline?.recall(provider);
        if (recalled !== undefined) {
          declined = { value: recalled, providerId: provider.id };
          return from(index + 1);
        }
        try {
          const value = await policyFor(provider).execute(async ({ signal }) => {
            // A failed attempt drops its other in-flight calls (one `send` each), which would
            // otherwise keep spending the provider's quota; a successful attempt leaves them —
            // a streamed Esplora body outlives it.
            const failed = new AbortController();
            try {
              const value = await attempt(
                sendTo(
                  fetch,
                  provider,
                  options.meter,
                  deps.budget,
                  AbortSignal.any([signal, failed.signal]),
                  throttle,
                ),
                provider,
              );
              if (options.decline?.is(value) === true) {
                declined = { value, providerId: provider.id };
                // Thrown inside the policy so the breaker records neither success nor failure:
                // a decline says nothing about the provider's health, only about the method.
                throw new ProviderFailure("unsupported", false);
              }
              return value;
            } catch (error) {
              failed.abort();
              throw error;
            }
          });
          return { value, providerId: provider.id };
        } catch (error) {
          // A timeout alone says nothing about the provider — ask its probe (once, briefly
          // cached) whether it is still alive before deciding whether the attempt counted.
          const failure =
            error instanceof TaskCancelledError ? await classifyTimeout(provider) : error;
          log(
            JSON.stringify({
              event: "upstream-failure",
              provider: provider.id,
              upstream: provider.url,
              reason: failureReason(failure),
            }),
          );
          if (failure instanceof ResponseTooLarge) {
            // The caller chose an answer too large to relay; the next provider would send the same.
            throw new GatewayHttpError(400, "invalid-request");
          }
          if (
            !(
              counted(failure) ||
              failure instanceof ProviderFailure ||
              failure instanceof BrokenCircuitError
            )
          ) {
            throw failure;
          }
          if (options.broadcast === true && !refused(failure)) {
            // The provider may have relayed the transaction; no other answer is safe to invent.
            throw new GatewayHttpError(502, "outcome-unknown");
          }
          if (failure instanceof ProviderFailure && failure.retryAfterSeconds !== undefined) {
            retryAfter = Math.min(
              retryAfter ?? Number.POSITIVE_INFINITY,
              failure.retryAfterSeconds,
            );
          }
          if (failure instanceof ProviderFailure && failure.share !== undefined) {
            shareRefusals += 1;
            if (failure.share === "rate-limited") {
              sawShareRateLimited = true;
              shareRetryAfter = Math.min(
                shareRetryAfter,
                failure.retryAfterSeconds ?? UNAVAILABLE_RETRY_AFTER_SECONDS,
              );
            }
          } else {
            sawOtherFailure = true;
          }
          return from(index + 1);
        }
      };
      return from(0);
    },
  };
}

function makePolicy(log: (line: string) => void, provider: ResolvedProvider) {
  const breaker = circuitBreaker(handleWhen(counted), {
    halfOpenAfter: BREAKER_HALF_OPEN_MS,
    breaker: new ConsecutiveBreaker(BREAKER_FAILURES),
  });
  const transition = (state: string) => () =>
    log(
      JSON.stringify({
        event: "breaker",
        provider: provider.id,
        upstream: provider.url,
        state,
      }),
    );
  breaker.onBreak(transition("open"));
  breaker.onHalfOpen(transition("half-open"));
  breaker.onReset(transition("closed"));
  return wrap(
    breaker,
    // abortOnReturn: a streamed Esplora body outlives its attempt and is bounded by its own
    // deadline, so the attempt's signal must not be aborted when execute() returns.
    timeout(UPSTREAM_TIMEOUT_MS, { strategy: TimeoutStrategy.Aggressive, abortOnReturn: false }),
  );
}

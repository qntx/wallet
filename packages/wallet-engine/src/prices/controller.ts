/**
 * Spot prices of the assets the engine holds, from the gateway's `POST /v1/prices/:family`.
 * Display-only: nothing that builds, approves or signs a transaction may read this state
 * (lint-enforced — only the composition root imports `prices/`).
 *
 * One request runs per chain-family scope, under that scope's own client id, and names only that
 * family's assets — a request never carries a cross-family asset set, so the held portfolio links
 * no scopes beyond what each scope's own traffic already shows. An asset whose namespace has no
 * family is never sent.
 *
 * Fetches are single-flight: a refresh asked for while one runs runs once more after it. A newly
 * held asset triggers a refresh; the full set is re-read every {@link PRICES_POLL_MS} while the
 * host is visible. Every answer is schema-checked as a whole — a malformed one is a failure, never
 * partial data. On failure the previous quotes stay (their `updatedAt` makes them stale); an asset
 * the gateway reports `missing` is marked `unpriced` and keeps its previous quote too; an
 * `unsupported` answer is permanent — the asset loses any stored quote and is marked `unsupported`.
 * Quotes and the chosen currency persist in the EngineStore (the asset set is private: never the
 * public store); lock clears them from memory.
 */
import * as z from "zod/mini";

import { Controller } from "../controller.ts";
import type { EngineLogger } from "../events.ts";
import { gatewayFetch } from "../gateway/client.ts";
import type { GatewayConfig } from "../gateway/client.ts";
import {
  MAX_PRICE_ASSETS,
  fiatCurrency,
  fiatPrice,
  parseWith,
  percentChange,
  priceAssetFamily,
  priceAssetId,
  priceHistory,
  priceHistoryPath,
  priceHistoryRequest,
  prices,
  pricesPath,
} from "../gateway/contract/index.ts";
import type {
  FiatCurrency,
  PriceFamily,
  PriceHistoryRange,
  PricesResponse,
} from "../gateway/contract/index.ts";
import type { NetworkController } from "../networks/controller.ts";
import { readJson } from "../store/json.ts";
import type { EngineStore } from "../store/port.ts";
import { repeat, timeoutSignal } from "../timer.ts";
import type { SetTimer } from "../timer.ts";

export const PRICES_POLL_MS = 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const COLLECTION = "prices";
const SNAPSHOT_KEY = "snapshot";

export type PriceQuoteState = {
  readonly price: string;
  // oxlint-disable-next-line typescript/no-restricted-types -- wire shape: null when the provider has no 24 h change
  readonly change24h: string | null;
  readonly updatedAt: number;
};

/** Why the last fetch failed: no gateway configured, it failed or refused, or it answered junk. */
export type PricesFailure = "no-gateway" | "unavailable" | "rate-limited" | "invalid-response";

export type PriceHistory =
  | {
      readonly kind: "points";
      readonly points: ReadonlyArray<{ readonly at: number; readonly price: string }>;
    }
  | {
      readonly kind: "unavailable";
      readonly reason: "unsupported" | "unpriced" | PricesFailure;
    };

export type PricesState = {
  readonly currency: FiatCurrency;
  /** Asset id → its latest quote; only assets still held are kept. */
  readonly quotes: Readonly<Record<string, PriceQuoteState>>;
  /** Per-asset errors: `unpriced` when no provider had a price, `unsupported` when none maps it. */
  readonly errors: Readonly<Record<string, "unpriced" | "unsupported">>;
  // oxlint-disable-next-line typescript/no-restricted-types -- state shape: null after a success
  readonly failure: PricesFailure | null;
  /** The last successful fetch, Unix ms. */
  // oxlint-disable-next-line typescript/no-restricted-types -- state shape: null until a fetch succeeds
  readonly fetchedAt: number | null;
};

export type PricesControllerOptions = {
  readonly gateway: GatewayConfig | undefined;
  readonly fetch: typeof globalThis.fetch;
  /** The session EngineStore — the engine opens it once per unlock and closes it on lock. */
  readonly openStore: () => Promise<EngineStore>;
  readonly setTimer: SetTimer;
  readonly now: () => number;
  readonly logger: EngineLogger;
  readonly networks: Pick<NetworkController, "withinGatewayBound">;
  /** Every priceable asset id the engine holds a balance of now. */
  readonly held: () => ReadonlyArray<string>;
  /** Calls `listener` whenever `held` may have changed; returns the unsubscribe. */
  readonly onHeldChange: (listener: () => void) => () => void;
};

const storedSnapshot = z.object({
  currency: fiatCurrency,
  quotes: z.record(
    priceAssetId,
    z.object({
      price: fiatPrice,
      change24h: z.union([percentChange, z.null()]),
      updatedAt: z.number().check(z.int(), z.positive()),
    }),
  ),
});

const emptyState = (currency: FiatCurrency): PricesState => ({
  currency,
  quotes: {},
  errors: {},
  failure: null,
  fetchedAt: null,
});

const assetNetwork = (asset: string): string => asset.split("/")[0] ?? asset;

const chunks = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_v, i) =>
    items.slice(i * size, (i + 1) * size),
  );

/** The answer when it is a valid response to exactly this request, else the failure it is. */
const checkAnswer = (
  body: unknown,
  currency: FiatCurrency,
  asked: ReadonlyArray<string>,
): PricesResponse | PricesFailure => {
  const answer = parseWith(prices.response, body);
  if (answer === undefined || answer.currency !== currency) {
    return "invalid-response";
  }
  const named = [...answer.prices.map((q) => q.asset), ...answer.missing, ...answer.unsupported];
  const wanted = new Set(asked);
  return named.length === wanted.size &&
    new Set(named).size === wanted.size &&
    named.every((a) => wanted.has(a))
    ? answer
    : "invalid-response";
};

export class PricesController extends Controller<PricesState> {
  private readonly options: PricesControllerOptions;
  private readonly fetchGateway: typeof globalThis.fetch;
  private engineStore: EngineStore | undefined;
  private active = false;
  private visible = false;
  private epoch = 0;
  private cancelPoll: (() => void) | undefined;
  private unsubscribe: (() => void) | undefined;
  private inflight: Promise<void> | undefined;
  private rerun = false;
  /** Assets some request of this unlock already named — a newly held asset is one not in here. */
  private readonly asked = new Set<string>();
  private readonly aborts = new Set<() => void>();

  constructor(options: PricesControllerOptions) {
    super({ name: "prices", defaultState: () => emptyState("usd") });
    this.options = options;
    this.fetchGateway = gatewayFetch(options.fetch, options.gateway);
  }

  async init(): Promise<void> {
    this.engineStore = await this.options.openStore();
    const raw = await this.engineStore.collection(COLLECTION).get(SNAPSHOT_KEY);
    const stored = raw === undefined ? undefined : parseWith(storedSnapshot, readJson(raw));
    if (raw !== undefined && stored === undefined) {
      this.options.logger.warn("ignoring a malformed stored price snapshot");
    }
    if (stored !== undefined) {
      this.update(() => ({ ...emptyState(stored.currency), quotes: stored.quotes }));
    }
    this.active = true;
    this.unsubscribe = this.options.onHeldChange(() => {
      this.refreshIfNewlyHeld();
    });
    if (this.visible) {
      this.armPoll();
      void this.refresh();
    } else {
      // Balances read before the subscription existed (earlier in the unlock) count as new too.
      this.refreshIfNewlyHeld();
    }
  }

  lock(): void {
    this.active = false;
    this.epoch += 1;
    this.cancelPoll?.();
    this.cancelPoll = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const abort of this.aborts) {
      abort();
    }
    this.aborts.clear();
    this.asked.clear();
    this.engineStore = undefined;
    this.update(() => emptyState("usd"));
  }

  async destroy(): Promise<void> {
    this.lock();
    await Promise.resolve();
  }

  /** Visible: refresh now, then every {@link PRICES_POLL_MS}. Hidden: stop polling. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) {
      this.cancelPoll?.();
      this.cancelPoll = undefined;
      return;
    }
    if (this.active && this.cancelPoll === undefined) {
      this.armPoll();
      void this.refresh();
    }
  }

  /** Switches the quote currency: drops every quote, persists the choice, refetches. */
  async setCurrency(currency: FiatCurrency): Promise<void> {
    if (!this.active || currency === this.getState().currency) {
      return;
    }
    this.epoch += 1;
    this.asked.clear();
    this.update(() => emptyState(currency));
    await this.persist();
    await this.refresh();
  }

  /** One asset's price series through the gateway, stateless and display-only. */
  async history(params: {
    readonly asset: string;
    readonly currency: FiatCurrency;
    readonly range: PriceHistoryRange;
  }): Promise<PriceHistory> {
    const request = parseWith(priceHistoryRequest, params);
    const family = request === undefined ? undefined : priceAssetFamily(request.asset);
    if (request === undefined || family === undefined) {
      return { kind: "unavailable", reason: "unsupported" };
    }
    const { gateway } = this.options;
    if (
      gateway === undefined ||
      !this.options.networks.withinGatewayBound(assetNetwork(request.asset))
    ) {
      return { kind: "unavailable", reason: "no-gateway" };
    }
    const bound = timeoutSignal(FETCH_TIMEOUT_MS, this.options.setTimer);
    this.aborts.add(bound.abort);
    try {
      const response = await this.fetchGateway(
        `${gateway.url.replace(/\/+$/, "")}${priceHistoryPath(family)}`,
        {
          method: priceHistory.method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
          signal: bound.signal,
        },
      );
      if (response.status === 429) {
        return { kind: "unavailable", reason: "rate-limited" };
      }
      if (!response.ok) {
        return { kind: "unavailable", reason: "unavailable" };
      }
      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        return { kind: "unavailable", reason: "invalid-response" };
      }
      const answer = parseWith(priceHistory.response, raw);
      if (
        answer === undefined ||
        answer.asset !== request.asset ||
        answer.currency !== request.currency ||
        answer.range !== request.range
      ) {
        return { kind: "unavailable", reason: "invalid-response" };
      }
      if (answer.status !== "ok") {
        return {
          kind: "unavailable",
          reason: answer.status === "unsupported" ? "unsupported" : "unpriced",
        };
      }
      const last = answer.points.at(-1)?.at;
      if (last === undefined || last > this.options.now() + 5 * 60 * 1000) {
        return { kind: "unavailable", reason: "invalid-response" };
      }
      return { kind: "points", points: answer.points };
    } catch (error) {
      this.options.logger.warn("price history request failed", error);
      return { kind: "unavailable", reason: "unavailable" };
    } finally {
      bound.cancel();
      this.aborts.delete(bound.abort);
    }
  }

  /** Fetches quotes for every held asset; resolves once the state reflects the answer. */
  async refresh(): Promise<void> {
    if (!this.active) {
      return undefined;
    }
    if (this.inflight !== undefined) {
      this.rerun = true;
      return this.inflight;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          this.rerun = false;
          // oxlint-disable-next-line eslint/no-await-in-loop -- a rerun must follow the run it waited on
          await this.fetchOnce();
        } while (this.rerun && this.active);
      } finally {
        this.inflight = undefined;
      }
    };
    this.inflight = run();
    return this.inflight;
  }

  private refreshIfNewlyHeld(): void {
    if (this.priceable().some((asset) => !this.asked.has(asset))) {
      void this.refresh();
    }
  }

  private priceable(): string[] {
    return this.options
      .held()
      .filter((asset) => this.options.networks.withinGatewayBound(assetNetwork(asset)));
  }

  private armPoll(): void {
    this.cancelPoll = repeat(
      this.options.setTimer,
      PRICES_POLL_MS,
      async () => this.refresh(),
      (error) => {
        this.options.logger.warn("price refresh failed", error);
      },
    );
  }

  private async fetchOnce(): Promise<void> {
    const { gateway } = this.options;
    if (gateway === undefined) {
      this.update((s) => ({ ...s, failure: "no-gateway" }));
      return;
    }
    const assets = [...new Set(this.priceable())].sort();
    if (assets.length === 0) {
      return;
    }
    const { epoch } = this;
    const { currency } = this.getState();
    for (const asset of assets) {
      this.asked.add(asset);
    }
    // One request per family scope — a cross-family asset set is never sent. Assets whose
    // namespace has no family go straight to `unsupported` and leave no request.
    const grouped = new Map<PriceFamily, string[]>();
    const unsendable: string[] = [];
    for (const asset of assets) {
      const family = priceAssetFamily(asset);
      if (family === undefined) {
        unsendable.push(asset);
      } else {
        const list = grouped.get(family) ?? [];
        list.push(asset);
        grouped.set(family, list);
      }
    }
    const answers = await Promise.all(
      [...grouped].flatMap(([family, familyAssets]) =>
        chunks(familyAssets, MAX_PRICE_ASSETS).map(async (batch) =>
          this.request(gateway, currency, pricesPath(family), batch),
        ),
      ),
    );
    if (epoch !== this.epoch) {
      return;
    }
    const failure = answers.find((a): a is PricesFailure => typeof a === "string");
    if (failure !== undefined) {
      this.update((s) => ({ ...s, failure }));
      return;
    }
    const answered = answers.filter((a): a is PricesResponse => typeof a !== "string");
    const fresh = new Map(answered.flatMap((a) => a.prices).map((q) => [q.asset, q]));
    const missing = answered.flatMap((a) => a.missing);
    const unsupported = new Set([...unsendable, ...answered.flatMap((a) => a.unsupported)]);
    const fetchedAt = this.options.now();
    this.update((s) => ({
      ...s,
      quotes: Object.fromEntries(
        assets.flatMap((asset) => {
          const previous = s.quotes[asset];
          const answered = fresh.get(asset);
          // An unsupported asset has no price coverage at all — drop any stored quote.
          // An older answer must not rewind a newer stored quote — unless the stored quote is
          // future-dated, which is never kept over a real answer.
          const quote = unsupported.has(asset)
            ? undefined
            : previous !== undefined &&
                answered !== undefined &&
                previous.updatedAt > answered.updatedAt &&
                previous.updatedAt <= fetchedAt
              ? previous
              : (answered ?? previous);
          return quote === undefined
            ? []
            : [
                [
                  asset,
                  { price: quote.price, change24h: quote.change24h, updatedAt: quote.updatedAt },
                ],
              ];
        }),
      ),
      errors: Object.fromEntries([
        ...missing.map((asset) => [asset, "unpriced" as const] as const),
        ...[...unsupported].map((asset) => [asset, "unsupported" as const] as const),
      ]),
      failure: null,
      fetchedAt,
    }));
    await this.persist();
  }

  private async request(
    gateway: GatewayConfig,
    currency: FiatCurrency,
    path: string,
    assets: ReadonlyArray<string>,
  ): Promise<PricesResponse | PricesFailure> {
    const bound = timeoutSignal(FETCH_TIMEOUT_MS, this.options.setTimer);
    this.aborts.add(bound.abort);
    try {
      const response = await this.fetchGateway(`${gateway.url.replace(/\/+$/, "")}${path}`, {
        method: prices.method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currency, assets }),
        signal: bound.signal,
      });
      if (response.status === 429) {
        return "rate-limited";
      }
      if (!response.ok) {
        return "unavailable";
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return "invalid-response";
      }
      return checkAnswer(body, currency, assets);
    } catch (error) {
      this.options.logger.warn("price request failed", error);
      return "unavailable";
    } finally {
      bound.cancel();
      this.aborts.delete(bound.abort);
    }
  }

  private async persist(): Promise<void> {
    const store = this.engineStore;
    if (store === undefined) {
      return;
    }
    const { currency, quotes } = this.getState();
    try {
      await store
        .collection(COLLECTION)
        .put(SNAPSHOT_KEY, new TextEncoder().encode(JSON.stringify({ currency, quotes })));
    } catch (error) {
      this.options.logger.warn("price snapshot could not be saved", error);
    }
  }
}

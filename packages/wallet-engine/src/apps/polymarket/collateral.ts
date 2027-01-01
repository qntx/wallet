import { HttpRequestError, TimeoutError } from "viem";

import type { Wallet } from "@qntx/wallet";

import { parseDecimal } from "../spi.ts";
import type { AppGroup, AppNetworks, AppStorage } from "../spi.ts";
import type { PolymarketBalance } from "./account.ts";
import { pinCollateral } from "./chain.ts";
import type { PolymarketCredentials, PolymarketCredentialStore } from "./credentials.ts";
import { PolymarketError } from "./errors.ts";
import type { PolymarketL2 } from "./l2.ts";
import { requireNoRelay } from "./relay.ts";
import {
  collateralBalance,
  MAX_WALLET_ORDERS,
  settlementWatermark,
  unknownSchema,
  walletOrdersPage,
} from "./schemas.ts";
import type { SchemaOutput } from "./schemas.ts";
import { PRODUCTION_VENUE } from "./venue.ts";
import type { PolymarketVenue } from "./venue.ts";
import type { PolymarketWallets } from "./wallets.ts";

const WINDOW_MS = 5000;
const QUERY = { asset_type: "COLLATERAL", signature_type: 3 };
const UPDATE = "/balance-allowance/update";
const unavailable = () =>
  new PolymarketError(
    "unavailable",
    "cannot verify spendable pUSD; obtain a fresh wallet observation",
  );
const malformed = () => new PolymarketError("malformed", "invalid collateral units or range");

/**
 * Independent, gap-free wallet-wide settlement ledger. Return `undefined` unless all signers,
 * orders, holds and funding writes are reconciled through `blockHash` with only ordinary pUSD spot
 * principal outstanding. In particular, delayed orders, unknown writes and unsettled fills preclude
 * a watermark. Advance `revision` on every event, gap or session change, including ABA changes.
 * `observedAt` and the last signer-set change `signerChangedAt` are Unix milliseconds. Neither CLOB
 * GET responses nor an API-key user socket establish this coverage.
 */
export type PolymarketSettlement = (wallet: `0x${string}`) =>
  | {
      readonly network: "eip155:137" | "eip155:80002";
      readonly wallet: `0x${string}`;
      readonly signer: `0x${string}`;
      readonly blockHash: string;
      readonly revision: number;
      readonly observedAt: number;
      readonly signerChangedAt: number;
      readonly status: "settled";
    }
  | undefined;

export type CollateralOptions =
  | { readonly settlement?: never; readonly onSelectedGroup?: never }
  | {
      /** Independent wallet-wide ledger. Without it collateral reads reject with `unavailable`. */
      readonly settlement: PolymarketSettlement;
      /** Pass `engine.accounts.onSelectedGroup` to invalidate reads on every selection change. */
      readonly onSelectedGroup: (listener: () => void) => () => void;
    };

type Row = SchemaOutput<typeof walletOrdersPage>["data"][number];

// Order lifecycle §Balance requirements: only unfilled BUY principal ties up pUSD. Keep
// precision until the final per-order ceiling, even for a sub-micro share remainder.
const principal = (row: Row): bigint => {
  const size = parseDecimal(row.original_size);
  const filled = parseDecimal(row.size_matched);
  const price = parseDecimal(row.price);
  const scale = Math.max(size.scale, filled.scale);
  const remaining =
    size.units * 10n ** BigInt(scale - size.scale) -
    filled.units * 10n ** BigInt(scale - filled.scale);
  if (remaining < 0n || price.units === 0n || price.units >= 10n ** BigInt(price.scale)) {
    throw malformed();
  }
  if (row.side === "SELL") {
    return 0n;
  }
  const divisor = 10n ** BigInt(scale + price.scale);
  return (remaining * price.units * 1_000_000n + divisor - 1n) / divisor;
};

type Sample = {
  readonly get: (path: string, query: Record<string, string | number>) => Promise<unknown>;
  readonly wallet: string;
};

const scan = async ({ get, wallet }: Sample) => {
  const cursors = new Set<string>();
  const ids = new Set<string>();
  const orders: string[] = [];
  let reserved = 0n;
  let cursor: string | undefined;
  for (let page = 0; page < 32; page += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the venue supplies the next opaque cursor.
    const raw = await get("/data/wallet-open-orders", cursor === undefined ? {} : { cursor });
    // Distinguish absent evidence from a supplied but invalid amount. Never forward the issues.
    const parsed = walletOrdersPage.safeParse(raw, { reportInput: true });
    if (!parsed.success) {
      if (
        parsed.error.issues.some(
          ({ path, input }) =>
            input !== undefined &&
            ["price", "original_size", "size_matched"].includes(String(path.at(-1))),
        )
      ) {
        throw malformed();
      }
      throw unavailable();
    }
    const { data, count, limit, next_cursor: next } = parsed.data;
    if (
      count !== data.length ||
      count > limit ||
      orders.length + count > MAX_WALLET_ORDERS ||
      cursors.has(next)
    ) {
      throw unavailable();
    }
    for (const row of data) {
      const id = row.id.toLowerCase();
      const maker = row.maker_address.toLowerCase();
      if (maker !== wallet.toLowerCase() || ids.has(id)) {
        throw unavailable();
      }
      ids.add(id);
      reserved += principal(row);
      orders.push(
        JSON.stringify([
          id,
          row.signer.toLowerCase(),
          maker,
          row.owner,
          row.market,
          row.asset_id,
          row.side,
          row.price,
          row.original_size,
          row.size_matched,
          row.status,
          row.order_type,
          row.expiration,
        ]),
      );
    }
    if (next === "") {
      orders.sort();
      return { reserved, orders };
    }
    cursors.add(next);
    cursor = next;
  }
  throw unavailable();
};

const readTotal = (raw: unknown, total: bigint) => {
  const parsed = collateralBalance.safeParse(raw);
  if (!parsed.success) {
    if (
      parsed.error.issues.some((issue) => issue.code === "unrecognized_keys") ||
      typeof raw !== "object" ||
      raw === null ||
      !("balance" in raw) ||
      !("allowances" in raw)
    ) {
      throw unavailable();
    }
    throw malformed();
  }
  if (BigInt(parsed.data.balance) !== total) {
    throw unavailable();
  }
  return parsed.data;
};

const measure = async (
  sample: Sample,
  total: bigint,
  refresh: boolean,
): Promise<PolymarketBalance> => {
  const balance = async (path = "/balance-allowance") =>
    readTotal(await sample.get(path, QUERY), total);
  if (refresh) {
    await balance(UPDATE);
  }
  await balance();
  const first = await scan(sample);
  await balance();
  const second = await scan(sample);
  const result = await balance();
  if (
    first.orders.length !== second.orders.length ||
    first.orders.some((order, i) => order !== second.orders[i])
  ) {
    throw unavailable();
  }
  if (first.reserved > total) {
    throw malformed();
  }
  return { ...result, available: String(total - first.reserved) };
};

// An authenticated error can include reflected credentials, cursor fragments or order data.
const failure = (error: unknown): PolymarketError => {
  // Standalone chain reads wrap a failed corroborator as unavailable. Here both RPCs are required.
  const rpc =
    error instanceof PolymarketError && error.category === "unavailable" ? error.cause : error;
  if (rpc instanceof TimeoutError) {
    return new PolymarketError("timeout", "Polygon request timed out");
  }
  if (rpc instanceof HttpRequestError && rpc.status === undefined) {
    return new PolymarketError("network", "could not reach Polygon");
  }
  if (
    !(error instanceof PolymarketError) ||
    error.category === "clock-skew" ||
    error.category === "deployment-mismatch"
  ) {
    return unavailable();
  }
  return new PolymarketError(
    error.category,
    "could not verify collateral; request a new observation",
    error.status === undefined ? {} : { status: error.status },
  );
};

type Guard = {
  readonly read: (
    group: AppGroup,
    refresh: boolean,
    l2: PolymarketL2,
    wallets: PolymarketWallets,
  ) => Promise<PolymarketBalance>;
  readonly stream: (view: symbol, state: "event" | "gap" | "clear") => void;
  readonly write: <T>(run: () => Promise<T>) => Promise<T>;
};

/** Only in-flight reads hold credentials. A newer read (also across groups) supersedes the old. */
export function createCollateralGuard(
  options: CollateralOptions & {
    readonly now: () => number;
    readonly wallet: Wallet;
    readonly credentials: PolymarketCredentialStore;
    readonly networks: AppNetworks;
    readonly storage: AppStorage;
    readonly venue?: PolymarketVenue;
  },
): Guard {
  const venue = options.venue ?? PRODUCTION_VENUE;
  const gaps = new Set<symbol>();
  let generation = 0;
  let writes = 0;
  let changedAt = -1;
  const invalidate = () => {
    generation += 1;
    changedAt = options.now();
  };
  const stream: Guard["stream"] = (view, state) => {
    invalidate();
    if (state === "gap") {
      gaps.add(view);
    } else if (state === "clear") {
      gaps.delete(view);
    }
  };
  const write = async <T>(run: () => Promise<T>): Promise<T> => {
    writes += 1;
    try {
      return await run();
    } finally {
      writes -= 1;
      invalidate();
    }
  };

  const read: Guard["read"] = async (group, refresh, l2, wallets) => {
    const start = options.now();
    generation += 1;
    const current = generation;
    let locked = false;
    const stop = options.wallet.subscribe(() => {
      const snapshot = options.wallet.getSnapshot();
      if (snapshot.vault.status !== "unlocked") {
        locked = true;
      } else if (!snapshot.wallets.some((w) => w.walletId === group.walletId)) {
        invalidate();
      }
    });
    const off = options.credentials.onChange((changed) => {
      if (changed.walletId === group.walletId && changed.groupIndex === group.groupIndex) {
        invalidate();
      }
    });
    const check = () => {
      if (locked || options.wallet.getSnapshot().vault.status !== "unlocked") {
        throw new PolymarketError("unlock-required", "the vault is locked");
      }
      const elapsed = options.now() - start;
      if (
        generation !== current ||
        gaps.size > 0 ||
        writes !== 0 ||
        elapsed < 0 ||
        elapsed > WINDOW_MS
      ) {
        throw unavailable();
      }
    };
    let offSelection: (() => void) | undefined;
    try {
      if (options.settlement !== undefined) {
        // Switching back does not restore the original read, but it is not a venue mutation.
        offSelection = options.onSelectedGroup(() => {
          generation += 1;
        });
      }
      const auth = await l2.authorize(group);
      check();
      const observe = (credentials: PolymarketCredentials) => {
        check();
        if (
          credentials.owner !== auth.owner ||
          credentials.apiKey !== auth.apiKey ||
          credentials.secret !== auth.secret ||
          credentials.passphrase !== auth.passphrase
        ) {
          throw unavailable();
        }
      };
      await l2.checkClock(WINDOW_MS);
      check();
      // NetworkController replaces its cached client when the configured endpoints change.
      const client = options.networks.client(venue.network);
      const { wallet, deployed, kind } = await wallets.locate(auth.owner);
      if (!deployed || kind !== "deposit-wallet") {
        throw unavailable();
      }
      const watermark = () => {
        const parsed = settlementWatermark.safeParse(options.settlement?.(wallet));
        check();
        if (!parsed.success) {
          throw unavailable();
        }
        const mark = parsed.data;
        const age = options.now() - mark.observedAt;
        if (
          mark.network !== venue.network ||
          mark.wallet.toLowerCase() !== wallet.toLowerCase() ||
          mark.signer.toLowerCase() !== auth.owner.toLowerCase() ||
          mark.observedAt <= changedAt ||
          age < 0 ||
          age > WINDOW_MS ||
          start - mark.signerChangedAt < WINDOW_MS
        ) {
          throw unavailable();
        }
        return mark;
      };
      await requireNoRelay(options.storage, group, venue.storage.relay);
      const before = watermark();
      const get: Sample["get"] = async (path, query) => {
        check();
        const answer = await l2.request(
          group,
          { method: "GET", path, query, observe },
          unknownSchema,
        );
        check();
        return answer;
      };
      const pin = await pinCollateral(options.networks, wallet, venue);
      if (before.blockHash !== pin.hash) {
        throw unavailable();
      }
      const result = await measure({ get, wallet }, pin.total, refresh);
      check();
      await pin.verify();
      await requireNoRelay(options.storage, group, venue.storage.relay);
      observe(await l2.authorize(group));
      const after = watermark();
      if (
        options.networks.client(after.network) !== client ||
        after.revision !== before.revision ||
        after.blockHash !== pin.hash ||
        after.observedAt < before.observedAt ||
        after.signerChangedAt !== before.signerChangedAt
      ) {
        throw unavailable();
      }
      return result;
    } catch (error) {
      if (locked) {
        throw new PolymarketError("unlock-required", "the vault is locked");
      }
      throw generation === current ? failure(error) : unavailable();
    } finally {
      offSelection?.();
      off();
      stop();
    }
  };
  return { read, write, stream };
}

/** Enable verifies the allowance update itself, not permission to spend the balance. */
export async function updateCollateral(l2: PolymarketL2, group: AppGroup): Promise<void> {
  await l2.request(group, { method: "GET", path: UPDATE, query: QUERY }, collateralBalance);
}

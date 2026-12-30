import { isAddress } from "viem";

import type { SparkNetwork } from "@qntx/spark";
import { WalletError } from "@qntx/wallet";
import type { KeyInfo, Wallet, WalletInfo } from "@qntx/wallet";
import { bitcoinNetwork, changeScanReach } from "@qntx/wallet-chains/bitcoin";
import { isTronAddress } from "@qntx/wallet-chains/tron";
import type { ChainAccountsParams } from "@qntx/wallet/protocol";

import { scanChain } from "../chains/bitcoin-scan.ts";
import type { Esplora } from "../chains/bitcoin.ts";
import { account as tronAccount } from "../chains/tron.ts";
import type { TronApi } from "../chains/tron.ts";
import { Controller } from "../controller.ts";
import type { EngineLogger } from "../events.ts";
import type { MetaDocGroup, MetaDocTree } from "../meta/doc.ts";
import type { SparkController } from "../spark/controller.ts";
import { SparkControllerError } from "../spark/errors.ts";
import type { EngineCollection, EngineStore } from "../store/port.ts";
import { errorMessage } from "../transactions/route.ts";
import { AccountTreeError } from "./errors.ts";

export type AccountGroup = {
  readonly walletId: string;
  readonly index: number;
  /** `discoverGroups` result — family key → used; a family error lives under `errors`. */
  readonly used?: Readonly<Record<string, boolean>>;
  readonly errors?: Readonly<Record<string, string>>;
  /** Families only the external signer can answer — no material is cached for them. */
  readonly signer?: Readonly<Record<string, "device-required">>;
  readonly name?: string;
  readonly hidden: boolean;
  /** A social identity (64 lowercase hex) bound to this group; one identity binds one group. */
  readonly boundPubkey?: string;
  /** Last local edit time (ms); reconcile- and discovery-created entries start at 0. */
  readonly updatedAt: number;
};

export type AccountTreeState = {
  readonly status: "locked" | "ready";
  readonly wallets: ReadonlyArray<{
    readonly walletId: string;
    readonly name?: string;
    readonly updatedAt: number;
    readonly custody: WalletInfo["custody"];
    /** `incomplete` — a card wallet still waiting on a member card — holds no groups. */
    readonly state: "ready" | "incomplete";
  }>;
  readonly groups: Readonly<Record<string, ReadonlyArray<AccountGroup>>>;
  // oxlint-disable-next-line typescript/no-restricted-types -- spec shape: no wallets → null
  readonly selected: { readonly walletId: string; readonly groupIndex: number } | null;
  readonly totals: Readonly<Record<string, number>>;
};

type DiscoveryNetworks = {
  readonly client: (network: string) => {
    readonly getTransactionCount: (p: {
      readonly address: `0x${string}`;
      readonly blockTag: "latest";
    }) => Promise<number>;
    readonly getBalance: (p: { readonly address: `0x${string}` }) => Promise<bigint>;
  };
  readonly solanaRpc: (network: string) => {
    readonly call: (method: string, params: unknown[]) => Promise<unknown>;
  };
  readonly esplora: (network: string) => Esplora;
  readonly tronApi: (network: string) => TronApi;
  readonly enabled: (family: "evm" | "solana" | "bitcoin" | "tron") => ReadonlyArray<string>;
};

export type AccountTreeControllerOptions = {
  readonly wallet: Wallet;
  readonly setTimer: (ms: number, fn: () => void) => () => void;

  /**
   * The Spark lane; absent → `driveSpark`/totals are inert, discovery omits the spark family and
   * the persisted Spark totals are preserved byte-identical rather than surfaced.
   */
  readonly spark?: {
    readonly controller: SparkController;
    readonly network: SparkNetwork;
  };
  readonly networks?: DiscoveryNetworks;
  readonly chains: {
    readonly account: (
      params: ChainAccountsParams,
    ) => Promise<
      { readonly address: string } | { readonly xpub: string; readonly changeMark: number }
    >;
  };
  readonly logger: EngineLogger;
  readonly now: () => number;
};

type PersistedTree = {
  readonly wallets: Readonly<
    Record<string, { readonly name?: string; readonly updatedAt: number }>
  >;
  readonly groups: Readonly<Record<string, ReadonlyArray<AccountGroup>>>;
  // oxlint-disable-next-line typescript/no-restricted-types -- wire contract: selected may be null
  readonly selected: { readonly walletId: string; readonly groupIndex: number } | null;
  readonly totals: Readonly<Record<string, number>>;
};

const EMPTY_TREE: PersistedTree = { wallets: {}, groups: {}, selected: null, totals: {} };

const TOTAL_KEY = (walletId: string, index: number): string => `${walletId}:${index}`;

const withoutBinding = (g: AccountGroup): AccountGroup => {
  const { boundPubkey: _removed, ...rest } = g;
  return rest;
};

const NAME_MAX = 24;
const TOTALS_DEBOUNCE_MS = 1000;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const own = (o: Record<string, unknown>, k: string): boolean => Object.hasOwn(o, k);

const isNonNegativeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function validateName(v: unknown): string | undefined {
  if (v === undefined) {
    return undefined;
  }
  if (typeof v !== "string") {
    return undefined;
  }
  const name = v.trim();
  return name.length > 0 && name.length <= NAME_MAX ? name : undefined;
}

const KNOWN_GROUP_KEYS = new Set([
  "walletId",
  "index",
  "name",
  "hidden",
  "boundPubkey",
  "updatedAt",
]);
const KNOWN_TOP_KEYS = new Set(["wallets", "groups", "selected", "totals"]);
const KNOWN_WALLET_KEYS = new Set(["name", "updatedAt"]);
const KNOWN_SELECTED_KEYS = new Set(["walletId", "groupIndex"]);

const PUBKEY_RE = /^[0-9a-f]{64}$/;

/** Strict decode — any malformed shape or unknown key returns `undefined`. */
function decodeTree(bytes: Uint8Array): PersistedTree | undefined {
  try {
    const text = new TextDecoder().decode(bytes);
    const raw: unknown = JSON.parse(text);
    if (!isPlainObject(raw)) {
      return undefined;
    }
    for (const k of Object.keys(raw)) {
      if (!KNOWN_TOP_KEYS.has(k)) {
        return undefined;
      }
    }
    const rawWallets = raw["wallets"];
    const rawGroups = raw["groups"];
    const rawSelected = raw["selected"];
    const rawTotals = raw["totals"];
    if (!isPlainObject(rawWallets) || !isPlainObject(rawGroups) || !isPlainObject(rawTotals)) {
      return undefined;
    }
    const wallets: Record<string, { name?: string; updatedAt: number }> = {};
    for (const [walletId, w] of Object.entries(rawWallets)) {
      if (!isPlainObject(w) || walletId.length === 0) {
        return undefined;
      }
      for (const k of Object.keys(w)) {
        if (!KNOWN_WALLET_KEYS.has(k)) {
          return undefined;
        }
      }
      const name = validateName(w["name"]);
      if (w["name"] !== undefined && name === undefined) {
        return undefined;
      }
      const { updatedAt } = w;
      if (!isNonNegativeInt(updatedAt)) {
        return undefined;
      }
      wallets[walletId] = { updatedAt, ...(name === undefined ? {} : { name }) };
    }
    const groups: Record<string, AccountGroup[]> = {};
    for (const [walletId, arr] of Object.entries(rawGroups)) {
      if (!Array.isArray(arr)) {
        return undefined;
      }
      const seen = new Set<number>();
      const list: AccountGroup[] = [];
      for (const item of arr) {
        if (!isPlainObject(item)) {
          return undefined;
        }
        for (const k of Object.keys(item)) {
          if (!KNOWN_GROUP_KEYS.has(k)) {
            return undefined;
          }
        }
        if (item["walletId"] !== walletId || !isNonNegativeInt(item["index"])) {
          return undefined;
        }
        const { index } = item;
        if (seen.has(index) || (item["hidden"] !== true && item["hidden"] !== false)) {
          return undefined;
        }
        seen.add(index);
        const name = validateName(item["name"]);
        if (item["name"] !== undefined && name === undefined) {
          return undefined;
        }
        const { updatedAt } = item;
        if (!isNonNegativeInt(updatedAt)) {
          return undefined;
        }
        const { boundPubkey } = item;
        if (
          boundPubkey !== undefined &&
          (typeof boundPubkey !== "string" || !PUBKEY_RE.test(boundPubkey))
        ) {
          return undefined;
        }
        list.push({
          walletId,
          index,
          hidden: item["hidden"],
          updatedAt,
          ...(name === undefined ? {} : { name }),
          ...(boundPubkey === undefined ? {} : { boundPubkey }),
        });
      }
      list.sort((a, b) => a.index - b.index);
      groups[walletId] = list;
    }
    let selected: PersistedTree["selected"] = null;
    if (rawSelected !== undefined && rawSelected !== null) {
      if (!isPlainObject(rawSelected)) {
        return undefined;
      }
      for (const k of Object.keys(rawSelected)) {
        if (!KNOWN_SELECTED_KEYS.has(k)) {
          return undefined;
        }
      }
      const { walletId } = rawSelected;
      const { groupIndex } = rawSelected;
      if (typeof walletId !== "string" || walletId.length === 0 || !isNonNegativeInt(groupIndex)) {
        return undefined;
      }
      selected = { walletId, groupIndex };
    }
    const totals: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawTotals)) {
      if (!own(rawTotals, k) || !isNonNegativeInt(v)) {
        return undefined;
      }
      totals[k] = v;
    }
    return { wallets, groups, selected, totals };
  } catch {
    return undefined;
  }
}

function encodeTree(tree: PersistedTree): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(tree));
}

/**
 * Declarative account tree: wallets come from the Wallet snapshot (reconciled on unlock and on
 * every snapshot change while unlocked), groups/names/hidden/selected/totals persist to the engine
 * store under `accounts/tree`. The controller drives `spark.setAccounts` with the selected group
 * only — an unselected group needs no live client (incoming transfers are claimed whenever it is
 * selected again). The active account's `balanceSats` feeds `totals`, debounced 1 s before
 * persist.
 */
const check = async (
  family: string,
  run: () => Promise<boolean>,
): Promise<
  readonly [
    string,
    { readonly used: boolean; readonly error?: string; readonly signer?: "device-required" },
  ]
> => {
  try {
    return [family, { used: await run() }] as const;
  } catch (error) {
    // An externally signed wallet answers `device-required` for material only the device can
    // derive: the family waits on the signer — neither "unused" nor an error.
    if (error instanceof WalletError && error.code === "device-required") {
      return [family, { used: false, signer: "device-required" }] as const;
    }
    return [family, { used: false, error: errorMessage(error) }] as const;
  }
};

const evmAddress = (v: unknown): `0x${string}` | undefined =>
  typeof v === "string" && isAddress(v) ? v : undefined;

const addressOf = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export class AccountTreeController extends Controller<AccountTreeState> {
  private readonly options: AccountTreeControllerOptions;
  private col: EngineCollection | undefined;
  private sparkUnsubscribe: (() => void) | undefined;
  private cancelTotals: (() => void) | undefined;
  private persistChain: Promise<void> = Promise.resolve();
  /**
   * The persisted `tree.totals` of a Spark-less engine, kept aside on load and written back
   * unchanged by every persist — a later engine with Spark finds exactly what it left.
   */
  private preservedTotals: Readonly<Record<string, number>> = {};

  /** Every imported private key in the vault — a separate list, never a group member. */
  imported = async (): Promise<ReadonlyArray<KeyInfo>> => {
    await Promise.resolve();
    return this.options.wallet.keys.list();
  };

  constructor(options: AccountTreeControllerOptions) {
    super({
      name: "accounts",
      defaultState: () => ({
        status: "locked",
        wallets: [],
        groups: {},
        selected: null,
        totals: {},
      }),
    });
    this.options = options;
  }

  setStore(store: EngineStore | undefined): void {
    this.col = store === undefined ? undefined : store.collection("accounts");
  }

  /** Load persisted state, reconcile with the snapshot, start driving Spark. */
  async init(): Promise<void> {
    const persisted = await this.load();
    const state = persistedToState(persisted);
    if (this.options.spark === undefined) {
      // Totals are Spark balances only: without the module they stay out of state and are
      // preserved through the persisted tree instead.
      this.preservedTotals = persisted.totals;
      this.update(() => ({ status: "ready", ...state, totals: {} }));
    } else {
      this.update(() => ({ status: "ready", ...state }));
    }
    this.reconcile();
    // First drive: the reconciled selection always starts a client for it.
    this.driveSpark(this.getState().selected);
    const { spark } = this.options;
    if (spark !== undefined) {
      this.sparkUnsubscribe = spark.controller.store.subscribe((sparkState) => {
        this.onSparkState(sparkState.accounts);
      });
    }
  }

  async destroy(): Promise<void> {
    this.sparkUnsubscribe?.();
    this.sparkUnsubscribe = undefined;
    await this.lock();
  }

  /** Locked: stop every Spark client, flush pending persists, then drop to the empty state. */
  async lock(): Promise<void> {
    this.sparkUnsubscribe?.();
    this.sparkUnsubscribe = undefined;
    this.options.spark?.controller.setAccounts([]);
    // Flush while the real state is still visible — updating first would persist empties over
    // names, groups, hidden flags and the selection.
    await this.flushTotals();
    this.col = undefined;
    this.update(() => ({
      status: "locked",
      wallets: [],
      groups: {},
      selected: null,
      totals: {},
    }));
    await Promise.resolve();
  }

  /** Reconcile groups/names/selected with `wallet.getSnapshot().wallets`; persists on change. */
  reconcile(): void {
    if (this.getState().status !== "ready") {
      return;
    }
    const snapshot = this.options.wallet.getSnapshot();
    const live = snapshot.wallets.map((w) => w.walletId);
    const liveSet = new Set(live);
    const state = this.getState();
    const entriesById = new Map(state.wallets.map((w) => [w.walletId, w]));
    const liveInfo = new Map(snapshot.wallets.map((w) => [w.walletId, w]));
    const wallets = live.map((walletId) => {
      const existing = entriesById.get(walletId);
      const info = liveInfo.get(walletId);
      const custody: WalletInfo["custody"] = info === undefined ? "vault" : info.custody;
      const state: "ready" | "incomplete" =
        info !== undefined &&
        info.custody === "card" &&
        info.cards.some((c) => c.state === "pending")
          ? "incomplete"
          : "ready";
      return existing === undefined
        ? { walletId, updatedAt: 0, custody, state }
        : { ...existing, custody, state };
    });
    const groups: Record<string, ReadonlyArray<AccountGroup>> = {};
    for (const w of wallets) {
      const existing = state.groups[w.walletId] ?? [];
      groups[w.walletId] =
        w.state === "incomplete"
          ? []
          : existing.length > 0
            ? existing
            : [{ walletId: w.walletId, index: 0, hidden: false, updatedAt: 0 }];
    }
    const totals: Record<string, number> = {};
    for (const [k, v] of Object.entries(state.totals)) {
      const walletId = k.slice(0, Math.max(0, k.lastIndexOf(":")));
      if (liveSet.has(walletId)) {
        totals[k] = v;
      }
    }
    const selected = this.validSelection(groups, live, state.selected);
    const changed =
      JSON.stringify(wallets) !== JSON.stringify(state.wallets) ||
      JSON.stringify(groups) !== JSON.stringify(state.groups) ||
      JSON.stringify(totals) !== JSON.stringify(state.totals) ||
      JSON.stringify(selected) !== JSON.stringify(state.selected);
    if (changed) {
      this.update((s) => ({ ...s, wallets, groups, totals, selected }));
      this.persist();
      // Drive only on effective change — an unchanged reconcile must not stomp a caller-set
      // setAccounts (e.g. tests running two accounts at once).
      this.driveSpark(selected);
    }
  }

  addGroup(walletId: string): number {
    this.mustWallet(walletId);
    this.mustReady(walletId);
    const groups = this.getState().groups[walletId] ?? [];
    let index = 0;
    for (const g of groups) {
      index = Math.max(index, g.index + 1);
    }
    const updatedAt = this.options.now();
    this.mutateGroups(walletId, (list) => [...list, { walletId, index, hidden: false, updatedAt }]);
    return index;
  }

  addGroups(walletId: string, indices: ReadonlyArray<number>): void {
    this.mustWallet(walletId);
    this.mustReady(walletId);
    this.mutateGroups(walletId, (list) => {
      const have = new Set(list.map((g) => g.index));
      const added: AccountGroup[] = [];
      const updatedAt = this.options.now();
      for (const i of indices) {
        if (Number.isSafeInteger(i) && i >= 0 && !have.has(i)) {
          have.add(i);
          added.push({ walletId, index: i, hidden: false, updatedAt });
        }
      }
      return [...list, ...added].sort((a, b) => a.index - b.index);
    });
  }

  renameWallet(walletId: string, name: string): void {
    this.mustWallet(walletId);
    const trimmed = this.checkedName(name);
    const updatedAt = this.options.now();
    this.update((s) => ({
      ...s,
      wallets: s.wallets.map((w) =>
        w.walletId === walletId ? { ...w, name: trimmed, updatedAt } : w,
      ),
    }));
    this.persist();
  }

  renameGroup(walletId: string, index: number, name: string): void {
    this.mustGroup(walletId, index);
    const trimmed = this.checkedName(name);
    const updatedAt = this.options.now();
    this.mutateGroups(walletId, (list) =>
      list.map((g) => (g.index === index ? { ...g, name: trimmed, updatedAt } : g)),
    );
  }

  setHidden(walletId: string, index: number, hidden: boolean): void {
    const state = this.getState();
    this.mustGroup(walletId, index);
    const visible = this.visibleGroups(state).filter(
      (g) => !(g.walletId === walletId && g.index === index),
    );
    if (hidden && visible.length === 0) {
      throw new AccountTreeError("rejected", "cannot hide every account group");
    }
    const updatedAt = this.options.now();
    this.mutateGroups(walletId, (list) =>
      list.map((g) => (g.index === index ? { ...g, hidden, updatedAt } : g)),
    );
    const sel = state.selected;
    if (sel !== null && sel.walletId === walletId && sel.groupIndex === index && hidden) {
      this.selectFallback();
    }
  }

  /** Subscribe to effective selection changes, including automatic fallback and lock. */
  readonly onSelectedGroup = (listener: () => void): (() => void) =>
    this.store.subscribe((state, previous) => {
      if (
        state.selected?.walletId !== previous.selected?.walletId ||
        state.selected?.groupIndex !== previous.selected?.groupIndex
      ) {
        listener();
      }
    });

  select(walletId: string, index: number): void {
    const state = this.getState();
    const group = (state.groups[walletId] ?? []).find((g) => g.index === index);
    if (group === undefined) {
      throw new AccountTreeError("not-found", "account group does not exist");
    }
    if (group.hidden) {
      throw new AccountTreeError("rejected", "cannot select a hidden account group");
    }
    if (state.selected?.walletId === walletId && state.selected.groupIndex === index) {
      return;
    }
    this.update((s) => ({ ...s, selected: { walletId, groupIndex: index } }));
    this.persist();
    this.driveSpark(this.getState().selected);
  }

  /**
   * Binds a social identity to one group. The identity is unique across the whole tree — every
   * group in every wallet carrying it loses the binding (each entry re-stamped).
   */
  bind(walletId: string, index: number, pubkey: string): void {
    this.mustGroup(walletId, index);
    if (!PUBKEY_RE.test(pubkey)) {
      throw new AccountTreeError("invalid-input", "boundPubkey must be 64 lowercase hex");
    }
    const updatedAt = this.options.now();
    this.update((s) => ({
      ...s,
      groups: Object.fromEntries(
        Object.entries(s.groups).map(([wid, list]) => [
          wid,
          list.map((g) => {
            if (wid === walletId && g.index === index) {
              return { ...g, boundPubkey: pubkey, updatedAt };
            }
            if (g.boundPubkey === pubkey) {
              return { ...withoutBinding(g), updatedAt };
            }
            return g;
          }),
        ]),
      ),
    }));
    this.persist();
  }

  unbind(walletId: string, index: number): void {
    this.mustGroup(walletId, index);
    const updatedAt = this.options.now();
    this.mutateGroups(walletId, (list) =>
      list.map((g) => (g.index === index ? { ...withoutBinding(g), updatedAt } : g)),
    );
  }

  /**
   * Which group currently holds a pubkey — merges can leave the same identity on groups in two
   * wallets; the newest `updatedAt` wins, ties resolve by snapshot wallet order then lower index.
   */
  bindingOf(pubkey: string): { walletId: string; groupIndex: number } | undefined {
    const s = this.getState();
    let best:
      | { walletId: string; groupIndex: number; updatedAt: number; walletPos: number }
      | undefined;
    let walletPos = -1;
    for (const w of s.wallets) {
      walletPos += 1;
      for (const g of s.groups[w.walletId] ?? []) {
        if (g.boundPubkey !== pubkey) {
          continue;
        }
        if (
          best === undefined ||
          g.updatedAt > best.updatedAt ||
          (g.updatedAt === best.updatedAt &&
            (walletPos < best.walletPos ||
              (walletPos === best.walletPos && g.index < best.groupIndex)))
        ) {
          best = { walletId: w.walletId, groupIndex: g.index, updatedAt: g.updatedAt, walletPos };
        }
      }
    }
    return best === undefined
      ? undefined
      : { walletId: best.walletId, groupIndex: best.groupIndex };
  }

  /** The wallet's metadata document — every group, hidden included. */
  exportMeta(walletId: string): MetaDocTree {
    this.mustWallet(walletId);
    const s = this.getState();
    const w = s.wallets.find((x) => x.walletId === walletId);
    const wallet: MetaDocTree["wallet"] = {
      updatedAt: w?.updatedAt ?? 0,
      ...(w?.name === undefined ? {} : { name: w.name }),
    };
    const groups: MetaDocGroup[] = [];
    for (const g of s.groups[walletId] ?? []) {
      groups.push({
        index: g.index,
        hidden: g.hidden,
        updatedAt: g.updatedAt,
        ...(g.name === undefined ? {} : { name: g.name }),
        ...(g.boundPubkey === undefined ? {} : { boundPubkey: g.boundPubkey }),
      });
    }
    return { wallet, groups };
  }

  /**
   * Entry-level last-writer-wins merge: a newer remote `updatedAt` replaces the local entry, a tie
   * keeps local; remote-only groups are added. `selected`/hidden rules are re-validated — if the
   * merge hides the selected group it is re-selected, and a merge may never leave every group
   * hidden (the selected one stays visible and is re-stamped so the fix propagates).
   */
  mergeMeta(walletId: string, doc: MetaDocTree): { changed: boolean; localNewer: boolean } {
    this.mustWallet(walletId);
    let changed = false;
    let localNewer = false;
    const s = this.getState();
    const localWallet = s.wallets.find((w) => w.walletId === walletId);
    const walletUpdatedAt = localWallet?.updatedAt ?? 0;
    let wallet = localWallet ?? { walletId, updatedAt: 0 };
    if (doc.wallet.updatedAt > walletUpdatedAt) {
      wallet = {
        walletId,
        updatedAt: doc.wallet.updatedAt,
        ...(doc.wallet.name === undefined ? {} : { name: doc.wallet.name }),
      };
      changed = true;
    } else if (walletUpdatedAt > doc.wallet.updatedAt) {
      localNewer = true;
    }
    const localByIndex = new Map((s.groups[walletId] ?? []).map((g) => [g.index, g]));
    const groups = [...(s.groups[walletId] ?? [])];
    for (const remote of doc.groups) {
      const local = localByIndex.get(remote.index);
      if (local === undefined) {
        groups.push({
          walletId,
          index: remote.index,
          hidden: remote.hidden,
          updatedAt: remote.updatedAt,
          ...(remote.name === undefined ? {} : { name: remote.name }),
          ...(remote.boundPubkey === undefined ? {} : { boundPubkey: remote.boundPubkey }),
        });
        changed = true;
        continue;
      }
      if (remote.updatedAt > local.updatedAt) {
        const replaced: AccountGroup = {
          walletId,
          index: remote.index,
          hidden: remote.hidden,
          updatedAt: remote.updatedAt,
          ...(remote.name === undefined ? {} : { name: remote.name }),
          ...(remote.boundPubkey === undefined ? {} : { boundPubkey: remote.boundPubkey }),
        };
        const at = groups.findIndex((g) => g.index === remote.index);
        groups[at] = replaced;
        changed = true;
      } else if (local.updatedAt > remote.updatedAt) {
        localNewer = true;
      }
    }
    for (const g of groups) {
      if (!doc.groups.some((r) => r.index === g.index) && g.updatedAt > 0) {
        localNewer = true;
      }
    }
    groups.sort((a, b) => a.index - b.index);
    // Re-validate selection: merge may have hidden the selected group or every group.
    const walletOrder = s.wallets.map((w) => w.walletId);
    let selected = this.validSelection(
      { ...s.groups, [walletId]: groups },
      walletOrder,
      s.selected,
    );
    const visible = groups.some((g) => !g.hidden);
    if (!visible && groups.length > 0) {
      // A merge must never hide every group — keep the selected (or first) one visible and
      // stamp it so the local correction wins the next merge too.
      const keep = selected ?? { walletId, groupIndex: groups[0]?.index ?? 0 };
      const now = this.options.now();
      for (const [i, g] of groups.entries()) {
        if (g.index === keep.groupIndex) {
          groups[i] = { ...g, hidden: false, updatedAt: now };
        }
      }
      selected = keep;
      changed = true;
      localNewer = true;
    }
    if (
      selected?.walletId !== s.selected?.walletId ||
      selected?.groupIndex !== s.selected?.groupIndex
    ) {
      changed = true;
    }
    if (changed) {
      this.update((st) => ({
        ...st,
        wallets: st.wallets.map((w) =>
          w.walletId === walletId ? { ...wallet, custody: w.custody, state: w.state } : w,
        ),
        groups: { ...st.groups, [walletId]: groups },
        selected,
      }));
      this.persist();
      this.driveSpark(selected);
    }
    return { changed, localNewer };
  }

  /** Sequential inspect from 0 upward; index 0 always included; stop after 2 consecutive unused. */
  async discoverSpark(walletId: string): Promise<number[]> {
    this.mustWallet(walletId);
    const { spark } = this.options;
    if (spark === undefined) {
      throw new SparkControllerError("unsupported", "Spark is not enabled on this engine");
    }
    // Only vault wallets carry a seed spark can sign with — nothing to inspect elsewhere.
    if (!this.isVault(walletId)) {
      return [0];
    }
    const found: number[] = [0];
    let index = 0;
    let unused = 0;
    while (found.length < 65) {
      const ref = { walletId, groupIndex: index, network: spark.network } as const;
      // oxlint-disable-next-line eslint/no-await-in-loop -- discovery is sequential per spec
      const { used } = await spark.controller.inspect(ref);
      if (used) {
        if (index !== 0) {
          found.push(index);
        }
        unused = 0;
      } else {
        unused += 1;
        if (index !== 0 && unused >= 2) {
          break;
        }
      }
      index += 1;
    }
    return found;
  }

  /**
   * The five family check runnables for one group — shared by `discoverGroups` (which runs all of
   * them) and `recheckFamily` (which re-runs one after the signer fetched new material).
   */
  private familyChecks(
    walletId: string,
    groupIndex: number,
  ): ReadonlyArray<readonly [string, () => Promise<boolean>]> {
    const apis = this.options.chains;
    const nets = this.options.networks;
    const vaultWallet = this.isVault(walletId);
    const evm = async (): Promise<boolean> => {
      if (nets === undefined) {
        return false;
      }
      const seen = await Promise.all(
        nets.enabled("evm").map(async (network) => {
          const acct = await apis.account({
            walletId,
            groupIndex,
            template: "evm.bip44",
            network,
          });
          const address = "address" in acct ? evmAddress(acct.address) : undefined;
          if (address === undefined) {
            return false;
          }
          const client = nets.client(network);
          const [nonce, balance] = await Promise.all([
            client.getTransactionCount({ address, blockTag: "latest" }),
            client.getBalance({ address }),
          ]);
          return nonce > 0 || balance > 0n;
        }),
      );
      return seen.some(Boolean);
    };
    const solana = async (): Promise<boolean> => {
      if (nets === undefined) {
        return false;
      }
      const seen = await Promise.all(
        nets.enabled("solana").map(async (network) => {
          const acct = await apis.account({
            walletId,
            groupIndex,
            template: "solana.bip44-change",
            network,
          });
          const address = "address" in acct ? addressOf(acct.address) : undefined;
          if (address === undefined) {
            return false;
          }
          const rpc = nets.solanaRpc(network);
          const sigs: unknown = await rpc.call("getSignaturesForAddress", [address, { limit: 1 }]);
          return Array.isArray(sigs) && sigs.length > 0;
        }),
      );
      return seen.some(Boolean);
    };
    const bitcoin = async (): Promise<boolean> => {
      if (nets === undefined) {
        return false;
      }
      const combos = nets
        .enabled("bitcoin")
        .flatMap((network) =>
          (["btc.bip44", "btc.bip49", "btc.bip84", "btc.bip86"] as const).map(
            (template) => [network, template] as const,
          ),
        );
      const seen = await Promise.all(
        combos.map(async ([network, template]) => {
          const net = bitcoinNetwork(network);
          const es = nets.esplora(network);
          const acct = await apis.account({ walletId, groupIndex, template, network });
          if (!("xpub" in acct)) {
            return false;
          }
          const { xpub } = acct;
          const [receive, change] = await Promise.all([
            scanChain(es, xpub, template, network, net.params, 0, -1),
            scanChain(es, xpub, template, network, net.params, 1, changeScanReach(acct.changeMark)),
          ]);
          return receive.some((a) => a.used) || change.some((a) => a.used);
        }),
      );
      return seen.some(Boolean);
    };
    const tron = async (): Promise<boolean> => {
      if (nets === undefined) {
        return false;
      }
      const seen = await Promise.all(
        nets.enabled("tron").map(async (network) => {
          const acct = await apis.account({
            walletId,
            groupIndex,
            template: "tron.bip44",
            network,
          });
          const address = "address" in acct ? addressOf(acct.address) : undefined;
          if (address === undefined || !isTronAddress(address)) {
            return false;
          }
          return (await tronAccount(nets.tronApi(network), address)) !== undefined;
        }),
      );
      return seen.some(Boolean);
    };
    const sparkLane = async (): Promise<boolean> => {
      if (!vaultWallet || this.options.spark === undefined) {
        return false;
      }
      const ref = {
        walletId,
        groupIndex,
        network: this.options.spark.network,
      } as const;
      const { used } = await this.options.spark.controller.inspect(ref);
      return used;
    };
    const checks: Array<readonly [string, () => Promise<boolean>]> = [
      ["evm", evm],
      ["solana", solana],
      ["bitcoin", bitcoin],
      ["tron", tron],
    ];
    // The spark family is part of discovery only when the engine has the module.
    if (this.options.spark !== undefined) {
      checks.unshift(["spark", sparkLane]);
    }
    return checks;
  }

  /**
   * Per-group chain-family discovery — same stop rule as `discoverSpark`: group 0 always, stop
   * after two consecutive fully-unused groups. A family error is reported on the group and does NOT
   * count as unused (the group stays in `found` — it can't be proven empty).
   */
  async discoverGroups(walletId: string): Promise<number[]> {
    this.mustWallet(walletId);
    this.mustReady(walletId);
    const found: number[] = [0];
    let index = 0;
    let unused = 0;
    while (index < 65) {
      const groupIndex = index;
      // oxlint-disable-next-line eslint/no-await-in-loop -- discovery is sequential per spec
      const results = await Promise.all(
        this.familyChecks(walletId, groupIndex).map(async ([family, run]) => check(family, run)),
      );
      const usedMap = Object.fromEntries(results.map(([k, v]) => [k, v.used]));
      const errorMap = Object.fromEntries(
        results.flatMap(([k, v]) => (v.error === undefined ? [] : [[k, v.error] as const])),
      );
      const signerMap = Object.fromEntries(
        results.flatMap(([k, v]) => (v.signer === undefined ? [] : [[k, v.signer] as const])),
      );
      // Signer families are excluded from the decision; a group counts unused when every other
      // checked family is unused and none errored.
      const decision = results.filter(([, v]) => v.signer === undefined);
      const anyUsed = decision.some(([, v]) => v.used);
      const anyError = decision.some(([, v]) => v.error !== undefined);
      // Every non-spark family waits on the device — nothing further can be learned without it.
      const allSigner = (["evm", "solana", "bitcoin", "tron"] as const).every(
        (f) => signerMap[f] !== undefined,
      );
      this.mutateGroups(walletId, (list) => {
        const have = list.some((g) => g.index === groupIndex);
        if (!have) {
          return [
            ...list,
            {
              walletId,
              index: groupIndex,
              hidden: false,
              used: usedMap,
              errors: errorMap,
              signer: signerMap,
              // A scan is not a user edit: appended groups start at 0 like reconcile-created
              // ones, so a real rename elsewhere always wins the LWW merge.
              updatedAt: 0,
            },
          ].sort((a, b) => a.index - b.index);
        }
        return list.map((g) =>
          g.index === groupIndex ? { ...g, used: usedMap, errors: errorMap, signer: signerMap } : g,
        );
      });
      if (allSigner) {
        break;
      }
      if (anyUsed || anyError) {
        if (index !== 0 && anyUsed) {
          found.push(index);
        }
        unused = 0;
      } else {
        unused += 1;
        if (index !== 0 && unused >= 2) {
          break;
        }
      }
      index += 1;
    }
    return found;
  }

  /**
   * Re-runs one family's check for one group after the signer fetched new material — clears the
   * `signer` mark when the family now answers, records a fresh `device-required` when it still
   * cannot.
   */
  async recheckFamily(walletId: string, groupIndex: number, family: string): Promise<void> {
    this.mustGroup(walletId, groupIndex);
    const run = this.familyChecks(walletId, groupIndex).find(([f]) => f === family)?.[1];
    if (run === undefined) {
      throw new AccountTreeError("invalid-input", `unknown family ${family}`);
    }
    const [, result] = await check(family, run);
    this.mutateGroups(walletId, (list) =>
      list.map((g) => {
        if (g.index !== groupIndex) {
          return g;
        }
        const errors =
          result.error === undefined
            ? omitKey(g.errors ?? {}, family)
            : { ...g.errors, [family]: result.error };
        const signer =
          result.signer === undefined
            ? omitKey(g.signer ?? {}, family)
            : { ...g.signer, [family]: result.signer };
        return { ...g, used: { ...g.used, [family]: result.used }, errors, signer };
      }),
    );
  }

  /** Refresh `totals` for every other visible group; per-group failures are logged and skipped. */
  async refreshTotals(): Promise<void> {
    const { spark } = this.options;
    if (spark === undefined) {
      return;
    }
    const state = this.getState();
    const sel = state.selected;
    const targets = this.visibleGroups(state).filter(
      (g) =>
        this.isVault(g.walletId) &&
        !(sel !== null && g.walletId === sel.walletId && g.index === sel.groupIndex),
    );
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const group = targets[cursor];
        cursor += 1;
        if (group === undefined) {
          return;
        }
        try {
          const ref = {
            walletId: group.walletId,
            groupIndex: group.index,
            network: spark.network,
          } as const;
          // oxlint-disable-next-line eslint/no-await-in-loop -- workers drain a shared cursor
          const { balanceSats } = await spark.controller.inspect(ref);
          this.setTotal(group.walletId, group.index, balanceSats);
        } catch (error) {
          this.options.logger.warn(
            `refreshTotals failed for ${group.walletId}:${group.index}`,
            error,
          );
        }
      }
    };
    await Promise.all([worker(), worker()]);
  }

  private onSparkState(
    accounts: Readonly<Record<string, { readonly balanceSats?: number }>>,
  ): void {
    const sel = this.getState().selected;
    if (sel === null) {
      return;
    }
    const network = this.options.spark?.network;
    if (network === undefined) {
      return;
    }
    const accountKey = `${sel.walletId}:${sel.groupIndex}:${network}`;
    const balance = accounts[accountKey]?.balanceSats;
    if (balance !== undefined) {
      this.setTotal(sel.walletId, sel.groupIndex, balance);
    }
  }

  private setTotal(walletId: string, index: number, balanceSats: number): void {
    const k = TOTAL_KEY(walletId, index);
    if (this.getState().totals[k] === balanceSats) {
      return;
    }
    this.update((s) => ({ ...s, totals: { ...s.totals, [k]: balanceSats } }));
    this.scheduleTotalsPersist();
  }

  private driveSpark(selected: AccountTreeState["selected"]): void {
    const { spark } = this.options;
    if (spark === undefined) {
      return;
    }
    spark.controller.setAccounts(
      selected === null || !this.isVault(selected.walletId)
        ? []
        : [{ ...selected, network: spark.network }],
    );
  }

  /**
   * Only a vault wallet holds the seed spark/nostr derive from; anything else must never drive
   * them.
   */
  private isVault(walletId: string): boolean {
    return (
      this.options.wallet.getSnapshot().wallets.find((w) => w.walletId === walletId)?.custody ===
      "vault"
    );
  }

  private visibleGroups(state: AccountTreeState): AccountGroup[] {
    const out: AccountGroup[] = [];
    for (const w of state.wallets) {
      for (const g of state.groups[w.walletId] ?? []) {
        if (!g.hidden) {
          out.push(g);
        }
      }
    }
    return out;
  }

  private validSelection(
    groups: Record<string, ReadonlyArray<AccountGroup>>,
    walletOrder: ReadonlyArray<string>,
    current: AccountTreeState["selected"],
  ): AccountTreeState["selected"] {
    if (current !== null) {
      const g = (groups[current.walletId] ?? []).find((x) => x.index === current.groupIndex);
      if (g !== undefined && !g.hidden) {
        return current;
      }
    }
    for (const walletId of walletOrder) {
      for (const g of groups[walletId] ?? []) {
        if (!g.hidden) {
          return { walletId, groupIndex: g.index };
        }
      }
    }
    return null;
  }

  private selectFallback(): void {
    const state = this.getState();
    const next = this.validSelection(
      state.groups,
      state.wallets.map((w) => w.walletId),
      null,
    );
    this.update((s) => ({ ...s, selected: next }));
    this.persist();
    this.driveSpark(next);
  }

  private mutateGroups(
    walletId: string,
    fn: (list: ReadonlyArray<AccountGroup>) => ReadonlyArray<AccountGroup>,
  ): void {
    this.update((s) => ({
      ...s,
      groups: { ...s.groups, [walletId]: fn(s.groups[walletId] ?? []) },
    }));
    this.persist();
  }

  /** A card wallet still waiting on a member card holds no groups — nothing can be added or found. */
  private mustReady(walletId: string): void {
    if (this.getState().wallets.find((w) => w.walletId === walletId)?.state === "incomplete") {
      throw new AccountTreeError("rejected", "a card wallet with pending members has no groups");
    }
  }

  private mustWallet(walletId: string): void {
    if (this.getState().status !== "ready") {
      throw new AccountTreeError("locked", "account tree is locked");
    }
    if (!this.getState().wallets.some((w) => w.walletId === walletId)) {
      throw new AccountTreeError("not-found", "wallet does not exist");
    }
  }

  private mustGroup(walletId: string, index: number): void {
    this.mustWallet(walletId);
    if (!(this.getState().groups[walletId] ?? []).some((g) => g.index === index)) {
      throw new AccountTreeError("not-found", "account group does not exist");
    }
  }

  private checkedName(name: string): string {
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > NAME_MAX) {
      throw new AccountTreeError("invalid-input", "name must be 1-24 characters");
    }
    return trimmed;
  }

  private async load(): Promise<PersistedTree> {
    if (this.col === undefined) {
      return EMPTY_TREE;
    }
    const bytes = await this.col.get("tree");
    if (bytes === undefined) {
      return EMPTY_TREE;
    }
    const tree = decodeTree(bytes);
    if (tree === undefined) {
      this.options.logger.warn("invalid persisted account tree — starting empty");
      return EMPTY_TREE;
    }
    return tree;
  }

  /** Queues a store write behind the previous one — the last queued write always lands last. */
  private persist(): void {
    const { col } = this;
    if (col === undefined) {
      return;
    }
    const previous = this.persistChain;
    this.persistChain = (async () => {
      try {
        await previous;
        const s = this.getState();
        const tree: PersistedTree = {
          wallets: Object.fromEntries(
            s.wallets.map((w) => [
              w.walletId,
              { updatedAt: w.updatedAt, ...(w.name === undefined ? {} : { name: w.name }) },
            ]),
          ),
          groups: s.groups,
          selected: s.selected,
          totals: this.options.spark === undefined ? this.preservedTotals : s.totals,
        };
        await col.put("tree", encodeTree(tree));
      } catch (error) {
        this.options.logger.warn("account tree persist failed", error);
      }
    })();
  }

  private scheduleTotalsPersist(): void {
    if (this.cancelTotals !== undefined) {
      return;
    }
    this.cancelTotals = this.options.setTimer(TOTALS_DEBOUNCE_MS, () => {
      this.cancelTotals = undefined;
      this.persist();
    });
  }

  private async flushTotals(): Promise<void> {
    if (this.cancelTotals !== undefined) {
      this.cancelTotals();
      this.cancelTotals = undefined;
      this.persist();
    }
    await this.persistChain;
  }
}

const omitKey = <T>(map: Readonly<Record<string, T>>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(map).filter(([k]) => k !== key));

function persistedToState(tree: PersistedTree): Omit<AccountTreeState, "status"> {
  const wallets: Array<AccountTreeState["wallets"][number]> = [];
  for (const [walletId, w] of Object.entries(tree.wallets)) {
    // custody/state are recomputed from the snapshot at the next reconcile.
    const entry = {
      walletId,
      updatedAt: w.updatedAt,
      custody: "vault" as const,
      state: "ready" as const,
    };
    wallets.push(w.name === undefined ? entry : { ...entry, name: w.name });
  }
  return {
    wallets,
    groups: tree.groups,
    selected: tree.selected,
    totals: tree.totals,
  };
}

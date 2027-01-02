/**
 * DApp connections (CAIP-25 style sessions): one session per origin, authorization by network,
 * account and method, persisted in the engine store and cleared from memory on lock. A connection
 * is approved from a pending queue, by id, like any other request; locking rejects all of it.
 */
import type { NostrKeyRef } from "@qntx/wallet";

import { Controller } from "../controller.ts";
import type { EngineLogger } from "../events.ts";
import type { PhishingController } from "../phishing/controller.ts";
import { PHISHING_BLOCKED_MESSAGE } from "../phishing/status.ts";
import { originFindings } from "../requests/risk.ts";
import type { RiskFinding } from "../requests/risk.ts";
import { dappUrl, isDappOrigin, walletConnectKey } from "../requests/types.ts";
import type { DappOrigin, MiniAppOrigin, WalletConnectOrigin } from "../requests/types.ts";
import { sameBytes } from "../store/guard.ts";
import { readJson } from "../store/json.ts";
import type { EngineStore } from "../store/port.ts";
import {
  ProviderError,
  internalError,
  invalidParams,
  requestPending,
  unauthorized,
  userRejectedRequest,
} from "./errors.ts";
import { canRememberNostrKind, normalizeNostrPolicy } from "./nostr-policy.ts";
import type { NostrPolicy } from "./nostr-policy.ts";
import { operationStores } from "./operations.ts";

export type { NostrDecryptPolicy, NostrPolicy } from "./nostr-policy.ts";

export type ConnectionOrigin = DappOrigin;

export type ConnectionScope = {
  /** CAIP-10 */
  readonly accounts: ReadonlyArray<string>;
  readonly methods: ReadonlyArray<string>;
  readonly notifications: ReadonlyArray<string>;
};

export type ConnectionSession = {
  readonly id: string;
  readonly origin: ConnectionOrigin;
  /** Keyed by CAIP-2. */
  readonly scopes: Readonly<Record<string, ConnectionScope>>;
  /**
   * The group whose keys sign for every chain scope (`eip155:*`, `solana:*`, `bip122:*`) and
   * `lightning`; absent until such a scope is granted.
   */
  readonly group?: AccountGroup;
  /** The identity whose key signs for the `nostr` scope; present with a non-empty nostr scope. */
  readonly identity?: NostrKeyRef;
  /** The session's current EVM network; only dApp sessions have one. */
  readonly currentNetwork: string;
  /** The session's current TRON network; set when a `tron` namespace is granted. */
  readonly tronNetwork?: string;
  /** The origin's Nostr policy — set when the host approves a `nostr` connection. */
  readonly nostrPolicy?: NostrPolicy;
  /** The origin's Lightning policy — set when the host approves a `lightning` connection. */
  readonly lightningPolicy?: LightningPolicy;
  readonly createdAt: number;
  /** Epoch milliseconds of the last grant or successful authorized provider operation. */
  readonly lastUsedAt: number;
};

/**
 * How much a `lightning` session may do without per-call approval: `balance` gates `getBalance`
 * (WebLN). Sending and invoicing always go through their own approvals.
 */
export type LightningPolicy = {
  readonly balance: boolean;
};

/** `connect` asks for accounts; `network` asks to add a network the session does not cover. */
export type PendingConnection = {
  readonly id: string;
  readonly origin: ConnectionOrigin;
  /** The findings the origin itself carries, computed at request time (phishing, verify, unlisted). */
  readonly risk: ReadonlyArray<RiskFinding>;
  readonly kind: "connect" | "network";
  /**
   * Which namespace the connection is for — `eip155` (EVM), `nostr` (NIP-07) or `lightning`
   * (WebLN).
   */
  readonly namespace: "eip155" | "nostr" | "lightning" | "solana" | "bip122" | "tron";
  readonly network?: string;
  /** `false` for a `network` request that adds the network without making it current. */
  readonly activate?: boolean;
  readonly createdAt: number;
};

/** What a connection request asks for; `namespace` defaults to `eip155`, `activate` to `true`. */
export type ConnectionRequest = {
  readonly kind: PendingConnection["kind"];
  readonly namespace?: PendingConnection["namespace"];
  readonly network?: string;
  readonly activate?: boolean;
};

/** Pending connection requests held at once; a further request is refused. */
export const MAX_PENDING_CONNECTIONS = 64;

/** A pending connection request that nobody answers is rejected after this long. */
export const CONNECTION_REQUEST_TTL_MS = 10 * 60 * 1000;

export type AccountGroup = { readonly walletId: string; readonly groupIndex: number };

export type ConnectionPreviewScope = {
  readonly availableAccounts: ReadonlyArray<string>;
  readonly selectedAccounts: ReadonlyArray<string>;
  readonly methods: ReadonlyArray<string>;
  readonly notifications: ReadonlyArray<string>;
};

export type ConnectionPreview = {
  readonly id: string;
  readonly origin: ConnectionOrigin;
  readonly kind: PendingConnection["kind"];
  readonly namespace: PendingConnection["namespace"];
  readonly risk: ReadonlyArray<RiskFinding>;
  readonly scopes: Readonly<Record<string, ConnectionPreviewScope>>;
  readonly selectedAccounts: ReadonlyArray<string>;
  readonly selectedNetworks: ReadonlyArray<string>;
  readonly availableNetworks: ReadonlyArray<string>;
  readonly group?: AccountGroup;
  readonly identity?: NostrKeyRef;
};

export type ConnectionGrant = {
  readonly accounts: ReadonlyArray<string>;
  readonly network: string;
  /** Optional explicit CAIP-25 scope selection (`network -> CAIP-10 or raw addresses`). */
  readonly scopes?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Optional explicit subset of previewed networks when `scopes` is omitted. */
  readonly networks?: ReadonlyArray<string>;
  /** The `nostr` namespace's grant: the identity's pubkey and the origin's policy. */
  readonly nostr?: { readonly pubkey: string; readonly policy: NostrPolicy };
  /** The `lightning` namespace's grant: the origin's policy. */
  readonly lightning?: { readonly policy: LightningPolicy };
};

export type ConnectionState = {
  readonly sessions: Readonly<Record<string, ConnectionSession>>;
  readonly pending: Readonly<Record<string, PendingConnection>>;
  /** Whether the session store is open and loaded. */
  readonly ready: boolean;
  /** The currently active wallet group; grants bound to another group expose no accounts. */
  readonly selectedGroup?: AccountGroup;
  /** The currently active Nostr identity; grants bound to another identity expose no access. */
  readonly activeIdentity?: NostrKeyRef;
};

/** Automatic owns connections while unlocked. Manual requires an exclusive host claim. */
export const ConnectionAdmission = { Automatic: "automatic", Manual: "manual" } as const;
export type ConnectionAdmission = (typeof ConnectionAdmission)[keyof typeof ConnectionAdmission];

export type ConnectionControllerOptions = {
  readonly connectionAdmission?: ConnectionAdmission;
  /** The session EngineStore — the engine opens it once per unlock and closes it on lock. */
  readonly openStore: () => Promise<EngineStore>;
  readonly random: (n: number) => Uint8Array;
  readonly now: () => number;
  readonly logger: EngineLogger;
  /** Development builds also accept `http://localhost`. */
  readonly allowLocalhost: boolean;
  /** The group the app currently shows; sessions are bound to it. */
  readonly selectedGroup: () => AccountGroup | undefined;
  /** The group's EVM address on `network`. */
  readonly evmAddress: (group: AccountGroup, network: string) => Promise<string>;
  /** The group's Solana address on `network` (a CAIP-2 `solana:<genesis>` chain). */
  readonly solanaAddress: (group: AccountGroup, network: string) => Promise<string>;
  /** The group's TRON address (base58) on `network` (a `tron:<chain>` CAIP-2 chain). */
  readonly tronAddress: (group: AccountGroup, network: string) => Promise<string>;
  /** The group's fixed dApp-facing Bitcoin address of `purpose` on `network` (`bip122:<genesis>`). */
  readonly bitcoinAddress: (
    group: AccountGroup,
    network: string,
    purpose: BitcoinPurpose,
  ) => Promise<string>;
  readonly enabledNetworks: () => ReadonlyArray<string>;
  /** Whether a disabled built-in EVM network can be enabled on user approval. */
  readonly canEnableNetwork?: (network: string) => boolean;
  /** Enables a built-in EVM network after the user approves `wallet_addEthereumChain`. */
  readonly enableNetwork?: (network: string) => Promise<void>;
  /** A Nostr identity's public key — `nostr(wallet).signer(ref).getPublicKey()`. */
  readonly nostrPubkey: (ref: NostrKeyRef) => Promise<string>;
  /** Voids a page's unfinished requests (revoked, or its network changed). */
  readonly invalidate: (origin: string) => void;
  /** Called when the app's group selection changes; returns an unsubscribe. */
  readonly onSelectedGroup: (listener: () => void) => () => void;
  /** For standalone controllers whose request pipeline does not itself observe selection. */
  readonly invalidateAll?: () => void;
  readonly phishing: Pick<PhishingController, "check">;
  readonly setTimer: (ms: number, fn: () => unknown) => () => void;
};

const COLLECTION = "connections";
const FENCE_COLLECTION = "connections-fence";
const FENCE_KEY = "fence";
const MAX_FENCE_ATTEMPTS = 8;

/** A session expires after this much time without a successful authorized operation. */
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const MAX_TIMER_MS = 2_147_483_647;

/** Granted for every network a session covers. */
export const SESSION_METHODS: ReadonlyArray<string> = [
  "eth_sendTransaction",
  "personal_sign",
  "eth_signTypedData_v4",
  "wallet_watchAsset",
  "wallet_getCapabilities",
  "wallet_sendCalls",
  "wallet_getCallsStatus",
  "wallet_showCallsStatus",
];
export const SESSION_NOTIFICATIONS: ReadonlyArray<string> = ["accountsChanged", "chainChanged"];
/** The `nostr` namespace scope's granted methods — the NIP-07 surface. */
export const NOSTR_METHODS: ReadonlyArray<string> = [
  "getPublicKey",
  "signEvent",
  "nip04.encrypt",
  "nip04.decrypt",
  "nip44.encrypt",
  "nip44.decrypt",
];

/** The `lightning` namespace scope's granted methods — the WebLN surface. */
export const LIGHTNING_METHODS: ReadonlyArray<string> = [
  "enable",
  "getInfo",
  "sendPayment",
  "makeInvoice",
  "lnurl",
  "getBalance",
];

/** The `solana` namespace scope's granted methods — the Wallet Standard surface. */
export const SOLANA_METHODS: ReadonlyArray<string> = [
  "standard:connect",
  "standard:disconnect",
  "standard:events",
  "solana:signTransaction",
  "solana:signAndSendTransaction",
  "solana:signMessage",
  "solana:signIn",
];

/** The `bip122` namespace scope's granted methods — the Bitcoin Wallet Standard surface. */
export const BITCOIN_METHODS: ReadonlyArray<string> = [
  "bitcoin:connect",
  "standard:disconnect",
  "bitcoin:events",
  "bitcoin:signMessage",
  "bitcoin:signTransaction",
  "bitcoin:signAndSendTransaction",
];

/** `payment` is the group's `btc.bip84` address, `ordinals` its `btc.bip86` one. */
export type BitcoinPurpose = "payment" | "ordinals";

/** The `tron` namespace scope's granted methods — the TronLink surface. */
export const TRON_METHODS: ReadonlyArray<string> = [
  "eth_requestAccounts",
  "tron_requestAccounts",
  "wallet_switchEthereumChain",
  "wallet_watchAsset",
  "tron_signTransaction",
  "tron_sendRawTransaction",
  "tron_signMessageV2",
  "tron_signTypedData",
];

/** The `tron` namespace scope's notifications. */
export const TRON_NOTIFICATIONS: ReadonlyArray<string> = ["accountsChanged", "chainChanged"];

/** The order of a `bip122` scope's two accounts. */
export const BITCOIN_PURPOSES: ReadonlyArray<BitcoinPurpose> = ["payment", "ordinals"];

/** `eip155:1` → 1; `undefined` for anything that is not an EVM network. */
export const evmChainId = (network: string): number | undefined => {
  const match = /^eip155:(\d+)$/.exec(network);
  const id = match?.[1] === undefined ? undefined : Number(match[1]);
  return isInt(id) ? id : undefined;
};

export const evmSession = (session: ConnectionSession | undefined): ConnectionSession | undefined =>
  session !== undefined && evmChainId(session.currentNetwork) !== undefined ? session : undefined;

const caip10 = (network: string, address: string): string => `${network}:${address}`;

const dedupe = (items: ReadonlyArray<string>): string[] => [...new Set(items)];

const makePreviewScope = (
  availableAccounts: ReadonlyArray<string>,
  methods: ReadonlyArray<string>,
  notifications: ReadonlyArray<string>,
): ConnectionPreviewScope => ({
  availableAccounts,
  selectedAccounts: [],
  methods,
  notifications,
});

const SCOPE_META: Readonly<
  Record<
    Exclude<PendingConnection["namespace"], "nostr" | "lightning">,
    {
      readonly methods: ReadonlyArray<string>;
      readonly notifications: ReadonlyArray<string>;
    }
  >
> = {
  eip155: { methods: SESSION_METHODS, notifications: SESSION_NOTIFICATIONS },
  solana: { methods: SOLANA_METHODS, notifications: ["change"] },
  bip122: { methods: BITCOIN_METHODS, notifications: ["change"] },
  tron: { methods: TRON_METHODS, notifications: TRON_NOTIFICATIONS },
};

const matchAccount = (
  scope: ConnectionPreviewScope,
  network: string,
  raw: string,
): string | undefined => {
  const candidate = network.startsWith("eip155:") ? raw.toLowerCase() : raw;
  const prefixed =
    network === "lightning" || candidate.startsWith(`${network}:`)
      ? candidate
      : caip10(network, candidate);
  return scope.availableAccounts.includes(prefixed) ? prefixed : undefined;
};

const addressOf = (account: string): string => account.slice(account.lastIndexOf(":") + 1);

const STALE = "stale writer";
const SAVE_FAIL = "save failed";
const BAD_FENCE = "bad fence";
const badScope = (): Error => invalidParams("invalid scope");
const unknownRequest = (id: string): Error => new Error(`unknown request ${id}`);

const isStr = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

const omitKey = <T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const { [key]: _gone, ...rest } = record;
  return rest;
};

export const encodeJson = (value: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(value));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const nonNegInt = (v: unknown): boolean => isInt(v) && v >= 0;

const isGroup = (value: unknown): value is AccountGroup =>
  isObject(value) && isStr(value["walletId"]) && nonNegInt(value["groupIndex"]);

const isIdentity = (value: unknown): value is NostrKeyRef =>
  isObject(value) &&
  value["kind"] === "derived" &&
  isStr(value["walletId"]) &&
  nonNegInt(value["index"]);

const strings = (value: unknown): boolean => Array.isArray(value) && value.every(isStr);

const isScope = (value: unknown): boolean =>
  isObject(value) &&
  strings(value["accounts"]) &&
  strings(value["methods"]) &&
  strings(value["notifications"]);

const opt = (v: unknown, check: (x: unknown) => boolean): boolean => v === undefined || check(v);

export const isSession = (value: unknown): value is ConnectionSession => {
  if (
    !isObject(value) ||
    !isObject(value["scopes"]) ||
    Array.isArray(value["scopes"]) ||
    !Object.values(value["scopes"]).every(isScope)
  ) {
    return false;
  }
  const { origin } = value;
  return (
    isStr(value["id"]) &&
    isDappOrigin(origin) &&
    (origin.kind !== "walletconnect" || origin.origin === walletConnectKey(origin.topic)) &&
    isStr(value["currentNetwork"]) &&
    opt(value["tronNetwork"], isStr) &&
    isInt(value["createdAt"]) &&
    isInt(value["lastUsedAt"]) &&
    value["createdAt"] <= value["lastUsedAt"] &&
    opt(value["group"], isGroup) &&
    opt(value["identity"], isIdentity) &&
    opt(value["nostrPolicy"], (p) => normalizeNostrPolicy(origin.kind, p, true) !== undefined) &&
    opt(value["lightningPolicy"], isLightningPolicy)
  );
};

const isLightningPolicy = (value: unknown): value is LightningPolicy =>
  isObject(value) && typeof value["balance"] === "boolean";

const parseFence = (raw: Uint8Array | undefined): number => {
  if (raw === undefined) {
    return 0;
  }
  const parsed = readJson(raw);
  if (!isObject(parsed) || !isInt(parsed["generation"]) || parsed["generation"] < 1) {
    throw internalError(BAD_FENCE);
  }
  return parsed["generation"];
};

/**
 * What a session authorized on one network: the addresses the page may see and the group whose keys
 * sign for them.
 */
export type SessionAccounts = {
  readonly group: AccountGroup;
  readonly addresses: ReadonlyArray<string>;
};

/** `undefined` unless the session covers `network` with at least one account and has a group. */
export const sessionAccounts = (
  session: ConnectionSession | undefined,
  network: string,
): SessionAccounts | undefined => {
  const scope = session?.scopes[network];
  if (session?.group === undefined || scope === undefined || scope.accounts.length === 0) {
    return undefined;
  }
  return { group: session.group, addresses: scope.accounts.map(addressOf) };
};

/** The identity and pubkey a session bound to its `nostr` scope; `undefined` when it has neither. */
export const sessionIdentity = (
  session: ConnectionSession | undefined,
): { readonly ref: NostrKeyRef; readonly pubkey: string } | undefined => {
  const account = session?.scopes["nostr"]?.accounts[0];
  if (session?.identity === undefined || account === undefined) {
    return undefined;
  }
  return { ref: session.identity, pubkey: addressOf(account) };
};

export const sameGroup = (a: AccountGroup | undefined, b: AccountGroup | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.walletId === b.walletId && a.groupIndex === b.groupIndex;

export const sameIdentity = (a: NostrKeyRef | undefined, b: NostrKeyRef | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.kind === b.kind && a.walletId === b.walletId && a.index === b.index;

/** Keep the dispatch grant across awaits; never credit rejected work or a replacement grant. */
export async function useSession<T>(
  connections: Pick<ConnectionController, "session" | "touch">,
  origin: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const grant = connections.session(origin);
  const result = await operation();
  if (grant === undefined) {
    throw unauthorized();
  }
  await connections.touch(grant);
  return result;
}

type Waiter = {
  readonly resolve: (session: ConnectionSession) => void;
  readonly reject: (error: unknown) => void;
};

type Owner = {
  readonly kind: "ready";
  readonly store: EngineStore;
  readonly fenceBytes: Uint8Array;
};

type Admission =
  | { readonly kind: "locked" | "idle" }
  | { readonly kind: "opening"; readonly done: Promise<void> }
  | Owner
  | { readonly kind: "closing"; readonly done: Promise<void>; locked: boolean };

export class ConnectionController extends Controller<ConnectionState> {
  private readonly options: ConnectionControllerOptions;
  private admission: Admission = { kind: "locked" };
  private rowBytes = new Map<string, Uint8Array>();
  private cancelDeadline: (() => void) | undefined;
  private readonly isolated = new Map<string, string>();
  private writing: ConnectionSession | undefined;
  private cancelPreparation: (() => void) | undefined;
  private readonly waiters = new Map<string, Waiter>();
  private readonly expiries = new Map<string, () => void>();
  private identity: NostrKeyRef | undefined;
  private readonly sessionDecrypt = new Map<string, NostrKeyRef>();
  private unsubscribeSelection: (() => void) | undefined;
  private writeQueue: Promise<void> | undefined;

  constructor(options: ConnectionControllerOptions) {
    super({
      name: "connections",
      defaultState: () => ({ sessions: {}, pending: {}, ready: false }),
    });
    this.options = options;
    operationStores.set(this, async () => {
      const owner = this.requireOwner();
      await this.assertFence(owner);
      if (this.admission !== owner) {
        throw unauthorized();
      }
      return owner.store;
    });
  }

  async init(): Promise<void> {
    if (this.admission.kind === "locked") {
      this.admission = { kind: "idle" };
    }
    if (this.options.connectionAdmission !== ConnectionAdmission.Manual) {
      await this.open();
    }
  }

  // oxlint-disable-next-line typescript/promise-function-async -- preserves shared transition promise
  private manual(run: () => Promise<void>): Promise<void> {
    return this.options.connectionAdmission === ConnectionAdmission.Manual
      ? run()
      : Promise.reject(invalidParams("manual mode off"));
  }

  /**
   * Manual mode only (-32602 otherwise). Acquire the vault claim first; await this reload and check
   * `ready` before starting transports. A concurrent withdrawal cancels admission (4100).
   */
  // oxlint-disable-next-line typescript/promise-function-async -- concurrent hosts observe the same transition promise
  admit(): Promise<void> {
    return this.manual(
      // oxlint-disable-next-line typescript/promise-function-async -- preserves shared open promise
      () => this.open(),
    );
  }

  /**
   * Manual mode only (-32602 otherwise). Stop ingress first. Refuses new work immediately; await
   * the drain and dispose host transports before releasing the exclusive vault claim.
   */
  // oxlint-disable-next-line typescript/promise-function-async -- every caller receives the same drain promise
  withdraw(): Promise<void> {
    return this.manual(
      // oxlint-disable-next-line typescript/promise-function-async -- preserves shared close promise
      () => this.close(false),
    );
  }

  // oxlint-disable-next-line typescript/promise-function-async -- preserve the in-flight admission promise
  private open(): Promise<void> {
    if (this.admission.kind === "opening") {
      return this.admission.done;
    }
    if (this.admission.kind === "ready") {
      return Promise.resolve();
    }
    if (this.admission.kind !== "idle") {
      return Promise.reject(unauthorized());
    }
    const done = this.reload();
    this.admission = { kind: "opening", done };
    return done;
  }

  private async claimFence(store: EngineStore): Promise<Uint8Array> {
    const fence = store.collection(FENCE_COLLECTION);
    for (let attempt = 0; attempt < MAX_FENCE_ATTEMPTS; attempt += 1) {
      this.checkOpening();
      // oxlint-disable-next-line eslint/no-await-in-loop -- CAS loop claims one monotonic generation
      const current = await fence.get(FENCE_KEY);
      const generation = parseFence(current) + 1;
      if (!Number.isSafeInteger(generation)) {
        throw internalError(BAD_FENCE);
      }
      const fenceBytes = encodeJson({ generation });
      // oxlint-disable-next-line eslint/no-await-in-loop -- CAS loop retries only on contention
      if (await fence.compareExchange(FENCE_KEY, current, fenceBytes)) {
        return fenceBytes;
      }
    }
    throw internalError(BAD_FENCE);
  }

  private async fenceMatches(store: EngineStore, fenceBytes: Uint8Array): Promise<boolean> {
    return sameBytes(await store.collection(FENCE_COLLECTION).get(FENCE_KEY), fenceBytes);
  }

  private async stale(owner: Owner): Promise<never> {
    await this.reloadAuthoritative(owner);
    throw unauthorized(STALE);
  }

  private async checkFence(owner: Owner): Promise<boolean> {
    return this.fenceMatches(owner.store, owner.fenceBytes).catch(() => {
      throw internalError(SAVE_FAIL);
    });
  }

  private async assertFence(owner: Owner): Promise<void> {
    if (!(await this.checkFence(owner))) {
      await this.stale(owner);
    }
  }

  private async casRow(
    owner: Owner,
    id: string,
    expected: Uint8Array | undefined,
    next: Uint8Array | undefined,
  ): Promise<void> {
    const swapped = await owner.store
      .collection(COLLECTION)
      .compareExchange(id, expected, next)
      .catch(() => {
        throw internalError(SAVE_FAIL);
      });
    if (!swapped) {
      await this.stale(owner);
    }
  }

  private async readRows(
    store: EngineStore,
    fenceBytes?: Uint8Array,
  ): Promise<{
    readonly sessions: Record<string, ConnectionSession>;
    readonly nextRows: Map<string, Uint8Array>;
  }> {
    const collection = store.collection(COLLECTION);
    const keys = await collection.list();
    const sessions: Record<string, ConnectionSession> = {};
    const nextRows = new Map<string, Uint8Array>();
    const purge = fenceBytes !== undefined;
    for (const key of keys) {
      if (purge) {
        this.checkOpening();
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- single snapshot read / purge writer
      const raw = await collection.get(key);
      if (raw === undefined) {
        continue;
      }
      const parsed = readJson(raw);
      const now = this.options.now();
      if (!isSession(parsed) || parsed.id !== key || parsed.lastUsedAt > now) {
        if (purge) {
          this.options.logger.warn("connection session skipped: malformed");
        }
      } else if (now - parsed.lastUsedAt >= SESSION_TTL_MS) {
        if (purge) {
          this.checkOpening();
          // oxlint-disable-next-line eslint/no-await-in-loop -- only one delete may be in flight
          if (!(await this.fenceMatches(store, fenceBytes))) {
            throw unauthorized(STALE);
          }
          // oxlint-disable-next-line eslint/no-await-in-loop -- only one delete may be in flight
          await collection.compareExchange(key, raw, undefined);
        }
      } else {
        const policy =
          parsed.nostrPolicy === undefined
            ? undefined
            : normalizeNostrPolicy(parsed.origin.kind, parsed.nostrPolicy, true);
        sessions[key] = policy === undefined ? parsed : { ...parsed, nostrPolicy: policy };
        nextRows.set(key, raw);
      }
    }
    return { sessions, nextRows };
  }

  private async reloadAuthoritative(owner: Owner): Promise<void> {
    const { sessions, nextRows } = await this.readRows(owner.store);
    if (this.admission !== owner) {
      return;
    }
    const removedOrigins = Object.values(this.getState().sessions)
      .filter((s) => sessions[s.id] === undefined)
      .map((s) => s.origin.origin);
    this.rowBytes = nextRows;
    this.update((state) => ({ ...state, sessions }));
    for (const origin of removedOrigins) {
      this.sessionDecrypt.delete(origin);
      this.invalidateOrigin(origin);
    }
    this.scheduleExpiry();
  }

  private async reload(): Promise<void> {
    try {
      const store = await this.options.openStore();
      this.checkOpening();
      const fenceBytes = await this.claimFence(store);
      this.checkOpening();
      const { sessions, nextRows } = await this.readRows(store, fenceBytes);
      this.checkOpening();
      if (!(await this.fenceMatches(store, fenceBytes))) {
        throw unauthorized(STALE);
      }
      const owner: Owner = { kind: "ready", store, fenceBytes };
      this.rowBytes = nextRows;
      this.unsubscribeSelection = this.options.onSelectedGroup(() => {
        if (this.admission !== owner) {
          return;
        }
        this.options.invalidateAll?.();
        this.invalidateAllSessions();
        const nextGroup = this.options.selectedGroup();
        this.update(({ selectedGroup: _gone, ...rest }) =>
          nextGroup === undefined ? rest : { ...rest, selectedGroup: nextGroup },
        );
      });
      this.admission = owner;
      const initialGroup = this.options.selectedGroup();
      this.update(() => ({
        sessions,
        pending: {},
        ready: true,
        ...(initialGroup === undefined ? {} : { selectedGroup: initialGroup }),
        ...(this.identity === undefined ? {} : { activeIdentity: this.identity }),
      }));
      this.scheduleExpiry();
    } catch (error) {
      this.checkOpening();
      this.admission = { kind: "idle" };
      if (error instanceof ProviderError) {
        throw error;
      }
      throw internalError("reload failed");
    }
  }

  private checkOpening(): void {
    if (this.admission.kind !== "opening") {
      throw unauthorized();
    }
  }

  async destroy(): Promise<void> {
    await this.close(true);
  }

  /** Locking is not consent: every pending connection is rejected. */
  lock(): void {
    void this.close(true);
  }

  // oxlint-disable-next-line typescript/promise-function-async -- lock and withdrawal join one drain promise
  private close(locked: boolean): Promise<void> {
    const previous = this.admission;
    if (previous.kind === "closing") {
      previous.locked ||= locked;
      return previous.done;
    }
    if (previous.kind === "locked" || previous.kind === "idle") {
      if (locked) {
        this.admission = { kind: "locked" };
      }
      return Promise.resolve();
    }
    const done = this.drain(previous.kind === "opening" ? previous.done : this.writeQueue);
    this.admission = { kind: "closing", done, locked };
    this.cancelPreparation?.();
    this.unsubscribeSelection?.();
    this.unsubscribeSelection = undefined;
    this.cancelDeadline?.();
    this.cancelDeadline = undefined;
    this.identity = undefined;
    this.sessionDecrypt.clear();
    this.isolated.clear();
    this.rowBytes.clear();
    this.invalidateAllSessions();
    for (const waiter of this.waiters.values()) {
      waiter.reject(userRejectedRequest("locked"));
    }
    this.waiters.clear();
    for (const cancel of this.expiries.values()) {
      cancel();
    }
    this.expiries.clear();
    this.update(() => ({ sessions: {}, pending: {}, ready: false }));
    return done;
  }

  private async drain(previous: Promise<void> | undefined): Promise<void> {
    await Promise.allSettled([previous]);
    if (this.admission.kind === "closing") {
      this.admission = { kind: this.admission.locked ? "locked" : "idle" };
    }
  }

  private invalidateAllSessions(): void {
    for (const session of Object.values(this.getState().sessions)) {
      this.options.invalidate(session.origin.origin);
    }
  }

  /**
   * A page navigated away (or the bridge is being disposed): the origin's pending connection
   * requests are rejected and its unfinished pipeline requests voided — the live session survives
   * (a refresh is not a revocation).
   */
  invalidateOrigin(origin: string): void {
    for (const entry of this.pending()) {
      if (entry.origin.origin !== origin) {
        continue;
      }
      this.waiters.get(entry.id)?.reject(userRejectedRequest("navigated"));
      this.dropPending(entry.id);
    }
    this.options.invalidate(origin);
  }

  /**
   * Throws `4100` unless `origin` is `https://host[:port]` (or localhost in development) and not on
   * the phishing list. A WalletConnect peer instead passes its origin object: an established
   * session must carry the same session key and topic, and its unverified peer URL must not be on
   * the phishing list. A mini-app passes its origin object — the same https/localhost rule and
   * phishing check applied to its `url`, no session required; a `miniapp:` string is not an
   * acceptable origin string.
   */
  checkOrigin(origin: string | WalletConnectOrigin | MiniAppOrigin): ConnectionOrigin {
    this.requireOwner();
    if (typeof origin !== "string") {
      if (origin.kind === "miniapp") {
        if (!isDappOrigin(origin)) {
          throw unauthorized("invalid origin");
        }
        this.checkUrl(origin.url);
        return origin;
      }
      const session = this.session(origin.origin);
      if (session?.origin.kind !== "walletconnect" || session.origin.topic !== origin.topic) {
        throw unauthorized();
      }
      if (this.options.phishing.check(origin.url) === "blocked") {
        throw unauthorized(PHISHING_BLOCKED_MESSAGE);
      }
      return origin;
    }
    this.checkUrl(origin);
    return { kind: "browser", origin };
  }

  /** The https/localhost and phishing rule every serialized web origin must pass. */
  private checkUrl(origin: string): void {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw unauthorized("invalid origin");
    }
    const localhost = url.protocol === "http:" && url.hostname === "localhost";
    if (
      url.origin !== origin ||
      (url.protocol !== "https:" && !(localhost && this.options.allowLocalhost))
    ) {
      throw unauthorized("origin not allowed");
    }
    if (this.options.phishing.check(origin) === "blocked") {
      throw unauthorized(PHISHING_BLOCKED_MESSAGE);
    }
  }

  session(origin: string): ConnectionSession | undefined {
    if (this.admission.kind !== "ready" || this.isolated.has(origin)) {
      return undefined;
    }
    const session = Object.values(this.getState().sessions).find((s) => s.origin.origin === origin);
    if (session !== undefined && this.options.now() - session.lastUsedAt >= SESSION_TTL_MS) {
      this.scheduleExpiry();
      return undefined;
    }
    return session;
  }

  pending(): ReadonlyArray<PendingConnection> {
    return Object.values(this.getState().pending);
  }

  /** What the origin's session authorized on `network` — `undefined` unless its group is active. */
  sessionAccounts(origin: string, network: string): SessionAccounts | undefined {
    const session = this.session(origin);
    if (session === undefined || !sameGroup(session.group, this.options.selectedGroup())) {
      return undefined;
    }
    return sessionAccounts(session, network);
  }

  /**
   * The selected group's accounts on `network` as a grant would bind them — a preview for callers
   * that sign before a session exists; nothing is persisted. `undefined` when no group is selected
   * or the account cannot be derived.
   */
  async previewAccounts(network: string): Promise<SessionAccounts | undefined> {
    const owner = this.requireOwner();
    const group = this.options.selectedGroup();
    if (group === undefined) {
      return undefined;
    }
    let accounts: ReadonlyArray<string>;
    try {
      accounts = await this.deriveNetworkAccounts(group, network);
    } catch (error) {
      this.options.logger.warn("no account", error);
      accounts = [];
    }
    if (this.admission !== owner || !sameGroup(group, this.options.selectedGroup())) {
      throw unauthorized();
    }
    return accounts.length === 0 ? undefined : { group, addresses: accounts.map(addressOf) };
  }

  /** The identity the origin's `nostr` scope is bound to, when it is the active identity. */
  nostrIdentity(
    origin: string,
  ): { readonly ref: NostrKeyRef; readonly pubkey: string } | undefined {
    const session = this.session(origin);
    if (session === undefined || !sameIdentity(session.identity, this.identity)) {
      return undefined;
    }
    return sessionIdentity(session);
  }

  /** Whether `network` is an EVM network the wallet has enabled. */
  isEnabled(network: string): boolean {
    return this.options.enabledNetworks().includes(network);
  }

  /** Whether `network` is enabled or is a disabled built-in network that can be turned on. */
  canEnableNetwork(network: string): boolean {
    return this.isEnabled(network) || (this.options.canEnableNetwork?.(network) ?? false);
  }

  /** Throws `4100` unless the origin's session covers `method` on `network` for the active owner. */
  authorize(origin: string, network: string, method: string): ConnectionSession {
    const session = this.session(origin);
    const scope = session?.scopes[network];
    if (
      session === undefined ||
      scope === undefined ||
      !scope.methods.includes(method) ||
      (network === "nostr"
        ? this.nostrIdentity(origin) === undefined
        : this.sessionAccounts(origin, network) === undefined)
    ) {
      throw unauthorized();
    }
    return session;
  }

  /** Resolves with the session once the host approves; rejects with `4001` when it refuses. */
  async request(
    caller: ConnectionOrigin,
    { kind, namespace = "eip155", network, activate = true }: ConnectionRequest,
  ): Promise<ConnectionSession> {
    this.requireOwner();
    if (this.isolated.has(caller.origin)) {
      throw unauthorized();
    }
    if (this.pending().some((p) => p.origin.origin === caller.origin)) {
      throw requestPending("a connection request is already pending");
    }
    if (this.pending().length >= MAX_PENDING_CONNECTIONS) {
      throw requestPending("too many pending");
    }
    const id = this.randomId("conn");
    const entry: PendingConnection = {
      id,
      origin: caller,
      risk: originFindings(caller, this.options.phishing.check(dappUrl(caller))),
      kind,
      namespace,
      ...(network === undefined ? {} : { network }),
      ...(activate ? {} : { activate }),
      createdAt: this.options.now(),
    };
    return new Promise<ConnectionSession>((resolve, reject) => {
      const waiter = { resolve, reject };
      this.waiters.set(id, waiter);
      this.expiries.set(
        id,
        this.options.setTimer(CONNECTION_REQUEST_TTL_MS, () => {
          if (this.waiters.get(id) !== waiter) {
            return;
          }
          waiter.reject(userRejectedRequest("expired"));
          this.dropPending(id);
        }),
      );
      this.update((s) => ({ ...s, pending: { ...s.pending, [id]: entry } }));
    });
  }

  /**
   * Builds a prospective CAIP-25 connection preview for pending request `id`. By default zero
   * accounts and zero networks are selected; the caller commits only the user's explicit
   * selection.
   */
  async previewConnection(id: string): Promise<ConnectionPreview> {
    const owner = this.requireOwner();
    const entry = this.getState().pending[id];
    if (entry === undefined) {
      throw unknownRequest(id);
    }
    const groupBefore = this.options.selectedGroup();
    const identityBefore = this.identity;
    const preview = await this.buildPreview(entry);
    if (
      this.admission !== owner ||
      !sameGroup(groupBefore, this.options.selectedGroup()) ||
      !sameIdentity(identityBefore, this.identity)
    ) {
      throw unauthorized();
    }
    return preview;
  }

  /**
   * The host's approval, by id: the accounts granted (of the app's selected group for a
   * chain/lightning grant, of the active identity for `nostr`) and the network. The whole
   * derivation, merge and persist runs inside the session write queue, so a concurrent group switch
   * cannot interleave.
   */
  async approveConnection(id: string, grant: ConnectionGrant): Promise<ConnectionSession> {
    this.requireOwner();
    const entry = this.getState().pending[id];
    const waiter = this.waiters.get(id);
    if (entry === undefined || waiter === undefined) {
      throw unknownRequest(id);
    }
    if (this.options.phishing.check(dappUrl(entry.origin)) === "blocked") {
      const blocked = unauthorized(PHISHING_BLOCKED_MESSAGE);
      this.dropPending(id);
      waiter.reject(blocked);
      throw blocked;
    }
    if (entry.kind === "network" && entry.network !== grant.network) {
      throw new Error("wrong network");
    }
    return this.serial(async () => {
      this.requireOwner();
      const { scopes, group, identity, network } = await this.prepareWrite(
        this.grantScopes(entry, grant),
      );
      const enabling = entry.kind === "network" && !this.isEnabled(network);
      const { enableNetwork } = this.options;
      if (enabling && enableNetwork === undefined) {
        throw invalidParams("chain off");
      }
      const existing = this.session(entry.origin.origin);
      /*
       * A grant binds to the consenting group or identity: approving under a different group drops
       * prior group-bound scopes instead of silently repointing them; approving under a different
       * Nostr identity replaces only the Nostr scope.
       */
      const groupChanged =
        group !== undefined && existing !== undefined && !sameGroup(existing.group, group);
      const identityChanged =
        identity !== undefined &&
        existing !== undefined &&
        !sameIdentity(existing.identity, identity);
      const nostr = existing?.scopes["nostr"];
      const baseScopes = groupChanged ? (nostr === undefined ? {} : { nostr }) : existing?.scopes;
      const now = this.options.now();
      const sessionGroup = group ?? existing?.group;
      const sessionIdentity = identity ?? existing?.identity;
      const retained = groupChanged ? undefined : existing;
      const sessionTronNetwork = entry.namespace === "tron" ? network : retained?.tronNetwork;
      const validatedNostrPolicy =
        identity === undefined || grant.nostr === undefined
          ? undefined
          : normalizeNostrPolicy(entry.origin.kind, grant.nostr.policy, false);
      if (
        identity !== undefined &&
        grant.nostr !== undefined &&
        validatedNostrPolicy === undefined
      ) {
        throw invalidParams("invalid nostr policy");
      }
      const nostrPolicy =
        identity === undefined
          ? existing?.nostrPolicy
          : validatedNostrPolicy === undefined
            ? undefined
            : { signing: validatedNostrPolicy.signing, decrypt: "ask" as const };
      const lightningPolicy =
        entry.namespace === "lightning" ? grant.lightning?.policy : retained?.lightningPolicy;
      const session: ConnectionSession = {
        id: existing?.id ?? this.randomId("session"),
        origin: entry.origin,
        scopes: { ...baseScopes, ...scopes },
        currentNetwork:
          entry.namespace === "eip155" && entry.activate !== false
            ? network
            : (evmSession(retained)?.currentNetwork ?? ""),
        ...(sessionGroup === undefined ? {} : { group: sessionGroup }),
        ...(sessionIdentity === undefined ? {} : { identity: sessionIdentity }),
        ...(sessionTronNetwork === undefined ? {} : { tronNetwork: sessionTronNetwork }),
        ...(nostrPolicy === undefined ? {} : { nostrPolicy }),
        ...(lightningPolicy === undefined ? {} : { lightningPolicy }),
        createdAt: existing?.createdAt ?? now,
        lastUsedAt: now,
      };
      const checkApproval = () => {
        if (
          this.waiters.get(id) !== waiter ||
          (entry.kind === "network" && groupChanged) ||
          (group !== undefined && !sameGroup(group, this.options.selectedGroup())) ||
          (identity !== undefined && !sameIdentity(identity, this.identity))
        ) {
          throw unauthorized();
        }
        if (this.options.now() - entry.createdAt >= CONNECTION_REQUEST_TTL_MS) {
          throw userRejectedRequest("expired");
        }
      };
      try {
        await this.persist(session, existing, checkApproval);
        if (identity !== undefined) {
          if (validatedNostrPolicy?.decrypt === "session") {
            this.sessionDecrypt.set(entry.origin.origin, identity);
          } else if (
            validatedNostrPolicy !== undefined ||
            identityChanged ||
            existing === undefined
          ) {
            this.sessionDecrypt.delete(entry.origin.origin);
          }
        }
        if (enabling && enableNetwork !== undefined) {
          checkApproval();
          await enableNetwork(network);
        }
      } catch (error) {
        if (this.waiters.get(id) === waiter) {
          this.dropPending(id);
          waiter.reject(error);
        }
        throw error;
      }
      this.dropPending(id);
      if (
        groupChanged ||
        identityChanged ||
        (existing !== undefined && existing.currentNetwork !== session.currentNetwork)
      ) {
        this.options.invalidate(entry.origin.origin);
      }
      waiter.resolve(session);
      return session;
    });
  }

  rejectConnection(id: string): void {
    const waiter = this.waiters.get(id);
    if (this.getState().pending[id] === undefined || waiter === undefined) {
      throw unknownRequest(id);
    }
    this.dropPending(id);
    waiter.reject(userRejectedRequest());
  }

  /**
   * Establishes a WalletConnect peer's session inside the session write queue: each network's scope
   * is bound to the selected group's accounts, `settle` receives the bound scopes and settles the
   * peer on the relay, returning its origin, and the session is persisted under that origin — a
   * group switch cannot interleave between the accounts the peer is given and the ones recorded.
   * Nothing is persisted when `settle` throws.
   */
  async establishWalletConnect(
    scopes: Readonly<Record<string, Omit<ConnectionScope, "accounts">>>,
    settle: (scopes: Readonly<Record<string, ConnectionScope>>) => Promise<WalletConnectOrigin>,
  ): Promise<ConnectionSession> {
    return this.serial(async () => {
      const group = this.options.selectedGroup();
      if (group === undefined) {
        throw userRejectedRequest("no group selected");
      }
      const enabled = this.options.enabledNetworks();
      const boundable = (network: string): boolean =>
        (network.startsWith("eip155:") ||
          network.startsWith("solana:") ||
          network.startsWith("bip122:")) &&
        enabled.includes(network);
      const requested = Object.keys(scopes);
      const [first] = requested;
      if (first === undefined || !requested.every(boundable)) {
        throw invalidParams("invalid scope network");
      }
      const bound: Record<string, ConnectionScope> = Object.fromEntries(
        await this.prepareWrite(
          Promise.all(
            Object.entries(scopes).map(async ([network, scope]) => {
              const accounts = await this.deriveNetworkAccounts(group, network).catch(() => []);
              return [network, { ...scope, accounts }] as const;
            }),
          ),
        ),
      );
      if (Object.values(bound).some((scope) => scope.accounts.length === 0)) {
        throw internalError("no accounts");
      }
      this.requireOwner();
      const origin = await this.prepareWrite(settle(bound));
      const existing = this.session(origin.origin);
      const now = this.options.now();
      const session: ConnectionSession = {
        id: existing?.id ?? this.randomId("session"),
        origin,
        scopes: bound,
        group,
        currentNetwork: requested.find((network) => network.startsWith("eip155:")) ?? first,
        createdAt: existing?.createdAt ?? now,
        lastUsedAt: now,
      };
      await this.persist(session, existing);
      return session;
    });
  }

  /** Ends the origin's session; its pending connection and unfinished requests are void. */
  async revoke(origin: string): Promise<void> {
    this.requireOwner();
    const id =
      this.isolated.get(origin) ??
      (this.writing?.origin.origin === origin ? this.writing.id : this.session(origin)?.id);
    if (id !== undefined) {
      this.isolated.set(origin, id);
    }
    this.sessionDecrypt.delete(origin);
    this.invalidateOrigin(origin);
    if (id === undefined) {
      return;
    }
    try {
      await this.serial(async () => {
        await this.erase(id);
        this.requireOwner();
        this.remove(id);
        this.scheduleExpiry();
      });
    } finally {
      this.isolated.delete(origin);
    }
  }

  /**
   * Switch within scope and void unfinished requests. Only a provider supplies its dispatch grant
   * to record use.
   */
  async setCurrentNetwork(
    origin: string,
    network: string,
    grant?: ConnectionSession,
  ): Promise<void> {
    await this.switchNetwork(origin, network, "currentNetwork", grant);
  }

  /**
   * Switch TRON networks and void unfinished requests. Only a provider supplies its dispatch grant
   * to record use.
   */
  async setTronNetwork(origin: string, network: string, grant?: ConnectionSession): Promise<void> {
    await this.switchNetwork(origin, network, "tronNetwork", grant);
  }

  private async switchNetwork(
    origin: string,
    network: string,
    key: "currentNetwork" | "tronNetwork",
    grant: ConnectionSession | undefined,
  ): Promise<void> {
    await this.serial(async () => {
      const session = this.session(origin);
      if (
        session === undefined ||
        session.scopes[network] === undefined ||
        (grant !== undefined &&
          (grant.scopes !== session.scopes ||
            !sameGroup(grant.group, this.options.selectedGroup())))
      ) {
        throw unauthorized();
      }
      const lastUsedAt = grant === undefined ? session.lastUsedAt : this.options.now();
      await this.persist({ ...session, [key]: network, lastUsedAt }, session);
      this.options.invalidate(origin);
    });
  }

  /**
   * Persist a successful use of the original dispatch grant before replying. A storage error
   * (-32603) does not roll back a submitted transaction: check its status, never resend it.
   */
  async touch(grant: ConnectionSession): Promise<void> {
    const usedAt = this.options.now();
    await this.serial(async () => {
      const owner = this.requireOwner();
      const session = this.session(grant.origin.origin);
      if (
        session === undefined ||
        session.scopes !== grant.scopes ||
        session.currentNetwork !== grant.currentNetwork ||
        session.tronNetwork !== grant.tronNetwork
      ) {
        throw unauthorized();
      }
      if (usedAt > session.lastUsedAt) {
        await this.persist({ ...session, lastUsedAt: usedAt }, session);
        return;
      }
      await this.assertFence(owner);
    });
  }

  private remove(id: string): void {
    this.rowBytes.delete(id);
    this.update((state) => ({ ...state, sessions: omitKey(state.sessions, id) }));
  }

  private async erase(id: string, expectedOverride?: Uint8Array): Promise<void> {
    const owner = this.requireOwner();
    await this.assertFence(owner);
    const expected = expectedOverride ?? this.rowBytes.get(id);
    if (expected !== undefined) {
      await this.casRow(owner, id, expected, undefined);
    }
    this.rowBytes.delete(id);
  }

  private scheduleExpiry(): void {
    this.cancelDeadline?.();
    this.cancelDeadline = undefined;
    const owner = this.admission;
    if (owner.kind !== "ready") {
      return;
    }
    const now = this.options.now();
    let nearest = Number.POSITIVE_INFINITY;
    for (const session of Object.values(this.getState().sessions)) {
      const remaining = SESSION_TTL_MS - (now - session.lastUsedAt);
      if (remaining > 0) {
        nearest = Math.min(nearest, remaining);
        continue;
      }
      const expected = this.rowBytes.get(session.id);
      this.remove(session.id);
      this.sessionDecrypt.delete(session.origin.origin);
      this.invalidateOrigin(session.origin.origin);
      void this.purge(session.id, expected);
    }
    if (nearest === Number.POSITIVE_INFINITY || this.admission !== owner) {
      return;
    }
    const cancel = this.options.setTimer(Math.min(MAX_TIMER_MS, nearest), () => {
      if (this.cancelDeadline === cancel && this.admission === owner) {
        this.scheduleExpiry();
      }
    });
    this.cancelDeadline = cancel;
  }

  private async purge(id: string, expected: Uint8Array | undefined): Promise<void> {
    try {
      await this.serial(async () => this.erase(id, expected));
    } catch (error) {
      this.options.logger.warn("expiry failed", error);
    }
  }

  /** The active Nostr identity — `undefined` until the host picks one. */
  activeIdentity(): NostrKeyRef | undefined {
    return this.identity;
  }

  /** The origin's effective Nostr policy — `decrypt` reflects in-memory session consent only. */
  nostrPolicy(origin: string): NostrPolicy | undefined {
    const bound = this.nostrIdentity(origin);
    if (bound === undefined) {
      return undefined;
    }
    const policy = this.session(origin)?.nostrPolicy;
    const decrypt = sameIdentity(this.sessionDecrypt.get(origin), bound.ref) ? "session" : "ask";
    if (policy === undefined) {
      return decrypt === "session" ? { signing: "ask", decrypt } : undefined;
    }
    return { signing: policy.signing, decrypt };
  }

  private requireNostrSession(origin: string, ref: NostrKeyRef): ConnectionSession {
    const session = this.session(origin);
    if (
      session === undefined ||
      session.scopes["nostr"] === undefined ||
      !sameIdentity(session.identity, ref) ||
      !sameIdentity(this.identity, ref)
    ) {
      throw unauthorized();
    }
    return session;
  }

  /** Persists reviewed signing consent for one eligible Nostr event kind under the write fence. */
  async rememberNostrKind(origin: string, ref: NostrKeyRef, kind: number): Promise<void> {
    await this.serial(async () => {
      const owner = this.requireOwner();
      const session = this.requireNostrSession(origin, ref);
      if (!canRememberNostrKind(session.origin.kind, kind)) {
        throw invalidParams("kind cannot be remembered");
      }
      const current = session.nostrPolicy?.signing ?? "ask";
      if (current === "always") {
        await this.assertFence(owner);
        return;
      }
      const kinds =
        current === "ask" ? [kind] : [...new Set([...current.kinds, kind])].sort((a, b) => a - b);
      await this.persist(
        {
          ...session,
          nostrPolicy: { signing: { kinds }, decrypt: "ask" },
          lastUsedAt: this.options.now(),
        },
        session,
      );
    });
  }

  /** Grants in-memory session-scoped decryption consent for `origin` and `ref` (never persisted). */
  grantNostrDecryptSession(origin: string, ref: NostrKeyRef): void {
    this.requireOwner();
    this.requireNostrSession(origin, ref);
    this.sessionDecrypt.set(origin, ref);
  }

  /** The origin's persisted Lightning policy — `undefined` until it is lightning-authorized. */
  lightningPolicy(origin: string): LightningPolicy | undefined {
    return this.sessionAccounts(origin, "lightning") === undefined
      ? undefined
      : this.session(origin)?.lightningPolicy;
  }

  /**
   * The host's Nostr identity selection: stored grants stay bound to the identity that consented,
   * live access is revoked for ungranted identities, and unfinished requests are voided.
   */
  async setActiveIdentity(ref: NostrKeyRef | undefined): Promise<void> {
    await this.serial(async () => {
      if (ref !== undefined) {
        await this.prepareWrite(this.options.nostrPubkey(ref));
      }
      this.requireOwner();
      if (!sameIdentity(this.identity, ref)) {
        this.sessionDecrypt.clear();
      }
      this.identity = ref;
      this.update(({ activeIdentity: _gone, ...rest }) =>
        ref === undefined ? rest : { ...rest, activeIdentity: ref },
      );
      for (const session of Object.values(this.getState().sessions)) {
        const scope = session.scopes["nostr"];
        if (scope === undefined || scope.accounts.length === 0) {
          continue;
        }
        this.options.invalidate(session.origin.origin);
      }
    });
  }

  /**
   * Every session write — a re-point, a grant's merge and persist, a revoke, a network switch, a
   * touch — queues here so one writer runs at a time and reads the latest session at its turn. A
   * failed task does not break the chain.
   */
  private async serial<T>(task: () => Promise<T>): Promise<T> {
    const owner = this.admission;
    this.requireOwner();
    const previous = this.writeQueue;
    let release: (() => void) | undefined;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.writeQueue = tail;
    if (previous !== undefined) {
      await previous;
    }
    try {
      if (this.admission !== owner) {
        throw unauthorized();
      }
      const result = await task();
      if (this.admission !== owner) {
        throw unauthorized();
      }
      return result;
    } finally {
      if (this.writeQueue === tail) {
        this.writeQueue = undefined;
      }
      release?.();
    }
  }

  /**
   * Only the serial writer prepares. A relay or signer must not hold withdrawal open, but a
   * put/delete must.
   */
  private async prepareWrite<T>(work: Promise<T>): Promise<T> {
    const cancelled = new Promise<never>((_resolve, reject) => {
      this.cancelPreparation = () => reject(unauthorized());
      if (this.admission.kind !== "ready") {
        this.cancelPreparation();
      }
    });
    try {
      return await Promise.race([work, cancelled]);
    } finally {
      this.cancelPreparation = undefined;
    }
  }

  private async deriveNetworkAccounts(
    group: AccountGroup,
    network: string,
  ): Promise<ReadonlyArray<string>> {
    if (network === "lightning") {
      return [`spark:${group.walletId}:${String(group.groupIndex)}`];
    }
    if (network.startsWith("bip122:")) {
      const addresses = await Promise.all(
        BITCOIN_PURPOSES.map(async (purpose) =>
          this.options.bitcoinAddress(group, network, purpose),
        ),
      );
      return addresses.map((address) => caip10(network, address));
    }
    if (network.startsWith("solana:")) {
      return [caip10(network, await this.options.solanaAddress(group, network))];
    }
    if (network.startsWith("tron:")) {
      return [caip10(network, await this.options.tronAddress(group, network))];
    }
    if (network.startsWith("eip155:")) {
      const address = await this.options.evmAddress(group, network);
      return [caip10(network, address.toLowerCase())];
    }
    return [];
  }

  private async buildPreview(entry: PendingConnection): Promise<ConnectionPreview> {
    const scopes: Record<string, ConnectionPreviewScope> = {};
    let availableNetworks: ReadonlyArray<string>;
    let identity: NostrKeyRef | undefined;
    let group: AccountGroup | undefined;
    if (entry.namespace === "nostr") {
      identity = this.activeIdentity();
      if (identity === undefined) {
        throw userRejectedRequest("no identity");
      }
      const rawPubkey = await this.options.nostrPubkey(identity);
      scopes["nostr"] = makePreviewScope([`nostr:${rawPubkey.toLowerCase()}`], NOSTR_METHODS, []);
      availableNetworks = ["nostr"];
    } else {
      group = this.options.selectedGroup();
      if (group === undefined) {
        throw new Error("no group");
      }
      if (entry.namespace === "lightning") {
        scopes["lightning"] = makePreviewScope(
          await this.deriveNetworkAccounts(group, "lightning"),
          LIGHTNING_METHODS,
          [],
        );
        availableNetworks = ["lightning"];
      } else {
        const meta = SCOPE_META[entry.namespace];
        if (meta === undefined) {
          throw internalError("bad namespace");
        }
        const enabled = this.options.enabledNetworks();
        availableNetworks =
          entry.namespace === "eip155" && entry.kind === "network" && entry.network !== undefined
            ? this.canEnableNetwork(entry.network) && evmChainId(entry.network) !== undefined
              ? [entry.network]
              : []
            : enabled.filter(
                (n) =>
                  n.startsWith(`${entry.namespace}:`) &&
                  (entry.network === undefined || n === entry.network),
              );
        for (const network of availableNetworks) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- deterministic scope ordering
          const accounts = await this.deriveNetworkAccounts(group, network);
          scopes[network] = makePreviewScope(accounts, meta.methods, meta.notifications);
        }
      }
    }
    return {
      id: entry.id,
      origin: entry.origin,
      kind: entry.kind,
      namespace: entry.namespace,
      risk: entry.risk,
      selectedAccounts: [],
      selectedNetworks: [],
      scopes,
      availableNetworks,
      ...(identity === undefined ? {} : { identity }),
      ...(group === undefined ? {} : { group }),
    };
  }

  private async grantScopes(
    entry: PendingConnection,
    grant: ConnectionGrant,
  ): Promise<{
    readonly scopes: Record<string, ConnectionScope>;
    readonly group: AccountGroup | undefined;
    readonly identity: NostrKeyRef | undefined;
    readonly network: string;
  }> {
    const preview = await this.buildPreview(entry);
    const ns = entry.namespace;
    let selection = grant.scopes;
    let current = grant.network;
    if (ns === "nostr" || ns === "lightning") {
      const offered = preview.scopes[ns];
      if (
        offered === undefined ||
        (ns === "nostr"
          ? grant.nostr === undefined ||
            `nostr:${grant.nostr.pubkey.toLowerCase()}` !== offered.availableAccounts[0]
          : grant.lightning === undefined)
      ) {
        throw badScope();
      }
      current = ns;
      selection ??= { [ns]: offered.availableAccounts };
    }
    const requestedNets =
      selection === undefined ? dedupe(grant.networks ?? [current]) : Object.keys(selection);
    const selected = current || requestedNets[0];
    if (selected === undefined || !requestedNets.includes(selected)) {
      throw badScope();
    }
    const scopes: Record<string, ConnectionScope> = {};
    // A flat CAIP-10 list can span networks, but every entry must bind somewhere.
    const unmatched = new Set(selection === undefined ? grant.accounts : []);
    for (const network of requestedNets) {
      const offered = Object.hasOwn(preview.scopes, network) ? preview.scopes[network] : undefined;
      if (offered === undefined || (entry.kind === "network" && network !== entry.network)) {
        throw badScope();
      }
      const chosen = selection === undefined ? grant.accounts : (selection[network] ?? []);
      const matched: string[] = [];
      for (const account of chosen) {
        const found = matchAccount(offered, network, account);
        if (found !== undefined) {
          matched.push(found);
          unmatched.delete(account);
        } else if (selection !== undefined) {
          throw badScope();
        }
      }
      if (matched.length === 0) {
        throw badScope();
      }
      scopes[network] = {
        accounts: dedupe(matched),
        methods: offered.methods,
        notifications: offered.notifications,
      };
    }
    if (unmatched.size > 0) {
      throw badScope();
    }
    return { scopes, network: selected, group: preview.group, identity: preview.identity };
  }

  private randomId(prefix: string): string {
    return `${prefix}-${[...this.options.random(8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  private dropPending(id: string): void {
    this.expiries.get(id)?.();
    this.expiries.delete(id);
    this.waiters.delete(id);
    this.update((s) => ({ ...s, pending: omitKey(s.pending, id) }));
  }

  private async persist(
    session: ConnectionSession,
    previous: ConnectionSession | undefined,
    checkApproval?: () => void,
  ): Promise<void> {
    const { origin } = session.origin;
    const check = (): Owner => {
      checkApproval?.();
      if (
        this.isolated.has(origin) ||
        (previous !== undefined && this.session(origin) !== previous)
      ) {
        throw unauthorized();
      }
      return this.requireOwner();
    };
    const owner = check();
    await this.assertFence(owner);
    const expected = previous === undefined ? undefined : this.rowBytes.get(previous.id);
    if (previous !== undefined && expected === undefined) {
      await this.stale(owner);
    }
    const nextBytes = encodeJson(session);
    this.writing = session;
    try {
      await this.casRow(owner, session.id, expected, nextBytes);
      // Undo only our own bytes if ownership or consent ended during the write.
      const rollback = async () => this.casRow(owner, session.id, nextBytes, expected);
      let current: boolean;
      try {
        current = await this.checkFence(owner);
        check();
      } catch (error) {
        await rollback();
        throw error;
      }
      if (!current) {
        await rollback();
        await this.stale(owner);
      }
    } finally {
      this.writing = undefined;
    }
    this.rowBytes.set(session.id, nextBytes);
    this.update((s) => ({ ...s, sessions: { ...s.sessions, [session.id]: session } }));
    this.scheduleExpiry();
  }

  private requireOwner(): Owner {
    if (this.admission.kind !== "ready") {
      throw unauthorized();
    }
    return this.admission;
  }
}

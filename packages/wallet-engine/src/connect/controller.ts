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
 * How much a `nostr` session may do without per-call approval: `signing` is `"ask"` (every
 * `signEvent` goes through the pipeline), `"always"` (any kind signs directly), or a kind list (`{
 * kinds }` — only those kinds sign directly, the rest ask); `decrypt` gates `nip04/nip44 .decrypt`.
 * Kinds `0`, `3` and `5` and every replaceable, ephemeral or addressable event (10000–39999) always
 * ask regardless.
 */
export type NostrPolicy = {
  readonly signing: "ask" | "always" | { readonly kinds: ReadonlyArray<number> };
  readonly decrypt: boolean;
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
  return id !== undefined && Number.isSafeInteger(id) ? id : undefined;
};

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

const addressOf = (account: string): string => account.slice(account.lastIndexOf(":") + 1);

const encodeJson = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const isGroup = (value: unknown): value is AccountGroup =>
  isObject(value) &&
  typeof value["walletId"] === "string" &&
  typeof value["groupIndex"] === "number" &&
  Number.isSafeInteger(value["groupIndex"]) &&
  value["groupIndex"] >= 0;

const isIdentity = (value: unknown): value is NostrKeyRef =>
  isObject(value) &&
  value["kind"] === "derived" &&
  typeof value["walletId"] === "string" &&
  typeof value["index"] === "number" &&
  Number.isSafeInteger(value["index"]) &&
  value["index"] >= 0;

const strings = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === "string");

const isScope = (value: unknown): boolean =>
  isObject(value) &&
  strings(value["accounts"]) &&
  strings(value["methods"]) &&
  strings(value["notifications"]);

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
    typeof value["id"] === "string" &&
    isDappOrigin(origin) &&
    (origin.kind !== "walletconnect" || origin.origin === walletConnectKey(origin.topic)) &&
    typeof value["currentNetwork"] === "string" &&
    (value["tronNetwork"] === undefined || typeof value["tronNetwork"] === "string") &&
    typeof value["createdAt"] === "number" &&
    Number.isSafeInteger(value["createdAt"]) &&
    typeof value["lastUsedAt"] === "number" &&
    Number.isSafeInteger(value["lastUsedAt"]) &&
    value["createdAt"] <= value["lastUsedAt"] &&
    (value["group"] === undefined || isGroup(value["group"])) &&
    (value["identity"] === undefined || isIdentity(value["identity"])) &&
    (value["nostrPolicy"] === undefined || isNostrPolicy(value["nostrPolicy"])) &&
    (value["lightningPolicy"] === undefined || isLightningPolicy(value["lightningPolicy"]))
  );
};

const isLightningPolicy = (value: unknown): value is LightningPolicy =>
  isObject(value) && typeof value["balance"] === "boolean";

const isNostrPolicy = (value: unknown): value is NostrPolicy =>
  isObject(value) &&
  typeof value["decrypt"] === "boolean" &&
  (value["signing"] === "ask" ||
    value["signing"] === "always" ||
    (isObject(value["signing"]) &&
      Array.isArray(value["signing"]["kinds"]) &&
      (value["signing"]["kinds"] as unknown[]).every((k) => typeof k === "number")));

const parseFence = (raw: Uint8Array | undefined): number => {
  if (raw === undefined) {
    return 0;
  }
  const parsed = readJson(raw);
  if (
    !isObject(parsed) ||
    typeof parsed["generation"] !== "number" ||
    !Number.isSafeInteger(parsed["generation"]) ||
    parsed["generation"] < 1
  ) {
    throw internalError("corrupt connection fence");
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

/** A scope a group signs for — chain networks and `lightning`; `nostr` belongs to the identity. */
const isChainScope = (network: string): boolean =>
  network === "lightning" ||
  network.startsWith("eip155:") ||
  network.startsWith("solana:") ||
  network.startsWith("bip122:") ||
  network.startsWith("tron:");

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
  readonly generation: number;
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
  private readonly rowBytes = new Map<string, Uint8Array>();
  private cancelDeadline: (() => void) | undefined;
  private readonly isolated = new Map<string, string>();
  private writing: ConnectionSession | undefined;
  private cancelPreparation: (() => void) | undefined;
  private readonly waiters = new Map<string, Waiter>();
  private readonly expiries = new Map<string, () => void>();
  private identity: NostrKeyRef | undefined;
  private unsubscribeSelection: (() => void) | undefined;
  private writeQueue: Promise<void> | undefined;

  constructor(options: ConnectionControllerOptions) {
    super({
      name: "connections",
      defaultState: () => ({ sessions: {}, pending: {}, ready: false }),
    });
    this.options = options;
  }

  async init(): Promise<void> {
    if (this.admission.kind === "locked") {
      this.admission = { kind: "idle" };
    }
    if (this.options.connectionAdmission !== ConnectionAdmission.Manual) {
      await this.open();
    }
  }

  /**
   * Manual mode only (-32602 otherwise). Acquire the vault claim first; await this reload and check
   * `ready` before starting transports. A concurrent withdrawal cancels admission (4100).
   */
  // oxlint-disable-next-line typescript/promise-function-async -- concurrent hosts observe the same transition promise
  admit(): Promise<void> {
    return this.options.connectionAdmission === ConnectionAdmission.Manual
      ? this.open()
      : Promise.reject(invalidParams("manual connection admission is not enabled"));
  }

  /**
   * Manual mode only (-32602 otherwise). Stop ingress first. Refuses new work immediately; await
   * the drain and dispose host transports before releasing the exclusive vault claim.
   */
  // oxlint-disable-next-line typescript/promise-function-async -- every caller receives the same drain promise
  withdraw(): Promise<void> {
    return this.options.connectionAdmission === ConnectionAdmission.Manual
      ? this.close(false)
      : Promise.reject(invalidParams("manual connection admission is not enabled"));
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

  private async claimFence(
    store: EngineStore,
  ): Promise<{ readonly generation: number; readonly fenceBytes: Uint8Array }> {
    const fence = store.collection(FENCE_COLLECTION);
    for (let attempt = 0; attempt < MAX_FENCE_ATTEMPTS; attempt += 1) {
      this.checkOpening();
      // oxlint-disable-next-line eslint/no-await-in-loop -- CAS loop claims one monotonic generation
      const current = await fence.get(FENCE_KEY);
      const generation = parseFence(current) + 1;
      if (!Number.isSafeInteger(generation)) {
        throw internalError("connection fence overflow");
      }
      const fenceBytes = encodeJson({ generation });
      // oxlint-disable-next-line eslint/no-await-in-loop -- CAS loop retries only on contention
      if (await fence.compareExchange(FENCE_KEY, current, fenceBytes)) {
        return { generation, fenceBytes };
      }
    }
    throw internalError("connection fence contention");
  }

  private async fenceCurrent(owner: Owner): Promise<boolean> {
    const current = await owner.store.collection(FENCE_COLLECTION).get(FENCE_KEY);
    return sameBytes(current, owner.fenceBytes);
  }

  private async reloadAuthoritative(owner: Owner): Promise<void> {
    const collection = owner.store.collection(COLLECTION);
    const keys = await collection.list();
    const sessions: Record<string, ConnectionSession> = {};
    const nextRows = new Map<string, Uint8Array>();
    const now = this.options.now();
    for (const key of keys) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- single authoritative snapshot read
      const raw = await collection.get(key);
      if (raw === undefined) {
        continue;
      }
      const parsed = readJson(raw);
      if (
        !isSession(parsed) ||
        parsed.id !== key ||
        parsed.lastUsedAt > now ||
        now - parsed.lastUsedAt >= SESSION_TTL_MS
      ) {
        continue;
      }
      sessions[key] = parsed;
      nextRows.set(key, raw);
    }
    if (this.admission !== owner) {
      return;
    }
    const removedOrigins = Object.values(this.getState().sessions)
      .filter((s) => sessions[s.id] === undefined)
      .map((s) => s.origin.origin);
    this.rowBytes.clear();
    for (const [key, raw] of nextRows) {
      this.rowBytes.set(key, raw);
    }
    this.update((state) => ({ ...state, sessions }));
    for (const origin of removedOrigins) {
      this.invalidateOrigin(origin);
    }
    this.scheduleExpiry();
  }

  private async reload(): Promise<void> {
    try {
      const store = await this.options.openStore();
      this.checkOpening();
      const { generation, fenceBytes } = await this.claimFence(store);
      this.checkOpening();
      const collection = store.collection(COLLECTION);
      const keys = await collection.list();
      const sessions: Record<string, ConnectionSession> = {};
      const nextRows = new Map<string, Uint8Array>();
      for (const key of keys) {
        this.checkOpening();
        // oxlint-disable-next-line eslint/no-await-in-loop -- cancellation and purge share one writer
        const raw = await collection.get(key);
        if (raw === undefined) {
          continue;
        }
        const parsed = readJson(raw);
        const now = this.options.now();
        if (!isSession(parsed) || parsed.id !== key || parsed.lastUsedAt > now) {
          this.options.logger.warn("connection session skipped: malformed");
        } else if (now - parsed.lastUsedAt >= SESSION_TTL_MS) {
          this.checkOpening();
          // oxlint-disable-next-line eslint/no-await-in-loop -- only one delete may be in flight
          const currentFence = await store.collection(FENCE_COLLECTION).get(FENCE_KEY);
          if (!sameBytes(currentFence, fenceBytes)) {
            throw unauthorized("stale connection writer");
          }
          // oxlint-disable-next-line eslint/no-await-in-loop -- only one delete may be in flight
          await collection.compareExchange(key, raw, undefined);
        } else {
          sessions[key] = parsed;
          nextRows.set(key, raw);
        }
      }
      this.checkOpening();
      const finalFence = await store.collection(FENCE_COLLECTION).get(FENCE_KEY);
      if (!sameBytes(finalFence, fenceBytes)) {
        throw unauthorized("stale connection writer");
      }
      const owner: Owner = { kind: "ready", store, generation, fenceBytes };
      this.rowBytes.clear();
      for (const [key, raw] of nextRows) {
        this.rowBytes.set(key, raw);
      }
      this.unsubscribeSelection = this.options.onSelectedGroup(() => {
        if (this.admission !== owner) {
          return;
        }
        this.options.invalidateAll?.();
        for (const session of Object.values(this.getState().sessions)) {
          this.options.invalidate(session.origin.origin);
        }
        const nextGroup = this.options.selectedGroup();
        this.update((state) => {
          const { selectedGroup: _gone, ...rest } = state;
          return nextGroup === undefined ? rest : { ...rest, selectedGroup: nextGroup };
        });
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
      throw internalError("could not reload connections");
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
    this.isolated.clear();
    this.rowBytes.clear();
    for (const session of Object.values(this.getState().sessions)) {
      this.options.invalidate(session.origin.origin);
    }
    for (const waiter of this.waiters.values()) {
      waiter.reject(userRejectedRequest("the wallet was locked"));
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
      this.waiters.get(entry.id)?.reject(userRejectedRequest("the page navigated away"));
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
    const bound = await this.repointScopes(
      { [network]: { accounts: [], methods: [], notifications: [] } },
      group,
    );
    if (this.admission !== owner || !sameGroup(group, this.options.selectedGroup())) {
      throw unauthorized();
    }
    const scope = bound[network];
    if (scope === undefined || scope.accounts.length === 0) {
      return undefined;
    }
    return { group, addresses: scope.accounts.map(addressOf) };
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
    if (session === undefined || scope === undefined || !scope.methods.includes(method)) {
      throw unauthorized();
    }
    if (network === "nostr") {
      if (!sameIdentity(session.identity, this.identity) || scope.accounts.length === 0) {
        throw unauthorized();
      }
      return session;
    }
    if (
      isChainScope(network) &&
      (!sameGroup(session.group, this.options.selectedGroup()) || scope.accounts.length === 0)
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
      throw requestPending("too many pending connection requests");
    }
    const id = `conn-${[...this.options.random(8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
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
          waiter.reject(userRejectedRequest("the connection request expired"));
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
      throw new Error(`unknown connection request ${id}`);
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
      throw new Error(`unknown connection request ${id}`);
    }
    if (this.options.phishing.check(dappUrl(entry.origin)) === "blocked") {
      const blocked = unauthorized(PHISHING_BLOCKED_MESSAGE);
      this.dropPending(id);
      waiter.reject(blocked);
      throw blocked;
    }
    if (entry.kind === "network" && entry.network !== grant.network) {
      throw new Error(`connection request ${id} is for ${String(entry.network)}`);
    }
    return this.serial(async () => {
      const owner = this.requireOwner();
      const { scopes, group, identity, tronNetwork } = await this.prepareWrite(
        this.grantScopes(entry, grant),
      );
      if (
        entry.kind === "network" &&
        entry.network !== undefined &&
        !this.isEnabled(entry.network)
      ) {
        if (!(await this.fenceCurrent(owner))) {
          await this.reloadAuthoritative(owner);
          throw unauthorized("stale connection writer");
        }
        if (this.options.enableNetwork === undefined) {
          throw invalidParams(`${entry.network} is not an enabled EVM network`);
        }
        await this.options.enableNetwork(entry.network);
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
      const baseScopes: Record<string, ConnectionScope> = {};
      if (existing !== undefined) {
        for (const [net, scope] of Object.entries(existing.scopes)) {
          if (groupChanged && isChainScope(net)) {
            continue;
          }
          if (identityChanged && net === "nostr") {
            continue;
          }
          baseScopes[net] = scope;
        }
      }
      if (this.waiters.get(id) !== waiter) {
        throw unauthorized();
      }
      const now = this.options.now();
      if (now - entry.createdAt >= CONNECTION_REQUEST_TTL_MS) {
        this.rejectConnection(id);
        throw userRejectedRequest("the connection request expired");
      }
      const sessionGroup = group ?? existing?.group;
      const sessionIdentity = identity ?? existing?.identity;
      const sessionTronNetwork = tronNetwork ?? (groupChanged ? undefined : existing?.tronNetwork);
      /* A later grant (e.g. an added network) keeps policies for unchanged owners. */
      const nostrPolicy =
        grant.nostr?.policy ?? (identityChanged ? undefined : existing?.nostrPolicy);
      const lightningPolicy =
        grant.lightning?.policy ?? (groupChanged ? undefined : existing?.lightningPolicy);
      const session: ConnectionSession = {
        id: existing?.id ?? this.newSessionId(),
        origin: entry.origin,
        scopes: { ...baseScopes, ...scopes },
        currentNetwork:
          entry.activate === false && existing !== undefined
            ? existing.currentNetwork
            : grant.network === ""
              ? (Object.keys(scopes)[0] ?? existing?.currentNetwork ?? "")
              : grant.network,
        ...(sessionGroup === undefined ? {} : { group: sessionGroup }),
        ...(sessionIdentity === undefined ? {} : { identity: sessionIdentity }),
        ...(sessionTronNetwork === undefined ? {} : { tronNetwork: sessionTronNetwork }),
        ...(nostrPolicy === undefined ? {} : { nostrPolicy }),
        ...(lightningPolicy === undefined ? {} : { lightningPolicy }),
        createdAt: existing?.createdAt ?? now,
        lastUsedAt: now,
      };
      try {
        await this.persist(session, existing);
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
      throw new Error(`unknown connection request ${id}`);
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
        throw userRejectedRequest("no account group is selected");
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
        throw invalidParams("every scope must name an enabled eip155, solana or bip122 network");
      }
      const bound = await this.prepareWrite(
        this.repointScopes(
          Object.fromEntries(
            Object.entries(scopes).map(([network, scope]) => [network, { ...scope, accounts: [] }]),
          ),
          group,
        ),
      );
      if (Object.values(bound).some((scope) => scope.accounts.length === 0)) {
        throw internalError("an account could not be derived for a granted network");
      }
      this.requireOwner();
      const origin = await this.prepareWrite(settle(bound));
      const existing = this.session(origin.origin);
      const now = this.options.now();
      const session: ConnectionSession = {
        id: existing?.id ?? this.newSessionId(),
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
        (grant !== undefined && grant.scopes !== session.scopes)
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
      if (!(await this.fenceCurrent(owner))) {
        await this.reloadAuthoritative(owner);
        throw unauthorized("stale connection writer");
      }
    });
  }

  private remove(id: string): void {
    this.rowBytes.delete(id);
    this.update((state) => {
      const { [id]: _gone, ...sessions } = state.sessions;
      return { ...state, sessions };
    });
  }

  private async erase(id: string, expectedOverride?: Uint8Array): Promise<void> {
    const owner = this.requireOwner();
    let currentFence: boolean;
    try {
      currentFence = await this.fenceCurrent(owner);
    } catch {
      throw internalError("could not delete the connection");
    }
    if (!currentFence) {
      await this.reloadAuthoritative(owner);
      throw unauthorized("stale connection writer");
    }
    const expected = expectedOverride ?? this.rowBytes.get(id);
    if (expected !== undefined) {
      let deleted: boolean;
      try {
        deleted = await owner.store.collection(COLLECTION).compareExchange(id, expected, undefined);
      } catch {
        throw internalError("could not delete the connection");
      }
      if (!deleted) {
        await this.reloadAuthoritative(owner);
        throw unauthorized("stale connection writer");
      }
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
      this.options.logger.warn("connection expiry cleanup failed", error);
    }
  }

  /** The active Nostr identity — `undefined` until the host picks one. */
  activeIdentity(): NostrKeyRef | undefined {
    return this.identity;
  }

  /** The origin's persisted Nostr policy — `undefined` until it is nostr-authorized. */
  nostrPolicy(origin: string): NostrPolicy | undefined {
    return this.session(origin)?.nostrPolicy;
  }

  /** The origin's persisted Lightning policy — `undefined` until it is lightning-authorized. */
  lightningPolicy(origin: string): LightningPolicy | undefined {
    return this.session(origin)?.lightningPolicy;
  }

  private async bitcoinScope(group: AccountGroup, network: string): Promise<ConnectionScope> {
    const addresses = await Promise.all(
      BITCOIN_PURPOSES.map(async (purpose) => this.options.bitcoinAddress(group, network, purpose)),
    );
    return {
      accounts: addresses.map((address) => caip10(network, address)),
      methods: BITCOIN_METHODS,
      notifications: ["change"],
    };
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
      this.identity = ref;
      this.update((state) => {
        const { activeIdentity: _gone, ...rest } = state;
        return ref === undefined ? rest : { ...rest, activeIdentity: ref };
      });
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

  /**
   * A session's scopes re-computed for `target`: EVM and Solana scope accounts are the group's
   * address, `bip122` its two purpose addresses, `lightning` its `spark:` ref; `nostr` is the
   * identity's and passes through. `target` undefined or a failed derivation → empty accounts.
   */
  private async repointScopes(
    scopes: Readonly<Record<string, ConnectionScope>>,
    target: AccountGroup | undefined,
  ): Promise<Record<string, ConnectionScope>> {
    const entries = await Promise.all(
      Object.entries(scopes).map(async ([network, scope]): Promise<[string, ConnectionScope]> => {
        if (network === "nostr") {
          return [network, scope];
        }
        if (target === undefined) {
          return [network, { ...scope, accounts: [] }];
        }
        try {
          if (network === "lightning") {
            return [
              network,
              { ...scope, accounts: [`spark:${target.walletId}:${String(target.groupIndex)}`] },
            ];
          }
          if (network.startsWith("bip122:")) {
            const bound = await this.bitcoinScope(target, network);
            return [network, { ...scope, accounts: bound.accounts }];
          }
          if (network.startsWith("solana:")) {
            const address = await this.options.solanaAddress(target, network);
            return [network, { ...scope, accounts: [caip10(network, address)] }];
          }
          if (network.startsWith("tron:")) {
            const address = await this.options.tronAddress(target, network);
            return [network, { ...scope, accounts: [caip10(network, address)] }];
          }
          if (network.startsWith("eip155:")) {
            const address = await this.options.evmAddress(target, network);
            return [network, { ...scope, accounts: [caip10(network, address.toLowerCase())] }];
          }
          return [network, scope];
        } catch (error) {
          this.options.logger.warn("connection account unavailable in the new group", error);
          return [network, { ...scope, accounts: [] }];
        }
      }),
    );
    return Object.fromEntries(entries);
  }

  private async buildPreview(entry: PendingConnection): Promise<ConnectionPreview> {
    const scopes: Record<string, ConnectionPreviewScope> = {};
    const base = {
      id: entry.id,
      origin: entry.origin,
      kind: entry.kind,
      namespace: entry.namespace,
      risk: entry.risk,
      selectedAccounts: [],
      selectedNetworks: [],
    };
    if (entry.namespace === "nostr") {
      const identity = this.activeIdentity();
      if (identity === undefined) {
        throw userRejectedRequest("no nostr identity is selected");
      }
      const rawPubkey = await this.options.nostrPubkey(identity);
      const pubkey = rawPubkey.toLowerCase();
      scopes["nostr"] = makePreviewScope([`nostr:${pubkey}`], NOSTR_METHODS, []);
      return { ...base, scopes, availableNetworks: ["nostr"], identity };
    }
    const group = this.options.selectedGroup();
    if (group === undefined) {
      throw new Error("no account group is selected");
    }
    if (entry.namespace === "lightning") {
      scopes["lightning"] = makePreviewScope(
        [`spark:${group.walletId}:${String(group.groupIndex)}`],
        LIGHTNING_METHODS,
        [],
      );
      return { ...base, scopes, availableNetworks: ["lightning"], group };
    }
    const enabled = this.options.enabledNetworks();
    if (entry.namespace === "solana") {
      const networks = enabled.filter(
        (n) => n.startsWith("solana:") && (entry.network === undefined || n === entry.network),
      );
      for (const network of networks) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- deterministic scope ordering
        const address = await this.options.solanaAddress(group, network);
        scopes[network] = makePreviewScope([caip10(network, address)], SOLANA_METHODS, ["change"]);
      }
      return { ...base, scopes, availableNetworks: networks, group };
    }
    if (entry.namespace === "tron") {
      const networks = enabled.filter(
        (n) => n.startsWith("tron:") && (entry.network === undefined || n === entry.network),
      );
      for (const network of networks) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- deterministic scope ordering
        const address = await this.options.tronAddress(group, network);
        scopes[network] = makePreviewScope(
          [caip10(network, address)],
          TRON_METHODS,
          TRON_NOTIFICATIONS,
        );
      }
      return { ...base, scopes, availableNetworks: networks, group };
    }
    if (entry.namespace === "bip122") {
      const networks = enabled.filter(
        (n) => n.startsWith("bip122:") && (entry.network === undefined || n === entry.network),
      );
      for (const network of networks) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- deterministic scope ordering
        const scope = await this.bitcoinScope(group, network);
        scopes[network] = makePreviewScope(scope.accounts, scope.methods, scope.notifications);
      }
      return { ...base, scopes, availableNetworks: networks, group };
    }
    const networks =
      entry.kind === "network" && entry.network !== undefined
        ? this.canEnableNetwork(entry.network) && evmChainId(entry.network) !== undefined
          ? [entry.network]
          : []
        : enabled.filter(
            (n) =>
              evmChainId(n) !== undefined && (entry.network === undefined || n === entry.network),
          );
    for (const network of networks) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- deterministic scope ordering
      const rawAddress = await this.options.evmAddress(group, network);
      const address = rawAddress.toLowerCase();
      scopes[network] = makePreviewScope(
        [caip10(network, address)],
        SESSION_METHODS,
        SESSION_NOTIFICATIONS,
      );
    }
    return { ...base, scopes, availableNetworks: networks, group };
  }

  /**
   * The scopes a grant produces, validated strictly against a fresh preview built at write-queue
   * turn so no unpreviewed network or foreign account can be persisted.
   */
  private async grantScopes(
    entry: PendingConnection,
    grant: ConnectionGrant,
  ): Promise<{
    readonly scopes: Record<string, ConnectionScope>;
    readonly group?: AccountGroup;
    readonly identity?: NostrKeyRef;
    readonly tronNetwork?: string;
  }> {
    const preview = await this.buildPreview(entry);
    const matchAccount = (network: string, raw: string): string => {
      const scope = preview.scopes[network];
      if (scope === undefined) {
        throw invalidParams(`${network} is not in the connection request`);
      }
      const evm = network.startsWith("eip155:");
      const candidate = evm ? raw.toLowerCase() : raw;
      const prefixed = candidate.startsWith(`${network}:`) ? candidate : caip10(network, candidate);
      const found = scope.availableAccounts.find((a) => (evm ? a.toLowerCase() : a) === prefixed);
      if (found === undefined) {
        throw invalidParams("only previewed accounts can be granted");
      }
      return found;
    };

    if (entry.namespace === "nostr") {
      if (grant.nostr === undefined) {
        throw invalidParams("a nostr connection needs the identity's pubkey and policy");
      }
      const available = preview.scopes["nostr"]?.availableAccounts[0];
      if (available === undefined || `nostr:${grant.nostr.pubkey.toLowerCase()}` !== available) {
        throw invalidParams("only the active identity can be granted");
      }
      if (grant.scopes !== undefined) {
        const keys = Object.keys(grant.scopes);
        if (
          keys.length !== 1 ||
          keys[0] !== "nostr" ||
          (grant.scopes["nostr"]?.length ?? 0) === 0
        ) {
          throw invalidParams("invalid nostr scope selection");
        }
        for (const account of grant.scopes["nostr"] ?? []) {
          matchAccount("nostr", account);
        }
      }
      return {
        scopes: {
          nostr: { accounts: [available], methods: NOSTR_METHODS, notifications: [] },
        },
        ...(preview.identity === undefined ? {} : { identity: preview.identity }),
      };
    }

    if (entry.namespace === "lightning") {
      if (grant.lightning === undefined) {
        throw invalidParams("a lightning connection needs the origin's policy");
      }
      const available = preview.scopes["lightning"]?.availableAccounts[0];
      if (available === undefined) {
        throw invalidParams("no lightning account is available");
      }
      if (grant.scopes !== undefined) {
        const keys = Object.keys(grant.scopes);
        if (
          keys.length !== 1 ||
          keys[0] !== "lightning" ||
          (grant.scopes["lightning"]?.length ?? 0) === 0
        ) {
          throw invalidParams("invalid lightning scope selection");
        }
        for (const account of grant.scopes["lightning"] ?? []) {
          matchAccount("lightning", account);
        }
      }
      return {
        scopes: {
          lightning: { accounts: [available], methods: LIGHTNING_METHODS, notifications: [] },
        },
        ...(preview.group === undefined ? {} : { group: preview.group }),
      };
    }

    const scopes: Record<string, ConnectionScope> = {};
    if (grant.scopes !== undefined) {
      const selectedNetworks = Object.keys(grant.scopes);
      if (selectedNetworks.length === 0) {
        throw invalidParams("at least one network scope must be selected");
      }
      for (const network of selectedNetworks) {
        const offered = preview.scopes[network];
        const chosen = grant.scopes[network];
        if (offered === undefined || chosen === undefined || chosen.length === 0) {
          throw invalidParams(`${network} must select at least one previewed account`);
        }
        if (entry.kind === "network" && network !== entry.network) {
          throw invalidParams(`connection request ${entry.id} is for ${String(entry.network)}`);
        }
        scopes[network] = {
          accounts: dedupe(chosen.map((account) => matchAccount(network, account))),
          methods: offered.methods,
          notifications: offered.notifications,
        };
      }
      if (grant.network !== "" && scopes[grant.network] === undefined) {
        throw invalidParams(`${grant.network} is not in the selected scopes`);
      }
      const tronNetwork =
        entry.namespace === "tron"
          ? grant.network === ""
            ? selectedNetworks[0]
            : grant.network
          : undefined;
      return {
        scopes,
        ...(preview.group === undefined ? {} : { group: preview.group }),
        ...(tronNetwork === undefined ? {} : { tronNetwork }),
      };
    }

    const selectedNetworks = dedupe(
      grant.networks ?? (grant.network === "" ? [] : [grant.network]),
    );
    if (selectedNetworks.length === 0) {
      throw invalidParams("at least one enabled network must be selected");
    }
    if (grant.accounts.length === 0) {
      throw invalidParams("at least one previewed account must be selected");
    }
    for (const network of selectedNetworks) {
      const offered = preview.scopes[network];
      if (offered === undefined) {
        throw invalidParams(`${network} is not an enabled ${entry.namespace} network`);
      }
      if (entry.kind === "network" && network !== entry.network) {
        throw invalidParams(`connection request ${entry.id} is for ${String(entry.network)}`);
      }
      const matched =
        selectedNetworks.length === 1
          ? grant.accounts.map((account) => matchAccount(network, account))
          : grant.accounts.filter((account) => {
              const evm = network.startsWith("eip155:");
              const candidate = evm ? account.toLowerCase() : account;
              const prefixed = candidate.startsWith(`${network}:`)
                ? candidate
                : caip10(network, candidate);
              return offered.availableAccounts.some(
                (a) => (evm ? a.toLowerCase() : a) === prefixed,
              );
            });
      if (matched.length === 0) {
        throw invalidParams(`no previewed account selected for ${network}`);
      }
      scopes[network] = {
        accounts: dedupe(matched.map((account) => matchAccount(network, account))),
        methods: offered.methods,
        notifications: offered.notifications,
      };
    }
    const tronNetwork =
      entry.namespace === "tron"
        ? grant.network !== "" && scopes[grant.network] !== undefined
          ? grant.network
          : selectedNetworks[0]
        : undefined;
    return {
      scopes,
      ...(preview.group === undefined ? {} : { group: preview.group }),
      ...(tronNetwork === undefined ? {} : { tronNetwork }),
    };
  }

  private newSessionId(): string {
    return `session-${[...this.options.random(8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  private dropPending(id: string): void {
    this.expiries.get(id)?.();
    this.expiries.delete(id);
    this.waiters.delete(id);
    this.update((s) => {
      const { [id]: _gone, ...pending } = s.pending;
      return { ...s, pending };
    });
  }

  private async persist(
    session: ConnectionSession,
    previous: ConnectionSession | undefined,
  ): Promise<void> {
    const { origin } = session.origin;
    const check = (): Owner => {
      if (
        this.isolated.has(origin) ||
        (previous !== undefined && this.session(origin) !== previous)
      ) {
        throw unauthorized();
      }
      return this.requireOwner();
    };
    const owner = check();
    let currentFence: boolean;
    try {
      currentFence = await this.fenceCurrent(owner);
    } catch {
      throw internalError("could not save the connection");
    }
    if (!currentFence) {
      await this.reloadAuthoritative(owner);
      throw unauthorized("stale connection writer");
    }
    const expected = previous === undefined ? undefined : this.rowBytes.get(previous.id);
    if (previous !== undefined && expected === undefined) {
      await this.reloadAuthoritative(owner);
      throw unauthorized("stale connection writer");
    }
    const nextBytes = encodeJson(session);
    this.writing = session;
    let swapped: boolean;
    try {
      swapped = await owner.store
        .collection(COLLECTION)
        .compareExchange(session.id, expected, nextBytes);
    } catch {
      throw internalError("could not save the connection");
    } finally {
      this.writing = undefined;
    }
    if (!swapped) {
      await this.reloadAuthoritative(owner);
      throw unauthorized("stale connection writer");
    }
    if (previous === undefined) {
      let stillCurrent: boolean;
      try {
        stillCurrent = await this.fenceCurrent(owner);
      } catch {
        throw internalError("could not save the connection");
      }
      if (!stillCurrent) {
        await owner.store
          .collection(COLLECTION)
          .compareExchange(session.id, nextBytes, undefined)
          .catch(() => undefined);
        await this.reloadAuthoritative(owner);
        throw unauthorized("stale connection writer");
      }
    }
    check();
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

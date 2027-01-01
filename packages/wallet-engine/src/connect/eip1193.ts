import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as z from "zod/mini";

/**
 * Platform-neutral EIP-1193 provider logic: it knows nothing about WebViews. The host hands it a
 * page's origin (computed from the WebView's top-level URL, never from the page) and a JSON-RPC
 * call; signing goes through the request pipeline and waits for the host's approval by id.
 */
import type { SignRequest } from "@qntx/wallet-chains";

import { EVM_RPC_METHODS, logsFilterViolation } from "../gateway/contract/rpc.ts";
import type { NetworkController } from "../networks/controller.ts";
import type { RequestController } from "../requests/controller.ts";
import { dappUrl } from "../requests/types.ts";
import type { MiniAppOrigin, WalletConnectOrigin } from "../requests/types.ts";
import { readJson } from "../store/json.ts";
import type {
  AccountRef,
  BatchRecord,
  DelegationStatus,
  TrackedTransaction,
} from "../transactions/route.ts";
import { EVM_BATCH_LIMIT } from "../transactions/route.ts";
import type {
  AccountGroup,
  ConnectionController,
  ConnectionOrigin,
  ConnectionSession,
  ConnectionState,
} from "./controller.ts";
import { encodeJson, evmChainId, evmSession, sameGroup, useSession } from "./controller.ts";
import {
  ProviderError,
  REFUSED_EVM_METHODS,
  internalError,
  invalidParams,
  limitExceeded,
  toProviderError,
  unauthorized,
  unrecognizedChain,
  unsupportedMethod,
} from "./errors.ts";
import { operationStores } from "./operations.ts";
import { SessionEvents, byOrigin } from "./subscription.ts";

type AccountSignRequest = SignRequest & { readonly account: AccountRef };

const name = z.string().check(z.minLength(1));
const chainRequest = z.object({
  chainId: z.string().check(z.regex(/^0x[1-9a-f][0-9a-f]*$/i)),
  chainName: name,
  nativeCurrency: z.object({
    name,
    symbol: z.string().check(z.minLength(2), z.maxLength(6)),
    decimals: z.literal(18),
  }),
  rpcUrls: z.array(z.string()).check(z.minLength(1)),
});
const capabilities = z.optional(z.record(z.string(), z.unknown()));
const quantity = z.string().check(z.regex(/^0x[0-9a-fA-F]+$/));
const evmAddress = z.string().check(z.regex(/^0x[0-9a-fA-F]{40}$/));
const optionalChain = z.optional(z.union([z.string(), z.int()]));
const watchRequest = z.object({
  type: z.literal("ERC20"),
  options: z.object({
    address: evmAddress,
    symbol: z.optional(z.string()),
    chainId: optionalChain,
  }),
});
const callData = z.optional(z.string().check(z.regex(/^0x(?:[0-9a-fA-F]{2})*$/)));
const transactionRequest = z.object({
  from: z.optional(z.string()),
  to: z.optional(z.string()),
  chainId: optionalChain,
  gas: z.optional(quantity),
  value: z.optional(quantity),
  data: callData,
  input: callData,
});
const callRequest = z.object({
  version: z.literal("2.0.0"),
  chainId: quantity,
  from: z.optional(z.string()),
  atomicRequired: z.boolean(),
  id: z.optional(z.string().check(z.minLength(1), z.maxLength(4096))),
  capabilities,
  calls: z
    .array(
      z.object({
        to: evmAddress,
        value: z.optional(quantity),
        data: callData,
        capabilities,
      }),
    )
    .check(z.minLength(1)),
});
const bundle = z.object({
  network: z.string(),
  owner: z.string(),
  expected: z.int(),
  txIds: z.array(z.string()),
  hashes: z.array(z.nullable(z.string())),
});
const ownerOf = (group: AccountGroup, address: string) =>
  JSON.stringify([group.walletId, group.groupIndex, address.toLowerCase()]);

export type Eip1193Request = {
  readonly method: string;
  readonly params?: unknown;
  /**
   * The CAIP-2 network the call targets — a WalletConnect request names it; the in-app-browser
   * bridge never sets it (the page has no say), so its calls use the session's current network.
   */
  readonly network?: string;
};

export type Eip1193Event =
  | { readonly name: "connect"; readonly origin: string; readonly chainId: string }
  | {
      readonly name: "accountsChanged";
      readonly origin: string;
      readonly accounts: ReadonlyArray<string>;
    }
  | { readonly name: "chainChanged"; readonly origin: string; readonly chainId: string }
  | { readonly name: "disconnect"; readonly origin: string };

export type Eip1193HandlerOptions = {
  readonly connections: ConnectionController;
  readonly requests: RequestController;
  readonly networks: NetworkController;
  /** The network an unconnected page sees. */
  readonly defaultNetwork: () => string;
  /** Whether a token is already in the built-in table or the user's custom tokens. */
  readonly isTracked: (network: string, address: string) => boolean;
  /** The account's EIP-7702 delegation state on `network`. */
  readonly delegationState: (account: AccountRef, network: string) => Promise<DelegationStatus>;
  /** `wallet_sendCalls` bundles, keyed by their id. */
  readonly batches: {
    readonly record: (record: BatchRecord) => Promise<void>;
    readonly get: (origin: string, id: string) => BatchRecord | undefined;
  };
  /** A tracked transaction by id — `wallet_getCallsStatus` aggregates them. */
  readonly txById: (id: string) => TrackedTransaction | undefined;
  /** The host shows a bundle's status page; `wallet_showCallsStatus` is the trigger. */
  readonly showCallsStatus: (request: {
    readonly origin: string;
    readonly txIds: ReadonlyArray<string>;
  }) => void;
  readonly now: () => number;
  readonly random: (length: number) => Uint8Array;
};

const READ_ONLY: ReadonlySet<string> = new Set(
  EVM_RPC_METHODS.filter((m) => m !== "eth_sendRawTransaction" && m !== "eth_chainId"),
);

/** The RPC of a network never comes from a page: only the user can enable one. */
const chainNotEnabled = (): ProviderError =>
  unrecognizedChain("enable the network in the wallet first");

const hexChainId = (network: string): string => `0x${(evmChainId(network) ?? 0).toString(16)}`;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const paramList = (params: unknown): ReadonlyArray<unknown> => {
  if (params === undefined) {
    return [];
  }
  if (!Array.isArray(params)) {
    throw invalidParams("params must be an array");
  }
  return params;
};

const textBytes = (value: unknown): Uint8Array => {
  if (typeof value !== "string") {
    throw invalidParams("message must be a string");
  }
  if (/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    return hexToBytes(value.slice(2));
  }
  return new TextEncoder().encode(value);
};

export class Eip1193Handler {
  private readonly options: Eip1193HandlerOptions;
  private readonly events: SessionEvents<Eip1193Event>;
  private readonly activeBundles = new Set<string>();

  constructor(options: Eip1193HandlerOptions) {
    this.options = options;
    this.events = new SessionEvents(options.connections, diffSessions);
  }

  /** Events for the host to forward to pages; derived from changes to the sessions. */
  subscribe(listener: (event: Eip1193Event) => void): () => void {
    return this.events.subscribe(listener);
  }

  async handle(
    origin: string | WalletConnectOrigin | MiniAppOrigin,
    request: Eip1193Request,
  ): Promise<unknown> {
    const { connections } = this.options;
    const caller = connections.checkOrigin(origin);
    const { method } = request;
    const use = async <T>(op: () => Promise<T> | T) => useSession(connections, caller.origin, op);
    if (method === "wallet_watchAsset") {
      return use(async () => this.watchAsset(caller, request.network, request.params));
    }
    const params = paramList(request.params);
    if (REFUSED_EVM_METHODS.has(method)) {
      throw unsupportedMethod(method);
    }
    switch (method) {
      case "eth_accounts":
      case "wallet_getPermissions": {
        const result =
          method === "eth_accounts" ? this.accounts(caller.origin) : this.permissions(caller);
        return result.length === 0 ? result : use(() => result);
      }
      case "eth_chainId":
        return hexChainId(this.network(caller.origin));
      case "eth_requestAccounts":
        return this.requestAccounts(caller);
      case "wallet_requestPermissions":
        await this.requestAccounts(caller);
        return this.permissions(caller);
      case "wallet_revokePermissions":
        await connections.revoke(caller.origin);
        return null;
      case "wallet_switchEthereumChain":
        return this.switchChain(caller, params[0]);
      case "wallet_addEthereumChain":
        return this.addChain(caller, params[0]);
      case "personal_sign":
      case "eth_signTypedData_v4":
      case "eth_sendTransaction":
        return use(async () =>
          this.sign(caller, this.signingSession(caller, method, request.network), method, params),
        );
      case "wallet_getCapabilities":
        return use(async () => this.getCapabilities(caller.origin, params));
      case "wallet_sendCalls":
        return use(async () => this.sendCalls(caller, request.network, params));
      case "wallet_getCallsStatus":
        return this.callsStatus(caller.origin, params, false);
      case "wallet_showCallsStatus":
        return use(async () => this.callsStatus(caller.origin, params, true));
      default:
        break;
    }
    if (method === "eth_getLogs") {
      const violation = logsFilterViolation(params);
      if (violation !== undefined) {
        throw limitExceeded(violation);
      }
    }
    if (READ_ONLY.has(method)) {
      return this.read(this.network(caller.origin), method, params);
    }
    throw new ProviderError(-32601, `${method} does not exist`);
  }

  private network(origin: string): string {
    return (
      evmSession(this.options.connections.session(origin))?.currentNetwork ??
      this.options.defaultNetwork()
    );
  }

  private accounts(origin: string): ReadonlyArray<string> {
    return this.activeGrant(origin)?.addresses ?? [];
  }

  private async requestAccounts(caller: ConnectionOrigin): Promise<ReadonlyArray<string>> {
    const { connections } = this.options;
    const accounts = this.accounts(caller.origin);
    if (accounts.length > 0) {
      return useSession(connections, caller.origin, () => accounts);
    }
    await connections.request(caller, { kind: "connect" });
    return this.accounts(caller.origin);
  }

  private permissions(caller: ConnectionOrigin): ReadonlyArray<unknown> {
    const accounts = this.accounts(caller.origin);
    if (accounts.length === 0) {
      return [];
    }
    return [
      {
        parentCapability: "eth_accounts",
        invoker: dappUrl(caller),
        caveats: [{ type: "restrictReturnedAccounts", value: accounts }],
      },
    ];
  }

  private async switchChain(caller: ConnectionOrigin, arg: unknown): Promise<unknown> {
    const { origin } = caller;
    const { connections } = this.options;
    const { data: chainId } = quantity.safeParse(isObject(arg) ? arg["chainId"] : undefined);
    if (chainId === undefined) {
      throw invalidParams("chainId must be a 0x quantity");
    }
    const network = `eip155:${Number.parseInt(chainId, 16)}`;
    if (!connections.isEnabled(network)) {
      throw chainNotEnabled();
    }
    const session = this.requiredSession(origin);
    if (session.scopes[network] === undefined) {
      await connections.request(caller, { kind: "network", network });
    } else if (session.currentNetwork === network) {
      await connections.touch(session);
    } else {
      await connections.setCurrentNetwork(origin, network, session);
    }
    return null;
  }

  /**
   * EIP-3085. The chain must already be a network the wallet enables; the page's `rpcUrls` are
   * validated for shape and never read or used — custom endpoints are the user's setting.
   */
  private async addChain(caller: ConnectionOrigin, arg: unknown): Promise<unknown> {
    const { origin } = caller;
    const { connections } = this.options;
    const { data } = chainRequest.safeParse(arg);
    if (!data) {
      throw invalidParams("invalid wallet_addEthereumChain parameters");
    }
    const { chainId } = data;
    const network = `eip155:${Number.parseInt(chainId, 16)}`;
    const enabled = connections.isEnabled(network);
    if (!enabled && !connections.canEnableNetwork(network)) {
      throw chainNotEnabled();
    }
    const session = this.activeGrant(origin)?.session;
    if (!enabled && session === undefined) {
      throw unauthorized();
    }
    if (session !== undefined && (!enabled || session.scopes[network] === undefined)) {
      await connections.request(caller, { kind: "network", network, activate: false });
    }
    return null;
  }

  /** EIP-747 (ERC-20 only): `symbol`, `decimals` and `image` from the page are never used. */
  private async watchAsset(
    caller: ConnectionOrigin,
    network: string | undefined,
    arg: unknown,
  ): Promise<boolean> {
    const { requests } = this.options;
    const session = this.signingSession(caller, "wallet_watchAsset", network);
    const { data } = watchRequest.safeParse(arg);
    if (!data) {
      throw invalidParams("invalid wallet_watchAsset parameters");
    }
    const { address, chainId, symbol } = data.options;
    if (chainId !== undefined && Number(chainId) !== evmChainId(session.currentNetwork)) {
      throw invalidParams("options.chainId does not match the session network");
    }
    if (this.options.isTracked(session.currentNetwork, address)) {
      return true;
    }
    const binding = this.authorizedAccount(session, undefined);
    try {
      const pending = await requests.prepare({
        method: "watch-asset",
        origin: caller,
        account: this.accountFor(binding.group),
        network: session.currentNetwork,
        address,
        ...(symbol === undefined ? {} : { symbol }),
      });
      await requests.outcome(pending.id);
      return true;
    } catch (error) {
      throw toProviderError(error);
    }
  }

  /** The address the page named, checked against the session binding on its current network. */
  private authorizedAccount(
    session: ConnectionSession,
    address: unknown,
  ): { readonly group: AccountGroup; readonly address: string } {
    const binding = this.options.connections.sessionAccounts(
      session.origin.origin,
      session.currentNetwork,
    );
    const wanted =
      typeof address === "string" ? address.toLowerCase() : binding?.addresses[0]?.toLowerCase();
    if (
      binding === undefined ||
      wanted === undefined ||
      !binding.addresses.some((a) => a.toLowerCase() === wanted)
    ) {
      throw unauthorized("account not authorized");
    }
    return { group: binding.group, address: wanted };
  }

  /** Direct sends and sequential calls share the same EIP-1559 placeholders. */
  private transaction(
    network: string,
    account: AccountRef,
    {
      to,
      gas = "0x0",
      value = "0x0",
      input,
      data = input ?? "0x",
      chainId,
    }: z.infer<typeof transactionRequest>,
  ): AccountSignRequest {
    const target = evmChainId(network);
    if (target === undefined) {
      throw internalError("session network is not an EVM network");
    }
    if (chainId !== undefined && Number(chainId) !== target) {
      throw invalidParams("transaction chainId does not match the session network");
    }
    return {
      kind: "evm.transaction",
      network,
      account,
      tx: {
        type: "eip1559",
        chainId: target,
        nonce: 0,
        gas,
        value,
        data,
        ...(to === undefined ? {} : { to }),
        accessList: [],
        maxFeePerGas: "0x0",
        maxPriorityFeePerGas: "0x0",
      },
    };
  }

  /**
   * The session authorized for `method` on the request's target network (`network` overrides the
   * session's current one for a WalletConnect call); the returned session's `currentNetwork` is the
   * target so every downstream use — the account binding, the chainId checks — hits it.
   */
  private signingSession(
    caller: ConnectionOrigin,
    method: string,
    network?: string,
  ): ConnectionSession {
    const { connections } = this.options;
    const session = connections.session(caller.origin);
    if (session === undefined) {
      throw unauthorized();
    }
    const target = network ?? session.currentNetwork;
    const authorized = connections.authorize(caller.origin, target, method);
    return authorized.currentNetwork === target
      ? authorized
      : { ...authorized, currentNetwork: target };
  }

  private async sign(
    caller: ConnectionOrigin,
    session: ConnectionSession,
    method: "personal_sign" | "eth_signTypedData_v4" | "eth_sendTransaction",
    [first, second]: ReadonlyArray<unknown>,
  ): Promise<string> {
    const { requests } = this.options;
    const { currentNetwork: network } = session;
    const accountFor = (address: unknown) =>
      this.accountFor(this.authorizedAccount(session, address).group);
    let request: AccountSignRequest;
    if (method === "eth_sendTransaction") {
      const { data: tx } = transactionRequest.safeParse(first);
      if (!tx) {
        throw invalidParams("invalid transaction");
      }
      request = this.transaction(network, accountFor(tx.from), tx);
    } else if (method === "personal_sign") {
      request = {
        kind: "evm.personal-message",
        network,
        account: accountFor(second),
        message: textBytes(first),
      };
    } else {
      request = {
        kind: "evm.typed-data",
        network,
        account: accountFor(first),
        typedData: typeof second === "string" ? second : JSON.stringify(second),
      };
    }
    try {
      const pending = await requests.prepare({
        method: "evm-sign",
        origin: caller,
        account: request.account,
        network,
        request,
      });
      const result = await requests.outcome(pending.id);
      if ("signature" in result && result.signature instanceof Uint8Array) {
        return `0x${bytesToHex(result.signature)}`;
      }
      if (!("hash" in result) || typeof result.hash !== "string") {
        throw internalError("the transaction has no hash");
      }
      return result.hash;
    } catch (error) {
      throw toProviderError(error);
    }
  }

  private activeGrant(origin: string) {
    const { connections } = this.options;
    const session = evmSession(connections.session(origin));
    if (session === undefined) {
      return undefined;
    }
    const binding = connections.sessionAccounts(origin, session.currentNetwork);
    return binding === undefined ? undefined : { session, addresses: binding.addresses };
  }

  private requiredSession(origin: string): ConnectionSession {
    const session = this.activeGrant(origin)?.session;
    if (session === undefined) {
      throw unauthorized();
    }
    return session;
  }

  private accountFor(group: AccountGroup) {
    return { kind: "hd", ...group, template: "evm.bip44" } as const;
  }

  /**
   * EIP-5792 `wallet_getCapabilities`: `atomic` per chain the page asks about or its session
   * covers.
   */
  private async getCapabilities(
    origin: string,
    params: ReadonlyArray<unknown>,
  ): Promise<Record<string, unknown>> {
    const session = this.requiredSession(origin);
    const [address0, asked] = params;
    const { group } = this.authorizedAccount(session, address0);
    const { data, success } = z.optional(z.array(quantity)).safeParse(asked);
    if (!success) {
      throw invalidParams("invalid chainIds");
    }
    const networks =
      data?.map((c) => `eip155:${Number(c)}`) ??
      Object.keys(session.scopes).filter((s) => s.startsWith("eip155:"));
    const account = this.accountFor(group);
    const out: Record<string, unknown> = {};
    await Promise.all(
      networks.map(async (network) => {
        let status = "unsupported";
        try {
          if (evmChainId(network) !== undefined && this.options.connections.isEnabled(network)) {
            const s = await this.options.delegationState(account, network);
            status =
              s.supported && s.state === "ours"
                ? "supported"
                : s.supported && s.state === "none"
                  ? "ready"
                  : "unsupported";
          }
        } catch {
          /* a failed read is unsupported */
        }
        out[hexChainId(network)] = { atomic: { status } };
      }),
    );
    return out;
  }

  /** `wallet_sendCalls` (EIP-5792 v2.0.0): atomic batch, sequential fallback or 5760. */
  private async sendCalls(
    caller: ConnectionOrigin,
    network: string | undefined,
    params: ReadonlyArray<unknown>,
  ): Promise<unknown> {
    const session = this.signingSession(caller, "wallet_sendCalls", network);
    const { data: arg } = callRequest.safeParse(params[0]);
    if (!arg) {
      throw invalidParams("invalid wallet_sendCalls parameters");
    }
    if (Number(arg.chainId) !== evmChainId(session.currentNetwork)) {
      throw new ProviderError(5710, "transaction chainId does not match the session network");
    }
    const { group, address } = this.authorizedAccount(session, arg.from);
    const account = this.accountFor(group);
    const { calls, atomicRequired, id = `0x${bytesToHex(this.options.random(32))}` } = arg;
    if (calls.length > EVM_BATCH_LIMIT) {
      throw new ProviderError(5740, `a batch allows at most ${EVM_BATCH_LIMIT} calls`);
    }
    for (const entry of [arg, ...calls]) {
      for (const value of Object.values(entry.capabilities ?? {})) {
        if (!isObject(value) || value["optional"] !== true) {
          throw new ProviderError(5700, "unsupported capability");
        }
      }
    }
    const { origin } = caller;
    const { currentNetwork } = session;
    const { connections, batches } = this.options;
    const collection = await this.bundles();
    const key = JSON.stringify([origin, id]);
    const duplicate = new ProviderError(5720, "bundle id already used");
    if (batches.get(origin, id)?.origin === origin || (await collection.get(key)) !== undefined) {
      throw duplicate;
    }
    const status =
      calls.length > 1 ? await this.options.delegationState(account, currentNetwork) : undefined;
    const atomic =
      !status ||
      status.state === "ours" ||
      (status.supported && status.state === "none" && atomicRequired);
    if (!atomic && atomicRequired) {
      throw new ProviderError(5760, "unsupported atomicity");
    }
    const expected = atomic ? 1 : calls.length;
    const txIds: string[] = [];
    const hashes: Array<string | undefined> = [];
    const reservation = {
      network: currentNetwork,
      owner: ownerOf(group, address),
      expected,
      txIds,
      hashes,
    };
    let previous = encodeJson(reservation);
    if (!(await collection.compareExchange(key, undefined, previous))) {
      throw duplicate;
    }
    this.activeBundles.add(key);
    try {
      // Never admit the next approval until the preceding broadcast is durable.
      for (const call of calls) {
        try {
          if (
            connections.authorize(origin, currentNetwork, "wallet_sendCalls").scopes !==
            session.scopes
          ) {
            throw unauthorized();
          }
          const { requests } = this.options;
          const common = { origin: caller, account, network: currentNetwork };
          // oxlint-disable-next-line eslint/no-await-in-loop -- each call needs its own approval
          const pending = await requests.prepare(
            atomic && calls.length > 1
              ? {
                  ...common,
                  method: "evm-batch",
                  fee: "normal",
                  calls: calls.map(({ to, value, data }) => ({
                    to,
                    value: BigInt(value ?? 0),
                    data: data ?? "0x",
                  })),
                }
              : {
                  ...common,
                  method: "evm-sign",
                  request: this.transaction(currentNetwork, account, call),
                },
          );
          // oxlint-disable-next-line eslint/no-await-in-loop -- wait for the approved transaction
          const tracked = await requests.outcome(pending.id);
          if (!("id" in tracked)) {
            throw internalError("missing transaction id");
          }
          txIds.push(tracked.id);
          hashes.push(tracked.hash);
        } catch (error) {
          if (txIds.length === 0) {
            throw toProviderError(error);
          }
          break;
        }
        const next = encodeJson(reservation);
        // oxlint-disable-next-line eslint/no-await-in-loop -- checkpoint before the next approval
        if (!(await collection.compareExchange(key, previous, next))) {
          throw internalError("bundle checkpoint failed");
        }
        previous = next;
        if (atomic) {
          break;
        }
      }
      await batches.record({
        origin,
        id,
        network: currentNetwork,
        atomic,
        txIds,
        expected,
        createdAt: this.options.now(),
      });
      return { id };
    } finally {
      this.activeBundles.delete(key);
    }
  }

  private async bundles() {
    const store = await operationStores.get(this.options.connections)?.();
    if (!store) {
      throw unauthorized();
    }
    return store.collection("call-reservations");
  }

  /** `wallet_getCallsStatus` / `wallet_showCallsStatus`: the record must belong to the origin. */
  private async callsStatus(
    origin: string,
    params: ReadonlyArray<unknown>,
    show: boolean,
  ): Promise<unknown> {
    const [id] = params;
    const missing = new ProviderError(5730, "unknown bundle id");
    if (typeof id !== "string" || id.length > 4096) {
      throw invalidParams("invalid bundle id");
    }
    const collection = await this.bundles();
    const key = JSON.stringify([origin, id]);
    const raw = await collection.get(key);
    const saved = raw === undefined ? undefined : bundle.safeParse(readJson(raw)).data;
    const legacy = this.options.batches.get(origin, id);
    const record =
      raw === undefined && legacy?.origin === origin && legacy.id === id ? legacy : saved;
    if (!record) {
      throw missing;
    }
    const { network, txIds, expected } = record;
    const { connections } = this.options;
    const authorized = () => {
      const grant = connections.sessionAccounts(origin, network);
      if (
        !grant ||
        (saved && !grant.addresses.some((address) => ownerOf(grant.group, address) === saved.owner))
      ) {
        throw missing;
      }
    };
    authorized();
    if (show) {
      this.options.showCallsStatus({ origin, txIds });
      return null;
    }
    // Snapshot liveness with the prefix: an approval can settle while receipts are in flight.
    const active = this.activeBundles.has(key);
    const atomic = "atomic" in record ? record.atomic : expected === 1;
    const txs = txIds.map((txId) => this.options.txById(txId));
    const fetched = await Promise.all(
      txs.map(async (tx, i) => {
        const hash = saved?.hashes[i] ?? tx?.hash;
        if (hash === undefined) {
          return undefined;
        }
        try {
          const receipt = await this.read(network, "eth_getTransactionReceipt", [hash]);
          if (!isObject(receipt)) {
            return undefined;
          }
          const { transactionHash = hash, status, logs, blockHash, blockNumber, gasUsed } = receipt;
          if (
            (status !== "0x1" && status !== "0x0") ||
            typeof transactionHash !== "string" ||
            transactionHash.toLowerCase() !== hash.toLowerCase()
          ) {
            return undefined;
          }
          return {
            logs: Array.isArray(logs) ? logs : [],
            status,
            blockHash,
            blockNumber,
            gasUsed,
            transactionHash: hash,
          };
        } catch {
          return undefined;
        }
      }),
    );
    authorized();
    const states = txs.map((tx, i) => {
      switch (tx?.state) {
        case "confirmed":
          return 200;
        case "failed":
          return tx.hash === undefined ? 400 : 500;
        case "rejected":
        case "dropped":
        case "replaced":
          return 400;
        case undefined: {
          // A missing tracker row is not a failed broadcast. Match the receipt by index.
          if (!saved && !atomic) {
            return 600;
          }
          if (saved?.hashes[i] === null) {
            return 400;
          }
          const receipt = fetched[i];
          return receipt ? (receipt.status === "0x1" ? 200 : 500) : 100;
        }
        default:
          return 100;
      }
    });
    const [first = 400] = states;
    const partial =
      states.some((state) => state !== first) || (first === 200 && states.length !== expected);
    const receipts = fetched.filter((receipt) => receipt !== undefined);
    return {
      version: "2.0.0",
      id,
      chainId: hexChainId(network),
      atomic,
      status: active || states.includes(100) ? 100 : partial ? 600 : first,
      ...(receipts.length > 0 ? { receipts } : {}),
    };
  }

  private async read(
    network: string,
    method: string,
    params: ReadonlyArray<unknown>,
  ): Promise<unknown> {
    const { networks } = this.options;
    try {
      return await networks.client(network).transport.request({ method, params: [...params] });
    } catch (error) {
      throw toProviderError(error);
    }
  }
}

function currentAccounts(
  session: ConnectionSession,
  selectedGroup: AccountGroup | undefined,
): ReadonlyArray<string> {
  if (!sameGroup(session.group, selectedGroup)) {
    return [];
  }
  return (
    session.scopes[session.currentNetwork]?.accounts.map((a) => a.slice(a.lastIndexOf(":") + 1)) ??
    []
  );
}

const hasEvmNetwork = (session: ConnectionSession) => evmSession(session) !== undefined;

function diffSessions(
  before: ConnectionState,
  after: ConnectionState,
): ReadonlyArray<Eip1193Event> {
  const events: Eip1193Event[] = [];
  const prev = byOrigin(before.sessions, hasEvmNetwork);
  const next = byOrigin(after.sessions, hasEvmNetwork);
  for (const [origin, session] of prev) {
    const now = next.get(origin);
    if (now === undefined) {
      events.push({ name: "disconnect", origin });
      continue;
    }
    if (now.currentNetwork !== session.currentNetwork) {
      events.push({ name: "chainChanged", origin, chainId: hexChainId(now.currentNetwork) });
    }
    const prevAccounts = currentAccounts(session, before.selectedGroup);
    const nextAccounts = currentAccounts(now, after.selectedGroup);
    if (prevAccounts.join(",") !== nextAccounts.join(",")) {
      events.push({ name: "accountsChanged", origin, accounts: nextAccounts });
    }
  }
  for (const [origin, session] of next) {
    if (!prev.has(origin)) {
      events.push({ name: "connect", origin, chainId: hexChainId(session.currentNetwork) });
      const accounts = currentAccounts(session, after.selectedGroup);
      if (accounts.length > 0) {
        // A fresh session's accounts went from [] to the granted set — an accountsChanged, so a
        // page listening for it (standard EIP-1193 on-connect behavior) is notified too.
        events.push({ name: "accountsChanged", origin, accounts });
      }
    }
  }
  return events;
}

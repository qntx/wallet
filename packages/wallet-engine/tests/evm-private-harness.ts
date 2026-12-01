/**
 * Private-broadcast harness: a gateway-speaking relay endpoint, two public EVM nodes and a shared
 * in-memory backing store. The relay's answers are scripted per test; the public nodes record every
 * broadcast so tests prove a private row never reaches the public mempool.
 */
import { keccak256 } from "viem";
import type { Hex } from "viem";

import type { Wallet } from "@qntx/wallet";
import type { SignRequest } from "@qntx/wallet-chains";
import type { chains } from "@qntx/wallet/chains";

import { NetworkController } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import type { TrackedTransaction } from "../src/transactions/route.ts";
import { fakeSignedEvm, idleNetworkDeps, simulateV1Result } from "./send-helpers.ts";
import { manualTimers } from "./support/timers.ts";
import type { ManualTimers } from "./support/timers.ts";

const POLL_MS = 4000;
const GATEWAY = "https://gateway.test";
const HOST = "http://host.local";
const ADDR = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";

type Node = {
  latest: number;
  pending: number;
  /** `eth_getBalance` at latest, in wei. */
  balance: bigint;
  known: Set<string>;
  receipts: Map<string, unknown>;
  /** Every raw the node's eth_sendRawTransaction processed, rebroadcasts included. */
  sent: string[];
  /** Every sendRawTransaction fetch, including ones rejected before the node saw them. */
  attempts: string[];
  /** Every eth_getTransactionReceipt lookup, by hash — "was this transaction re-checked". */
  receiptReads: string[];
  /** The next sendRawTransaction answers with this JSON-RPC error; `record` records it too. */
  refuse: { code: number; message: string; record: boolean } | undefined;
  /** SendRawTransaction's fetch rejects: the bytes never reach the node. */
  dropSend: boolean;
};

const newNode = (): Node => ({
  latest: 0,
  pending: 0,
  balance: 0n,
  known: new Set(),
  receipts: new Map(),
  sent: [],
  attempts: [],
  receiptReads: [],
  refuse: undefined,
  dropSend: false,
});

const hexOfRaw = (raw: string): Hex => (raw.startsWith("0x") ? `0x${raw.slice(2)}` : `0x${raw}`);

const answer = (node: Node, method: string, params: unknown[]): unknown => {
  switch (method) {
    case "eth_getTransactionCount":
      return `0x${(params[1] === "latest" ? node.latest : node.pending).toString(16)}`;
    case "eth_gasPrice":
      return "0x1";
    case "eth_estimateGas":
      return "0x5208";
    case "eth_feeHistory":
      return {
        baseFeePerGas: ["0x1", "0x1"],
        reward: [
          ["0x1", "0x2", "0x3"],
          ["0x1", "0x2", "0x3"],
        ],
      };
    case "eth_blockNumber":
      return "0x2";
    case "eth_getBlockByNumber":
      return { number: "0x2" };
    case "eth_getBalance":
      return `0x${node.balance.toString(16)}`;
    case "eth_simulateV1":
      return { result: simulateV1Result(params) };
    case "eth_sendRawTransaction": {
      const raw = String(params[0]);
      node.sent.push(raw);
      const { refuse } = node;
      if (refuse !== undefined) {
        node.refuse = undefined;
        if (refuse.record) {
          node.known.add(keccak256(hexOfRaw(raw)));
          node.pending += 1;
        }
        throw Object.assign(new Error(refuse.message), { code: refuse.code });
      }
      const hash = keccak256(hexOfRaw(raw));
      node.known.add(hash);
      node.pending += 1;
      return hash;
    }
    case "eth_getTransactionByHash":
      return node.known.has(String(params[0])) ? { hash: params[0] } : null;
    case "eth_getTransactionReceipt":
      node.receiptReads.push(String(params[0]));
      return node.receipts.get(String(params[0])) ?? null;
    default:
      throw new Error(`unmocked ${method}`);
  }
};

export type Backing = { collections: Map<string, Map<string, Uint8Array>> };

type RelayWorld = {
  sent: string[];
  statuses: Array<{ hash: string; relay?: string }>;
  send: string;
  status: string;
  errorStatus: number;
  statusBody: string | undefined;
  statusHang: boolean;
  statusFor: ((hash: string) => string) | undefined;
  sendResponse: (() => Response) | undefined;
};

type PrivateWorld = {
  readonly primary: Node;
  readonly independent: Node;
  readonly relay: RelayWorld;
  readonly clock: { t: number };
  readonly backing: Backing;
  readonly signed: SignRequest[];
  readonly warnings: string[];
  readonly warningErrors: unknown[];
  readonly boot: (defaultBroadcast?: () => "private" | "public") => Promise<{
    ctl: TransactionController;
    timers: ManualTimers;
  }>;
  readonly armSendGate: () => void;
  readonly releaseSendGate: () => void;
  readonly failIndependent: (on: boolean) => void;
  readonly advertisePrivate: (on: boolean) => void;
};

export const world = (options: { gateway?: boolean; private?: boolean } = {}): PrivateWorld => {
  const primary = newNode();
  const independent = newNode();
  const clock = { t: 1_000_000 };
  const backing: Backing = { collections: new Map<string, Map<string, Uint8Array>>() };
  const relay: RelayWorld = {
    sent: [] as string[],
    statuses: [] as Array<{ hash: string; relay?: string }>,
    send: "accept",
    status: "pending",
    errorStatus: 503,
    statusBody: undefined as string | undefined,
    statusHang: false,
    statusFor: undefined as ((hash: string) => string) | undefined,
    sendResponse: undefined as (() => Response) | undefined,
  };
  const signed: SignRequest[] = [];
  const warnings: string[] = [];
  const warningErrors: unknown[] = [];
  let tag = 0;
  /** Armed per test: every sendRawTransaction waits on this gate. */
  let sendGate: { promise: Promise<void>; open: () => void } | undefined;
  /** Armed per test: every non-gateway fetch rejects — a dead host endpoint. */
  let failIndependent = false;
  let privateAdvertised = options.private !== false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${GATEWAY}/v1/networks`) {
      return Response.json({
        networks: ["eip155:1"],
        private: privateAdvertised ? ["eip155:1"] : [],
      });
    }
    if (options.gateway === true && !url.startsWith(GATEWAY) && failIndependent) {
      throw new TypeError("fetch failed");
    }
    const parsed: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    const body = isObject(parsed) ? parsed : {};
    const method = typeof body["method"] === "string" ? body["method"] : "";
    const params: unknown[] = Array.isArray(body["params"]) ? body["params"] : [];
    const node = options.gateway === true && !url.startsWith(GATEWAY) ? independent : primary;
    if (url === `${GATEWAY}/v1/private/eip155:1/send`) {
      const raw = String(params[0]);
      relay.sent.push(raw);
      if (relay.sendResponse !== undefined) {
        return relay.sendResponse();
      }
      const hash = keccak256(hexOfRaw(raw));
      const gate = sendGate;
      if (gate !== undefined) {
        await gate.promise;
      }
      if (relay.send === "http502") {
        return Response.json({ error: "outcome-unknown" }, { status: 502 });
      }
      if (relay.send === "http503") {
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      if (relay.send === "other-hash") {
        return Response.json(
          { jsonrpc: "2.0", id: 1, result: `0x${"cd".repeat(32)}` },
          { headers: { "x-gateway-providers": "flashbots" } },
        );
      }
      if (relay.send === "nonce-low" || relay.send === "already-known") {
        const message = relay.send === "nonce-low" ? "nonce too low" : "already known";
        return Response.json(
          { jsonrpc: "2.0", id: 1, error: { code: -32000, message } },
          { headers: { "x-gateway-providers": "flashbots" } },
        );
      }
      return Response.json(
        { jsonrpc: "2.0", id: 1, result: hash },
        { headers: { "x-gateway-providers": "flashbots" } },
      );
    }
    if (url === `${GATEWAY}/v1/private/eip155:1/status`) {
      relay.statuses.push({
        hash: String(body["hash"]),
        ...(typeof body["relay"] === "string" ? { relay: body["relay"] } : {}),
      });
      if (relay.statusHang) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(
              init.signal?.reason instanceof Error ? init.signal.reason : new Error("aborted"),
            );
          });
        });
      }
      if (relay.statusBody !== undefined) {
        return new Response(relay.statusBody, { headers: { "content-type": "application/json" } });
      }
      if (relay.status === "error") {
        return Response.json({ error: "unavailable" }, { status: relay.errorStatus });
      }
      return Response.json({ status: relay.statusFor?.(String(body["hash"])) ?? relay.status });
    }
    if (method === "eth_sendRawTransaction") {
      node.attempts.push(String(params[0]));
      const gate = sendGate;
      if (gate !== undefined) {
        await gate.promise;
      }
      if (node.dropSend) {
        throw new TypeError("fetch failed");
      }
    }
    const reply = ((): { result: unknown } | { error: { code: number; message: string } } => {
      try {
        return { result: answer(node, method, params) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const thrown =
          isObject(error) && typeof error["code"] === "number" ? error["code"] : undefined;
        const code = thrown ?? (message.startsWith("unmocked") ? -32601 : -1);
        return { error: { code, message } };
      }
    })();
    return Response.json({ jsonrpc: "2.0", id: 1, ...reply });
  };

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test double implements only the chains seams this controller uses
  const apis = {
    account: async () => {
      await Promise.resolve();
      return { template: "evm.bip44", network: "eip155:1", address: ADDR };
    },
    sign: async ({ request }: { request: SignRequest }) => {
      signed.push(request);
      await Promise.resolve();
      return fakeSignedEvm(request);
    },
  } as unknown as ReturnType<typeof chains>;

  const boot = async (defaultBroadcast?: () => "private" | "public") => {
    const timers = manualTimers();
    const networks = new NetworkController({
      ...idleNetworkDeps,
      setTimer: timers.setTimer,
      fetch: fetchImpl,
      rpc: { "eip155:1": [HOST], "eip155:8453": [HOST], "eip155:42161": [HOST] },
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore();
      },
      logger: { warn: () => undefined },
      ...(options.gateway === true
        ? {
            gateway: {
              url: GATEWAY,
              clientIds: {
                evm: "a".repeat(32),
                solana: "a".repeat(32),
                bitcoin: "a".repeat(32),
                tron: "a".repeat(32),
                service: "a".repeat(32),
              },
            },
          }
        : {}),
    });
    if (options.gateway === true) {
      await networks.init();
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the controller never reads wallet fields in these tests
    const wallet = {} as Wallet;
    const ctl = new TransactionController({
      wallet,
      networks,
      openStore: async () => {
        await Promise.resolve();
        return createMemoryEngineStore(backing);
      },
      random: (n) => {
        tag += 1;
        return new Uint8Array(n).fill(tag);
      },
      setTimer: timers.setTimer,
      now: () => clock.t,
      logger: {
        warn: (message, error) => {
          warnings.push(message);
          warningErrors.push(error);
        },
      },
      pollMs: POLL_MS,
      chains: apis,
      ...(defaultBroadcast === undefined ? {} : { defaultBroadcast }),
    });
    await ctl.init();
    return { ctl, timers };
  };

  return {
    primary,
    independent,
    relay,
    clock,
    backing,
    signed,
    warnings,
    warningErrors,
    boot,
    armSendGate: () => {
      let open!: () => void;
      sendGate = {
        promise: new Promise<void>((resolve) => {
          open = resolve;
        }),
        open,
      };
    },
    releaseSendGate: () => {
      sendGate?.open();
      sendGate = undefined;
    },
    failIndependent: (on: boolean) => {
      failIndependent = on;
    },
    advertisePrivate: (on: boolean) => {
      privateAdvertised = on;
    },
  };
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const hashOf = (tx: TrackedTransaction): string => {
  if (tx.hash === undefined) {
    throw new Error("transaction has no hash");
  }
  return tx.hash;
};

export const rowOf = (ctl: TransactionController, id: string): TrackedTransaction => {
  const row = ctl.getState().txs[id];
  if (row === undefined) {
    throw new Error(`transaction ${id} is gone`);
  }
  return row;
};

export const persistedTx = async (
  backing: Backing,
  id: string,
): Promise<Record<string, unknown> | undefined> => {
  const raw = await createMemoryEngineStore(backing).collection("transactions").get(id);
  if (raw === undefined) {
    return undefined;
  }
  const decoded: unknown = JSON.parse(new TextDecoder().decode(raw));
  return isObject(decoded) ? decoded : undefined;
};

export const persistedTxSure = async (
  backing: Backing,
  id: string,
): Promise<Record<string, unknown>> => {
  const row = await persistedTx(backing, id);
  if (row === undefined) {
    throw new Error("transaction was not persisted");
  }
  return row;
};

export const writePersistedTx = (
  backing: Backing,
  id: string,
  row: Record<string, unknown>,
): void => {
  const table = backing.collections.get("transactions") ?? new Map<string, Uint8Array>();
  backing.collections.set("transactions", table);
  table.set(id, new TextEncoder().encode(JSON.stringify(row)));
};

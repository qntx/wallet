import { hexToBytes, isHex, serializeTransaction } from "viem";
import type { Hex } from "viem";

import type { Event } from "@qntx/nostr";
import type { SignRequest } from "@qntx/wallet-chains";

import { AddressBookController } from "../src/addresses/controller.ts";
import type { EsploraDeps } from "../src/chains/bitcoin.ts";
import type { BitcoinCustomFee, EvmCustomFee } from "../src/fees.ts";
import { RequestController } from "../src/requests/controller.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { EngineStore } from "../src/store/port.ts";
import type { BitcoinRoute } from "../src/transactions/bitcoin.ts";
import type { TransactionController } from "../src/transactions/controller.ts";
import type {
  ChainRequestInput,
  RouteContext,
  SendParams,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { approval } from "./approval.ts";

const isSparkController = (_value: unknown): _value is SparkController => true;

/** Chain-only tests never reach the Spark controller; any object stands in for it. */
const noSpark = ((): SparkController => {
  const stub: unknown = {};
  if (isSparkController(stub)) {
    return stub;
  }
  throw new Error("unreachable");
})();

/** An address book and the store factory a `RequestController` needs, over one shared backing. */
export const bookDeps = (): {
  addressBook: AddressBookController;
  openStore: () => Promise<ReturnType<typeof createMemoryEngineStore>>;
  backing: MemoryBacking;
} => {
  const backing: MemoryBacking = { collections: new Map() };
  const openStore = async () => {
    await Promise.resolve();
    return createMemoryEngineStore(backing);
  };
  let n = 0;
  const next = (): number => {
    n += 1;
    return n % 251;
  };
  const addressBook = new AddressBookController({
    openStore,
    random: (len) => new Uint8Array(len).fill(next()),
    now: () => 0,
    logger: { warn: () => undefined },
  });
  return { addressBook, openStore, backing };
};

let counter = 0;
const nextCounter = (): number => {
  counter += 1;
  return counter;
};
const requestControllers = new WeakMap<TransactionController, RequestController>();

const createRequests = async (
  transactions: TransactionController,
  deps: {
    readonly addressBook: AddressBookController;
    readonly openStore: () => Promise<ReturnType<typeof createMemoryEngineStore>>;
  },
): Promise<RequestController> => {
  const created = new RequestController({
    phishing: { check: () => "clear" },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...deps,
    spark: noSpark,
    nostrSign: async (_ref, _event): Promise<Event> => {
      await Promise.resolve();
      throw new Error("nostr-sign is not wired in this test");
    },
    bitcoinPrepare: async () => {
      await Promise.resolve();
      throw new Error("unused");
    },
    bitcoinSignPsbts: async () => {
      await Promise.resolve();
      throw new Error("unused");
    },
    bitcoinSign: async () => {
      await Promise.resolve();
      throw new Error("unused");
    },
    solanaSign: async () => {
      await Promise.resolve();
      throw new Error("solana-sign is not wired in this test");
    },
    fetch: globalThis.fetch,
    random: (n) => new Uint8Array(n).fill(nextCounter() % 251),
    now: () => 0,
    setTimer: () => () => undefined,
    logger: { warn: () => undefined },
  });
  await created.init();
  return created;
};

/** A request controller bound to `transactions`, unlocked on first use (ids are unique per call). */
export const requestsFor = async (
  transactions: TransactionController,
): Promise<RequestController> => {
  const existing = requestControllers.get(transactions);
  if (existing !== undefined) {
    return existing;
  }
  const { addressBook, openStore } = bookDeps();
  const created = await createRequests(transactions, { addressBook, openStore });
  requestControllers.set(transactions, created);
  return created;
};

/** The backing every memory engine store in a rig writes through. */
export type MemoryBacking = { collections: Map<string, Map<string, Uint8Array>> };

/**
 * A request controller over `transactions` whose store backing is reachable — read-only assertions
 * snapshot it before and after.
 */
export const requestsWithBacking = async (
  transactions: TransactionController,
): Promise<{ requests: RequestController; backing: MemoryBacking }> => {
  const { backing, ...deps } = bookDeps();
  return { requests: await createRequests(transactions, deps), backing };
};

const backingHex = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

const byKey = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** A byte-exact deep snapshot of a memory store backing, for before/after comparison. */
export const snapshotBacking = (backing: MemoryBacking): string =>
  JSON.stringify(
    [...backing.collections.entries()]
      .toSorted(byKey)
      .map(([name, rows]) => [
        name,
        [...rows.entries()].toSorted(byKey).map(([key, bytes]) => [key, backingHex(bytes)]),
      ]),
  );

/** The pipeline end to end: prepare, then approve with the params' own `verify`. */
export const send = async (
  transactions: TransactionController,
  params: SendParams,
): Promise<TrackedTransaction> => {
  const { verify, ...rest } = params;
  const requests = await requestsFor(transactions);
  const request = await requests.prepare({ method: "send", ...rest });
  return requests.approve(request.id, "send", approval(request, verify));
};

/** Speed up or cancel a transaction through the pipeline. */
export const replaceVia = async (
  transactions: TransactionController,
  txId: string,
  mode: "speed-up" | "cancel",
  verify: SendParams["verify"],
  options: {
    readonly fee?: EvmCustomFee | BitcoinCustomFee;
    readonly broadcast?: "private" | "public";
  } = {},
): Promise<TrackedTransaction> => {
  const requests = await requestsFor(transactions);
  const request = await requests.prepare({
    method: mode,
    txId,
    ...(options.fee === undefined ? {} : { fee: options.fee }),
    ...(options.broadcast === undefined ? {} : { broadcast: options.broadcast }),
  });
  return requests.approve(request.id, mode, approval(request, verify));
};

/** CPFP a bitcoin transaction through the pipeline. */
export const cpfpVia = async (
  transactions: TransactionController,
  input: Omit<Extract<ChainRequestInput, { method: "cpfp" }>, "method">,
  verify: SendParams["verify"],
): Promise<TrackedTransaction> => {
  const requests = await requestsFor(transactions);
  const request = await requests.prepare({ method: "cpfp", ...input });
  return requests.approve(request.id, "cpfp", approval(request, verify));
};

/** Route-level send for tests that drive a bitcoin route directly. */
export const routeSend = async (
  route: BitcoinRoute,
  ctx: RouteContext,
  params: SendParams,
): Promise<TrackedTransaction> => {
  const { verify, ...rest } = params;
  counter += 1;
  const prepared = await route.prepare(ctx, rest, `req-test-${counter}`);
  return prepared.submit(verify, () => undefined);
};

let routeCounter = 0;

/** Route-level speed-up/cancel for tests that drive a bitcoin route directly. */
export const routeReplace = async (
  route: BitcoinRoute,
  ctx: RouteContext,
  old: TrackedTransaction,
  mode: "speed-up" | "cancel",
  verify: SendParams["verify"],
  fee?: { readonly satPerVbyte: number },
): Promise<TrackedTransaction> => {
  routeCounter += 1;
  const prepared = await route.prepareReplace(ctx, old, mode, `req-replace-${routeCounter}`, fee);
  return prepared.submit(verify, () => undefined);
};

/** Route-level CPFP for tests that drive a bitcoin route directly. */
export const routeCpfp = async (
  route: BitcoinRoute,
  ctx: RouteContext,
  input: Omit<Extract<ChainRequestInput, { method: "cpfp" }>, "method">,
  parent: TrackedTransaction | undefined,
  verify: SendParams["verify"],
): Promise<TrackedTransaction> => {
  routeCounter += 1;
  const prepared = await route.prepareCpfp(
    ctx,
    { method: "cpfp", ...input },
    parent,
    `req-cpfp-${routeCounter}`,
  );
  return prepared.submit(verify, () => undefined);
};

export const evmRpc = (chainId: string, init?: RequestInit): Response => {
  const table: Record<string, unknown> = {
    eth_chainId: chainId,
    net_version: Number.parseInt(chainId, 16).toString(),
    eth_blockNumber: "0x1",
    eth_getTransactionCount: "0x0",
    eth_estimateGas: "0x5208",
    eth_call: `0x${"00".repeat(32)}`,
    eth_getCode: "0x",
    eth_getBalance: "0xde0b6b3a7640000",
    eth_feeHistory: { baseFeePerGas: ["0x64", "0x64"], reward: [["0x1", "0x2", "0x3"]] },
    eth_sendRawTransaction: `0x${"ab".repeat(32)}`,
    eth_getTransactionReceipt: {
      status: "0x1",
      blockNumber: "0x1",
      blockHash: `0x${"cc".repeat(32)}`,
      gasUsed: "0x5208",
      logs: [],
    },
    eth_getBlockByNumber: { number: "0x2" },
  };
  const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
  if (
    typeof body !== "object" ||
    body === null ||
    !("method" in body) ||
    typeof body.method !== "string" ||
    !("id" in body)
  ) {
    throw new Error("expected JSON-RPC request");
  }
  const { id, method } = body;
  const params = "params" in body ? body.params : undefined;
  if (method === "eth_simulateV1") {
    return Response.json({ jsonrpc: "2.0", id, result: simulateV1Result(params) });
  }
  return Response.json(
    method in table
      ? { jsonrpc: "2.0", id, result: table[method] }
      : { jsonrpc: "2.0", id, error: { code: -32_601, message: `method not found: ${method}` } },
  );
};

/** `simulateSolana` for rigs that never simulate. */
export async function simulateSolanaStub(): Promise<{ status: "unavailable"; error: string }> {
  await Promise.resolve();
  return { status: "unavailable", error: "not wired in this test" };
}

/** A permissive `eth_simulateV1` answer: every simulated call succeeds with empty return data. */
export function simulateV1Result(params: unknown): unknown {
  const first: unknown = Array.isArray(params) ? params[0] : undefined;
  const states: unknown =
    typeof first === "object" && first !== null && "blockStateCalls" in first
      ? first.blockStateCalls
      : [];
  return (Array.isArray(states) ? (states as unknown[]) : []).map((state, index) => {
    const calls: unknown =
      typeof state === "object" && state !== null && "calls" in state ? state.calls : [];
    return {
      number: `0x${(index + 1).toString(16)}`,
      hash: `0x${"00".repeat(32)}`,
      parentHash: `0x${"00".repeat(32)}`,
      timestamp: "0x1",
      gasLimit: "0x1c9c380",
      gasUsed: "0x0",
      baseFeePerGas: "0x1",
      miner: `0x${"00".repeat(20)}`,
      transactions: [],
      calls: (Array.isArray(calls) ? (calls as unknown[]) : []).map(() => ({
        status: "0x1",
        returnData: "0x",
        gasUsed: "0x0",
        logs: [],
      })),
    };
  });
}

/** `tokens` for rigs that never watch an asset. */
export const tokensStub = {
  metadata: async (): Promise<{ symbol: string; decimals: number }> => {
    await Promise.resolve();
    throw new Error("tokens are not wired in this test");
  },
  add: async (): Promise<void> => {
    await Promise.resolve();
    throw new Error("tokens are not wired in this test");
  },
};

/**
 * `EsploraDeps` whose timers run `sleep` for backoff delays; the request-timeout timer never fires.
 * `random` is all zeros, so jitter is 0.
 */
export function esploraDeps(
  sleep: (ms: number) => Promise<void> = async () => {
    await Promise.resolve();
  },
): EsploraDeps {
  return {
    setTimer: (ms, fn) => {
      if (ms === 10_000) {
        return () => undefined;
      }
      let live = true;
      void (async () => {
        await sleep(ms);
        if (live) {
          fn();
        }
      })();
      return () => {
        live = false;
      };
    },
    random: (n) => new Uint8Array(n),
  };
}

/** A wall-clock timer for tests that wait out a controller's debounce or backoff. */
export const realTimer = (ms: number, fn: () => void): (() => void) => {
  const id = setTimeout(fn, ms);
  return () => {
    clearTimeout(id);
  };
};

/**
 * A wall-clock timer that runs every delay 1000× faster (2 s → 2 ms): backoff loops keep their real
 * asynchronous ordering without the test waiting out the schedule.
 */
export const fastTimer = (ms: number, fn: () => void): (() => void) =>
  realTimer(Math.ceil(ms / 1000), fn);

/** `setTimer`, `random` and `now` for a `NetworkController` that never waits. */
export const idleNetworkDeps = {
  setTimer: (): (() => void) => () => undefined,
  random: (n: number): Uint8Array => new Uint8Array(n),
  now: (): number => Date.now(),
};

const hexOf = (value: string | undefined): Hex => {
  if (value === undefined || !isHex(value)) {
    throw new Error("malformed hex field");
  }
  return value;
};

/** A sign result whose bytes are the request's transaction serialized with a placeholder signature. */
export const fakeSignedEvm = (
  request: SignRequest,
): { kind: "evm.transaction"; signedTransaction: Uint8Array } => {
  if (request.kind !== "evm.transaction") {
    throw new Error("not an evm transaction request");
  }
  const { tx } = request;
  const common = {
    chainId: tx.chainId,
    nonce: tx.nonce,
    gas: BigInt(tx.gas),
    to: hexOf(tx.to),
    value: BigInt(tx.value ?? "0x0"),
    data: hexOf(tx.data ?? "0x"),
  };
  const r: Hex = `0x${"11".repeat(32)}`;
  const sigS: Hex = `0x${"22".repeat(32)}`;
  const signature = { r, s: sigS, yParity: 0 };
  const raw =
    tx.type === "eip1559"
      ? serializeTransaction(
          {
            ...common,
            type: "eip1559",
            maxFeePerGas: BigInt(tx.maxFeePerGas),
            maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
          },
          signature,
        )
      : serializeTransaction(
          { ...common, type: "legacy", gasPrice: BigInt("gasPrice" in tx ? tx.gasPrice : "0x0") },
          { r, s: sigS, v: BigInt(tx.chainId) * 2n + 35n },
        );
  return { kind: "evm.transaction", signedTransaction: hexToBytes(raw) };
};

/**
 * A store whose `put` throws `engine store is on fire` whenever `bomb.fail` matches — a test-only
 * fault injector for post-broadcast persistence failures.
 */
export const bombedStore = (
  store: EngineStore,
  bomb: {
    fail: ((collection: string, key: string, bytes: Uint8Array) => boolean) | undefined;
  },
): EngineStore => ({
  close: store.close,
  collection: (name) => {
    const col = store.collection(name);
    return {
      get: col.get,
      put: async (key, bytes) => {
        if (bomb.fail?.(name, key, bytes) === true) {
          throw new Error("engine store is on fire");
        }
        await col.put(key, bytes);
      },
      delete: col.delete,
      list: col.list,
    };
  },
});

/** The transactions-row key of a transaction that may not exist — `""` for none. */
export const txKey = (tx: { readonly id: string } | undefined): string => tx?.id ?? "";

/** The broadcast hash of a transaction that may not have one — `""` for none. */
export const txHash = (tx: { readonly hash?: string | undefined } | undefined): string =>
  tx?.hash ?? "";

/**
 * A `bombedStore` matcher: true for the Nth "transactions" row containing every fragment — with
 * `nth` omitted it matches every such row.
 */
export const txRowPut = (
  fragments: ReadonlyArray<string>,
  nth?: number,
): ((collection: string, key: string, bytes: Uint8Array) => boolean) => {
  let seen = 0;
  return (collection, _key, bytes) => {
    if (collection !== "transactions") {
      return false;
    }
    const row = new TextDecoder().decode(bytes);
    if (!fragments.every((fragment) => row.includes(fragment))) {
      return false;
    }
    seen += 1;
    return nth === undefined || seen === nth;
  };
};

/** `map.size`, zero for none — keeps `??` out of test bodies. */
export const mapSize = (map: { readonly size: number } | undefined): number => map?.size ?? 0;

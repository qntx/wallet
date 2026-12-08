import { base58 } from "@scure/base";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  createTransactionMessage,
  getAddressEncoder,
  getTransactionEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { encodeAbiParameters, parseAbiParameters } from "viem";
import { describe, expect, it } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import type { BlindReason, SignRequest } from "@qntx/wallet-chains";
import { EVM_DELEGATOR, decodeEvm } from "@qntx/wallet-chains/evm";
import { decodeTron } from "@qntx/wallet-chains/tron";
import type { chains } from "@qntx/wallet/chains";

import { SolanaChainAdapter } from "../src/chains/solana.ts";
import { UNIVERSAL_RESOLVER } from "../src/names/ens.ts";
import { NetworkController } from "../src/networks/controller.ts";
import {
  AcknowledgementRequiredError,
  BlindSigningDisabledError,
  NonceConflictError,
  REQUEST_TTL_MS,
  RequestController,
} from "../src/requests/controller.ts";
import { gatewayRiskScan } from "../src/requests/risk-scan-gateway.ts";
import type { RiskScanSubject } from "../src/requests/risk-scan.ts";
import { isRequestOrigin, OriginBusyError, SignInOriginError } from "../src/requests/types.ts";
import type { SparkController } from "../src/spark/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { TransactionController } from "../src/transactions/controller.ts";
import type {
  AccountRef,
  DisplayIntent,
  PrepareParams,
  PreparedMessage,
  PreparedRequest,
  SendParams,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { approval } from "./approval.ts";
import {
  bookDeps,
  fakeSignedEvm,
  simulateSolanaStub,
  tokensStub,
  simulateV1Result,
  idleNetworkDeps,
} from "./send-helpers.ts";
import { manualTimers } from "./support/timers.ts";

const SIGNER = "0x1111111111111111111111111111111111111111";
const ACCOUNT = {
  kind: "hd" as const,
  walletId: "w",
  groupIndex: 0,
  template: "evm.bip44" as const,
};
const ADDR = "0x9858EfFD232B4033E47d90003D41EC34EcaEda94";
const SEPOLIA = "eip155:11155111";
const GATEWAY = "https://gw.test";
const HOST = "https://host.test/evm";
const VERIFY = { kind: "password" as const, password: "pw" };
const MESSAGE_SIGNATURE = new Uint8Array(65).fill(7);
const TYPED_DATA = JSON.stringify({
  types: {
    EIP712Domain: [{ name: "name", type: "string" }],
    Mail: [{ name: "contents", type: "string" }],
  },
  primaryType: "Mail",
  domain: { name: "Test" },
  message: { contents: "hello" },
});
const ONE_ETH = 10n ** 18n;
const PARAMS = {
  method: "send" as const,
  account: ACCOUNT,
  network: SEPOLIA,
  to: "0x00000000000000000000000000000000deadbeef",
  amount: ONE_ETH,
  fee: "normal" as const,
};

const intent = (verifiability: DisplayIntent["verifiability"]): DisplayIntent => ({
  ...decodeEvm(
    {
      kind: "evm.transaction",
      network: SEPOLIA,
      account: ACCOUNT,
      tx: {
        type: "legacy",
        chainId: 11155111,
        nonce: 0,
        gas: "0x5208",
        to: PARAMS.to,
        value: "0x1",
        data: "0x",
        gasPrice: "0x1",
      },
    },
    SIGNER,
  ),
  verifiability,
});

const logger = { warn: () => undefined };

const latch = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((_resolve) => {
    resolve = _resolve;
  });
  return { promise, resolve };
};

/** A transactions stand-in whose prepared builds expose spies for the pipeline's own rules. */
function fake(
  options: {
    verifiability?: DisplayIntent["verifiability"];
    checks?: string[];
    blind?: BlindReason;
    tokens?: ConstructorParameters<typeof RequestController>[0]["tokens"];
    phishingCheck?: ConstructorParameters<typeof RequestController>[0]["phishing"]["check"];
    dappTron?: (
      ref: AccountRef,
      request: SignRequest,
    ) => Promise<PreparedRequest | PreparedMessage>;
    scan?: PreparedRequest["scan"];
    riskScan?: ConstructorParameters<typeof RequestController>[0]["riskScan"];
    solanaCreations?: (
      network: string,
      signer: string,
      messages: ReadonlyArray<Uint8Array>,
    ) => Promise<ReadonlyArray<unknown>>;
  } = {},
) {
  const events: string[] = [];
  let submitError: Error | undefined;
  let stale: string | undefined;
  let buildGate: Promise<unknown> | undefined;
  let submitHook: ((requestId: string, commit: () => void) => unknown) | undefined;
  const txs: Record<string, TrackedTransaction> = {};
  const transactions = {
    getState: () => ({ txs }),
    bindDappSolana: async () => Promise.resolve([]),
    dappSolanaAccountCreations: options.solanaCreations ?? (async () => Promise.resolve([])),
    prepareDappTron: async (
      ref: AccountRef,
      request: SignRequest,
    ): Promise<PreparedRequest | PreparedMessage> => {
      events.push("prepareDappTron");
      if (options.dappTron === undefined) {
        throw new Error("tron is not wired in this test");
      }
      return options.dappTron(ref, request);
    },
    prepareSend: async (_p: PrepareParams, requestId: string): Promise<PreparedRequest> => {
      events.push(`prepare ${requestId}`);
      await buildGate;
      return Promise.resolve({
        txId: `tx-${requestId}`,
        account: ACCOUNT,
        network: SEPOLIA,
        intent: {
          ...intent(options.verifiability ?? "full"),
          ...(options.blind === undefined ? {} : { blind: options.blind }),
        },
        checks: (options.checks ?? []) as PreparedRequest["checks"],
        ...(options.scan === undefined ? {} : { scan: options.scan }),
        staleReason: async () => Promise.resolve(stale),
        submit: async (verify: SendParams["verify"], commit: () => void) => {
          events.push(`sign ${verify.kind}`);
          if (submitError !== undefined) {
            throw submitError;
          }
          await submitHook?.(requestId, commit);
          return Promise.resolve({
            id: `tx-${requestId}`,
            family: "evm",
            network: SEPOLIA,
            account: "w",
            hash: "0x1",
            state: "submitted",
            intent: undefined,
            nonce: 0,
            submittedAt: 0,
            error: undefined,
          } satisfies TrackedTransaction);
        },
        release: () => {
          events.push(`release ${requestId}`);
        },
      });
    },
  } as unknown as TransactionController;
  let now = 1000;
  const nostrSignCalls: string[] = [];
  const nostrSigned = {
    id: "e".repeat(64),
    sig: "f".repeat(128),
    pubkey: "a".repeat(64),
    kind: 1,
    content: "",
    created_at: 0,
    tags: [],
  };
  const timers = manualTimers();
  let counter = 0;
  const nextCounter = (): number => {
    counter += 1;
    return counter;
  };
  const controller = new RequestController({
    phishing: { check: options.phishingCheck ?? (() => "clear") },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: options.tokens ?? tokensStub,
    transactions,
    ...(options.riskScan === undefined ? {} : { riskScan: options.riskScan }),
    ...bookDeps(),
    spark: {
      createInvoice: async () =>
        Promise.resolve({
          id: "inv-1",
          invoice: "lnbc1fake",
          paymentHash: new Uint8Array(32),
          amountSats: 100,
          expiresAtMs: 999,
        }),
      quoteExit: async (_r: unknown, p: { amountSats: number }) =>
        Promise.resolve({ feeSats: 1, exitSats: p.amountSats + 1 }),
    } as unknown as SparkController,
    nostrSign: async () => {
      nostrSignCalls.push("sign");
      return Promise.resolve(nostrSigned);
    },
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => {
      await Promise.resolve();
      throw new Error("solana-sign is not wired in this test");
    },
    fetch: globalThis.fetch,
    random: (n) => new Uint8Array(n).fill(nextCounter()),
    now: () => now,
    setTimer: timers.setTimer,
    logger,
  });
  return {
    controller,
    events,
    txs,
    timers,
    nostrSignCalls,
    nostrSigned,
    advance: (ms: number) => {
      now += ms;
    },
    failSubmit: (error: Error | undefined) => {
      submitError = error;
    },
    makeStale: (reason: string | undefined) => {
      stale = reason;
    },
    setBuildGate: (gate: Promise<unknown> | undefined) => {
      buildGate = gate;
    },
    setSubmitHook: (hook: ((requestId: string, commit: () => void) => unknown) | undefined) => {
      submitHook = hook;
    },
  };
}

describe("RequestController lifecycle", () => {
  it("prepare → approve → submitted, with the tracked transaction id", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    expect(request).toMatchObject({
      method: "send",
      origin: { kind: "internal" },
      stage: "awaiting-approval",
      verification: "verified",
      checks: [],
      createdAt: 1000,
      expiresAt: 1000 + REQUEST_TTL_MS,
    });
    const tx = await f.controller.approve(request.id, "send", approval(request, VERIFY));
    expect(tx.state).toBe("submitted");
    expect(f.controller.getState().requests[request.id]).toMatchObject({
      stage: "submitted",
      txId: tx.id,
    });
    expect(f.events).toStrictEqual([`prepare ${request.id}`, "sign password"]);
  });

  it("a partial decode and any recorded check make the request unverifiable", async () => {
    const partial = fake({ verifiability: "partial" });
    await partial.controller.init();
    const a = await partial.controller.prepare(PARAMS);
    expect(a).toMatchObject({ verification: "unverifiable", checks: ["decode-partial"] });

    const checked = fake({ checks: ["fee-mismatch"] });
    await checked.controller.init();
    const b = await checked.controller.prepare(PARAMS);
    expect(b).toMatchObject({ verification: "unverifiable", checks: ["fee-mismatch"] });
  });

  it("rejects an unknown id, a wrong method, a repeat approval and an expired request without signing", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);

    await expect(f.controller.approve("req-nope", "send", { verify: VERIFY })).rejects.toThrow(
      "unknown",
    );
    await expect(
      f.controller.approve(request.id, "swap" as unknown as "send", approval(request, VERIFY)),
    ).rejects.toThrow("not swap");
    expect(f.events.some((e) => e.startsWith("sign"))).toBe(false);

    await f.controller.approve(request.id, "send", approval(request, VERIFY));
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).rejects.toThrow("not awaiting");
    expect(f.events.filter((e) => e.startsWith("sign"))).toHaveLength(1);

    const late = await f.controller.prepare(PARAMS);
    f.advance(REQUEST_TTL_MS);
    await expect(f.controller.approve(late.id, "send", approval(late, VERIFY))).rejects.toThrow(
      "expired",
    );
    expect(f.controller.getState().requests[late.id]?.stage).toBe("expired");
    expect(f.events.filter((e) => e.startsWith("sign"))).toHaveLength(1);
    expect(f.events).toContain(`release ${late.id}`);
  });

  it("reject → rejected and released; approving afterwards fails", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    f.controller.reject(request.id);
    expect(f.controller.getState().requests[request.id]?.stage).toBe("rejected");
    expect(f.events).toContain(`release ${request.id}`);
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).rejects.toThrow("rejected");
    expect(() => {
      f.controller.reject("req-nope");
    }).toThrow("unknown");
  });

  it("the injected timer expires an unanswered request and releases it", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    expect(f.timers.armed(REQUEST_TTL_MS)).toBe(1);
    await f.timers.fire(REQUEST_TTL_MS);
    expect(f.controller.getState().requests[request.id]?.stage).toBe("expired");
    expect(f.events).toContain(`release ${request.id}`);
  });

  it("lock invalidates unfinished requests and releases them; unlock clears the queue", async () => {
    const f = fake();
    await f.controller.init();
    const waiting = await f.controller.prepare(PARAMS);
    const done = await f.controller.prepare(PARAMS);
    await f.controller.approve(done.id, "send", approval(done, VERIFY));

    f.controller.lock();
    const { requests } = f.controller.getState();
    expect(requests[waiting.id]?.stage).toBe("invalidated");
    expect(requests[done.id]?.stage).toBe("submitted");
    expect(f.events).toContain(`release ${waiting.id}`);
    expect(f.timers.armed()).toBe(0);
    await expect(
      f.controller.approve(waiting.id, "send", approval(waiting, VERIFY)),
    ).rejects.toThrow("invalidated");
    await expect(f.controller.prepare(PARAMS)).rejects.toThrow("unlocked");

    await f.controller.init();
    expect(f.controller.getState().requests).toStrictEqual({});
  });

  it("a stale build fails without signing and is released", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    f.makeStale("nonce already used");
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).rejects.toThrow("nonce already used");
    expect(f.controller.getState().requests[request.id]).toMatchObject({
      stage: "failed",
      error: "nonce already used",
    });
    expect(f.events.some((e) => e.startsWith("sign"))).toBe(false);
    expect(f.events).toContain(`release ${request.id}`);
  });

  it("a failed signature or broadcast releases the request", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    f.failSubmit(new Error("broadcast failed"));
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).rejects.toThrow("broadcast failed");
    expect(f.controller.getState().requests[request.id]?.stage).toBe("failed");
    expect(f.events).toContain(`release ${request.id}`);
  });

  it("a prepare that finishes after a lock is released and refused", async () => {
    const f = fake();
    await f.controller.init();
    const pending = f.controller.prepare(PARAMS);
    f.controller.lock();
    await expect(pending).rejects.toMatchObject({
      name: "RequestEndedError",
      stage: "invalidated",
    });
    expect(f.events.filter((e) => e.startsWith("release"))).toHaveLength(1);
  });

  it("a prepare voided while building releases the build and frees the origin claim", async () => {
    const building = latch();
    const f = fake();
    await f.controller.init();
    const input = {
      ...PARAMS,
      origin: { kind: "browser" as const, origin: "https://app.example" },
    };
    f.setBuildGate(building.promise);
    const preparing = f.controller.prepare(input);
    f.controller.invalidateOrigin("https://app.example");
    building.resolve();
    await expect(preparing).rejects.toMatchObject({
      name: "RequestEndedError",
      stage: "invalidated",
    });
    expect(f.events.filter((e) => e.startsWith("release"))).toHaveLength(1);
    expect(f.controller.getState().requests).toStrictEqual({});
    f.setBuildGate(undefined);
    const next = await f.controller.prepare(input);
    expect(next.stage).toBe("awaiting-approval");
  });

  it("invalidateAll voids awaiting, signing and in-flight prepares", async () => {
    const building = latch();
    const inside = latch();
    const continueSign = latch();
    const f = fake();
    await f.controller.init();
    const waiting = await f.controller.prepare(PARAMS);
    const running = await f.controller.prepare(PARAMS);
    f.setSubmitHook(async () => {
      inside.resolve();
      await continueSign.promise;
    });
    const approving = f.controller.approve(running.id, "send", approval(running, VERIFY));
    await inside.promise;
    expect(f.controller.getState().requests[running.id]?.stage).toBe("signing");
    f.setBuildGate(building.promise);
    const preparing = f.controller.prepare(PARAMS);
    f.controller.invalidateAll();
    continueSign.resolve();
    building.resolve();
    await expect(approving).rejects.toMatchObject({
      name: "RequestEndedError",
      stage: "invalidated",
    });
    await expect(preparing).rejects.toMatchObject({
      name: "RequestEndedError",
      stage: "invalidated",
    });
    const { requests } = f.controller.getState();
    expect(requests[waiting.id]?.stage).toBe("invalidated");
    expect(requests[running.id]?.stage).toBe("invalidated");
  });

  it("a request that commits and then fails ends failed exactly once", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    f.setSubmitHook((_requestId, commit) => {
      commit();
      throw new Error("broadcast failed");
    });
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).rejects.toThrow("broadcast failed");
    expect(f.controller.getState().requests[request.id]?.stage).toBe("failed");
    const signLog = await f.controller.signLog();
    const entries = signLog.filter((e) => e.id === request.id);
    expect(entries.map((e) => e.outcome)).toStrictEqual(["failed"]);
  });
});

describe("blind signing gating", () => {
  it("a request with no blind-signing finding approves with the setting off", async () => {
    const f = fake({ verifiability: "opaque" });
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    expect(request.checks).toContain("decode-partial");
    expect(request.risk).not.toContainEqual({ code: "blind-signing", level: "danger" });
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).resolves.toMatchObject({ id: `tx-${request.id}` });
  });

  it("a blind request fails before the acknowledgement check while the setting is off", async () => {
    const f = fake({ verifiability: "opaque", blind: "account-code" });
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    expect(request.risk).toContainEqual({ code: "blind-signing", level: "danger" });
    await expect(f.controller.approve(request.id, "send", {})).rejects.toBeInstanceOf(
      BlindSigningDisabledError,
    );
    expect(f.controller.getState().requests[request.id]?.stage).toBe("awaiting-approval");
  });
});

// ---- real EVM pipeline against a fake gateway + host endpoint ----

type Rpc = Record<string, unknown>;

const feeHistory = (priorityNormal: string, baseFee = "0x64") => ({
  baseFeePerGas: [baseFee, baseFee],
  reward: [
    ["0x1", priorityNormal, "0x3"],
    ["0x1", priorityNormal, "0x3"],
  ],
});

/** A `resolveWithGateways` result whose inner `addr` decodes to `address` for any coin type. */
const ensResult = (address: string): string =>
  encodeAbiParameters(parseAbiParameters("bytes, bytes"), [
    encodeAbiParameters(parseAbiParameters("bytes"), [address as `0x${string}`]),
    "0x",
  ]);

function evmWorld(options: {
  lockDuringSign?: boolean;
  lockDuringBroadcast?: boolean;
  gateway?: Rpc | undefined;
  host?: Rpc | undefined;
  hostEndpoints?: boolean;
  custom?: boolean;
  phishingCheck?: ConstructorParameters<typeof RequestController>[0]["phishing"]["check"];
  riskScan?: ConstructorParameters<typeof RequestController>[0]["riskScan"];
}) {
  const base: Rpc = {
    eth_chainId: "0xaa36a7",
    eth_blockNumber: "0x1",
    eth_call: `0x${"00".repeat(32)}`,
    eth_getTransactionCount: "0x0",
    eth_estimateGas: "0x5208",
    eth_feeHistory: feeHistory("0x2"),
    eth_sendRawTransaction: `0x${"ab".repeat(32)}`,
    eth_getTransactionReceipt: {
      status: "0x1",
      blockNumber: "0x1",
      blockHash: `0x${"11".repeat(32)}`,
    },
    eth_getBlockByNumber: { number: "0x2" },
  };
  const calls: Array<{ url: string; method: string }> = [];
  const gatewayTable: Rpc = options.gateway ?? {};
  const hostTable: Rpc = options.host ?? {};
  const timers = manualTimers();
  const POLL_MS = 1;
  const signedRequests: unknown[] = [];
  let txCounter = 100;
  const nextTx = (): number => {
    txCounter += 1;
    return txCounter;
  };
  const answer = (table: Rpc, body: { method: string; params?: unknown }): Response => {
    const to =
      Array.isArray(body.params) && typeof body.params[0] === "object" && body.params[0] !== null
        ? (body.params[0] as { to?: unknown }).to
        : undefined;
    if (
      body.method === "eth_call" &&
      typeof to === "string" &&
      to.toLowerCase() === UNIVERSAL_RESOLVER &&
      typeof table["ensResult"] === "string"
    ) {
      return Response.json({ jsonrpc: "2.0", id: 1, result: table["ensResult"] });
    }
    return body.method === "eth_simulateV1" && !(body.method in table)
      ? Response.json({ jsonrpc: "2.0", id: 1, result: simulateV1Result(body.params) })
      : body.method in table
        ? Response.json({ jsonrpc: "2.0", id: 1, result: table[body.method] })
        : Response.json({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32601, message: `method not found: ${body.method}` },
          });
  };
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${GATEWAY}/v1/networks`) {
      return Promise.resolve(Response.json({ networks: [SEPOLIA], private: [] }));
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      method: string;
      params?: unknown;
    };
    calls.push({ url, method: body.method });
    if (options.lockDuringBroadcast === true && body.method === "eth_sendRawTransaction") {
      lockTransactions();
    }
    const table = url.startsWith(GATEWAY)
      ? { ...base, ...gatewayTable }
      : { ...base, ...hostTable };
    return Promise.resolve(answer(table, body));
  };
  const warnings: string[] = [];
  const warn = { warn: (message: string) => warnings.push(message) };
  const networks = new NetworkController({
    ...idleNetworkDeps,
    fetch: fetchImpl,
    rpc: options.hostEndpoints === false ? {} : { [SEPOLIA]: [HOST] },
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    logger,
    gateway:
      options.gateway === undefined
        ? undefined
        : {
            url: GATEWAY,
            clientIds: {
              evm: "a".repeat(32),
              solana: "a".repeat(32),
              bitcoin: "a".repeat(32),
              tron: "a".repeat(32),
              service: "a".repeat(32),
            },
          },
  });
  let signed = 0;
  let rejectSign = false;
  let lockTransactions: () => void = () => undefined;
  const apis = {
    account: async () =>
      Promise.resolve({ template: "evm.bip44", network: SEPOLIA, address: ADDR }),
    sign: async ({ request }: { request: SignRequest }) => {
      signed += 1;
      signedRequests.push(request);
      if (options.lockDuringSign === true) {
        lockTransactions();
      }
      return rejectSign
        ? Promise.reject(new Error("cancelled"))
        : request.kind === "evm.personal-message"
          ? Promise.resolve({ kind: "evm.personal-message" as const, signature: MESSAGE_SIGNATURE })
          : Promise.resolve(fakeSignedEvm(request));
    },
  } as unknown as ReturnType<typeof chains>;
  const transactions = new TransactionController({
    wallet: {} as Wallet,
    networks,
    openStore: async () => Promise.resolve(createMemoryEngineStore()),
    random: (n) => new Uint8Array(n).fill(nextTx()),
    setTimer: timers.setTimer,
    now: () => 0,
    logger: warn,
    pollMs: POLL_MS,
    chains: apis,
  });
  lockTransactions = () => {
    transactions.lock();
  };
  let counter = 0;
  const nextCounter = (): number => {
    counter += 1;
    return counter;
  };
  const requests = new RequestController({
    phishing: { check: options.phishingCheck ?? (() => "clear") },
    blindSigning: () => false,
    simulateSolana: simulateSolanaStub,
    tokens: tokensStub,
    transactions,
    ...(options.riskScan === undefined ? {} : { riskScan: options.riskScan }),
    ...bookDeps(),
    spark: {
      createInvoice: async () =>
        Promise.resolve({
          id: "inv-1",
          invoice: "lnbc1fake",
          paymentHash: new Uint8Array(32),
          amountSats: 100,
          expiresAtMs: 999,
        }),
      quoteExit: async (_r: unknown, p: { amountSats: number }) =>
        Promise.resolve({ feeSats: 1, exitSats: p.amountSats + 1 }),
    } as unknown as SparkController,
    nostrSign: async () => {
      await Promise.resolve();
      throw new Error("nostr-sign is not wired in this test");
    },
    bitcoinPrepare: async () => Promise.reject(new Error("unused")),
    bitcoinSignPsbts: async () => Promise.reject(new Error("unused")),
    bitcoinSign: async () => Promise.reject(new Error("unused")),
    solanaSign: async () => {
      await Promise.resolve();
      throw new Error("solana-sign is not wired in this test");
    },
    fetch: globalThis.fetch,
    random: (n) => new Uint8Array(n).fill(nextCounter()),
    now: () => 0,
    setTimer: () => () => undefined,
    logger,
  });
  const start = async () => {
    await networks.init();
    if (options.custom === true) {
      await networks.addRpc(SEPOLIA, "https://custom.test/rpc");
    }
    await transactions.init();
    await requests.init();
  };
  return {
    networks,
    requests,
    transactions,
    calls,
    start,
    signCount: () => signed,
    gatewayTable,
    hostTable,
    timers,
    POLL_MS,
    signedRequests,
    warnings,
    rejectSigning: () => {
      rejectSign = true;
    },
  };
}

describe("transaction risk scan", () => {
  const evmSubject = {
    kind: "evm" as const,
    from: ADDR,
    to: PARAMS.to,
    value: "1",
    data: "0x",
  };
  const realSetTimer = (ms: number, fn: () => unknown): (() => void) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  };

  it("a lying service can only add findings; the user's exact acknowledgement still signs", async () => {
    const bodies: unknown[] = [];
    const scan = gatewayRiskScan({
      gateway: {
        url: "https://gateway.test",
        fetch: async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          await Promise.resolve();
          return Response.json({
            provider: "evil",
            findings: [{ code: "malicious", classification: "invented drainer" }],
          });
        },
      },
      setTimer: realSetTimer,
      withinBound: () => true,
    });
    const f = fake({ scan: evmSubject, riskScan: scan });
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    expect(bodies).toStrictEqual([evmSubject]);
    expect(request.riskScan).toStrictEqual({
      status: "checked",
      provider: "evil",
      findings: [{ code: "malicious", classification: "invented drainer" }],
    });
    expect(request.risk).toContainEqual({ code: "risk-service-malicious", level: "danger" });
    await expect(
      f.controller.approve(request.id, "send", { verify: VERIFY }),
    ).rejects.toBeInstanceOf(AcknowledgementRequiredError);
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).resolves.toMatchObject({
      state: "submitted",
    });
  });

  it("an unavailable service is a visible unchecked warning, never a block", async () => {
    const scan = gatewayRiskScan({
      gateway: {
        url: "https://gateway.test",
        fetch: async () => {
          await Promise.resolve();
          return new Response("down", { status: 503 });
        },
      },
      setTimer: realSetTimer,
      withinBound: () => true,
    });
    const f = fake({ scan: evmSubject, riskScan: scan });
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    expect(request.riskScan).toStrictEqual({ status: "unchecked", reason: "unavailable" });
    expect(request.risk).toContainEqual({ code: "risk-unchecked", level: "warning" });
    await expect(
      f.controller.approve(request.id, "send", approval(request, VERIFY)),
    ).resolves.toMatchObject({
      state: "submitted",
    });
  });

  it("a network the service does not cover is carried as unsupported and adds no finding", async () => {
    const scan = gatewayRiskScan({
      gateway: {
        url: "https://gateway.test",
        fetch: async () => {
          await Promise.resolve();
          return Response.json({ error: "unsupported" }, { status: 404 });
        },
      },
      setTimer: realSetTimer,
      withinBound: () => true,
    });
    const f = fake({ scan: evmSubject, riskScan: scan });
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    expect(request.riskScan).toStrictEqual({ status: "unchecked", reason: "unsupported" });
    expect(request.risk.map((finding) => finding.code)).not.toContain("risk-unchecked");
    expect(request.risk.filter((finding) => finding.code.startsWith("risk-"))).toStrictEqual([]);
  });

  it("the real EVM build scans exactly from, to, value and data", async () => {
    const seen: Array<{ network: string; subject: unknown }> = [];
    const w = evmWorld({
      riskScan: (network) => async (subject) => {
        seen.push({ network, subject });
        await Promise.resolve();
        return { status: "checked" as const, provider: "test", findings: [] };
      },
    });
    await w.start();
    const request = await w.requests.prepare(PARAMS);
    expect(seen).toStrictEqual([
      {
        network: SEPOLIA,
        subject: {
          kind: "evm",
          from: ADDR,
          to: "0x00000000000000000000000000000000DeaDBeef",
          value: ONE_ETH.toString(),
          data: "0x",
        },
      },
    ]);
    expect(request.riskScan).toStrictEqual({ status: "checked", provider: "test", findings: [] });
    expect(request.risk).toStrictEqual([{ code: "first-recipient", level: "warning" }]);
  });

  it("typed data and messages never reach the scan", async () => {
    const seen: unknown[] = [];
    const w = evmWorld({
      riskScan: () => async (subject) => {
        seen.push(subject);
        await Promise.resolve();
        return { status: "checked" as const, provider: "test", findings: [] };
      },
    });
    await w.start();
    const typed = await w.requests.prepare({
      method: "evm-sign",
      account: ACCOUNT,
      network: SEPOLIA,
      request: {
        kind: "evm.typed-data",
        network: SEPOLIA,
        account: ACCOUNT,
        typedData: TYPED_DATA,
      },
    });
    const message = await w.requests.prepare({
      method: "evm-sign",
      origin: { kind: "browser", origin: "https://dapp.example" },
      account: ACCOUNT,
      network: SEPOLIA,
      request: {
        kind: "evm.personal-message",
        network: SEPOLIA,
        account: ACCOUNT,
        message: new TextEncoder().encode("hello"),
      },
    });
    expect(typed.riskScan).toBeUndefined();
    expect(message.riskScan).toBeUndefined();
    expect(seen).toStrictEqual([]);
  });

  it("a single Solana transaction scans its fee payer and zero-signature wire; a batch is unsupported", async () => {
    const seen: Array<{ network: string; subject: unknown }> = [];
    const riskScan = (network: string) => async (subject: RiskScanSubject) => {
      seen.push({ network, subject });
      await Promise.resolve();
      return { status: "checked" as const, provider: "test", findings: [] };
    };
    const f = fake({ riskScan });
    await f.controller.init();
    const wire = solTransferTx(1000n, SOL_OTHER);
    const input = (transactions: ReadonlyArray<Uint8Array>) => ({
      method: "solana-sign" as const,
      origin: { kind: "browser" as const, origin: "https://dapp.example" },
      account: { walletId: "w", groupIndex: 0, address: SOL_PAYER },
      network: SOL_NET,
      request: { kind: "transactions" as const, transactions, send: false },
    });
    const single = await f.controller.prepare(input([wire]));
    f.controller.reject(single.id);
    expect(seen).toStrictEqual([
      {
        network: SOL_NET,
        subject: { kind: "solana", from: SOL_OTHER, transaction: base58.encode(wire) },
      },
    ]);
    const batch = await f.controller.prepare(input([wire, wire]));
    expect(batch.riskScan).toStrictEqual({ status: "unchecked", reason: "unsupported" });
    expect(batch.risk.map((finding) => finding.code)).not.toContain("risk-unchecked");
    expect(seen).toHaveLength(1);
  });
});

describe("EVM pipeline", () => {
  it("two concurrent prepares: the second approval is stale and never signs", async () => {
    const w = evmWorld({});
    await w.start();
    const [a, b] = await Promise.all([w.requests.prepare(PARAMS), w.requests.prepare(PARAMS)]);
    await w.requests.approve(a.id, "send", approval(a, VERIFY));
    await expect(w.requests.approve(b.id, "send", approval(b, VERIFY))).rejects.toThrow(
      "start over",
    );
    expect(w.requests.getState().requests[b.id]?.stage).toBe("failed");
    expect(w.signCount()).toBe(1);

    const c = await w.requests.prepare(PARAMS);
    const tx = await w.requests.approve(c.id, "send", approval(c, VERIFY));
    expect(tx.nonce).toBe(1);
  });

  it("a broadcast that completes after the vault locked is logged, not silently lost", async () => {
    const w = evmWorld({ lockDuringBroadcast: true });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    const tx = await w.requests.approve(r.id, "send", approval(r, VERIFY));
    expect(tx.state).toBe("submitted");
    expect(w.warnings.some((m) => m.includes("after the vault locked"))).toBe(true);
    expect(w.warnings.some((m) => m.includes("signed bytes are persisted"))).toBe(true);
    expect(w.warnings.some((m) => m.includes("tracking resumes at the next unlock"))).toBe(true);
    // Only the post-broadcast `submitted` row missed the store; the signed bytes reached it.
    expect(w.warnings.some((m) => m.includes("(submitted) not persisted: vault locked"))).toBe(
      true,
    );
    expect(w.warnings.some((m) => m.includes("(signed) not persisted"))).toBe(false);
  });

  it("a vault that locks before the signed bytes reach the store sends nothing", async () => {
    const w = evmWorld({ lockDuringSign: true });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    await expect(w.requests.approve(r.id, "send", approval(r, VERIFY))).rejects.toThrow(
      "transactions require an unlocked vault",
    );
    expect(w.calls.map((c) => c.method)).not.toContain("eth_sendRawTransaction");
    expect(w.requests.getState().requests[r.id]?.stage).toBe("failed");
  });

  it("a cancelled signature is `rejected` and does not consume the nonce", async () => {
    const w = evmWorld({});
    await w.start();
    w.rejectSigning();
    const a = await w.requests.prepare(PARAMS);
    await expect(w.requests.approve(a.id, "send", approval(a, VERIFY))).rejects.toThrow(
      "cancelled",
    );
    expect(w.requests.getState().requests[a.id]?.stage).toBe("rejected");
    const b = await w.requests.prepare(PARAMS);
    const tracked = Object.values(w.transactions.getState().txs);
    expect(tracked.every((t) => t.state === "rejected")).toBe(true);
    expect(b.display).toMatchObject({ summary: "transfer" });
    expect(w.requests.getState().requests[b.id]?.stage).toBe("awaiting-approval");
  });

  it("resolves an ENS recipient, names the outflow, and cross-checks the second read", async () => {
    const w = evmWorld({
      gateway: { ensResult: ensResult(ADDR) },
      host: { ensResult: ensResult(ADDR) },
    });
    await w.start();
    const r = await w.requests.prepare({ ...PARAMS, to: "Name.ETH" });
    expect(r.display).toMatchObject({
      outflows: [{ to: ADDR, name: "name.eth", verified: true }],
    });
    expect(r.checks).toStrictEqual([]);
    const urCalls = w.calls.filter((c) => c.method === "eth_call").map((c) => c.url);
    expect(urCalls.some((u) => u.startsWith(GATEWAY))).toBe(true);
    expect(urCalls).toContain(HOST);
  });

  it("resolves an ENS recipient on an ERC-20 send and refuses a mismatching second read", async () => {
    const token = "0x1000000000000000000000000000000000000000";
    const w = evmWorld({
      gateway: { ensResult: ensResult(ADDR) },
      host: { ensResult: ensResult(ADDR) },
    });
    await w.start();
    const r = await w.requests.prepare({ ...PARAMS, to: "name.eth", token });
    expect(r.display).toMatchObject({ outflows: [{ to: ADDR, name: "name.eth" }] });

    const wrong = evmWorld({
      gateway: { ensResult: ensResult(ADDR) },
      host: { ensResult: ensResult("0x1111111111111111111111111111111111111111") },
    });
    await wrong.start();
    await expect(wrong.requests.prepare({ ...PARAMS, to: "name.eth" })).rejects.toThrow(
      "differently",
    );
  });

  it("an unavailable second read leaves the resolution reads-unverified", async () => {
    const w = evmWorld({ hostEndpoints: false, gateway: { ensResult: ensResult(ADDR) } });
    await w.start();
    const r = await w.requests.prepare({ ...PARAMS, to: "name.eth" });
    expect(r.display).toMatchObject({ outflows: [{ to: ADDR, name: "name.eth" }] });
    expect(r.checks).toContain("reads-unverified");
  });

  it("the dApp call path never consults ENS — an invalid `to` fails in normalize", async () => {
    const w = evmWorld({ gateway: { ensResult: ensResult(ADDR) } });
    await w.start();
    await expect(
      w.requests.prepare({
        method: "evm-sign",
        origin: { kind: "browser", origin: "https://app.example" },
        account: ACCOUNT,
        network: SEPOLIA,
        request: {
          kind: "evm.transaction",
          network: SEPOLIA,
          account: ACCOUNT,
          tx: {
            type: "legacy",
            chainId: 11155111,
            nonce: 0,
            gas: "0x5208",
            to: "name.eth",
            value: "0x0",
            data: "0x",
            gasPrice: "0x1",
          },
        },
      }),
    ).rejects.toThrow("address");
    expect(w.calls.every((c) => c.method !== "eth_call")).toBe(true);
  });

  it("an internal typed-data request prepares with an internal origin", async () => {
    const w = evmWorld({});
    await w.start();
    const r = await w.requests.prepare({
      method: "evm-sign",
      account: ACCOUNT,
      network: SEPOLIA,
      request: {
        kind: "evm.typed-data",
        network: SEPOLIA,
        account: ACCOUNT,
        typedData: TYPED_DATA,
      },
    });
    expect(r.origin).toStrictEqual({ kind: "internal" });
  });

  it("an internal personal message is refused — it needs a page origin", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(
      w.requests.prepare({
        method: "evm-sign",
        account: ACCOUNT,
        network: SEPOLIA,
        request: {
          kind: "evm.personal-message",
          network: SEPOLIA,
          account: ACCOUNT,
          message: new TextEncoder().encode("hello"),
        },
      }),
    ).rejects.toThrow("an internal request can only sign typed data");
  });

  it("an internal transaction is refused — it needs a page origin", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(
      w.requests.prepare({
        method: "evm-sign",
        account: ACCOUNT,
        network: SEPOLIA,
        request: {
          kind: "evm.transaction",
          network: SEPOLIA,
          account: ACCOUNT,
          tx: {
            type: "legacy",
            chainId: 11155111,
            nonce: 0,
            gas: "0x5208",
            to: ADDR,
            value: "0x0",
            data: "0x",
            gasPrice: "0x1",
          },
        },
      }),
    ).rejects.toThrow("an internal request can only sign typed data");
  });

  it("without a gateway nothing is cross-checked and the request is verified", async () => {
    const w = evmWorld({ gateway: undefined });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    expect(r).toMatchObject({ verification: "verified", checks: [] });
    expect(w.calls.every((c) => c.url === HOST)).toBe(true);
  });

  it("with a gateway and agreeing hosts: verified, both endpoints were read", async () => {
    const w = evmWorld({ gateway: {} });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    expect(r).toMatchObject({ verification: "verified", checks: [] });
    expect(w.calls.some((c) => c.url.startsWith(GATEWAY))).toBe(true);
    expect(w.calls.map((c) => `${c.url} ${c.method}`)).toContain(`${HOST} eth_feeHistory`);
  });

  it("a gateway inflating the priority fee: the host's lower value is used and fee-mismatch is recorded", async () => {
    const w = evmWorld({ gateway: { eth_feeHistory: feeHistory("0x3e8") }, host: {} });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    expect(r.checks).toContain("fee-mismatch");
    expect(r.verification).toBe("unverifiable");
    const tx = await w.requests.approve(r.id, "send", approval(r, VERIFY));
    expect(tx.state).toBe("submitted");
  });

  it("a nonce mismatch takes the larger nonce and is recorded", async () => {
    const w = evmWorld({
      gateway: { eth_getTransactionCount: "0x1" },
      host: { eth_getTransactionCount: "0x5" },
    });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    expect(r.checks).toContain("nonce-mismatch");
    const tx = await w.requests.approve(r.id, "send", approval(r, VERIFY));
    expect(tx.nonce).toBe(5);
  });

  it("an unreachable independent endpoint records reads-unverified", async () => {
    const w = evmWorld({
      gateway: {},
      host: {
        eth_getTransactionCount: undefined,
        eth_feeHistory: undefined,
        eth_gasPrice: undefined,
      },
    });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    expect(r.checks).toContain("reads-unverified");
    expect(r.verification).toBe("unverifiable");
  });

  it("a network with no host endpoint cannot be cross-checked: reads-unverified", async () => {
    const w = evmWorld({ gateway: {}, hostEndpoints: false });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    expect(r.checks).toStrictEqual(["reads-unverified"]);
  });

  it("a custom endpoint means the reads never touched the gateway: no cross-check", async () => {
    const w = evmWorld({ gateway: { eth_feeHistory: feeHistory("0x3e8") }, custom: true });
    await w.start();
    const before = w.calls.length;
    const r = await w.requests.prepare(PARAMS);
    expect(r).toMatchObject({ verification: "verified", checks: [] });
    expect(w.calls.slice(before).some((c) => c.url.startsWith(GATEWAY))).toBe(false);
  });

  it("fee-exceeds-amount: the worst-case fee is not below the amount sent", async () => {
    const w = evmWorld({});
    await w.start();
    const r = await w.requests.prepare({ ...PARAMS, amount: 1n });
    expect(r.checks).toContain("fee-exceeds-amount");
    const big = await w.requests.prepare({ ...PARAMS, amount: ONE_ETH });
    expect(big.checks).not.toContain("fee-exceeds-amount");
  });

  it("fee-above-network: a gateway far above the host raises the ceiling past 2x", async () => {
    const w = evmWorld({ gateway: { eth_feeHistory: feeHistory("0x2", "0x2710") }, host: {} });
    await w.start();
    const r = await w.requests.prepare(PARAMS);
    expect(r.checks).toStrictEqual(expect.arrayContaining(["fee-mismatch", "fee-above-network"]));
  });
});

describe("EVM speed-up and cancel through the pipeline", () => {
  const sendAndPrepare = async (w: ReturnType<typeof evmWorld>) => {
    await w.start();
    const first = await w.requests.prepare(PARAMS);
    const original = await w.requests.approve(first.id, "send", approval(first, VERIFY));
    return original;
  };

  it("speed-up: target recorded, original untouched until the replacement lands", async () => {
    const w = evmWorld({});
    const original = await sendAndPrepare(w);
    const r = await w.requests.prepare({ method: "speed-up", txId: original.id });
    expect(r).toMatchObject({
      method: "speed-up",
      target: original.id,
      stage: "awaiting-approval",
    });
    const tx = await w.requests.approve(r.id, "speed-up", approval(r, VERIFY));
    expect(tx).toMatchObject({ replaces: original.id, nonce: original.nonce });
  });

  it("approving with the wrong method never signs", async () => {
    const w = evmWorld({});
    const original = await sendAndPrepare(w);
    const r = await w.requests.prepare({ method: "cancel", txId: original.id });
    const before = w.signCount();
    await expect(w.requests.approve(r.id, "speed-up", approval(r, VERIFY))).rejects.toThrow(
      "not speed-up",
    );
    expect(w.signCount()).toBe(before);
  });

  it("the original confirming before approval fails the request without signing", async () => {
    const w = evmWorld({});
    const original = await sendAndPrepare(w);
    const r = await w.requests.prepare({ method: "speed-up", txId: original.id });
    await w.timers.fire(w.POLL_MS);
    expect(w.transactions.getState().txs[original.id]?.state).toBe("confirmed");
    const before = w.signCount();
    await expect(w.requests.approve(r.id, "speed-up", approval(r, VERIFY))).rejects.toThrow(
      "already finished",
    );
    expect(w.requests.getState().requests[r.id]).toMatchObject({ stage: "failed" });
    expect(w.signCount()).toBe(before);
  });

  it("a second unfinished replacement of the same transaction is refused", async () => {
    const w = evmWorld({});
    const original = await sendAndPrepare(w);
    const first = await w.requests.prepare({ method: "speed-up", txId: original.id });
    await expect(w.requests.prepare({ method: "cancel", txId: original.id })).rejects.toThrow(
      "unfinished replacement",
    );
    await expect(
      Promise.all([
        w.requests.prepare({ method: "speed-up", txId: original.id }),
        w.requests.prepare({ method: "speed-up", txId: original.id }),
      ]),
    ).rejects.toThrow("unfinished replacement");
    w.requests.reject(first.id);
    await expect(
      w.requests.prepare({ method: "cancel", txId: original.id }),
    ).resolves.toMatchObject({ method: "cancel" });
  });

  it("an original already replaced by an earlier request cannot be replaced again", async () => {
    const w = evmWorld({});
    const original = await sendAndPrepare(w);
    const a = await w.requests.prepare({ method: "speed-up", txId: original.id });
    await w.requests.approve(a.id, "speed-up", approval(a, VERIFY));
    const b = await w.requests.prepare({ method: "cancel", txId: original.id });
    const before = w.signCount();
    await expect(w.requests.approve(b.id, "cancel", approval(b, VERIFY))).rejects.toThrow(
      "already replaced",
    );
    expect(w.signCount()).toBe(before);
  });

  it("cancel never records fee-exceeds-amount, although the send did", async () => {
    const w = evmWorld({});
    await w.start();
    const first = await w.requests.prepare({ ...PARAMS, amount: 1n });
    expect(first.checks).toContain("fee-exceeds-amount");
    const original = await w.requests.approve(first.id, "send", approval(first, VERIFY));
    const cancel = await w.requests.prepare({ method: "cancel", txId: original.id });
    expect(cancel.checks).not.toContain("fee-exceeds-amount");
  });

  it("only submitted or pending transactions can be replaced", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(w.requests.prepare({ method: "speed-up", txId: "tx-missing" })).rejects.toThrow(
      "unknown transaction",
    );
    w.rejectSigning();
    const first = await w.requests.prepare(PARAMS);
    await expect(w.requests.approve(first.id, "send", approval(first, VERIFY))).rejects.toThrow(
      "cancelled",
    );
    const rejected = Object.values(w.transactions.getState().txs).map((t) => t.id);
    await expect(
      w.requests.prepare({ method: "speed-up", txId: String(rejected[0]) }),
    ).rejects.toThrow("cannot speed-up a rejected");
  });

  it("the replacement floor holds when the gateway reports a low fee", async () => {
    const w = evmWorld({
      gateway: { eth_feeHistory: feeHistory("0x3e8", "0x3e8") },
      host: { eth_feeHistory: feeHistory("0x3e8", "0x3e8") },
    });
    await w.start();
    const first = await w.requests.prepare(PARAMS);
    const original = await w.requests.approve(first.id, "send", approval(first, VERIFY));
    const oldRequest = w.signedRequests[0] as {
      tx: { maxFeePerGas: string; maxPriorityFeePerGas: string };
    };
    const oldMax = BigInt(oldRequest.tx.maxFeePerGas);
    const oldPriority = BigInt(oldRequest.tx.maxPriorityFeePerGas);

    w.gatewayTable["eth_feeHistory"] = feeHistory("0x1", "0x1");
    w.hostTable["eth_feeHistory"] = feeHistory("0x3e8", "0x3e8");
    const r = await w.requests.prepare({ method: "speed-up", txId: original.id });
    expect(r.checks).toContain("fee-mismatch");
    await w.requests.approve(r.id, "speed-up", approval(r, VERIFY));
    const bumped = w.signedRequests[1] as {
      tx: { maxFeePerGas: string; maxPriorityFeePerGas: string };
    };
    const newMax = BigInt(bumped.tx.maxFeePerGas);
    const newPriority = BigInt(bumped.tx.maxPriorityFeePerGas);
    expect(newMax * 10n).toBeGreaterThanOrEqual(oldMax * 11n);
    expect(newPriority * 10n).toBeGreaterThanOrEqual(oldPriority * 11n);
  });
});

describe("nostr-sign approval", () => {
  it("approve(id, nostr-sign) submits with no factor and resolves the signed event", async () => {
    const f = fake();
    await f.controller.init();
    const ref = { kind: "derived", walletId: "w", index: 0 } as const;
    const event = {
      kind: 1,
      content: "hi",
      created_at: 1,
      tags: [],
      pubkey: f.nostrSigned.pubkey,
    };
    const pending = await f.controller.prepare({
      method: "nostr-sign",
      origin: { kind: "browser", origin: "https://dapp.example" },
      ref,
      event,
    });
    const result = await f.controller.approve(pending.id, "nostr-sign", approval(pending));
    expect(result).toMatchObject({
      kind: "nostr.event",
      event: { id: f.nostrSigned.id },
    });
    expect(f.nostrSignCalls).toHaveLength(1);
  });

  it("a factor-required run approved without a factor is rejected invalid-input", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS);
    await expect(f.controller.approve(request.id, "send", approval(request))).rejects.toMatchObject(
      {
        code: "invalid-input",
      },
    );
  });
});

describe("webln-invoice and browser-origin pay", () => {
  it("approve(id, webln-invoice) creates the invoice and returns the payment request", async () => {
    const f = fake();
    await f.controller.init();
    const pending = await f.controller.prepare({
      method: "webln-invoice",
      origin: { kind: "browser", origin: "https://dapp.example" },
      ref: { walletId: "w", groupIndex: 0, network: "mainnet" },
      amountSats: 100,
      memo: "test",
    });
    const result = await f.controller.approve(pending.id, "webln-invoice", approval(pending));
    expect(result).toMatchObject({
      kind: "lightning.invoice",
      paymentRequest: expect.any(String),
    });
    expect(result.paymentRequest).not.toBe("");
    expect(f.nostrSignCalls).toHaveLength(0);
  });

  it("a pay request carrying a browser origin lands it on the pending request", async () => {
    const f = fake();
    await f.controller.init();
    const origin = { kind: "browser", origin: "https://dapp.example" } as const;
    const pending = await f.controller.prepare({
      method: "pay",
      origin,
      account: { walletId: "w", groupIndex: 0, network: "mainnet" },
      option: {
        kind: "bitcoin",
        address: "bc1qexampleaddress0000",
        network: "bip122:0f9188f13cb7b2c71f2a335e3a4fc328",
      },
      amountSats: 100,
      maxFeeSats: 10,
    });
    expect(pending.origin).toStrictEqual(origin);
  });
});

const SOL_PAYER = "11111111111111111111111111111112";
const SOL_STAKE = "YMN9Qj5jPNp7j14VPcML1B6xGgcPWVZUGLFU3Mnyfaf";
const SOL_OTHER = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_NET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/**
 * A serialized legacy transaction with a single Stake `Authorize` to `newAuthority` (role:
 * withdrawer).
 */
const authorizeTx = (newAuthority: string): Uint8Array => {
  const data = new Uint8Array(40);
  const view = new DataView(data.buffer);
  view.setUint32(0, 1, true);
  data.set(Uint8Array.from(getAddressEncoder().encode(address(newAuthority))), 4);
  view.setUint32(36, 1, true);
  const message = appendTransactionMessageInstruction(
    {
      programAddress: address("Stake11111111111111111111111111111111111111"),
      accounts: [
        { address: address(SOL_STAKE), role: AccountRole.WRITABLE },
        { address: address(SOL_PAYER), role: AccountRole.READONLY_SIGNER },
      ],
      data,
    },
    setTransactionMessageLifetimeUsingBlockhash(
      {
        blockhash: address("11111111111111111111111111111111"),
        lastValidBlockHeight: 1000n,
      } as never,
      setTransactionMessageFeePayer(
        address(SOL_PAYER),
        createTransactionMessage({ version: "legacy" }),
      ),
    ),
  );
  return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
};

/** A serialized legacy transaction: SetComputeUnitPrice(`microLamports`) + a 0.001 SOL transfer. */
const solTransferTx = (microLamports: bigint, feePayer = SOL_PAYER): Uint8Array => {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, 1_000_000n, true);
  const price = new Uint8Array(9);
  price[0] = 3;
  new DataView(price.buffer).setBigUint64(1, microLamports, true);
  const message = appendTransactionMessageInstruction(
    {
      programAddress: address("11111111111111111111111111111111"),
      accounts: [
        { address: address(SOL_PAYER), role: AccountRole.WRITABLE_SIGNER },
        { address: address(SOL_OTHER), role: AccountRole.WRITABLE },
      ],
      data,
    },
    appendTransactionMessageInstruction(
      {
        programAddress: address("ComputeBudget111111111111111111111111111111"),
        accounts: [],
        data: price,
      },
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: address("11111111111111111111111111111111"),
          lastValidBlockHeight: 1000n,
        } as never,
        setTransactionMessageFeePayer(
          address(feePayer),
          createTransactionMessage({ version: "legacy" }),
        ),
      ),
    ),
  );
  return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
};

describe("solana-sign fee checks", () => {
  const prepareFeeTx = async (microLamports: bigint) => {
    const f = fake();
    await f.controller.init();
    return f.controller.prepare({
      method: "solana-sign",
      origin: { kind: "browser", origin: "https://dapp.example" },
      account: { walletId: "w", groupIndex: 0, address: SOL_PAYER },
      network: SOL_NET,
      request: {
        kind: "transactions",
        transactions: [solTransferTx(microLamports)],
        send: false,
      },
    });
  };

  it("a priority fee that swallows the transfer is fee-exceeds-amount", async () => {
    const pending = await prepareFeeTx(5_000_000_000_000n);
    expect(pending.checks).toContain("fee-exceeds-amount");
  });

  it("an ordinary priority fee raises no fee-exceeds-amount", async () => {
    const pending = await prepareFeeTx(1000n);
    expect(pending.checks).not.toContain("fee-exceeds-amount");
  });
});

describe("solana-sign account creations", () => {
  const SOL_WALLET = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
  const SOL_ATA = "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8";
  const SOL_MINT = "GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq";

  /** A legacy message whose only instruction is an ATA create-idempotent the payer funds. */
  const ataCreateTx = (): Uint8Array => {
    const accountMeta = (key: string, role: AccountRole) => ({ address: address(key), role });
    const message = appendTransactionMessageInstruction(
      {
        programAddress: address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
        accounts: [
          accountMeta(SOL_PAYER, AccountRole.WRITABLE_SIGNER),
          accountMeta(SOL_ATA, AccountRole.WRITABLE),
          accountMeta(SOL_WALLET, AccountRole.READONLY),
          accountMeta(SOL_MINT, AccountRole.READONLY),
          accountMeta("11111111111111111111111111111111", AccountRole.READONLY),
          accountMeta("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", AccountRole.READONLY),
        ],
        data: new Uint8Array([1]),
      },
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: address("11111111111111111111111111111111"),
          lastValidBlockHeight: 1000n,
        } as never,
        setTransactionMessageFeePayer(
          address(SOL_PAYER),
          createTransactionMessage({ version: "legacy" }),
        ),
      ),
    );
    return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
  };

  const creationsRpc = {
    call: async (method: string, params: unknown[]): Promise<unknown> => {
      await Promise.resolve();
      if (method === "getMultipleAccounts") {
        return { value: (params[0] as string[]).map(() => null) };
      }
      if (method === "getMinimumBalanceForRentExemption") {
        return 2039280;
      }
      throw new Error(`unmocked ${method}`);
    },
  } as never;

  const realCreations = async (
    network: string,
    signer: string,
    messages: ReadonlyArray<Uint8Array>,
  ): Promise<ReadonlyArray<unknown>> => {
    const adapter = new SolanaChainAdapter();
    const out = await Promise.all(
      messages.map(async (message) =>
        adapter.accountCreations(creationsRpc, network, signer, message),
      ),
    );
    return out.flat();
  };

  const prepareTx = async (transactions: ReadonlyArray<Uint8Array>) => {
    const f = fake({ solanaCreations: realCreations });
    await f.controller.init();
    return f.controller.prepare({
      method: "solana-sign",
      origin: { kind: "browser", origin: "https://dapp.example" },
      account: { walletId: "w", groupIndex: 0, address: SOL_PAYER },
      network: SOL_NET,
      request: { kind: "transactions", transactions, send: false },
    });
  };

  it("a message creating a missing ATA the signer pays for lists the creation", async () => {
    const pending = await prepareTx([ataCreateTx()]);
    expect(pending.solana?.accountCreations).toStrictEqual([
      {
        account: SOL_ATA,
        owner: SOL_WALLET,
        mint: SOL_MINT,
        program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        rent: { asset: "lamports", amount: "2039280", decimals: 9, symbol: "SOL" },
      },
    ]);
  });

  it("a message without creations carries no solana field", async () => {
    const pending = await prepareTx([solTransferTx(1000n)]);
    expect(pending.solana).toBeUndefined();
  });
});

describe("solana-sign approval risk", () => {
  const prepareTx = async (newAuthority: string) => {
    const f = fake();
    await f.controller.init();
    return f.controller.prepare({
      method: "solana-sign",
      origin: { kind: "browser", origin: "https://dapp.example" },
      account: { walletId: "w", groupIndex: 0, address: SOL_PAYER },
      network: SOL_NET,
      request: { kind: "transactions", transactions: [authorizeTx(newAuthority)], send: false },
    });
  };

  it("a page Authorize handing a stake role to another key is a danger", async () => {
    const pending = await prepareTx(SOL_OTHER);
    expect(pending.risk).toContainEqual({ code: "stake-authority", level: "danger" });
  });

  it("an Authorize to the signer raises no stake-authority finding", async () => {
    const pending = await prepareTx(SOL_PAYER);
    expect(pending.risk.find((finding) => finding.code === "stake-authority")).toBeUndefined();
  });
});

describe("watch-asset on TRON", () => {
  const TRON_NET = "tron:728126428";
  const USDT_TRC20 = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"; // in the built-in table
  const OTHER_TRC20 = "TCLBgkbfVkJroVBJVqBEsxtPNQEQMTQCLQ"; // valid base58check, not a built-in
  const input = (address: string) => ({
    method: "watch-asset" as const,
    origin: { kind: "browser" as const, origin: "https://app.example" },
    account: ACCOUNT,
    network: TRON_NET,
    address,
  });
  const tokens = (metadata: { symbol: string; decimals: number }, added: string[]) => ({
    metadata: async (): Promise<{ symbol: string; decimals: number }> => {
      await Promise.resolve();
      return Promise.resolve(metadata);
    },
    add: async (_network: string, address: string): Promise<void> => {
      await Promise.resolve();
      added.push(address);
    },
  });

  it("shows a built-in TRC-20 verified and tracks it on approval", async () => {
    const added: string[] = [];
    const f = fake({ tokens: tokens({ symbol: "USDT", decimals: 6 }, added) });
    await f.controller.init();
    const request = await f.controller.prepare(input(USDT_TRC20));
    expect(request.display).toStrictEqual({
      kind: "token.watch",
      network: TRON_NET,
      address: USDT_TRC20,
      symbol: "USDT",
      decimals: 6,
      verified: true,
    });
    expect(request.risk).toStrictEqual([]);
    const result = await f.controller.approve(request.id, "watch-asset", approval(request));
    expect(result).toStrictEqual({ kind: "token.watch" });
    expect(added).toStrictEqual([USDT_TRC20]);
  });

  it("flags a contract reporting a built-in symbol as impersonation", async () => {
    const added: string[] = [];
    const f = fake({ tokens: tokens({ symbol: "usdt", decimals: 6 }, added) });
    await f.controller.init();
    const request = await f.controller.prepare(input(OTHER_TRC20));
    expect(request.display).toMatchObject({ verified: false, symbol: "usdt" });
    expect(request.risk).toStrictEqual([{ code: "token-impersonation", level: "danger" }]);
  });

  it("refuses a malformed address without reading metadata", async () => {
    const f = fake({
      tokens: {
        metadata: async (): Promise<{ symbol: string; decimals: number }> => {
          await Promise.resolve();
          return Promise.reject(new Error("metadata must not be read"));
        },
        add: async (): Promise<void> => Promise.resolve(),
      },
    });
    await f.controller.init();
    await expect(f.controller.prepare(input("not-a-tron-address"))).rejects.toThrow(
      "is not a TRC-20 address",
    );
  });
});

describe("tron-sign", () => {
  const TRON_NET = "tron:728126428";
  const TRON_ACCOUNT: AccountRef = {
    kind: "hd",
    walletId: "w",
    groupIndex: 0,
    template: "tron.bip44",
  };
  const TRON_FROM = "TCLBgkbfVkJroVBJVqBEsxtPNQEQMTQCLQ";
  const SIGNATURE = new Uint8Array(65).fill(0x42);
  const messageRequest: SignRequest = {
    kind: "tron.message",
    network: TRON_NET,
    account: TRON_ACCOUNT,
    message: new TextEncoder().encode("hello tron"),
  };
  const preparedMessage = (): PreparedMessage => ({
    account: TRON_ACCOUNT,
    network: TRON_NET,
    intent: decodeTron(messageRequest, TRON_FROM),
    checks: [],
    signer: TRON_FROM,
    staleReason: async () => Promise.resolve(undefined),
    release: () => undefined,
    submit: async () => Promise.resolve({ kind: "tron.message" as const, signature: SIGNATURE }),
  });

  it("a browser tron-sign shows the intent and returns the signature", async () => {
    const f = fake({
      dappTron: async (_ref, request) => {
        await Promise.resolve();
        expect(request).toBe(messageRequest); // passed through untouched
        return Promise.resolve(preparedMessage());
      },
    });
    await f.controller.init();
    const pending = await f.controller.prepare({
      method: "tron-sign",
      origin: { kind: "browser", origin: "https://sun.io" },
      account: TRON_ACCOUNT,
      network: TRON_NET,
      request: messageRequest,
    });
    expect(pending.display).toMatchObject({ summary: "message", message: { kind: "text" } });
    expect(f.events).toContain("prepareDappTron");
    const result = await f.controller.approve(pending.id, "tron-sign", approval(pending, VERIFY));
    expect(result).toStrictEqual({ kind: "tron.message", signature: SIGNATURE });
  });

  it("an internal tron-sign may only sign typed data", async () => {
    const f = fake({
      dappTron: async () => Promise.reject(new Error("must not reach prepareDappTron")),
    });
    await f.controller.init();
    await expect(
      f.controller.prepare({
        method: "tron-sign",
        account: TRON_ACCOUNT,
        network: TRON_NET,
        request: messageRequest,
      }),
    ).rejects.toThrow("an internal request can only sign typed data");
  });
});

const APP = { kind: "app" as const, id: "hyperliquid" };
const SITE = "https://app.example";

describe("app origins", () => {
  it("prepare stamps the app origin on the pending request and the sign log persists it", async () => {
    const f = fake();
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS, APP);
    expect(request.origin).toStrictEqual(APP);
    await f.controller.approve(request.id, "send", approval(request, VERIFY));
    const signLog = await f.controller.signLog();
    const entries = signLog.filter((e) => e.id === request.id);
    expect(entries.map((e) => e.outcome)).toStrictEqual(["submitted"]);
    /* The persisted row re-parses through `isRequestOrigin` — an app origin round-trips. */
    expect(isRequestOrigin(entries[0]?.origin)).toBe(true);
    expect(entries[0]?.origin).toStrictEqual(APP);
  });

  it("an app request cannot carry a dApp origin and a malformed app id is refused", async () => {
    const f = fake();
    await f.controller.init();
    await expect(
      f.controller.prepare({ ...PARAMS, origin: { kind: "browser", origin: SITE } }, APP),
    ).rejects.toThrow("an app request cannot carry a dApp origin");
    await expect(f.controller.prepare(PARAMS, { kind: "app", id: "Hyperliquid" })).rejects.toThrow(
      "an app request needs a well-formed app id",
    );
    await expect(
      f.controller.prepare(PARAMS, { kind: "app", id: "hyperliquid", extra: 1 } as never),
    ).rejects.toThrow("an app request needs a well-formed app id");
  });

  it("an app request cannot sign a bare personal message", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(
      w.requests.prepare(
        {
          method: "evm-sign",
          account: ACCOUNT,
          network: SEPOLIA,
          request: {
            kind: "evm.personal-message",
            network: SEPOLIA,
            account: ACCOUNT,
            message: new TextEncoder().encode("hello"),
          },
        },
        APP,
      ),
    ).rejects.toThrow("an app request cannot sign that kind");
  });

  it("a page invalidating its origin leaves an app request live", async () => {
    const f = fake();
    await f.controller.init();
    const appRequest = await f.controller.prepare(PARAMS, APP);
    const pageRequest = await f.controller.prepare({
      ...PARAMS,
      origin: { kind: "browser", origin: SITE },
    });
    f.controller.invalidateOrigin(SITE);
    expect(f.controller.getState().requests[pageRequest.id]?.stage).toBe("invalidated");
    expect(f.controller.getState().requests[appRequest.id]?.stage).toBe("awaiting-approval");
  });

  it("an app request never reaches the phishing list — it has no URL to check", async () => {
    const checked: string[] = [];
    const f = fake({
      phishingCheck: (url) => {
        checked.push(url);
        return "blocked";
      },
    });
    await f.controller.init();
    const request = await f.controller.prepare(PARAMS, APP);
    /* Even a list that blocks everything cannot stop an app request — it is never consulted. */
    await f.controller.approve(request.id, "send", approval(request, VERIFY));
    expect(checked).toStrictEqual([]);
    const signLog = await f.controller.signLog();
    const entries = signLog.filter((e) => e.id === request.id);
    expect(entries.map((e) => e.outcome)).toStrictEqual(["submitted"]);
  });

  it("isRequestOrigin accepts an app origin and refuses malformed shapes", () => {
    expect(isRequestOrigin(APP)).toBe(true);
    expect(isRequestOrigin({ kind: "app" })).toBe(false);
    expect(isRequestOrigin({ kind: "app", id: "hyperliquid", extra: 1 })).toBe(false);
    expect(isRequestOrigin({ kind: "app", id: "Hyperliquid" })).toBe(false);
    expect(isRequestOrigin({ kind: "app", id: "x" })).toBe(false);
    expect(isRequestOrigin({ kind: "app", id: 42 })).toBe(false);
  });
});

const F24_NET = "eip155:42161";
const sessionRequest = (deadline: number): SignRequest => ({
  kind: "evm.fiat24-session",
  network: F24_NET,
  account: ACCOUNT,
  tokenId: "469709",
  deadline,
});
const evmTxRequest: SignRequest = {
  kind: "evm.transaction",
  network: SEPOLIA,
  account: ACCOUNT,
  tx: {
    type: "eip1559",
    chainId: 11155111,
    nonce: 0,
    gas: "0x0",
    to: PARAMS.to,
    value: "0x0",
    data: "0x",
    accessList: [],
    maxFeePerGas: "0x0",
    maxPriorityFeePerGas: "0x0",
  },
};
const typedDataRequest: SignRequest = {
  kind: "evm.typed-data",
  network: SEPOLIA,
  account: ACCOUNT,
  typedData: TYPED_DATA,
};
const evmSign = (request: SignRequest, nonce?: number) => ({
  method: "evm-sign" as const,
  account: ACCOUNT,
  network: request.network,
  request,
  ...(nonce === undefined ? {} : { nonce }),
});

describe("app sign kinds and the pinned nonce", () => {
  it("an app may prepare an evm.transaction — it builds like a dApp one", async () => {
    const w = evmWorld({});
    await w.start();
    const request = await w.requests.prepare(evmSign(evmTxRequest), APP);
    expect(request).toMatchObject({
      method: "evm-sign",
      origin: APP,
      stage: "awaiting-approval",
      display: { summary: "transfer" },
    });
    const tx = await w.requests.approve(request.id, "evm-sign", approval(request, VERIFY));
    expect(tx).toMatchObject({ state: "submitted" });
  });

  it("an app may prepare an evm.fiat24-session — a decoded grant with no risk pass", async () => {
    const w = evmWorld({});
    await w.start();
    const request = await w.requests.prepare(evmSign(sessionRequest(2_000_000_000)), APP);
    expect(request).toMatchObject({
      method: "evm-sign",
      origin: APP,
      stage: "awaiting-approval",
      checks: [],
      risk: [],
      display: {
        summary: "message",
        fiat24: { kind: "session-grant", account: "469709", deadline: 2_000_000_000 },
      },
    });
  });

  it("an internal request may still sign typed data only", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(w.requests.prepare(evmSign(evmTxRequest))).rejects.toThrow(
      "an internal request can only sign typed data",
    );
    await expect(w.requests.prepare(evmSign(sessionRequest(2_000_000_000)))).rejects.toThrow(
      "an internal request can only sign typed data",
    );
    const request = await w.requests.prepare(evmSign(typedDataRequest));
    expect(request.origin).toStrictEqual({ kind: "internal" });
  });

  it("a dApp origin still cannot open a fiat24 session request", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(
      w.requests.prepare({
        ...evmSign(sessionRequest(2_000_000_000)),
        origin: { kind: "browser", origin: SITE },
      }),
    ).rejects.toThrow("a dApp cannot sign a fiat24 session");
    expect(w.requests.getState().requests).toStrictEqual({});
  });

  it("a pinned nonce is refused on a dApp request, a non-evm-sign method and typed data", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(
      w.requests.prepare({
        ...evmSign(evmTxRequest, 0),
        origin: { kind: "browser", origin: SITE },
      }),
    ).rejects.toThrow("a pinned nonce is only valid on an app request for an EVM transaction");
    const sendWithNonce = { ...PARAMS, nonce: 0 };
    await expect(w.requests.prepare(sendWithNonce, APP)).rejects.toThrow(
      "a pinned nonce is only valid on an app request for an EVM transaction",
    );
    await expect(w.requests.prepare(evmSign(typedDataRequest, 0), APP)).rejects.toThrow(
      "a pinned nonce is only valid on an app request for an EVM transaction",
    );
    await expect(w.requests.prepare(evmSign(evmTxRequest, 0))).rejects.toThrow(
      "a pinned nonce is only valid on an app request for an EVM transaction",
    );
    expect(w.requests.getState().requests).toStrictEqual({});
  });

  it("a pinned nonce must be a safe non-negative integer", async () => {
    const w = evmWorld({});
    await w.start();
    await Promise.all(
      [-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(async (nonce) =>
        expect(w.requests.prepare(evmSign(evmTxRequest, nonce), APP)).rejects.toThrow(
          "a request nonce is a safe non-negative integer",
        ),
      ),
    );
    expect(w.requests.getState().requests).toStrictEqual({});
  });

  it("a pinned nonce that differs from the next free nonce fails before a request exists", async () => {
    const w = evmWorld({});
    await w.start();
    const error = await w.requests
      .prepare(evmSign(evmTxRequest, 7), APP)
      .catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(NonceConflictError);
    expect(error).toMatchObject({ expected: 7, next: 0 });
    expect((error as Error).message).toBe(
      "the transaction must carry a nonce the sender cannot sign next",
    );
    expect(w.requests.getState().requests).toStrictEqual({});
    const ok = await w.requests.prepare(evmSign(evmTxRequest, 0), APP);
    expect(ok.stage).toBe("awaiting-approval");
  });

  it("an in-flight transaction holding the nonce makes the next pinned nonce conflict", async () => {
    const w = evmWorld({});
    await w.start();
    const first = await w.requests.prepare(evmSign(evmTxRequest), APP);
    await w.requests.approve(first.id, "evm-sign", approval(first, VERIFY));
    /* The broadcast sits in the pool: the in-flight row holds nonce 0, so `next` moves to 1. */
    const error = await w.requests
      .prepare(evmSign(evmTxRequest, 0), APP)
      .catch((error_: unknown) => error_);
    expect(error).toMatchObject({ expected: 0, next: 1 });
    const next = await w.requests.prepare(evmSign(evmTxRequest, 1), APP);
    expect(next.stage).toBe("awaiting-approval");
  });

  it("RequestEndedError.signed is false before and true after the signed stage", async () => {
    const refused = evmWorld({});
    await refused.start();
    const early = await refused.requests.prepare(PARAMS);
    const ended = refused.requests.outcome(early.id);
    refused.requests.reject(early.id);
    await expect(ended).rejects.toMatchObject({ name: "RequestEndedError", signed: false });

    const locked = evmWorld({ lockDuringSign: true });
    await locked.start();
    const request = await locked.requests.prepare(PARAMS);
    const outcome = locked.requests.outcome(request.id);
    await expect(
      locked.requests.approve(request.id, "send", approval(request, VERIFY)),
    ).rejects.toThrow("transactions require an unlocked vault");
    await expect(outcome).rejects.toMatchObject({ name: "RequestEndedError", signed: true });
    expect(locked.calls.map((c) => c.method)).not.toContain("eth_sendRawTransaction");
  });
});

const QR = { kind: "qr" as const };
const qrSign = (request: SignRequest) => ({ ...evmSign(request), origin: QR });

if (evmTxRequest.kind !== "evm.transaction") {
  throw new Error("not a transaction");
}
const qrTx = evmTxRequest.tx;
const resultKind = (result: unknown): string | undefined =>
  typeof result === "object" &&
  result !== null &&
  "kind" in result &&
  typeof result.kind === "string"
    ? result.kind
    : undefined;
const qrNonceFee = (signed: SignRequest | undefined): { nonce: number; fee: string } | undefined =>
  signed?.kind === "evm.transaction"
    ? {
        nonce: signed.tx.nonce,
        fee: "maxFeePerGas" in signed.tx ? signed.tx.maxFeePerGas : signed.tx.gasPrice,
      }
    : undefined;
const SIWE_BODY = [
  "victim.example wants you to sign in with your Ethereum account:",
  ADDR,
  "",
  "Sign in",
  "",
  "URI: https://victim.example/login",
  "Version: 1",
  "Chain ID: 1",
  "Nonce: 12341234abcd",
  "Issued At: 2026-11-17T12:45:13.610Z",
].join("\n");
const qrMessage = (message: Uint8Array): SignRequest => ({
  kind: "evm.personal-message",
  network: SEPOLIA,
  account: ACCOUNT,
  message,
});

describe("a scanned QR request in the pipeline", () => {
  it("signs the counterpart's transaction bytes unchanged — nothing broadcast or tracked", async () => {
    const w = evmWorld({});
    await w.start();
    const request = await w.requests.prepare(qrSign(evmTxRequest));
    expect(request.origin).toStrictEqual(QR);
    const result = await w.requests.approve(request.id, "evm-sign", approval(request, VERIFY));
    expect(resultKind(result)).toBe("evm.signed-transaction");
    /* The counterpart broadcasts: no send call left the engine and no row is tracked. */
    expect(w.calls.map((c) => c.method)).not.toContain("eth_sendRawTransaction");
    expect(Object.keys(w.transactions.getState().txs)).toHaveLength(0);
    /* The request's own nonce and fees were signed — the signer saw them unchanged. */
    const [signed] = w.signedRequests as ReadonlyArray<SignRequest>;
    expect(qrNonceFee(signed)).toStrictEqual({ nonce: 0, fee: "0x0" });
    const [entry] = await w.requests.signLog();
    expect(entry?.origin).toStrictEqual({ kind: "qr" });
  });

  it("a nonce the counterpart chose is a check, never a rewrite", async () => {
    const w = evmWorld({});
    await w.start();
    const wrongNonce: SignRequest = {
      ...evmTxRequest,
      tx: { ...qrTx, nonce: 7 },
    };
    const request = await w.requests.prepare(qrSign(wrongNonce));
    expect(request.checks).toContain("nonce-mismatch");
  });

  it("a fee cap far above the network's is a check, never a rewrite", async () => {
    const w = evmWorld({ gateway: {}, host: {} });
    await w.start();
    const greedy: SignRequest = {
      ...evmTxRequest,
      tx: {
        type: "eip1559",
        chainId: 11155111,
        nonce: 0,
        gas: "0x0",
        to: PARAMS.to,
        value: "0x0",
        data: "0x",
        accessList: [],
        maxFeePerGas: "0x3b9aca00",
        maxPriorityFeePerGas: "0x0",
      },
    };
    const request = await w.requests.prepare(qrSign(greedy));
    expect(request.checks).toContain("fee-above-network");
  });

  it("a QR request never reaches the phishing list — it has no URL to check", async () => {
    const checked: string[] = [];
    const w = evmWorld({
      phishingCheck: (url) => {
        checked.push(url);
        return "blocked";
      },
    });
    await w.start();
    /* Even a list that blocks everything cannot stop a QR request — it is never consulted. */
    await w.requests.prepare(qrSign(evmTxRequest));
    expect(checked).toStrictEqual([]);
  });

  it("refuses an authorization transaction, contract creation and a self-call", async () => {
    const w = evmWorld({});
    await w.start();
    const auth: SignRequest = {
      kind: "evm.transaction",
      network: SEPOLIA,
      account: ACCOUNT,
      tx: {
        type: "eip7702",
        chainId: 11155111,
        nonce: 0,
        gas: "0x0",
        to: PARAMS.to,
        value: "0x0",
        data: "0x",
        accessList: [],
        maxFeePerGas: "0x0",
        maxPriorityFeePerGas: "0x0",
        authorization: { address: PARAMS.to },
      },
    };
    await expect(w.requests.prepare(qrSign(auth))).rejects.toThrow(/authorization/);
    /* A valid delegator authorization passes normalization — the QR route refuses it itself. */
    const validAuth: SignRequest = {
      kind: "evm.transaction",
      network: SEPOLIA,
      account: ACCOUNT,
      tx: {
        type: "eip7702",
        chainId: 11155111,
        nonce: 0,
        gas: "0x0",
        to: PARAMS.to,
        value: "0x0",
        data: "0x",
        accessList: [],
        maxFeePerGas: "0x0",
        maxPriorityFeePerGas: "0x0",
        authorization: { address: EVM_DELEGATOR.address },
      },
    };
    await expect(w.requests.prepare(qrSign(validAuth))).rejects.toThrow(/authorization/);
    const create: SignRequest = {
      kind: "evm.transaction",
      network: SEPOLIA,
      account: ACCOUNT,
      tx: {
        type: "eip1559",
        chainId: 11155111,
        nonce: 0,
        gas: "0x0",
        value: "0x0",
        data: "0x6000",
        accessList: [],
        maxFeePerGas: "0x0",
        maxPriorityFeePerGas: "0x0",
      },
    };
    await expect(w.requests.prepare(qrSign(create))).rejects.toThrow(
      "contract creation is not supported",
    );
    const selfCall: SignRequest = {
      kind: "evm.transaction",
      network: SEPOLIA,
      account: ACCOUNT,
      tx: {
        type: "eip1559",
        chainId: 11155111,
        nonce: 0,
        gas: "0x0",
        to: ADDR,
        value: "0x0",
        data: "0x1234",
        accessList: [],
        maxFeePerGas: "0x0",
        maxPriorityFeePerGas: "0x0",
      },
    };
    await expect(w.requests.prepare(qrSign(selfCall))).rejects.toThrow(
      "dApp transactions calling your own account are refused",
    );
  });

  it("a QR origin cannot open a fiat24 session either", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(w.requests.prepare(qrSign(sessionRequest(2_000_000_000)))).rejects.toThrow(
      "a dApp cannot sign a fiat24 session",
    );
  });

  it("a QR sign-in for a foreign domain needs the unverifiable-domain acknowledgement", async () => {
    const w = evmWorld({});
    await w.start();
    const request = await w.requests.prepare(
      qrSign(qrMessage(new TextEncoder().encode(SIWE_BODY))),
    );
    expect(request.risk).toStrictEqual([{ code: "qr-sign-in-unverified", level: "danger" }]);
    // A danger finding must be acknowledged exactly — an unchecked approve refuses.
    await expect(
      w.requests.approve(request.id, "evm-sign", { verify: VERIFY }),
    ).rejects.toBeInstanceOf(AcknowledgementRequiredError);
    await expect(
      w.requests.approve(request.id, "evm-sign", approval(request, VERIFY)),
    ).resolves.toStrictEqual({ kind: "evm.personal-message", signature: MESSAGE_SIGNATURE });
  });

  it("the same sign-in text from a browser origin is refused at prepare", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(
      w.requests.prepare({
        ...evmSign(qrMessage(new TextEncoder().encode(SIWE_BODY))),
        origin: { kind: "browser", origin: "https://evil.example" },
      }),
    ).rejects.toBeInstanceOf(SignInOriginError);
  });

  it("a blind message is refused while blind signing is off, like for a dApp", async () => {
    const w = evmWorld({});
    await w.start();
    const request = await w.requests.prepare(qrSign(qrMessage(new Uint8Array(32).fill(0x61))));
    expect(request.risk).toContainEqual({ code: "blind-signing", level: "danger" });
    await expect(
      w.requests.approve(request.id, "evm-sign", approval(request, VERIFY)),
    ).rejects.toBeInstanceOf(BlindSigningDisabledError);
  });

  it("one QR request at a time — a second prepare hits the shared busy key", async () => {
    const w = evmWorld({});
    await w.start();
    await w.requests.prepare(qrSign(evmTxRequest));
    await expect(w.requests.prepare(qrSign(typedDataRequest))).rejects.toBeInstanceOf(
      OriginBusyError,
    );
    /* A dApp origin is a different busy key — it still prepares beside the QR one. */
    const dapp = await w.requests.prepare({
      ...evmSign(typedDataRequest),
      origin: { kind: "browser", origin: SITE },
    });
    expect(dapp.origin).toStrictEqual({ kind: "browser", origin: SITE });
  });

  it("a QR request cannot ask the wallet to broadcast solana or bitcoin", async () => {
    const w = evmWorld({});
    await w.start();
    await expect(
      w.requests.prepare({
        method: "solana-sign",
        origin: QR,
        account: { walletId: "w", groupIndex: 0, address: "sol" },
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        request: { kind: "transactions", transactions: [new Uint8Array([1])], send: true },
      }),
    ).rejects.toThrow("a QR request cannot ask the wallet to broadcast");
    await expect(
      w.requests.prepare({
        method: "bitcoin-sign",
        origin: QR,
        account: { walletId: "w", groupIndex: 0 },
        network: "bip122:000000000019d6689c085ae165831e93",
        request: {
          kind: "psbt",
          psbts: [{ psbt: new Uint8Array([0x70]), sign: [] }],
          send: true,
        },
      }),
    ).rejects.toThrow("a QR request cannot ask the wallet to broadcast");
  });

  it("isRequestOrigin accepts a qr origin and refuses malformed ones", () => {
    expect(isRequestOrigin(QR)).toBe(true);
    expect(isRequestOrigin({ kind: "qr", declared: "keystone" })).toBe(true);
    expect(isRequestOrigin({ kind: "qr", declared: 1 })).toBe(false);
    expect(isRequestOrigin({ kind: "qr", extra: 1 })).toBe(false);
    expect(isRequestOrigin({ kind: "qr", declared: "x".repeat(65) })).toBe(false);
  });
});

/**
 * `relay.ts` unit tests — the record store and reconcile/run contract over stubbed chain, storage
 * and relayer: busy gate, persisted-record restart reconciliation (settled/expired/pending), a
 * rejected submit deleting the record, a lost one keeping it, endpoint disagreement failing closed,
 * malformed records reading as absent, a closed store as unlock-required.
 */
import { describe, expect, it } from "vite-plus/test";

import { polymarket } from "../src/apps/polymarket/app.ts";
import { createPolymarketChain } from "../src/apps/polymarket/chain.ts";
import { DEPOSIT_WALLET_FACTORY, RELAYER_HOST } from "../src/apps/polymarket/constants.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import { createPolymarketHttp } from "../src/apps/polymarket/http.ts";
import { createPolymarketRelay } from "../src/apps/polymarket/relay.ts";
import type { PolymarketRelayRecord } from "../src/apps/polymarket/relay.ts";
import { createPolymarketRelayer } from "../src/apps/polymarket/relayer.ts";
import type { RelayerCall } from "../src/apps/polymarket/relayer.ts";
import { safeInt } from "../src/apps/polymarket/schemas.ts";
import type { AppGroup } from "../src/apps/spi.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";

const GROUP: AppGroup = { walletId: "w", groupIndex: 0 };
const WALLET = "0xBc0fF067b7740Eff76C1ca93c875Ba6B890d6B50" as const;
const SIGNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const CALLS: RelayerCall[] = [{ target: WALLET, value: "0", data: "0x" }];
const NOW = 1_795_270_107_000;

const word = (v: bigint): string => `0x${v.toString(16).padStart(64, "0")}`;

const logger = { warn: () => undefined };

const rpcClient = (state: { nonce: bigint }, fail = false) =>
  ({
    transport: {
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        await Promise.resolve();
        if (method !== "eth_call") {
          throw new Error(`unstubbed ${method}`);
        }
        if (fail) {
          throw new Error("host endpoint unreachable");
        }
        const data = String((params as Array<Record<string, unknown>>)[0]?.["data"] ?? "");
        if (data.startsWith("0xaffed0e0")) {
          return word(state.nonce);
        }
        return `0x${"00".repeat(32)}`;
      },
    },
  }) as never;

const rig = (
  init: {
    nonce?: bigint;
    record?: PolymarketRelayRecord | "malformed";
    submitError?: unknown;
    independent?: "none" | "agree" | "disagree" | "down";
    closed?: boolean;
  } = {},
) => {
  const backing = createMemoryEngineStore();
  const storage = createAppStorage("polymarket", () =>
    init.closed === true ? undefined : backing,
  );
  const state = {
    nonce: init.nonce ?? 7n,
    submits: 0,
    signed: false,
  };
  if (init.record === "malformed") {
    void storage.put(GROUP, "relay", new TextEncoder().encode("{not json"));
  } else if (init.record !== undefined) {
    void storage.put(GROUP, "relay", new TextEncoder().encode(JSON.stringify(init.record)));
  }
  const independent = init.independent ?? "none";
  const chain = createPolymarketChain({
    client: () => rpcClient(state),
    independentClient: () =>
      independent === "none"
        ? { kind: "not-needed" }
        : {
            kind: "available",
            client: rpcClient(
              independent === "disagree" ? { nonce: state.nonce + 1n } : state,
              independent === "down",
            ),
          },
  } as never);
  const relayer = {
    deploy: async () => {
      await Promise.resolve();
    },
    submitBatch: async () => {
      state.submits += 1;
      await Promise.resolve();
      if (init.submitError !== undefined) {
        throw init.submitError;
      }
    },
  };
  const requests = {
    prepare: async () => {
      await Promise.resolve();
      return { id: "req-1" };
    },
    outcome: async () => {
      await Promise.resolve();
      state.signed = true;
      return { kind: "evm.typed-data" as const, signature: new Uint8Array(65).fill(1) };
    },
  };
  const relay = createPolymarketRelay({
    chain,
    relayer,
    storage,
    requests: requests as never,
    logger,
    now: () => NOW,
  });
  const located = {
    signer: SIGNER,
    wallet: WALLET,
    deployed: true,
    kind: "deposit-wallet" as const,
  };
  return { relay, storage, state, located };
};

const record = (over: Partial<PolymarketRelayRecord> = {}): PolymarketRelayRecord => ({
  kind: "withdraw",
  wallet: WALLET,
  nonce: "7",
  deadline: Math.floor(NOW / 1000) + 600,
  createdAt: Math.floor(NOW / 1000),
  ...over,
});

describe("polymarket relay", () => {
  it("runs a batch: chain nonce, record written before submit, deleted on ok", async () => {
    const r = rig();
    const { requestId, outcome } = await r.relay.run({
      group: GROUP,
      located: r.located,
      kind: "withdraw",
      calls: CALLS,
      metadata: "Withdraw pUSD",
    });
    expect(requestId).toBe("req-1");
    await expect(outcome).resolves.toStrictEqual({ kind: "ok" });
    expect(r.state.submits).toBe(1);
    /* The record is gone after a clean confirm. */
    await expect(r.storage.get(GROUP, "relay")).resolves.toBeUndefined();
  });

  it("a busy record refuses a second run before any signing", async () => {
    const r = rig({ record: record() });
    await expect(
      r.relay.run({ group: GROUP, located: r.located, kind: "merge", calls: CALLS, metadata: "m" }),
    ).rejects.toMatchObject({ category: "busy" });
    expect(r.state.signed).toBe(false);
  });

  it("reconcile: nonce moved past → settled and dropped", async () => {
    const r = rig({ nonce: 8n, record: record({ nonce: "7" }) });
    const status = await r.relay.reconcile(GROUP);
    expect(status.kind).toBe("settled");
    await expect(r.storage.get(GROUP, "relay")).resolves.toBeUndefined();
    /* A new run is free again. */
    const { outcome } = await r.relay.run({
      group: GROUP,
      located: r.located,
      kind: "withdraw",
      calls: CALLS,
      metadata: "m",
    });
    await expect(outcome).resolves.toStrictEqual({ kind: "ok" });
  });

  it("reconcile: deadline passed with the nonce unchanged → expired and dropped", async () => {
    const r = rig({ nonce: 7n, record: record({ deadline: Math.floor(NOW / 1000) - 1 }) });
    const expired = await r.relay.reconcile(GROUP);
    expect(expired.kind).toBe("expired");
    await expect(r.storage.get(GROUP, "relay")).resolves.toBeUndefined();
  });

  it("reconcile: deadline ahead and nonce unchanged → pending", async () => {
    const r = rig({ nonce: 7n, record: record() });
    const pendingStatus = await r.relay.reconcile(GROUP);
    expect(pendingStatus.kind).toBe("pending");
  });

  it("reconcile: no record → none", async () => {
    const r = rig();
    const empty = await r.relay.reconcile(GROUP);
    expect(empty.kind).toBe("none");
  });

  it("a rejected submit deletes the record and rethrows", async () => {
    const r = rig({ submitError: new PolymarketError("rejected", "batch invalidated") });
    const { outcome } = await r.relay.run({
      group: GROUP,
      located: r.located,
      kind: "redeem",
      calls: CALLS,
      metadata: "m",
    });
    await expect(outcome).rejects.toMatchObject({ category: "rejected" });
    await expect(r.storage.get(GROUP, "relay")).resolves.toBeUndefined();
  });

  it("a lost submit keeps the record and resolves unknown — never resubmitted", async () => {
    const r = rig({ submitError: new Error("socket hangup") });
    const { outcome } = await r.relay.run({
      group: GROUP,
      located: r.located,
      kind: "withdraw",
      calls: CALLS,
      metadata: "m",
    });
    await expect(outcome).resolves.toStrictEqual({ kind: "unknown" });
    expect(r.state.submits).toBe(1);
    /* The record persists — a fresh reconcile decides it from chain facts. */
    const raw = await r.storage.get(GROUP, "relay");
    expect(raw).toBeDefined();
    const afterLost = await r.relay.reconcile(GROUP);
    expect(afterLost.kind).toBe("pending");
  });

  it("an agreeing independent endpoint cross-checks clean", async () => {
    const r = rig({ independent: "agree" });
    const { outcome } = await r.relay.run({
      group: GROUP,
      located: r.located,
      kind: "withdraw",
      calls: CALLS,
      metadata: "m",
    });
    await expect(outcome).resolves.toStrictEqual({ kind: "ok" });
  });

  it("a disagreeing independent endpoint fails closed — nothing signs", async () => {
    const r = rig({ independent: "disagree" });
    await expect(
      r.relay.run({
        group: GROUP,
        located: r.located,
        kind: "withdraw",
        calls: CALLS,
        metadata: "m",
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    expect(r.state.signed).toBe(false);
    expect(r.state.submits).toBe(0);
  });

  it("a corroborator that cannot answer fails closed too", async () => {
    const r = rig({ independent: "down" });
    await expect(
      r.relay.run({
        group: GROUP,
        located: r.located,
        kind: "withdraw",
        calls: CALLS,
        metadata: "m",
      }),
    ).rejects.toMatchObject({ category: "unavailable" });
    expect(r.state.signed).toBe(false);
  });

  it("a closed store is unlock-required", async () => {
    const r = rig({ closed: true });
    await expect(
      r.relay.run({
        group: GROUP,
        located: r.located,
        kind: "withdraw",
        calls: CALLS,
        metadata: "m",
      }),
    ).rejects.toMatchObject({ category: "unlock-required" });
  });

  it("a malformed record reads as absent — the run proceeds", async () => {
    const r = rig({ record: "malformed" });
    const { outcome } = await r.relay.run({
      group: GROUP,
      located: r.located,
      kind: "withdraw",
      calls: CALLS,
      metadata: "m",
    });
    await expect(outcome).resolves.toStrictEqual({ kind: "ok" });
  });
});

const hasBuilderHeader = (headers: Record<string, string>): boolean =>
  Object.keys(headers).some((k) => k.toLowerCase().startsWith("poly_builder_"));

const headersOf = (
  entry: { readonly headers: Record<string, string> } | undefined,
): Record<string, string> => entry?.headers ?? {};

const parseJsonBody = (entry: { readonly body: string } | undefined): unknown =>
  JSON.parse(entry?.body ?? "{}");

const captureError = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

const createRelayerTestFetch = (
  seenFetch: Array<{ url: string; headers: Record<string, string> }>,
): typeof fetch => {
  return async (input, init) => {
    await Promise.resolve();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seenFetch.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const parsed = new URL(url);
    if (parsed.origin === RELAYER_HOST && parsed.pathname === "/transaction") {
      const id = parsed.searchParams.get("id") ?? "";
      return Response.json([{ transactionID: id, state: "STATE_CONFIRMED", proxyAddress: WALLET }]);
    }
    return Response.json(1);
  };
};

// @spec WE-PM-DEPOSIT-WALLET
it("submits_deposit_wallet_actions_without_client_builder_headers", async () => {
  const seenFetch: Array<{ url: string; headers: Record<string, string> }> = [];
  const submitted: Array<{ method: string; path: string; body: string }> = [];
  let txCounter = 0;
  const http = createPolymarketHttp({
    fetch: createRelayerTestFetch(seenFetch),
    setTimer: (_ms, fn) => {
      fn();
      return () => undefined;
    },
    now: () => NOW,
  });

  // Defense-in-depth: http transport strips any POLY_BUILDER_* headers.
  await http.request(
    {
      host: RELAYER_HOST,
      method: "GET",
      path: "/time",
      headers: {
        POLY_BUILDER_API_KEY: "should-be-stripped",
        poly_builder_signature: "should-be-stripped",
        "x-ok": "1",
      },
    },
    safeInt,
  );
  const lastHeaders = headersOf(seenFetch[0]);
  expect(hasBuilderHeader(lastHeaders)).toBe(false);
  expect(lastHeaders["x-ok"]).toBe("1");

  // Happy path: deploy and submitBatch dispatch via host-authenticated builder.submit only.
  const relayer = createPolymarketRelayer({
    http,
    builder: {
      submit: async (req) => {
        await Promise.resolve();
        submitted.push(req);
        txCounter += 1;
        return { transactionID: `tx-${txCounter}`, state: "STATE_NEW" };
      },
    },
    now: () => NOW,
    setTimer: (_ms, fn) => {
      fn();
      return () => undefined;
    },
  });
  await relayer.deploy(SIGNER, WALLET);
  await relayer.submitBatch({
    signer: SIGNER,
    wallet: WALLET,
    calls: CALLS,
    signature: `0x${"11".repeat(65)}`,
    nonce: 7n,
    deadline: Math.floor(NOW / 1000) + 600,
    metadata: "Withdraw",
  });
  expect(submitted).toHaveLength(2);
  expect(submitted[0]?.method).toBe("POST");
  expect(submitted[0]?.path).toBe("/submit");
  expect(parseJsonBody(submitted[0])).toStrictEqual({
    type: "WALLET-CREATE",
    from: SIGNER,
    to: DEPOSIT_WALLET_FACTORY,
    metadata: "Deploy Deposit Wallet",
  });
  expect(parseJsonBody(submitted[1])).toMatchObject({
    type: "WALLET",
    from: SIGNER,
    nonce: "7",
  });
  // Zero client POST /submit calls and zero POLY_BUILDER_* headers anywhere.
  expect(seenFetch.some((r) => new URL(r.url).pathname === "/submit")).toBe(false);
  for (const req of seenFetch) {
    expect(hasBuilderHeader(req.headers)).toBe(false);
  }

  // Missing builder throws builder-required before any network request.
  const noBuilder = createPolymarketRelayer({
    http,
    now: () => NOW,
    setTimer: (_ms, fn) => {
      fn();
      return () => undefined;
    },
  });
  const countBefore = seenFetch.length;
  await expect(noBuilder.deploy(SIGNER, WALLET)).rejects.toMatchObject({
    category: "builder-required",
  });
  expect(seenFetch).toHaveLength(countBefore);

  // Malformed response from builder.submit throws malformed.
  const badResp = createPolymarketRelayer({
    http,
    builder: { submit: async () => Promise.resolve({ bad: true }) } as never,
    now: () => NOW,
    setTimer: (_ms, fn) => {
      fn();
      return () => undefined;
    },
  });
  await expect(badResp.deploy(SIGNER, WALLET)).rejects.toMatchObject({ category: "malformed" });

  // Stale-nonce 400 error maps to rejected.
  const staleNonce = createPolymarketRelayer({
    http,
    builder: {
      submit: async () => {
        await Promise.resolve();
        throw new PolymarketError("unavailable", "bad nonce", {
          status: 400,
          body: { error: "batch nonce 7 does not match on-chain nonce 9" },
        });
      },
    },
    now: () => NOW,
    setTimer: (_ms, fn) => {
      fn();
      return () => undefined;
    },
  });
  await expect(
    staleNonce.submitBatch({
      signer: SIGNER,
      wallet: WALLET,
      calls: CALLS,
      signature: `0x${"11".repeat(65)}`,
      nonce: 7n,
      deadline: Math.floor(NOW / 1000) + 600,
      metadata: "Withdraw",
    }),
  ).rejects.toMatchObject({ category: "rejected" });

  // Forbidden client-side builder headers, secrets, or legacy sign fail synchronously.
  const okSubmit = async () => Promise.resolve({ transactionID: "t", state: "STATE_NEW" });
  const badConfigs: unknown[] = [
    { builder: { sign: async () => Promise.resolve({}) } },
    { builder: { submit: okSubmit, headers: { POLY_BUILDER_API_KEY: "k" } } },
    { builder: { submit: okSubmit, POLY_BUILDER_API_KEY: "k" } },
    { builder: { submit: okSubmit, apiSecret: "s" } },
    { builder: { submit: okSubmit, passphrase: "p" } },
    { builderHeaders: { POLY_BUILDER_API_KEY: "k" } },
  ];
  for (const cfg of badConfigs) {
    expect(() => polymarket(cfg as never)).toThrow(PolymarketError);
    expect(captureError(() => polymarket(cfg as never))).toMatchObject({
      category: "invalid-input",
    });
  }
});

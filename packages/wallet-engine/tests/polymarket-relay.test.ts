/**
 * `relay.ts` unit tests — the record store and reconcile/run contract over stubbed chain, storage
 * and relayer: busy gate, persisted-record restart reconciliation (settled/expired/pending), a
 * rejected submit deleting the record, a lost one keeping it, endpoint disagreement failing closed,
 * malformed records blocking dispatch, a closed store as unlock-required.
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
import { manualTimers } from "./support/timers.ts";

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
    nonceRead?: () => Promise<bigint>;
    approval?: () => Promise<void>;
  } = {},
) => {
  const backing = createMemoryEngineStore();
  const storage = createAppStorage("polymarket", () =>
    init.closed === true ? undefined : backing,
  );
  const state = {
    nonce: init.nonce ?? 7n,
    submits: 0,
    prompts: 0,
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
      state.prompts += 1;
      await Promise.resolve();
      return { id: "req-1" };
    },
    outcome: async () => {
      await init.approval?.();
      state.signed = true;
      return { kind: "evm.typed-data" as const, signature: new Uint8Array(65).fill(1) };
    },
  };
  const relay = createPolymarketRelay({
    random: (n) => new Uint8Array(n),
    chain: init.nonceRead ? { ...chain, walletNonce: init.nonceRead } : chain,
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

  // @spec WE-PM-NONCE
  it("preserves unreadable reservations without a prompt", async () => {
    const r = rig({ record: "malformed" });
    const raw = await r.storage.get(GROUP, "relay");
    await expect(
      r.relay.run({
        group: GROUP,
        located: r.located,
        kind: "withdraw",
        calls: CALLS,
        metadata: "m",
      }),
    ).rejects.toMatchObject({ category: "malformed" });
    await expect(r.relay.reconcile(GROUP)).rejects.toMatchObject({ category: "malformed" });
    expect(r.state.prompts).toBe(0);
    await expect(r.storage.get(GROUP, "relay")).resolves.toStrictEqual(raw);
  });

  // @spec WE-PM-NONCE
  it.each([
    ["withdraw", "redeem"],
    ["redeem", "withdraw"],
  ] as const)("owns the lane while %s awaits a nonce reply before %s", async (kind, competing) => {
    let notify!: () => void;
    const reached = new Promise<void>((resolve) => {
      notify = resolve;
    });
    let resume!: (nonce: bigint) => void;
    const held = new Promise<bigint>((resolve) => {
      resume = resolve;
    });
    const replies = [held, Promise.resolve(7n)];
    const r = rig({
      nonceRead: async () => {
        notify();
        return replies.shift()!;
      },
    });
    const input = { group: GROUP, located: r.located, calls: CALLS, metadata: "m" };
    const slow = r.relay.run({ ...input, kind });
    await reached;
    const other = await r.relay.run({ ...input, kind: competing }).catch((error: unknown) => error);
    resume(7n);
    const first = await slow;
    await expect(first.outcome).resolves.toStrictEqual({ kind: "ok" });
    expect(other).toMatchObject({ category: "busy" });
    expect(r.state).toMatchObject({ prompts: 1, submits: 1 });
  });

  // @spec WE-PM-NONCE
  it("releases an unsigned reservation after unlock and permits an immediate retry", async () => {
    const config = {
      closed: false,
      approval: async () => {
        await Promise.resolve();
        config.closed = true;
        throw new Error("request ended");
      },
    };
    const r = rig(config);
    const input = {
      group: GROUP,
      located: r.located,
      kind: "withdraw" as const,
      calls: CALLS,
      metadata: "m",
    };
    const first = await r.relay.run(input);
    await expect(first.outcome).rejects.toThrow("request ended");
    expect(r.state.submits).toBe(0);
    config.closed = false;
    await expect(r.relay.reconcile(GROUP)).resolves.toStrictEqual({ kind: "none" });
    const retry = await r.relay.run(input);
    await expect(retry.outcome).rejects.toThrow("request ended");
    config.closed = false;
    const replacement = new TextEncoder().encode(JSON.stringify(record({ kind: "redeem" })));
    await r.storage.put(GROUP, "relay", replacement);
    await expect(r.relay.reconcile(GROUP)).resolves.toMatchObject({
      kind: "pending",
      record: { kind: "redeem" },
    });
    await expect(r.storage.get(GROUP, "relay")).resolves.toStrictEqual(replacement);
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
it("times out a stalled submit once and ignores late completion", async () => {
  const timers = manualTimers();
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const http = createPolymarketHttp({
    fetch: createRelayerTestFetch(seen),
    setTimer: timers.setTimer,
    now: () => NOW,
  });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let calls = 0;
  const relayer = createPolymarketRelayer({
    http,
    now: () => NOW,
    setTimer: timers.setTimer,
    builder: {
      submit: async () => {
        calls += 1;
        await gate;
        return { transactionID: "late", state: "STATE_NEW" };
      },
    },
  });
  const deployment = relayer.deploy(SIGNER, WALLET);
  expect(timers.armed()).toBe(1);
  await timers.fire();
  await expect(deployment).rejects.toMatchObject({ category: "timeout" });
  finish();
  await gate;
  await timers.fire();
  expect(calls).toBe(1);
  expect(seen).toHaveLength(0);
  expect(timers.armed()).toBe(0);
});

// @spec WE-PM-DEPOSIT-WALLET
it("submits_deposit_wallet_actions_without_client_builder_headers", async () => {
  const timers = manualTimers();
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
    setTimer: timers.setTimer,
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
  expect(timers.armed()).toBe(0);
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
    setTimer: timers.setTimer,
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
    setTimer: timers.setTimer,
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

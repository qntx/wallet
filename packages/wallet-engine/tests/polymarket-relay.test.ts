/**
 * `relay.ts` unit tests — the record store and reconcile/run contract over stubbed chain, storage
 * and relayer: busy gate, persisted-record restart reconciliation (settled/expired/pending), a
 * rejected submit deleting the record, a lost one keeping it, endpoint disagreement failing closed,
 * malformed records reading as absent, a closed store as unlock-required.
 */
import { describe, expect, it } from "vite-plus/test";

import { createPolymarketChain } from "../src/apps/polymarket/chain.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import { createPolymarketRelay } from "../src/apps/polymarket/relay.ts";
import type { PolymarketRelayRecord } from "../src/apps/polymarket/relay.ts";
import type { RelayerCall } from "../src/apps/polymarket/relayer.ts";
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

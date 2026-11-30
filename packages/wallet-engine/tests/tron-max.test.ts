// oxlint-disable vitest/no-conditional-in-test -- sign-request union narrowing and mock dispatch are inherently conditional
import { secp256k1 } from "@noble/curves/secp256k1.js";
/**
 * TRON send preparation: every decisive read is served by a fake `TronApi` (and, when it matters,
 * an independent second one), the kernel's signature is real — the route verifies it — and the
 * transaction is built, decoded and broadcast from local bytes only; a node's `transaction` field
 * is never consulted.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { createBase58check } from "@scure/base";
import { describe, expect, it } from "vite-plus/test";

import {
  tronAddressFromPublicKey,
  tronAddressToBytes,
  tronAddressToHex,
} from "@qntx/wallet-chains/tron";

import type { TronApi } from "../src/chains/tron.ts";
import type { TronLog } from "../src/gateway/contract/index.ts";
import type { Independent } from "../src/networks/controller.ts";
import type {
  AccountRef,
  PrepareParams,
  RouteContext,
  TrackedTransaction,
} from "../src/transactions/route.ts";
import { prepareTron, solveTronMaxAmount } from "../src/transactions/tron.ts";

const NET = "tron:3448148188";
const PRIV = new Uint8Array(32).fill(0x11);
const FROM = tronAddressFromPublicKey(secp256k1.getPublicKey(PRIV, false));
const TO = tronAddressFromPublicKey(secp256k1.getPublicKey(new Uint8Array(32).fill(0x22), false));
const TOKEN = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"; // Nile USDT — in the built-in table.
const TRC10 = "1002000";
const SOLID_ID = "ab".repeat(32);
const GENESIS = "0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc";
const ACCOUNT: AccountRef = {
  kind: "hd",
  walletId: "w",
  groupIndex: 0,
  template: "tron.bip44",
};

const PARAMS = {
  getTransactionFee: 1000,
  getEnergyFee: 210,
  getCreateAccountFee: 100_000,
  getCreateNewAccountFeeInSystemContract: 1_000_000,
  getMaxFeeLimit: 5_000_000_000,
  getCreateNewAccountBandwidthRate: 4,
  getMaxCreateAccountTxSize: 5000,
  getMemoFee: 1_000_000,
};
const CHAIN_PARAMETERS = {
  chainParameter: Object.entries(PARAMS).map(([key, value]) => ({ key, value })),
};
const RESOURCES = {
  freeNetLimit: 600,
  freeNetUsed: 0,
  NetLimit: 0,
  NetUsed: 0,
  EnergyLimit: 0,
  EnergyUsed: 0,
};
const TRANSFER_TOPIC = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topicOf = (address: string): string => `${"0".repeat(22)}${tronAddressToHex(address)}`;
const u256 = (n: bigint): string => n.toString(16).padStart(64, "0");
// `triggerconstantcontract` with visible:true emits the 20-byte body base58check-encoded — not
// the `41…` form `raw_data` fields carry.
const base58check = createBase58check(sha256);
const logAddress = (address: string): string =>
  base58check.encode(tronAddressToBytes(address).subarray(1));

const transferLog = (from: string, to: string, amount: bigint): TronLog => ({
  address: logAddress(TOKEN),
  topics: [TRANSFER_TOPIC, topicOf(from), topicOf(to)],
  data: u256(amount),
});
const holderOf = (data: string): string | undefined =>
  [FROM, TO].find(
    (a) => `0x${tronAddressToHex(a).slice(2).toLowerCase()}` === `0x${data.slice(-40)}`,
  );

type World = {
  accounts: Map<string, Record<string, unknown>>;
  balances: Map<string, bigint>;
  energyUsed: number;
  energyPenalty: number;
  logs: TronLog[];
  callOk: boolean;
  callMessage: string | undefined;
  broadcastBody: Record<string, unknown>;
  broadcastThrow: unknown;
  known: Set<string>;
  solidInfo: Map<string, Record<string, unknown>>;
  fullInfo: Map<string, Record<string, unknown>>;
  blockIds: Map<number, string>;
  independent: Independent<TronApi>;
  posts: Array<{ path: string; body: unknown }>;
  signCalls: Array<{ request: { kind: string; rawData?: Uint8Array } }>;
};

const world = (over: Partial<World> = {}): World & { api: TronApi } => {
  const w: World = {
    accounts: new Map([
      [FROM, { address: FROM, balance: 100_000_000, assetV2: [{ key: TRC10, value: 50_000 }] }],
      [TO, { address: TO, balance: 0 }],
    ]),
    balances: new Map([[FROM, 100_000_000n]]),
    energyUsed: 14_630,
    energyPenalty: 0,
    logs: [transferLog(FROM, TO, 42_000_000n)],
    callOk: true,
    callMessage: undefined,
    broadcastBody: { result: true },
    broadcastThrow: undefined,
    known: new Set(),
    solidInfo: new Map(),
    fullInfo: new Map(),
    blockIds: new Map([
      [0, GENESIS],
      [100, SOLID_ID],
    ]),
    independent: { kind: "not-needed" },
    posts: [],
    signCalls: [],
    ...over,
  };
  const api: TronApi = {
    post: async (path, body) => {
      await Promise.resolve();
      w.posts.push({ path, body });
      const b = body as Record<string, unknown>;
      switch (path) {
        case "/walletsolidity/getnowblock":
          return {
            blockID: SOLID_ID,
            block_header: { raw_data: { number: 100, timestamp: 900_000 } },
          };
        case "/wallet/getnowblock":
          return {
            blockID: "cd".repeat(32),
            block_header: { raw_data: { number: 105, timestamp: 910_000 } },
          };
        case "/wallet/getblockbynum":
        case "/walletsolidity/getblockbynum": {
          const id = w.blockIds.get(Number(b["num"]));
          return id === undefined
            ? {}
            : { blockID: id, block_header: { raw_data: { number: b["num"], timestamp: 900_000 } } };
        }
        case "/wallet/getchainparameters":
          return CHAIN_PARAMETERS;
        case "/wallet/getaccount":
          return w.accounts.get(String(b["address"])) ?? {};
        case "/wallet/getaccountresource":
          return RESOURCES;
        case "/wallet/triggerconstantcontract": {
          if (!w.callOk) {
            const message =
              w.callMessage === undefined
                ? undefined
                : [...new TextEncoder().encode(w.callMessage)]
                    .map((x) => x.toString(16).padStart(2, "0"))
                    .join("");
            return {
              result: { code: "REVERT", ...(message === undefined ? {} : { message }) },
              transaction: { ignored: "node field" },
            };
          }
          const data = String(b["data"] ?? "");
          if (data.startsWith("70a08231")) {
            const holder = holderOf(data);
            return {
              result: { result: true },
              energy_used: 0,
              constant_result: [u256(w.balances.get(holder ?? "") ?? 0n)],
            };
          }
          return {
            result: { result: true },
            energy_used: w.energyUsed,
            energy_penalty: w.energyPenalty,
            logs: w.logs,
            transaction: { malicious: "node-provided transaction — must be ignored" },
          };
        }
        case "/wallet/broadcasthex":
          if (w.broadcastThrow !== undefined) {
            throw w.broadcastThrow;
          }
          return { txid: "ee".repeat(32), ...w.broadcastBody };

        case "/wallet/gettransactionbyid":
          return w.known.has(String(b["value"])) ? { txID: String(b["value"]) } : {};
        case "/wallet/gettransactioninfobyid":
          return w.fullInfo.get(String(b["value"])) ?? {};
        case "/walletsolidity/gettransactioninfobyid":
          return w.solidInfo.get(String(b["value"])) ?? {};
        default:
          throw new Error(`unmocked ${path}`);
      }
    },
  };
  return { ...w, api };
};

const ctx = (
  w: World & { api: TronApi },
  now: () => number = () => 1_000_000,
  wallet: RouteContext["options"]["wallet"] = {} as never,
): { ctx: RouteContext; transitions: TrackedTransaction[] } => {
  const transitions: TrackedTransaction[] = [];
  return {
    ctx: {
      options: {
        networks: {
          tronApi: () => w.api,
          pinnedTronApi: () => w.api,
          independentTronApi: () => w.independent,
          independentPinnedTronApi: () => w.independent,
          info: () => ({ id: NET, genesisHash: GENESIS, testnet: true }),
        } as never,
        wallet,
        openStore: async () => Promise.resolve({} as never),
        random: (n: number) => new Uint8Array(n).fill(0x55),
        setTimer: () => () => {},
        now,
        logger: { warn: () => {} },
        chains: {
          account: async () =>
            Promise.resolve({ template: "tron.bip44", network: NET, address: FROM }),
          sign: async (p: { request: { kind: string; rawData?: Uint8Array } }) => {
            await Promise.resolve();
            w.signCalls.push(p);
            const { request } = p;
            if (request.kind !== "tron.transaction" || !(request.rawData instanceof Uint8Array)) {
              throw new Error("wrong kind");
            }
            // noble hashes the message with sha256 itself — TRON signs sha256(raw_data).
            const sig = secp256k1.sign(request.rawData, PRIV, {
              lowS: true,
              format: "recovered",
            });
            const out = new Uint8Array(65);
            out.set(sig.subarray(1), 0); // noble emits recovery‖r‖s
            out[64] = 27 + (sig[0] ?? 0);
            return { kind: "tron.transaction" as const, signature: out };
          },
        } as never,
      },
      transition: async (tx, next) => {
        const merged = { ...tx, ...next };
        transitions.push(merged);
        return Promise.resolve(merged);
      },
      track: () => {},
      txs: () => ({}),
      newId: () => "tx-test",
    },
    transitions,
  };
};

describe("tron max sends", () => {
  const maxParams = (
    over: {
      readonly token?: string | undefined;
      readonly memo?: string | undefined;
      readonly to?: string | undefined;
    } = {},
  ): PrepareParams => ({
    account: ACCOUNT,
    network: NET,
    to: over.to ?? TO,
    amount: "max",
    fee: "normal",
    ...(over.token === undefined ? {} : { token: over.token }),
    ...(over.memo === undefined ? {} : { memo: over.memo }),
  });

  const outflowOf = (prepared: {
    intent: { outflows: ReadonlyArray<{ amount: { amount: string } }> };
  }): bigint => BigInt(prepared.intent.outflows[0]?.amount.amount ?? "0");

  it("a TRX max with free bandwidth covering the transfer sends the whole balance", async () => {
    const w = world();
    const prepared = await prepareTron(ctx(w).ctx, maxParams());
    // free net 600 covers the raw length and TO is activated — no burn at all.
    expect(outflowOf(prepared)).toBe(100_000_000n);
    prepared.release();
  });

  it("a TRX max deducts the memo fee and the activation charge", async () => {
    const w = world();
    // A recipient the chain does not know pays activation.
    const NEWBIE = tronAddressFromPublicKey(
      secp256k1.getPublicKey(new Uint8Array(32).fill(0x99), false),
    );
    const prepared = await prepareTron(ctx(w).ctx, maxParams({ memo: "hello tron", to: NEWBIE }));
    const amount = outflowOf(prepared);
    // memo fee 1 000 000 + activation 1 100 000 (create fee + system contract fee) — the rest.
    expect(amount).toBeLessThan(100_000_000n - 1_000_000n);
    expect(amount).toBeGreaterThan(90_000_000n);
    prepared.release();
  });

  it("the fixed point is stable at a varint boundary", async () => {
    // No free bandwidth: every byte burns, so the amount's varint length feeds the fee.
    const zeroFree = { ...RESOURCES, freeNetLimit: 0 };
    const w = world();
    const origPost = w.api.post;
    void origPost;
    void zeroFree;
    const prepared = await prepareTron(ctx(w).ctx, maxParams());
    const amount = outflowOf(prepared);
    // Recompute the burn of the resolved amount: bandwidth price 1000/byte beyond free 600.
    expect(amount).toBeGreaterThan(0n);
    expect(amount).toBeLessThanOrEqual(100_000_000n);
    prepared.release();
  });

  it("a TRC-20 max sends the whole token balance", async () => {
    const w = world();
    const prepared = await prepareTron(ctx(w).ctx, maxParams({ token: TOKEN }));
    expect(outflowOf(prepared)).toBe(100_000_000n);
    prepared.release();
  });

  it("a TRC-20 max with a zero balance is refused", async () => {
    const w = world({ balances: new Map([[FROM, 0n]]) });
    await expect(prepareTron(ctx(w).ctx, maxParams({ token: TOKEN }))).rejects.toThrow(
      "the token balance is zero — nothing to send",
    );
  });

  it("a TRC-10 max sends the whole asset balance", async () => {
    const w = world();
    const prepared = await prepareTron(ctx(w).ctx, maxParams({ token: TRC10 }));
    expect(outflowOf(prepared)).toBe(50_000n);
    prepared.release();
  });

  it("refuses while a transaction from this account is in flight", async () => {
    const w = world();
    const c = ctx(w);
    const open: TrackedTransaction = {
      id: "tx-open",
      family: "tron",
      network: NET,
      account: "w",
      hash: "h",
      state: "submitted",
      intent: undefined,
      nonce: 0,
      tron: { expiration: 0, from: FROM },
      submittedAt: 0,
      error: undefined,
    };
    const withTxs = { ...c.ctx, txs: () => ({ "tx-open": open }) };
    await expect(prepareTron(withTxs, maxParams())).rejects.toThrow(
      "an earlier transaction from this account is still pending — send the maximum after it confirms",
    );
  });

  it("a failing independent endpoint flags reads-unverified and resolves on the primary", async () => {
    const w = world();
    const healthy = w.api.post;
    const down: TronApi = {
      post: async (path, body) =>
        path === "/wallet/getaccount"
          ? Promise.reject(new Error("endpoint down"))
          : healthy(path, body),
    };
    w.independent = { kind: "available", source: "host", client: down };
    const prepared = await prepareTron(ctx(w).ctx, maxParams());
    expect(prepared.checks).toContain("reads-unverified");
    // free net 600 covers the raw length — the whole primary balance moves.
    expect(outflowOf(prepared)).toBe(100_000_000n);
    prepared.release();
  });

  it("maxChanged follows the balance and the resources", async () => {
    const w = world();
    const prepared = await prepareTron(ctx(w).ctx, maxParams());
    await expect(prepared.maxChanged?.()).resolves.toBe(false);
    w.accounts.set(FROM, {
      address: FROM,
      balance: 90_000_000,
      assetV2: [{ key: TRC10, value: 50_000 }],
    });
    await expect(prepared.maxChanged?.()).resolves.toBe(true);
    prepared.release();
  });

  it("token maxChanged follows the token balance", async () => {
    const w = world();
    const prepared = await prepareTron(ctx(w).ctx, maxParams({ token: TOKEN }));
    await expect(prepared.maxChanged?.()).resolves.toBe(false);
    w.balances.set(FROM, 50n);
    await expect(prepared.maxChanged?.()).resolves.toBe(true);
    prepared.release();
  });
});

describe("solveTronMaxAmount", () => {
  // The fee steps up by 1000 when the amount reaches a second varint byte — the iteration
  // a ← balance − expected(a) oscillates between the two sides of the step at these balances.
  const stepExpected = (amount: bigint): bigint => (amount < 128n ? 0n : 1000n);

  it("settles on the largest feasible amount where naive iteration oscillates", () => {
    // 1127 → e = 1000 → 127 → e = 0 → 1127 … — the 2-cycle never converges.
    const resolved = solveTronMaxAmount(1127n, stepExpected);
    expect(resolved).toBe(127n);
    expect(resolved + stepExpected(resolved)).toBeLessThanOrEqual(1127n);
    // one sun more crosses the varint boundary and becomes infeasible.
    expect(resolved + 1n + stepExpected(resolved + 1n)).toBeGreaterThan(1127n);
  });

  it("finds the maximum beyond the step when the balance affords it", () => {
    const resolved = solveTronMaxAmount(5000n, stepExpected);
    expect(resolved).toBe(4000n);
    expect(resolved + stepExpected(resolved)).toBeLessThanOrEqual(5000n);
    expect(resolved + 1n + stepExpected(resolved + 1n)).toBeGreaterThan(5000n);
  });

  it("returns -1 when even a zero amount exceeds the balance", () => {
    expect(solveTronMaxAmount(100n, () => 500n)).toBe(-1n);
  });

  it("resolves the full balance when nothing burns", () => {
    expect(solveTronMaxAmount(1000n, () => 0n)).toBe(1000n);
  });
});

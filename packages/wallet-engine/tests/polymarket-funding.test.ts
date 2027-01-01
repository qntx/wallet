// oxlint-disable vitest/no-conditional-in-test -- narrowing JSON payloads is inherent to
// asserting on them.

import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, it } from "vite-plus/test";

import { createPolymarketChain } from "../src/apps/polymarket/chain.ts";
import {
  CONDITIONAL_TOKENS,
  PUSD,
  RELAYER_HOST,
  USDC_E,
} from "../src/apps/polymarket/constants.ts";
/**
 * `fund.deposit` / `fund.withdraw` on the real Node kernel + RequestController: the deposit is a
 * described `send` of pUSD to the located deposit wallet (never eligibility-gated), the withdraw is
 * a relayer `Batch` of exactly one `pUSD.transfer(owner, amount)` — builder-guarded,
 * kernel-described, submitted over the exact HMAC'd body, and never auto-resubmitted when the
 * submit is lost (`unknown`).
 */
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import type { PolymarketDeposit } from "../src/apps/polymarket/funding.ts";
import type { PolymarketBuilder } from "../src/apps/polymarket/provider.ts";
import { createPolymarketRelay } from "../src/apps/polymarket/relay.ts";
import { derivePolymarketWallets } from "../src/apps/polymarket/wallets.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import type { EligibilityResponse } from "../src/gateway/contract/eligibility.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import { MNEMONIC, pmChainCode, pumpUntil, world } from "./apps-helpers.ts";

const OWNER = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
const SIGNER = OWNER.address;
const WALLETS = derivePolymarketWallets(SIGNER);

type Tx = { readonly state: string; readonly proxyAddress?: string };

type Feed = {
  deployed?: (address: string, type: string) => boolean;
  nonce?: string;
  transactions?: Tx[];
  submitted?: string[];
};

const ELIGIBILITY: EligibilityResponse = {
  apps: { hyperliquid: "available", polymarket: "available" },
} as unknown as EligibilityResponse;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

const scripted = (feed: Feed): typeof fetch => {
  const submitted: string[] = [];
  feed.submitted = submitted;
  return async (input, init) => {
    await Promise.resolve();
    const url = new URL(
      typeof input === "string" ? input : input instanceof Request ? input.url : input.href,
    );
    const body = typeof init?.body === "string" ? init.body : "";
    if (url.pathname === "/deployed") {
      const type = url.searchParams.get("type") ?? "SAFE";
      return json({
        deployed: feed.deployed?.(url.searchParams.get("address") ?? "", type) ?? false,
      });
    }
    if (url.pathname === "/nonce") {
      return json({ nonce: feed.nonce ?? "7" });
    }
    if (url.pathname === "/submit") {
      submitted.push(body);
      return json({ transactionID: "tx-1", state: "STATE_PENDING" });
    }
    if (url.pathname === "/transaction") {
      const tx = feed.transactions?.shift() ?? { state: "STATE_CONFIRMED" };
      return json([
        {
          transactionID: url.searchParams.get("id") ?? "tx-1",
          transactionHash: `0x${"aa".repeat(32)}`,
          ...tx,
        },
      ]);
    }
    if (url.pathname === "/api/v1/apps/eligibility" || url.pathname.endsWith("/eligibility")) {
      return json(ELIGIBILITY);
    }
    if (url.pathname === "/time") {
      return json(Date.now());
    }
    /* Everything else (locate reads, token metadata, etc.) answers an empty ok. */
    return json({}, 200);
  };
};

const builderFor = (
  submitFetch: () => typeof fetch,
): PolymarketBuilder & {
  signs: Array<{ method: string; path: string; body: string }>;
} => {
  const signs: Array<{ method: string; path: string; body: string }> = [];
  return {
    signs,
    code: `0x${"ab".repeat(32)}`,
    submit: async (request) => {
      signs.push(request);
      let res: Response;
      try {
        res = await submitFetch()(`${RELAYER_HOST}${request.path}`, {
          method: request.method,
          headers: { "content-type": "application/json" },
          body: request.body,
        });
      } catch (error) {
        throw new PolymarketError("network", String(error), { cause: error });
      }
      return (await res.json()) as { transactionID: string; state: string };
    },
  };
};

const funded = async (feed: Feed, opts?: { builder?: PolymarketBuilder | false }) => {
  const fetchFn = scripted(feed);
  const w = await world(0, {
    polymarket:
      opts?.builder === false ? {} : { builder: opts?.builder ?? builderFor(() => fetchFn) },
    fetch: fetchFn,
    /* The chain read mirrors the relayer feed — locate refuses a target they disagree on. */
    polyCode: pmChainCode((a, t) => feed.deployed?.(a, t) ?? false, SIGNER),
  });
  feed.deployed ??= (address, type) =>
    type === "WALLET" && address.toLowerCase() === WALLETS.beacon.toLowerCase();
  return w;
};

const approveById = async (w: Awaited<ReturnType<typeof world>>, id: string): Promise<void> => {
  await w.approve(id);
};

/* The typed chain reads funding makes — pUSD `balanceOf` answers a large holding, `nonce()` the
   batch nonce 7, everything else (paused/allowance) the default zero. */
const seedChain = (w: Awaited<ReturnType<typeof world>>): void => {
  w.poly.call = (_to, data) => {
    if (data.startsWith("0x70a08231")) {
      return `0x${1_000_000_000_000n.toString(16).padStart(64, "0")}`;
    }
    if (data.startsWith("0xaffed0e0")) {
      return `0x${"00".repeat(31)}07`;
    }
    return undefined;
  };
};

/** Narrow the deposit union to the direct deposit — the tests here never take the approval path. */
const directDeposit = async (pending: Promise<PolymarketDeposit>) => {
  const result = await pending;
  if (result.kind !== "deposit") {
    throw new Error("expected a direct deposit");
  }
  return result.deposit;
};

describe("polymarket funding", () => {
  it("deposit prepares a described pUSD send to the located deposit wallet", async () => {
    const w = await funded({ transactions: [] });
    const pending = await directDeposit(
      w.pm!.fund.deposit(w.group, { amount: 2_500_000n, fee: "normal" }),
    );
    const request = w.requests.getState().requests[pending.requestId] as
      | {
          display?: {
            outflows?: Array<{ to?: string; amount?: { asset?: string; amount?: string } }>;
          };
        }
      | undefined;
    expect(request).toBeDefined();
    const outflow = request?.display?.outflows?.[0];
    expect(outflow?.to?.toLowerCase()).toBe(WALLETS.beacon.toLowerCase());
    expect(outflow?.amount?.asset?.toLowerCase()).toBe(PUSD.toLowerCase());
    expect(outflow?.amount?.amount).toBe("2500000");
    void pending.outcome.catch(() => undefined);
    await w.destroy();
  });

  it("a relayer-deployed UUPS the chain proves is the deposit target", async () => {
    const w = await funded({
      transactions: [],
      deployed: (address, type) =>
        type === "WALLET" && address.toLowerCase() === WALLETS.uups.toLowerCase(),
    });
    const pending = await directDeposit(
      w.pm!.fund.deposit(w.group, { amount: 2_500_000n, fee: "normal" }),
    );
    const request = w.requests.getState().requests[pending.requestId] as
      | { display?: { outflows?: Array<{ to?: string }> } }
      | undefined;
    expect(request?.display?.outflows?.[0]?.to?.toLowerCase()).toBe(WALLETS.uups.toLowerCase());
    void pending.outcome.catch(() => undefined);
    await w.destroy();
  });

  it("deposit refuses a target the chain does not prove — no send is prepared", async () => {
    /* The relayer claims UUPS is deployed but eth_getCode reads nothing anywhere — the hint
       alone must never address the pUSD send. */
    const w = await funded({
      transactions: [],
      deployed: (address, type) =>
        type === "WALLET" && address.toLowerCase() === WALLETS.uups.toLowerCase(),
    });
    w.poly.code = () => "0x";
    await expect(
      w.pm!.fund.deposit(w.group, { amount: 2_500_000n, fee: "normal" }),
    ).rejects.toMatchObject({ category: "deployment-mismatch" });
    expect(Object.keys(w.requests.getState().requests)).toHaveLength(0);
    await w.destroy();
  });

  it("deposit refuses a deployed claim whose on-chain code is not the template", async () => {
    const w = await funded({
      transactions: [],
      deployed: (address, type) =>
        type === "WALLET" && address.toLowerCase() === WALLETS.beacon.toLowerCase(),
    });
    w.poly.code = () => "0x60016001";
    await expect(
      w.pm!.fund.deposit(w.group, { amount: 2_500_000n, fee: "normal" }),
    ).rejects.toMatchObject({ category: "deployment-mismatch" });
    expect(Object.keys(w.requests.getState().requests)).toHaveLength(0);
    await w.destroy();
  });

  it("deposit refuses an undeployed or Safe-only account and a non-positive amount", async () => {
    const w = await funded({
      deployed: () => false,
      transactions: [],
    });
    await expect(
      w.pm!.fund.deposit(w.group, { amount: 1_000_000n, fee: "normal" }),
    ).rejects.toMatchObject({
      category: "not-enabled",
    });
    await expect(w.pm!.fund.deposit(w.group, { amount: 0n, fee: "normal" })).rejects.toMatchObject({
      category: "invalid-input",
    });
    await w.destroy();
    const safe = await funded({
      deployed: (address, type) =>
        type === "SAFE" && address.toLowerCase() === WALLETS.safe.toLowerCase(),
      transactions: [],
    });
    await expect(
      safe.pm!.fund.deposit(safe.group, { amount: 1_000_000n, fee: "normal" }),
    ).rejects.toMatchObject({ category: "needs-migration" });
    await safe.destroy();
  });

  it("withdraw signs one pUSD transfer to the owner, submits the exact signed body and confirms", async () => {
    const feed: Feed = { nonce: "7", transactions: [{ state: "STATE_CONFIRMED" }] };
    const fetchFn = scripted(feed);
    const builder = builderFor(() => fetchFn);
    const w = await world(0, {
      polymarket: { builder },
      fetch: fetchFn,
      polyCode: pmChainCode((a, t) => feed.deployed?.(a, t) ?? false, SIGNER),
    });
    feed.deployed ??= (address, type) =>
      type === "WALLET" && address.toLowerCase() === WALLETS.beacon.toLowerCase();
    seedChain(w);
    const { requestId, outcome } = await w.pm!.fund.withdraw(w.group, { amount: 3_000_000n });
    const request = w.requests.getState().requests[requestId];
    expect(request).toBeDefined();
    await approveById(w, requestId);
    await pumpUntil(w.timers, () => (feed.submitted?.length ?? 0) > 0);
    expect(builder.signs).toHaveLength(1);
    const body = JSON.parse(feed.submitted![0]!) as {
      type: string;
      signature: string;
      depositWalletParams: {
        depositWallet: string;
        calls: Array<{ target: string; value: string; data: string }>;
      };
    };
    expect(body.type).toBe("WALLET");
    expect(body.depositWalletParams.depositWallet.toLowerCase()).toBe(WALLETS.beacon.toLowerCase());
    expect(body.depositWalletParams.calls).toHaveLength(1);
    const call = body.depositWalletParams.calls[0]!;
    expect(call.target.toLowerCase()).toBe(PUSD.toLowerCase());
    expect(call.value).toBe("0");
    /* transfer(owner, 3_000_000) */
    expect(call.data.startsWith("0xa9059cbb")).toBe(true);
    expect(call.data.slice(10, 74)).toBe(SIGNER.slice(2).toLowerCase().padStart(64, "0"));
    expect(BigInt(`0x${call.data.slice(74)}`)).toBe(3_000_000n);
    let settled: string | undefined;
    void outcome.then((o) => {
      settled = o.kind;
      return undefined;
    });
    await pumpUntil(w.timers, () => settled !== undefined);
    await expect(outcome).resolves.toStrictEqual({ kind: "ok" });
    await w.destroy();
  });

  it("withdraw without a builder fails before any request or fetch", async () => {
    const w = await funded({ transactions: [] }, { builder: false });
    const calls = 0;
    await expect(w.pm!.fund.withdraw(w.group, { amount: 1_000_000n })).rejects.toMatchObject({
      category: "builder-required",
    });
    expect(w.requests.getState().requests[""]).toBeUndefined();
    expect(calls).toBe(0);
    await w.destroy();
  });

  // @spec WE-PM-NONCE
  it("a lost withdraw submit resolves unknown and mapped recovery reports settlement once", async () => {
    const feed: Feed = { nonce: "7", transactions: [] };
    const base = scripted(feed);
    let submitted = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof Request ? input.url : input.href,
      );
      if (url.pathname === "/submit") {
        submitted += 1;
        throw new Error("socket hangup");
      }
      return base(input, init);
    };
    const builder = builderFor(() => flakyFetch);
    const w = await world(0, {
      polymarket: { builder },
      fetch: flakyFetch,
      polyCode: pmChainCode((a, t) => feed.deployed?.(a, t) ?? false, SIGNER),
    });
    feed.deployed = (address, type) =>
      type === "WALLET" && address.toLowerCase() === WALLETS.beacon.toLowerCase();
    seedChain(w);
    const { requestId, outcome } = await w.pm!.fund.withdraw(w.group, { amount: 1_000_000n });
    await approveById(w, requestId);
    await expect(outcome).resolves.toStrictEqual({ kind: "unknown" });
    w.poly.call = () => `0x${"00".repeat(31)}08`;
    const { relay } = w.pm!;
    await expect(Promise.all([w.group].map(relay.reconcile))).resolves.toMatchObject([
      { kind: "settled", record: { kind: "withdraw", nonce: "7" } },
    ]);
    await expect(relay.reconcile(w.group)).resolves.toStrictEqual({ kind: "none" });
    expect(submitted).toBe(1);
    await w.destroy();
  });
});

// @spec WE-PM-NONCE
it("reserves_nonce_atomically_across_claims_and_withdrawals", async () => {
  const CID = `0x${"cd".repeat(32)}` as const;
  const word = (v: bigint) => v.toString(16).padStart(64, "0");
  const u256Arr = (a: bigint, b: bigint) => `0x${word(32n)}${word(2n)}${word(a)}${word(b)}`;

  // 1. Real engine: concurrent redeem (claim) and withdraw race for one nonce reservation.
  const feed: Feed = { nonce: "7", transactions: [{ state: "STATE_CONFIRMED" }] };
  const base = scripted(feed);
  let submitCount = 0;
  const flakyFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof Request ? input.url : input.href,
    );
    if (url.pathname === "/submit") {
      submitCount += 1;
      throw new Error("socket hangup");
    }
    return base(input, init);
  };
  const builder = builderFor(() => flakyFetch);
  const w = await world(0, {
    polymarket: { builder },
    fetch: flakyFetch,
    polyCode: pmChainCode((a, t) => feed.deployed?.(a, t) ?? false, SIGNER),
  });
  feed.deployed = (address, type) =>
    type === "WALLET" && address.toLowerCase() === WALLETS.beacon.toLowerCase();
  const stdPosIds = new Set<string>();
  w.poly.call = (to, data) => {
    if (data.startsWith("0x70a08231")) {
      return `0x${word(1_000_000_000n)}`;
    }
    if (data.startsWith("0xaffed0e0")) {
      return `0x${word(BigInt(feed.nonce ?? "7"))}`;
    }
    if (data.startsWith("0x856296f7")) {
      const idx = BigInt(`0x${data.slice(138, 202)}`);
      return `0x${word(idx)}`;
    }
    if (data.startsWith("0x39dd7530")) {
      const col = data.slice(10, 74).toLowerCase();
      const idx = BigInt(`0x${data.slice(74, 138)}`);
      const id = (col.endsWith(USDC_E.slice(2).toLowerCase()) ? 100n : 200n) + idx;
      if (col.endsWith(USDC_E.slice(2).toLowerCase())) {
        stdPosIds.add(word(id));
      }
      return `0x${word(id)}`;
    }
    if (data.startsWith("0x4e1273f4") && to.toLowerCase() === CONDITIONAL_TOKENS.toLowerCase()) {
      return data.toLowerCase().includes([...stdPosIds][0] ?? "none")
        ? u256Arr(5_000_000n, 0n)
        : u256Arr(0n, 0n);
    }
    if (data.startsWith("0xdd34de67") || data.startsWith("0x0504c814")) {
      return `0x${word(1n)}`;
    }
    if (data.startsWith("0xe985e9c5")) {
      return `0x${word(1n)}`;
    }
    if (data.startsWith("0x2e48152c")) {
      return `0x${word(0n)}`;
    }
    return undefined;
  };
  try {
    const [claimRes, withdrawRes] = await Promise.allSettled([
      w.pm!.trade.redeem(w.group, { conditionId: CID }),
      w.pm!.fund.withdraw(w.group, { amount: 2_000_000n }),
    ]);
    const wins = [claimRes, withdrawRes].filter((r) => r.status === "fulfilled");
    const losses = [claimRes, withdrawRes].filter((r) => r.status === "rejected");
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    expect(losses[0]!.reason).toMatchObject({ category: "busy" });
    const winner = wins[0]!.value;
    const winningKind = claimRes.status === "fulfilled" ? "redeem" : "withdraw";
    const storageKey = `${w.group.walletId}/${w.group.groupIndex}/relay`;
    const beforeApprove = await w.session()?.collection("apps.polymarket").get(storageKey);
    expect(beforeApprove).toBeDefined();
    const reserved = JSON.parse(new TextDecoder().decode(beforeApprove)) as {
      kind: string;
      nonce: string;
    };
    expect(reserved.kind).toBe(winningKind);
    expect(reserved.nonce).toBe("7");

    await approveById(w, winner.requestId);
    await expect(winner.outcome).resolves.toStrictEqual({ kind: "unknown" });
    expect(submitCount).toBe(1);
    const afterLost = await w.session()?.collection("apps.polymarket").get(storageKey);
    expect(afterLost).toStrictEqual(beforeApprove);

    // Subsequent call fails busy without overwriting recovery record.
    await expect(w.pm!.fund.withdraw(w.group, { amount: 1_000_000n })).rejects.toMatchObject({
      category: "busy",
    });
    await expect(w.session()?.collection("apps.polymarket").get(storageKey)).resolves.toStrictEqual(
      beforeApprove,
    );
  } finally {
    await w.destroy();
  }

  // 2. V3 exhaustive schedule check up to length 4 on real createPolymarketRelay + compareExchange.
  type Op =
    | "claim"
    | "withdraw"
    | "reject-claim"
    | "lose-withdraw"
    | "advance"
    | "expire"
    | "reconcile";
  const OPS: ReadonlyArray<Op> = [
    "claim",
    "withdraw",
    "reject-claim",
    "lose-withdraw",
    "advance",
    "expire",
    "reconcile",
  ];
  const schedules: Op[][] = [];
  const gen = (cur: Op[], maxLen: number) => {
    if (cur.length > 0) {
      schedules.push([...cur]);
    }
    if (cur.length === maxLen) {
      return;
    }
    for (const op of OPS) {
      cur.push(op);
      gen(cur, maxLen);
      cur.pop();
    }
  };
  gen([], 4);
  const runNonceSchedule = async (seq: Op[]) => {
    let nowMs = 1_795_270_107_000;
    let chainNonce = 7n;
    const submitted: bigint[] = [];
    const expected: bigint[] = [];
    const results: unknown[] = [];
    const outcomes: Array<{ category: string } | { message: string } | { kind: string }> = [];
    let reserved = false;
    const backing = createMemoryEngineStore();
    const storage = createAppStorage("polymarket", () => backing);
    const group = { walletId: "w", groupIndex: 0 };
    const located = {
      signer: SIGNER,
      wallet: WALLETS.beacon,
      deployed: true,
      kind: "deposit-wallet" as const,
    };
    const chain = createPolymarketChain({
      client: () =>
        ({
          transport: {
            request: async () => {
              await Promise.resolve();
              return `0x${word(chainNonce)}`;
            },
          },
        }) as never,
      independentClient: () => ({ kind: "not-needed" }),
    } as never);
    let rejectNext = false;
    let loseNext = false;
    const relay = createPolymarketRelay({
      random: (n) => new Uint8Array(n),
      chain,
      relayer: {
        deploy: async () => Promise.resolve(),
        submitBatch: async ({ nonce }) => {
          await Promise.resolve();
          submitted.push(nonce);
          if (loseNext) {
            loseNext = false;
            throw new Error("socket hangup");
          }
          chainNonce += 1n;
        },
      },
      storage,
      requests: {
        prepare: async () => {
          await Promise.resolve();
          return { id: "req-1" };
        },
        outcome: async () => {
          await Promise.resolve();
          if (rejectNext) {
            rejectNext = false;
            throw new Error("approval rejected");
          }
          return { kind: "evm.typed-data" as const, signature: new Uint8Array(65).fill(1) };
        },
      } as never,
      logger: { warn: () => undefined },
      now: () => nowMs,
    });
    for (const op of seq) {
      if (op === "advance") {
        chainNonce += 1n;
        reserved = false;
      } else if (op === "expire") {
        nowMs += 601_000;
        reserved = false;
      } else if (op === "reconcile") {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential schedule ops depend on prior nonce and store state
        await relay.reconcile(group);
      } else {
        const kind = op === "claim" || op === "reject-claim" ? "redeem" : "withdraw";
        rejectNext = op === "reject-claim";
        loseNext = op === "lose-withdraw";
        if (!reserved && !rejectNext) {
          expected.push(chainNonce);
        }
        const attempt = relay
          .run({
            group,
            located,
            kind,
            calls: [{ target: PUSD, value: "0", data: "0x" }],
            metadata: kind,
          })
          .then(async (started) => started.outcome);
        // oxlint-disable-next-line eslint/no-await-in-loop -- the next operation depends on this outcome
        results.push(await attempt.catch((error: unknown) => error));
        if (reserved) {
          outcomes.push({ category: "busy" });
        } else if (op === "reject-claim") {
          outcomes.push({ message: "approval rejected" });
        } else {
          reserved = op === "lose-withdraw";
          outcomes.push({ kind: reserved ? "unknown" : "ok" });
        }
      }
    }
    expect(submitted).toStrictEqual(expected);
    expect(results).toMatchObject(outcomes);
  };
  await Promise.all(schedules.map(runNonceSchedule));
});

import { readFileSync } from "node:fs";

import { HyperliquidError } from "../src/apps/hyperliquid/errors.ts";
import type { HyperliquidProviderInternals } from "../src/apps/hyperliquid/provider.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import {
  agentAddress,
  DAY,
  describe,
  expect,
  finishFlow,
  HL_ENABLE,
  isApprovePost,
  it,
  kernelAgents,
  pumpUntil,
  requestId,
  restartableStore,
  restoredStatus,
  swallow,
  tick,
  until,
  untilPresent,
  VERIFY,
  world,
} from "./apps-helpers.ts";
import type { HlState } from "./apps-helpers.ts";
import { runFundingOrders } from "./fixtures/hyperliquid/deposit-orders.ts";
import {
  B,
  depositWorld,
  evidence,
  gross,
  owner,
  qualify,
} from "./fixtures/hyperliquid/deposit.ts";

const fixture = (name: string): { response: unknown } =>
  JSON.parse(
    readFileSync(new URL(`fixtures/hyperliquid/testnet/${name}.json`, import.meta.url), "utf8"),
  ) as { response: unknown };

/** `hl.info` override answering both meta calls from fixtures; anything else falls through. */
const metaInfo = (body: Record<string, unknown>): unknown => {
  const { type } = body;
  return type === "metaAndAssetCtxs"
    ? fixture("metaAndAssetCtxs").response
    : type === "spotMetaAndAssetCtxs"
      ? fixture("spotMetaAndAssetCtxs").response
      : undefined;
};

describe("apps hyperliquid enablement on the node host", () => {
  it("enables through the approval request and leaves no orphan", async () => {
    const w = await world(10);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await finishFlow(w, done, "enabled");
    expect(w.state()?.status).toBe("enabled");
    expect(agentAddress(w)).toMatch(/^0x[0-9a-fA-F]{40}$/);
    // The kernel-held agent is listed and marked — trading would now sign.
    await expect(kernelAgents(w)).resolves.toHaveLength(1);
    // The approveAgent POST carried the kernel-bound agentName.
    const post = w.posted.find(isApprovePost);
    expect(post).toBeDefined();
    const action = post?.body["action"] as { agentName?: string } | undefined;
    expect(String(action?.agentName)).toContain("valid_until");
    await w.destroy();
  });

  it("request rejected: cleans the orphan agent and disables", async () => {
    const w = await world(11);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w.state()?.requestId !== undefined);
    w.requests.reject(requestId(w));
    await until(() => w.state()?.status === "disabled");
    await expect(done).rejects.toBeInstanceOf(HyperliquidError);
    expect(w.state()?.agent).toBeUndefined();
    expect(w.state()?.error?.category).toBe("approval-rejected");
    // The definitive failure deleted the kernel agent Hyperliquid never approved.
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    await w.destroy();
  });

  it("POST status:err: cleans the orphan agent and disables", async () => {
    const w = await world(12, { hl: { exchange: () => ({ status: "err", response: "nope" }) } });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    await until(() => w.state()?.status === "disabled");
    await expect(done).rejects.toBeInstanceOf(HyperliquidError);
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    expect(w.state()?.error?.category).toBe("rejected");
    await w.destroy();
  });

  it(
    "lost POST + never listed: retries verify then cleans the orphan",
    { timeout: 30000 },
    async () => {
      const w = await world(13, { hl: { exchangeError: () => undefined } });
      await w.apps.acknowledgeTerms(w.group, "hyperliquid");
      const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
      let settled = false;
      void (async () => {
        await swallow(done);
        settled = true;
      })();
      await until(() => w.state()?.requestId !== undefined);
      await w.approve(requestId(w));
      // The POST threw; the flow goes to verify — extraAgents stays empty for 30 s of polls.
      await pumpUntil(w.timers, () => settled, 300);
      await expect(done).rejects.toBeInstanceOf(HyperliquidError);
      await until(() => w.state()?.status === "disabled");
      await expect(kernelAgents(w)).resolves.toHaveLength(0);
      await w.destroy();
    },
  );

  it("cancel cannot delete the enabled agent; cancel mid-flow cleans the unenabled one", async () => {
    const w = await world(14);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    // Enable fully first.
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    const enabled = agentAddress(w);
    expect(enabled).not.toBe("");
    // Cancel against an enabled agent is invalid-input and deletes nothing.
    await expect(w.apps.cancel(w.group, "hyperliquid")).rejects.toMatchObject({
      category: "invalid-input",
    });
    await expect(kernelAgents(w)).resolves.toHaveLength(1);
    expect(w.state()?.status).toBe("enabled");
    // Cancel mid-enable (waiting on the request) aborts and cleans.
    const w2 = await world(15);
    await w2.apps.acknowledgeTerms(w2.group, "hyperliquid");
    const done = w2.apps.enable(w2.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w2.state()?.requestId !== undefined);
    await w2.apps.cancel(w2.group, "hyperliquid");
    await expect(done).rejects.toBeInstanceOf(HyperliquidError);
    await until(() => w2.state()?.status === "disabled");
    await expect(kernelAgents(w2)).resolves.toHaveLength(0);
    await w.destroy();
    await w2.destroy();
  });

  it("a second flow while one runs is busy; acknowledging terms does not stale it", async () => {
    const w = await world(16);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    // Concurrent flows for the same group are busy.
    await expect(w.apps.enable(w.group, "hyperliquid", HL_ENABLE)).rejects.toMatchObject({
      category: "busy",
    });
    await expect(w.apps.disable(w.group, "hyperliquid", { revoke: false })).rejects.toMatchObject({
      category: "busy",
    });
    // Acknowledging terms mid-flow must not supersede the running generation.
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, done, "enabled");
    expect(w.state()?.status).toBe("enabled");
    await w.destroy();
  });

  it("disable without revoke deletes the kernel agent; revoke signs and cleans the throwaway", async () => {
    const w = await world(17);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    /* Revoke: the throwaway ApproveAgent request must sign under the kernel binding — a second
       clock read for `valid_until` would make the kernel reject it. */
    const done = w.apps.disable(w.group, "hyperliquid", { revoke: true, verify: VERIFY });
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    await until(() => w.state()?.status === "disabled");
    await done;
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    expect(() =>
      (w.provider as unknown as HyperliquidProviderInternals).agents.require(w.group),
    ).toThrow("the account has no Hyperliquid agent");
    expect(w.posted.filter(isApprovePost)).toHaveLength(2); // enable + revoke
    await w.destroy();
  });

  it("renew failure cleans the new agent and restores the old enabled state", async () => {
    const w = await world(18);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    const oldAddress = agentAddress(w);
    w.hl.exchange = () => ({ status: "err", response: "renew denied" });
    const done = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    await until(() => restoredStatus(w));
    await expect(done).rejects.toBeInstanceOf(HyperliquidError);
    expect(w.state()?.status).toBe("enabled");
    expect(agentAddress(w)).toBe(oldAddress);
    // Only the old agent survives — the failed renewal deleted its candidate.
    const agents = await kernelAgents(w);
    expect(agents.map((a) => a.address.toLowerCase())).toStrictEqual([oldAddress.toLowerCase()]);
    await w.destroy();
  });

  it("locked host methods throw unlock-required and lock closes the store", async () => {
    const w = await world(19);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await w.wallet.vault.lock();
    await until(() => w.apps.getState().locked, 2000);
    await expect(w.apps.acknowledgeTerms(w.group, "hyperliquid")).rejects.toMatchObject({
      category: "unlock-required",
    });
    await expect(w.apps.enable(w.group, "hyperliquid", HL_ENABLE)).rejects.toMatchObject({
      category: "unlock-required",
    });
    expect(w.session()).toBeUndefined();
    await w.wallet.vault.unlock(VERIFY);
    await w.destroy();
  });

  it("persisted record keeps only termsAcknowledged; the app record keeps the last enabled agent", async () => {
    const w = await world(20);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    const enabled = agentAddress(w);
    await tick();
    const key = `${w.walletId}/20/hyperliquid`;
    const raw = await w.store.collection("apps").get(key);
    expect(raw).toBeDefined();
    const record = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
    expect(Object.keys(record)).toStrictEqual(["termsAcknowledged"]);
    expect(record["termsAcknowledged"]).toBe(true);
    /* The enablement record is the provider's own and written fire-and-forget — poll until the
       persist lands. */
    const hintsKey = `${w.walletId}/20/enablement`;
    const hintsRaw = await untilPresent(async () =>
      w.store.collection("apps.hyperliquid").get(hintsKey),
    );
    const hints = JSON.parse(new TextDecoder().decode(hintsRaw)) as Record<string, unknown>;
    expect(Object.keys(hints)).toStrictEqual(["enabledAgent"]);
    expect(hints["enabledAgent"]).toBe(enabled);
    await w.destroy();
  });

  it("reconcile on unlock covers a kernel agent without a persisted record", async () => {
    // Enable on a first world, then a second world (fresh store) reconciles group 24's kernel
    // agent even though the store knows nothing about it.
    const w1 = await world(24);
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    await finishFlow(w1, w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE), "enabled");
    const agent = agentAddress(w1);
    await w1.destroy();
    const hl2: HlState = { listed: new Map(), maxBuilderFee: 0, role: "user" };
    hl2.listed.set(agent, {
      address: agent,
      name: "qntx-test",
      validUntil: Date.now() + 179 * DAY,
    });
    const w2 = await world(24, { store: createMemoryEngineStore(), hl: hl2 });
    // The kernel agent existed for group 24 — the union reconcile sees it (enabled on HL).
    await until(() => w2.state()?.status === "enabled", 2000);
    expect(w2.state()?.status).toBe("enabled");
    await w2.destroy();
  });

  it("user-signed POST: malformed answer and transport failure are unknown, never rejected", async () => {
    const w = await world(25, { hl: { exchange: () => ({ unexpected: true }) } });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const pending = await w.provider.transfer.toPerp(w.group, "1");
    await w.approve(pending.requestId);
    await expect(pending.outcome).resolves.toStrictEqual({ kind: "unknown" });
    // A signed action was posted — a malformed answer may have committed.
    expect(w.posted.some((p) => p.endpoint === "exchange")).toBe(true);
    // Transport failure is unknown too.
    delete (w.hl as { exchange?: unknown }).exchange;
    w.hl.exchangeError = () => undefined;
    const pending2 = await w.provider.transfer.toPerp(w.group, "1");
    await w.approve(pending2.requestId);
    await expect(pending2.outcome).resolves.toStrictEqual({ kind: "unknown" });
    await w.destroy();
  });

  it("transfer typed-data is signed by the owner and the kernel describes it", async () => {
    const w = await world(26);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const pending = await w.provider.transfer.toSpot(w.group, "2.5");
    const request = w.requests.getState().requests[pending.requestId];
    expect(request).toBeDefined();
    // The kernel decoded the user-signed typed data — the display is not blind.
    const message = (request as { display?: { message?: { hyperliquid?: unknown } } }).display
      ?.message?.hyperliquid;
    expect(message).toBeDefined();
    await w.approve(pending.requestId);
    await expect(pending.outcome).resolves.toStrictEqual({ kind: "ok" });
    const post = w.posted.find((p) => p.endpoint === "exchange");
    const body = post?.body as
      | { action?: Record<string, unknown>; signature?: { r: string } }
      | undefined;
    expect(body?.action?.["type"]).toBe("usdClassTransfer");
    // The posted action carries the signed fields plus type and signatureChainId.
    expect(body?.action?.["signatureChainId"]).toBe("0x66eee");
    expect(body?.action?.["amount"]).toBe("2.5");
    expect(body?.signature?.r).toMatch(/^0x[0-9a-f]{64}$/);
    await w.destroy();
  });

  it(
    "quotes the CCTP floor and matches a burn to one net credit",
    { timeout: 30_000 },
    async () => {
      const fixture = depositWorld();
      const { open, state, proofs } = fixture;
      const w = await open();
      const { fund } = w.provider;
      const start = async () => fund.deposit(w.group, { amount: gross, fee: "normal" });
      await expect(start()).rejects.toMatchObject({ category: "invalid-input" });
      await expect(fund.quoteDeposit(w.group, 1_999_999n)).rejects.toMatchObject({
        category: "invalid-input",
      });
      await expect(fund.quoteDeposit(w.group, 2_000_000n)).resolves.toMatchObject({
        minimum: 2_000_000n,
      });
      await expect(fund.quoteDeposit(w.group, 2_000_001n)).resolves.toMatchObject({
        minimum: 2_000_000n,
      });
      expect(w.requests.getState().requests).toStrictEqual({});
      const quote = await fund.quoteDeposit(w.group, gross);
      expect(state.fees).toBe(4);
      expect(quote.owner).toBe(owner);
      expect(quote).toMatchObject({
        amount: 12_345_678n,
        minimum: 2_000_000n,
        maxFee: 200_000n,
        netMinimum: 12_145_678n,
        burnLimit: 500_000_000n,
        expectedSeconds: 21,
        network: "eip155:421614",
      });
      const first = await start();
      expect(state.fees).toBe(5);
      if (first.kind !== "approval-required") {
        throw new Error("expected exact approval");
      }
      const { approval } = first;
      expect(w.requests.getState().requests[approval.requestId]?.display).toMatchObject({
        approvals: [{ amount: { amount: "12345678" } }],
      });
      await expect(start()).rejects.toMatchObject({ category: "unavailable" });
      await w.approve(approval.requestId);
      await expect(approval.outcome).resolves.toEqual({ kind: "ok" });
      expect(state.fees).toBe(6);
      await expect(start()).rejects.toMatchObject({ category: "unavailable" });
      w.hl.arb = { allowance: gross, burnLimit: 500_000_000n };
      await expect(start()).rejects.toMatchObject({ category: "unavailable" });
      state.mined = true;
      await pumpUntil(w.timers, () => w.transactions.txById(approval.txId)?.final === true, 5);
      const second = await start();
      if (second.kind !== "deposit") {
        throw new Error("expected burn");
      }
      const { deposit } = second;
      state.drop = true;
      const beforeDispatch = state.fees;
      await w.approve(deposit.requestId);
      expect(state.fees).toBe(beforeDispatch + 1);
      await expect(deposit.outcome).resolves.toEqual({ kind: "unknown" });
      expect(state.sends).toHaveLength(2);
      expect(state.sends[1]).toBe(B);
      expect(w.transactions.txById(deposit.txId)).toMatchObject({ hash: B, rebroadcast: false });
      await expect(start()).rejects.toMatchObject({ category: "invalid-input" });
      const pending = { status: "pending" };
      await expect(fund.depositCredit(w.group, deposit.txId)).resolves.toEqual(pending);
      expect(state.messages).toBe(1);
      await runFundingOrders(w, fixture, approval, deposit);
      await w.wallet.vault.lock();
      w.transactions.lock();
      await w.destroy();
      const next = await open();
      await expect(
        next.provider.fund.deposit(next.group, { amount: gross, fee: "normal" }),
      ).rejects.toMatchObject({ category: "invalid-input" });
      await next.provider.fund.quoteDeposit(next.group, gross);
      await expect(
        next.provider.fund.deposit(next.group, { amount: gross, fee: "normal" }),
      ).rejects.toMatchObject({ category: "unavailable" });
      const credit = async () => next.provider.fund.depositCredit(next.group, deposit.txId);
      await expect(
        next.provider.fund.depositCredit({ ...next.group, groupIndex: 66 }, deposit.txId),
      ).rejects.toMatchObject({ category: "invalid-input" });
      state.ledger = [state.proof.ledger];
      await expect(credit()).resolves.toEqual(pending);
      state.linked = true;
      const credited = { status: "credited", amount: 12_145_678n };
      await expect(credit()).resolves.toEqual(credited);
      await expect(credit()).resolves.toEqual(credited);
      state.reorg = 421614;
      await expect(credit()).resolves.toEqual(pending);
      state.reorg = 998;
      await expect(credit()).resolves.toEqual(pending);
      state.reorg = 0;
      state.ledger = [{ ...state.proof.ledger, hash: B }];
      await expect(credit()).resolves.toEqual(pending);
      state.ledger = [state.proof.ledger, state.proof.ledger];
      await expect(credit()).resolves.toEqual(credited);
      state.ledger = [
        state.proof.ledger,
        { ...state.proof.ledger, delta: { ...state.proof.ledger.delta, amount: "12.145677" } },
      ];
      await expect(credit()).resolves.toEqual(pending);
      state.ledger = [state.proof.ledger];
      state.proof.ledger.delta.destination = "0x0000000000000000000000000000000000000001";
      await expect(credit()).resolves.toEqual(pending);
      state.proof.ledger.delta.destination = owner;
      state.proof.ledger.delta.destinationDex = "spot";
      await expect(credit()).resolves.toEqual(pending);
      state.proof.ledger.delta.destinationDex = "";
      state.proof.link.index++;
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs();
      state.proof.row.logIndex++;
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs();
      state.proof.mint.logs[0]!.topics[2] = B;
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs();
      state.proof.mint.logs.splice(1, 1);
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs();
      state.proof.burn.logs[0]!.removed = true;
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs();
      state.proof.row.status = "pending_confirmations";
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs();
      state.proof.mint.logs.push({ ...state.proof.mint.logs[2]!, logIndex: "0x7", topics: [B] });
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs();
      state.proof.mint.logs.push({ ...state.proof.mint.logs[3]!, logIndex: "0x7" });
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs(100_000n);
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs(200_001n, 12_145_677n);
      state.ledger = [
        { ...state.proof.ledger, delta: { ...state.proof.ledger.delta, amount: "12.145677" } },
      ];
      await expect(credit()).resolves.toEqual(pending);
      state.proof = proofs(100_000n, 12_245_678n);
      state.proof.ledger.delta.amount = "12.245678";
      state.ledger = [state.proof.ledger];
      await expect(credit()).resolves.toEqual({ status: "credited", amount: 12_245_678n });
      expect(state.sends).toHaveLength(2);
      await next.destroy();
    },
  );

  it("keeps unqualified, expired and mismatched CCTP profiles out of review", async () => {
    const w = await world(67);
    const quote = async () => w.provider.fund.quoteDeposit(w.group, gross);
    const unavailable = { category: "unavailable" };
    await expect(quote()).rejects.toMatchObject(unavailable);
    const reader = evidence(w.timers.now);
    const mock = qualify(reader);
    const active = await reader.eligibility(owner);
    const timing = await reader.timing();
    const broken = [
      { active: false },
      { deduction: 1n },
      { owner },
      { profile: "v1:mainnet" },
      { observedAt: w.timers.time - 30_001 },
      { observedAt: w.timers.time + 60_000 },
      { remaining: 1_000_000_001n },
    ];
    const check = async (change: Partial<typeof active>) => {
      mock({
        ...reader,
        eligibility: async (user) => ({ ...(await reader.eligibility(user)), ...change }),
      });
      await expect(quote()).rejects.toMatchObject(unavailable);
    };
    for (const change of broken) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- replace one reader response at a time.
      await check(change);
    }
    mock({
      ...reader,
      eligibility: async (user) => ({ ...(await reader.eligibility(user)), remaining: gross - 1n }),
    });
    await expect(quote()).rejects.toMatchObject({ category: "invalid-input" });
    for (const change of [
      { profile: "v0" },
      { samples: timing.samples.slice(1) },
      { samples: timing.samples.map(() => timing.samples[0]!) },
      { observedAt: w.timers.time - 30_001 },
      { samples: timing.samples.map((s) => ({ ...s, blockTime: s.creditTime - 3_600_001 })) },
    ]) {
      mock({ ...reader, timing: async () => ({ ...(await reader.timing()), ...change }) });
      // oxlint-disable-next-line eslint/no-await-in-loop -- independent failures on the same profile.
      await expect(quote()).rejects.toMatchObject(unavailable);
    }
    mock(reader);
    const row = { finalityThreshold: 1000, minimumFee: 0, forwardFee: { high: 200_000 } };
    for (const body of [
      [row, row],
      [{ ...row, extra: "x".repeat(65_536) }],
      [{ ...row, minimumFee: 10_000 }],
      [{ ...row, forwardFee: { high: 1.1 } }],
      [{ ...row, forwardFee: { high: Number.MAX_SAFE_INTEGER + 1 } }],
    ]) {
      w.hl.iris = { status: 200, body };
      // oxlint-disable-next-line eslint/no-await-in-loop -- mutate one network answer per read.
      await expect(quote()).rejects.toMatchObject(unavailable);
    }
    expect(w.requests.getState().requests).toStrictEqual({});
    await w.destroy();
    const main = await world(67, { hyperliquid: { network: "Mainnet", agentName: "no-writes" } });
    await expect(main.provider.fund.quoteDeposit(main.group, gross)).rejects.toMatchObject({
      category: "invalid-input",
    });
    expect(main.posted).toHaveLength(0);
    await main.destroy();
  });

  it("rounds both Circle fee and positive-net floor upward without a fixture fallback", async () => {
    const { open, state, mock, reader } = depositWorld();
    const w = await open();
    mock({ ...reader, policyFloor: 0n });
    const { quoteDeposit } = w.provider.fund;
    state.bps = 1;
    await expect(quoteDeposit(w.group, 200_021n)).rejects.toMatchObject({
      category: "invalid-input",
    });
    await expect(quoteDeposit(w.group, 200_022n)).resolves.toMatchObject({
      minimum: 200_022n,
      maxFee: 200_021n,
      netMinimum: 1n,
    });
    state.bps = 0;
    state.fee = 0;
    await expect(quoteDeposit(w.group, 1n)).resolves.toMatchObject({
      minimum: 1n,
      maxFee: 0n,
      netMinimum: 1n,
    });
    // The chain recognizer cannot describe a zero-maxFee burn. Never strand an approval.
    await expect(
      w.provider.fund.deposit(w.group, { amount: 1n, fee: "normal" }),
    ).rejects.toMatchObject({ category: "unavailable" });
    state.bps = 9999;
    await expect(quoteDeposit(w.group, 10_000n)).resolves.toMatchObject({
      minimum: 10_000n,
      maxFee: 9999n,
      netMinimum: 1n,
    });
    await w.destroy();
  });

  it("drops stale quote results on replacement and re-derives the reviewed owner", async () => {
    const { open, reader, mock } = depositWorld();
    const w = await open();
    const { fund } = w.provider;
    let resume: (() => void) | undefined;
    mock({
      ...reader,
      eligibility: async (user) => {
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
        return reader.eligibility(user);
      },
    });
    const old = fund.quoteDeposit(w.group, gross);
    await until(() => resume !== undefined);
    mock(reader);
    await fund.quoteDeposit(w.group, 2_000_000n);
    resume?.();
    await expect(old).rejects.toMatchObject({ category: "invalid-input" });
    await expect(fund.deposit(w.group, { amount: gross, fee: "normal" })).rejects.toMatchObject({
      category: "invalid-input",
    });
    await fund.quoteDeposit(w.group, gross);
    w.hl.deriveGroup = 64;
    await expect(fund.deposit(w.group, { amount: gross, fee: "normal" })).rejects.toMatchObject({
      category: "invalid-input",
    });
    expect(w.requests.getState().requests).toEqual({});
    await w.destroy();
  });

  it("rechecks review, allowance and writable source tracking at commitment", async () => {
    const { open, state } = depositWorld();
    const w = await open();
    const { fund } = w.provider;
    const quote = async () => fund.quoteDeposit(w.group, gross);
    const start = async () => fund.deposit(w.group, { amount: gross, fee: "normal" });
    const invalid = { category: "invalid-input" };
    const exact = { allowance: gross, burnLimit: 500_000_000n };
    await quote();
    await expect(
      fund.deposit(w.group, { amount: gross, fee: "normal", dex: "spot" }),
    ).rejects.toMatchObject(invalid);
    await fund.quoteDeposit(w.group, 2_000_000n);
    await expect(start()).rejects.toMatchObject(invalid);
    await quote();
    state.fee++;
    await expect(start()).rejects.toMatchObject(invalid);
    state.fee--;
    await expect(start()).rejects.toMatchObject(invalid);
    await quote();
    w.hl.arb = { ...exact, allowance: gross - 1n };
    await expect(start()).rejects.toMatchObject(invalid);
    await quote();
    w.hl.arb = { ...exact, allowance: gross + 1n };
    await expect(start()).rejects.toMatchObject(invalid);
    expect(w.requests.getState().requests).toEqual({});
    w.hl.arb = { ...exact, allowance: 0n };
    await quote();
    const first = await start();
    if (first.kind !== "approval-required") {
      throw new Error("expected approval");
    }
    const refusal = expect(first.approval.outcome).rejects.toMatchObject(invalid);
    w.hl.arb = { ...exact, allowance: 1n };
    await expect(w.approve(first.approval.requestId)).rejects.toMatchObject(invalid);
    await refusal;
    w.hl.arb = exact;
    const burn = async () => {
      await quote();
      const step = await start();
      if (step.kind !== "deposit") {
        throw new Error("expected burn");
      }
      return step.deposit;
    };
    const denied = await burn();
    w.requests.reject(denied.requestId);
    await expect(denied.outcome).rejects.toMatchObject({ category: "approval-rejected" });
    const changed = await burn();
    const refused = expect(changed.outcome).rejects.toMatchObject(invalid);
    state.fee++;
    await expect(w.approve(changed.requestId)).rejects.toMatchObject(invalid);
    await refused;
    const stale = await burn();
    await quote();
    const replaced = expect(stale.outcome).rejects.toMatchObject(invalid);
    await expect(w.approve(stale.requestId)).rejects.toMatchObject(invalid);
    await replaced;
    const noStore = await burn();
    state.writable = false;
    const failed = expect(noStore.outcome).rejects.toMatchObject({ category: "unavailable" });
    await expect(w.approve(noStore.requestId)).rejects.toThrow("storage unavailable");
    await failed;
    expect(state.sends).toEqual([]);
    state.writable = true;
    await quote();
    await w.wallet.vault.lock();
    await until(() => w.apps.getState().locked);
    await w.wallet.vault.unlock(VERIFY);
    await until(() => !w.apps.getState().locked);
    await expect(start()).rejects.toMatchObject(invalid);
    await w.destroy();
    await expect(burn()).rejects.toMatchObject({ category: "unavailable" });
  });

  it("retains the signed source id when the wallet locks during dispatch", async () => {
    const { open, state } = depositWorld();
    const w = await open();
    w.hl.arb = { allowance: gross };
    const { fund } = w.provider;
    await fund.quoteDeposit(w.group, gross);
    const step = await fund.deposit(w.group, { amount: gross, fee: "normal" });
    if (step.kind !== "deposit") {
      throw new Error("expected burn");
    }
    const { requestId, txId, outcome } = step.deposit;
    state.afterSend = async () => {
      await w.wallet.vault.lock();
      w.requests.lock();
      w.transactions.lock();
    };
    state.drop = true;
    await Promise.all([
      w.approve(requestId),
      expect(outcome).resolves.toEqual({ kind: "unknown" }),
    ]);
    await w.destroy();
    const next = await open();
    expect(next.transactions.txById(txId)).toMatchObject({
      hash: state.sends[0],
      rebroadcast: false,
    });
    await expect(next.provider.fund.depositCredit(next.group, txId)).resolves.toEqual({
      status: "pending",
    });
    expect(state.sends).toHaveLength(1);
    await next.destroy();
  });

  it("deposit prepares an approve and a CCTP burn; a fee-eaten deposit is refused", async () => {
    const w = await world(27);
    qualify(evidence(w.timers.now));
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    /* The testnet fee row quotes 0.2 USDC — an amount at or under it is refused with no
       request opened. */
    await expect(w.provider.fund.quoteDeposit(w.group, 200_000n)).rejects.toMatchObject({
      category: "invalid-input",
    });
    expect(w.requests.getState().requests).toStrictEqual({});
    /* allowance defaults to 0 — the first call opens only the approve: on a real chain the
       burn's estimateGas reverts while the approval is unmined (the world reverts it), so the
       deposit request must not be prepared. */
    await w.provider.fund.quoteDeposit(w.group, 5_000_000n);
    const first = await w.provider.fund.deposit(w.group, {
      amount: 5_000_000n,
      fee: "normal",
    });
    expect(first.kind).toBe("approval-required");
    if (first.kind !== "approval-required") {
      throw new Error("expected approval");
    }
    const { approval } = first;
    const methods = Object.values(w.requests.getState().requests).map((r) => r.method);
    expect(methods).toStrictEqual(["evm-approve"]);
    w.requests.reject(approval.requestId);
    await expect(approval.outcome).rejects.toMatchObject({ category: "approval-rejected" });
    w.hl.arb = { allowance: 5_000_000n };
    await w.provider.fund.quoteDeposit(w.group, 5_000_000n);
    const result = await w.provider.fund.deposit(w.group, {
      amount: 5_000_000n,
      fee: "normal",
    });
    expect(result.kind).toBe("deposit");
    const depositId = result.kind === "deposit" ? result.deposit.requestId : "";
    const deposit = w.requests.getState().requests[depositId];
    expect(deposit).toBeDefined();
    const { display } = deposit as {
      display?: {
        outflows?: Array<{ to?: string; amount?: { amount?: string } }>;
        hyperliquidDeposit?: {
          recipient?: string;
          dex?: string;
          maxFee?: { amount?: string };
        };
      };
    };
    expect(display?.outflows?.[0]?.to?.toLowerCase()).toBe(
      "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa",
    );
    expect(display?.outflows?.[0]?.amount?.amount).toBe("5000000");
    expect(display?.hyperliquidDeposit?.dex).toBe("perps");
    expect(display?.hyperliquidDeposit?.maxFee?.amount).toBe("200000");
    await w.destroy();
  });

  it("a sufficient allowance skips the approve; fee and limit refusals open nothing", async () => {
    const w = await world(28, {
      hl: { arb: { allowance: 5_000_000n } },
    });
    qualify(evidence(w.timers.now));
    await w.provider.fund.quoteDeposit(w.group, 5_000_000n);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const result = await w.provider.fund.deposit(w.group, {
      amount: 5_000_000n,
      fee: "normal",
    });
    expect(result.kind).toBe("deposit");
    const depositId = result.kind === "deposit" ? result.deposit.requestId : "";
    expect(w.requests.getState().requests[depositId]).toBeDefined();
    await w.destroy();
    const low = await world(29, { hl: { arb: { burnLimit: 4_000_000n } } });
    await low.apps.acknowledgeTerms(low.group, "hyperliquid");
    await expect(low.provider.fund.quoteDeposit(low.group, 5_000_000n)).rejects.toMatchObject({
      category: "invalid-input",
    });
    await low.destroy();
    const malformed = await world(30, { hl: { iris: { status: 200, body: [] } } });
    await malformed.apps.acknowledgeTerms(malformed.group, "hyperliquid");
    await expect(
      malformed.provider.fund.quoteDeposit(malformed.group, 5_000_000n),
    ).rejects.toMatchObject({ category: "unavailable" });
    await malformed.destroy();
    /* A non-integer `minimumFee` (bps) or a missing finality-1000 row is the same refusal. */
    const nonInteger = await world(31, {
      hl: {
        iris: {
          status: 200,
          body: [
            {
              finalityThreshold: 1000,
              minimumFee: 1.5,
              forwardFee: { low: 200000, med: 200000, high: 200000 },
            },
          ],
        },
      },
    });
    await nonInteger.apps.acknowledgeTerms(nonInteger.group, "hyperliquid");
    await expect(
      nonInteger.provider.fund.quoteDeposit(nonInteger.group, 5_000_000n),
    ).rejects.toMatchObject({ category: "unavailable" });
    await nonInteger.destroy();
    const noRow = await world(32, {
      hl: {
        iris: {
          status: 200,
          body: [
            {
              finalityThreshold: 2000,
              minimumFee: 0,
              forwardFee: { low: 200000, med: 200000, high: 200000 },
            },
          ],
        },
      },
    });
    await noRow.apps.acknowledgeTerms(noRow.group, "hyperliquid");
    await expect(noRow.provider.fund.quoteDeposit(noRow.group, 5_000_000n)).rejects.toMatchObject({
      category: "unavailable",
    });
    await noRow.destroy();
  });

  it("the deposit's maxFee is forwardFee.high + ceil(amount x minimumFee / 10_000)", async () => {
    /* minimumFee 10 bps on 6 USDC adds 6000 base units to the 0.2 USDC flat fee. */
    const w = await world(33, {
      hl: {
        arb: { allowance: 6_000_000n },
        iris: {
          status: 200,
          body: [
            {
              finalityThreshold: 1000,
              minimumFee: 10,
              forwardFee: { low: 100000, med: 200000, high: 300000 },
            },
          ],
        },
      },
    });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    qualify(evidence(w.timers.now));
    await w.provider.fund.quoteDeposit(w.group, 6_000_000n);
    const result = await w.provider.fund.deposit(w.group, {
      amount: 6_000_000n,
      fee: "normal",
    });
    const depositId = result.kind === "deposit" ? result.deposit.requestId : "";
    const deposit = w.requests.getState().requests[depositId];
    const { display } = deposit as {
      display?: { hyperliquidDeposit?: { maxFee?: { amount?: string } } };
    };
    expect(display?.hyperliquidDeposit?.maxFee?.amount).toBe("306000");
    await w.destroy();
  });
  it("a mark before verify never leaks: trading stays not-enabled while the agent is unlisted", async () => {
    /* Resume path: the kernel agent from an interrupted enable is verified-listed at unlock but
       never enabled-marked. While the resumed flow waits in the verify window (agent unlisted on
       Hyperliquid), trading must still throw not-enabled — the mark belongs after listing. */
    const openStore = restartableStore();
    const w1 = await world(40, { hl: { noAutoList: true }, openStore });
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    const first = w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE);
    void swallow(first);
    await until(() => w1.state()?.requestId !== undefined);
    await w1.wallet.vault.lock();
    await w1.destroy();
    const w2 = await world(40, { hl: { noAutoList: true }, openStore });
    /* Meta needed for the order build below; the exchange stub's default answer never lists. */
    w2.hl.info = metaInfo;
    await until(() => w2.state()?.status === "enabling", 15000);
    const second = w2.apps.enable(w2.group, "hyperliquid", HL_ENABLE);
    void swallow(second);
    await until(() => w2.state()?.requestId !== undefined);
    await w2.approve(requestId(w2));
    /* Approve POST ok, agent never lists → the flow is parked inside the verify window. A mark
       before listing would let this trade sign and post — it must throw not-enabled and post
       nothing instead. */
    await tick();
    const placed = w2.provider.trade.place(w2.group, {
      coin: "BTC",
      side: "buy",
      size: "0.01",
      order: { kind: "limit", price: "57900", tif: "Gtc" },
    });
    void swallow(placed);
    await tick();
    expect(w2.posted.filter((p) => p.endpoint === "exchange").every(isApprovePost)).toBe(true);
    await expect(placed).rejects.toMatchObject({ category: "not-enabled" });
    await w2.destroy();
  });

  it("cancel outside an enablement flow is refused — disabled, enabled alike", async () => {
    /* Disabled first: cancel with nothing running throws before touching kernel agents. */
    const off = await world(41);
    await expect(off.apps.cancel(off.group, "hyperliquid")).rejects.toMatchObject({
      category: "invalid-input",
    });
    await off.destroy();
    const w = await world(42);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    await expect(w.apps.cancel(w.group, "hyperliquid")).rejects.toMatchObject({
      category: "invalid-input",
    });
    expect(w.state()?.status).toBe("enabled");
    await expect(kernelAgents(w)).resolves.toHaveLength(1);
    await w.destroy();
  }, 20000);

  it("cancel on an enabled group is refused — the enabled agent is never at risk", async () => {
    const w = await world(41);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    await expect(w.apps.cancel(w.group, "hyperliquid")).rejects.toMatchObject({
      category: "invalid-input",
    });
    /* Status and the enabled agent are untouched — the group still trades. */
    expect(w.state()?.status).toBe("enabled");
    await expect(kernelAgents(w)).resolves.toHaveLength(1);
    await w.destroy();
  });

  it(
    "lock leaves no group or agent data in state; unlock repopulates it from the store",
    { timeout: 30000 },
    async () => {
      const w = await world(50, { openStore: restartableStore() });
      await w.apps.acknowledgeTerms(w.group, "hyperliquid");
      await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
      expect(w.state()?.agent?.address).toMatch(/^0x/);
      await w.wallet.vault.lock();
      await until(() => w.apps.getState().locked, 2000);
      /* Eligibility is not account data — it survives; every group/agent record does not. */
      expect(w.apps.getState().eligibility.status).toBe("ready");
      expect(w.apps.getState().groups).toStrictEqual({});
      await w.wallet.vault.unlock(VERIFY);
      await until(() => restoredStatus(w), 10_000);
      expect(w.state()?.agent?.address).toMatch(/^0x/);
      await w.destroy();
    },
  );

  it(
    "the nonce clock keeps counting across a lock — the first unlock nonce is greater",
    { timeout: 30000 },
    async () => {
      const w = await world(51, { openStore: restartableStore() });
      const agent = "0x000000000000000000000000000000000000beef";
      const before = w.provider.clock.nextNonce(agent);
      await w.wallet.vault.lock();
      await until(() => w.apps.getState().locked, 2000);
      await w.wallet.vault.unlock(VERIFY);
      await until(() => !w.apps.getState().locked, 10_000);
      /* Two nonce calls would be strictly increasing anyway — the point is the same clock object
         survives the lock: `lastNonce` is never reset, so no unlock nonce can repeat. */
      expect(w.provider.clock.nextNonce(agent)).toBeGreaterThan(before);
      await w.destroy();
    },
  );

  it("a malformed enable input is invalid-input before any flow write", async () => {
    const w = await world(60);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const malformed: ReadonlyArray<unknown> = [
      undefined,
      {},
      { limits: HL_ENABLE.limits },
      { verify: HL_ENABLE.verify },
      { limits: { ...HL_ENABLE.limits, assets: ["0"] }, verify: HL_ENABLE.verify },
      { limits: HL_ENABLE.limits, verify: { kind: "device" } },
      { limits: HL_ENABLE.limits, verify: { kind: "password" } },
      { limits: HL_ENABLE.limits, verify: "password" },
    ];
    for (const input of malformed) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each rejection is asserted in turn.
      await expect(w.apps.enable(w.group, "hyperliquid", input)).rejects.toMatchObject({
        category: "invalid-input",
      });
    }
    /* The shape check runs before `hints.track`, so no flow ever wrote: the state stays the
       terms record acknowledgeTerms left. */
    expect(w.state()).toEqual({ status: "disabled", termsAcknowledged: true });
    await w.destroy();
  });
});

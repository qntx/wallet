/**
 * The rest of the enablement matrix on the real Node kernel: independent EIP-712 recovery of every
 * user-signed action against the SDK's `…Types` constants, the builder approval flow, verify
 * timeout, create failure, lock mid-flow, terms persistence across sessions, renew ordering, the
 * reconcile matrix, and posted transfer shapes.
 */
import { readFileSync } from "node:fs";

import {
  ApproveAgentTypes,
  ApproveBuilderFeeTypes,
  SpotSendTypes,
  UsdClassTransferTypes,
  UsdSendTypes,
  Withdraw3Types,
} from "@nktkas/hyperliquid/api/exchange";
import { concat, hashDomain, hashStruct, keccak256, recoverAddress } from "viem";

import type { Wallet } from "@qntx/wallet";
import { chains } from "@qntx/wallet/chains";
import { sessions } from "@qntx/wallet/sessions";

import type { HyperliquidProviderInternals } from "../src/apps/hyperliquid/provider.ts";
import { createApps } from "../src/apps/index.ts";
import type { AppContext, AppDefinition, AppId, AppProvider } from "../src/apps/types.ts";
import type { NetworkController } from "../src/networks/controller.ts";
import type {
  PendingRequest,
  RequestController,
  RequestInput,
  RequestOrigin,
} from "../src/requests/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import {
  agentAddress,
  DAY,
  describe,
  expect,
  finishFlow,
  HL_ENABLE,
  HL_LIMITS,
  isApprovePost,
  it,
  kernelAgents,
  manualTimer,
  nodeWallet,
  pumpUntil,
  requestId,
  restartableStore,
  swallow,
  until,
  VERIFY,
  world,
} from "./apps-helpers.ts";
import type { World } from "./apps-helpers.ts";

/** A fetch that answers one ready eligibility answer for `apps` and refuses everything else. */
const eligibilityFetch = (apps: Record<string, string>): typeof globalThis.fetch => {
  return async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/eligibility")) {
      return Response.json({ country: "US", region: null, apps });
    }
    return Promise.reject(new Error(`unstubbed ${url}`));
  };
};

const fixture = (name: string): { response: unknown } =>
  JSON.parse(
    readFileSync(new URL(`fixtures/hyperliquid/testnet/${name}.json`, import.meta.url), "utf8"),
  ) as { response: unknown };

const ZERO = "0x0000000000000000000000000000000000000000";
const EIP712_DOMAIN = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
] as const;

const USER_SIGNED_TYPES: Record<
  string,
  Record<string, ReadonlyArray<{ name: string; type: string }>>
> = {
  approveAgent: ApproveAgentTypes,
  approveBuilderFee: ApproveBuilderFeeTypes,
  usdClassTransfer: UsdClassTransferTypes,
  usdSend: UsdSendTypes,
  spotSend: SpotSendTypes,
  withdraw3: Withdraw3Types,
};

const ownerOf = async (w: World): Promise<string> => {
  const account = await chains(w.wallet).account({
    walletId: w.walletId,
    groupIndex: w.group.groupIndex,
    template: "evm.bip44",
    network: "eip155:421614",
  });
  return "address" in account ? account.address : "";
};

/**
 * Rebuild the EIP-712 document from the POSTED action (never from our builder) using the SDK's own
 * type constants, and recover the signer — it must be the group's owner. viem's
 * `recoverTypedDataAddress` validates struct names and rejects the `:` in Hyperliquid's
 * `HyperliquidTransaction:*` primary types, so the digest is assembled manually with
 * `hashDomain`/`hashStruct`, which encode without validating the reference name.
 */
const recoverSigner = async (body: Record<string, unknown>): Promise<string> => {
  const action = body["action"] as Record<string, unknown>;
  const type = String(action["type"]);
  const types = USER_SIGNED_TYPES[type];
  expect(types).toBeDefined();
  const [primaryType] = Object.keys(types ?? {});
  const fields = types?.[primaryType ?? ""] ?? [];
  const message = Object.fromEntries(fields.map((f) => [f.name, action[f.name]]));
  const domainSeparator = hashDomain({
    domain: {
      name: "HyperliquidSignTransaction",
      version: "1",
      chainId: 421614n,
      verifyingContract: ZERO,
    },
    types: { EIP712Domain: [...EIP712_DOMAIN] },
  });
  const structHash = hashStruct({
    data: message,
    primaryType: primaryType ?? "",
    types: { [primaryType ?? ""]: fields },
  });
  const digest = keccak256(concat(["0x1901", domainSeparator, structHash]));
  const signature = body["signature"] as { r: string; s: string; v: number };
  const hex = `0x${signature.r.slice(2)}${signature.s.slice(2)}${signature.v
    .toString(16)
    .padStart(2, "0")}` as `0x${string}`;
  return recoverAddress({ hash: digest, signature: hex });
};

const postedAction = (w: World, type: string): Record<string, unknown> => {
  const post = w.posted.find(
    (p) =>
      p.endpoint === "exchange" && (p.body["action"] as Record<string, unknown>)["type"] === type,
  );
  expect(post).toBeDefined();
  return post?.body ?? {};
};

const lastPostedAction = (w: World, type: string): Record<string, unknown> => {
  const posts = w.posted.filter(
    (p) =>
      p.endpoint === "exchange" && (p.body["action"] as Record<string, unknown>)["type"] === type,
  );
  const post = posts.at(-1);
  expect(post).toBeDefined();
  return post?.body ?? {};
};

const hlKind = (w: World, id: string): unknown =>
  (
    w.requests.getState().requests[id] as {
      display?: { message?: { hyperliquid?: { kind?: string } }; verifiability?: string };
    }
  ).display?.message?.hyperliquid?.kind;

const verifiability = (w: World, id: string): unknown =>
  (w.requests.getState().requests[id] as { display?: { verifiability?: string } }).display
    ?.verifiability;

const userSigned = (w: World): HyperliquidProviderInternals["userSigned"] =>
  (w.provider as unknown as HyperliquidProviderInternals).userSigned;

/** The flow published `step` with a pending request id. */
const awaitStep = async (w: World, step: string): Promise<void> => {
  await until(() => w.state()?.step === step);
  await until(() => w.state()?.requestId !== undefined);
};

/* The next request the flow opens, delivered as an event: prepare resolves the id the moment
   the request exists — no timing-bounded poll of the group state. */
const nextRequest = async (w: World): Promise<string> =>
  new Promise((resolve) => {
    const prepare = w.requests.prepare.bind(w.requests);
    w.requests.prepare = async (...args) => {
      const pending = await prepare(...args);
      resolve(pending.id);
      return pending;
    };
  });

const pendingCleared = (w: World, id: string): boolean => {
  const record = w.requests.getState().requests[id];
  return record === undefined || record.stage !== "awaiting-approval";
};

const hasAgent = (
  agents: ReadonlyArray<{ address: string; groupIndex: number }>,
  address: string,
  groupIndex: number,
): boolean => agents.some((a) => a.address === address && a.groupIndex === groupIndex);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const actionOf = (body: Record<string, unknown>): Record<string, unknown> => {
  const { action } = body;
  return isRecord(action) ? action : {};
};

const withMeta = (w: World): void => {
  w.hl.exchange = (body) => {
    const action = body["action"] as Record<string, unknown>;
    return action["type"] === "order"
      ? {
          status: "ok",
          response: { type: "order", data: { statuses: [{ resting: { oid: 987654321 } }] } },
        }
      : undefined;
  };
  w.hl.info = (body) =>
    body["type"] === "metaAndAssetCtxs"
      ? fixture("metaAndAssetCtxs").response
      : body["type"] === "spotMetaAndAssetCtxs"
        ? fixture("spotMetaAndAssetCtxs").response
        : body["type"] === "allMids"
          ? { BTC: "57957.5" }
          : undefined;
};

/** The typed-data fields the action must carry, in the SDK's declared order. */
const declaredFields = (type: string): string[] => {
  const fields = USER_SIGNED_TYPES[type];
  const [primary] = Object.keys(fields ?? {});
  return (primary === undefined ? [] : (fields?.[primary] ?? [])).map((f) => f.name);
};

/** Action keys = type + signatureChainId + exactly the declared fields, in order. */
const expectActionKeys = (action: Record<string, unknown>, type: string): void => {
  const declared = declaredFields(type);
  const seen = new Set<string>();
  const keys = ["type", "signatureChainId", ...declared];
  const expected = keys.filter((k) => {
    const fresh = !seen.has(k);
    seen.add(k);
    return fresh;
  });
  expect(Object.keys(action)).toStrictEqual(expected);
  for (const name of declared) {
    expect(action[name], `${type}.${name}`).toBeDefined();
  }
};

const BUILDER = {
  address: "0xABCDEF0123456789abCDEf0123456789abcdef01",
  feeRateTenthsBps: 10,
};

describe("user-signed signatures recover to the owner", () => {
  it("approveAgent and approveBuilderFee sign with the owner key", async () => {
    const w = await world(30, { builder: BUILDER });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    // approveAgent request → approve → POST.
    await until(() => w.state()?.requestId !== undefined);
    expect(hlKind(w, requestId(w))).toBe("approve-agent");
    expect(verifiability(w, requestId(w))).toBe("partial");
    await w.approve(requestId(w));
    // Builder step: maxBuilderFee 0 < f → approve-builder request.
    await awaitStep(w, "approve-builder");
    expect(hlKind(w, requestId(w))).toBe("approve-builder-fee");
    await w.approve(requestId(w));
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await done;
    expect(w.state()?.builder).toBe("approved");
    const owner = await ownerOf(w);
    for (const type of ["approveAgent", "approveBuilderFee"]) {
      const body = postedAction(w, type);
      const action = body["action"] as Record<string, unknown>;
      // The envelope nonce equals the action's nonce (docs: must match).
      expect(body["nonce"]).toBe(action["nonce"]);
      expect(action["signatureChainId"]).toBe("0x66eee");
      // eslint-disable-next-line no-await-in-loop -- one recovery per kind.
      await expect(recoverSigner(body)).resolves.toBe(owner);
    }
    await w.destroy();
  });

  it("usdClassTransfer, usdSend, spotSend and withdraw3 sign with the owner key", async () => {
    const w = await world(31);
    const owner = await ownerOf(w);
    const cases: Array<{
      type: string;
      nonceField: string;
      kind: string;
      verifiability: string;
      run: () => Promise<{ requestId: string; outcome: Promise<unknown> }>;
    }> = [
      {
        type: "usdClassTransfer",
        nonceField: "nonce",
        kind: "usd-class-transfer",
        verifiability: "full",
        run: async () => userSigned(w).usdClassTransfer(w.group, { amount: "1.5", toPerp: false }),
      },
      {
        type: "usdSend",
        nonceField: "time",
        kind: "usd-send",
        verifiability: "full",
        run: async () => userSigned(w).usdSend(w.group, { destination: ZERO, amount: "2" }),
      },
      {
        type: "spotSend",
        nonceField: "time",
        kind: "spot-send",
        verifiability: "partial",
        run: async () =>
          userSigned(w).spotSend(w.group, {
            destination: ZERO,
            token: `PURR:0x${"c1".repeat(16)}`,
            amount: "3",
          }),
      },
      {
        type: "withdraw3",
        nonceField: "time",
        kind: "withdraw",
        verifiability: "partial",
        run: async () => userSigned(w).withdraw(w.group, { destination: ZERO, amount: "5" }),
      },
    ];
    for (const c of cases) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential approvals.
      const pending = await c.run();
      expect(hlKind(w, pending.requestId)).toBe(c.kind);
      expect(verifiability(w, pending.requestId)).toBe(c.verifiability);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential approvals.
      await w.approve(pending.requestId);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential approvals.
      await expect(pending.outcome).resolves.toStrictEqual({ kind: "ok" });
      const body = postedAction(w, c.type);
      const action = actionOf(body);
      expect(body["nonce"]).toBe(action[c.nonceField]);
      expectActionKeys(action, c.type);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential approvals.
      await expect(recoverSigner(body)).resolves.toBe(owner);
    }
    await w.destroy();
  });
});

/** Err|timeout both leave the HL-approved agent and a resumable approve-builder state. */
const builderFailure = async (group: number, mode: "err" | "timeout"): Promise<void> => {
  const w = await world(group, { builder: BUILDER });
  const modes: Record<string, () => void> = {
    err: () => {
      w.hl.exchange = (body) => {
        const { action } = body;
        return isRecord(action) && action["type"] === "approveBuilderFee"
          ? { status: "err", response: "bad fee" }
          : undefined;
      };
    },
    timeout: () => {
      // The POST commits but maxBuilderFee never confirms: the poll times out.
      w.hl.noAutoBuilderFee = true;
    },
  };
  modes[mode]?.();
  await w.apps.acknowledgeTerms(w.group, "hyperliquid");
  const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
  void swallow(done);
  await until(() => w.state()?.requestId !== undefined);
  await w.approve(requestId(w));
  await awaitStep(w, "approve-builder");
  await w.approve(requestId(w));
  await (mode === "err"
    ? until(() => w.state()?.error !== undefined)
    : pumpUntil(w.timers, () => w.state()?.error !== undefined, 400));
  await expect(done).rejects.toBeInstanceOf(Error);
  expect(w.state()?.status).toBe("enabling");
  expect(w.state()?.step).toBe("approve-builder");
  // The HL-approved agent is kept — the flow is resumable, not torn down.
  await expect(kernelAgents(w)).resolves.toHaveLength(1);
  await w.destroy();
};

describe("builder approval flow", () => {
  it("confirmed builder lands on trade actions; a refusal enables without it", async () => {
    const w = await world(32, { builder: BUILDER });
    withMeta(w);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const agentAsk = nextRequest(w);
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await w.approve(await agentAsk);
    // Reject the builder request: the agent is HL-approved and kept; the flow enables declined.
    w.requests.reject(await nextRequest(w));
    await done;
    expect(w.state()?.status).toBe("enabled");
    expect(w.state()?.builder).toBe("declined");
    // The HL-approved agent is still in the kernel — not deleted on a builder refusal.
    await expect(kernelAgents(w)).resolves.toHaveLength(1);
    // Trading works — the order just carries no builder.
    await w.provider.trade.place(w.group, {
      coin: "BTC",
      side: "buy",
      size: "0.01",
      order: { kind: "limit", price: "57900", tif: "Gtc" },
    });
    expect(
      (postedAction(w, "order")["action"] as Record<string, unknown>)["builder"],
    ).toBeUndefined();
    // A later approval attaches the builder without a new agent.
    const approving = w.provider.approveBuilder(w.group);
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    await pumpUntil(w.timers, () => w.state()?.builder === "approved", 80);
    await approving;
    await expect(kernelAgents(w)).resolves.toHaveLength(1);
    // The next trade carries the confirmed builder field.
    await w.provider.trade.place(w.group, {
      coin: "BTC",
      side: "buy",
      size: "0.01",
      order: { kind: "limit", price: "57900", tif: "Gtc" },
    });
    const orderPost = lastPostedAction(w, "order");
    expect((orderPost["action"] as Record<string, unknown>)["builder"]).toStrictEqual({
      b: BUILDER.address.toLowerCase(),
      f: BUILDER.feeRateTenthsBps,
    });
    await w.destroy();
  }, 20000);

  it("builder already confirmed at reconcile → enabled without a request", async () => {
    const w = await world(33, { builder: BUILDER });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    // Pre-create the kernel agent and mark it listed on HL with maxBuilderFee >= f.
    const address = await sessions(w.wallet).create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner: w.group,
      scope: "Testnet",
      name: "qntx-test",
      validUntil: w.timers.time + 179 * DAY,
    });
    w.hl.listed.set(address, {
      address,
      name: "qntx-test",
      validUntil: w.timers.time + 179 * DAY,
    });
    w.hl.maxBuilderFee = BUILDER.feeRateTenthsBps;
    const pendingBefore = Object.keys(w.requests.getState().requests).length;
    await w.apps.reconcile(w.group);
    await until(() => w.state()?.status === "enabled", 1000);
    expect(w.state()?.builder).toBe("approved");
    expect(Object.keys(w.requests.getState().requests).length).toBe(pendingBefore);
    await w.destroy();
  });

  it("builder POST err stays resumable (agent kept, error, not-enabled)", async () => {
    await builderFailure(70, "err");
  }, 20000);

  it("builder confirmation timeout stays resumable (agent kept, error, not-enabled)", async () => {
    await builderFailure(71, "timeout");
  }, 20000);

  it("fresh unlock does not attach the builder before this session's confirmation", async () => {
    const openStore = restartableStore();
    const w1 = await world(34, { builder: BUILDER, openStore });
    withMeta(w1);
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    const done = w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE);
    await until(() => w1.state()?.requestId !== undefined);
    await w1.approve(requestId(w1));
    await awaitStep(w1, "approve-builder");
    await w1.approve(requestId(w1));
    await pumpUntil(w1.timers, () => w1.state()?.status === "enabled", 80);
    await done;
    await w1.destroy();
    // A new session with the same store: enabledAgent persists but builder must re-confirm —
    // the fresh reconcile sees the agent unlisted first, so `builder` stays absent.
    const w2 = await world(34, { builder: BUILDER, openStore });
    withMeta(w2);
    await until(() => w2.state()?.status === "enabling", 15000);
    expect(w2.state()?.builder).toBeUndefined();
    const agent = agentAddress(w2);
    w2.hl.listed.set(agent, {
      address: agent,
      name: "qntx-test",
      validUntil: w2.timers.time + 179 * DAY,
    });
    w2.hl.maxBuilderFee = BUILDER.feeRateTenthsBps;
    await w2.apps.reconcile(w2.group);
    await until(() => w2.state()?.status === "enabled", 15000);
    // Reconcile confirmed maxBuilderFee this session — the builder attaches.
    expect(w2.state()?.builder).toBe("approved");
    await w2.destroy();
  });

  it("a renew cancel restores the confirmed builder on the wire too", async () => {
    /* Renew → cancel restores the old agent's enabled state; this session already confirmed the
       fee, so `builder` survives the restore and keeps attaching to trades. */
    const w = await world(36, { builder: BUILDER });
    withMeta(w);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    await awaitStep(w, "approve-builder");
    await w.approve(requestId(w));
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await done;
    expect(w.state()?.builder).toBe("approved");
    // Renew stalls on the new agent's ApproveAgent request; cancel restores the old agent.
    const renewing = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
    void swallow(renewing);
    await until(() => w.state()?.requestId !== undefined);
    const cancelled = w.apps.cancel(w.group, "hyperliquid");
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await cancelled;
    expect(w.state()?.builder).toBe("approved");
    await w.provider.trade.place(w.group, {
      coin: "BTC",
      side: "buy",
      size: "0.01",
      order: { kind: "limit", price: "57900", tif: "Gtc" },
    });
    const orderPost = postedAction(w, "order");
    expect((orderPost["action"] as Record<string, unknown>)["builder"]).toEqual({
      b: BUILDER.address.toLowerCase(),
      f: BUILDER.feeRateTenthsBps,
    });
    await w.destroy();
  }, 20000);
});

describe("enable failure and lifecycle gaps", () => {
  it("approve POST ok but never listed within the window → agent deleted, disabled", async () => {
    const w = await world(35, { hl: { noAutoList: true } });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    let settled = false;
    void (async () => {
      await swallow(done);
      settled = true;
    })();
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    await pumpUntil(w.timers, () => settled, 300);
    await expect(done).rejects.toBeInstanceOf(Error);
    await until(() => w.state()?.status === "disabled", 2000);
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    await w.destroy();
  });

  it("lost POST but the agent got listed within the window → enabled", async () => {
    const w = await world(36, { hl: { exchangeError: () => undefined } });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    // The POST "failed" but the approval committed — the verify poll finds it listed.
    const agent = agentAddress(w);
    delete (w.hl as { exchangeError?: unknown }).exchangeError;
    w.hl.listed.set(agent, {
      address: agent,
      name: "qntx-test",
      validUntil: w.timers.time + 179 * DAY,
    });
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await done;
    expect(w.state()?.status).toBe("enabled");
    await w.destroy();
  });

  it("create failure leaves enabling + error, nothing posted, and retry succeeds", async () => {
    const w = await world(37);
    /* Exhaust the kernel's per-scheme session cap first so create fails — each fill session
       takes its own group so the per-owner cap stays out of the way. */
    const api = sessions(w.wallet);
    const existing = await api.list();
    for (let i = existing.length; i < 16; i++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kernel calls.
      await api.create({
        scheme: "hyperliquid-l1-agent",
        limits: HL_LIMITS,
        verify: VERIFY,
        owner: { walletId: w.walletId, groupIndex: 1000 + i },
        scope: "Testnet",
        name: `cap-${i}`,
        validUntil: w.timers.time + DAY,
      });
    }
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w.state()?.error !== undefined);
    await expect(done).rejects.toBeInstanceOf(Error);
    expect(w.state()?.status).toBe("enabling");
    expect(w.posted.filter((p) => p.endpoint === "exchange")).toHaveLength(0);
    // Free the cap, retry — the same group now enables.
    const victims = await api.list();
    for (const a of victims) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- deletes are sequential.
      await api.delete(a.address);
    }
    const retry = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await finishFlow(w, retry, "enabled");
    expect(w.state()?.status).toBe("enabled");
    await w.destroy();
  });

  it("lock mid-flow rejects the request, drops writes, closes the store; reconcile resumes", async () => {
    const openStore = restartableStore();
    const w = await world(38, { openStore });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w.state()?.requestId !== undefined);
    const pending = requestId(w);
    await w.wallet.vault.lock();
    await until(() => w.apps.getState().locked, 2000);
    await expect(done).rejects.toBeInstanceOf(Error);
    // The pending request was rejected by the lock.
    expect(pendingCleared(w, pending)).toBe(true);
    // Unlock: reconcile sees the fresh unapproved kernel agent → resumable enabling.
    await w.wallet.vault.unlock(VERIFY);
    await until(() => !w.apps.getState().locked, 2000);
    await until(() => w.state()?.status === "enabling", 2000);
    expect(w.state()?.step).toBe("approve-agent");
    await expect(kernelAgents(w)).resolves.toHaveLength(1);
    // Resume re-requests ApproveAgent for the SAME agent.
    const same = agentAddress(w);
    const resume = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await resume;
    expect(agentAddress(w)).toBe(same);
    await w.destroy();
  }, 20000);

  it("terms survive a real lock/unlock on the same persisted store", async () => {
    const openStore = restartableStore();
    const w1 = await world(39, { openStore });
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    await w1.wallet.vault.lock();
    await until(() => w1.apps.getState().locked, 15000);
    const w2 = await world(39, { openStore });
    await until(() => w2.state() !== undefined, 2000);
    expect(w2.state()?.termsAcknowledged).toBe(true);
    await w2.destroy();
  }, 20000);

  it.each([
    {
      event: "verification timeout",
      interrupt: async () => Promise.resolve(),
      error: { category: "unavailable" },
    },
    {
      event: "group switch",
      interrupt: (w: World) => w.requests.invalidateAll(),
      error: { category: "unavailable" },
    },
    {
      event: "cancellation",
      interrupt: async (w: World) => w.apps.cancel(w.group, "hyperliquid"),
      error: { stage: "invalidated" },
    },
  ])(
    "keeps a replacement after an uncertain submission and $event",
    async ({ interrupt, error }) => {
      const w = await world(1);
      try {
        await w.apps.acknowledgeTerms(w.group, "hyperliquid");
        await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
        const old = agentAddress(w);
        w.hl.exchangeError = () => undefined;
        const renewal = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
        let settled = false;
        void swallow(renewal).finally(() => {
          settled = true;
        });
        await until(() => w.state()?.requestId !== undefined);
        const candidate = agentAddress(w);
        await w.approve(requestId(w));
        await until(() => w.state()?.step === "verify");
        await interrupt(w);
        await pumpUntil(w.timers, () => settled, 300);
        await expect(renewal).rejects.toMatchObject(error);
        expect(w.state()).toMatchObject({ status: "enabling", step: "verify" });
        expect(agentAddress(w)).toBe(candidate);
        const agents = await kernelAgents(w);
        expect(agents.map((a) => a.address).toSorted()).toStrictEqual([old, candidate].toSorted());
        await expect(w.provider.trade.cancelAll(w.group)).rejects.toMatchObject({
          category: "not-enabled",
        });
        await w.apps.reconcile(w.group);
        expect(w.state()).toMatchObject({ status: "enabling", step: "verify" });
        w.hl.listed.clear();
        w.hl.listed.set(candidate, {
          address: candidate,
          name: "qntx-test",
          validUntil: w.timers.time + 179 * DAY,
        });
        await w.apps.reconcile(w.group);
        expect(w.state()?.status).toBe("enabled");
        expect(agentAddress(w)).toBe(candidate);
        const confirmed = await kernelAgents(w);
        expect(confirmed.map((agent) => agent.address)).toStrictEqual([candidate]);
        expect(w.posted.filter(isApprovePost)).toHaveLength(2);
      } finally {
        await w.apps.disable(w.group, "hyperliquid", { revoke: false });
        await w.destroy();
      }
    },
  );

  const cancelRejectedPost = async (w: World, action: "enable" | "renew") => {
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    if (action === "renew") {
      await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    }
    const old = agentAddress(w);
    w.hl.noAutoList = true;
    w.hl.exchange = async () => {
      await w.apps.cancel(w.group, "hyperliquid");
      return { status: "err", response: "rejected" };
    };
    const result = w.apps[action](w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    const candidate = agentAddress(w);
    await w.approve(requestId(w));
    await expect(result).rejects.toMatchObject({ category: "rejected" });
    delete w.hl.exchange;
    delete w.hl.noAutoList;
    const remaining = await kernelAgents(w);
    expect(remaining.map((a) => a.address)).not.toContain(candidate);
    return old;
  };

  const verifyRestored = async (w: World, old: string) => {
    await w.apps.reconcile(w.group);
    expect(w.state()?.status).toBe("enabled");
    expect(w.state()?.step).toBeUndefined();
    expect(agentAddress(w)).toBe(old);
    w.hl.info = (body) => (body["type"] === "frontendOpenOrders" ? [] : undefined);
    await expect(w.provider.trade.cancelAll(w.group)).resolves.toStrictEqual([]);
    expect(w.posted.filter(isApprovePost)).toHaveLength(2);
  };

  it.each([
    { action: "renew", when: "after reconciliation" },
    { action: "renew", when: "immediately" },
    { action: "enable", when: "immediately" },
  ] as const)(
    "retries $action $when when cancellation precedes POST rejection",
    async ({ action, when }) => {
      const w = await world(0);
      try {
        const old = await cancelRejectedPost(w, action);
        if (when === "after reconciliation") {
          await verifyRestored(w, old);
        }
        const retry = w.apps[action](w.group, "hyperliquid", HL_ENABLE);
        await Promise.race([retry, until(() => w.state()?.requestId !== undefined)]);
        const prompt = w.state();
        await w.approve(requestId(w));
        await retry;
        expect(prompt).toMatchObject({ status: "enabling", step: "approve-agent" });
        expect(w.state()?.status).toBe("enabled");
        expect(agentAddress(w)).not.toBe(old);
        const renewed = await kernelAgents(w);
        expect(renewed.map((a) => a.address)).toStrictEqual([agentAddress(w)]);
      } finally {
        await w.apps.disable(w.group, "hyperliquid", { revoke: false });
        await w.destroy();
      }
    },
  );

  it("resumes enable without reapproving the listed key after a cancelled renewal is rejected", async () => {
    const w = await world(0);
    try {
      const old = await cancelRejectedPost(w, "renew");
      const result = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
      await result;
      expect(w.state()?.requestId).toBeUndefined();
      expect(w.state()?.status).toBe("enabled");
      expect(agentAddress(w)).toBe(old);
      expect(w.posted.filter(isApprovePost)).toHaveLength(2);
    } finally {
      await w.destroy();
    }
  });

  it.each([
    { action: "enable", status: "disabled" },
    { action: "renew", status: "needs-reauthorization" },
  ] as const)(
    "clears verification for $action after cancellation and rejection without a listed fallback",
    async ({ action, status }) => {
      const w = await world(0);
      try {
        await cancelRejectedPost(w, action);
        w.hl.listed.clear();
        await w.apps.reconcile(w.group);
        expect(w.state()?.status).toBe(status);
        expect(w.state()?.step).toBeUndefined();
        expect(w.state()?.agent).toBeUndefined();
        expect(w.state()?.requestId).toBeUndefined();
        await expect(w.provider.trade.cancelAll(w.group)).rejects.toMatchObject({
          category: "not-enabled",
        });
      } finally {
        await w.apps.disable(w.group, "hyperliquid", { revoke: false });
        await w.destroy();
      }
    },
  );

  it.each([
    { misses: 1, age: 0, retained: true },
    { misses: 3, age: 599_999, retained: true },
    { misses: 2, age: 600_000, retained: false },
  ])(
    "observes the orphan grace period after a cancelled, rejected renewal ($misses empty listings, age $age ms)",
    async ({ misses, age, retained }) => {
      const timers = manualTimer();
      const w = await world(0, { timers, now: timers.now });
      try {
        const old = await cancelRejectedPost(w, "renew");
        const [key] = await kernelAgents(w);
        expect.assert(key);
        expect(key.address).toBe(old);
        w.hl.info = (body) => (body["type"] === "extraAgents" ? [] : undefined);
        for (let i = 1; i <= misses; i++) {
          timers.time = key.createdAt + Math.floor((age * i) / misses);
          // oxlint-disable-next-line eslint/no-await-in-loop -- each listing follows the previous reconciliation.
          await w.apps.reconcile(w.group);
          expect(w.state()?.status).toBe("needs-reauthorization");
          expect(w.state()?.step).toBeUndefined();
          expect(w.state()?.requestId).toBeUndefined();
        }
        const remaining = await kernelAgents(w);
        expect(remaining.map((agent) => agent.address)).toStrictEqual(retained ? [old] : []);
        await expect(w.provider.trade.cancelAll(w.group)).rejects.toMatchObject({
          category: "not-enabled",
        });
        delete w.hl.info;
        if (retained) {
          await verifyRestored(w, old);
        } else {
          await w.apps.reconcile(w.group);
          expect(w.state()?.status).toBe("needs-reauthorization");
        }
      } finally {
        await w.apps.disable(w.group, "hyperliquid", { revoke: false });
        await w.destroy();
      }
    },
  );

  it("does not roll back a replacement when cancellation comes from the POST", async () => {
    const w = await world(0);
    try {
      await w.apps.acknowledgeTerms(w.group, "hyperliquid");
      await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
      w.hl.exchange = async () => {
        w.hl.listed.clear();
        await w.apps.cancel(w.group, "hyperliquid");
        return { status: "ok", response: { type: "default" } };
      };
      const renewal = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
      await until(() => w.state()?.requestId !== undefined);
      const candidate = agentAddress(w);
      await w.approve(requestId(w));
      await expect(renewal).rejects.toMatchObject({ stage: "invalidated" });
      expect(w.state()).toMatchObject({ status: "enabling", step: "verify" });
      await w.apps.reconcile(w.group);
      expect(w.state()?.status).toBe("enabled");
      const confirmed = await kernelAgents(w);
      expect(confirmed.map((agent) => agent.address)).toStrictEqual([candidate]);
      expect(w.posted.filter(isApprovePost)).toHaveLength(2);
    } finally {
      await w.apps.disable(w.group, "hyperliquid", { revoke: false });
      await w.destroy();
    }
  });

  it("reconciles an accepted renewal across a group switch during dispatch", async () => {
    const w = await world(0);
    try {
      await w.apps.acknowledgeTerms(w.group, "hyperliquid");
      await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
      const old = agentAddress(w);
      w.hl.exchange = async () => {
        w.hl.listed.clear();
        w.requests.invalidateAll();
        return Promise.resolve({ status: "ok", response: { type: "default" } });
      };
      const renew = async () => w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
      const renewal = renew();
      await until(() => w.state()?.requestId !== undefined);
      const candidate = agentAddress(w);
      await w.approve(requestId(w));
      await renewal;
      expect(w.state()?.status).toBe("enabled");
      expect(agentAddress(w)).toBe(candidate);
      expect(candidate).not.toBe(old);
      const listed = await kernelAgents(w);
      expect(listed.map((agent) => agent.address)).toStrictEqual([candidate]);
      expect(w.posted.filter(isApprovePost)).toHaveLength(2);
      delete w.hl.exchange;
      const retry = renew();
      await finishFlow(w, retry, "enabled");
      await retry;
      expect(agentAddress(w)).not.toBe(candidate);
    } finally {
      await w.apps.disable(w.group, "hyperliquid", { revoke: false });
      await w.destroy();
    }
  });

  it("frees the replacement after a group switch so renewal can retry immediately", async () => {
    const w = await world(0);
    try {
      await w.apps.acknowledgeTerms(w.group, "hyperliquid");
      await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
      const old = agentAddress(w);
      const stop = w.apps.store.subscribe(() => {
        if (w.state()?.step === "approve-agent") {
          stop();
          w.requests.invalidateAll();
        }
      });
      const renew = async () => w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
      await expect(renew()).rejects.toMatchObject({ stage: "invalidated", signed: false });
      expect(w.state()?.status).toBe("enabled");
      expect(agentAddress(w)).toBe(old);
      const restored = await kernelAgents(w);
      expect(restored.map((a) => a.address)).toStrictEqual([old]);
      const retry = renew();
      await finishFlow(w, retry, "enabled");
      await retry;
      expect(agentAddress(w)).not.toBe(old);
      const renewed = await kernelAgents(w);
      expect(renewed.map((a) => a.address)).toStrictEqual([agentAddress(w)]);
    } finally {
      await w.destroy();
    }
  });

  it("renew enables the new agent and deletes the old only after success", async () => {
    const w = await world(40);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    const oldAddress = agentAddress(w);
    const done = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    // Mid-renew the old agent still signs — registry keeps it enabled.
    const owner = await ownerOf(w);
    expect(
      (w.provider as unknown as HyperliquidProviderInternals).agents.require(w.group),
    ).toMatchObject({ address: oldAddress, owner: owner.toLowerCase() });
    await w.approve(requestId(w));
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await done;
    const newAddress = agentAddress(w);
    expect(newAddress).not.toBe(oldAddress);
    const remaining = await kernelAgents(w);
    expect(remaining.map((a) => a.address)).toStrictEqual([newAddress]);
    await w.destroy();
  });

  it("reconcile matrix: expired deletes to needs-reauthorization; latched rejected too", async () => {
    const openStore = restartableStore();
    // Persist an enabledAgent record by enabling once.
    const w1 = await world(41, { openStore });
    await w1.apps.acknowledgeTerms(w1.group, "hyperliquid");
    await finishFlow(w1, w1.apps.enable(w1.group, "hyperliquid", HL_ENABLE), "enabled");
    await w1.destroy();
    const w2 = await world(41, { openStore });
    // A never-enabled group gets an agent valid against the kernel clock but expired on ours
    // once the manual clock advances past it.
    const orphan = await sessions(w2.wallet).create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner: { walletId: w2.walletId, groupIndex: 42 },
      scope: "Testnet",
      name: "qntx-test",
      validUntil: w2.timers.time + DAY,
    });
    // Advance the clock past both agents' validity.
    w2.timers.time += 180 * DAY;
    await w2.apps.reconcile(w2.group);
    await until(() => w2.state()?.status === "needs-reauthorization", 15000);
    await expect(kernelAgents(w2)).resolves.toHaveLength(0);
    // The never-enabled expired agent is deleted and lands on `disabled`, not reauth.
    await w2.apps.reconcile({ walletId: w2.walletId, groupIndex: 42 });
    await until(() => {
      const rec = w2.apps.getState().groups[`${w2.walletId}/42`]?.hyperliquid;
      return rec?.status === "disabled";
    }, 15000);
    const remaining = await sessions(w2.wallet).list();
    expect(hasAgent(remaining, orphan, 42)).toBe(false);
    await w2.destroy();
  });

  it("reconcile: two kernel agents delete the older; >10min unlisted orphans are deleted", async () => {
    const w = await world(44);
    const api = sessions(w.wallet);
    const owner = { walletId: w.walletId, groupIndex: w.group.groupIndex };
    const first = await api.create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner,
      scope: "Testnet",
      name: "qntx-test",
      validUntil: w.timers.time + 178 * DAY,
    });
    const second = await api.create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner,
      scope: "Testnet",
      name: "qntx-test",
      validUntil: w.timers.time + 179 * DAY,
    });
    // The newer (larger validUntil) is listed on HL; the older kernel record is a duplicate → deleted.
    w.hl.listed.set(second, {
      address: second,
      name: "qntx-test",
      validUntil: w.timers.time + 179 * DAY,
    });
    await w.apps.reconcile(w.group);
    await until(() => w.state()?.status === "enabled", 15000);
    let agents = await api.list();
    expect(hasAgent(agents, first, w.group.groupIndex)).toBe(false);
    expect(agents.some((a) => a.address === second)).toBe(true);
    // A fresh-unapproved agent past the 10-minute orphan window is deleted by reconcile.
    w.timers.time += 11 * 60 * 1000;
    const stale = await api.create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner: { walletId: w.walletId, groupIndex: 45 },
      scope: "Testnet",
      name: "qntx-test",
      validUntil: w.timers.time + 179 * DAY,
    });
    await w.apps.reconcile({ walletId: w.walletId, groupIndex: 45 });
    await until(() => {
      const rec = w.apps.getState().groups[`${w.walletId}/45`]?.hyperliquid;
      return rec?.status === "disabled";
    }, 15000);
    agents = await api.list();
    expect(hasAgent(agents, stale, 45)).toBe(false);
    await w.destroy();
  }, 20000);
});

describe("declined builder", () => {
  const declineBuilder = async (w: World): Promise<Promise<void>> => {
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const agentAsk = nextRequest(w);
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await w.approve(await agentAsk);
    w.requests.reject(await nextRequest(w));
    return done;
  };

  it("declining the builder during enable finishes enabled without it", async () => {
    const w = await world(40, { builder: BUILDER });
    withMeta(w);
    const done = declineBuilder(w);
    await done;
    expect(w.state()?.status).toBe("enabled");
    expect(w.state()?.builder).toBe("declined");
    // The agent is enabled — orders go out, just with no builder attached.
    await w.provider.trade.place(w.group, {
      coin: "BTC",
      side: "buy",
      size: "0.01",
      order: { kind: "limit", price: "57900", tif: "Gtc" },
    });
    const orderPost = postedAction(w, "order");
    expect((orderPost["action"] as Record<string, unknown>)["builder"]).toBeUndefined();
    await w.destroy();
  }, 20000);

  it("restart reconciles to enabled+declined without opening a request", async () => {
    const openStore = restartableStore();
    const w1 = await world(41, { builder: BUILDER, openStore });
    const done = declineBuilder(w1);
    await done;
    expect(w1.state()?.status).toBe("enabled");
    const agent = agentAddress(w1);
    await w1.destroy();

    const w2 = await world(41, { builder: BUILDER, openStore });
    // Init's first reconcile ran before the agent was listed — let it settle to its resumable
    // step, then list the agent and reconcile again as a restart would.
    await until(() => w2.state()?.status === "enabling", 15000);
    w2.hl.listed.set(agent, {
      address: agent,
      name: "qntx-test",
      validUntil: w2.timers.time + 179 * DAY,
    });
    // The fee is still not confirmed — a declined flag skips the approve-builder step.
    const requestsBefore = Object.keys(w2.requests.getState().requests).length;
    await w2.apps.reconcile(w2.group);
    await pumpUntil(w2.timers, () => w2.state()?.status === "enabled", 15000);
    expect(w2.state()?.builder).toBe("declined");
    expect(Object.keys(w2.requests.getState().requests).length).toBe(requestsBefore);
    await w2.destroy();
  }, 20000);

  /* An opened builder request expires under the pump and still ends "declined" — only counting
     the requests themselves proves the flow never asked. */
  const countBuilderAsks = (w: World): (() => number) => {
    let asks = 0;
    const prepare = w.requests.prepare.bind(w.requests);
    w.requests.prepare = async (...args) => {
      const pending = await prepare(...args);
      if (hlKind(w, pending.id) === "approve-builder-fee") {
        asks++;
      }
      return pending;
    };
    return () => asks;
  };

  it("renew after a decline opens no builder request and stays declined", async () => {
    const w = await world(45, { builder: BUILDER });
    withMeta(w);
    const done = declineBuilder(w);
    await done;
    expect(w.state()?.status).toBe("enabled");
    expect(w.state()?.builder).toBe("declined");
    const builderAsks = countBuilderAsks(w);

    const asked = nextRequest(w);
    const renewing = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
    const renewRequest = await asked;
    // The renew still needs the agent approval — only the builder ask is skipped.
    expect(hlKind(w, renewRequest)).toBe("approve-agent");
    await w.approve(renewRequest);
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await renewing;
    expect(w.state()?.builder).toBe("declined");
    expect(builderAsks()).toBe(0);
    await w.destroy();
  }, 20000);

  it("disable and enable after a decline stays declined without asking", async () => {
    const w = await world(46, { builder: BUILDER });
    withMeta(w);
    const done = declineBuilder(w);
    await done;
    expect(w.state()?.status).toBe("enabled");
    expect(w.state()?.builder).toBe("declined");

    await w.apps.disable(w.group, "hyperliquid", { revoke: false });
    expect(w.state()?.status).toBe("disabled");
    const builderAsks = countBuilderAsks(w);

    const asked = nextRequest(w);
    const reenabling = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    const reenableRequest = await asked;
    expect(hlKind(w, reenableRequest)).toBe("approve-agent");
    await w.approve(reenableRequest);
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await reenabling;
    expect(w.state()?.builder).toBe("declined");
    expect(builderAsks()).toBe(0);
    await w.destroy();
  }, 20000);

  it("approveBuilder approves later; declining it again stays declined", async () => {
    const w = await world(42, { builder: BUILDER });
    withMeta(w);
    const done = declineBuilder(w);
    await done;
    expect(w.state()?.status).toBe("enabled");
    expect(w.state()?.builder).toBe("declined");

    const asked = nextRequest(w);
    const approving = w.provider.approveBuilder(w.group);
    const approveId = await asked;
    expect(hlKind(w, approveId)).toBe("approve-builder-fee");
    await w.approve(approveId);
    await pumpUntil(w.timers, () => w.state()?.builder === "approved", 80);
    await approving;
    await w.provider.trade.place(w.group, {
      coin: "BTC",
      side: "buy",
      size: "0.01",
      order: { kind: "limit", price: "57900", tif: "Gtc" },
    });
    const orderPost = postedAction(w, "order");
    expect((orderPost["action"] as Record<string, unknown>)["builder"]).toStrictEqual({
      b: BUILDER.address.toLowerCase(),
      f: BUILDER.feeRateTenthsBps,
    });

    // Hyperliquid reverted the confirmed fee — the request asks again.
    w.hl.maxBuilderFee = 0;
    const reAsked = nextRequest(w);
    const declining = w.provider.approveBuilder(w.group);
    w.requests.reject(await reAsked);
    await declining;
    expect(w.state()?.builder).toBe("declined");
    await w.destroy();
  }, 20000);

  it("approveBuilder requires an enabled group with a configured builder", async () => {
    const w = await world(43, { builder: BUILDER });
    await expect(w.provider.approveBuilder(w.group)).rejects.toMatchObject({
      category: "invalid-input",
    });
    await w.destroy();

    const plain = await world(44);
    await plain.apps.acknowledgeTerms(plain.group, "hyperliquid");
    const enabled = plain.apps.enable(plain.group, "hyperliquid", HL_ENABLE);
    await finishFlow(plain, enabled, "enabled");
    await expect(plain.provider.approveBuilder(plain.group)).rejects.toMatchObject({
      category: "invalid-input",
    });
    await plain.destroy();
  }, 20000);
});

describe("app-sourced request origins", () => {
  it("user-signed and deposit requests are attributed to the hyperliquid app", async () => {
    const APP_ORIGIN = { kind: "app", id: "hyperliquid" };
    const w = await world(47);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");

    /* A user-signed action opens one evm-sign request stamped with the app origin. */
    const pending = await userSigned(w).usdSend(w.group, { destination: ZERO, amount: "2" });
    expect(w.requests.getState().requests[pending.requestId]?.origin).toStrictEqual(APP_ORIGIN);
    await w.approve(pending.requestId);
    await expect(pending.outcome).resolves.toStrictEqual({ kind: "ok" });
    const signLog = await w.requests.signLog();
    const logged = signLog.find((e) => e.id === pending.requestId);
    expect(logged?.origin).toStrictEqual(APP_ORIGIN);

    /* The deposit opens the approve first; the CCTP burn once the allowance is seen. */
    const first = await w.provider.fund.deposit(w.group, { amount: 5_000_000n, fee: "normal" });
    expect(first.kind).toBe("approval-required");
    const approvalId = first.kind === "approval-required" ? first.approval.requestId : "";
    expect(w.requests.getState().requests[approvalId]?.origin).toStrictEqual(APP_ORIGIN);
    w.hl.arb = { allowance: 10_000_000n };
    const result = await w.provider.fund.deposit(w.group, { amount: 5_000_000n, fee: "normal" });
    expect(result.kind).toBe("deposit");
    const depositId = result.kind === "deposit" ? result.deposit.requestId : "";
    expect(w.requests.getState().requests[depositId]?.origin).toStrictEqual(APP_ORIGIN);
    await w.destroy();
  }, 20000);

  it("createApps stamps each definition's own id — the registered id, never a forged one", async () => {
    const prepared: RequestOrigin[] = [];
    const requests: Pick<RequestController, "prepare" | "outcome" | "reject"> = {
      prepare: async (_input, app, check): Promise<PendingRequest> => {
        expect(check).toBeUndefined();
        await Promise.resolve();
        /* Every call in this test carries an origin — `app!` fails the expect if one is lost. */
        prepared.push(app!);
        return {} as PendingRequest;
      },
      outcome: async (): Promise<never> => Promise.reject(new Error("unused")),
      reject: () => undefined,
    };
    const contexts = new Map<AppId, AppContext>();
    const stub = (id: AppId): AppDefinition<AppId, unknown> => ({
      id,
      enableWhen: ["available"],
      create: (context) => {
        contexts.set(id, context);
        return { api: {}, provider: {} as AppProvider };
      },
    });
    /* `create` runs as `definition.create(context)`, so `this` is the definition: a provider
       that mutates its own id cannot re-stamp — registration captured the id beforehand. */
    const mutable: AppDefinition<"polymarket", unknown> = {
      id: "polymarket",
      enableWhen: ["available"],
      create(context) {
        (this as { id: AppId }).id = "hyperliquid";
        contexts.set("polymarket", context);
        return { api: {}, provider: {} as AppProvider };
      },
    };
    /* A locked wallet never transitions — nothing but the definitions' `create` runs. */
    const wallet = {
      getSnapshot: () => ({ vault: { status: "locked" }, wallets: [] }),
      subscribe: () => () => undefined,
    } as unknown as Wallet;
    const created = createApps({
      wallet,
      account: async (): Promise<never> => Promise.reject(new Error("unused")),
      requests,
      networks: {} as Pick<NetworkController, "client" | "independentClient">,
      fetch: async () => Promise.reject(new Error("unused")),
      now: () => 0,
      setTimer: () => () => undefined,
      random: (length) => new Uint8Array(length),
      logger: { warn: () => undefined },
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      socket: () => ({
        readyState: 0,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      }),
      gateway: { url: "https://gateway.test" },
      apps: [stub("hyperliquid"), mutable],
    });
    const hyperliquid = contexts.get("hyperliquid");
    const polymarket = contexts.get("polymarket");
    expect(hyperliquid).toBeDefined();
    expect(polymarket).toBeDefined();
    const input = {} as RequestInput;

    /* Each definition's pipeline stamps the id it registered under — including the one whose
       `create` overwrote `definition.id` with the other app's. */
    await hyperliquid!.requests.prepare(input);
    await polymarket!.requests.prepare(input);
    expect(prepared).toStrictEqual([
      { kind: "app", id: "hyperliquid" },
      { kind: "app", id: "polymarket" },
    ]);

    /* The second argument is a check, never an origin, even from untyped callers. */
    const forge = async (origin: unknown): Promise<void> => {
      await Reflect.apply(polymarket!.requests.prepare, undefined, [input, origin]);
    };
    await forge({ kind: "app", id: "hyperliquid" });
    await forge({ kind: "internal" });
    await forge({ kind: "browser", origin: "https://dapp.example" });
    expect(prepared).toStrictEqual([
      { kind: "app", id: "hyperliquid" },
      { kind: "app", id: "polymarket" },
      { kind: "app", id: "polymarket" },
      { kind: "app", id: "polymarket" },
      { kind: "app", id: "polymarket" },
    ]);
    await created.destroy();
  });

  it("createApps validates each definition's id and enableWhen at registration", () => {
    const stub = (
      id: AppId,
      enableWhen: AppDefinition<AppId, unknown>["enableWhen"] = ["available"],
    ): AppDefinition<AppId, unknown> => ({
      id,
      enableWhen,
      create: () => ({ api: {}, provider: {} as AppProvider }),
    });
    /* A locked wallet never transitions — registration throws before any lifecycle runs. */
    const options = (apps: ReadonlyArray<AppDefinition<AppId, unknown>>) => ({
      wallet: {
        getSnapshot: () => ({ vault: { status: "locked" }, wallets: [] }),
        subscribe: () => () => undefined,
      } as unknown as Wallet,
      account: async (): Promise<never> => Promise.reject(new Error("unused")),
      requests: {
        prepare: async (): Promise<PendingRequest> => Promise.reject(new Error("unused")),
        outcome: async (): Promise<never> => Promise.reject(new Error("unused")),
        reject: () => undefined,
      },
      networks: {} as Pick<NetworkController, "client" | "independentClient">,
      fetch: async () => Promise.reject(new Error("unused")),
      now: () => 0,
      setTimer: () => () => undefined,
      random: (length: number) => new Uint8Array(length),
      logger: { warn: () => undefined },
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      socket: () => ({
        readyState: 0,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      }),
      gateway: { url: "https://gateway.test" },
      apps,
    });
    expect(() => createApps(options([stub("Bad_Id")]))).toThrow(
      "app Bad_Id must match ^[a-z][a-z0-9-]{1,31}$",
    );
    expect(() => createApps(options([stub("hyperliquid"), stub("hyperliquid")]))).toThrow(
      "app hyperliquid is defined twice",
    );
    expect(() => createApps(options([stub("hyperliquid", [])]))).toThrow(
      'app hyperliquid enableWhen must list "available" and/or "close-only"',
    );
    /* A JS caller can declare anything — the cast simulates an untyped definition, which
       TypeScript itself forbids ("blocked" is never a start availability). */
    const blocked = {
      id: "hyperliquid",
      enableWhen: ["blocked"],
      create: stub("hyperliquid").create,
    } as unknown as AppDefinition<AppId, unknown>;
    expect(() => createApps(options([blocked]))).toThrow(
      'app hyperliquid enableWhen must list "available" and/or "close-only"',
    );
  });
});

describe("app context accessors and guards", () => {
  it("availability and groupState read the controller lazily; context.flow binds this app's id", async () => {
    /* A real wallet so the lifecycle actually unlocks and init runs. The stub app's
       reconcile writes `enabled`, the fetch stub answers a ready eligibility for it. */
    const { wallet, walletId } = await nodeWallet();
    await wallet.vault.unlock(VERIFY).catch(() => undefined);
    const contexts = new Map<AppId, AppContext>();
    const group = { walletId, groupIndex: 8 };
    const provider: AppProvider = {
      error: (category, message) => Object.assign(new Error(message), { category }),
      groups: async () => Promise.resolve([group]),
      reconcile: async (_group, flow) => {
        await Promise.resolve();
        flow.write({ status: "enabled" });
      },
      enable: async () => Promise.resolve(),
      renew: async () => Promise.resolve(),
      disable: async () => Promise.resolve(),
      cancel: async () => Promise.resolve(),
    };
    const stub = (id: AppId): AppDefinition<AppId, unknown> => ({
      id,
      enableWhen: ["available"],
      create: (context) => {
        contexts.set(id, context);
        return { api: {}, provider };
      },
    });
    const created = createApps({
      wallet,
      account: async (): Promise<never> => Promise.reject(new Error("unused")),
      requests: {
        prepare: async (): Promise<PendingRequest> => Promise.reject(new Error("unused")),
        outcome: async (): Promise<never> => Promise.reject(new Error("unused")),
        reject: () => undefined,
      },
      networks: {} as Pick<NetworkController, "client" | "independentClient">,
      fetch: eligibilityFetch({ stubapp: "available" }),
      now: () => 0,
      setTimer: () => () => undefined,
      random: (length) => new Uint8Array(length),
      logger: { warn: () => undefined },
      openStore: async () => Promise.resolve(createMemoryEngineStore()),
      socket: () => ({
        readyState: 0,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      }),
      gateway: { url: "https://gateway.test" },
      apps: [stub("stubapp")],
    });
    const context = contexts.get("stubapp");
    expect(context).toBeDefined();
    /* Locked and no ready answer yet — the accessors are undefined and a flow refuses. */
    expect(context!.availability()).toBeUndefined();
    expect(context!.groupState(group)).toBeUndefined();
    await expect(context!.flow(group, async () => Promise.resolve())).rejects.toMatchObject({
      category: "unlock-required",
    });
    await until(() => !created.controller.getState().locked);
    await until(() => created.controller.getState().eligibility.status === "ready");
    expect(context!.availability()).toBe("available");
    expect(context!.groupState(group)?.status).toBe("enabled");
    expect(context!.groupState({ walletId, groupIndex: 9 })).toBeUndefined();

    /* A second flow of the same app on the group is `busy`; the parked flow's writes land
       once it releases. */
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parked = context!.flow(group, async (flow) => {
      flow.write({ status: "enabling" });
      await gate;
    });
    await expect(context!.flow(group, async () => Promise.resolve())).rejects.toMatchObject({
      category: "busy",
    });
    release();
    await parked;
    expect(context!.groupState(group)?.status).toBe("enabling");

    /* Eligibility survives the lock — availability keeps answering the last ready value —
       while the group state goes with the vault. */
    await wallet.vault.lock();
    await until(() => created.controller.getState().locked);
    expect(context!.availability()).toBe("available");
    expect(context!.groupState(group)).toBeUndefined();
    await created.destroy();
  });

  it("the app api's context.flow is busy while a same-app enable runs on the group", async () => {
    const w = await world(48);
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => w.state()?.requestId !== undefined);
    /* `approveBuilder` runs through `context.flow` — the parked enable holds the group's
       hyperliquid busy slot. */
    await expect(w.provider.approveBuilder(w.group)).rejects.toMatchObject({
      category: "busy",
    });
    await finishFlow(w, done, "enabled");
    await w.destroy();
  });
});

describe("malformed records", () => {
  it("an old-format controller record with extra keys is skipped as malformed on unlock", async () => {
    const { walletId } = await nodeWallet();
    const collections = new Map<string, Map<string, Uint8Array>>([
      [
        "apps",
        new Map<string, Uint8Array>([
          [
            `${walletId}/21/hyperliquid`,
            new TextEncoder().encode(
              JSON.stringify({
                termsAcknowledged: true,
                enabledAgent: "0x00000000000000000000000000000000deadbeef",
              }),
            ),
          ],
        ]),
      ],
    ]);
    const w = await world(21, { openStore: restartableStore(collections) });
    /* The exact-keys parse refuses the record — it is logged and never acknowledged, so nothing
       ever wrote the group's state. */
    expect(w.warns.some((m) => m.includes("skipped: malformed"))).toBe(true);
    expect(w.state()).toBeUndefined();
    await w.destroy();
  });

  it("a malformed enablement record reads as empty — an expired agent reconciles disabled", async () => {
    const { walletId } = await nodeWallet();
    const collections = new Map<string, Map<string, Uint8Array>>([
      [
        "apps.hyperliquid",
        new Map<string, Uint8Array>([
          [
            `${walletId}/22/enablement`,
            new TextEncoder().encode(
              JSON.stringify({
                enabledAgent: "0x00000000000000000000000000000000deadbeef",
                bogus: true,
              }),
            ),
          ],
        ]),
      ],
    ]);
    const w = await world(22, { openStore: restartableStore(collections) });
    /* An expired kernel agent: with a valid enabledAgent hint this would reconcile to
       needs-reauthorization; the malformed record reads as empty, so it lands disabled. */
    await sessions(w.wallet).create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner: w.group,
      scope: "Testnet",
      name: "qntx-test",
      validUntil: w.timers.time + DAY,
    });
    w.timers.time += 180 * DAY;
    await w.apps.reconcile(w.group);
    await until(() => w.state()?.status === "disabled", 2000);
    expect(w.warns.some((m) => m.includes("hyperliquid enablement"))).toBe(true);
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    await w.destroy();
  });
});

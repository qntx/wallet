/**
 * The rest of the enablement matrix on the real Node kernel: independent EIP-712 recovery of every
 * user-signed action against the SDK's `…Types` constants, the builder approval flow, verify
 * timeout, create failure, lock mid-flow, terms persistence across sessions, renew ordering, the
 * reconcile matrix, and posted transfer shapes.
 */
import { readFileSync } from "node:fs";
import { setEnvironmentData } from "node:worker_threads";

import {
  ApproveAgentTypes,
  ApproveBuilderFeeTypes,
  SpotSendTypes,
  UsdClassTransferTypes,
  UsdSendTypes,
  Withdraw3Types,
} from "@nktkas/hyperliquid/api/exchange";
import * as fc from "fast-check";
import { concat, hashDomain, hashStruct, keccak256, recoverAddress } from "viem";
import { onTestFinished } from "vite-plus/test";

import type { Wallet } from "@qntx/wallet";
import { chains } from "@qntx/wallet/chains";
import { sessions } from "@qntx/wallet/sessions";

import type { HyperliquidProviderInternals } from "../src/apps/hyperliquid/provider.ts";
import { createApps } from "../src/apps/index.ts";
import type { AppContext, AppDefinition, AppId, AppProvider } from "../src/apps/types.ts";
import type { NetworkController } from "../src/networks/controller.ts";
import type {
  AppOrigin,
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
  freshNodeWallet,
  HL_ENABLE,
  HL_LIMITS,
  isApprovePost,
  it,
  KERNEL_URL,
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

const TERM = 15_552_000_000;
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
    w.requests.prepare = async (input) => {
      const pending = await prepare(input);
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
    const validUntil = w.timers.time + TERM;
    const address = await sessions(w.wallet).create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner: w.group,
      scope: "Testnet",
      name: "qntx-test",
      validUntil,
    });
    w.hl.listed.set(address, {
      address,
      name: "qntx-test",
      validUntil,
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
    w2.hl.listed = w1.hl.listed;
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

/** The worker owns its own Date. Share only the wall clock, not the host's fake timers. */
const fixedWorld = async () => {
  const timers = manualTimer(1_800_000_000_000);
  const clock = new BigInt64Array(new SharedArrayBuffer(8));
  const advance = (ms: number) => {
    timers.time += ms;
    Atomics.store(clock, 0, BigInt(timers.time));
  };
  advance(0);
  const bootstrap = `import { getEnvironmentData } from 'node:worker_threads';
    const clock = getEnvironmentData('agent-test-clock');
    Date.now = () => Number(Atomics.load(clock, 0));
    await import(${JSON.stringify(KERNEL_URL.href)});`;
  setEnvironmentData("agent-test-clock", clock);
  onTestFinished(() => setEnvironmentData("agent-test-clock", undefined));
  const documents: string[] = [];
  const wallet = await freshNodeWallet(
    new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`),
  );
  const w = await world(0, {
    timers,
    now: timers.now,
    wallet,
    wrapRequests: (requests) => ({
      prepare: async (input, app) => {
        if (input.method === "evm-sign" && input.request.kind === "evm.typed-data") {
          documents.push(input.request.typedData);
        }
        return requests.prepare(input, app);
      },
      outcome: async (id) => requests.outcome(id),
      reject: (id) => requests.reject(id),
    }),
  });
  await w.apps.acknowledgeTerms(w.group, "hyperliquid");
  onTestFinished(async () => {
    await w.destroy();
    await w.wallet.destroy();
  });
  return Object.assign(w, { advance, documents });
};

type FixedWorld = Awaited<ReturnType<typeof fixedWorld>>;

const approveTerm = async (w: FixedWorld, operation: "enable" | "renew") => {
  const t = w.timers.time;
  w.provider.clock.record(t + (operation === "enable" ? -5000 : 5000) - 500, t, t);
  const createdAt = t + 1234;
  w.hl.info = (body) => {
    if (body["type"] === "userRole") {
      w.advance(1234);
    }
  };
  const done = w.apps[operation](w.group, "hyperliquid", HL_ENABLE);
  await awaitStep(w, "approve-agent");
  const { identity, signed } = await checkPrompt(w, createdAt);
  w.advance(2345);
  await w.approve(requestId(w));
  await done;
  expect(actionOf(lastPostedAction(w, "approveAgent"))).toMatchObject(signed);
  const owner = await ownerOf(w);
  await expect(w.provider.account.extraAgents(owner)).resolves.toContainEqual({
    ...identity,
    address: signed.agentAddress,
  });
  expect(w.state()).toMatchObject({ status: "enabled", agent: identity });
  w.advance(5000);
  withMeta(w);
  await w.provider.trade.place(w.group, {
    coin: "BTC",
    side: "buy",
    size: "0.01",
    order: { kind: "limit", price: "57900", tif: "Gtc" },
  });
  delete w.hl.exchange;
  await w.apps.reconcile(w.group);
  await expect(kernelAgents(w)).resolves.toMatchObject([identity]);
  expect(w.state()?.agent).toMatchObject(identity);
  return identity.address;
};

const checkPrompt = async (w: FixedWorld, createdAt: number) => {
  const address = agentAddress(w);
  const validUntil = createdAt + TERM;
  const identity = { address, name: "qntx-test", validUntil };
  const signed = {
    agentAddress: address.toLowerCase(),
    agentName: `qntx-test valid_until ${validUntil}`,
  };
  const records = await kernelAgents(w);
  expect(records.find((a) => a.address === address)).toMatchObject({ ...identity, createdAt });
  expect(JSON.parse(w.documents.at(-1) ?? "")).toMatchObject({ message: signed });
  expect(w.requests.getState().requests[requestId(w)]).toMatchObject({
    display: {
      message: {
        hyperliquid: { kind: "approve-agent", agent: address, name: identity.name, validUntil },
      },
    },
  });
  return { identity, signed };
};

/** Enumerate legal event prefixes. Only a verified request has a reply that can race a restart. */
type Event = "enable" | "renew" | "verify" | "reject" | "lock" | "restart" | "reply";
const traces = (length: number): Event[][] => {
  const paths: Event[][] = [];
  const visit = (prefix: Event[], next: Event[], idle: "enable" | "renew"): void => {
    if (prefix.length === length) {
      paths.push(prefix);
      return;
    }
    for (const event of next) {
      const path = [...prefix, event];
      switch (event) {
        case "enable":
        case "renew":
          visit(path, ["verify", "reject", "lock"], idle);
          break;
        case "verify":
          visit(path, ["reply", "lock"], idle);
          break;
        case "reject":
          visit(path, [idle, "lock"], idle);
          break;
        case "lock":
          visit(
            path,
            next.includes("reply") ? ["restart", "reply"] : ["restart"],
            next.includes("verify") ? "enable" : idle,
          );
          break;
        case "restart":
          visit(path, next.includes("reply") ? ["reply"] : [idle, "lock"], idle);
          break;
        case "reply":
          visit(path, next.includes("restart") ? ["restart"] : ["renew", "lock"], "renew");
          break;
      }
    }
  };
  visit([], ["enable", "lock"], "enable");
  return paths;
};

const runTrace = async (events: Event[]) => {
  const w = await fixedWorld();
  const starts = new Map<string, number>();
  let reply: (() => void) | undefined;
  w.hl.exchange = async () =>
    new Promise((resolve) => {
      reply = () => resolve({ status: "ok", response: { type: "default" } });
    });
  let done: Promise<void> = Promise.resolve();
  let posts = 0;
  const apply = async (event: Event) => {
    w.advance(1000);
    switch (event) {
      case "enable":
      case "renew": {
        done = w.apps[event](w.group, "hyperliquid", HL_ENABLE);
        void swallow(done);
        await awaitStep(w, "approve-agent");
        const address = agentAddress(w);
        const createdAt = starts.get(address) ?? w.timers.time;
        starts.set(address, createdAt);
        await checkPrompt(w, createdAt);
        break;
      }
      case "verify":
        await w.approve(requestId(w));
        posts++;
        await until(() => w.posted.filter(isApprovePost).length === posts);
        break;
      case "reject":
        w.requests.reject(requestId(w));
        await expect(done).rejects.toMatchObject({ category: "approval-rejected" });
        break;
      case "lock":
        await w.wallet.vault.lock();
        await until(() => w.apps.getState().locked);
        expect(w.state()).toBeUndefined();
        break;
      case "restart":
        await w.wallet.vault.unlock(VERIFY);
        await until(() => !w.apps.getState().locked);
        await w.apps.reconcile(w.group);
        break;
      case "reply":
        reply?.();
        await swallow(done);
        if (!w.apps.getState().locked) {
          await w.apps.reconcile(w.group);
          expect(w.state()?.status).toBe("enabled");
        }
        break;
    }
    expect(w.posted.filter(isApprovePost)).toHaveLength(posts);
    if (w.state()?.status === "enabled") {
      const address = agentAddress(w);
      const createdAt = starts.get(address);
      expect(createdAt).toBeDefined();
      const validUntil = Number(createdAt) + TERM;
      expect(w.hl.listed.get(address.toLowerCase())).toMatchObject({ validUntil });
      expect(w.state()?.agent?.validUntil).toBe(validUntil);
      await expect(kernelAgents(w)).resolves.toMatchObject([{ address, createdAt, validUntil }]);
    }
  };
  for (const event of events) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the trace orders the public operations.
    await apply(event);
  }
  if (w.state()?.requestId !== undefined) {
    await w.apps.cancel(w.group, "hyperliquid");
  }
  reply?.();
  await swallow(done);
};

const longer = fc.sample(fc.constantFrom(...traces(10)), { seed: 646, numRuns: 6 });

describe("grant lifecycle", () => {
  it.each([...traces(4), ...longer].map((events) => ({ events, path: events.join(" → ") })))(
    "$path",
    async ({ events }) => {
      await runTrace(events);
    },
    20000,
  );
});

describe("enable failure and lifecycle gaps", () => {
  it("binds enable and renewal to the full kernel term", async () => {
    const w = await fixedWorld();
    const first = await approveTerm(w, "enable");
    const renewed = await approveTerm(w, "renew");
    expect(renewed).not.toBe(first);
    expect(w.posted.filter(isApprovePost)).toHaveLength(2);
    const expiry = w.state()?.agent?.validUntil ?? 0;
    w.hl.info = (body) =>
      body["type"] === "extraAgents"
        ? [{ address: renewed, name: "qntx-test", validUntil: expiry + 1 }]
        : undefined;
    await w.apps.reconcile(w.group);
    await expect(w.provider.reopen(w.group, VERIFY)).rejects.toMatchObject({
      category: "not-enabled",
    });
    delete w.hl.info;
    w.advance(expiry - w.timers.time - 14 * DAY);
    await w.apps.reconcile(w.group);
    expect(w.state()?.renewalDue).toBe(false);
    w.advance(expiry - w.timers.time - 1);
    await w.apps.reconcile(w.group);
    expect(w.state()).toMatchObject({
      status: "enabled",
      renewalDue: true,
      agent: { validUntil: expiry },
    });
    w.advance(1);
    await w.apps.reconcile(w.group);
    expect(w.state()?.status).toBe("needs-reauthorization");
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
  });

  it("lock during the role read cannot create an agent after unlock", async () => {
    const w = await fixedWorld();
    let release: (() => void) | undefined;
    w.hl.info = async (body) =>
      body["type"] === "userRole"
        ? new Promise((resolve) => {
            release = () => resolve({ role: "user" });
          })
        : undefined;
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await until(() => release !== undefined);
    await w.wallet.vault.lock();
    await until(() => w.apps.getState().locked);
    await w.wallet.vault.unlock(VERIFY);
    await until(() => !w.apps.getState().locked);
    release?.();
    await expect(done).rejects.toMatchObject({ category: "unavailable" });
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    expect(w.documents).toHaveLength(0);
  });

  it("pins the owner through a group switch and ignores a cancelled verification reply", async () => {
    const w = await fixedWorld();
    const selected = { ...w.group };
    let release: (() => void) | undefined;
    w.hl.info = async (body) =>
      body["type"] === "extraAgents"
        ? new Promise((resolve) => {
            release = () => resolve([...w.hl.listed.values()]);
          })
        : undefined;
    const done = w.apps.enable(selected, "hyperliquid", HL_ENABLE);
    void swallow(done);
    selected.groupIndex++;
    await awaitStep(w, "approve-agent");
    await expect(kernelAgents(w)).resolves.toMatchObject([{ address: agentAddress(w) }]);
    await w.approve(requestId(w));
    await until(() => release !== undefined);
    await w.apps.cancel(w.group, "hyperliquid");
    release?.();
    await expect(done).rejects.toMatchObject({ category: "unavailable" });
    expect(w.state()?.step).toBe("verify");
    expect(w.apps.getState().groups[`${w.walletId}/1`]).toBeUndefined();
    expect(w.posted.filter((p) => p.body["type"] === "extraAgents")).toHaveLength(1);
    await expect(w.provider.reopen(w.group, VERIFY)).rejects.toMatchObject({
      category: "not-enabled",
    });
  });

  it("approve POST ok but never listed within the window → verify only", async () => {
    const w = await world(35, { hl: { noAutoList: true } });
    const owner = await ownerOf(w);
    const reads: number[] = [];
    w.hl.info = (body) => {
      if (body["type"] === "extraAgents" && body["user"] === owner.toLowerCase()) {
        reads.push(w.timers.time);
      }
    };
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
    expect(reads).toHaveLength(30);
    expect(reads.at(-1)! - reads[0]!).toBeLessThanOrEqual(30_000);
    expect(reads.slice(1).every((t, i) => t - reads[i]! >= 1000)).toBe(true);
    await expect(done).rejects.toMatchObject({ category: "unavailable" });
    expect(w.state()).toMatchObject({ status: "enabling", step: "verify" });
    await expect(kernelAgents(w)).resolves.toMatchObject([{ address: agentAddress(w) }]);
    await w.destroy();
  });

  it.each([-5001, 5001])("rejects %i ms skew before creating a session", async (skew) => {
    const w = await world(81);
    const t = w.timers.time;
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    w.provider.clock.record(t + skew - 500, t, t);
    await expect(w.apps.enable(w.group, "hyperliquid", HL_ENABLE)).rejects.toMatchObject({
      category: "clock-skew",
    });
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    expect(w.posted.filter(isApprovePost)).toHaveLength(0);
    await w.destroy();
  });

  it("does not post an approval it cannot record for restart", async () => {
    const store = createMemoryEngineStore();
    const w = await world(84, {
      store: {
        ...store,
        collection: (name) =>
          name === "apps.hyperliquid"
            ? {
                ...store.collection(name),
                put: async () => Promise.reject(new Error("storage full")),
              }
            : store.collection(name),
      },
    });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await awaitStep(w, "approve-agent");
    await w.approve(requestId(w));
    await expect(done).rejects.toMatchObject({ category: "unavailable" });
    expect(w.posted.filter(isApprovePost)).toHaveLength(0);
    await expect(kernelAgents(w)).resolves.toHaveLength(0);
    await w.destroy();
  });

  it("a refused renewal keeps only the original confirmed grant usable", async () => {
    const w = await fixedWorld();
    const old = await approveTerm(w, "enable");
    const original = w.state()?.agent;
    const done = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
    await awaitStep(w, "approve-agent");
    expect(agentAddress(w)).not.toBe(old);
    w.requests.reject(requestId(w));
    await expect(done).rejects.toMatchObject({ category: "approval-rejected" });
    expect(w.state()).toMatchObject({ status: "enabled", agent: original });
    await expect(w.provider.reopen(w.group, VERIFY)).resolves.toBeUndefined();
    await expect(kernelAgents(w)).resolves.toMatchObject([
      { address: old, validUntil: original?.validUntil },
    ]);
    expect(w.posted.filter(isApprovePost)).toHaveLength(1);
  });

  it.each(["short", "long", "wrong name", "duplicate", "malformed", "non-array"] as const)(
    "rejects %s readback through restart without replay",
    async (mode) => {
      const openStore = restartableStore();
      const w = await world(82, { openStore });
      await w.apps.acknowledgeTerms(w.group, "hyperliquid");
      const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
      void swallow(done);
      await awaitStep(w, "approve-agent");
      const [record] = await kernelAgents(w);
      const address = agentAddress(w);
      const validUntil = record?.validUntil ?? 0;
      const exact = { address, name: "qntx-test", validUntil };
      const rows = {
        short: [{ ...exact, validUntil: validUntil - 1 }],
        long: [{ ...exact, validUntil: validUntil + 1 }],
        "wrong name": [{ ...exact, name: "other" }],
        duplicate: [exact, { ...exact, address: address.toLowerCase() }],
        malformed: [exact, null],
        "non-array": exact,
      };
      const info = (body: Record<string, unknown>) =>
        body["type"] === "extraAgents" ? rows[mode] : undefined;
      w.hl.info = info;
      await w.approve(requestId(w));
      await pumpUntil(
        w.timers,
        () => w.state()?.error !== undefined || w.state()?.status === "enabled",
      );
      await expect(done).rejects.toMatchObject({ category: "unavailable" });
      expect(w.posted.filter(isApprovePost)).toHaveLength(1);
      await w.destroy();
      const resumed = await world(82, { openStore, hl: { info } });
      await until(
        () => resumed.state()?.step !== undefined || resumed.state()?.status === "enabled",
      );
      expect(resumed.state()).toMatchObject({
        status: "enabling",
        step: "verify",
        agent: exact,
        error: { category: "unavailable" },
      });
      resumed.hl.listed = w.hl.listed;
      delete resumed.hl.info;
      await resumed.apps.reconcile(resumed.group);
      expect(resumed.state()).toMatchObject({ status: "enabled", agent: exact });
      expect(resumed.posted.filter(isApprovePost)).toHaveLength(0);
      await resumed.apps.disable(resumed.group, "hyperliquid", { revoke: false });
      await resumed.destroy();
    },
  );

  it("a lost renewal suspends trading and survives restart beyond the orphan window", async () => {
    const openStore = restartableStore();
    const w = await world(83, { openStore });
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await finishFlow(w, w.apps.enable(w.group, "hyperliquid", HL_ENABLE), "enabled");
    const original = agentAddress(w);
    w.hl.exchangeError = () => undefined;
    const done = w.apps.renew(w.group, "hyperliquid", HL_ENABLE);
    void swallow(done);
    await awaitStep(w, "approve-agent");
    const candidate = w.state()?.agent;
    expect(candidate?.address).not.toBe(original);
    await w.approve(requestId(w));
    await pumpUntil(w.timers, () => w.state()?.error !== undefined);
    await expect(done).rejects.toMatchObject({ category: "unavailable" });
    expect(w.state()).toMatchObject({ status: "enabling", step: "verify", agent: candidate });
    await expect(w.provider.reopen(w.group, VERIFY)).rejects.toMatchObject({
      category: "not-enabled",
    });
    await expect(w.apps.renew(w.group, "hyperliquid", HL_ENABLE)).rejects.toMatchObject({
      category: "unavailable",
    });
    expect(w.posted.filter(isApprovePost)).toHaveLength(2);
    await w.destroy();
    const resumed = await world(83, {
      openStore,
      timers: manualTimer(Date.now() + 11 * 60_000),
      hl: { listed: w.hl.listed },
    });
    await until(() => resumed.state()?.step === "verify");
    expect(resumed.state()?.agent).toEqual(candidate);
    const address = agentAddress(resumed);
    resumed.hl.listed.set(address, {
      address,
      name: "qntx-test",
      validUntil: candidate?.validUntil ?? 0,
    });
    await resumed.apps.enable(resumed.group, "hyperliquid", HL_ENABLE);
    expect(resumed.state()).toMatchObject({ status: "enabled", agent: candidate });
    expect(resumed.posted.filter(isApprovePost)).toHaveLength(0);
    await expect(kernelAgents(resumed)).resolves.toMatchObject([{ address }]);
    await resumed.destroy();
  });

  it("lost POST but the agent got listed within the window → enabled", async () => {
    const w = await world(36, { hl: { exchangeError: () => undefined } });
    const owner = await ownerOf(w);
    let reads = 0;
    w.hl.info = (body) => {
      if (body["type"] === "extraAgents" && body["user"] === owner.toLowerCase() && ++reads === 1) {
        throw new Error("read failed");
      }
    };
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const done = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    await w.approve(requestId(w));
    // The POST "failed" but the approval committed — the verify poll finds it listed.
    await until(() => reads === 1);
    const agent = agentAddress(w);
    w.hl.listed.set(agent, {
      address: agent,
      name: "qntx-test",
      validUntil: w.state()?.agent?.validUntil ?? 0,
    });
    await pumpUntil(w.timers, () => w.state()?.status === "enabled", 80);
    await done;
    expect(w.state()?.status).toBe("enabled");
    expect(reads).toBe(2);
    expect(w.posted.filter(isApprovePost)).toHaveLength(1);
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
    const historicalUntil = w.timers.time + 179 * DAY;
    const second = await api.create({
      scheme: "hyperliquid-l1-agent",
      limits: HL_LIMITS,
      verify: VERIFY,
      owner,
      scope: "Testnet",
      name: "qntx-test",
      validUntil: historicalUntil,
    });
    // The newer (larger validUntil) is listed on HL; the older kernel record is a duplicate → deleted.
    w.hl.listed.set(second, {
      address: second,
      name: "qntx-test",
      validUntil: historicalUntil,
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
    await w1.destroy();

    const w2 = await world(41, { builder: BUILDER, openStore });
    // Init's first reconcile ran before the agent was listed — let it settle to its resumable
    // step, then list the agent and reconcile again as a restart would.
    await until(() => w2.state()?.status === "enabling", 15000);
    w2.hl.listed = w1.hl.listed;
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
    w.requests.prepare = async (input) => {
      const pending = await prepare(input);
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
      prepare: async (input: RequestInput, app?: AppOrigin): Promise<PendingRequest> => {
        await Promise.resolve();
        void input;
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

    /* The stamped prepare takes one argument — a forged origin is ignored outright. */
    const forge: (request: RequestInput, origin?: unknown) => Promise<PendingRequest> =
      polymarket!.requests.prepare;
    await forge(input, { kind: "app", id: "hyperliquid" });
    await forge(input, { kind: "internal" });
    await forge(input, { kind: "browser", origin: "https://dapp.example" });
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

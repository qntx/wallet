// oxlint-disable vitest/no-conditional-in-test -- narrowing JSON payloads is inherent to
// asserting on them (same convention as polymarket-trade.test.ts).

/**
 * The `polymarket` AppProvider end to end on the real Node kernel and a real `RequestController`:
 * locate → deploy → credentials → approvals → verify as one resumable state machine. The ClobAuth
 * and `DepositWallet` Batch requests are kernel-described (never blind), relayer submissions are
 * HMAC'd by the injected builder over the exact sent body, the L1 headers match clob-client-v2's
 * `createL1Headers` oracle, every step failure leaves a resumable state, and the credential
 * `secret` lands only in the encrypted apps collection — never controller state, logs or a later
 * request.
 */
import { createL1Headers } from "@polymarket/clob-client-v2";
import type { WalletClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, it } from "vite-plus/test";

import type { DisplayIntent, PolymarketContent } from "@qntx/wallet-chains";

import {
  CLOB_HOST,
  CONDITIONAL_TOKENS,
  CTF_EXCHANGE_V2,
  CTF_EXCHANGE_V3,
  DATA_HOST,
  DEPOSIT_WALLET_FACTORY,
  GAMMA_HOST,
  NEG_RISK_ADAPTER,
  NEG_RISK_EXCHANGE_V2,
  POSITION_MANAGER,
  PUSD,
  RELAYER_HOST,
} from "../src/apps/polymarket/constants.ts";
import { PolymarketError } from "../src/apps/polymarket/errors.ts";
import type { PolymarketBuilder, PolymarketProvider } from "../src/apps/polymarket/provider.ts";
import { derivePolymarketWallets } from "../src/apps/polymarket/wallets.ts";
import { createAppStorage } from "../src/apps/storage.ts";
import type { AppGroup } from "../src/apps/types.ts";
import type { EligibilityResponse } from "../src/gateway/contract/eligibility.ts";
import { sameBytes } from "../src/store/guard.ts";
import type { EngineStore } from "../src/store/port.ts";
import {
  MNEMONIC,
  VERIFY,
  manualTimer,
  pmChainCode,
  pumpUntil,
  restartableStore,
  swallow,
  tick,
  until,
  world,
} from "./apps-helpers.ts";

const API = {
  apiKey: "7b1e2d60-6f9a-4dd7-8f3e-21b8f94c77a2",
  secret: "lqe4ydrr/A0eL0BRYnOElaa3yNnq+wwdLj9QYXKDlKU=",
  passphrase: "test-passphrase-1",
} as const;

const OWNER = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
const SIGNER = OWNER.address;
const WALLETS = derivePolymarketWallets(SIGNER);

const signerAt = (index: number): WalletClient => {
  const account = mnemonicToAccount(MNEMONIC, { addressIndex: index });
  /* The wallet-client `ClobSigner` shape createL1Headers expects (the account.ts shim). */
  return {
    account,
    signTypedData: account.signTypedData.bind(account),
  } as unknown as WalletClient;
};

/** The eight-row approval table, in batch order (docs trading/wallets-auth.md §Set Up Approvals). */
const TABLE: ReadonlyArray<readonly [`0x${string}`, `0x${string}`]> = [
  [PUSD, CTF_EXCHANGE_V3],
  [PUSD, CTF_EXCHANGE_V2],
  [PUSD, NEG_RISK_EXCHANGE_V2],
  [PUSD, NEG_RISK_ADAPTER],
  [POSITION_MANAGER, CTF_EXCHANGE_V3],
  [CONDITIONAL_TOKENS, CTF_EXCHANGE_V2],
  [CONDITIONAL_TOKENS, NEG_RISK_EXCHANGE_V2],
  [CONDITIONAL_TOKENS, NEG_RISK_ADAPTER],
];

const approvalRow = (token: string, spender: string, approved = true) => ({
  id: `${token}-${spender}`,
  feature: "allowance",
  token,
  spender,
  standard: token === PUSD ? "ERC20" : "ERC1155",
  amount: approved ? "max" : "0",
  approved,
});

const FULL_APPROVALS = TABLE.map(([token, spender]) => approvalRow(token, spender));

type ApprovalRow = ReturnType<typeof approvalRow>;
type Tx = {
  state: string;
  proxyAddress?: string;
  /** A per-poll sequence — each `/transaction` read shifts until the last state. */
  states?: string[] | undefined;
};

/** The scripted Polymarket world — tests mutate fields between polls and resumes. */
type PmFeed = {
  /** `/v1/eligibility` — defaults to polymarket "available"; may throw for `error`. */
  eligibility?: () => EligibilityResponse;
  /** `/deployed` — the chain truth per (address, WALLET|SAFE); nothing deployed by default. */
  deployed?: (address: string, type: string) => boolean;
  /** What `/transaction` serves, indexed by submit order. */
  transactions: Tx[];
  /** `/submit` short-circuit — return a Response (400 nonce mismatch, 500) or throw (lost). */
  submit?: ((body: Record<string, unknown>) => Response | undefined) | undefined;
  nonce: string;
  /** `/v2/approvals` contracts — the batch's missing list is derived from this. */
  approvals: ApprovalRow[];
  /** What approvals serves after a confirmed WALLET batch (default: the full table). */
  postApprovals?: ApprovalRow[];
  apiKey?: { status: number; body: unknown };
  createReply?: Promise<void>;
  deriveApiKey?: { status: number; body: unknown };
  apiKeyDelete?: { status: number; body: unknown };
  deleteReply?: Promise<void>;
  /** `/book` answer — a resting one-sided book by default (trade tests script their own). */
  book?: Record<string, unknown>;
  /** `POST /order` answer — `orderId` is echoed back as the accepted id when unset. */
  postOrder?: { status: number; body: unknown };
  /** The id the `POST /order` answer echoes — set from `place()`'s returned `orderId`. */
  orderId?: string;
  /** `DELETE /order` answer — a clean cancel by default. */
  orderDelete?: { status: number; body: unknown };
};

type Call = {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const makeFetch = (feed: PmFeed, calls: Call[], now: () => number): typeof globalThis.fetch => {
  let submits = 0;
  const txById = new Map<string, Tx>();
  const deployments = new Set<string>();
  return async (input, init) => {
    await Promise.resolve();
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    if (url.pathname === "/v1/eligibility") {
      return Response.json(
        feed.eligibility?.() ?? {
          country: "US",
          region: null,
          apps: { hyperliquid: "available", polymarket: "available" },
        },
      );
    }
    if (url.origin === RELAYER_HOST) {
      if (url.pathname === "/deployed") {
        return Response.json({
          deployed:
            feed.deployed?.(
              url.searchParams.get("address") ?? "",
              url.searchParams.get("type") ?? "SAFE",
            ) ?? false,
        });
      }
      if (url.pathname === "/nonce") {
        return Response.json({ nonce: feed.nonce });
      }
      if (url.pathname === "/submit" && init?.method === "POST") {
        const parsed: unknown = JSON.parse(init.body as string);
        const override = feed.submit?.(isRecord(parsed) ? parsed : {});
        if (override !== undefined) {
          return override;
        }
        const id = `tx-${submits}`;
        submits += 1;
        const tx = feed.transactions[submits - 1] ?? {
          state: "STATE_CONFIRMED",
          proxyAddress: WALLETS.beacon,
        };
        txById.set(id, tx);
        if (isRecord(parsed) && parsed["type"] === "WALLET-CREATE") {
          deployments.add(id);
        }
        /* A confirmed WALLET batch lands its approvals on-chain — the Data API serves them. */
        const txFinal = tx.states?.at(-1) ?? tx.state;
        if (isRecord(parsed) && parsed["type"] === "WALLET" && txFinal === "STATE_CONFIRMED") {
          feed.approvals = feed.postApprovals ?? FULL_APPROVALS;
        }
        return Response.json({ transactionID: id, state: "STATE_NEW" });
      }
      if (url.pathname === "/transaction") {
        const id = url.searchParams.get("id") ?? "";
        const tx = txById.get(id);
        let txState: string | undefined;
        if (tx !== undefined) {
          txState =
            tx.states === undefined
              ? tx.state
              : tx.states.length > 1
                ? tx.states.shift()
                : tx.states[0];
        }
        if (txState === "STATE_CONFIRMED" && deployments.has(id)) {
          feed.deployed = (address, type) =>
            type === "WALLET" && address.toLowerCase() === tx?.proxyAddress?.toLowerCase();
        }
        return Response.json(
          tx === undefined || txState === undefined
            ? []
            : [
                {
                  transactionID: id,
                  transactionHash: `0x${"aa".repeat(32)}`,
                  state: txState,
                  proxyAddress: tx.proxyAddress,
                },
              ],
        );
      }
    }
    if (url.origin === CLOB_HOST) {
      if (url.pathname === "/time") {
        return Response.json(Math.floor(now() / 1000));
      }
      if (url.pathname === "/auth/api-key" && init?.method === "DELETE") {
        await feed.deleteReply;
        const answer = feed.apiKeyDelete ?? { status: 200, body: "OK" };
        return Response.json(answer.body, { status: answer.status });
      }
      if (url.pathname === "/auth/api-key") {
        await feed.createReply;
        const answer = feed.apiKey ?? { status: 200, body: API };
        return Response.json(answer.body, { status: answer.status });
      }
      if (url.pathname === "/auth/derive-api-key") {
        const answer = feed.deriveApiKey ?? { status: 200, body: API };
        return Response.json(answer.body, { status: answer.status });
      }
      if (url.pathname.startsWith("/balance-allowance")) {
        return Response.json({ balance: "1000000", allowances: {} });
      }
      if (url.pathname === "/auth/ban-status/closed-only") {
        return new Response("no record", { status: 404 });
      }
      if (url.pathname === "/book") {
        return Response.json(
          feed.book ?? {
            market: `0x${"ab".repeat(32)}`,
            asset_id: url.searchParams.get("token_id") ?? "1",
            timestamp: "1700000000",
            hash: "0x00",
            bids: [{ price: "0.5", size: "100" }],
            asks: [{ price: "0.55", size: "100" }],
            min_order_size: "1",
            tick_size: "0.01",
            neg_risk: false,
          },
        );
      }
      if (url.pathname === `/clob-markets/0x${"ab".repeat(32)}`) {
        return Response.json({ c: `0x${"ab".repeat(32)}`, t: [{ t: "1" }] });
      }
      if (url.pathname === "/fee-rate") {
        return Response.json({ base_fee: 0 });
      }
      if (url.pathname === "/order" && init?.method === "POST") {
        const answer = feed.postOrder ?? {
          status: 200,
          body: {
            success: true,
            errorMsg: null,
            orderID: feed.orderId ?? `0x${"cd".repeat(32)}`,
            status: "live",
          },
        };
        return Response.json(answer.body, { status: answer.status });
      }
      if (url.pathname === "/order" && init?.method === "DELETE") {
        const answer = feed.orderDelete ?? {
          status: 200,
          body: { canceled: [feed.orderId ?? `0x${"cd".repeat(32)}`], not_canceled: null },
        };
        return Response.json(answer.body, { status: answer.status });
      }
    }
    if (url.origin === DATA_HOST && url.pathname === "/v2/approvals") {
      return Response.json({
        data: {
          address: url.searchParams.get("user"),
          chain_id: 137,
          checked_at: "2026-11-21T00:00:00Z",
          contracts: feed.approvals,
        },
      });
    }
    if (url.origin === GAMMA_HOST || url.origin === DATA_HOST) {
      return Response.json({ data: [], pagination: {} });
    }
    throw new Error(`unrecorded request: ${url.toString()}`);
  };
};

/** The injected host-authenticated relayer callback — forwards `/submit` with zero client headers. */
const builderFor = (
  signs: Array<{ method: string; path: string; body: string }>,
  submitFetch: () => typeof globalThis.fetch,
): PolymarketBuilder => ({
  code: `0x${"bb".repeat(32)}`,
  submit: async (request) => {
    signs.push(request);
    let response: Response;
    try {
      response = await submitFetch()(`${RELAYER_HOST}${request.path}`, {
        method: request.method,
        headers: { "content-type": "application/json" },
        body: request.body,
      });
    } catch (error) {
      throw new PolymarketError("network", error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      throw new PolymarketError("unavailable", `POST ${request.path} answered ${response.status}`, {
        status: response.status,
        body,
      });
    }
    return body as { transactionID: string; state: string };
  },
});

const pmWorld = async (
  feed: PmFeed,
  options: {
    builder?: boolean;
    openStore?: () => Promise<EngineStore>;
  } = {},
) => {
  const calls: Call[] = [];
  const builderSigns: Array<{ method: string; path: string; body: string }> = [];
  const typedData: string[] = [];
  const timers = manualTimer(Date.now());
  const scriptedFetch = makeFetch(feed, calls, () => timers.time);
  const w = await world(0, {
    hyperliquid: false,
    timers,
    fetch: scriptedFetch,
    wrapRequests: (requests) => ({
      checkpoint: requests.checkpoint,
      prepare: async (input, ...rest) => {
        if (input.method === "evm-sign" && input.request.kind === "evm.typed-data") {
          typedData.push(input.request.typedData);
        }
        return requests.prepare(input, ...rest);
      },
      outcome: async (id) => requests.outcome(id),
      reject: (id) => requests.reject(id),
    }),
    polymarket:
      options.builder === false ? {} : { builder: builderFor(builderSigns, () => scriptedFetch) },
    /* The chain read mirrors the relayer feed — locate refuses a target they disagree on. */
    polyCode: pmChainCode((a, t) => feed.deployed?.(a, t) ?? false, SIGNER),
    ...(options.openStore === undefined ? {} : { openStore: options.openStore }),
  });
  /* The batch nonce and funding balances are chain facts now (design invariant 4) — the
     relayer's `/nonce` answer is never read; `feed.nonce` drives the chain `nonce()` answer so the
     tests' existing feed values keep their meaning. */
  w.poly.call = (_to, data) => {
    if (data.startsWith("0xaffed0e0")) {
      return `0x${BigInt(feed.nonce ?? "0")
        .toString(16)
        .padStart(64, "0")}`;
    }
    if (data.startsWith("0x70a08231")) {
      return `0x${1_000_000_000_000n.toString(16).padStart(64, "0")}`;
    }
    return undefined;
  };
  /* No `{...w}` — the world's `provider` getter throws for hyperliquid-less worlds. */
  return {
    wallet: w.wallet,
    poly: w.poly,
    walletId: w.walletId,
    pm: w.pm,
    apps: w.apps,
    destroy: w.destroy,
    requests: w.requests,
    posted: w.posted,
    timers: w.timers,
    hl: w.hl,
    store: w.store,
    session: w.session,
    credentials: w.credentials,
    group: w.group,
    warns: w.warns,
    state: w.state,
    pmState: w.pmState,
    approve: w.approve,
    calls,
    typedData,
    builderSigns,
    feed,
  };
};

type PmWorld = Awaited<ReturnType<typeof pmWorld>>;

const deployBeacon = (w: PmWorld): void => {
  w.feed.deployed = (address, type) =>
    type === "WALLET" && address.toLowerCase() === WALLETS.beacon.toLowerCase();
};

const importCreds = async (w: PmWorld): Promise<void> => {
  await w.credentials.put(w.group, { owner: SIGNER, ...API });
};

const deleteCreds = async (w: PmWorld): Promise<void> => {
  await w.credentials.delete(w.group).catch(() => undefined);
};

/** The display of a pending request — the kernel's described content, never a blind payload. */
const contentOf = (w: PmWorld, id: string): PolymarketContent => {
  const pending = w.requests.getState().requests[id];
  expect(pending).toBeDefined();
  const intent = pending?.display as DisplayIntent | undefined;
  expect(intent?.blind).toBeUndefined();
  const content = (intent?.message as { readonly polymarket?: PolymarketContent } | undefined)
    ?.polymarket;
  expect(content).toBeDefined();
  if (content === undefined) {
    throw new Error("the request was not kernel-described as polymarket");
  }
  return content;
};

/** Wait for the flow to publish a pending request and return its id. */
const pendingId = async (w: PmWorld): Promise<string> => {
  await until(() => w.pmState()?.requestId !== undefined);
  return w.pmState()?.requestId ?? "";
};

const submits = (w: PmWorld): ReadonlyArray<Call> =>
  w.calls.filter((c) => c.url.origin === RELAYER_HOST && c.url.pathname === "/submit");

const clobCalls = (w: PmWorld, prefix: string): ReadonlyArray<Call> =>
  w.calls.filter((c) => c.url.origin === CLOB_HOST && c.url.pathname.startsWith(prefix));

/** The persisted apps record — writes are fire-and-forget, so poll until it lands. */
const record = async (w: PmWorld): Promise<Record<string, unknown>> => {
  const key = `${w.walletId}/${w.group.groupIndex}/polymarket`;
  for (let i = 0; i < 100; i++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- persistence is asynchronous.
    const raw = await w.store.collection("apps").get(key);
    if (raw !== undefined) {
      return JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- persistence is asynchronous.
    await tick();
  }
  return {};
};

const requirePm = (w: PmWorld): PolymarketProvider => {
  const { pm } = w;
  if (pm === undefined) {
    throw new Error("world has no polymarket api");
  }
  return pm;
};

describe("polymarket enable — happy path", () => {
  it("deploys, derives credentials, batches approvals and verifies — all described", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");

    /* The credentials request is a described ClobAuth — the kernel recognized it. */
    const authId = await pendingId(w);
    expect(contentOf(w, authId)).toMatchObject({ kind: "auth", address: SIGNER });
    await w.approve(authId);

    /* The approvals request is a described Batch over the deposit wallet. */
    await until(() => w.pmState()?.step === "approvals" && w.pmState()?.requestId !== undefined);
    const batchId = w.pmState()?.requestId ?? "";
    const batch = contentOf(w, batchId);
    expect(batch).toMatchObject({ kind: "batch", wallet: WALLETS.beacon });
    if (batch.kind !== "batch") {
      throw new Error("expected a batch");
    }
    expect(batch.calls).toHaveLength(8);
    await w.approve(batchId);

    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await flow;
    expect(w.pmState()).toMatchObject({
      status: "enabled",
      account: { wallet: WALLETS.beacon, kind: "deposit-wallet", deployed: true },
    });

    /* The two documents the requests carried. */
    const docs = w.typedData.map(
      (d) =>
        JSON.parse(d) as {
          primaryType: string;
          domain: Record<string, unknown>;
          message: Record<string, unknown>;
        },
    );
    expect(docs.map((d) => d.primaryType)).toStrictEqual(["ClobAuth", "Batch"]);
    const [authDoc, batchDoc] = docs;
    expect(authDoc?.domain).toMatchObject({ name: "ClobAuthDomain", version: "1", chainId: 137 });
    expect(authDoc?.message).toMatchObject({ address: SIGNER, nonce: 0 });
    expect(batchDoc?.domain).toMatchObject({
      name: "DepositWallet",
      version: "1",
      chainId: 137,
      verifyingContract: WALLETS.beacon,
    });
    /* The decoded calls are exactly the fixed table — token target, spender, calldata. */
    const calls = (batchDoc?.message["calls"] ?? []) as Array<{
      target: string;
      value: number;
      data: string;
    }>;
    expect(calls).toHaveLength(TABLE.length);
    for (const [i, call] of calls.entries()) {
      const [token, spender] = TABLE[i] as [`0x${string}`, `0x${string}`];
      expect(call.target.toLowerCase()).toBe(token.toLowerCase());
      expect(call.value).toBe(0);
      const selector = call.data.slice(0, 10);
      const arg1 = `0x${call.data.slice(34, 74)}`;
      expect(selector).toBe(token === PUSD ? "0x095ea7b3" : "0xa22cb465");
      expect(arg1.toLowerCase()).toBe(spender.toLowerCase());
      expect(call.data.slice(74)).toBe(token === PUSD ? "f".repeat(64) : "1".padStart(64, "0"));
    }

    /* Deploy and batch submits were HMAC'd by the builder oracle over the exact bytes sent. */
    const posts = submits(w);
    expect(posts).toHaveLength(2);
    const [deployPost, batchPost] = posts;
    expect(JSON.parse(deployPost?.body ?? "{}")).toStrictEqual({
      type: "WALLET-CREATE",
      from: SIGNER,
      to: DEPOSIT_WALLET_FACTORY,
      metadata: "Deploy Deposit Wallet",
    });
    const batchBody = JSON.parse(batchPost?.body ?? "{}") as Record<string, unknown>;
    expect(batchBody["type"]).toBe("WALLET");
    expect(batchBody["from"]).toBe(SIGNER);
    expect(batchBody["nonce"]).toBe("0");
    expect((batchBody["depositWalletParams"] as Record<string, unknown>)["depositWallet"]).toBe(
      WALLETS.beacon,
    );
    for (const [i, post] of posts.entries()) {
      expect(w.builderSigns[i]?.body).toBe(post?.body);
      expect(
        Object.keys(post?.headers ?? {}).some((k) => k.toLowerCase().startsWith("poly_builder_")),
      ).toBe(false);
    }

    /* The L1 headers match clob-client-v2's createL1Headers over the same inputs. */
    const [create] = clobCalls(w, "/auth/api-key");
    const oracle = await createL1Headers(
      signerAt(0),
      137,
      0,
      Number(create?.headers["POLY_TIMESTAMP"]),
      SIGNER,
    );
    expect(create?.method).toBe("POST");
    expect(create?.headers["POLY_SIGNATURE"]).toBe(oracle.POLY_SIGNATURE);
    expect(create?.headers["POLY_ADDRESS"]).toBe(SIGNER);
    expect(create?.headers["POLY_NONCE"]).toBe("0");

    /* The verify step refreshed the allowance exactly once. */
    expect(clobCalls(w, "/balance-allowance/update")).toHaveLength(1);

    /* The apps store sealed exactly the API answer + owner; the controller record stays the
       terms flag alone. */
    const creds = await w.credentials.get(w.group);
    expect(creds).toStrictEqual({ owner: SIGNER, ...API });
    const raw = await w
      .session()
      ?.collection("apps.polymarket")
      .get(`${w.walletId}/${w.group.groupIndex}/eip155:137`);
    expect(raw).toBeDefined();
    expect(JSON.parse(new TextDecoder().decode(raw))).toStrictEqual({ owner: SIGNER, ...API });
    await expect(record(w)).resolves.toStrictEqual({ termsAcknowledged: true });
    await deleteCreds(w);
  });

  it("derives when create fails — one user signature serves both L1 requests", async () => {
    const w = await pmWorld({
      transactions: [],
      nonce: "0",
      approvals: FULL_APPROVALS,
      apiKey: { status: 400, body: { error: "Could not create api key" } },
    });
    deployBeacon(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    await w.approve(await pendingId(w));
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await flow;
    const auth = w.calls.filter(
      (c) => c.url.origin === CLOB_HOST && c.url.pathname.startsWith("/auth/"),
    );
    expect(auth.map((c) => `${c.method} ${c.url.pathname}`)).toStrictEqual([
      "POST /auth/api-key",
      "GET /auth/derive-api-key",
    ]);
    /* The derive request reuses the same signature — the user signed once. */
    expect(auth[0]?.headers["POLY_SIGNATURE"]).toBe(auth[1]?.headers["POLY_SIGNATURE"]);
    expect(submits(w)).toHaveLength(0);
    await deleteCreds(w);
  });

  it("skips every finished step — no deploy submit, no request, no auth call", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await importCreds(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await flow;
    expect(w.typedData).toHaveLength(0);
    expect(submits(w)).toHaveLength(0);
    expect(clobCalls(w, "/auth/api-key")).toHaveLength(0);
    await deleteCreds(w);
  });
});

describe("polymarket enable — failures leave a resumable state", () => {
  it.each([false, true])(
    "refuses a confirmed deployment with the wrong runtime (credentials: %s)",
    async (seeded) => {
      const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
      try {
        if (seeded) {
          await importCreds(w);
        }
        w.poly.code = (address) => (w.feed.deployed?.(address, "WALLET") ? "0x1234" : "0x");
        await w.apps.acknowledgeTerms(w.group, "polymarket");
        const stop = w.requests.store.subscribe(({ requests }) => {
          for (const request of Object.values(requests)) {
            if (request.stage === "awaiting-approval") {
              w.requests.reject(request.id);
            }
          }
        });
        await expect(w.apps.enable(w.group, "polymarket")).rejects.toMatchObject({
          category: "deployment-mismatch",
        });
        stop();
        expect(submits(w)).toHaveLength(1);
        expect(w.typedData).toHaveLength(0);
        expect(w.pmState()?.account?.deployed).toBe(false);
        await expect(requirePm(w).account.locate(w.group)).rejects.toMatchObject({
          category: "deployment-mismatch",
        });
      } finally {
        await w.destroy();
      }
    },
  );

  it("refuses a proxyAddress that is not our derivation", async () => {
    const w = await pmWorld({
      transactions: [{ state: "STATE_CONFIRMED", proxyAddress: WALLETS.uups }],
      nonce: "0",
      approvals: [],
    });
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    await expect(flow).rejects.toMatchObject({ category: "unavailable" });
    expect(w.pmState()).toMatchObject({ status: "enabling", step: "deploy-wallet" });
  });

  it.each([["STATE_FAILED"], ["STATE_INVALID"]] as const)(
    "a terminal relayer %s is rejected and stays resumable",
    async (state) => {
      const w = await pmWorld({ transactions: [{ state }], nonce: "0", approvals: [] });
      await w.apps.acknowledgeTerms(w.group, "polymarket");
      const flow = w.apps.enable(w.group, "polymarket");
      await expect(flow).rejects.toMatchObject({ category: "rejected" });
      expect(w.pmState()).toMatchObject({ status: "enabling", step: "deploy-wallet" });
    },
  );

  it("a refused credentials request is approval-rejected; the resume skips deploy", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    w.requests.reject(await pendingId(w));
    await expect(flow).rejects.toMatchObject({ category: "approval-rejected" });
    expect(w.pmState()).toMatchObject({ status: "enabling", step: "credentials" });

    const resumed = w.apps.enable(w.group, "polymarket");
    await w.approve(await pendingId(w));
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await resumed;
    expect(submits(w)).toHaveLength(0);
    await deleteCreds(w);
  });

  it("an expired credentials request is approval-rejected and resumable", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    const settled = swallow(flow);
    await pendingId(w);
    /* The request's 10-minute expiry timer is on the manual clock — pump past it. */
    await pumpUntil(w.timers, () => w.pmState()?.error !== undefined, 700);
    await settled;
    await expect(flow).rejects.toMatchObject({ category: "approval-rejected" });
    expect(w.pmState()).toMatchObject({ status: "enabling", step: "credentials" });
  });

  // @spec WE-PM-NONCE
  it("refuses enablement approvals while a lost withdrawal owns the nonce", async () => {
    const w = await pmWorld({ transactions: [], nonce: "7", approvals: [] });
    try {
      deployBeacon(w);
      await importCreds(w);
      await w.apps.acknowledgeTerms(w.group, "polymarket");
      w.feed.submit = () => {
        throw new Error("lost submit");
      };
      const pm = requirePm(w);
      const withdrawal = await pm.fund.withdraw(w.group, { amount: 1_000_000n });
      await w.approve(withdrawal.requestId);
      await expect(withdrawal.outcome).resolves.toStrictEqual({ kind: "unknown" });
      w.feed.submit = undefined;
      const enabling = w.apps.enable(w.group, "polymarket");
      void swallow(enabling);
      await until(() => w.pmState()?.requestId !== undefined || w.pmState()?.error !== undefined);
      expect(w.pmState()?.requestId).toBeUndefined();
      await expect(enabling).rejects.toMatchObject({ category: "busy" });
      expect(submits(w)).toHaveLength(1);
      await expect(pm.relay.reconcile(w.group)).resolves.toMatchObject({
        kind: "pending",
        record: { kind: "withdraw", nonce: "7" },
      });
    } finally {
      await w.destroy();
    }
  });

  it("a refused approvals request is approval-rejected; resume submits the batch once", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    deployBeacon(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    await w.approve(await pendingId(w));
    await until(() => w.pmState()?.step === "approvals" && w.pmState()?.requestId !== undefined);
    w.requests.reject(w.pmState()?.requestId ?? "");
    await expect(flow).rejects.toMatchObject({ category: "approval-rejected" });
    expect(w.pmState()).toMatchObject({ status: "enabling", step: "approvals" });
    expect(submits(w)).toHaveLength(0);

    const resumed = w.apps.enable(w.group, "polymarket");
    await w.approve(await pendingId(w));
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await resumed;
    expect(submits(w)).toHaveLength(1);
    await deleteCreds(w);
  });

  it("a 400 batch-nonce mismatch is rejected — never re-signed or re-posted in one flow", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    deployBeacon(w);
    w.feed.submit = (body) =>
      body["type"] === "WALLET"
        ? Response.json({ error: "batch nonce 0 does not match on-chain nonce 3" }, { status: 400 })
        : undefined;
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    await w.approve(await pendingId(w));
    /* `step === "approvals"` is written after the auth request id clears — the id seen here is
       the batch request, never the ended auth one. */
    await until(() => w.pmState()?.step === "approvals" && w.pmState()?.requestId !== undefined);
    await w.approve(w.pmState()?.requestId ?? "");
    await expect(flow).rejects.toMatchObject({ category: "rejected" });
    expect(w.pmState()).toMatchObject({ status: "enabling", step: "approvals" });
    expect(submits(w)).toHaveLength(1);

    /* The resume re-reads the on-chain nonce and finishes with a fresh signature. */
    w.feed.nonce = "3";
    w.feed.submit = undefined;
    const resumed = w.apps.enable(w.group, "polymarket");
    await w.approve(await pendingId(w));
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await resumed;
    expect(submits(w)).toHaveLength(2);
    const batchBody = JSON.parse(submits(w)[1]?.body ?? "{}") as Record<string, unknown>;
    expect(batchBody["nonce"]).toBe("3");
    await deleteCreds(w);
  });

  it("keeps polling past STATE_MINED until CONFIRMED", async () => {
    const w = await pmWorld({
      transactions: [
        {
          state: "STATE_MINED",
          states: ["STATE_MINED", "STATE_CONFIRMED"],
          proxyAddress: WALLETS.beacon,
        },
      ],
      nonce: "0",
      approvals: FULL_APPROVALS,
    });
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    /* The deploy poll sleeps 2 s between reads — pump the clock while the request arrives. */
    await pumpUntil(w.timers, () => w.pmState()?.requestId !== undefined, 200);
    await w.approve(w.pmState()?.requestId ?? "");
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await flow;
    /* The MINED answer was not terminal — the poll ran again and saw CONFIRMED. */
    expect(
      w.calls.filter((c) => c.url.origin === RELAYER_HOST && c.url.pathname === "/transaction"),
    ).toHaveLength(2);
    await deleteCreds(w);
  });

  it("a poll timeout is unavailable and resumable — reconcile re-reads /deployed", async () => {
    const w = await pmWorld({
      transactions: [{ state: "STATE_MINED" }],
      nonce: "0",
      approvals: [],
    });
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    const settled = swallow(flow);
    /* 60 polls × 2 s on the manual clock reaches the 120 s deadline. */
    await pumpUntil(w.timers, () => w.pmState()?.error !== undefined, 400);
    await settled;
    await expect(flow).rejects.toMatchObject({ category: "unavailable" });
    expect(w.pmState()).toMatchObject({ status: "enabling", step: "deploy-wallet" });
    expect(submits(w)).toHaveLength(1);
  });

  it("a lost submit (network failure) is never re-sent — the step stays resumable", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    w.feed.submit = () => {
      throw new Error("connection reset");
    };
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    await expect(flow).rejects.toMatchObject({ category: "network" });
    expect(submits(w)).toHaveLength(1);
    expect(w.pmState()).toMatchObject({ status: "enabling" });
  });

  it("create and derive both failing is unavailable and resumable at credentials", async () => {
    const w = await pmWorld({
      transactions: [],
      nonce: "0",
      approvals: FULL_APPROVALS,
      apiKey: { status: 500, body: { error: "exploded" } },
      deriveApiKey: { status: 500, body: { error: "exploded" } },
    });
    deployBeacon(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    await w.approve(await pendingId(w));
    await expect(flow).rejects.toMatchObject({ category: "unavailable" });
    expect(w.pmState()).toMatchObject({ status: "enabling", step: "credentials" });
  });

  it("refuses unacknowledged terms before any relayer request", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    await expect(w.apps.enable(w.group, "polymarket")).rejects.toMatchObject({
      category: "invalid-input",
    });
    expect(w.calls.filter((c) => c.url.origin === RELAYER_HOST)).toHaveLength(0);
  });

  it("requires the builder at deploy and at approvals — before any submission", async () => {
    const atDeploy = await pmWorld(
      { transactions: [], nonce: "0", approvals: [] },
      { builder: false },
    );
    await atDeploy.apps.acknowledgeTerms(atDeploy.group, "polymarket");
    await expect(atDeploy.apps.enable(atDeploy.group, "polymarket")).rejects.toMatchObject({
      category: "builder-required",
    });
    expect(submits(atDeploy)).toHaveLength(0);

    const atApprovals = await pmWorld(
      { transactions: [], nonce: "0", approvals: [] },
      { builder: false },
    );
    deployBeacon(atApprovals);
    await importCreds(atApprovals);
    await atApprovals.apps.acknowledgeTerms(atApprovals.group, "polymarket");
    const flow = atApprovals.apps.enable(atApprovals.group, "polymarket");
    await expect(flow).rejects.toMatchObject({ category: "builder-required" });
    /* No nonce read, no /submit, no approval request was opened for the batch. */
    expect(
      atApprovals.calls.filter((c) => c.url.pathname === "/nonce" || c.url.pathname === "/submit"),
    ).toHaveLength(0);
    expect(Object.keys(atApprovals.requests.getState().requests)).toHaveLength(0);
    await deleteCreds(atApprovals);
  });
});

describe("polymarket reconcile — facts only, never a request", () => {
  it("maps locate/credentials/approvals facts to the right status", async () => {
    /* Safe only → needs-migration with the Safe account. */
    const safe = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    safe.feed.deployed = (address, type) =>
      type === "SAFE" && address.toLowerCase() === WALLETS.safe.toLowerCase();
    await safe.apps.reconcile(safe.group);
    await until(() => safe.pmState()?.status === "needs-migration");
    expect(safe.pmState()).toMatchObject({
      status: "needs-migration",
      account: { wallet: WALLETS.safe, kind: "safe", deployed: true },
    });

    /* Deployed beacon, no creds → disabled with the located account. */
    const noCreds = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    deployBeacon(noCreds);
    await noCreds.apps.reconcile(noCreds.group);
    await until(() => noCreds.pmState()?.status === "disabled");
    expect(noCreds.pmState()?.account).toMatchObject({
      wallet: WALLETS.beacon,
      kind: "deposit-wallet",
      deployed: true,
    });

    /* Creds + deployed + partial approvals → enabling at approvals, no request opened. */
    const partial = await pmWorld({
      transactions: [],
      nonce: "0",
      approvals: FULL_APPROVALS.slice(0, 5),
    });
    deployBeacon(partial);
    await importCreds(partial);
    await partial.apps.reconcile(partial.group);
    await until(() => partial.pmState()?.status === "enabling");
    expect(partial.pmState()).toMatchObject({ status: "enabling", step: "approvals" });
    expect(partial.pmState()?.requestId).toBeUndefined();
    expect(Object.keys(partial.requests.getState().requests)).toHaveLength(0);

    /* All facts complete → enabled. */
    const done = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(done);
    await importCreds(done);
    await done.apps.reconcile(done.group);
    await until(() => done.pmState()?.status === "enabled");
    await Promise.all([partial, done].map(async (w) => deleteCreds(w)));
  });

  it("a deployed deposit wallet alongside a Safe records legacySafe", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    w.feed.deployed = (address, type) =>
      address.toLowerCase() === (type === "SAFE" ? WALLETS.safe : WALLETS.beacon).toLowerCase();
    await importCreds(w);
    await w.apps.reconcile(w.group);
    await until(() => w.pmState()?.status === "enabled");
    expect(w.pmState()?.account).toMatchObject({
      wallet: WALLETS.beacon,
      kind: "deposit-wallet",
      legacySafe: WALLETS.safe,
    });
    await deleteCreds(w);
  });
});

describe("polymarket enable — gates and controller integration", () => {
  it.each(["available", "close-only"] as const)(
    "eligibility %s can enable — close-only users need credentials to sell",
    async (availability) => {
      const w = await pmWorld({
        transactions: [],
        nonce: "0",
        approvals: FULL_APPROVALS,
        eligibility: () => ({
          country: "CU",
          region: null,
          apps: { hyperliquid: "blocked", polymarket: availability },
        }),
      });
      deployBeacon(w);
      await w.apps.acknowledgeTerms(w.group, "polymarket");
      const flow = w.apps.enable(w.group, "polymarket");
      await w.approve(await pendingId(w));
      await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
      await flow;
      expect(w.pmState()?.status).toBe("enabled");
      await deleteCreds(w);
    },
  );

  it("a blocked jurisdiction cannot enable — PolymarketError('blocked')", async () => {
    const w = await pmWorld({
      transactions: [],
      nonce: "0",
      approvals: [],
      eligibility: () => ({
        country: "KP",
        region: null,
        apps: { hyperliquid: "blocked", polymarket: "blocked" },
      }),
    });
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    await expect(w.apps.enable(w.group, "polymarket")).rejects.toMatchObject({
      category: "blocked",
    });
  });

  it("an eligibility error fails closed — PolymarketError('blocked')", async () => {
    const w = await pmWorld({
      transactions: [],
      nonce: "0",
      approvals: [],
      eligibility: () => {
        throw new Error("gateway down");
      },
    });
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    await expect(w.apps.enable(w.group, "polymarket")).rejects.toMatchObject({
      category: "blocked",
    });
  });

  it("controller failures are the app's own error type", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const first = w.apps.enable(w.group, "polymarket");
    const authId = await pendingId(w);
    const busy = w.apps.enable(w.group, "polymarket");
    await expect(busy).rejects.toBeInstanceOf(PolymarketError);
    await expect(busy).rejects.toMatchObject({ category: "busy" });
    w.requests.reject(authId);
    await swallow(first);
  });

  it("the persisted record reloads under its own app key after a restart", async () => {
    const openStore = restartableStore();
    const w1 = await pmWorld({ transactions: [], nonce: "0", approvals: [] }, { openStore });
    await w1.apps.acknowledgeTerms(w1.group, "polymarket");
    await until(() => w1.pmState()?.termsAcknowledged === true);
    /* A fresh controller over the same store must find the polymarket record — the record key
       is checked against the registered ids, not a hard-coded app name. */
    const w2 = await pmWorld({ transactions: [], nonce: "0", approvals: [] }, { openStore });
    await until(() => w2.pmState()?.termsAcknowledged === true);
    expect(w2.pmState()?.termsAcknowledged).toBe(true);
  });

  it("renew is refused — Polymarket credentials do not expire", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    await expect(w.apps.renew(w.group, "polymarket")).rejects.toMatchObject({
      category: "invalid-input",
    });
  });

  it("has no approveBuilder — Polymarket has no builder fee approval", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    /* Neither the generic controller nor the Polymarket api exposes it — the relayer's builder
       is the host's signer, never a user approval. */
    expect("approveBuilder" in w.apps).toBe(false);
    expect("approveBuilder" in requirePm(w)).toBe(false);
    await w.destroy();
  });

  it("cancel rejects the open request and lands on the reconciled state", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    const settled = swallow(flow);
    await pendingId(w);
    await w.apps.cancel(w.group, "polymarket");
    await settled;
    await expect(flow).rejects.toMatchObject({ category: "approval-rejected" });
    /* No credentials were imported — reconcile's answer is disabled. */
    await until(() => w.pmState()?.status === "disabled");
    expect(w.pmState()?.status).toBe("disabled");
  });
});

describe("polymarket disable", () => {
  const enabled = async (): Promise<PmWorld> => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await importCreds(w);
    return w;
  };

  it("revoke retires local credentials and authenticates DELETE /auth/api-key", async () => {
    const w = await enabled();
    await w.apps.disable(w.group, "polymarket", { revoke: true });
    await until(() => w.pmState()?.status === "disabled");
    const revoked = w.calls.find(
      (c) => c.method === "DELETE" && c.url.pathname === "/auth/api-key",
    );
    /* An L2 request — the engine-signed headers identify the group's api key. */
    expect(revoked?.headers["POLY_API_KEY"]).toBe(API.apiKey);
    expect(revoked?.headers["POLY_SIGNATURE"]).toBeDefined();
    await expect(w.credentials.get(w.group)).resolves.toBeUndefined();
  });

  // @spec WE-PM-REVOKE
  it.each([
    { status: 500, body: { error: "exploded" } },
    { status: 401, body: { error: "bad timestamp" } },
    { status: 404, body: { error: "route missing" } },
    { status: 200, body: "not deleted" },
  ])("an unconfirmed DELETE ($status) still disables and reports the key", async (answer) => {
    const w = await enabled();
    w.feed.apiKeyDelete = answer;
    await expect(w.apps.disable(w.group, "polymarket", { revoke: true })).rejects.toMatchObject({
      category: "incomplete-revocation",
      remaining: { apiKey: true, approvals: [] },
    });
    expect(w.pmState()).toMatchObject({
      status: "disabled",
      step: "revoke",
      error: { category: "incomplete-revocation" },
    });
    await expect(w.credentials.get(w.group)).resolves.toBeUndefined();
  });

  // @spec WE-PM-REVOKE
  it("reports only the unreadable approval without requesting a blind revoke", async () => {
    const w = await enabled();
    const badOperator = CTF_EXCHANGE_V2.slice(2).toLowerCase();
    w.poly.call = (_to, data) =>
      data.startsWith("0xe985e9c5") && data.toLowerCase().endsWith(badOperator) ? "0x" : undefined;
    await expect(w.apps.disable(w.group, "polymarket", { revoke: true })).rejects.toMatchObject({
      category: "incomplete-revocation",
      remaining: {
        apiKey: false,
        approvals: [{ kind: "operator", token: CONDITIONAL_TOKENS, spender: CTF_EXCHANGE_V2 }],
      },
    });
    expect(w.pmState()?.requestId).toBeUndefined();
    expect(submits(w)).toHaveLength(0);
    await w.destroy();
  });

  // @spec WE-PM-REVOKE
  it.each(["local only", "marker write failure"])(
    "requires proof of key removal after %s",
    async (mode) => {
      const open = restartableStore();
      let full = true;
      const openStore = async () => {
        const store = await open();
        return {
          ...store,
          collection: (name: string) => {
            const table = store.collection(name);
            return {
              ...table,
              compareExchange: async (
                key: string,
                expected: Uint8Array | undefined,
                next: Uint8Array | undefined,
              ) => {
                if (full && key.endsWith("/eip155:137")) {
                  throw new Error("store full");
                }
                return table.compareExchange(key, expected, next);
              },
              put: async (key: string, value: Uint8Array) => {
                if (key.endsWith("/revoke")) {
                  throw new Error("store full");
                }
                await table.put(key, value);
              },
            };
          },
        };
      };
      const w = await pmWorld(
        { transactions: [], nonce: "0", approvals: FULL_APPROVALS },
        { openStore },
      );
      deployBeacon(w);
      await importCreds(w);
      w.feed.apiKeyDelete = { status: 500, body: { error: "service unavailable" } };
      const revoke = mode === "marker write failure";
      await expect(w.apps.disable(w.group, "polymarket", { revoke })).rejects.toThrow("store full");
      await expect(w.credentials.get(w.group)).resolves.toBeDefined();
      expect(clobCalls(w, "/auth/api-key")).toHaveLength(0);
      full = false;
      await swallow(w.apps.disable(w.group, "polymarket", { revoke }));
      await expect(w.credentials.get(w.group)).resolves.toBeUndefined();
      w.feed.apiKeyDelete = { status: 200, body: "OK" };
      let finished = false;
      const retry = w.apps.disable(w.group, "polymarket", { revoke: true }).finally(() => {
        finished = true;
      });
      await until(() => finished || w.pmState()?.requestId !== undefined);
      expect(finished).toBe(false);
      await w.approve(await pendingId(w));
      await retry;
      expect(clobCalls(w, "/auth/derive-api-key")).toHaveLength(1);
      expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(
        1 + Number(revoke),
      );
      await w.destroy();
    },
  );

  // @spec WE-PM-REVOKE
  it("restarts after confirmed key deletion without reviving credentials or clearing a replacement", async () => {
    const open = restartableStore();
    const openStore = async () => {
      const store = await open();
      return {
        ...store,
        collection: (name: string) => {
          const table = store.collection(name);
          return {
            ...table,
            delete: async (key: string) => {
              if (key.endsWith("/eip155:137")) {
                throw new Error("interrupted before deletion");
              }
              await table.delete(key);
            },
          };
        },
      };
    };
    const feed = { transactions: [], nonce: "0", approvals: FULL_APPROVALS };
    const w = await pmWorld(feed, { openStore, builder: false });
    deployBeacon(w);
    await importCreds(w);
    const active = () => `0x${"0".repeat(63)}1`;
    w.poly.call = active;
    await swallow(w.apps.disable(w.group, "polymarket", { revoke: true }));
    expect(clobCalls(w, "/auth/api-key")).toHaveLength(1);
    await w.destroy();
    const next = await pmWorld(feed, { openStore: open, builder: false });
    next.poly.call = active;
    await next.apps.reconcile(next.group);
    expect(next.pmState()).toMatchObject({ status: "disabled", step: "revoke" });
    await expect(next.credentials.get(next.group)).resolves.toBeUndefined();
    await expect(
      next.apps.disable(next.group, "polymarket", { revoke: true }),
    ).rejects.toMatchObject({ remaining: { apiKey: false } });
    expect(clobCalls(next, "/auth/api-key")).toHaveLength(0);
    await importCreds(next);
    await next.apps.reconcile(next.group);
    expect(next.pmState()?.status).toBe("enabled");
    await expect(next.credentials.get(next.group)).resolves.toBeDefined();
    await next.destroy();
  });

  it("revoke: false deletes only the apps record", async () => {
    const w = await enabled();
    await w.apps.disable(w.group, "polymarket", { revoke: false });
    await until(() => w.pmState()?.status === "disabled");
    expect(w.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    await expect(w.credentials.get(w.group)).resolves.toBeUndefined();
  });
});

describe("credential records", () => {
  it("a locked vault fails every L2 read, place and cancel unlock-required with zero calls", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await importCreds(w);
    const { pm } = w;
    if (pm === undefined) {
      throw new Error("the world has no polymarket provider");
    }
    await w.wallet.vault.lock();
    /* The lock event closes the session store — the apps state reports locked first. */
    await until(() => w.apps.getState().locked);
    const calls = w.calls.length;
    await expect(pm.account.openOrders(w.group, {})).rejects.toMatchObject({
      category: "unlock-required",
    });
    await expect(
      pm.trade.place(w.group, {
        kind: "limit",
        assetId: "1",
        side: "BUY",
        price: "0.5",
        size: "1",
        orderType: "GTC",
      }),
    ).rejects.toMatchObject({ category: "unlock-required" });
    await expect(pm.trade.cancel(w.group, `0x${"cd".repeat(32)}`)).rejects.toMatchObject({
      category: "unlock-required",
    });
    expect(w.calls).toHaveLength(calls);
    await w.wallet.vault.unlock(VERIFY);
  });

  it("the lock snapshot itself fails L2 — no credential read slips in before the transition", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await importCreds(w);
    await w.apps.reconcile(w.group);
    await until(() => w.pmState()?.status === "enabled");
    const { pm } = w;
    if (pm === undefined) {
      throw new Error("the world has no polymarket provider");
    }
    /* The snapshot flips to locked inside `vault.lock`'s notify pass, while the apps
       transition that closes the session store is still queued — an L2 read issued right
       there must already fail closed through the app's own credential store. */
    let l2: Promise<unknown> | undefined;
    const unsubscribe = w.wallet.subscribe(() => {
      if (w.wallet.getSnapshot().vault.status !== "unlocked" && l2 === undefined) {
        l2 = pm.account.openOrders(w.group, {});
      }
    });
    const calls = w.calls.length;
    await w.wallet.vault.lock();
    unsubscribe();
    expect(l2).toBeDefined();
    await expect(l2).rejects.toBeInstanceOf(PolymarketError);
    await expect(l2).rejects.toMatchObject({ category: "unlock-required" });
    expect(w.calls.slice(calls).filter((c) => c.url.origin === CLOB_HOST)).toHaveLength(0);
    await w.wallet.vault.unlock(VERIFY);
  });

  it("a deleted wallet's credential records are pruned on the wallet event", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await importCreds(w);
    /* A second wallet joins, gets a record, and is deleted — the wallet event prunes its row. */
    const second = await w.wallet.wallets.importMnemonic({
      mnemonic: "legal winner thank year wave sausage worth useful legal winner thank yellow",
    });
    const foreign: AppGroup = { walletId: second.walletId, groupIndex: 0 };
    await w.credentials.put(foreign, { owner: SIGNER, ...API });
    await w.wallet.wallets.delete(second.walletId, VERIFY);
    for (let i = 0; i < 100; i++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the prune runs on the wallet event.
      if ((await w.credentials.get(foreign)) === undefined) {
        break;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the prune runs on the wallet event.
      await tick();
    }
    await expect(w.credentials.get(foreign)).resolves.toBeUndefined();
    /* The live wallet's record survives. */
    await expect(w.credentials.get(w.group)).resolves.toStrictEqual({ owner: SIGNER, ...API });
    await deleteCreds(w);
  });
});

describe("secret hygiene", () => {
  it("credentials stay out of state, logs and errors across enable, place, cancel and disable", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    const { pm } = w;
    if (pm === undefined) {
      throw new Error("the world has no polymarket provider");
    }
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const flow = w.apps.enable(w.group, "polymarket");
    /* FULL_APPROVALS leaves no batch — the ClobAuth is the flow's only request. */
    await w.approve(await pendingId(w));
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await flow;

    const placed = await pm.trade.place(w.group, {
      kind: "limit",
      assetId: "1",
      side: "SELL",
      price: "0.55",
      size: "10",
      orderType: "GTC",
    });
    w.feed.orderId = placed.orderId;
    await w.approve(placed.requestId);
    await placed.outcome;
    await pm.trade.cancel(w.group, placed.orderId);
    await w.apps.disable(w.group, "polymarket", { revoke: true });
    await until(() => w.pmState()?.status === "disabled");

    /* The apiKey and passphrase ride L2 headers legitimately — the secret never does. */
    const haystack = JSON.stringify(w.apps.getState()) + w.warns.join("\n");
    expect(haystack).not.toContain(API.secret);
    expect(haystack).not.toContain(API.passphrase);
    for (const call of w.calls) {
      expect(call.body ?? "").not.toContain(API.secret);
      expect(JSON.stringify(call.headers)).not.toContain(API.secret);
    }
  });

  it("a hostile error body echoing the credentials is scrubbed from error, state and logs", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
    deployBeacon(w);
    await importCreds(w);
    /* The revoke answer reflects all three credential fields back inside its error body. */
    w.feed.apiKeyDelete = {
      status: 500,
      body: { error: API.apiKey, detail: API.secret, hint: API.passphrase },
    };
    await expect(w.apps.disable(w.group, "polymarket", { revoke: true })).rejects.toMatchObject({
      category: "incomplete-revocation",
      remaining: { apiKey: true, approvals: [] },
    });
    expect(w.pmState()?.status).toBe("disabled");
    const haystack =
      JSON.stringify(w.pmState()?.error ?? {}) +
      JSON.stringify(w.apps.getState()) +
      w.warns.join("\n");
    for (const value of [API.apiKey, API.secret, API.passphrase]) {
      expect(haystack).not.toContain(value);
    }
    await expect(w.credentials.get(w.group)).resolves.toBeUndefined();
  });
});

describe("app-sourced request origins", () => {
  const PM_ORIGIN = { kind: "app", id: "polymarket" };

  it("enable, order, deposit and withdraw requests are attributed to the polymarket app", async () => {
    const w = await pmWorld({ transactions: [], nonce: "0", approvals: [] });
    deployBeacon(w);
    const { pm } = w;
    if (pm === undefined) {
      throw new Error("the world has no polymarket provider");
    }
    await w.apps.acknowledgeTerms(w.group, "polymarket");

    /* The enable flow opens two requests — the ClobAuth credential and the approvals Batch. */
    const flow = w.apps.enable(w.group, "polymarket");
    const authId = await pendingId(w);
    expect(w.requests.getState().requests[authId]?.origin).toStrictEqual(PM_ORIGIN);
    await w.approve(authId);
    await until(() => w.pmState()?.step === "approvals" && w.pmState()?.requestId !== undefined);
    const batchId = w.pmState()?.requestId ?? "";
    expect(w.requests.getState().requests[batchId]?.origin).toStrictEqual(PM_ORIGIN);
    await w.approve(batchId);
    await pumpUntil(w.timers, () => w.pmState()?.status === "enabled", 200);
    await flow;

    /* The sign log persists the app origin with each approved request. */
    const signLog = await w.requests.signLog();
    expect(signLog.find((e) => e.id === authId)?.origin).toStrictEqual(PM_ORIGIN);
    expect(signLog.find((e) => e.id === batchId)?.origin).toStrictEqual(PM_ORIGIN);

    /* An order opens one evm-sign request stamped the same. */
    const placed = await pm.trade.place(w.group, {
      kind: "limit",
      assetId: "1",
      side: "SELL",
      price: "0.55",
      size: "10",
      orderType: "GTC",
    });
    w.feed.orderId = placed.orderId;
    expect(w.requests.getState().requests[placed.requestId]?.origin).toStrictEqual(PM_ORIGIN);
    await w.approve(placed.requestId);
    await placed.outcome;

    /* The deposit is a described pUSD send; the withdraw a relayer Batch — both app-stamped. */
    const deposited = await pm.fund.deposit(w.group, { amount: 2_500_000n, fee: "normal" });
    if (deposited.kind !== "deposit") {
      throw new Error("expected a direct deposit");
    }
    expect(w.requests.getState().requests[deposited.deposit.requestId]?.origin).toStrictEqual(
      PM_ORIGIN,
    );
    void deposited.deposit.outcome.catch(() => undefined);

    const withdraw = await pm.fund.withdraw(w.group, { amount: 3_000_000n });
    expect(w.requests.getState().requests[withdraw.requestId]?.origin).toStrictEqual(PM_ORIGIN);
    await w.approve(withdraw.requestId);
    let settled: string | undefined;
    void withdraw.outcome.then((o) => {
      settled = o.kind;
      return undefined;
    });
    await pumpUntil(w.timers, () => settled !== undefined, 200);
    await expect(withdraw.outcome).resolves.toStrictEqual({ kind: "ok" });
    const after = await w.requests.signLog();
    expect(after.find((e) => e.id === withdraw.requestId)?.origin).toStrictEqual(PM_ORIGIN);
    await w.destroy();
  }, 30000);
});

// @spec WE-PM-REVOKE
it("verifies_full_revocation_on_disable", async () => {
  const zero = `0x${"0".repeat(64)}`;
  const one = `0x${"0".repeat(63)}1`;
  const setupOnChain = (
    w: PmWorld,
    active: { allowance: Set<string>; operator: Set<string> },
    autoClear = true,
  ) => {
    const key = (token: string, spender: string) =>
      `${token.toLowerCase()}/${spender.toLowerCase()}`;
    const baseSubmit = w.feed.submit;
    w.feed.submit = (body) => {
      const override = baseSubmit?.(body);
      if (override === undefined && autoClear && body["type"] === "WALLET") {
        active.allowance.clear();
        active.operator.clear();
      }
      return override;
    };
    w.poly.call = (to, data) => {
      if (data.startsWith("0xaffed0e0")) {
        return `0x${BigInt(w.feed.nonce ?? "0")
          .toString(16)
          .padStart(64, "0")}`;
      }
      if (data.startsWith("0xdd62ed3e")) {
        const spender = `0x${data.slice(98, 138)}`;
        return active.allowance.has(key(to, spender)) ? one : zero;
      }
      if (data.startsWith("0xe985e9c5")) {
        const operator = `0x${data.slice(98, 138)}`;
        return active.operator.has(key(to, operator)) ? one : zero;
      }
      return undefined;
    };
  };

  // 1. Happy path: CLOB key + ERC-20 allowance + ERC-1155 operator all revoked and verified.
  const w1 = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
  deployBeacon(w1);
  await importCreds(w1);
  const active1 = {
    allowance: new Set([`${PUSD.toLowerCase()}/${CTF_EXCHANGE_V3.toLowerCase()}`]),
    operator: new Set([`${CONDITIONAL_TOKENS.toLowerCase()}/${CTF_EXCHANGE_V2.toLowerCase()}`]),
  };
  setupOnChain(w1, active1, true);
  const dis1 = w1.apps.disable(w1.group, "polymarket", { revoke: true });
  await until(() => w1.pmState()?.requestId !== undefined);
  await w1.approve(w1.pmState()?.requestId ?? "");
  await pumpUntil(
    w1.timers,
    () => w1.pmState()?.step === undefined && w1.pmState()?.status === "disabled",
    200,
  );
  await dis1;
  expect(w1.pmState()).toMatchObject({ status: "disabled" });
  expect(w1.pmState()?.step).toBeUndefined();
  expect(w1.pmState()?.error).toBeUndefined();
  await expect(w1.credentials.get(w1.group)).resolves.toBeUndefined();
  const batchCall = JSON.parse(submits(w1)[0]?.body ?? "{}") as {
    depositWalletParams?: { calls: Array<{ target: string; data: string }> };
  };
  expect(batchCall.depositWalletParams?.calls).toHaveLength(2);
  expect(batchCall.depositWalletParams?.calls[0]?.data.startsWith("0x095ea7b3")).toBe(true);
  expect(batchCall.depositWalletParams?.calls[0]?.data.endsWith("0".repeat(64))).toBe(true);
  expect(batchCall.depositWalletParams?.calls[1]?.data.startsWith("0xa22cb465")).toBe(true);
  expect(batchCall.depositWalletParams?.calls[1]?.data.endsWith("0".repeat(64))).toBe(true);
  await w1.destroy();

  // 2. Partial failure: CLOB API key deleted, operator approval still active on-chain.
  const w2 = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
  deployBeacon(w2);
  await importCreds(w2);
  const active2 = {
    allowance: new Set<string>(),
    operator: new Set([`${CONDITIONAL_TOKENS.toLowerCase()}/${CTF_EXCHANGE_V2.toLowerCase()}`]),
  };
  setupOnChain(w2, active2, false);
  const dis2 = w2.apps.disable(w2.group, "polymarket", { revoke: true });
  void dis2.catch(() => undefined);
  await until(() => w2.pmState()?.requestId !== undefined);
  await w2.approve(w2.pmState()?.requestId ?? "");
  await pumpUntil(w2.timers, () => w2.pmState()?.error !== undefined, 200);
  await expect(dis2).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: {
      apiKey: false,
      approvals: [
        {
          kind: "operator",
          token: CONDITIONAL_TOKENS,
          spender: CTF_EXCHANGE_V2,
        },
      ],
    },
  });
  expect(w2.pmState()).toMatchObject({
    status: "disabled",
    step: "revoke",
    error: { category: "incomplete-revocation" },
  });
  await expect(w2.credentials.get(w2.group)).resolves.toBeUndefined();

  // Reconcile and lock/unlock must preserve step: "revoke" while on-chain approval remains.
  await w2.apps.reconcile(w2.group);
  expect(w2.pmState()).toMatchObject({ status: "disabled", step: "revoke" });
  await w2.wallet.vault.lock();
  await until(() => w2.apps.getState().locked);
  await w2.wallet.vault.unlock(VERIFY);
  await until(() => !w2.apps.getState().locked && w2.pmState()?.account !== undefined);
  expect(w2.pmState()).toMatchObject({ status: "disabled", step: "revoke" });

  // Retry once on-chain approval clears: skips derive/DELETE /auth/api-key and finishes cleanly,
  // preserving confirmed key-retirement evidence ("revoked") without credentials.
  const deletesBefore = clobCalls(w2, "/auth/api-key").filter((c) => c.method === "DELETE").length;
  const derivesBefore = clobCalls(w2, "/auth/derive-api-key").length;
  active2.operator.clear();
  await w2.apps.disable(w2.group, "polymarket", { revoke: true });
  expect(clobCalls(w2, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(
    deletesBefore,
  );
  expect(clobCalls(w2, "/auth/derive-api-key")).toHaveLength(derivesBefore);
  expect(w2.pmState()?.step).toBeUndefined();
  expect(w2.pmState()?.error).toBeUndefined();
  const w2Marker = await w2
    .session()
    ?.collection("apps.polymarket")
    .get(`${w2.group.walletId}/${w2.group.groupIndex}/eip155:137`);
  expect(w2Marker).toBeDefined();
  expect(JSON.parse(new TextDecoder().decode(w2Marker))).toStrictEqual({
    phase: "revoked",
    operation: expect.stringMatching(/^0x[0-9a-f]{32}$/),
  });
  await w2.destroy();

  // 3. Missing builder with active on-chain approval reports exact remaining approval.
  const w3 = await pmWorld(
    { transactions: [], nonce: "0", approvals: FULL_APPROVALS },
    { builder: false },
  );
  deployBeacon(w3);
  await importCreds(w3);
  setupOnChain(
    w3,
    {
      allowance: new Set([`${PUSD.toLowerCase()}/${CTF_EXCHANGE_V3.toLowerCase()}`]),
      operator: new Set(),
    },
    false,
  );
  await expect(w3.apps.disable(w3.group, "polymarket", { revoke: true })).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: {
      apiKey: false,
      approvals: [{ kind: "token-allowance", token: PUSD, spender: CTF_EXCHANGE_V3 }],
    },
  });
  await expect(w3.credentials.get(w3.group)).resolves.toBeUndefined();
  await w3.destroy();

  // 4. CLOB API-key revoke 500 survives reconcile & lock/unlock, re-derives in memory on retry
  //    without re-persisting credentials, scrubs echoed secrets, rejects cleanly, and clears.
  const w4 = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
  deployBeacon(w4);
  await importCreds(w4);
  setupOnChain(w4, { allowance: new Set(), operator: new Set() }, false);
  w4.feed.apiKeyDelete = { status: 500, body: { error: "exploded" } };
  await expect(w4.apps.disable(w4.group, "polymarket", { revoke: true })).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: true, approvals: [] },
  });
  expect(w4.pmState()).toMatchObject({
    status: "disabled",
    step: "revoke",
    error: { category: "incomplete-revocation" },
  });
  await expect(w4.credentials.get(w4.group)).resolves.toBeUndefined();

  // Reconcile and lock/unlock must preserve step: "revoke" because marker.apiKey is true.
  await w4.apps.reconcile(w4.group);
  expect(w4.pmState()).toMatchObject({
    status: "disabled",
    step: "revoke",
    error: { category: "incomplete-revocation" },
  });
  await w4.wallet.vault.lock();
  await until(() => w4.apps.getState().locked);
  await w4.wallet.vault.unlock(VERIFY);
  await until(() => !w4.apps.getState().locked && w4.pmState()?.account !== undefined);
  expect(w4.pmState()).toMatchObject({ status: "disabled", step: "revoke" });

  // Retry while DELETE /auth/api-key still fails with 500 echoing credentials.
  w4.feed.apiKeyDelete = {
    status: 500,
    body: { error: API.apiKey, detail: API.secret, hint: API.passphrase },
  };
  const retryFail = w4.apps.disable(w4.group, "polymarket", { revoke: true });
  void retryFail.catch(() => undefined);
  await until(() => w4.pmState()?.requestId !== undefined);
  await w4.approve(w4.pmState()?.requestId ?? "");
  await expect(retryFail).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: true, approvals: [] },
  });
  expect(clobCalls(w4, "/auth/derive-api-key")).toHaveLength(1);
  expect(clobCalls(w4, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(2);
  await expect(w4.credentials.get(w4.group)).resolves.toBeUndefined();
  const leaked =
    JSON.stringify(w4.pmState()?.error ?? {}) +
    JSON.stringify(w4.apps.getState()) +
    w4.warns.join("\n");
  for (const value of [API.apiKey, API.secret, API.passphrase]) {
    expect(leaked).not.toContain(value);
  }

  // Rejected L1 signature on retry keeps incomplete-revocation and step: "revoke".
  const retryReject = w4.apps.disable(w4.group, "polymarket", { revoke: true });
  void retryReject.catch(() => undefined);
  await until(() => w4.pmState()?.requestId !== undefined);
  w4.requests.reject(w4.pmState()?.requestId ?? "");
  await expect(retryReject).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: true, approvals: [] },
  });
  expect(w4.pmState()).toMatchObject({ status: "disabled", step: "revoke" });

  // Retry once DELETE /auth/api-key succeeds: re-derives in memory, deletes key, marks revoked.
  w4.feed.apiKeyDelete = { status: 200, body: "OK" };
  const retryOk = w4.apps.disable(w4.group, "polymarket", { revoke: true });
  await until(() => w4.pmState()?.requestId !== undefined);
  await w4.approve(w4.pmState()?.requestId ?? "");
  await retryOk;
  expect(clobCalls(w4, "/auth/derive-api-key")).toHaveLength(2);
  expect(clobCalls(w4, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(3);
  await expect(w4.credentials.get(w4.group)).resolves.toBeUndefined();
  expect(w4.pmState()?.step).toBeUndefined();
  expect(w4.pmState()?.error).toBeUndefined();
  const w4Revoked = await w4
    .session()
    ?.collection("apps.polymarket")
    .get(`${w4.group.walletId}/${w4.group.groupIndex}/eip155:137`);
  expect(w4Revoked).toBeDefined();
  expect(JSON.parse(new TextDecoder().decode(w4Revoked))).toStrictEqual({
    phase: "revoked",
    operation: expect.stringMatching(/^0x[0-9a-f]{32}$/),
  });

  // Local-only disable clears the visible step without claiming a remote revoke.
  await importCreds(w4);
  w4.feed.apiKeyDelete = { status: 500, body: { error: "down" } };
  await expect(w4.apps.disable(w4.group, "polymarket", { revoke: true })).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: true, approvals: [] },
  });
  await w4.apps.disable(w4.group, "polymarket", { revoke: false });
  expect(w4.pmState()?.step).toBeUndefined();
  expect(w4.pmState()?.error).toBeUndefined();
  const local = await w4
    .session()
    ?.collection("apps.polymarket")
    .get(`${w4.group.walletId}/${w4.group.groupIndex}/eip155:137`);
  expect(JSON.parse(new TextDecoder().decode(local))).toStrictEqual({
    phase: "local",
    operation: expect.stringMatching(/^0x[0-9a-f]{32}$/),
  });
  await w4.destroy();
});

const barrier = () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
};

const interceptCredentialCas =
  (
    open: () => Promise<EngineStore>,
    intercept: (commit: () => Promise<boolean>) => Promise<boolean>,
  ) =>
  async (): Promise<EngineStore> => {
    const store = await open();
    return {
      ...store,
      collection: (name) => {
        const table = store.collection(name);
        return {
          ...table,
          compareExchange: async (key, expected, next) => {
            const commit = async () => table.compareExchange(key, expected, next);
            return name === "apps.polymarket" && key.endsWith("/eip155:137")
              ? intercept(commit)
              : commit();
          },
        };
      },
    };
  };

const retryFullDisable = async (w: PmWorld) => {
  let done = false;
  const retry = w.apps.disable(w.group, "polymarket", { revoke: true }).finally(() => {
    done = true;
  });
  void swallow(retry);
  await until(() => done || w.pmState()?.requestId !== undefined);
  if (!done) {
    await w.approve(await pendingId(w));
  }
  await retry;
};

const deletionTimings = [
  "before commit",
  "after commit",
  "writer resumes first",
  "repeat before commit",
  "repeat after commit",
];

// @spec WE-PM-REVOKE
it.each(deletionTimings)(
  "keeps an in-flight key deletion scoped to its owner across canceled creation (%s)",
  async (timing) => {
    const open = restartableStore();
    const { wait: deleteReply, release: finishDelete } = barrier();
    const repeat = timing.startsWith("repeat");
    const confirmation = barrier();
    let writes = 0;
    const deletingStore = interceptCredentialCas(open, async (commit) => {
      writes += 1;
      // Initial retirement, then the first confirmation CAS loses to cancellation.
      if (repeat && writes === 3) {
        await confirmation.wait;
      }
      return commit();
    });
    let gate = barrier();
    let paused = false;
    const creatingStore = interceptCredentialCas(open, async (commit) => {
      if (paused) {
        return commit();
      }
      const committed = timing.endsWith("after commit") ? await commit() : undefined;
      paused = true;
      await gate.wait;
      return committed ?? commit();
    });
    const feed = { transactions: [], nonce: "0", approvals: FULL_APPROVALS };
    const a = await pmWorld({ ...feed, deleteReply }, { openStore: deletingStore, builder: false });
    const b = await pmWorld(feed, { openStore: creatingStore, builder: false });
    try {
      expect(a.group).toStrictEqual(b.group);
      for (const w of [a, b]) {
        deployBeacon(w);
        w.poly.call = () => `0x${"0".repeat(64)}`;
      }
      await importCreds(a);
      await b.apps.acknowledgeTerms(b.group, "polymarket");
      const disabling = a.apps.disable(a.group, "polymarket", { revoke: true });
      void swallow(disabling);
      await until(() => clobCalls(a, "/auth/api-key").some((c) => c.method === "DELETE"));
      const cancelCreation = async () => {
        const enabling = b.apps.enable(b.group, "polymarket");
        void swallow(enabling);
        await b.approve(await pendingId(b));
        await until(() => paused);
        await b.apps.cancel(b.group, "polymarket");
        return async () => {
          gate.release();
          await expect(enabling).rejects.toMatchObject({ stage: "invalidated" });
        };
      };
      const resume = await cancelCreation();
      const early = repeat || timing === "writer resumes first";
      if (early) {
        await resume();
      }
      finishDelete();
      if (repeat) {
        await until(() => writes === 3);
        paused = false;
        gate = barrier();
        const resumeSecond = await cancelCreation();
        await resumeSecond();
        confirmation.release();
      }
      await disabling;
      expect(a.pmState()?.step).toBeUndefined();
      if (!early) {
        await resume();
      }
      expect(b.typedData).toHaveLength(repeat ? 2 : 1);
      expect(clobCalls(b, "/auth/api-key")).toHaveLength(0);
      a.feed.deriveApiKey = { status: 404, body: { error: "not found" } };
      await retryFullDisable(a);
      expect(a.pmState()?.step).toBeUndefined();
      expect(a.typedData).toHaveLength(0);
      expect(clobCalls(a, "/auth/derive-api-key")).toHaveLength(0);
      expect(clobCalls(a, "/auth/api-key").map((c) => c.method)).toStrictEqual(["DELETE"]);
    } finally {
      finishDelete();
      confirmation.release();
      gate.release();
      await b.destroy();
      await a.destroy();
    }
  },
);

// @spec WE-PM-REVOKE
it.each(["replacement", "new revocation", "unchanged marker"])(
  "refuses to record stale deletion evidence (%s)",
  async (scenario) => {
    const open = restartableStore();
    const { wait: deleteReply, release: finishDelete } = barrier();
    let refuse = false;
    const openStore = interceptCredentialCas(open, async (commit) => {
      if (refuse) {
        refuse = false;
        return false;
      }
      return commit();
    });
    const w = await pmWorld(
      { transactions: [], nonce: "0", approvals: [], deleteReply },
      { openStore },
    );
    try {
      deployBeacon(w);
      w.poly.call = () => `0x${"0".repeat(64)}`;
      await importCreds(w);
      const disabling = w.apps.disable(w.group, "polymarket", { revoke: true });
      void swallow(disabling);
      await until(() => clobCalls(w, "/auth/api-key").some((c) => c.method === "DELETE"));
      const storage = createAppStorage("polymarket", w.session);
      if (scenario === "replacement") {
        await importCreds(w);
      } else if (scenario === "new revocation") {
        const other = {
          phase: "api-key",
          operation: `0x${"ab".repeat(16)}`,
          revision: `0x${"cd".repeat(16)}`,
        };
        await storage.put(w.group, "eip155:137", new TextEncoder().encode(JSON.stringify(other)));
      } else {
        refuse = true;
      }
      const before = await storage.get(w.group, "eip155:137");
      finishDelete();
      await expect(disabling).rejects.toMatchObject({ category: "busy" });
      const after = await storage.get(w.group, "eip155:137");
      expect(before !== undefined && sameBytes(before, after)).toBe(true);
      expect(clobCalls(w, "/auth/api-key").map((c) => c.method)).toStrictEqual(["DELETE"]);
    } finally {
      finishDelete();
      await w.destroy();
    }
  },
);

const cancelScenarios = [
  "before commit",
  "lock revoked",
  "lock approvals",
  "writer wins",
  "revoked",
  "approvals",
  "replaced before cancel",
  "replacement",
  "dispatched",
] as const;

// @spec WE-PM-REVOKE
it.each(cancelScenarios)(
  "cancels key creation without losing revocation evidence (%s)",
  async (scenario) => {
    const open = restartableStore();
    const reopen = scenario.startsWith("lock ") || scenario === "writer wins";
    let hold = false;
    let paused = false;
    let beforeFence: (() => Promise<void>) | undefined;
    const { wait: gate, release } = barrier();
    const openStore = interceptCredentialCas(open, async (commit) => {
      if (!hold) {
        const race = beforeFence;
        beforeFence = undefined;
        await race?.();
        return commit();
      }
      hold = false;
      let committed: boolean | undefined;
      if (scenario === "writer wins") {
        // Commit the delayed write just before the cancellation CAS.
        beforeFence = async () => {
          committed = await commit();
        };
      } else if (scenario !== "before commit" && !reopen) {
        committed = await commit();
      }
      paused = true;
      await gate;
      const won = committed ?? (await commit());
      if (reopen) {
        await w.wallet.vault.lock();
        await until(() => w.apps.getState().locked);
      }
      return won;
    });
    const w = await pmWorld(
      { transactions: [], nonce: "0", approvals: FULL_APPROVALS },
      { openStore, builder: false },
    );
    try {
      deployBeacon(w);
      await importCreds(w);
      await w.apps.acknowledgeTerms(w.group, "polymarket");
      let active = scenario === "approvals" || scenario === "lock approvals";
      w.poly.call = () => `0x${"0".repeat(63)}${active ? "1" : "0"}`;
      const revoke = async () => w.apps.disable(w.group, "polymarket", { revoke: true });
      await swallow(revoke());
      expect(w.pmState()?.step).toBe(active ? "revoke" : undefined);
      const dispatched = scenario === "dispatched";
      hold = !dispatched;
      w.feed.createReply = gate;
      const creates = () => clobCalls(w, "/auth/api-key").filter((c) => c.method === "POST");
      const enabling = w.apps.enable(w.group, "polymarket");
      void swallow(enabling);
      await w.approve(await pendingId(w));
      await until(() => (dispatched ? creates().length === 1 : paused));
      const replaced = scenario === "replaced before cancel" || scenario === "replacement";
      if (scenario === "replaced before cancel") {
        await importCreds(w);
      }
      await w.apps.cancel(w.group, "polymarket");
      if (scenario === "replacement") {
        await importCreds(w);
      }
      release();
      await expect(enabling).rejects.toMatchObject({ stage: "invalidated" });
      if (reopen) {
        await w.wallet.vault.unlock(VERIFY);
        await until(() => !w.apps.getState().locked && w.pmState()?.account !== undefined);
        await w.apps.reconcile(w.group);
      }
      expect(creates()).toHaveLength(Number(dispatched));
      expect(w.pmState()?.step).toBe(active ? "revoke" : undefined);
      expect(Boolean(await w.credentials.get(w.group))).toBe(replaced);
      active = false;
      if (!dispatched) {
        w.feed.deriveApiKey = { status: 404, body: { error: "not found" } };
      }
      await retryFullDisable(w);
      expect(clobCalls(w, "/auth/derive-api-key")).toHaveLength(Number(dispatched));
      expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(
        dispatched || replaced ? 2 : 1,
      );
    } finally {
      release();
      await w.destroy();
    }
  },
);

// @spec WE-PM-REVOKE
it.each(["before", "after"])(
  "invalidates retirement before key creation (disk full %s POST)",
  async (when) => {
    const open = restartableStore();
    let refuse = () => false;
    const openStore = async (): Promise<EngineStore> => {
      const store = await open();
      return {
        ...store,
        collection: (name) => {
          const table = store.collection(name);
          const check = (key: string) => {
            if (key.endsWith("/eip155:137") && refuse()) {
              throw new Error("store full");
            }
          };
          return {
            ...table,
            put: async (key, value) => {
              check(key);
              await table.put(key, value);
            },
            compareExchange: async (key, expected, next) => {
              check(key);
              return table.compareExchange(key, expected, next);
            },
          };
        },
      };
    };
    const feed = { transactions: [], nonce: "0", approvals: FULL_APPROVALS };
    const w = await pmWorld(feed, { openStore });
    deployBeacon(w);
    await importCreds(w);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    await w.apps.disable(w.group, "polymarket", { revoke: true });
    const created = () => clobCalls(w, "/auth/api-key").filter((c) => c.method === "POST");
    refuse = () => when === "before" || created().length > 0;
    const enabling = w.apps.enable(w.group, "polymarket");
    void swallow(enabling);
    await w.approve(await pendingId(w));
    await expect(enabling).rejects.toThrow("store full");
    await w.destroy();
    expect(created()).toHaveLength(Number(when === "after"));

    const next = await pmWorld(feed, { openStore: open });
    try {
      await retryFullDisable(next);
      expect(clobCalls(next, "/auth/derive-api-key")).toHaveLength(Number(when === "after"));
      expect(clobCalls(next, "/auth/api-key").map((c) => c.method)).toStrictEqual(
        when === "after" ? ["DELETE"] : [],
      );
    } finally {
      await next.destroy();
    }
  },
);

// @spec WE-PM-REVOKE
it.each([
  ["settled", "disable"],
  ["expired", "disable"],
  ["settled", "reconcile"],
  ["expired", "reconcile"],
])("preserves withdrawal evidence during revocation (%s via %s)", async (kind, via) => {
  const w = await pmWorld({ transactions: [], nonce: "7", approvals: [] });
  try {
    deployBeacon(w);
    await importCreds(w);
    w.feed.submit = () => {
      throw new Error("lost submit");
    };
    const pm = requirePm(w);
    const withdrawal = await pm.fund.withdraw(w.group, { amount: 1_000_000n });
    await w.approve(withdrawal.requestId);
    await expect(withdrawal.outcome).resolves.toStrictEqual({ kind: "unknown" });
    const record = { kind: "withdraw", nonce: "7" };
    await expect(pm.relay.reconcile(w.group)).resolves.toMatchObject({ kind: "pending", record });
    if (kind === "settled") {
      w.feed.nonce = "8";
    } else {
      w.timers.time += 601_000;
    }
    if (via === "reconcile") {
      w.feed.deployed = () => {
        throw new Error("lookup interrupted");
      };
      await swallow(w.apps.disable(w.group, "polymarket", { revoke: true }));
      deployBeacon(w);
      await w.apps.reconcile(w.group);
    } else {
      await w.apps.disable(w.group, "polymarket", { revoke: true });
    }
    expect(w.pmState()?.step).toBeUndefined();
    expect(submits(w)).toHaveLength(1);
    await expect(pm.relay.reconcile(w.group)).resolves.toMatchObject({ kind, record });
    await expect(pm.relay.reconcile(w.group)).resolves.toStrictEqual({ kind: "none" });
  } finally {
    await w.destroy();
  }
});

// @spec WE-PM-REVOKE
it("keeps revoke pending while an approve batch is in flight, then revokes once settled", async () => {
  const zero = `0x${"0".repeat(64)}`;
  const one = `0x${"0".repeat(63)}1`;
  let allActive = false;
  let held = false;
  let releaseSubmit: (() => void) | undefined;
  const w = await pmWorld({ transactions: [], nonce: "7", approvals: [] });
  deployBeacon(w);
  await importCreds(w);
  const setupChain = (active: () => boolean) => {
    w.poly.call = (_to, data) => {
      if (data.startsWith("0xaffed0e0")) {
        return `0x${BigInt(w.feed.nonce ?? "0")
          .toString(16)
          .padStart(64, "0")}`;
      }
      if (data.startsWith("0xdd62ed3e") || data.startsWith("0xe985e9c5")) {
        return active() ? one : zero;
      }
      return undefined;
    };
  };
  setupChain(() => allActive);
  w.feed.submit = (body) => {
    if (body["type"] === "WALLET" && !held) {
      held = true;
      return new Promise<Response>((resolve) => {
        releaseSubmit = () => {
          resolve(Response.json({ transactionID: "late-approve", state: "STATE_NEW" }));
        };
      }) as unknown as Response;
    }
    return undefined;
  };
  await w.apps.acknowledgeTerms(w.group, "polymarket");
  const enableFlow = w.apps.enable(w.group, "polymarket");
  void enableFlow.catch(() => undefined);
  await until(() => w.pmState()?.step === "approvals" && w.pmState()?.requestId !== undefined);
  await w.approve(w.pmState()?.requestId ?? "");
  await until(() => held);
  await pumpUntil(w.timers, () => w.pmState()?.error !== undefined, 200);
  await expect(enableFlow).rejects.toMatchObject({ category: "unavailable" });
  const pm = requirePm(w);
  await expect(pm.relay.reconcile(w.group)).resolves.toMatchObject({
    kind: "pending",
    record: { kind: "approve", nonce: "7" },
  });

  // With the approve batch still pending and chain reads zero, disable must NOT clear revoke.
  await expect(w.apps.disable(w.group, "polymarket", { revoke: true })).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: false },
  });
  expect(w.pmState()).toMatchObject({ status: "disabled", step: "revoke" });
  expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(1);

  // Reconcile while still pending keeps step: "revoke".
  await w.apps.reconcile(w.group);
  expect(w.pmState()).toMatchObject({ status: "disabled", step: "revoke" });

  // Original approve batch lands on-chain (nonce advances to 8, all 8 grants active).
  releaseSubmit?.();
  allActive = true;
  w.feed.nonce = "8";
  await w.apps.reconcile(w.group);
  expect(w.pmState()).toMatchObject({ status: "disabled", step: "revoke" });

  // Retry disable: revokes the 8 landed approvals at nonce 8 without re-deriving/deleting the key.
  w.feed.submit = (body) => {
    if (body["type"] === "WALLET") {
      allActive = false;
    }
    return undefined;
  };
  const retry = w.apps.disable(w.group, "polymarket", { revoke: true });
  await until(() => w.pmState()?.requestId !== undefined);
  await w.approve(w.pmState()?.requestId ?? "");
  await pumpUntil(
    w.timers,
    () => w.pmState()?.step === undefined && w.pmState()?.status === "disabled",
    200,
  );
  await retry;
  expect(clobCalls(w, "/auth/derive-api-key")).toHaveLength(0);
  expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(1);
  // First submit was the held approve at nonce 7 (never replayed); second is the revoke at nonce 8.
  expect(submits(w)).toHaveLength(2);
  expect(JSON.parse(submits(w)[0]?.body ?? "{}")).toMatchObject({ nonce: "7" });
  expect(JSON.parse(submits(w)[1]?.body ?? "{}")).toMatchObject({ nonce: "8" });
  expect(w.pmState()?.step).toBeUndefined();
  expect(w.pmState()?.error).toBeUndefined();
  await w.destroy();
});

// @spec WE-PM-REVOKE
it("clears pending approve revoke once the batch expires with zero approvals", async () => {
  const zero = `0x${"0".repeat(64)}`;
  let held = false;
  const w = await pmWorld({ transactions: [], nonce: "7", approvals: [] });
  deployBeacon(w);
  await importCreds(w);
  w.poly.call = (_to, data) => {
    if (data.startsWith("0xaffed0e0")) {
      return `0x${BigInt(w.feed.nonce ?? "0")
        .toString(16)
        .padStart(64, "0")}`;
    }
    if (data.startsWith("0xdd62ed3e") || data.startsWith("0xe985e9c5")) {
      return zero;
    }
    return undefined;
  };
  w.feed.submit = (body) => {
    if (body["type"] === "WALLET" && !held) {
      held = true;
      return new Promise<Response>(() => undefined) as unknown as Response;
    }
    return undefined;
  };
  await w.apps.acknowledgeTerms(w.group, "polymarket");
  const enableFlow = w.apps.enable(w.group, "polymarket");
  void enableFlow.catch(() => undefined);
  await until(() => w.pmState()?.step === "approvals" && w.pmState()?.requestId !== undefined);
  await w.approve(w.pmState()?.requestId ?? "");
  await until(() => held);
  await pumpUntil(w.timers, () => w.pmState()?.error !== undefined, 200);
  await expect(enableFlow).rejects.toMatchObject({ category: "unavailable" });
  await expect(w.apps.disable(w.group, "polymarket", { revoke: true })).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: false },
  });
  // Advance past the 600s batch deadline with nonce unchanged and zero approvals active.
  w.timers.time += 601_000;
  await w.apps.reconcile(w.group);
  expect(w.pmState()).toMatchObject({ status: "disabled" });
  expect(w.pmState()?.step).toBeUndefined();
  expect(w.pmState()?.error).toBeUndefined();
  const marker = await w
    .session()
    ?.collection("apps.polymarket")
    .get(`${w.group.walletId}/${w.group.groupIndex}/eip155:137`);
  expect(JSON.parse(new TextDecoder().decode(marker))).toMatchObject({ phase: "revoked" });
  await w.destroy();
});

// @spec WE-PM-REVOKE
it("preserves confirmed key retirement across reconcile and repeat disable, invalidating on new creds", async () => {
  const zero = `0x${"0".repeat(64)}`;
  const one = `0x${"0".repeat(63)}1`;
  let operatorActive = true;
  const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
  deployBeacon(w);
  await importCreds(w);
  w.poly.call = (to, data) => {
    if (data.startsWith("0xaffed0e0")) {
      return zero;
    }
    if (data.startsWith("0xdd62ed3e")) {
      return zero;
    }
    if (data.startsWith("0xe985e9c5")) {
      const operator = `0x${data.slice(98, 138)}`.toLowerCase();
      return operatorActive &&
        to.toLowerCase() === CONDITIONAL_TOKENS.toLowerCase() &&
        operator === CTF_EXCHANGE_V2.toLowerCase()
        ? one
        : zero;
    }
    return undefined;
  };
  w.feed.submit = () => {
    throw new Error("relayer down");
  };
  const first = w.apps.disable(w.group, "polymarket", { revoke: true });
  void first.catch(() => undefined);
  await until(() => w.pmState()?.requestId !== undefined);
  await w.approve(w.pmState()?.requestId ?? "");
  await expect(first).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: false },
  });
  expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(1);

  // Clear the operator and reconcile: must preserve confirmed key retirement (not re-derive).
  operatorActive = false;
  await w.apps.reconcile(w.group);
  expect(w.pmState()?.step).toBeUndefined();
  w.feed.deriveApiKey = { status: 404, body: { error: "not found" } };
  await w.apps.disable(w.group, "polymarket", { revoke: true });
  expect(clobCalls(w, "/auth/derive-api-key")).toHaveLength(0);
  expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(1);
  expect(w.pmState()?.step).toBeUndefined();
  expect(w.pmState()?.error).toBeUndefined();

  // Repeat full disable: still zero ClobAuth / derive / DELETE calls.
  await w.apps.disable(w.group, "polymarket", { revoke: true });
  expect(clobCalls(w, "/auth/derive-api-key")).toHaveLength(0);
  expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(1);

  // New credentials invalidate the prior "revoked" evidence and must be deleted remotely.
  await importCreds(w);
  await w.apps.disable(w.group, "polymarket", { revoke: true });
  expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(2);
  await w.destroy();
});

// @spec WE-PM-REVOKE
it("revokes CLOB API key even when Polygon deployment lookup fails", async () => {
  const w = await pmWorld({ transactions: [], nonce: "0", approvals: FULL_APPROVALS });
  await importCreds(w);
  // Make Polygon deployment lookup fail on account.locate.
  w.feed.deployed = () => {
    throw new Error("polygon rpc unavailable");
  };
  await expect(w.apps.disable(w.group, "polymarket", { revoke: true })).rejects.toMatchObject({
    category: "incomplete-revocation",
    remaining: { apiKey: false },
  });
  expect(clobCalls(w, "/auth/api-key").filter((c) => c.method === "DELETE")).toHaveLength(1);
  await expect(w.credentials.get(w.group)).resolves.toBeUndefined();
  const marker = await w
    .session()
    ?.collection("apps.polymarket")
    .get(`${w.group.walletId}/${w.group.groupIndex}/eip155:137`);
  expect(JSON.parse(new TextDecoder().decode(marker))).toMatchObject({ phase: "approvals" });
  await w.destroy();
});

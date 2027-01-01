/**
 * The Polymarket `AppProvider`: locate → deploy → credentials → approvals → verify as one resumable
 * state machine (design.md §启用状态机). Facts live in the apps store's credential records, the relayer
 * (`/deployed`) and the Data API (`/v2/approvals`); the engine persists only the terms flag. Every
 * step writes through the flow so a lock or crash resumes — each step is idempotent and re-derives
 * its precondition from the facts rather than trusting the recorded step.
 *
 * Secret hygiene: the `POST /auth/api-key` answer's `secret` is stored through the credential store
 * inside the credentials step and goes out of scope with it — it never reaches controller state,
 * the logger, or an error.
 */

import { toHex } from "viem";

import type {
  AppAuthority,
  AppFlow,
  AppGroup,
  AppNetworks,
  AppProvider,
  AppRequests,
  EngineLogger,
  SetTimer,
} from "../spi.ts";
import { approveData, setApprovalForAllData } from "./abi.ts";
import { locateForSigning } from "./account.ts";
import type { PolymarketAccountReads } from "./account.ts";
import { createPolymarketChain } from "./chain.ts";
import {
  CONDITIONAL_TOKENS,
  CLOB_HOST,
  CTF_EXCHANGE_V2,
  CTF_EXCHANGE_V3,
  NEG_RISK_ADAPTER,
  NEG_RISK_EXCHANGE_V2,
  POSITION_MANAGER,
  PUSD,
} from "./constants.ts";
import type { PolymarketCredentialLifecycle } from "./credentials.ts";
import { PolymarketError } from "./errors.ts";
import type { PolymarketErrorCategory, PolymarketRemainingApproval } from "./errors.ts";
import { createPolymarketHttp } from "./http.ts";
import { sendL2Request } from "./l2.ts";
import type { PolymarketRelay } from "./relay.ts";
import { createPolymarketRelayer } from "./relayer.ts";
import type { PolymarketBuilder, PolymarketRelayer, RelayerCall } from "./relayer.ts";
import { clobApiKeyDelete, clobApiKeyResponse } from "./schemas.ts";
import { ownerSignature, prepareOwner } from "./signing.ts";
import type { OwnerAction } from "./signing.ts";
import type { PolymarketAccountState, PolymarketDetail } from "./state.ts";
import { derivePolymarketWallets } from "./wallets.ts";
import type { PolymarketAccount } from "./wallets.ts";

/** The kernel signing window — enable refuses to start on a device clock beyond it. */
const MAX_SKEW_MS = 30_000;

/**
 * The eight trading approvals a deposit wallet needs (docs trading/wallets-auth.md §Set Up Trading
 * Approvals): pUSD `approve(spender, maxUint256)` for the two exchanges + adapter, and
 * `setApprovalForAll(spender, true)` on the outcome-token ledgers. The batch is built only from
 * this table — never from API data — so a hostile `/v2/approvals` cannot inject a call.
 */
const UINT256_MAX = 2n ** 256n - 1n;
const unlimitedApproval = (spender: `0x${string}`): `0x${string}` =>
  approveData(spender, UINT256_MAX);
const approveAllData = (operator: `0x${string}`): `0x${string}` =>
  setApprovalForAllData(operator, true);

const APPROVALS: ReadonlyArray<{
  readonly kind: PolymarketRemainingApproval["kind"];
  readonly token: `0x${string}`;
  readonly spender: `0x${string}`;
  readonly data: `0x${string}`;
  readonly revokeData: `0x${string}`;
}> = [
  {
    kind: "token-allowance",
    token: PUSD,
    spender: CTF_EXCHANGE_V3,
    data: unlimitedApproval(CTF_EXCHANGE_V3),
    revokeData: approveData(CTF_EXCHANGE_V3, 0n),
  },
  {
    kind: "token-allowance",
    token: PUSD,
    spender: CTF_EXCHANGE_V2,
    data: unlimitedApproval(CTF_EXCHANGE_V2),
    revokeData: approveData(CTF_EXCHANGE_V2, 0n),
  },
  {
    kind: "token-allowance",
    token: PUSD,
    spender: NEG_RISK_EXCHANGE_V2,
    data: unlimitedApproval(NEG_RISK_EXCHANGE_V2),
    revokeData: approveData(NEG_RISK_EXCHANGE_V2, 0n),
  },
  {
    kind: "token-allowance",
    token: PUSD,
    spender: NEG_RISK_ADAPTER,
    data: unlimitedApproval(NEG_RISK_ADAPTER),
    revokeData: approveData(NEG_RISK_ADAPTER, 0n),
  },
  {
    kind: "operator",
    token: POSITION_MANAGER,
    spender: CTF_EXCHANGE_V3,
    data: approveAllData(CTF_EXCHANGE_V3),
    revokeData: setApprovalForAllData(CTF_EXCHANGE_V3, false),
  },
  {
    kind: "operator",
    token: CONDITIONAL_TOKENS,
    spender: CTF_EXCHANGE_V2,
    data: approveAllData(CTF_EXCHANGE_V2),
    revokeData: setApprovalForAllData(CTF_EXCHANGE_V2, false),
  },
  {
    kind: "operator",
    token: CONDITIONAL_TOKENS,
    spender: NEG_RISK_EXCHANGE_V2,
    data: approveAllData(NEG_RISK_EXCHANGE_V2),
    revokeData: setApprovalForAllData(NEG_RISK_EXCHANGE_V2, false),
  },
  {
    kind: "operator",
    token: CONDITIONAL_TOKENS,
    spender: NEG_RISK_ADAPTER,
    data: approveAllData(NEG_RISK_ADAPTER),
    revokeData: setApprovalForAllData(NEG_RISK_ADAPTER, false),
  },
];

const toRemaining = (
  rows: ReadonlyArray<(typeof APPROVALS)[number]>,
): PolymarketRemainingApproval[] =>
  rows.map(({ kind, token, spender }) => ({ kind, token, spender }));

const checkApprovals = async (
  chain: ReturnType<typeof createPolymarketChain>,
  wallet: `0x${string}`,
) => {
  const checks = await Promise.allSettled(
    APPROVALS.map(async (row) =>
      row.kind === "token-allowance"
        ? (await chain.allowance(row.token, wallet, row.spender)) > 0n
        : chain.isApprovedForAll(row.token, wallet, row.spender),
    ),
  );
  // A failed read is unconfirmed, not permission to ask the user to sign a revoke.
  const states = checks.map((check) => (check.status === "fulfilled" ? check.value : undefined));
  return {
    active: APPROVALS.filter((_, i) => states[i] === true),
    remaining: toRemaining(APPROVALS.filter((_, i) => states[i] !== false)),
  };
};

const CLOB_AUTH_MESSAGE = "This message attests that I control the given wallet";

/**
 * The `ClobAuth` typed data — the L1 signature that creates or derives the group's CLOB API
 * credentials (getting-started/api.md §Authentication; phase-1 vectors' `ClobAuth` case). The
 * kernel's recognizer describes it (`kind: "auth"`) rather than blind-signing.
 */
const clobAuthTypedData = (signer: `0x${string}`, timestamp: string): string =>
  JSON.stringify({
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
      ],
      ClobAuth: [
        { name: "address", type: "address" },
        { name: "timestamp", type: "string" },
        { name: "nonce", type: "uint256" },
        { name: "message", type: "string" },
      ],
    },
    primaryType: "ClobAuth",
    domain: { name: "ClobAuthDomain", version: "1", chainId: 137 },
    message: { address: signer, timestamp, nonce: 0, message: CLOB_AUTH_MESSAGE },
  });

/** Which table approvals `/v2/approvals` is missing — the batch's call list, in table order. */
const missingApprovals = (
  contracts: ReadonlyArray<{ token: string; spender: string; approved: boolean }>,
): ReadonlyArray<(typeof APPROVALS)[number]> => {
  const have = new Set(
    contracts
      .filter((c) => c.approved)
      .map((c) => `${c.token.toLowerCase()}/${c.spender.toLowerCase()}`),
  );
  return APPROVALS.filter((row) => !have.has(`${row.token}/${row.spender}`.toLowerCase()));
};

/** The state's `account` view of a locate result — positions reads scope to `wallet`. */
const stateAccount = (account: PolymarketAccount): PolymarketAccountState => ({
  wallet: account.wallet,
  kind: account.kind,
  deployed: account.deployed,
  ...(account.legacySafe === undefined ? {} : { legacySafe: account.legacySafe }),
});

const errorOf = (error: unknown): { category: string; message: string } =>
  error instanceof PolymarketError
    ? { category: error.category, message: error.message }
    : {
        category: "unavailable",
        message: error instanceof Error ? error.message : String(error),
      };

const fail = (
  flow: AppFlow<PolymarketDetail>,
  category: PolymarketErrorCategory,
  message: string,
): never => {
  flow.write({ error: { category, message } });
  throw new PolymarketError(category, message);
};

/** Run `body`; a stale flow stops writing but a thrown error still surfaces to the caller. */
const guard = async (flow: AppFlow<PolymarketDetail>, body: () => Promise<void>): Promise<void> => {
  try {
    await body();
  } catch (error) {
    if (!flow.stale() && flow.current().status === "enabling") {
      flow.write({ error: errorOf(error), requestId: undefined });
    }
    throw error;
  }
};

export type PolymarketEnableOptions = {
  /** The credential records — the flow's own fact for the credentials step and `groups()`. */
  readonly credentials: PolymarketCredentialLifecycle;
  readonly random: (length: number) => Uint8Array;
  readonly account: PolymarketAccountReads;
  readonly signerOf: (group: AppGroup) => Promise<`0x${string}`>;
  readonly updateCollateral: (group: AppGroup) => Promise<void>;
  readonly relay: PolymarketRelay;
  readonly requests: AppRequests;
  readonly fetch: typeof globalThis.fetch;
  readonly setTimer: SetTimer;
  readonly now: () => number;
  /** The Polygon RPC seam — the approvals batch nonce is the chain `nonce()`, never the relayer's. */
  readonly networks: AppNetworks;
  /** The host's Remote Builder Signing oracle — deploy/approvals refuse without it. */
  readonly builder?: PolymarketBuilder;
  readonly logger: EngineLogger;
};

type Snapshot = Awaited<ReturnType<PolymarketCredentialLifecycle["snapshot"]>>;
const keyOf = (group: AppGroup) => `${group.walletId}/${group.groupIndex}`;

export function createPolymarketEnable(
  options: PolymarketEnableOptions,
): AppProvider<PolymarketDetail> {
  const http = createPolymarketHttp({
    fetch: options.fetch,
    setTimer: options.setTimer,
    now: options.now,
  });
  const relayer: PolymarketRelayer = createPolymarketRelayer({
    http,
    ...(options.builder === undefined ? {} : { builder: options.builder }),
    now: options.now,
    setTimer: options.setTimer,
  });
  const chain = createPolymarketChain(options.networks);

  /**
   * Open an `evm-sign` request for `typedData` and await the 65-byte owner signature —
   * refused/expired requests are `approval-rejected`, a non-signature result `unavailable` (the
   * same contract `trade.ts` posts under).
   */
  const signTypedData = async (
    group: AppGroup,
    flow: AppFlow<PolymarketDetail>,
    account: Pick<PolymarketAccount, "signer" | "wallet">,
    action: OwnerAction,
  ): Promise<`0x${string}`> => {
    const pending = await prepareOwner(
      options.requests,
      group,
      { ...account, kind: "deposit-wallet", deployed: true },
      action,
      flow.assertActive,
    );
    flow.assertActive();
    flow.write({ requestId: pending.id });
    try {
      return toHex(await ownerSignature(options.requests, pending.id));
    } finally {
      flow.write({ requestId: undefined });
    }
  };

  /**
   * `POST /auth/api-key`, then `GET /auth/derive-api-key` under the same L1 headers when create
   * fails or answers without credentials — one user signature serves both (getting-started/api.md
   * §Create or Derive API Keys).
   */
  const createOrDeriveCredentials = async (
    signer: `0x${string}`,
    signature: `0x${string}`,
    timestamp: string,
    assertActive: () => void,
  ): Promise<{ apiKey: string; secret: string; passphrase: string }> => {
    const headers = {
      POLY_ADDRESS: signer,
      POLY_SIGNATURE: signature,
      POLY_TIMESTAMP: timestamp,
      POLY_NONCE: "0",
    };
    let credentials;
    try {
      credentials = await http.request(
        { host: CLOB_HOST, method: "POST", path: "/auth/api-key", headers },
        clobApiKeyResponse,
      );
    } catch {
      /* Create failed (e.g. key already exists) — the same signature also derives. */
    }
    if (credentials !== undefined) {
      return credentials;
    }
    assertActive();
    return http.request(
      { host: CLOB_HOST, method: "GET", path: "/auth/derive-api-key", headers },
      clobApiKeyResponse,
    );
  };

  // Cancel and the interrupted writer share the same fence, even if the vault closes afterward.
  const preparing = new Map<string, () => Promise<void>>();
  const fenceCreation = async (
    group: AppGroup,
    prior: Snapshot,
    operation: string,
  ): Promise<void> => {
    const previous = prior.revocation;
    const last = previous?.phase === "api-key" ? previous.revision : previous?.operation;
    const id = toHex(options.random(16));
    // Rewriting identical bytes would leave the delayed CAS admissible if the ID repeats.
    const fresh = id === last ? toHex((BigInt(id) + 1n) % 2n ** 128n, { size: 16 }) : id;
    const fenced =
      previous?.phase === "api-key"
        ? { ...previous, revision: fresh }
        : { phase: previous?.phase ?? "local", operation: fresh };
    try {
      await options.credentials.transition(group, prior, fenced);
      return;
    } catch (error) {
      if (!(error instanceof PolymarketError && error.category === "busy")) {
        throw error;
      }
    }
    // The writer may have committed before its promise resolved. Only undo its own marker.
    const latest = await options.credentials.snapshot(group);
    if (latest.revocation?.phase === "local" && latest.revocation.operation === operation) {
      await options.credentials.transition(group, latest, fenced);
    }
  };

  /** The enable state machine — every step writes; a failure leaves a resumable state. */
  const enableFlow = async (group: AppGroup, flow: AppFlow<PolymarketDetail>): Promise<void> => {
    if (flow.current().status !== "enabling") {
      flow.write({ status: "enabling", step: "locate-wallet", error: undefined });
    }
    if (!flow.current().termsAcknowledged) {
      fail(flow, "invalid-input", "Polymarket terms have not been acknowledged");
    }
    /* The kernel's signing window gates L2 signatures — start refused when the clock is beyond
       it rather than failing the verify step minutes later. */
    const { skewMs } = await http.time();
    flow.assertActive();
    if (Math.abs(skewMs) > MAX_SKEW_MS) {
      fail(flow, "clock-skew", `the device clock is ${Math.round(skewMs)} ms off the CLOB's`);
    }

    flow.write({ step: "locate-wallet" });
    let account = await locateForSigning(options.account, group);
    flow.write({ account: stateAccount(account) });
    if (account.kind === "safe") {
      /* A legacy Safe cannot be enabled here — read-only until the user migrates on
         polymarket.com (design.md §locate). */
      flow.write({ status: "needs-migration", step: undefined, requestId: undefined });
      throw new PolymarketError("needs-migration", "migrate Safe to deposit wallet");
    }
    if (!account.deployed) {
      flow.write({ step: "deploy-wallet" });
      flow.assertActive();
      const { signer } = account;
      const { beacon } = derivePolymarketWallets(signer);
      await relayer.deploy(signer, beacon);
      account = await locateForSigning(options.account, group);
      if (
        !account.deployed ||
        account.kind !== "deposit-wallet" ||
        account.signer.toLowerCase() !== signer.toLowerCase() ||
        account.wallet.toLowerCase() !== beacon.toLowerCase()
      ) {
        throw new PolymarketError(
          "deployment-mismatch",
          "the confirmed deployment does not match the verified wallet",
        );
      }
      flow.write({ account: stateAccount(account) });
    }

    flow.assertActive();
    const current = await options.credentials.snapshot(group);
    if (!current.credentials) {
      flow.write({ step: "credentials" });
      const timestamp = String(Math.floor(options.now() / 1000));
      const signature = await signTypedData(group, flow, account, {
        kind: "auth",
        timestamp,
        typedData: clobAuthTypedData(account.signer, timestamp),
      });
      flow.assertActive();
      // A lost create reply or failed save must not leave a previous key's deletion proof valid.
      const operation = toHex(options.random(16));
      const key = keyOf(group);
      let fenced: Promise<void> | undefined;
      const fence = async () => {
        fenced ??= fenceCreation(group, current, operation);
        await fenced;
      };
      preparing.set(key, fence);
      let creating: Snapshot | undefined;
      try {
        creating = await options.credentials.transition(group, current, {
          phase: "local",
          operation,
        });
        flow.assertActive();
      } catch (error) {
        if (creating) {
          await fence();
        } else if (error instanceof PolymarketError && error.category === "busy") {
          // Distinguish a canceled flow from a competing credential write.
          flow.assertActive();
        }
        throw error;
      } finally {
        if (preparing.get(key) === fence) {
          preparing.delete(key);
        }
      }
      const credentials = await createOrDeriveCredentials(
        account.signer,
        signature,
        timestamp,
        flow.assertActive,
      );
      flow.assertActive();
      /* The secret lands in the apps store here and drops out of scope with the step. */
      await options.credentials.transition(group, creating, {
        ...credentials,
        owner: account.signer,
      });
    }

    const approvals = await options.account.approvals(account.wallet);
    const calls: RelayerCall[] = missingApprovals(approvals.contracts).map((row) => ({
      target: row.token,
      value: "0",
      data: row.data,
    }));
    if (calls.length > 0) {
      flow.write({ step: "approvals" });
      /* The batch submits through the builder-signed relayer — refuse before any request (the
         nonce read included) rather than after the user's signature. */
      if (options.builder === undefined) {
        fail(flow, "builder-required", "relayer needs builder signer");
      }
      const pending = await options.relay.run({
        group,
        located: account,
        kind: "approve",
        calls,
        metadata: "Approve trading",
        checkSession: flow.assertActive,
        onRequest: (requestId) => {
          flow.write({ requestId });
        },
      });
      const result = await pending.outcome;
      if (result.kind === "unknown") {
        throw new PolymarketError(
          "unavailable",
          "approval submission uncertain; reconcile before retrying",
        );
      }
    }

    flow.write({ step: "verify" });
    flow.assertActive();
    await options.updateCollateral(group);
    flow.write({ status: "enabled", step: undefined, requestId: undefined, error: undefined });
  };

  /** The facts-only status reconcile derives — never opens a request. */
  const reconcileFlow = async (group: AppGroup, flow: AppFlow<PolymarketDetail>): Promise<void> => {
    const account = await options.account.locate(group);
    const written = stateAccount(account);
    if (account.kind === "safe") {
      flow.write({
        status: "needs-migration",
        step: undefined,
        requestId: undefined,
        account: written,
        error: undefined,
      });
      return;
    }
    const current = await options.credentials.snapshot(group);
    if (!account.deployed || !current.credentials) {
      const { revocation } = current;
      const phase = revocation?.phase;
      let keepRevoke = phase === "api-key";
      if (phase === "approvals" && revocation !== undefined) {
        if (account.deployed) {
          let pendingApprove: boolean;
          try {
            const relayStatus = await options.relay.reconcile(group, "approve");
            pendingApprove = relayStatus.kind === "pending";
          } catch (error) {
            if (error instanceof PolymarketError && error.category === "unlock-required") {
              throw error;
            }
            pendingApprove = true;
          }
          if (pendingApprove) {
            keepRevoke = true;
          } else {
            const { remaining } = await checkApprovals(chain, account.wallet);
            keepRevoke = remaining.length > 0;
          }
        }
        if (!keepRevoke) {
          flow.assertActive();
          await options.credentials.transition(group, current, {
            phase: "revoked",
            operation: revocation.operation,
          });
        }
      }
      flow.write({
        status: "disabled",
        step: keepRevoke ? "revoke" : undefined,
        requestId: undefined,
        account: written,
        ...(keepRevoke ? {} : { error: undefined }),
      });
      return;
    }
    const approvals = await options.account.approvals(account.wallet);
    const missing = missingApprovals(approvals.contracts);
    if (missing.length > 0) {
      flow.write({
        status: "enabling",
        step: "approvals",
        account: written,
        error: undefined,
      });
      return;
    }
    flow.write({
      status: "enabled",
      step: undefined,
      requestId: undefined,
      account: written,
      error: undefined,
    });
  };

  return {
    error: (category, message) =>
      new PolymarketError(
        /* The controller's `unavailable` is the jurisdiction gate — Polymarket reports it as
           `blocked` so it is never confused with a server 5xx. */
        category === "unavailable" ? "blocked" : category,
        message,
      ),
    groups: options.credentials.groups,
    reconcile: async (group, flow) => guard(flow, async () => reconcileFlow(group, flow)),
    enable: async (group, flow) => guard(flow, async () => enableFlow(group, flow)),
    renew: async () => {
      await Promise.resolve();
      throw new PolymarketError(
        "invalid-input",
        "Polymarket credentials do not expire — there is nothing to renew",
      );
    },
    disable: async (group, { revoke }, flow) =>
      guard(flow, async () => {
        const current = await options.credentials.snapshot(group);
        flow.assertActive();
        const operation = toHex(options.random(16));
        if (!revoke) {
          if (current.revocation?.phase !== "revoked") {
            await options.credentials.transition(group, current, { phase: "local", operation });
          }
          flow.write({
            status: "disabled",
            step: undefined,
            requestId: undefined,
            error: undefined,
          });
          return;
        }
        // One CAS retires the local credential and commits recovery evidence before remote I/O.
        const keyRetired =
          current.revocation?.phase === "approvals" || current.revocation?.phase === "revoked";
        let apiKeyRemaining = !keyRetired;
        let marker = await options.credentials.transition(group, current, {
          phase: apiKeyRemaining ? "api-key" : "approvals",
          operation,
        });
        flow.write({ status: "disabled", step: "revoke", error: undefined });
        if (apiKeyRemaining) {
          try {
            const signer = await options.signerOf(group);
            const { skewMs } = await http.time();
            flow.assertActive();
            if (Math.abs(skewMs) > MAX_SKEW_MS) {
              throw new PolymarketError("clock-skew", "check the device clock before revocation");
            }
            let creds = current.credentials;
            if (!creds) {
              const timestamp = String(Math.floor(options.now() / 1000));
              const { beacon } = derivePolymarketWallets(signer);
              const signature = await signTypedData(
                group,
                flow,
                { signer, wallet: beacon },
                {
                  kind: "auth",
                  timestamp,
                  typedData: clobAuthTypedData(signer, timestamp),
                },
              );
              flow.assertActive();
              const derived = await http.request(
                {
                  host: CLOB_HOST,
                  method: "GET",
                  path: "/auth/derive-api-key",
                  headers: {
                    POLY_ADDRESS: signer,
                    POLY_SIGNATURE: signature,
                    POLY_TIMESTAMP: timestamp,
                    POLY_NONCE: "0",
                  },
                },
                clobApiKeyResponse,
              );
              creds = {
                ...derived,
                owner: signer,
                apiKey: derived.apiKey.toLowerCase(),
              };
            }
            if (creds.owner.toLowerCase() !== signer.toLowerCase()) {
              throw new PolymarketError("not-enabled", "credential signer mismatch");
            }
            flow.assertActive();
            await sendL2Request(
              http,
              creds,
              { method: "DELETE", path: "/auth/api-key" },
              clobApiKeyDelete,
              options.now,
            );
            apiKeyRemaining = false;
          } catch (error) {
            if (
              flow.stale() ||
              (error instanceof PolymarketError && error.category === "unlock-required")
            ) {
              throw error;
            }
            options.logger.warn("polymarket api-key revoke unconfirmed");
          }
          if (!apiKeyRemaining) {
            flow.assertActive();
            const confirmed = { phase: "approvals", operation } as const;
            try {
              marker = await options.credentials.transition(group, marker, confirmed);
            } catch (error) {
              if (!(error instanceof PolymarketError && error.category === "busy")) {
                throw error;
              }
              // The initial api-key marker has no revision. Only a canceled create can add
              // one without changing its owner. Retry the local CAS once, never the DELETE.
              const latest = await options.credentials.snapshot(group);
              const owner = latest.revocation;
              if (
                owner?.phase !== "api-key" ||
                owner.operation !== operation ||
                owner.revision === undefined
              ) {
                throw error;
              }
              flow.assertActive();
              marker = await options.credentials.transition(group, latest, confirmed);
            }
          }
        }
        let remainingApprovals: ReadonlyArray<PolymarketRemainingApproval> = [];
        try {
          const account = await options.account.locate(group);
          if (account.kind === "deposit-wallet" && account.deployed) {
            const relayStatus = await options.relay.reconcile(group, "approve");
            if (relayStatus.kind === "pending") {
              remainingApprovals = toRemaining(APPROVALS);
            } else {
              const { active, remaining } = await checkApprovals(chain, account.wallet);
              if (active.length > 0 && options.builder !== undefined) {
                try {
                  const calls = active.map((row) => ({
                    target: row.token,
                    value: "0" as const,
                    data: row.revokeData,
                  }));
                  const pending = await options.relay.run({
                    group,
                    located: account,
                    kind: "revoke",
                    calls,
                    metadata: "Revoke trading approvals",
                    checkSession: flow.assertActive,
                    onRequest: (id) => {
                      flow.write({ requestId: id });
                    },
                  });
                  await pending.outcome;
                } catch (error) {
                  if (
                    flow.stale() ||
                    (error instanceof PolymarketError && error.category === "unlock-required")
                  ) {
                    throw error;
                  }
                  options.logger.warn("polymarket approval revoke failed", error);
                }
                const verified = await checkApprovals(chain, account.wallet);
                remainingApprovals = verified.remaining;
              } else {
                remainingApprovals = remaining;
              }
            }
          }
        } catch (error) {
          if (
            flow.stale() ||
            (error instanceof PolymarketError && error.category === "unlock-required")
          ) {
            throw error;
          }
          remainingApprovals = toRemaining(APPROVALS);
        }
        flow.assertActive();
        if (apiKeyRemaining || remainingApprovals.length > 0) {
          const parts = [
            ...(apiKeyRemaining ? ["api-key"] : []),
            ...remainingApprovals.map((a) => `${a.kind}:${a.token}:${a.spender}`),
          ];
          const err = new PolymarketError(
            "incomplete-revocation",
            `revocation unconfirmed: ${parts.join(", ")}`,
            { remaining: { apiKey: apiKeyRemaining, approvals: remainingApprovals } },
          );
          flow.write({
            status: "disabled",
            step: "revoke",
            requestId: undefined,
            error: errorOf(err),
          });
          throw err;
        }
        await options.credentials.transition(group, marker, { phase: "revoked", operation });
        flow.write({ status: "disabled", step: undefined, requestId: undefined, error: undefined });
      }),
    cancel: async (group, flow) => {
      // The superseded flow can no longer clear the id, even if reconciliation fails.
      flow.write({ requestId: undefined });
      await preparing.get(keyOf(group))?.();
      await reconcileFlow(group, flow);
    },
    authorities: async (group): Promise<ReadonlyArray<AppAuthority>> => {
      const account = await options.account.locate(group);
      if (account.kind !== "deposit-wallet" || !account.deployed) {
        return [];
      }
      const { contracts } = await options.account.approvals(account.wallet);
      const approved = new Map(
        contracts
          .filter((contract) => contract.approved)
          .map((contract) => [
            `${contract.token.toLowerCase()}/${contract.spender.toLowerCase()}`,
            contract,
          ]),
      );
      /* Rows come only from the table — an answer naming anything else adds nothing. `disable`
         keeps the on-chain approvals (enabling again reuses them), so nothing here is revocable
         from this wallet. */
      return APPROVALS.flatMap((row): ReadonlyArray<AppAuthority> => {
        const hit = approved.get(`${row.token}/${row.spender}`.toLowerCase());
        if (hit === undefined) {
          return [];
        }
        const base = {
          network: "eip155:137",
          account: account.wallet,
          holder: row.spender,
          asset: row.token,
          revoke: options.builder === undefined ? ("none" as const) : ("disable" as const),
        };
        return row.data.startsWith("0x095ea7b3")
          ? [
              {
                kind: "token-allowance" as const,
                ...base,
                ...(hit.amount === undefined || hit.amount === "max" ? {} : { limit: hit.amount }),
              },
            ]
          : [{ kind: "operator" as const, ...base }];
      });
    },
  };
}

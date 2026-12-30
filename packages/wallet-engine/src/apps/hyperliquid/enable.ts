/**
 * The Hyperliquid `AppProvider`: enable/renew/disable/reconcile as one resumable state machine.
 * Every step writes state through the flow the controller hands in, so a lock or a crash can pick
 * the flow back up; a bumped generation makes the flow stale and its writes are dropped.
 *
 * The flow never holds secrets: the agent private key stays in the kernel, the user-signed
 * approvals go through the request pipeline.
 */
import type { VerifyFactor, Wallet } from "@qntx/wallet";
import type {
  HyperliquidAgentLimits,
  HyperliquidNetwork,
  SessionInfo,
} from "@qntx/wallet/protocol";
import { sessions } from "@qntx/wallet/sessions";

import type {
  AppAuthority,
  AppFlow,
  AppGroup,
  AppProvider,
  AppRequests,
  EngineLogger,
  SetTimer,
} from "../spi.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidErrorCategory } from "./errors.ts";
import type { HyperliquidProvider, HyperliquidProviderInternals } from "./provider.ts";
import type { HyperliquidDetail, HyperliquidFlow, HyperliquidHints } from "./state.ts";
import type { HyperliquidUserSigned } from "./user-signed.ts";

const AGENT_VALID_MS = 180 * 24 * 60 * 60 * 1000;
/** A disabled-with-revoke throwaway only exists to deregister; 10 minutes is enough. */
const REVOKE_VALID_MS = 10 * 60 * 1000;
/** ExtraAgents/maxBuilderFee converge within seconds; poll 1 s for up to 30 s. */
const VERIFY_POLL_MS = 1000;
const VERIFY_TIMEOUT_MS = 30_000;
/** A kernel agent not yet listed on HL this long after creation is an orphan, not an in-flight one. */
const ORPHAN_AGE_MS = 10 * 60 * 1000;
/** The host surfaces a renew prompt when less than this remains. */
const RENEWAL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * What the host passes to `enable`/`renew`: the limits the kernel shows in its approval prompt and
 * binds into the agent's record, and the factor that proves the approval. `enable` takes the same
 * shape. A new agent expires 180 elapsed days from the clock sample just before session creation.
 * Verification, trading and resuming an existing session never extend its recorded expiration.
 */
export type HyperliquidEnableInput = {
  readonly limits: HyperliquidAgentLimits;
  readonly verify: VerifyFactor;
};

/**
 * The limits of a revoke throwaway: it lives ten minutes and never trades — the smallest legal
 * budgets are the honest statement of that. The throwaway stays because Hyperliquid has no revoke
 * action without a new agent — nonces-and-api-wallets §API wallet pruning.
 */
const REVOKE_LIMITS: HyperliquidAgentLimits = {
  notional: "0.00000001",
  maxLeverage: 1,
  assets: [{ asset: 0, size: "0.00000001" }],
};

/* `sessions.create` treats `limits` as an opaque protocol value — the scheme's grammar runs
   inside the kernel, which answers `invalid-input` the same way, and the facade resolves the
   factor. Here only the facade shape needs checking so a malformed input fails with the app's
   own typed error before any flow writes or kernel call. */
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isVerifyFactor = (value: unknown): value is VerifyFactor =>
  record(value) &&
  (value["kind"] === "hardware" ||
    value["kind"] === "passkey" ||
    (value["kind"] === "password" && typeof value["password"] === "string"));

const isLimits = (value: unknown): value is HyperliquidAgentLimits =>
  record(value) &&
  typeof value["notional"] === "string" &&
  Number.isInteger(value["maxLeverage"]) &&
  Array.isArray(value["assets"]) &&
  value["assets"].every(
    (entry) =>
      record(entry) && Number.isInteger(entry["asset"]) && typeof entry["size"] === "string",
  );

const requireEnableInput = (input: unknown): HyperliquidEnableInput => {
  if (!record(input) || !isLimits(input["limits"]) || !isVerifyFactor(input["verify"])) {
    throw new HyperliquidError("invalid-input", "bad input");
  }
  return { limits: input["limits"], verify: input["verify"] };
};

/**
 * Canonical percent string for `maxFeeRate` — `feeRateTenthsBps` hundredths of a percent
 * thousandth: f=10 → "0.01%", f=1 → "0.001%", f=100 → "0.1%" (perps cap).
 */
const feeRate = (tenthsBps: number): string => {
  const whole = Math.floor(tenthsBps / 1000);
  const frac = String(tenthsBps % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return `${whole}${frac === "" ? "" : `.${frac}`}%`;
};

export type HyperliquidEnableOptions = {
  readonly wallet: Wallet;
  readonly provider: Omit<HyperliquidProvider, "approveBuilder"> & HyperliquidProviderInternals;
  readonly userSigned: HyperliquidUserSigned;
  readonly requests: Pick<AppRequests, "reject">;
  readonly network: HyperliquidNetwork;
  /** The agent name — `^[A-Za-z0-9._-]{1,16}$`, validated by `createApps`. */
  readonly agentName: string;
  /** Optional builder the trades attach once `maxBuilderFee` confirms `feeRateTenthsBps`. */
  readonly builder?: { readonly address: string; readonly feeRateTenthsBps: number };
  readonly now: () => number;
  readonly setTimer: SetTimer;
  readonly logger: EngineLogger;
  /** The persisted enablement hints every entry point wraps its flow with. */
  readonly hints: HyperliquidHints;
};

const detail = ({ address, name, validUntil, scope }: SessionInfo) => ({
  address,
  name,
  validUntil,
  network: scope,
});

/** The SDK returns the transport JSON without parsing it. Conflicting rows are not confirmation. */
const listing = (rows: unknown, agent: SessionInfo): "confirmed" | "missing" | "mismatch" => {
  if (!Array.isArray(rows)) {
    return "mismatch";
  }
  let found = false;
  for (const row of rows) {
    if (!record(row) || typeof row["address"] !== "string") {
      return "mismatch";
    }
    if (row["address"].toLowerCase() === agent.address.toLowerCase()) {
      if (found || row["name"] !== agent.name || row["validUntil"] !== agent.validUntil) {
        return "mismatch";
      }
      found = true;
    }
  }
  return found ? "confirmed" : "missing";
};

const verifyOnly = (state: HyperliquidDetail): boolean =>
  state.step === "verify" || state.step === "approve-builder";

const unconfirmed = {
  category: "unavailable",
  message: "Hyperliquid did not confirm the agent grant",
} as const;

const errorOf = (error: unknown): { category: string; message: string } =>
  error instanceof HyperliquidError
    ? { category: error.category, message: error.message }
    : {
        category: "unavailable",
        message: error instanceof Error ? error.message : String(error),
      };

/* A function declaration, not a const arrow: only the former narrows never-returning calls for
   the control-flow analysis at the call sites below. */
function fail(
  flow: AppFlow<HyperliquidDetail>,
  category: HyperliquidErrorCategory,
  message: string,
): never {
  flow.write({ error: { category, message } });
  throw new HyperliquidError(category, message);
}

/** Run `body`; a stale flow stops writing but a thrown error still surfaces to the caller. */
const guard = async (
  flow: AppFlow<HyperliquidDetail>,
  body: () => Promise<void>,
): Promise<void> => {
  try {
    await body();
  } catch (error) {
    if (!flow.stale() && flow.current().status === "enabling") {
      flow.write({ error: errorOf(error), requestId: undefined });
    }
    throw error;
  }
};

export function createHyperliquidEnable(options: HyperliquidEnableOptions): {
  readonly provider: AppProvider<HyperliquidDetail>;
  /** Ask an enabled group for the builder fee approval it declined or never gave. */
  readonly approveBuilder: (group: AppGroup, flow: AppFlow<HyperliquidDetail>) => Promise<void>;
} {
  const { provider, userSigned } = options;
  const wallet = (): ReturnType<typeof sessions> => sessions(options.wallet);
  const sleep = async (ms: number): Promise<void> =>
    new Promise((resolve) => {
      options.setTimer(ms, resolve);
    });

  /** The group's kernel agents on this network, owner-verified (the registry's own read). */
  const kernelAgents = async (group: AppGroup): Promise<ReadonlyArray<SessionInfo>> => {
    const listed = await wallet().list();
    const owner = await provider.agents.owner(group);
    return listed.filter(
      (agent) =>
        agent.scheme === "hyperliquid-l1-agent" &&
        agent.scope === options.network &&
        agent.walletId === group.walletId &&
        agent.groupIndex === group.groupIndex &&
        agent.owner.toLowerCase() === owner,
    );
  };

  const deleteAgent = async (address: string): Promise<void> => {
    try {
      await wallet().delete(address);
    } catch (error) {
      options.logger.warn(`hyperliquid agent ${address} delete failed`, error);
    }
  };

  const active = (flow: HyperliquidFlow): void => {
    if (flow.stale() || options.wallet.getSnapshot().vault.status !== "unlocked") {
      throw new HyperliquidError("unavailable", "the enablement flow ended");
    }
  };

  const poll = async (
    flow: HyperliquidFlow,
    confirmed: () => Promise<boolean>,
  ): Promise<boolean> => {
    const deadline = options.now() + VERIFY_TIMEOUT_MS;
    for (
      let elapsed = 0;
      elapsed <= VERIFY_TIMEOUT_MS && options.now() <= deadline;
      elapsed += VERIFY_POLL_MS
    ) {
      active(flow);
      // oxlint-disable-next-line eslint/no-await-in-loop -- only one read may be outstanding.
      const ok = await confirmed();
      active(flow);
      const remaining = deadline - options.now();
      if (ok || remaining <= 0 || elapsed === VERIFY_TIMEOUT_MS) {
        return ok && remaining >= 0;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- space the verification reads.
      await sleep(Math.min(VERIFY_POLL_MS, remaining));
    }
    return false;
  };

  const readListing = async (owner: string, agent: SessionInfo) => {
    try {
      return listing(await provider.account.extraAgents(owner), agent);
    } catch (error) {
      if (
        !(error instanceof HyperliquidError) ||
        !["network", "timeout", "unavailable"].includes(error.category)
      ) {
        throw error;
      }
      // An unreadable reply is not evidence that an agent was never submitted.
      return "mismatch";
    }
  };

  const waitBuilderFee = async (flow: HyperliquidFlow, owner: string, builder: string, f: number) =>
    poll(flow, async () => (await provider.account.maxBuilderFee(owner, builder)) >= f);

  /**
   * Preconditions shared by enable and renew: clock gate, then `userRole` — only a funded master
   * account ("user") may approve agents (research §Roles).
   */
  const preconditions = async (
    group: AppGroup,
    flow: AppFlow<HyperliquidDetail>,
  ): Promise<string> => {
    if (!flow.current().termsAcknowledged) {
      fail(flow, "invalid-input", "terms not acknowledged");
    }
    if (provider.clock.skew() === undefined) {
      await provider.markets.mids();
    }
    provider.clock.assertSkew();
    const owner = await provider.agents.owner(group);
    const { role } = await provider.account.role(owner);
    provider.clock.assertSkew();
    if (role === "missing") {
      fail(flow, "deposit-required", "deposit to Hyperliquid");
    }
    if (role !== "user") {
      fail(flow, "invalid-input", `a ${role} account cannot approve agents`);
    }
    return owner;
  };

  // A same-name POST may displace a previous key even if the response is lost.
  const suspend = (agents: ReadonlyArray<SessionInfo>): void => {
    for (const agent of agents) {
      provider.agents.unmarkEnabled(agent.address);
    }
  };

  /** Approve the agent on Hyperliquid, then verify it is listed — resumable through `verify`. */
  const approveAgent = async (
    group: AppGroup,
    flow: HyperliquidFlow,
    owner: string,
    agent: SessionInfo,
    previous: ReadonlyArray<SessionInfo>,
  ): Promise<void> => {
    if (!verifyOnly(flow.current())) {
      flow.write({ step: "approve-agent" });
      /* The kernel binds validity by signing `"<name> valid_until <ms>"` in agentName — the
         exchange reads the suffix, not a separate field (docs §Approve an API wallet). The
         `valid_until` always comes from the kernel record, never a fresh clock read. */
      const pending = await userSigned.approveAgent(
        group,
        {
          agentAddress: agent.address,
          agentName: `${agent.name} valid_until ${agent.validUntil}`,
        },
        async () => {
          active(flow);
          flow.write({ requestId: undefined });
          await flow.recordSubmission(options.network, agent.address);
          active(flow);
          suspend(previous);
          flow.write({ step: "verify" });
        },
      );
      if (flow.stale()) {
        options.requests.reject(pending.requestId);
      }
      flow.write({ requestId: pending.requestId });
      try {
        const outcome = await pending.outcome;
        active(flow);
        /* A lost approve POST means the action may have committed — go to verify instead of
           treating it as a failure; the agent is kept while it may be live. */
        if (outcome.kind === "unknown") {
          options.logger.warn("hyperliquid approveAgent outcome unknown — verifying by listing");
        }
      } catch (error) {
        // Only pre-dispatch failures and explicit venue rejections prove the key is unused.
        if (
          !flow.stale() &&
          (flow.current().step === "approve-agent" ||
            (error instanceof HyperliquidError && error.category === "rejected"))
        ) {
          await deleteAgent(agent.address);
          flow.write({
            status: "disabled",
            agent: undefined,
            step: undefined,
            requestId: undefined,
            error: errorOf(error),
          });
        }
        throw error;
      }
    }
    flow.write({ step: "verify", error: undefined });
    const confirmed = await poll(
      flow,
      async () => (await readListing(owner, agent)) === "confirmed",
    );
    if (!confirmed) {
      fail(flow, unconfirmed.category, unconfirmed.message);
    }
  };

  /** The builder step: request approveBuilderFee when HL has not confirmed `f` yet. */
  const approveBuilderStep = async (
    group: AppGroup,
    flow: HyperliquidFlow,
    owner: string,
  ): Promise<"approved" | "declined"> => {
    const { builder } = options;
    if (builder === undefined || flow.current().builder === "approved") {
      return "approved";
    }
    const fee = builder.feeRateTenthsBps;
    const approved = await provider.account.maxBuilderFee(owner, builder.address.toLowerCase());
    active(flow);
    if (approved >= fee) {
      return "approved";
    }
    /* A decline persists until an approval replaces it: renew and re-enable finish without a
       builder instead of re-asking; only the explicit approveBuilder flow asks again. */
    if (flow.wasBuilderDeclined() || flow.current().builder === "declined") {
      return "declined";
    }
    flow.write({ step: "approve-builder" });
    const pending = await userSigned.approveBuilderFee(group, {
      builder: builder.address,
      maxFeeRate: feeRate(fee),
    });
    if (flow.stale()) {
      options.requests.reject(pending.requestId);
    }
    flow.write({ requestId: pending.requestId });
    try {
      await pending.outcome;
    } catch (error) {
      flow.write({ requestId: undefined });
      if (error instanceof HyperliquidError && error.category === "approval-rejected") {
        /* A user refusal is not a failure: enable without the builder and record the
           decline so reconcile never re-asks. */
        return "declined";
      }
      throw error;
    }
    flow.write({ requestId: undefined });
    if (!(await waitBuilderFee(flow, owner, builder.address.toLowerCase(), fee))) {
      /* The agent is live on Hyperliquid — keep it; the next enable resumes at this step. */
      fail(flow, "unavailable", "the builder fee approval never confirmed");
    }
    return "approved";
  };

  const commit = async (
    flow: HyperliquidFlow,
    agent: SessionInfo,
    others: ReadonlyArray<SessionInfo>,
    builder: "approved" | "declined",
  ): Promise<void> => {
    for (const old of others) {
      if (old.address !== agent.address) {
        active(flow);
        provider.agents.unmarkEnabled(old.address);
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential kernel cleanup.
        await deleteAgent(old.address);
      }
    }
    await provider.agents.refresh();
    active(flow);
    const remaining = agent.validUntil - options.now();
    if (remaining <= 0 || provider.agents.rejected(agent.address)) {
      flow.write({ status: "needs-reauthorization", step: undefined, requestId: undefined });
      fail(flow, "reauthorization-required", "the agent expired or was rejected");
    }
    provider.agents.markEnabled(agent.address);
    flow.write({
      status: "enabled",
      agent: detail(agent),
      step: undefined,
      requestId: undefined,
      builder,
      renewalDue: remaining < RENEWAL_WINDOW_MS,
      error: undefined,
    });
  };

  /** A resume after dispatch can only verify the original session, never approve a replacement. */
  const enableFlow = async (
    group: AppGroup,
    flow: HyperliquidFlow,
    input: HyperliquidEnableInput,
    operation: "enable" | "renew",
  ): Promise<void> => {
    const owner = await preconditions(group, flow);
    const agents = await kernelAgents(group);
    const submitted = await flow.lastSubmission(options.network);
    active(flow);
    const state = flow.current();
    let agent = agents.find((a) => a.address === state.agent?.address);
    // The caller can beat unlock reconciliation. Never replace an unresolved submission.
    const pending = agents.find((a) => a.address === submitted && a.validUntil > options.now());
    if (
      pending !== undefined &&
      (pending.address !== flow.wasEnabledAgent() ||
        (operation === "enable" && agent === undefined))
    ) {
      agent = pending;
      flow.write({ step: "verify", agent: detail(pending) });
      if (operation === "renew") {
        fail(flow, unconfirmed.category, unconfirmed.message);
      }
    }
    if (agent === undefined) {
      if (verifyOnly(state)) {
        fail(flow, "unavailable", "the pending agent is no longer in the kernel");
      }
      const address = await wallet().create({
        scheme: "hyperliquid-l1-agent",
        owner: group,
        scope: options.network,
        name: options.agentName,
        validUntil: options.now() + AGENT_VALID_MS,
        limits: input.limits,
        verify: input.verify,
      });
      const created = await kernelAgents(group);
      if (flow.stale()) {
        await deleteAgent(address);
      }
      agent = created.find((a) => a.address.toLowerCase() === address.toLowerCase());
    }
    if (agent === undefined) {
      return fail(flow, "unavailable", "the kernel created no agent");
    }
    active(flow);
    flow.write({ agent: detail(agent) });
    await approveAgent(group, flow, owner, agent, agents);
    active(flow);
    const builder = await approveBuilderStep(group, flow, owner);
    active(flow);
    await commit(flow, agent, agents, builder);
  };

  const setup = async (
    operation: "enable" | "renew",
    { walletId, groupIndex }: AppGroup,
    raw: AppFlow<HyperliquidDetail>,
    input: unknown,
  ): Promise<void> => {
    const group = { walletId, groupIndex };
    const parsed = requireEnableInput(input);
    const flow = await options.hints.track(group, raw);
    active(flow);
    const prior = flow.current();
    if (operation === "enable" && prior.status === "enabled") {
      return;
    }
    if (operation === "renew" && verifyOnly(prior)) {
      fail(flow, unconfirmed.category, unconfirmed.message);
    }
    const old =
      prior.status === "enabled" && prior.agent && provider.agents.enabled(prior.agent.address)
        ? prior.agent
        : undefined;
    if (operation === "renew" || prior.status !== "enabling") {
      flow.write({ status: "enabling", step: "create-agent", agent: undefined, error: undefined });
    }
    try {
      await guard(flow, async () => enableFlow(group, flow, parsed, operation));
    } catch (error) {
      // Never roll back after a possibly successful POST, including a later builder failure.
      const { status, step } = flow.current();
      if (
        old !== undefined &&
        !flow.stale() &&
        (status === "disabled" || step === "create-agent" || step === "approve-agent")
      ) {
        const remaining = await kernelAgents(group);
        active(flow);
        const ttl = old.validUntil - options.now();
        const valid =
          ttl > 0 &&
          remaining.some((a) => a.address === old.address) &&
          !provider.agents.rejected(old.address);
        if (valid) {
          provider.agents.markEnabled(old.address);
        }
        flow.write({
          status: valid ? "enabled" : "needs-reauthorization",
          agent: valid ? old : undefined,
          step: undefined,
          requestId: undefined,
          renewalDue: valid && ttl < RENEWAL_WINDOW_MS,
          error: errorOf(error),
        });
      }
      throw error;
    }
  };

  const enableProvider: AppProvider<HyperliquidDetail> = {
    error: (category, message) => new HyperliquidError(category, message),
    groups: async () => {
      const listed = await wallet().list();
      const seen = new Map<string, AppGroup>();
      for (const agent of listed) {
        if (agent.scheme === "hyperliquid-l1-agent" && agent.scope === options.network) {
          seen.set(`${agent.walletId}/${agent.groupIndex}`, {
            walletId: agent.walletId,
            groupIndex: agent.groupIndex,
          });
        }
      }
      return [...seen.values()];
    },
    enable: async (group, raw, input) => setup("enable", group, raw, input),
    renew: async (group, raw, input) => setup("renew", group, raw, input),
    disable: async (group, { revoke, verify }, raw) => {
      const flow = await options.hints.track(group, raw);
      await guard(flow, async () => {
        await provider.agents.refresh();
        const agents = await kernelAgents(group);
        /* Trading stops first: every kernel agent of the group on this network is deleted
           before the optional revoke runs. */
        for (const agent of agents) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- deletes are sequential cleanup.
          await deleteAgent(agent.address);
        }
        await provider.agents.refresh();
        flow.write({
          status: "disabled",
          agent: undefined,
          step: undefined,
          builder: undefined,
          error: undefined,
        });
        if (revoke) {
          flow.write({ step: "revoke" });
          /* No revoke action exists: a same-name approval deregisters the old agent. A
             throwaway valid for ten minutes does it, and is deleted in every outcome. Creating it
             is the value-moving scheme's approval ceremony — degenerate limits, user-verified. */
          if (!isVerifyFactor(verify)) {
            fail(flow, "invalid-input", "needs a verify factor");
          }
          let throwaway: string | undefined;
          try {
            const address = await wallet().create({
              scheme: "hyperliquid-l1-agent",
              owner: group,
              scope: options.network,
              name: options.agentName,
              validUntil: options.now() + REVOKE_VALID_MS,
              limits: REVOKE_LIMITS,
              verify,
            });
            throwaway = address;
            /* The kernel binding needs the record's own validUntil — a second clock read here
               could drift a millisecond and fail the check. */
            const records = await kernelAgents(group);
            const record = records.find((a) => a.address.toLowerCase() === address.toLowerCase());
            if (record === undefined) {
              throw new HyperliquidError("unavailable", "the kernel created no agent");
            }
            const pending = await userSigned.approveAgent(group, {
              agentAddress: address,
              agentName: `${options.agentName} valid_until ${record.validUntil}`,
            });
            flow.write({ requestId: pending.requestId });
            await pending.outcome;
            flow.write({ requestId: undefined, step: undefined });
          } catch (error) {
            flow.write({
              step: "revoke",
              requestId: undefined,
              error: errorOf(error),
            });
            throw error;
          } finally {
            if (throwaway !== undefined) {
              await deleteAgent(throwaway);
            }
          }
        }
      });
    },
    cancel: async (group, raw) => {
      /* The checks and the request rejection write nothing — they run on `raw` first so the
         pending request ends in the same tick the host called `cancel`. */
      const state = raw.current();
      if (state.status !== "enabling") {
        throw new HyperliquidError("invalid-input", "no enablement flow is running");
      }
      if (state.agent !== undefined && provider.agents.enabled(state.agent.address)) {
        throw new HyperliquidError("invalid-input", "the recorded agent is already enabled");
      }
      if (state.requestId !== undefined) {
        /* A request the flow opened but the host never approved just ends. */
        options.requests.reject(state.requestId);
      }
      const flow = await options.hints.track(group, raw);
      if (verifyOnly(state)) {
        // Cancellation stops polling, but cannot roll back a dispatched approval.
        flow.write({ step: "verify", requestId: undefined, error: unconfirmed });
        return;
      }
      const agents = await kernelAgents(group);
      active(flow);
      for (const agent of agents) {
        /* Only the flow's own unenabled agent is an orphan — during a renew the old enabled
           agent names another address and is never touched. */
        if (
          agent.address.toLowerCase() === state.agent?.address.toLowerCase() &&
          !provider.agents.enabled(agent.address)
        ) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one delete.
          await deleteAgent(agent.address);
        }
      }
      const restored = agents.find(
        (a) =>
          provider.agents.enabled(a.address) &&
          !provider.agents.rejected(a.address) &&
          a.validUntil > options.now(),
      );
      if (restored === undefined) {
        flow.write({
          status: "disabled",
          step: undefined,
          requestId: undefined,
          agent: undefined,
          error: undefined,
        });
      } else {
        flow.write({
          status: "enabled",
          agent: detail(restored),
          step: undefined,
          requestId: undefined,
          renewalDue: restored.validUntil - options.now() < RENEWAL_WINDOW_MS,
          error: undefined,
        });
      }
    },
    reconcile: async (group, raw) => {
      const state = raw.current();
      if (
        state.requestId !== undefined ||
        (state.error === undefined && (state.step === "create-agent" || state.step === "verify"))
      ) {
        return;
      }
      const flow = await options.hints.track(group, raw);
      const owner = await provider.agents.owner(group);
      const agents = await kernelAgents(group);
      const submitted = await flow.lastSubmission(options.network);
      active(flow);
      const now = options.now();
      const live = agents
        .filter((a) => a.validUntil > now)
        .sort((a, b) => b.validUntil - a.validUntil);
      const pending =
        submitted === flow.wasEnabledAgent()
          ? undefined
          : live.find((a) => a.address === submitted);
      const newest = pending ?? live[0];
      if (newest === undefined) {
        /* Every kernel agent expired or none exist: a group whose persisted record names an
           enabled agent needs reauthorization; a group that never enabled is disabled. */
        for (const agent of agents) {
          active(flow);
          // oxlint-disable-next-line eslint/no-await-in-loop -- orphan cleanup is sequential.
          await deleteAgent(agent.address);
        }
        flow.write({
          status: flow.wasEnabledAgent() === undefined ? "disabled" : "needs-reauthorization",
          agent: undefined,
          step: undefined,
          builder: undefined,
        });
        return;
      }
      const result = await readListing(owner, newest);
      active(flow);
      // Reconcile shares the generation of a concurrent approval. Its reply may be older.
      if (flow.current() !== state) {
        return;
      }
      if (result !== "confirmed") {
        if (
          result === "mismatch" ||
          submitted === newest.address ||
          flow.wasEnabledAgent() === newest.address
        ) {
          suspend(agents);
          flow.write({
            status: "enabling",
            step: "verify",
            agent: detail(newest),
            error: unconfirmed,
          });
        } else if (now - newest.createdAt < ORPHAN_AGE_MS) {
          flow.write({ status: "enabling", step: "approve-agent", agent: detail(newest) });
        } else {
          await deleteAgent(newest.address);
          flow.write({
            status: flow.wasEnabledAgent() === undefined ? "disabled" : "needs-reauthorization",
            agent: undefined,
            builder: undefined,
          });
        }
        return;
      }
      if (provider.agents.rejected(newest.address)) {
        /* Latched by the exchange path: Hyperliquid refuses this agent — renew, never reuse. */
        flow.write({ status: "needs-reauthorization", step: undefined, requestId: undefined });
        return;
      }
      const { builder } = options;
      const approved =
        builder === undefined ||
        (await provider.account.maxBuilderFee(owner, builder.address.toLowerCase())) >=
          builder.feeRateTenthsBps;
      active(flow);
      if (!approved && !flow.wasBuilderDeclined()) {
        flow.write({ status: "enabling", step: "approve-builder", agent: detail(newest) });
        return;
      }
      await commit(flow, newest, agents, approved ? "approved" : "declined");
    },
    authorities: async (group): Promise<ReadonlyArray<AppAuthority>> => {
      const { builder } = options;
      if (builder === undefined) {
        return [];
      }
      const owner = await provider.agents.owner(group);
      const approved = await provider.account.maxBuilderFee(owner, builder.address.toLowerCase());
      if (approved <= 0) {
        return [];
      }
      /* `disable({ revoke: true })` only clears the agent — the builder-fee approval stays on
         HyperCore until an `approveBuilderFee` to zero, which no engine surface reaches. */
      return [
        {
          kind: "builder-fee",
          network: options.network,
          account: owner,
          holder: builder.address,
          limit: approved.toString(),
          revoke: "none",
        },
      ];
    },
  };
  return {
    provider: enableProvider,
    approveBuilder: async (group, raw) => {
      const flow = await options.hints.track(group, raw);
      /* The group must be trading before a late consent is even asked — the check the
         controller used to run before the provider's own `no builder` guard. */
      if (flow.current().status !== "enabled") {
        throw new HyperliquidError("invalid-input", "the group is not enabled");
      }
      const { builder } = options;
      if (builder === undefined) {
        throw new HyperliquidError("invalid-input", "no builder is configured");
      }
      const fee = builder.feeRateTenthsBps;
      const owner = await provider.agents.owner(group);
      if ((await provider.account.maxBuilderFee(owner, builder.address.toLowerCase())) >= fee) {
        flow.write({ builder: "approved" });
        return;
      }
      const pending = await userSigned.approveBuilderFee(group, {
        builder: builder.address,
        maxFeeRate: feeRate(fee),
      });
      flow.write({ requestId: pending.requestId });
      try {
        await pending.outcome;
      } catch (error) {
        flow.write({ requestId: undefined });
        if (error instanceof HyperliquidError && error.category === "approval-rejected") {
          flow.write({ builder: "declined" });
          return;
        }
        throw error;
      }
      flow.write({ requestId: undefined });
      if (!(await waitBuilderFee(flow, owner, builder.address.toLowerCase(), fee))) {
        fail(flow, "unavailable", "the builder fee approval never confirmed");
      }
      flow.write({ builder: "approved" });
    },
  };
}

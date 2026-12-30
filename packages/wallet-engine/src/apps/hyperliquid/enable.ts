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

import { RequestEndedError } from "../spi.ts";
import type {
  AppAuthority,
  AppFlow,
  AppGroup,
  AppProvider,
  EngineLogger,
  SetTimer,
} from "../spi.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidErrorCategory } from "./errors.ts";
import type { HyperliquidProvider, HyperliquidProviderInternals } from "./provider.ts";
import type {
  HyperliquidDetail,
  HyperliquidFlow,
  HyperliquidHints,
  HyperliquidStep,
} from "./state.ts";
import type { HyperliquidUserSigned } from "./user-signed.ts";

/** Hyperliquid's own bound is 180 days; 179 keeps a day of slack inside it (research §Agents). */
const AGENT_VALID_MS = 179 * 24 * 60 * 60 * 1000;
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
 * shape — every call may reach the create step, including a resume that lost its agent.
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

const submitted = (step: HyperliquidStep | undefined) =>
  step === "verify" || step === "approve-builder";

const recordedAgent = (state: HyperliquidDetail, live: ReadonlyArray<SessionInfo>) => {
  const address = state.agent?.address.toLowerCase();
  return live.find((a) => a.address.toLowerCase() === address);
};

// A group switch revokes signing authority, not the original group's read-only reconciliation.
const checkReconciliation = (flow: HyperliquidFlow) => {
  if (flow.stale()) {
    throw new RequestEndedError("invalidated", "the app flow ended", false);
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

  /** Poll `extraAgents` until the agent address is listed or the verify window lapses. */
  const waitListed = async (
    owner: string,
    address: string,
    flow: HyperliquidFlow,
  ): Promise<boolean> => {
    const deadline = options.now() + VERIFY_TIMEOUT_MS;
    while (options.now() <= deadline) {
      checkReconciliation(flow);
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential polls are the protocol.
      const agents = await provider.account.extraAgents(owner);
      if (agents.some((a) => a.address.toLowerCase() === address)) {
        return true;
      }
      if (options.now() <= deadline) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential polls are the protocol.
        await sleep(VERIFY_POLL_MS);
      }
    }
    return false;
  };

  const waitBuilderFee = async (owner: string, builder: string, f: number): Promise<boolean> => {
    const deadline = options.now() + VERIFY_TIMEOUT_MS;
    while (options.now() <= deadline) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- sequential polls are the protocol.
      const approved = await provider.account.maxBuilderFee(owner, builder);
      if (approved >= f) {
        return true;
      }
      if (options.now() <= deadline) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- sequential polls are the protocol.
        await sleep(VERIFY_POLL_MS);
      }
    }
    return false;
  };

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
    if (role === "missing") {
      fail(flow, "deposit-required", "deposit to Hyperliquid");
    }
    if (role !== "user") {
      fail(flow, "invalid-input", `a ${role} account cannot approve agents`);
    }
    return owner;
  };

  // The injected transport can synchronously cancel before it even returns its promise.
  const dispatching = new Set<string>();

  /** A lost POST resolves `unknown`, so only a definitive failure reaches orphan cleanup. */
  const approveAgent = async (group: AppGroup, flow: HyperliquidFlow, agent: SessionInfo) => {
    flow.write({ step: "approve-agent" });
    // The kernel binds the expiry from its own record, not a fresh clock read.
    const pending = await userSigned.approveAgent(
      group,
      {
        agentAddress: agent.address,
        agentName: `${options.agentName} valid_until ${agent.validUntil}`,
      },
      {
        ...flow,
        dispatching: () => {
          dispatching.add(agent.address);
          const previous = flow.wasEnabledAgent();
          if (previous !== undefined) {
            provider.agents.suspend(previous);
          }
        },
      },
    );
    try {
      await pending.outcome;
      flow.write({ step: "verify", requestId: undefined });
    } finally {
      dispatching.delete(agent.address);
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
    if ((await provider.account.maxBuilderFee(owner, builder.address.toLowerCase())) >= fee) {
      return "approved";
    }
    /* A decline persists until an approval replaces it: renew and re-enable finish without a
       builder instead of re-asking; only the explicit approveBuilder flow asks again. */
    if (flow.wasBuilderDeclined() || flow.current().builder === "declined") {
      return "declined";
    }
    flow.write({ step: "approve-builder" });
    const pending = await userSigned.approveBuilderFee(
      group,
      {
        builder: builder.address,
        maxFeeRate: feeRate(fee),
      },
      flow,
    );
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
    if (!(await waitBuilderFee(owner, builder.address.toLowerCase(), fee))) {
      /* The agent is live on Hyperliquid — keep it; the next enable resumes at this step. */
      fail(flow, "unavailable", "the builder fee approval never confirmed");
    }
    return "approved";
  };

  /**
   * The enable state machine — every step writes; a failure leaves a resumable state. `input`
   * supplies the kernel ceremony: the limits the approval prompt binds into the record and the
   * factor that proves it. A resume past `create-agent` never reaches them again.
   */
  const enableFlow = async (
    group: AppGroup,
    flow: HyperliquidFlow,
    input: HyperliquidEnableInput,
    mode: "enable" | "renew",
  ): Promise<void> => {
    if (mode === "enable" && flow.current().status !== "enabling") {
      flow.write({ status: "enabling", step: "create-agent", error: undefined });
    }
    const owner = await preconditions(group, flow);
    const agents = await kernelAgents(group);
    const now = options.now();
    const live = agents.filter((a) => a.validUntil > now);
    const state = flow.current();
    // A cancelled POST can finish with a definitive rejection before the caller retries.
    if (submitted(state.step) && recordedAgent(state, live) === undefined) {
      flow.assertActive();
      await enableProvider.reconcile(group, flow);
      if (mode === "enable" && flow.current().status === "enabled") {
        return;
      }
    }
    const previous = flow.current();
    const resume = submitted(previous.step);
    const renew = mode === "renew" && !resume;
    if (renew || previous.status !== "enabling") {
      flow.assertActive();
      flow.write({ status: "enabling", step: "create-agent", agent: undefined, error: undefined });
    }
    let agent = recordedAgent(flow.current(), live);
    let created: string | undefined;
    try {
      if (agent === undefined && !resume) {
        flow.assertActive();
        created = await wallet().create({
          scheme: "hyperliquid-l1-agent",
          owner: group,
          scope: options.network,
          name: options.agentName,
          validUntil: now + AGENT_VALID_MS,
          limits: input.limits,
          verify: input.verify,
        });
        const address = created.toLowerCase();
        const listed = await kernelAgents(group);
        agent = listed.find((a) => a.address.toLowerCase() === address);
      }
      if (agent === undefined) {
        fail(flow, "unavailable", "the kernel created no agent");
      }
      flow.write({
        agent: {
          address: agent.address,
          name: agent.name,
          validUntil: agent.validUntil,
          network: agent.scope,
        },
      });
      if (!resume) {
        await approveAgent(group, flow, agent);
      }
    } catch (error) {
      const refused =
        error instanceof HyperliquidError &&
        (error.category === "approval-rejected" || error.category === "rejected");
      const orphan = created ?? (refused ? agent?.address : undefined);
      if (orphan !== undefined) {
        await deleteAgent(orphan);
      }
      // Only a definitive failure before verification can restore the previously enabled key.
      if (renew || orphan !== undefined) {
        if (
          renew &&
          previous.status === "enabled" &&
          previous.agent !== undefined &&
          !flow.stale()
        ) {
          provider.agents.markEnabled(previous.agent.address);
        }
        flow.write({
          status: renew ? previous.status : "disabled",
          agent: renew ? previous.agent : undefined,
          step: undefined,
          requestId: undefined,
          error: errorOf(error),
        });
      }
      throw error;
    }
    const older = agents.filter((a) => a.address !== agent.address);
    const listed = await waitListed(owner, agent.address.toLowerCase(), flow);
    checkReconciliation(flow);
    if (!listed) {
      // An unlisted replacement may already have displaced the old key. Reconcile both on unlock.
      if (older.length === 0 && mode === "enable" && !resume) {
        flow.write({ status: "disabled", step: undefined });
        await deleteAgent(agent.address);
      }
      fail(flow, "unavailable", "the agent never appeared on Hyperliquid");
    }
    for (const old of older) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- retire only confirmed replacements.
      await deleteAgent(old.address);
    }
    const builderState = await approveBuilderStep(group, flow, owner);
    /* `require` filters the verified list — the agent created above is only kernel-known until a
       refresh lands it there; without this, trading right after enable threw not-enabled. */
    await provider.agents.refresh();
    checkReconciliation(flow);
    provider.agents.markEnabled(agent.address);
    flow.write({
      status: "enabled",
      step: undefined,
      requestId: undefined,
      builder: builderState,
      renewalDue: agent.validUntil - options.now() < RENEWAL_WINDOW_MS,
      error: undefined,
    });
  };

  const run =
    (mode: "enable" | "renew"): AppProvider<HyperliquidDetail>["enable"] =>
    async (group, raw, input) => {
      const parsed = requireEnableInput(input);
      const flow = await options.hints.track(group, raw);
      await guard(flow, async () => enableFlow(group, flow, parsed, mode));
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
    enable: run("enable"),
    renew: run("renew"),
    disable: async (group, { revoke, verify }, raw) => {
      const flow = await options.hints.track(group, raw);
      await guard(flow, async () => {
        flow.assertActive();
        await provider.agents.refresh();
        const agents = await kernelAgents(group);
        /* Trading stops first: every kernel agent of the group on this network is deleted
           before the optional revoke runs. */
        for (const agent of agents) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- deletes are sequential cleanup.
          await deleteAgent(agent.address);
        }
        await provider.agents.refresh();
        flow.write({ status: "disabled", agent: undefined, builder: undefined, error: undefined });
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
            flow.assertActive();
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
            const pending = await userSigned.approveAgent(
              group,
              {
                agentAddress: address,
                agentName: `${options.agentName} valid_until ${record.validUntil}`,
              },
              flow,
            );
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
      const state = raw.current();
      if (state.status !== "enabling") {
        throw new HyperliquidError("invalid-input", "no enablement flow is running");
      }
      if (state.agent !== undefined && provider.agents.enabled(state.agent.address)) {
        throw new HyperliquidError("invalid-input", "the recorded agent is already enabled");
      }
      if (
        submitted(state.step) ||
        (state.agent !== undefined && dispatching.has(state.agent.address))
      ) {
        // A submitted approval cannot be rolled back. Resume from venue evidence only.
        raw.write({ step: "verify", requestId: undefined });
        return;
      }
      const flow = await options.hints.track(group, raw);
      const agents = await kernelAgents(group);
      for (const agent of agents) {
        if (
          agent.address.toLowerCase() === state.agent?.address.toLowerCase() &&
          !provider.agents.enabled(agent.address)
        ) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one delete.
          await deleteAgent(agent.address);
        }
      }
      /* Restore what remains: a renew's old agent is still live and enabled — a fresh enable
           leaves nothing and the group goes disabled. */
      const [restored] = agents
        .filter((a) => provider.agents.enabled(a.address) && a.validUntil > options.now())
        .sort((a, b) => b.validUntil - a.validUntil);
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
          agent: {
            address: restored.address,
            name: restored.name,
            validUntil: restored.validUntil,
            network: restored.scope,
          },
          step: undefined,
          requestId: undefined,
          renewalDue: restored.validUntil - options.now() < RENEWAL_WINDOW_MS,
          error: undefined,
        });
      }
    },
    reconcile: async (group, raw) => {
      const flow = await options.hints.track(group, raw);
      const owner = await provider.agents.owner(group);
      const agents = await kernelAgents(group);
      const listed = await provider.account.extraAgents(owner);
      checkReconciliation(flow);
      const now = options.now();
      const onHl = new Set(listed.map((a) => a.address.toLowerCase()));
      const live = agents
        .filter((a) => a.validUntil > now)
        .sort((a, b) => b.validUntil - a.validUntil);
      const state = flow.current();
      const listedAgent = (agent: SessionInfo) => onHl.has(agent.address.toLowerCase());
      const verifying = submitted(state.step);
      const pending = verifying ? recordedAgent(state, live) : undefined;
      // Only a live submission can still be awaiting its listing. If it was deleted after
      // rejection, restore a listed key, never prompt to approve an unlisted predecessor.
      if (pending !== undefined && !listedAgent(pending)) {
        return;
      }
      const restoring = verifying || state.status === "needs-reauthorization";
      const newest = pending ?? (restoring ? live.find(listedAgent) : live[0]);
      if (newest === undefined || !listedAgent(newest)) {
        // An empty listing blocks restoration but does not shorten a live key's orphan grace period.
        const withinGrace = (agent: SessionInfo) => now - agent.createdAt < ORPHAN_AGE_MS;
        if (newest !== undefined && withinGrace(newest)) {
          flow.write({
            status: "enabling",
            step: "approve-agent",
            agent: {
              address: newest.address,
              name: newest.name,
              validUntil: newest.validUntil,
              network: newest.scope,
            },
          });
          return;
        }
        for (const agent of agents) {
          if (agent.validUntil <= now || (!listedAgent(agent) && !withinGrace(agent))) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- orphan cleanup is sequential.
            await deleteAgent(agent.address);
          }
        }
        flow.write({
          status: flow.wasEnabledAgent() === undefined ? "disabled" : "needs-reauthorization",
          step: undefined,
          requestId: undefined,
          agent: undefined,
          builder: undefined,
        });
        return;
      }
      /* The newest live agent is listed: it is the enabled one; every other agent is an
         orphan and is deleted. */
      for (const agent of agents) {
        if (agent.address.toLowerCase() !== newest.address.toLowerCase()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- orphan cleanup is sequential.
          await deleteAgent(agent.address);
        }
      }
      if (provider.agents.rejected(newest.address)) {
        /* Latched by the exchange path: Hyperliquid refuses this agent — renew, never reuse. */
        flow.write({ status: "needs-reauthorization", step: undefined, requestId: undefined });
        return;
      }
      const { builder } = options;
      const builderConfirmed =
        builder !== undefined &&
        (await provider.account.maxBuilderFee(owner, builder.address.toLowerCase())) >=
          builder.feeRateTenthsBps;
      if (builder !== undefined && !builderConfirmed) {
        if (flow.wasBuilderDeclined()) {
          /* The user already refused the approval — enabled without it, no new request. */
          await provider.agents.refresh();
          provider.agents.markEnabled(newest.address);
          flow.write({
            status: "enabled",
            step: undefined,
            agent: {
              address: newest.address,
              name: newest.name,
              validUntil: newest.validUntil,
              network: newest.scope,
            },
            builder: "declined",
            renewalDue: newest.validUntil - now < RENEWAL_WINDOW_MS,
            error: undefined,
          });
          return;
        }
        flow.write({
          status: "enabling",
          step: "approve-builder",
          agent: {
            address: newest.address,
            name: newest.name,
            validUntil: newest.validUntil,
            network: newest.scope,
          },
        });
        return;
      }
      /* Same rule as the flow: the registry's verified list must see the agent before
         markEnabled, or `require` reports not-enabled for an enabled group. */
      await provider.agents.refresh();
      provider.agents.markEnabled(newest.address);
      flow.write({
        status: "enabled",
        step: undefined,
        agent: {
          address: newest.address,
          name: newest.name,
          validUntil: newest.validUntil,
          network: newest.scope,
        },
        ...(builder === undefined || builderConfirmed ? { builder: "approved" as const } : {}),
        renewalDue: newest.validUntil - now < RENEWAL_WINDOW_MS,
        error: undefined,
      });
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
      const pending = await userSigned.approveBuilderFee(
        group,
        {
          builder: builder.address,
          maxFeeRate: feeRate(fee),
        },
        flow,
      );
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
      if (!(await waitBuilderFee(owner, builder.address.toLowerCase(), fee))) {
        fail(flow, "unavailable", "the builder fee approval never confirmed");
      }
      flow.write({ builder: "approved" });
    },
  };
}

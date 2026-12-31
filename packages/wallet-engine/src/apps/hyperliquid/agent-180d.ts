/** Lazily loaded 180-day agent lifecycle and enablement state machine. */
import type { VerifyFactor, Wallet } from "@qntx/wallet";
import type {
  HyperliquidAgentLimits,
  HyperliquidNetwork,
  SessionInfo,
} from "@qntx/wallet/protocol";
import { sessions } from "@qntx/wallet/sessions";

import { formatDecimal, RequestEndedError } from "../spi.ts";
import type {
  AppFlow,
  AppGroup,
  AppGroupPatch,
  AppProvider,
  EngineLogger,
  SetTimer,
} from "../spi.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidProvider, HyperliquidProviderInternals } from "./provider.ts";
import type {
  HyperliquidDetail,
  HyperliquidFlow,
  HyperliquidHints,
  HyperliquidStep,
} from "./state.ts";
import type { HyperliquidUserSigned } from "./user-signed.ts";
import {
  assertClock,
  groupKey,
  invalid,
  isRecord,
  pollUntil,
  sameGroup,
  unavailable,
} from "./wire.ts";

const DAY = 86_400_000;
const AGENT_VALID_MS = 180 * DAY;
const REVOKE_VALID_MS = 600_000;
const RENEWAL_WINDOW_MS = 14 * DAY;
const ORPHAN_AGE_MS = 600_000;
const scheme = "hyperliquid-l1-agent";

type Patch = AppGroupPatch<HyperliquidDetail>;
type Flow = AppFlow<HyperliquidDetail>;
type Builder = { readonly address: string; readonly feeRateTenthsBps: number };
export type HyperliquidEnableInput = {
  readonly limits: HyperliquidAgentLimits;
  readonly verify: VerifyFactor;
};
export type HyperliquidEnableOptions = {
  readonly wallet: Wallet;
  readonly provider: Omit<HyperliquidProvider, "approveBuilder"> & HyperliquidProviderInternals;
  readonly userSigned: HyperliquidUserSigned;
  readonly network: HyperliquidNetwork;
  readonly agentName: string;
  readonly builder?: Builder;
  readonly now: () => number;
  readonly setTimer: SetTimer;
  readonly logger: EngineLogger;
  readonly hints: HyperliquidHints;
};

const factor = (v: unknown): v is HyperliquidEnableInput["verify"] =>
  isRecord(v) &&
  (v["kind"] === "hardware" ||
    v["kind"] === "passkey" ||
    (v["kind"] === "password" && typeof v["password"] === "string"));

const limits = (v: unknown): v is HyperliquidAgentLimits =>
  isRecord(v) &&
  typeof v["notional"] === "string" &&
  Number.isInteger(v["maxLeverage"]) &&
  Array.isArray(v["assets"]) &&
  v["assets"].every(
    (a) => isRecord(a) && Number.isInteger(a["asset"]) && typeof a["size"] === "string",
  );

const errorOf = (error: unknown) => ({
  category: error instanceof HyperliquidError ? error.category : "unavailable",
  message: error instanceof Error ? error.message : String(error),
});

const agentView = ({ address, name, validUntil, scope }: SessionInfo) => ({
  address,
  name,
  validUntil,
  network: scope,
});

const disabledPatch = (extra: Patch): Patch => ({ status: "disabled", agent: undefined, ...extra });
const enabledPatch = (agent: SessionInfo, now: number, extra: Patch): Patch => ({
  status: "enabled",
  agent: agentView(agent),
  step: undefined,
  error: undefined,
  renewalDue: agent.validUntil - now < RENEWAL_WINDOW_MS,
  ...extra,
});
const byExpiry = (a: SessionInfo, b: SessionInfo) => b.validUntil - a.validUntil;
const matches = (agent: { address: string }, address?: string) =>
  agent.address.toLowerCase() === address?.toLowerCase();
const submitted = (step: HyperliquidStep | undefined) =>
  step === "verify" || step === "approve-builder";

/** Exact match on address, name, and validUntil; conflicting or duplicate rows never confirm. */
const listing = (rows: unknown, agent: SessionInfo): "confirmed" | "missing" | "mismatch" => {
  if (!Array.isArray(rows)) {
    return "mismatch";
  }
  let found = false;
  for (const row of rows) {
    if (!isRecord(row) || typeof row["address"] !== "string") {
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

function unconfirmed(flow: Flow, message: string): never {
  const error = new HyperliquidError("unavailable", message);
  flow.write({ error: errorOf(error) });
  throw error;
}

export function createHyperliquidEnableImpl(options: HyperliquidEnableOptions): {
  readonly provider: AppProvider<HyperliquidDetail>;
  readonly approveBuilder: (group: AppGroup, flow: Flow) => Promise<void>;
} {
  const { provider, userSigned, builder, network, agentName, now, logger, hints } = options;
  const { agents, account } = provider;
  const dispatching = new Set<string>();
  const wallet = () => sessions(options.wallet);

  const active = (flow: Flow) => {
    if (flow.stale() || options.wallet.getSnapshot().vault.status !== "unlocked") {
      throw new RequestEndedError("invalidated", "the app flow ended", false);
    }
  };
  const list = async () => {
    const all = await wallet().list();
    return all.filter((a) => a.scheme === scheme && a.scope === network);
  };
  const kernelAgents = async (group: AppGroup) => {
    const listed = await list();
    const owner = await agents.owner(group);
    return listed.filter((a) => sameGroup(a, group) && a.owner.toLowerCase() === owner);
  };
  const create = async (owner: AppGroup, validUntil: number, input: HyperliquidEnableInput) =>
    wallet().create({
      scheme,
      owner,
      scope: network,
      name: agentName,
      validUntil,
      ...input,
    });
  const created = async (group: AppGroup, address: string, expectedValidUntil?: number) => {
    const records = await kernelAgents(group);
    const hit = records.find((a) => matches(a, address));
    if (!hit) {
      unavailable("agent not listed");
    }
    if (expectedValidUntil !== undefined && hit.validUntil !== expectedValidUntil) {
      unavailable("agent expiry mismatch");
    }
    return hit;
  };
  const remove = async (address: string) => {
    try {
      await wallet().delete(address);
    } catch (error) {
      logger.warn(`hyperliquid agent ${address} delete failed`, error);
    }
  };
  const suspend = (rows: ReadonlyArray<SessionInfo>) => {
    for (const row of rows) {
      agents.suspend(row.address);
    }
  };
  const cleanup = async (listed: ReadonlyArray<SessionInfo>, keep?: string) => {
    for (const agent of listed) {
      if (!matches(agent, keep)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- serialize kernel deletes.
        await remove(agent.address);
      }
    }
  };
  const readListing = async (owner: string, agent: SessionInfo) => {
    try {
      return listing(await account.extraAgents(owner), agent);
    } catch (error) {
      if (
        !(error instanceof HyperliquidError) ||
        !["network", "timeout", "unavailable"].includes(error.category)
      ) {
        throw error;
      }
      return "mismatch";
    }
  };
  const feeApproved = async (owner: string, b: Builder) =>
    (await account.maxBuilderFee(owner, b.address)) >= b.feeRateTenthsBps;
  const canApproveBuilder = (
    fee: number,
    prior: HyperliquidDetail["builder"],
    f: HyperliquidFlow,
  ): boolean =>
    builder !== undefined &&
    fee >= builder.feeRateTenthsBps &&
    prior !== "declined" &&
    !f.wasBuilderDeclined();
  const activeRemoteAgent = async (owner: string, ignore?: string): Promise<boolean> => {
    const rows: unknown = await account.extraAgents(owner);
    if (!Array.isArray(rows)) {
      return true;
    }
    const time = now();
    for (const row of rows) {
      if (!isRecord(row) || typeof row["address"] !== "string") {
        return true;
      }
      if (
        row["name"] === agentName &&
        !matches({ address: row["address"] }, ignore) &&
        (typeof row["validUntil"] !== "number" ||
          !Number.isFinite(row["validUntil"]) ||
          row["validUntil"] > time)
      ) {
        return true;
      }
    }
    return false;
  };

  const markEnabled = async (
    flow: Flow,
    agent: SessionInfo,
    consent: "approved" | "declined",
    time?: number,
  ) => {
    await agents.refresh();
    active(flow);
    const remaining = agent.validUntil - (time ?? now());
    if (remaining <= 0 || agents.rejected(agent.address)) {
      flow.write({ status: "needs-reauthorization", step: undefined, requestId: undefined });
      throw new HyperliquidError("reauthorization-required", "agent expired or rejected");
    }
    agents.markEnabled(agent.address);
    flow.write(enabledPatch(agent, time ?? now(), { builder: consent, requestId: undefined }));
  };

  const approveBuilder = async (
    group: AppGroup,
    flow: HyperliquidFlow,
    owner: string,
    b: Builder,
    explicit: boolean,
  ): Promise<"approved" | "declined"> => {
    if (await feeApproved(owner, b)) {
      return "approved";
    }
    active(flow);
    if (!explicit) {
      if (flow.wasBuilderDeclined() || flow.current().builder === "declined") {
        return "declined";
      }
      flow.write({ step: "approve-builder" });
    }
    const pending = await userSigned.approveBuilderFee(
      group,
      {
        builder: b.address,
        maxFeeRate: `${formatDecimal({ units: BigInt(b.feeRateTenthsBps), scale: 3 })}%`,
      },
      flow,
    );
    try {
      await pending.outcome;
    } catch (error) {
      if (error instanceof HyperliquidError && error.category === "approval-rejected") {
        return "declined";
      }
      throw error;
    } finally {
      flow.write({ requestId: undefined });
    }
    const ok = await pollUntil(options, async () => {
      active(flow);
      return feeApproved(owner, b);
    });
    active(flow);
    if (ok !== true) {
      unconfirmed(flow, "unconfirmed builder fee");
    }
    return "approved";
  };

  const register = async (
    group: AppGroup,
    agent: SessionInfo,
    flow: Flow,
    beforePost?: () => Promise<void>,
  ) =>
    userSigned.approveAgent(
      group,
      {
        agentAddress: agent.address,
        agentName: `${agent.name} valid_until ${agent.validUntil}`,
      },
      beforePost ? { ...flow, dispatching: beforePost } : flow,
    );

  const approveAgent = async (
    group: AppGroup,
    flow: HyperliquidFlow,
    owner: string,
    agent: SessionInfo,
    older: ReadonlyArray<SessionInfo>,
  ) => {
    const resume = submitted(flow.current().step);
    if (!resume) {
      flow.write({ step: "approve-agent" });
      const pending = await register(group, agent, flow, async () => {
        active(flow);
        flow.write({ requestId: undefined });
        await flow.recordSubmission(network, agent.address);
        active(flow);
        dispatching.add(agent.address);
        suspend(older);
        const prev = flow.wasEnabledAgent();
        if (prev !== undefined) {
          agents.suspend(prev);
        }
        flow.write({ step: "verify" });
      });
      try {
        await pending.outcome;
      } catch (error) {
        if (
          !flow.stale() &&
          (flow.current().step === "approve-agent" ||
            (error instanceof HyperliquidError && error.category === "rejected"))
        ) {
          await remove(agent.address);
          flow.write(
            disabledPatch({ step: undefined, requestId: undefined, error: errorOf(error) }),
          );
        }
        throw error;
      } finally {
        dispatching.delete(agent.address);
        flow.write({ requestId: undefined });
      }
    }
    flow.write({ step: "verify", error: undefined });
    const confirmed = await pollUntil(options, async () => {
      active(flow);
      return (await readListing(owner, agent)) === "confirmed";
    });
    active(flow);
    if (confirmed !== true) {
      if (older.length === 0 && !resume) {
        flow.write({ status: "disabled", step: undefined });
        await remove(agent.address);
      }
      unconfirmed(flow, "agent not listed");
    }
  };

  const enableFlow = async (
    group: AppGroup,
    flow: HyperliquidFlow,
    input: HyperliquidEnableInput,
    renew: boolean,
  ) => {
    if (!flow.current().termsAcknowledged) {
      invalid("terms not acknowledged");
    }
    await assertClock(provider);
    active(flow);
    const owner = await agents.owner(group);
    const { role } = await account.role(owner);
    active(flow);
    if (role === "missing") {
      throw new HyperliquidError("deposit-required", "deposit required");
    }
    if (role !== "user") {
      invalid(`cannot enable ${role}`);
    }
    const current = await kernelAgents(group);
    const last = await flow.lastSubmission(network);
    active(flow);
    const state = flow.current();
    let agent = current.find((a) => matches(a, state.agent?.address));
    const pending = current.find((a) => matches(a, last) && a.validUntil > now());
    if (
      pending !== undefined &&
      (!matches(pending, flow.wasEnabledAgent()) || (!renew && agent === undefined))
    ) {
      agent = pending;
      flow.write({ step: "verify", agent: agentView(pending) });
      if (renew) {
        unconfirmed(flow, "agent not listed");
      }
    }
    if (submitted(state.step) && agent === undefined) {
      flow.assertActive();
      await providerFlow.reconcile(group, flow);
      if (!renew && flow.current().status === "enabled") {
        return;
      }
      unconfirmed(flow, "pending agent missing");
    }
    if (agent === undefined) {
      flow.assertActive();
      const expectedExpiry = now() + AGENT_VALID_MS;
      const addr = await create(group, expectedExpiry, input);
      agent = await created(group, addr, expectedExpiry);
    }
    active(flow);
    flow.write({ agent: agentView(agent) });
    const older = current.filter((a) => !matches(a, agent.address));
    await approveAgent(group, flow, owner, agent, older);
    const consent =
      !builder || flow.current().builder === "approved"
        ? "approved"
        : await approveBuilder(group, flow, owner, builder, false);
    active(flow);
    await cleanup(older, agent.address);
    await markEnabled(flow, agent, consent);
  };

  const enable =
    (renew: boolean): AppProvider<HyperliquidDetail>["enable"] =>
    async (group, raw, input) => {
      if (!isRecord(input) || !limits(input["limits"]) || !factor(input["verify"])) {
        invalid();
      }
      const parsed = { limits: input["limits"], verify: input["verify"] };
      const flow = await hints.track(group, raw);
      active(flow);
      const prior = flow.current();
      if (!renew && prior.status === "enabled") {
        return;
      }
      if (renew && submitted(prior.step)) {
        unconfirmed(flow, "agent not listed");
      }
      const old =
        prior.status === "enabled" && prior.agent && agents.enabled(prior.agent.address)
          ? prior.agent
          : undefined;
      try {
        if (renew || prior.status !== "enabling") {
          flow.assertActive();
          flow.write({
            status: "enabling",
            step: "create-agent",
            error: undefined,
            ...(renew && { agent: undefined }),
          });
        }
        await enableFlow(group, flow, parsed, renew);
      } catch (error) {
        const failure = { requestId: undefined, error: errorOf(error) };
        const { status, step } = flow.current();
        if (
          old !== undefined &&
          !flow.stale() &&
          (status === "disabled" || step === "create-agent" || step === "approve-agent")
        ) {
          const remaining = await kernelAgents(group);
          active(flow);
          const ttl = old.validUntil - now();
          const valid =
            ttl > 0 &&
            remaining.some((a) => matches(a, old.address)) &&
            !agents.rejected(old.address);
          if (valid) {
            agents.markEnabled(old.address);
          }
          flow.write({
            status: valid ? "enabled" : "needs-reauthorization",
            agent: valid ? old : undefined,
            step: undefined,
            renewalDue: valid && ttl < RENEWAL_WINDOW_MS,
            ...failure,
          });
        } else if (status === "enabling") {
          flow.write(failure);
        }
        throw error;
      }
    };

  const providerFlow: AppProvider<HyperliquidDetail> = {
    error: (category, message) => new HyperliquidError(category, message),
    groups: async () => {
      const seen = new Map<string, AppGroup>();
      for (const { walletId, groupIndex } of await list()) {
        const group = { walletId, groupIndex };
        seen.set(groupKey(group), group);
      }
      return [...seen.values()];
    },
    enable: enable(false),
    renew: enable(true),
    disable: async (group, { revoke, verify }, raw) => {
      const flow = await hints.track(group, raw);
      flow.assertActive();
      const priorBuilder = flow.current().builder;
      await agents.refresh();
      await cleanup(await kernelAgents(group));
      await agents.refresh();
      if (!revoke) {
        flow.write(disabledPatch({ step: undefined, builder: undefined, error: undefined }));
        return;
      }
      flow.write(disabledPatch({ step: "revoke", error: undefined }));
      let agentRemaining = true;
      let builderRemaining = builder !== undefined;
      let builderApproved = priorBuilder === "approved";
      let address: string | undefined;
      try {
        const owner = await agents.owner(group);
        const lastRevoked = await flow.lastRevoke(network);
        active(flow);
        const verified = factor(verify) ? verify : undefined;
        if (!(await activeRemoteAgent(owner, lastRevoked))) {
          agentRemaining = false;
        } else if (verified === undefined) {
          invalid();
        }
        if (builder !== undefined) {
          const fee = await account.maxBuilderFee(owner, builder.address);
          active(flow);
          builderRemaining = fee > 0;
          builderApproved = canApproveBuilder(fee, priorBuilder, flow);
        }
        if (agentRemaining && verified !== undefined) {
          flow.assertActive();
          address = await create(group, now() + REVOKE_VALID_MS, {
            limits: {
              notional: "0.00000001",
              maxLeverage: 1,
              assets: [{ asset: 0, size: "0.00000001" }],
            },
            verify: verified,
          });
          const pending = await register(group, await created(group, address), flow);
          try {
            await pending.outcome;
          } finally {
            flow.write({ requestId: undefined });
          }
          const cleared = await pollUntil(options, async () => {
            active(flow);
            return !(await activeRemoteAgent(owner, address));
          });
          active(flow);
          if (cleared !== true) {
            throw new Error("agent revocation unconfirmed");
          }
          await flow.recordRevoke(network, address);
          agentRemaining = false;
        }
        if (builder !== undefined && builderRemaining) {
          const pending = await userSigned.approveBuilderFee(
            group,
            { builder: builder.address, maxFeeRate: "0%" },
            flow,
          );
          try {
            await pending.outcome;
          } finally {
            flow.write({ requestId: undefined });
          }
          const cleared = await pollUntil(options, async () => {
            active(flow);
            return (await account.maxBuilderFee(owner, builder.address)) === 0;
          });
          active(flow);
          if (cleared !== true) {
            throw new Error("builder fee revocation unconfirmed");
          }
          builderRemaining = false;
          builderApproved = false;
        }
      } catch (error) {
        if (
          error instanceof RequestEndedError ||
          (error instanceof HyperliquidError && error.category === "invalid-input")
        ) {
          flow.write({ step: "revoke", requestId: undefined, error: errorOf(error) });
          throw error;
        }
        const incomplete = new HyperliquidError(
          "incomplete-revocation",
          error instanceof Error ? error.message : String(error),
          error,
          { agent: agentRemaining, builderFee: builderRemaining },
        );
        flow.write({
          step: "revoke",
          requestId: undefined,
          builder: builderApproved ? "approved" : priorBuilder,
          error: errorOf(incomplete),
        });
        throw incomplete;
      } finally {
        if (address !== undefined) {
          await remove(address);
        }
      }
      try {
        await flow.clearRevoke(network);
      } catch (error) {
        logger.warn("hyperliquid revoke marker clear failed", error);
      }
      flow.write(
        disabledPatch({
          step: undefined,
          requestId: undefined,
          builder: undefined,
          error: undefined,
        }),
      );
    },
    cancel: async (group, raw) => {
      const { status, agent, step } = raw.current();
      if (status !== "enabling" || (agent && agents.enabled(agent.address))) {
        invalid("not enabling");
      }
      if (submitted(step) || (agent !== undefined && dispatching.has(agent.address))) {
        raw.write({ step: "verify", requestId: undefined });
        return;
      }
      const flow = await hints.track(group, raw);
      const current = await kernelAgents(group);
      active(flow);
      const orphan = current.find((a) => matches(a, agent?.address));
      if (orphan && !agents.enabled(orphan.address)) {
        await remove(orphan.address);
      }
      const [old] = current
        .filter((a) => a !== orphan && agents.enabled(a.address) && a.validUntil > now())
        .sort(byExpiry);
      flow.write(
        old
          ? enabledPatch(old, now(), { requestId: undefined })
          : disabledPatch({ step: undefined, requestId: undefined, error: undefined }),
      );
    },
    reconcile: async (group, raw) => {
      const state = raw.current();
      if (
        state.requestId !== undefined ||
        (state.error === undefined && (state.step === "create-agent" || state.step === "verify"))
      ) {
        return;
      }
      const flow = await hints.track(group, raw);
      const owner = await agents.owner(group);
      const current = await kernelAgents(group);
      const last = await flow.lastSubmission(network);
      active(flow);
      const time = now();
      const live = current.filter((a) => a.validUntil > time).sort(byExpiry);
      const pending = matches({ address: last ?? "" }, flow.wasEnabledAgent())
        ? undefined
        : live.find((a) => matches(a, last));
      const agent = pending ?? live[0];
      if (!agent) {
        await cleanup(current);
        const lastRevoked = await flow.lastRevoke(network);
        active(flow);
        if (state.step === "revoke" || lastRevoked !== undefined) {
          let remoteAgent: boolean;
          try {
            remoteAgent = await activeRemoteAgent(owner, lastRevoked);
          } catch {
            remoteAgent = true;
          }
          let remoteBuilder = false;
          let remoteBuilderApproved = state.builder === "approved";
          if (builder !== undefined) {
            try {
              const fee = await account.maxBuilderFee(owner, builder.address);
              remoteBuilder = fee > 0;
              remoteBuilderApproved = canApproveBuilder(fee, state.builder, flow);
            } catch {
              remoteBuilder = true;
            }
          }
          active(flow);
          if (flow.current() !== state) {
            return;
          }
          if (remoteAgent || remoteBuilder) {
            flow.write(
              disabledPatch({
                step: "revoke",
                builder: remoteBuilderApproved ? "approved" : state.builder,
              }),
            );
            return;
          }
          if (lastRevoked !== undefined) {
            try {
              await flow.clearRevoke(network);
            } catch (error) {
              logger.warn("hyperliquid revoke marker clear failed", error);
            }
          }
        }
        flow.write(
          disabledPatch({
            status: flow.wasEnabledAgent() === undefined ? "disabled" : "needs-reauthorization",
            step: undefined,
            builder: undefined,
          }),
        );
        return;
      }
      const result = await readListing(owner, agent);
      active(flow);
      if (flow.current() !== state) {
        return;
      }
      if (result !== "confirmed") {
        if (
          result === "mismatch" ||
          matches(agent, last) ||
          matches(agent, flow.wasEnabledAgent())
        ) {
          suspend(current);
          flow.write({
            status: "enabling",
            step: "verify",
            agent: agentView(agent),
            error: { category: "unavailable", message: "agent not listed" },
          });
        } else if (time - agent.createdAt < ORPHAN_AGE_MS) {
          flow.write({ status: "enabling", step: "approve-agent", agent: agentView(agent) });
        } else {
          await cleanup([agent]);
          flow.write(
            disabledPatch({
              status: flow.wasEnabledAgent() === undefined ? "disabled" : "needs-reauthorization",
              step: undefined,
              builder: undefined,
            }),
          );
        }
        return;
      }
      await cleanup(current, agent.address);
      if (agents.rejected(agent.address)) {
        flow.write({ status: "needs-reauthorization", step: undefined, requestId: undefined });
        return;
      }
      const approved = !builder || (await feeApproved(owner, builder));
      active(flow);
      if (!approved && !flow.wasBuilderDeclined()) {
        flow.write({ status: "enabling", step: "approve-builder", agent: agentView(agent) });
        return;
      }
      await markEnabled(flow, agent, approved ? "approved" : "declined", time);
    },
    authorities: async (group) => {
      if (!builder) {
        return [];
      }
      const owner = await agents.owner(group);
      const approved = await account.maxBuilderFee(owner, builder.address);
      return approved <= 0
        ? []
        : [
            {
              kind: "builder-fee",
              network,
              account: owner,
              holder: builder.address,
              limit: String(approved),
              revoke: "none",
            },
          ];
    },
  };

  return {
    provider: providerFlow,
    approveBuilder: async (group, raw) => {
      const flow = await hints.track(group, raw);
      if (flow.current().status !== "enabled" || !builder) {
        invalid("not enabled");
      }
      flow.write({
        builder: await approveBuilder(group, flow, await agents.owner(group), builder, true),
      });
    },
  };
}

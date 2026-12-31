/** Resumable enablement. Only the kernel owns keys; all writes go through the generation-bound flow. */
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
import type { HyperliquidDetail, HyperliquidFlow, HyperliquidHints, HyperliquidStep } from "./state.ts";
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

const DAY = 86400000;
const TEN_MINUTES = 600000;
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

// Validate the facade before any write. The kernel validates the scheme-specific limits.
const factor = (v: unknown): v is VerifyFactor =>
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
  renewalDue: agent.validUntil - now < 14 * DAY,
  ...extra,
});
const byExpiry = (a: SessionInfo, b: SessionInfo) => b.validUntil - a.validUntil;
const matches = (agent: { address: string }, address?: string) =>
  agent.address.toLowerCase() === address?.toLowerCase();
const submitted = (step: HyperliquidStep | undefined) =>
  step === "verify" || step === "approve-builder";
const checkActive = (flow: Flow) => {
  if (flow.stale()) {
    throw new RequestEndedError("invalidated", "the app flow ended", false);
  }
};

function unconfirmed(flow: Flow, message: string): never {
  const error = new HyperliquidError("unavailable", message);
  flow.write({ error: errorOf(error) });
  throw error;
}

export function createHyperliquidEnable(options: HyperliquidEnableOptions): {
  readonly provider: AppProvider<HyperliquidDetail>;
  readonly approveBuilder: (group: AppGroup, flow: Flow) => Promise<void>;
} {
  const { provider, userSigned, builder, network, agentName, now, logger, hints } = options;
  const { agents, account } = provider;
  const dispatching = new Set<string>();
  const wallet = () => sessions(options.wallet);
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
  const created = async (group: AppGroup, address: string) => {
    const records = await kernelAgents(group);
    return records.find((a) => matches(a, address)) ?? unavailable("agent not listed");
  };
  const remove = async (address: string) => {
    try {
      await wallet().delete(address);
    } catch (error) {
      logger.warn(`hyperliquid agent ${address} delete failed`, error);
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
  const markEnabled = async (
    flow: Flow,
    agent: SessionInfo,
    consent: "approved" | "declined",
    time?: number,
  ) => {
    // require() only sees the refreshed owner-verified list.
    await agents.refresh();
    if (flow.stale()) {
      return;
    }
    agents.markEnabled(agent.address);
    flow.write(enabledPatch(agent, time ?? now(), { builder: consent, requestId: undefined }));
  };
  const listed = async (owner: string, agent?: SessionInfo) => {
    const remote = await account.extraAgents(owner);
    return remote.some((a) => matches(a, agent?.address));
  };
  const feeApproved = async (owner: string, b: Builder) =>
    (await account.maxBuilderFee(owner, b.address)) >= b.feeRateTenthsBps;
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
    if (!explicit) {
      // Only the explicit flow can re-ask a declined approval.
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
    if ((await pollUntil(options, async () => feeApproved(owner, b))) !== true) {
      unconfirmed(flow, "unconfirmed builder fee");
    }
    return "approved";
  };
  // Always sign the kernel record's own validity, never a second clock read.
  const register = async (group: AppGroup, agent: SessionInfo, flow: Flow, mark?: () => void) =>
    userSigned.approveAgent(
      group,
      {
        agentAddress: agent.address,
        agentName: `${agentName} valid_until ${agent.validUntil}`,
      },
      mark ? { ...flow, dispatching: mark } : flow,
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
      const pending = await register(group, agent, flow, () => {
        dispatching.add(agent.address);
        const prev = flow.wasEnabledAgent();
        if (prev !== undefined) {
          agents.suspend(prev);
        }
      });
      try {
        await pending.outcome;
      } catch (error) {
        if (
          error instanceof HyperliquidError &&
          (error.category === "approval-rejected" || error.category === "rejected")
        ) {
          await remove(agent.address);
          flow.write(disabledPatch({ step: undefined, requestId: undefined, error: errorOf(error) }));
        }
        throw error;
      } finally {
        dispatching.delete(agent.address);
        flow.write({ requestId: undefined });
      }
    }
    flow.write({ step: "verify" });
    const confirmed = await pollUntil(options, async () => {
      checkActive(flow);
      return listed(owner, agent);
    });
    checkActive(flow);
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
    const start = now();
    if (!flow.current().termsAcknowledged) {
      invalid("terms not acknowledged");
    }
    await assertClock(provider);
    const owner = await agents.owner(group);
    const { role } = await account.role(owner);
    if (role === "missing") {
      throw new HyperliquidError("deposit-required", "deposit required");
    }
    if (role !== "user") {
      invalid(`cannot enable ${role}`);
    }
    const current = await kernelAgents(group);
    const state = flow.current();
    if (submitted(state.step) && !current.some((a) => matches(a, state.agent?.address))) {
      flow.assertActive();
      await providerFlow.reconcile(group, flow);
      if (!renew && flow.current().status === "enabled") {
        return;
      }
    }
    const resume = submitted(flow.current().step);
    const agent =
      current.find((a) => matches(a, flow.current().agent?.address)) ??
      (resume
        ? unavailable("pending agent missing")
        : await created(group, (flow.assertActive(), await create(group, start + 179 * DAY, input))));
    flow.write({ agent: agentView(agent) });
    await approveAgent(
      group,
      flow,
      owner,
      agent,
      current.filter((a) => !matches(a, agent.address)),
    );
    const consent =
      !builder || flow.current().builder === "approved"
        ? "approved"
        : await approveBuilder(group, flow, owner, builder, false);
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
      const before = renew ? await kernelAgents(group) : undefined;
      try {
        if (renew || flow.current().status !== "enabling") {
          flow.assertActive();
          flow.write({
            status: "enabling",
            step: "create-agent",
            error: undefined,
            ...(before && { agent: undefined }),
          });
        }
        await enableFlow(group, flow, parsed, renew);
        if (before && !flow.stale()) {
          await cleanup(before, flow.current().agent?.address);
        }
      } catch (error) {
        const failure = { requestId: undefined, error: errorOf(error) };
        if (before) {
          const remaining = await kernelAgents(group);
          const old = remaining.find(
            (a) => !matches(a, flow.current().agent?.address) && a.validUntil > now(),
          );
          flow.write(
            old
              ? enabledPatch(old, now(), failure)
              : { status: "needs-reauthorization", step: undefined, ...failure },
          );
        } else if (flow.current().status === "enabling") {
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
      await agents.refresh();
      await cleanup(await kernelAgents(group));
      await agents.refresh();
      flow.write(disabledPatch({ builder: undefined, error: undefined }));
      if (!revoke) {
        return;
      }
      flow.write({ step: "revoke" });
      let address: string | undefined;
      try {
        if (!factor(verify)) {
          invalid();
        }
        flow.assertActive();
        address = await create(group, now() + TEN_MINUTES, {
          limits: {
            notional: "0.00000001",
            maxLeverage: 1,
            assets: [{ asset: 0, size: "0.00000001" }],
          },
          verify,
        });
        const pending = await register(group, await created(group, address), flow);
        await pending.outcome;
        flow.write({ step: undefined, requestId: undefined });
      } catch (error) {
        flow.write({ step: "revoke", requestId: undefined, error: errorOf(error) });
        throw error;
      } finally {
        if (address !== undefined) {
          await remove(address);
        }
      }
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
      const flow = await hints.track(group, raw);
      const time = now();
      const owner = await agents.owner(group);
      const current = await kernelAgents(group);
      const [agent] = current.filter((a) => a.validUntil > time).sort(byExpiry);
      if (!(await listed(owner, agent)) || !agent) {
        if (agent && time - agent.createdAt < TEN_MINUTES) {
          flow.write({ status: "enabling", step: "approve-agent", agent: agentView(agent) });
          return;
        }
        await cleanup(agent ? [agent] : current);
        flow.write(
          disabledPatch({
            status: flow.wasEnabledAgent() === undefined ? "disabled" : "needs-reauthorization",
            builder: undefined,
          }),
        );
        return;
      }
      await cleanup(current, agent.address);
      if (agents.rejected(agent.address)) {
        flow.write({ status: "needs-reauthorization", step: undefined, requestId: undefined });
        return;
      }
      const approved = !builder || (await feeApproved(owner, builder));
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
      // The fee approval survives an agent revoke.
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

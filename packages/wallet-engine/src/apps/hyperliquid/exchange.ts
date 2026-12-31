import type { IRequestTransport } from "@nktkas/hyperliquid";

import type { Wallet } from "@qntx/wallet";
import type { HyperliquidL1Action, HyperliquidNetwork } from "@qntx/wallet/protocol";

import type { AppStorage, SetTimer } from "../spi.ts";
import type { HyperliquidAgentRegistry, HyperliquidGroup } from "./agents.ts";
import type { HyperliquidClock } from "./clock.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidMarkets } from "./markets.ts";
import type {
  ExchangeImpl,
  HyperliquidActionOutcome,
  HyperliquidCancelOutcome,
  HyperliquidOrderOutcome,
  HyperliquidOutcomeCorrection,
  HyperliquidRecovery,
  Submission,
} from "./recovery.ts";
import { assertClock, watch } from "./wire.ts";

export type {
  HyperliquidActionOutcome,
  HyperliquidCancelOutcome,
  HyperliquidOrderOutcome,
  HyperliquidOutcomeCorrection,
  HyperliquidRejectReason,
  Scope,
  Submission,
} from "./recovery.ts";

type Dispatch<T> = (scope: Submission, action: HyperliquidL1Action) => Promise<T>;
export type HyperliquidExchange = {
  readonly begin: (group: HyperliquidGroup) => Submission;
  readonly order: Dispatch<ReadonlyArray<HyperliquidOrderOutcome>>;
  readonly cancel: Dispatch<ReadonlyArray<HyperliquidCancelOutcome>>;
  readonly action: Dispatch<HyperliquidActionOutcome>;
  readonly recover: (group: HyperliquidGroup) => Promise<ReadonlyArray<HyperliquidRecovery>>;
  readonly corrections: {
    readonly subscribe: (
      listener: (correction: HyperliquidOutcomeCorrection) => void,
    ) => () => void;
  };
  readonly sighted: (user: string, entry: unknown) => void;
  readonly reset: () => void;
  readonly close: () => void;
};

export function createHyperliquidExchange(options: {
  readonly wallet: Wallet;
  readonly transport: IRequestTransport;
  readonly clock: HyperliquidClock;
  readonly markets: HyperliquidMarkets;
  readonly registry: HyperliquidAgentRegistry;
  readonly network: HyperliquidNetwork;
  readonly storage: AppStorage | undefined;
  readonly random: (length: number) => Uint8Array;
  readonly coin: (asset: number) => string;
  readonly now: () => number;
  readonly setTimer: SetTimer;
}): HyperliquidExchange {
  const listeners = new Set<(correction: HyperliquidOutcomeCorrection) => void>();
  let loaded: Promise<ExchangeImpl> | undefined;
  let impl: ExchangeImpl | undefined;
  let session = new AbortController();
  let unsub: (() => void) | undefined;
  let closed = false;
  const reset = () => {
    session.abort();
    impl?.reset();
    unsub?.();
    unsub = undefined;
  };
  const current = () => {
    const locked = () => options.wallet.getSnapshot().vault.status !== "unlocked";
    if (closed || locked()) {
      throw new HyperliquidError("unlock-required", "vault locked");
    }
    if (session.signal.aborted) {
      session = new AbortController();
    }
    unsub ??= options.wallet.subscribe(() => {
      if (locked()) {
        reset();
      }
    });
    return session.signal;
  };
  const begin = ({ walletId, groupIndex }: HyperliquidGroup): Submission => {
    const signal = current();
    const group = { walletId, groupIndex };
    const agent = options.registry.require(group);
    return { group, agent, master: agent.owner, signal };
  };
  const check = (scope: Submission) => {
    const { agent } = begin(scope.group);
    if (agent.owner !== scope.master || agent.address !== scope.agent.address) {
      throw new HyperliquidError("not-enabled", "trading agent changed");
    }
  };
  const load = async (): Promise<ExchangeImpl> => {
    loaded ??= (async () => {
      const mod = await import("./recovery.ts");
      impl = mod.createHyperliquidExchangeImpl(options, listeners, check);
      return impl;
    })();
    return loaded;
  };
  const ready = async (): Promise<ExchangeImpl> => {
    await assertClock(options);
    return load();
  };
  return {
    begin,
    order: async (scope, action) => {
      const x = await ready();
      return x.order(scope, action);
    },
    cancel: async (scope, action) => {
      const x = await ready();
      return x.cancel(scope, action);
    },
    action: async (scope, action) => {
      const x = await ready();
      return x.action(scope, action);
    },
    recover: async ({ walletId, groupIndex }) => {
      const signal = current();
      const group = { walletId, groupIndex };
      const master = await options.registry.owner(group);
      const x = await load();
      return x.recover({ group, master, signal });
    },
    corrections: { subscribe: (listener) => watch(listeners, listener) },
    sighted: (user, frame) => {
      impl?.sighted(user, frame);
    },
    reset,
    close: () => {
      closed = true;
      reset();
      listeners.clear();
    },
  };
}

/** Lazy loader shell for the 180-day Hyperliquid agent enablement flow. */
import type { AppFlow, AppGroup, AppProvider } from "../spi.ts";
import type { createHyperliquidEnableImpl, HyperliquidEnableOptions } from "./agent-180d.ts";
import { HyperliquidError } from "./errors.ts";
import type { HyperliquidDetail } from "./state.ts";

export type { HyperliquidEnableInput, HyperliquidEnableOptions } from "./agent-180d.ts";

export function createHyperliquidEnable(options: HyperliquidEnableOptions): {
  readonly provider: AppProvider<HyperliquidDetail>;
  readonly approveBuilder: (group: AppGroup, flow: AppFlow<HyperliquidDetail>) => Promise<void>;
} {
  let loaded: Promise<ReturnType<typeof createHyperliquidEnableImpl>> | undefined;
  const load = async () => {
    loaded ??= (async () => {
      const mod = await import("./agent-180d.ts");
      return mod.createHyperliquidEnableImpl(options);
    })();
    return loaded;
  };
  return {
    provider: {
      error: (category, message) => new HyperliquidError(category, message),
      groups: async () => {
        const impl = await load();
        return impl.provider.groups();
      },
      reconcile: async (group, flow) => {
        const impl = await load();
        return impl.provider.reconcile(group, flow);
      },
      enable: async (group, flow, input) => {
        const impl = await load();
        return impl.provider.enable(group, flow, input);
      },
      renew: async (group, flow, input) => {
        const impl = await load();
        return impl.provider.renew(group, flow, input);
      },
      disable: async (group, opts, flow) => {
        const impl = await load();
        return impl.provider.disable(group, opts, flow);
      },
      cancel: async (group, flow) => {
        const impl = await load();
        return impl.provider.cancel(group, flow);
      },
      authorities: async (group) => {
        const impl = await load();
        return impl.provider.authorities?.(group) ?? [];
      },
    },
    approveBuilder: async (group, flow) => {
      const impl = await load();
      return impl.approveBuilder(group, flow);
    },
  };
}

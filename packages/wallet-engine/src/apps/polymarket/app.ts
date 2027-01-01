/**
 * The Polymarket app definition: `polymarket(config)` validates the builder code synchronously and
 * returns the `AppDefinition` `createApps` builds over the shared `AppContext` — the credential
 * store scoped to `context.storage`, the provider and the enable state machine wired exactly as the
 * monolithic composition built them.
 */
import type { AppContext, AppDefinition } from "../spi.ts";
import type { CollateralOptions } from "./collateral.ts";
import { createPolymarketCredentials } from "./credentials.ts";
import { createPolymarketEnable } from "./enable.ts";
import { createPolymarketProvider } from "./provider.ts";
import type { PolymarketProvider } from "./provider.ts";
import { validatePolymarketBuilder } from "./relayer.ts";
import type { PolymarketBuilder } from "./relayer.ts";
import type { PolymarketDetail } from "./state.ts";
import { resolvePolymarketVenue } from "./venue.ts";
import type { PolymarketTestRouteConfig } from "./venue.ts";

export type AppsPolymarketConfig = CollateralOptions & {
  /**
   * The host's authenticated relayer callback — its server worker holds the builder secret and
   * submits to `/submit`. `code` is the bytes32 builder code written into orders; absent means the
   * zero code.
   */
  readonly builder?: PolymarketBuilder;
  /** Isolated non-production test-route venue configuration (`eip155:80002`). */
  readonly testRoute?: PolymarketTestRouteConfig;
};

export function polymarket(
  config: AppsPolymarketConfig = {},
): AppDefinition<"polymarket", PolymarketProvider, PolymarketDetail> {
  validatePolymarketBuilder(config, config.builder);
  const venue = resolvePolymarketVenue(config.testRoute);
  const { builder, testRoute } = config;

  return {
    id: "polymarket",
    /* `close-only` enables too — users need credentials to sell; the trade path gates opening
       positions itself. */
    enableWhen: ["available", "close-only"],
    create: (context: AppContext<PolymarketDetail>) => {
      const credentials = createPolymarketCredentials({
        storage: context.storage,
        logger: context.logger,
        recordName: venue.storage.credentials,
      });
      const { updateCollateral, relayOps, signerOf, ...provider } = createPolymarketProvider({
        ...(config.settlement === undefined
          ? {}
          : { settlement: config.settlement, onSelectedGroup: config.onSelectedGroup }),
        fetch: context.fetch,
        setTimer: context.setTimer,
        now: context.now,
        wallet: context.wallet,
        account: context.account,
        credentials,
        requests: context.requests,
        random: context.random,
        networks: context.networks,
        storage: context.storage,
        socket: context.socket,
        logger: context.logger,
        /* `undefined` (unknown or failed eligibility) fails BUY orders closed. */
        availability: context.availability,
        ...(builder === undefined ? {} : { builder }),
        ...(testRoute === undefined ? {} : { testRoute }),
      });
      return {
        api: provider,
        provider: createPolymarketEnable({
          credentials,
          random: context.random,
          account: provider.account,
          signerOf,
          updateCollateral,
          relay: relayOps,
          requests: context.requests,
          networks: context.networks,
          fetch: context.fetch,
          setTimer: context.setTimer,
          now: context.now,
          ...(builder === undefined ? {} : { builder }),
          venue,
          logger: context.logger,
        }),
      };
    },
  };
}

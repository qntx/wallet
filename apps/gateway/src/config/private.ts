import { FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE } from "../providers/private.ts";
import type { PrivateRelayProvider } from "../types.ts";

/** Production private broadcast: Flashbots first, MEV Blocker as the failover relay. */
export const PRODUCTION_PRIVATE_RELAYS: Readonly<
  Record<string, ReadonlyArray<PrivateRelayProvider>>
> = {
  "eip155:1": [FLASHBOTS_PRIVATE, MEVBLOCKER_PRIVATE],
};

/** Staging serves no mainnet, so it serves no private broadcast. */
export const STAGING_PRIVATE_RELAYS: Readonly<Record<string, ReadonlyArray<PrivateRelayProvider>>> =
  {};

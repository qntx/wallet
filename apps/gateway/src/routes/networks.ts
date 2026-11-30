import { Hono } from "hono";

import { servedNetworks } from "@qntx/wallet-engine/gateway/contract";

import type { ResolvedNetwork } from "../middleware/network.ts";
import type { ResolvedPrivateRelay } from "../providers/private.ts";

/** `GET /v1/networks` — served network ids and the ones with private broadcast, in configured order. */
export function networksRoutes(
  served: ReadonlyMap<string, ResolvedNetwork>,
  privateRelays: ReadonlyMap<string, ReadonlyArray<ResolvedPrivateRelay>>,
): Hono {
  return new Hono().get(servedNetworks.path, (c) =>
    c.json({
      networks: [...served.keys()],
      private: [...privateRelays.keys()].filter(
        (network) => (privateRelays.get(network)?.length ?? 0) > 0,
      ),
    }),
  );
}

/**
 * The Spark module — the only engine code that imports the Spark client factory and the wallet's
 * spark proxy and constructs the SparkController. Hosts that never pay over lightning simply do not
 * import this module: the root entry's graph carries no client, no controller class.
 */
import { createSparkClient } from "@qntx/spark";
import type { SparkNetwork } from "@qntx/spark";
import type { Wallet } from "@qntx/wallet";
import { spark } from "@qntx/wallet/spark";

import type { Esplora } from "../chains/bitcoin.ts";
import type { EngineLogger } from "../events.ts";
import { SparkController } from "./controller.ts";
import type { SparkControllerOptions } from "./controller.ts";

export type SparkModuleDeps = {
  readonly wallet: Wallet;
  readonly fetch: typeof globalThis.fetch;
  readonly now: () => number;
  readonly logger: EngineLogger;
  readonly setTimer: (ms: number, fn: () => void) => () => void;
  /** The Esplora of the bitcoin network a Spark network settles on. */
  readonly l1: (network: SparkNetwork) => Esplora;
};

export type SparkModule = {
  /** Every Spark account the engine touches lives on this network. */
  readonly network: SparkNetwork;
  /** The host's lightning fee cap for WebLN sends — validated to a non-negative safe integer. */
  readonly lightningMaxFee: (amountSats: number) => number;
  /** The WebLN node's display alias — `getInfo` never exposes a pubkey. */
  readonly weblnAlias: string;
  /** Builds the controller once per engine; the engine owns its lifecycle. */
  readonly controller: (deps: SparkModuleDeps) => SparkController;
};

export type SparkModuleOptions = {
  readonly network: SparkNetwork;
  /** The host's cap on the SSP fee for claiming a static deposit automatically. */
  readonly depositMaxFee: (amountSats: number) => number;
  readonly lightningMaxFee: (amountSats: number) => number;
  readonly weblnAlias: string;
  /** Test seam — defaults to the wallet's real spark proxy. */
  readonly apis?: SparkControllerOptions["spark"];
};

export function createSparkModule(options: SparkModuleOptions): SparkModule {
  return {
    network: options.network,
    lightningMaxFee: options.lightningMaxFee,
    weblnAlias: options.weblnAlias,
    controller: (deps) =>
      new SparkController({
        spark: options.apis ?? spark(deps.wallet),
        fetch: deps.fetch,
        now: deps.now,
        logger: deps.logger,
        setTimer: deps.setTimer,
        createClient: ({ ref, store, signer, fetch }) =>
          createSparkClient({
            network: ref.network,
            signer,
            store,
            fetch,
          }),
        l1: deps.l1,
        depositMaxFee: options.depositMaxFee,
      }),
  };
}

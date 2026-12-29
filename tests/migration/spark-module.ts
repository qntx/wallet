// oxlint-disable eslint/no-unused-expressions -- compile-time migration examples reference API shapes without executing them
import { createWalletEngine } from "@qntx/wallet-engine";
import type { SparkModule } from "@qntx/wallet-engine";
import {
  createSparkModule,
  SparkController,
  decodeExitChain,
  encodeExitChain,
  sparkStore,
} from "@qntx/wallet-engine/spark";

/**
 * Spark is a module the host builds and hands the engine. Where 0.15.0 took `sparkNetwork`,
 * `weblnAlias`, `lightningMaxFee`, `depositMaxFee` and `sparkApis` on `createWalletEngine`
 * directly, the engine now takes one `spark?: SparkModule` — and a host that never enables
 * lightning simply omits it, which also drops the Spark client from the bundle: `createSparkModule`
 * only exists in the `@qntx/wallet-engine/spark` entry, the sole importer of `@qntx/spark`.
 */
export const moduleFor = (depositMaxFee: number): SparkModule =>
  createSparkModule({
    network: "mainnet",
    depositMaxFee: () => depositMaxFee,
    lightningMaxFee: (amountSats) => Math.max(1, Math.floor(amountSats / 1000)),
    weblnAlias: "my-app",
  });

// The controller class, its store and the exit-chain codecs moved with the module.
[SparkController, sparkStore, encodeExitChain, decodeExitChain];

/** An engine without Spark: lightning answers refuse, nothing Spark is ever contacted. */
export const engineWithoutSpark = (
  options: Omit<Parameters<typeof createWalletEngine>[0], "spark">,
): ReturnType<typeof createWalletEngine> => createWalletEngine(options);

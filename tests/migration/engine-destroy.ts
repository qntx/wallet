/**
 * Engine shutdown is `destroy`: the asynchronous, final shutdown replaces the synchronous
 * `unsubscribe`. It is idempotent — every call returns the same promise — and final: later lock,
 * unlock or snapshot changes never start the engine again.
 */
import type { WalletEngine } from "@qntx/wallet-engine";

export const destroyEngine = async (engine: WalletEngine): Promise<void> => {
  // oxlint-disable typescript/no-unsafe-call -- demonstrates the removed 0.16.0 method
  // @ts-expect-error — `unsubscribe` is gone; `destroy` is the async, final shutdown
  engine.unsubscribe();
  // oxlint-enable typescript/no-unsafe-call
  await engine.destroy();
};

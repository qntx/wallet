/**
 * `engine.status` reports when the engine is usable: `stopped` → `starting` on unlock → `started`
 * once the whole controller start sequence has succeeded. Subscribe instead of inferring readiness
 * from the wallet's vault state.
 */
import type { WalletEngine } from "@qntx/wallet-engine";

export const watchEngineStatus = (engine: WalletEngine, showWalletData: () => void): (() => void) =>
  engine.status.subscribe(({ status }) => {
    if (status === "started") {
      showWalletData();
    }
  });

import type { EngineStore } from "../store/port.ts";
import type { ConnectionController } from "./controller.ts";

/**
 * Give the optional transport access to the same unlocked store without exposing it on the host
 * API.
 */
export const operationStores = new WeakMap<
  Pick<ConnectionController, "session">,
  () => Promise<EngineStore>
>();

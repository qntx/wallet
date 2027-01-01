import type { EngineStore } from "../store/port.ts";

/**
 * Give the optional transport access to the same unlocked store without exposing it on the host
 * API.
 */
export const operationStores = new WeakMap<WeakKey, () => Promise<EngineStore>>();

/** Display-only yield reads; nothing that builds, approves or signs may import this module. */

/**
 * A display yield percent in the gateway contract's `yieldPercent` format and its timestamp, Unix
 * ms.
 */
export type DisplayYield = { readonly percent: string; readonly at: number };

export { fetchLidoYield } from "./lido.ts";
export { readSolanaInflation, solanaValidatorApy } from "./solana.ts";
export type { SolanaInflationInputs } from "./solana.ts";

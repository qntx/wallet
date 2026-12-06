/**
 * Read `verified`, not `decimals === undefined`, to tell a reviewed token apart: unverified amounts
 * may now carry decimals — a `transferChecked` outflow carries the instruction's checked decimals
 * byte, and a simulated balance change of an unlisted mint carries the mint account's decimals,
 * both with `verified: false`.
 */
import type { AssetFlow } from "@qntx/wallet-chains";

export const isListedToken = (flow: AssetFlow): boolean => flow.verified;

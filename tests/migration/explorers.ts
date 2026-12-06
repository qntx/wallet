/**
 * `NETWORK_EXPLORERS` links transactions and addresses to a block explorer. The record is keyed by
 * the CAIP-2 id of every built-in network with an official or canonical explorer; each template is
 * an https URL with exactly one `{id}` placeholder.
 */
import { NETWORK_EXPLORERS } from "@qntx/wallet-chains/explorers";

export const explorerTxUrl = (network: string, txHash: string): string | undefined =>
  NETWORK_EXPLORERS[network]?.tx.replace("{id}", txHash);

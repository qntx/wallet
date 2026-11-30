import type { PrivateRelayProvider, ResolvedProvider } from "../types.ts";

/** A code-built private relay with its billing account resolved at construction. */
export type ResolvedPrivateRelay = ResolvedProvider & { readonly statusUrl: string };

const chainIdProbe = (url: string) => ({
  url,
  method: "POST" as const,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  cost: 1,
});

/**
 * Flashbots Protect fast mode: shared with every registered builder, never in the public mempool
 * before inclusion, reverting transactions not included.
 */
export const FLASHBOTS_PRIVATE: PrivateRelayProvider = {
  id: "flashbots",
  url: "https://rpc.flashbots.net/fast",
  statusUrl: "https://protect.flashbots.net/tx/<hash>",
  probe: chainIdProbe("https://rpc.flashbots.net/fast"),
};

/**
 * MEV Blocker's never-revert endpoint; soft cancellations make a same-nonce self-transfer a
 * best-effort cancellation signal rather than a transaction it broadcasts.
 */
export const MEVBLOCKER_PRIVATE: PrivateRelayProvider = {
  id: "mevblocker",
  url: "https://rpc.mevblocker.io/noreverts?softCancellations=true",
  statusUrl: "https://rpc.mevblocker.io/tx/<hash>",
  probe: chainIdProbe("https://rpc.mevblocker.io/noreverts?softCancellations=true"),
};

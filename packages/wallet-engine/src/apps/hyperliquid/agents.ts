import type { HyperliquidNetwork, SessionInfo } from "@qntx/wallet/protocol";

import type { EngineLogger } from "../spi.ts";
import { HyperliquidError } from "./errors.ts";
import { groupKey as keyOf, sameGroup } from "./wire.ts";

/** The account identity every trade method takes first — a wallet group, nothing more. */
export type HyperliquidGroup = {
  readonly walletId: string;
  readonly groupIndex: number;
};

/** The agent `require` hands to the signer: the kernel-held agent address and its owner. */
export type HyperliquidAgent = {
  readonly address: string;
  readonly owner: string;
  readonly validUntil: number;
};

export type HyperliquidAgentRegistry = {
  /**
   * Reload kernel-listed sessions, keep only this scheme's on this network, and verify each agent's
   * `owner` against the group's `evm.bip44` address. Mismatched agents are logged and never usable
   * — they are not deleted, only excluded.
   */
  readonly refresh: () => Promise<void>;
  /** Mark a listed agent enabled — layer 3's enable flow calls this after HL confirmation. */
  readonly markEnabled: (address: string) => void;
  /** Stop signing with an address without latching a venue rejection. */
  readonly suspend: (address: string) => void;
  /** Mark an agent rejected by Hyperliquid (revoked / account unfunded) — fail fast next time. */
  readonly markRejected: (address: string) => void;
  /**
   * The single enabled, owner-verified, unexpired, unrejected agent of exactly this group — the one
   * with the latest `validUntil` when several qualify. Never falls back to another group's agent.
   * Throws `not-enabled` (no agent or none enabled) or `reauthorization-required` (expired or
   * rejected).
   */
  readonly require: (group: HyperliquidGroup) => HyperliquidAgent;
  /** The group's `evm.bip44` address on the signature chain, lowercased — derived once. */
  readonly owner: (group: HyperliquidGroup) => Promise<string>;
  /** True when the exchange path latched the agent as rejected — enablement must renew it. */
  readonly rejected: (address: string) => boolean;
  /** True when an enable flow marked the agent enabled this session. */
  readonly enabled: (address: string) => boolean;
  /** A lock clears the session marks and verified list — the next unlock re-derives them. */
  readonly reset: () => void;
};

export function createHyperliquidAgentRegistry(options: {
  /** `sessions(wallet)` — the kernel session list. */
  readonly agents: {
    readonly list: () => Promise<ReadonlyArray<SessionInfo>>;
  };
  /** The group's `evm.bip44` address on the signature chain — the apps account seam. */
  readonly evmAddress: (group: HyperliquidGroup) => Promise<string>;
  readonly network: HyperliquidNetwork;
  readonly now: () => number;
  readonly logger: EngineLogger;
}): HyperliquidAgentRegistry {
  /** Group key → the lowercase evm.bip44 address, derived once per group. */
  const owners = new Map<string, string>();
  /** Kernel-listed, scheme- and network-matched, owner-verified agents. */
  let verified: ReadonlyArray<SessionInfo> = [];
  const enabled = new Set<string>();
  const rejected = new Set<string>();

  const ownerOf = async (group: HyperliquidGroup): Promise<string> => {
    const key = keyOf(group);
    const cached = owners.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const address = await options.evmAddress(group);
    const owner = address.toLowerCase();
    owners.set(key, owner);
    return owner;
  };

  const isEnabled = (address: string) => enabled.has(address.toLowerCase());
  const isRejected = (address: string) => rejected.has(address.toLowerCase());
  return {
    owner: ownerOf,
    refresh: async () => {
      const listed = await options.agents.list();
      const next: SessionInfo[] = [];
      for (const agent of listed) {
        if (agent.scheme !== "hyperliquid-l1-agent" || agent.scope !== options.network) {
          continue;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- one owner lookup per distinct group.
        const owner = await ownerOf(agent);
        if (agent.owner.toLowerCase() !== owner) {
          options.logger.warn(`hyperliquid agent ${agent.address} owner mismatch`);
          continue;
        }
        next.push(agent);
      }
      verified = next;
    },
    markEnabled: (address) => {
      enabled.add(address.toLowerCase());
    },
    suspend: (address) => {
      enabled.delete(address.toLowerCase());
    },
    markRejected: (address) => {
      rejected.add(address.toLowerCase());
    },
    rejected: isRejected,
    enabled: isEnabled,
    reset: () => {
      owners.clear();
      verified = [];
      enabled.clear();
      rejected.clear();
    },
    require: (group) => {
      const marked = verified.filter((a) => sameGroup(a, group) && isEnabled(a.address));
      if (marked.length === 0) {
        throw new HyperliquidError("not-enabled", "the account has no Hyperliquid agent");
      }
      const [agent] = marked
        .filter((a) => !isRejected(a.address) && a.validUntil > options.now())
        .sort((a, b) => b.validUntil - a.validUntil);
      if (!agent) {
        throw new HyperliquidError("reauthorization-required", "renew agent");
      }
      return {
        address: agent.address,
        owner: agent.owner.toLowerCase(),
        validUntil: agent.validUntil,
      };
    },
  };
}

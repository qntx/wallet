import type { HyperliquidNetwork } from "@qntx/wallet/protocol";

/**
 * Hyperliquid's own group-state fields and the enablement hints the flows persist between sessions:
 * the last agent that reached `enabled` (reconcile's needs-reauthorization signal) and the builder
 * approval the user declined (so renew and re-enable never re-ask). Both live in one `enablement`
 * record in collection `apps.hyperliquid` under `<walletId>/<groupIndex>` — strict parse, a
 * malformed record reads as empty.
 */
import { readJson } from "../spi.ts";
import type { AppFlow, AppGroup, AppGroupState, AppStorage, EngineLogger } from "../spi.ts";
import { HyperliquidError } from "./errors.ts";
import { groupKey, hasOnlyKeys, isHex40, isRecord } from "./wire.ts";

/** The resumable enablement step a group is in; absent when `status` is terminal. */
export type HyperliquidStep =
  | "create-agent"
  | "approve-agent"
  | "approve-builder"
  | "verify"
  | "revoke";

export type HyperliquidGroupAgent = {
  readonly address: string;
  readonly name: string;
  readonly validUntil: number;
  readonly network: string;
};

/** Hyperliquid's own group-state fields on top of the controller's base. */
export type HyperliquidDetail = {
  /** The agent the group is enabling or enabled with. */
  readonly agent?: HyperliquidGroupAgent;
  /** The step an `enabling` flow is at — `verify` also marks a lost-POST re-check. */
  readonly step?: HyperliquidStep;
  /** `validUntil - now < 14 days` — the host surfaces a renew prompt. */
  readonly renewalDue?: boolean;
  /**
   * `approved` once `maxBuilderFee(owner, builder) >= f` was confirmed on Hyperliquid; `declined`
   * when the user refused the approval — trades go out without a builder either way the fee is
   * unconfirmed.
   */
  readonly builder?: "approved" | "declined";
};

/** One wallet group's Hyperliquid app state. */
export type HyperliquidGroupState = AppGroupState<HyperliquidDetail>;

/**
 * The flow the enable machine runs on: the controller's `AppFlow` plus the session's enablement
 * hints — `wasEnabledAgent` is reconcile's needs-reauthorization signal, `wasBuilderDeclined` the
 * persisted decline that keeps a renew or re-enable from re-asking.
 */
export type HyperliquidFlow = AppFlow<HyperliquidDetail> & {
  /** The address of the last agent a previous session enabled, when the record persisted one. */
  readonly wasEnabledAgent: () => string | undefined;
  /** Whether the persisted record saw the builder approval declined. */
  readonly wasBuilderDeclined: () => boolean;
  /** Persists the submitted agent address before the approval POST leaves the wallet. */
  readonly recordSubmission: (network: HyperliquidNetwork, address: string) => Promise<void>;
  /** Reads the last persisted approval submission address for `network`. */
  readonly lastSubmission: (network: HyperliquidNetwork) => Promise<string | undefined>;
  /** Persists the throwaway revoke agent address once remote agent removal is confirmed. */
  readonly recordRevoke: (network: HyperliquidNetwork, address: string) => Promise<void>;
  /** Reads the last confirmed throwaway revoke agent address for `network`. */
  readonly lastRevoke: (network: HyperliquidNetwork) => Promise<string | undefined>;
  /** Clears the saved revoke marker once both agent and builder revocation are confirmed. */
  readonly clearRevoke: (network: HyperliquidNetwork) => Promise<void>;
};

/** The `enablement` record's fields — both hints in one record. */
type Hints = {
  /** The last agent that reached `enabled` — reconcile's status hint. */
  enabledAgent?: string;
  /** The user declined the builder approval — persisted while `builder` is `declined`. */
  builderDeclined?: true;
};

export type HyperliquidHints = {
  /**
   * Load the group's hints once per session and wrap `flow` so its writes keep them current —
   * `wasEnabledAgent`/`wasBuilderDeclined` read the live hints, and every status/agent/builder
   * write derives and persists the change.
   */
  readonly track: (group: AppGroup, flow: AppFlow<HyperliquidDetail>) => Promise<HyperliquidFlow>;
  /** Drop the session cache — the app calls this on lock, with its other session marks. */
  readonly reset: () => void;
};

/** Exact keys only — a record with anything else reads as absent (logged by the caller). */
const isHints = (value: unknown): value is Hints =>
  isRecord(value) &&
  hasOnlyKeys(value, ["enabledAgent", "builderDeclined"]) &&
  (!("enabledAgent" in value) || isHex40(value["enabledAgent"])) &&
  (!("builderDeclined" in value) || value["builderDeclined"] === true);

export function createHyperliquidHints(options: {
  readonly storage: AppStorage;
  readonly logger: EngineLogger;
}): HyperliquidHints {
  const name = "enablement";
  /* One load per group per session — the hints object lives in the cache and the tracked flow's
     writes mutate it, so `was*` always reads the freshest derivation. */
  const loaded = new Map<string, Promise<Hints>>();
  const loadOne = async (group: AppGroup): Promise<Hints> => {
    const raw = await options.storage.get(group, name);
    if (raw === undefined) {
      return {};
    }
    const hints: unknown = readJson(raw);
    if (!isHints(hints)) {
      options.logger.warn(`hyperliquid ${name} ${groupKey(group)} skipped: malformed`);
      return {};
    }
    return hints;
  };

  /* Fire-and-forget like the controller's own record writes — a failed persist only means the
     next session re-derives from a staler hint. */
  const persist = async (group: AppGroup, hints: Hints): Promise<void> => {
    const bytes = new TextEncoder().encode(JSON.stringify(hints));
    try {
      await options.storage.put(group, name, bytes);
    } catch (error) {
      options.logger.warn(`hyperliquid ${name} ${groupKey(group)} write failed`, error);
    }
  };
  return {
    track: async (group, flow) => {
      const key = groupKey(group);
      const pending = loaded.get(key) ?? loadOne(group);
      loaded.set(key, pending);
      const hints = await pending;
      const putAddress = async (record: string, address: string, message: string) => {
        try {
          await options.storage.put(group, record, new TextEncoder().encode(address));
        } catch (error) {
          throw new HyperliquidError("unavailable", message, error);
        }
      };
      const getAddress = async (record: string, message: string) => {
        const raw = await options.storage.get(group, record);
        if (raw === undefined) {
          return undefined;
        }
        const address = new TextDecoder().decode(raw);
        if (!isHex40(address)) {
          throw new HyperliquidError("unavailable", message);
        }
        return address;
      };
      return {
        ...flow,
        wasEnabledAgent: () => hints.enabledAgent,
        wasBuilderDeclined: () => hints.builderDeclined === true,
        recordSubmission: async (network, address) =>
          putAddress(`approval-${network}`, address, "could not save pending approval"),
        lastSubmission: async (network) =>
          getAddress(`approval-${network}`, "invalid approval record"),
        recordRevoke: async (network, address) =>
          putAddress(`revoke-${network}`, address, "could not save revoke state"),
        lastRevoke: async (network) => getAddress(`revoke-${network}`, "invalid revoke record"),
        clearRevoke: async (network) => {
          await options.storage.delete(group, `revoke-${network}`);
        },
        write: (patch) => {
          if (flow.stale()) {
            return;
          }
          flow.write(patch);
          /* Derive the hints from the state the write landed: `enabled` with an agent records
             its address; `disabled`/`unavailable` drops it; the decline survives `enabling`
             rewrites until an approval replaces it. */
          const { status, agent, builder } = flow.current();
          const { enabledAgent, builderDeclined } = hints;
          if (status === "enabled" && agent) {
            hints.enabledAgent = agent.address;
          }
          if (status === "disabled" || status === "unavailable") {
            delete hints.enabledAgent;
          }
          if (builder === "declined") {
            hints.builderDeclined = true;
          }
          if (builder === "approved") {
            delete hints.builderDeclined;
          }
          if (enabledAgent !== hints.enabledAgent || builderDeclined !== hints.builderDeclined) {
            void persist(group, hints);
          }
        },
      };
    },
    reset: () => loaded.clear(),
  };
}

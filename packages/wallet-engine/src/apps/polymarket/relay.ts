/**
 * Relayer operations (design invariant 7): one relayer batch may be in flight per group. Before a
 * batch submits, its record `{kind, wallet, nonce, deadline, createdAt}` lands in the app's
 * encrypted storage under the `relay` record name — the batch nonce is the idempotency key, so a
 * retry before it lands reuses the same nonce and at most one executes. `reconcile` decides a
 * persisted record from chain facts alone: the wallet's nonce moved past it → `settled`; the
 * deadline passed with the nonce unchanged → `expired` (provably never executed); otherwise
 * `pending`, and any new operation is refused `busy`. Lost submits are never auto-resubmitted. A
 * malformed record blocks new reservations without being overwritten; a closed store is
 * `unlock-required`, like the credentials store.
 */
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { toHex } from "viem";

import { EngineStoreError, readJson } from "../spi.ts";
import type { AppGroup, AppRequests, AppStorage, EngineLogger } from "../spi.ts";
import type { PolymarketChain } from "./chain.ts";
import { PolymarketError } from "./errors.ts";
import type { PolymarketRelayer, RelayerCall } from "./relayer.ts";
import { ownerSignature, prepareOwner } from "./signing.ts";
import { PRODUCTION_VENUE } from "./venue.ts";
import type { PolymarketVenue } from "./venue.ts";
import type { PolymarketAccount } from "./wallets.ts";

/** The record name in the app's encrypted storage. */
const NAME = "relay";
/** The SDK's batch deadline window (research.md §1 — 600 seconds). */
const BATCH_DEADLINE_SECONDS = 600;

export type PolymarketRelayRecord = {
  readonly kind: "withdraw" | "redeem" | "merge" | "revoke" | "approve";
  readonly wallet: `0x${string}`;
  /** Decimal string of the batch nonce the signature committed to. */
  readonly nonce: string;
  /** Unix seconds — past it the batch can never execute. */
  readonly deadline: number;
  readonly createdAt: number;
};

export type PolymarketRelayStatus =
  | { readonly kind: "none" }
  | {
      readonly kind: "pending" | "settled" | "expired";
      readonly record: PolymarketRelayRecord;
    };

export type PolymarketRelay = {
  /** Capture before resolving the wallet and planning the batch. */
  readonly checkpoint?: AppRequests["checkpoint"];
  /** Decide the persisted record from chain facts; `settled`/`expired` drop it (reported once). */
  readonly reconcile: (
    group: AppGroup,
    only?: "approve" | "revoke",
  ) => Promise<PolymarketRelayStatus>;
  /**
   * The shared batch path of withdraw/redeem/merge: atomically reserve the chain nonce with CAS
   * before preparing the kernel-described `Batch`, release on pre-submit failure/rejection/settle,
   * keep on lost submit, never resubmit.
   */
  readonly run: (input: {
    readonly checkSession?: (() => void) | undefined;
    readonly group: AppGroup;
    readonly located: PolymarketAccount;
    readonly kind: PolymarketRelayRecord["kind"];
    readonly calls: ReadonlyArray<RelayerCall>;
    readonly metadata: string;
    readonly onRequest?: ((requestId: string | undefined) => void) | undefined;
  }) => Promise<{
    readonly requestId: string;
    readonly outcome: Promise<{ readonly kind: "ok" } | { readonly kind: "unknown" }>;
  }>;
};

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isKind = (value: unknown): value is PolymarketRelayRecord["kind"] =>
  value === "withdraw" ||
  value === "redeem" ||
  value === "merge" ||
  value === "revoke" ||
  value === "approve";
const isAddress = (value: unknown): value is `0x${string}` =>
  typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
const DECIMAL = /^[0-9]{1,78}$/;

type Sampling = { readonly deadline: number };

const parse = (raw: Uint8Array): PolymarketRelayRecord | Sampling | undefined => {
  const value: unknown = raw.length <= 512 ? readJson(raw) : undefined;
  if (!isRecordObject(value)) {
    return undefined;
  }
  const { reservation, deadline } = value;
  if (typeof deadline !== "number" || !Number.isSafeInteger(deadline) || deadline <= 0) {
    return undefined;
  }
  if (reservation !== undefined) {
    if (typeof reservation !== "string" || !/^0x[0-9a-f]{32}$/.test(reservation)) {
      return undefined;
    }
    if (Object.keys(value).length === 2) {
      return { deadline };
    }
  }
  if (
    Object.keys(value).some(
      (key) => !["kind", "wallet", "nonce", "deadline", "createdAt", "reservation"].includes(key),
    )
  ) {
    return undefined;
  }
  const { kind, wallet, nonce, createdAt } = value;
  if (
    !isKind(kind) ||
    !isAddress(wallet) ||
    typeof nonce !== "string" ||
    !DECIMAL.test(nonce) ||
    BigInt(nonce) >= 2n ** 256n ||
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0
  ) {
    return undefined;
  }
  return { kind, wallet, nonce, deadline, createdAt };
};

/* A closed session store means a locked vault — map it once for every method. */
const unlocked = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof EngineStoreError && error.code === "closed") {
      throw new PolymarketError("unlock-required", "vault locked", { cause: error });
    }
    throw error;
  }
};

/** Even an unreadable pending record bars a spending estimate. A read must not clear it. */
export const requireNoRelay = async (
  storage: AppStorage,
  group: AppGroup,
  name: string = NAME,
): Promise<void> => {
  if ((await unlocked(async () => storage.get(group, name))) !== undefined) {
    throw new PolymarketError("unavailable", "pending relayer batch");
  }
};

const key = (group: AppGroup) => `${group.walletId}/${group.groupIndex}`;

export function createPolymarketRelay(options: {
  readonly chain: PolymarketChain;
  readonly relayer: PolymarketRelayer;
  readonly storage: AppStorage;
  readonly requests: Pick<AppRequests, "prepare" | "outcome" | "checkpoint">;
  readonly logger: EngineLogger;
  readonly random: (length: number) => Uint8Array;
  readonly now: () => number;
  readonly venue?: PolymarketVenue;
}): PolymarketRelay {
  const venue = options.venue ?? PRODUCTION_VENUE;
  const name = venue.storage.relay;
  // A lock may close storage before the rejected approval unwinds. Only the exact owner can release.
  const deferred = new Map<string, Uint8Array>();
  const exchange = async (group: AppGroup, expected: Uint8Array | undefined, next?: Uint8Array) =>
    unlocked(async () => options.storage.compareExchange(group, name, expected, next));

  const readRaw = async (group: AppGroup) => {
    const abandoned = deferred.get(key(group));
    if (abandoned) {
      await exchange(group, abandoned);
      if (deferred.get(key(group)) === abandoned) {
        deferred.delete(key(group));
      }
    }
    const raw = await unlocked(async () => options.storage.get(group, name));
    if (raw === undefined) {
      return undefined;
    }
    const record = parse(raw);
    if (!record) {
      options.logger.warn("polymarket relay record malformed");
      throw new PolymarketError("malformed", "unreadable pending relayer batch");
    }
    if (!("nonce" in record)) {
      if (Math.floor(options.now() / 1000) <= record.deadline) {
        throw new PolymarketError("busy", "another operation is reserving the nonce");
      }
      if (!(await exchange(group, raw))) {
        throw new PolymarketError("busy", "relayer reservation changed");
      }
      return undefined;
    }
    return { raw, record };
  };

  const release = async (group: AppGroup, expected: Uint8Array): Promise<void> => {
    try {
      await exchange(group, expected);
    } catch (error) {
      if (!(error instanceof PolymarketError && error.category === "unlock-required")) {
        throw error;
      }
      deferred.set(key(group), expected);
    }
  };

  const reconcile: PolymarketRelay["reconcile"] = async (group, only) => {
    const stored = await readRaw(group);
    // Revocation must not consume the host's one-shot withdrawal or claim result.
    if (!stored || (only !== undefined && stored.record.kind !== only)) {
      return { kind: "none" };
    }
    const { raw, record } = stored;
    const nonce = await options.chain.walletNonce(record.wallet);
    if (nonce > BigInt(record.nonce)) {
      await release(group, raw);
      return { kind: "settled", record };
    }
    if (Math.floor(options.now() / 1000) > record.deadline) {
      await release(group, raw);
      return { kind: "expired", record };
    }
    return { kind: "pending", record };
  };

  return {
    reconcile,
    checkpoint: options.requests.checkpoint,
    run: async ({ group, located, kind, calls, metadata, checkSession, onRequest }) => {
      checkSession?.();
      const status = await reconcile(group, kind === "revoke" ? "revoke" : undefined);
      if (status.kind === "pending") {
        throw new PolymarketError("busy", `a relayer ${status.record.kind} is still pending`);
      }
      checkSession?.();
      // Own the lane before sampling: a completed batch can leave an empty slot but a newer nonce.
      const reservation = toHex(options.random(16));
      const createdAt = Math.floor(options.now() / 1000);
      const deadline = createdAt + BATCH_DEADLINE_SECONDS;
      let bytes = utf8ToBytes(JSON.stringify({ reservation, deadline }));
      if (!(await exchange(group, undefined, bytes))) {
        throw new PolymarketError("busy", "another relayer operation reserved this nonce");
      }
      let pending;
      let nonce: bigint;
      try {
        nonce = await options.chain.walletNonce(located.wallet);
        checkSession?.();
        const record: PolymarketRelayRecord = {
          kind,
          wallet: located.wallet,
          nonce: nonce.toString(10),
          deadline,
          createdAt,
        };
        const reserved = utf8ToBytes(JSON.stringify({ ...record, reservation }));
        if (
          Math.floor(options.now() / 1000) > deadline ||
          !(await exchange(group, bytes, reserved))
        ) {
          throw new PolymarketError("busy", "nonce reservation expired");
        }
        bytes = reserved;
        pending = await prepareOwner(
          options.requests,
          group,
          located,
          {
            kind: "batch",
            nonce,
            deadline,
            calls,
          },
          checkSession,
          venue,
        );
      } catch (error) {
        await release(group, bytes);
        throw error;
      }
      onRequest?.(pending.id);
      const outcome = (async (): Promise<{ kind: "ok" } | { kind: "unknown" }> => {
        let signature: `0x${string}`;
        try {
          signature = toHex(await ownerSignature(options.requests, pending.id));
          checkSession?.();
          if (Math.floor(options.now() / 1000) > deadline) {
            throw new PolymarketError("rejected", "batch deadline passed before submission");
          }
        } catch (error) {
          onRequest?.(undefined);
          await release(group, bytes);
          throw error;
        }
        onRequest?.(undefined);
        try {
          await options.relayer.submitBatch({
            signer: located.signer,
            wallet: located.wallet,
            calls,
            signature,
            nonce,
            deadline,
            metadata,
          });
          await release(group, bytes);
          return { kind: "ok" };
        } catch (error) {
          if (error instanceof PolymarketError && error.category === "rejected") {
            await release(group, bytes);
            throw error;
          }
          /* A lost submit (timeout/network/5xx/poll lapse) is `unknown`: the batch may still
             confirm — the record stays and reconcile decides it from chain facts. We never
             resubmit automatically. */
          return { kind: "unknown" };
        }
      })();
      return { requestId: pending.id, outcome };
    },
  };
}

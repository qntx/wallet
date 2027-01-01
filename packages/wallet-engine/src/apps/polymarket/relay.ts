/**
 * Relayer operations (design invariant 7): one relayer batch may be in flight per group. Before a
 * batch submits, its record `{kind, wallet, nonce, deadline, createdAt}` lands in the app's
 * encrypted storage under the `relay` record name — the batch nonce is the idempotency key, so a
 * retry before it lands reuses the same nonce and at most one executes. `reconcile` decides a
 * persisted record from chain facts alone: the wallet's nonce moved past it → `settled`; the
 * deadline passed with the nonce unchanged → `expired` (provably never executed); otherwise
 * `pending`, and any new operation is refused `busy`. Lost submits are never auto-resubmitted. A
 * malformed record reads as absent with one content-free warning; a closed store (locked vault) is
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
import type { PolymarketAccount } from "./wallets.ts";

/** The record name in the app's encrypted storage. */
const NAME = "relay";
/** The SDK's batch deadline window (research.md §1 — 600 seconds). */
const BATCH_DEADLINE_SECONDS = 600;

export type PolymarketRelayRecord = {
  readonly kind: "withdraw" | "redeem" | "merge" | "revoke";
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
  readonly reconcile: (group: AppGroup) => Promise<PolymarketRelayStatus>;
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
  value === "withdraw" || value === "redeem" || value === "merge" || value === "revoke";
const isAddress = (value: unknown): value is `0x${string}` =>
  typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
const DECIMAL = /^[0-9]+$/;

/** The strict record shape: exactly the five keys, each valid. */
const parse = (raw: Uint8Array): PolymarketRelayRecord | undefined => {
  const value: unknown = readJson(raw);
  if (!isRecordObject(value)) {
    return undefined;
  }
  if (
    Object.keys(value).some(
      (key) => !["kind", "wallet", "nonce", "deadline", "createdAt"].includes(key),
    )
  ) {
    return undefined;
  }
  const { kind, wallet, nonce, deadline, createdAt } = value;
  if (
    !isKind(kind) ||
    !isAddress(wallet) ||
    typeof nonce !== "string" ||
    !DECIMAL.test(nonce) ||
    typeof deadline !== "number" ||
    !Number.isSafeInteger(deadline) ||
    deadline <= 0 ||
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
export const requireNoRelay = async (storage: AppStorage, group: AppGroup): Promise<void> => {
  if ((await unlocked(async () => storage.get(group, NAME))) !== undefined) {
    throw new PolymarketError("unavailable", "pending relayer batch");
  }
};

export function createPolymarketRelay(options: {
  readonly chain: PolymarketChain;
  readonly relayer: PolymarketRelayer;
  readonly storage: AppStorage;
  readonly requests: Pick<AppRequests, "prepare" | "outcome" | "checkpoint">;
  readonly logger: EngineLogger;
  readonly now: () => number;
}): PolymarketRelay {
  const readRaw = async (
    group: AppGroup,
  ): Promise<{
    readonly raw: Uint8Array | undefined;
    readonly record: PolymarketRelayRecord | undefined;
  }> => {
    const raw = await unlocked(async () => options.storage.get(group, NAME));
    if (raw === undefined) {
      return { raw: undefined, record: undefined };
    }
    const parsed = parse(raw);
    if (parsed === undefined) {
      options.logger.warn(
        `polymarket relay ${group.walletId}/${group.groupIndex} skipped: malformed`,
      );
    }
    return { raw, record: parsed };
  };

  const release = async (group: AppGroup, expected: Uint8Array): Promise<void> => {
    try {
      await unlocked(async () => options.storage.compareExchange(group, NAME, expected, undefined));
    } catch (error) {
      if (!(error instanceof PolymarketError && error.category === "unlock-required")) {
        throw error;
      }
    }
  };

  const reconcile = async (group: AppGroup): Promise<PolymarketRelayStatus> => {
    const { raw, record } = await readRaw(group);
    if (raw === undefined || record === undefined) {
      return { kind: "none" };
    }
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
      const { raw, record } = await readRaw(group);
      if (record !== undefined) {
        const currentNonce = await options.chain.walletNonce(record.wallet);
        if (
          currentNonce <= BigInt(record.nonce) &&
          Math.floor(options.now() / 1000) <= record.deadline
        ) {
          throw new PolymarketError("busy", `a relayer ${record.kind} is still pending`);
        }
      }
      const nonce = await options.chain.walletNonce(located.wallet);
      checkSession?.();
      const nowSec = Math.floor(options.now() / 1000);
      const deadline = nowSec + BATCH_DEADLINE_SECONDS;
      const bytes = utf8ToBytes(
        JSON.stringify({
          kind,
          wallet: located.wallet,
          nonce: nonce.toString(10),
          deadline,
          createdAt: nowSec,
        } satisfies PolymarketRelayRecord),
      );
      const won = await unlocked(async () =>
        options.storage.compareExchange(group, NAME, raw, bytes),
      );
      if (!won) {
        throw new PolymarketError("busy", "another relayer operation reserved this nonce");
      }
      let pending;
      try {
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

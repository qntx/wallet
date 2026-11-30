/**
 * Dependency-light helpers shared by the root entry: the Spark account state key and the idempotent
 * transfer id. They live outside `controller.ts` so the root bundle never reaches the controller
 * class or the Spark client through them.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";

import { uuidv7 } from "@qntx/spark";
import type { SparkAccountRef } from "@qntx/wallet/protocol";

/** The `SparkControllerState.accounts` key of an account. */
export const sparkAccountKey = (ref: SparkAccountRef): string =>
  `${ref.walletId}:${ref.groupIndex}:${ref.network}`;

/**
 * A request's idempotent transfer id: a UUIDv7 — the shape the SO expects — whose random bits are
 * keyed by the request id, so a retry after a lost response resumes the same payment instead of
 * paying twice.
 */
export const sparkTransferId = (requestId: string, createdAt: number): string =>
  uuidv7(
    () => sha256(utf8ToBytes(`qntx/spark/transfer-id\0${requestId}`)).subarray(0, 10),
    () => createdAt,
  );

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import * as z from "zod/mini";

import type { ConnectionSession } from "../connect/controller.ts";
import { internalError, limitExceeded, unauthorized } from "../connect/errors.ts";
import { operationStores } from "../connect/operations.ts";
import { readJson } from "../store/json.ts";
import type { WalletConnectEngine } from "./namespaces.ts";
import type { SessionRequestItem } from "./queue.ts";

const header = { id: z.int(), jsonrpc: z.literal("2.0") };
const receipt = z.union([
  z.strictObject({ ...header, result: z.json() }),
  z.strictObject({ ...header, error: z.strictObject({ code: z.int(), message: z.string() }) }),
]);
const record = z.strictObject({ id: z.int(), digest: z.string(), answer: z.optional(receipt) });
const MAX_RECORDS = 500;
const ledger = z.array(record).check(z.maxLength(MAX_RECORDS));
const MAX_BYTES = 4 * 1024 * 1024;
const uncertain = () => internalError("request outcome unknown; check status before retrying");

export type Answer = { readonly id: number; readonly jsonrpc: "2.0" } & (
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } }
);

type Reservation =
  | { readonly kind: "answered"; readonly answer: Answer }
  | { readonly kind: "reserved"; readonly finish: (answer?: Answer) => Promise<void> };

/**
 * One bounded encrypted row per session. The topic queue serializes updates; CAS also excludes
 * competing engines. Never evict an id to admit another spend. Only a known unsigned interruption
 * can remove a reservation; a crash in the execution window leaves an uncertain outcome.
 */
export async function reserve(
  connections: WalletConnectEngine["connections"],
  session: ConnectionSession,
  item: SessionRequestItem,
  answered: boolean,
): Promise<Reservation> {
  const store = await operationStores.get(connections)?.();
  if (!store || !Number.isSafeInteger(item.id)) {
    throw unauthorized();
  }
  const collection = store.collection("wc-requests");
  const raw = await collection.get(session.id);
  if (raw !== undefined && raw.length > MAX_BYTES) {
    throw uncertain();
  }
  const parsed = ledger.safeParse(raw === undefined ? [] : readJson(raw));
  if (!parsed.success) {
    throw uncertain();
  }
  const { id, topic, chainId, method, params } = item;
  const input = [
    topic,
    id,
    chainId,
    method,
    params,
    session.group,
    session.scopes[chainId]?.accounts,
  ];
  const digest = bytesToHex(sha256(utf8ToBytes(JSON.stringify(input))));
  const prior = parsed.data.find((entry) => entry.id === id);
  if (prior !== undefined) {
    if (prior.digest !== digest) {
      throw unauthorized();
    }
    if (prior.answer?.id !== id) {
      throw uncertain();
    }
    return { kind: "answered", answer: prior.answer };
  }
  // Older SDK history is a denial marker, never a source of plaintext receipts.
  if (answered) {
    throw unauthorized();
  }
  const encode = (answer?: Answer) =>
    utf8ToBytes(JSON.stringify([...parsed.data, { id, digest, answer }]));
  const pending = encode();
  if (parsed.data.length >= MAX_RECORDS || pending.length > MAX_BYTES) {
    throw limitExceeded("start a new WalletConnect session");
  }
  if (!(await collection.compareExchange(session.id, raw, pending))) {
    throw uncertain();
  }
  return {
    kind: "reserved",
    finish: async (answer) => {
      const next = answer === undefined ? raw : encode(answer);
      if (
        (next !== undefined && next.length > MAX_BYTES) ||
        !(await collection.compareExchange(session.id, pending, next))
      ) {
        throw uncertain();
      }
    },
  };
}

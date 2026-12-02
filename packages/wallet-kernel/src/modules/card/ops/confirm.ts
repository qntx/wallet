/** Two-session confirmation of card answers (design §2, §4). */
import { equalBytes } from "@noble/ciphers/utils.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToNumberBE, numberToBytesBE } from "@noble/curves/utils.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";

import { KernelError } from "../../../errors.ts";
import { pathString } from "../../chains/keys.ts";
import { PRICE_VERIFIED, priceOf } from "../budget.ts";
import { cmd } from "../protocol/commands.ts";
import { decode } from "../protocol/decode.ts";
import type { WalletInfo } from "../protocol/decode.ts";
import type { TapSession } from "../tap.ts";
import type { Needed } from "./shared.ts";
import { PLAN_MARGIN_MS } from "./shared.ts";

/** First answers per `${curve}:${path}`, awaiting confirmation. */
export type NodeReads = Map<string, { readonly value: string; readonly session: symbol }>;

const HARDENED = 0x80000000;
const NODE_PRICE = priceOf("public-key");
const ZERO32 = new Uint8Array(32);
const SECP_ORDER = secp256k1.Point.Fn.ORDER;

const keyOf = (needed: Needed): string => `${needed.curve}:${pathString(needed.path)}`;

const ser32 = (index: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, index);
  return out;
};

type SecpNode = { readonly k: bigint; readonly c: Uint8Array };
type EdNode = { readonly k: Uint8Array; readonly c: Uint8Array };

const secpChild = (parent: SecpNode, index: number): SecpNode | undefined => {
  if (index < HARDENED && parent.k === 0n) {
    return undefined;
  }
  const key =
    index >= HARDENED
      ? concatBytes(new Uint8Array([0]), numberToBytesBE(parent.k, 32), ser32(index))
      : concatBytes(secp256k1.getPublicKey(numberToBytesBE(parent.k, 32), true), ser32(index));
  const digest: Uint8Array = hmac(sha512, parent.c, key);
  const il = bytesToNumberBE(digest.subarray(0, 32));
  const k = (il + parent.k) % SECP_ORDER;
  return il >= SECP_ORDER || k === 0n
    ? undefined
    : { k, c: new Uint8Array(digest.subarray(32, 64)) };
};

const secpAt = (root: SecpNode, path: ReadonlyArray<number>): SecpNode | undefined => {
  let node: SecpNode | undefined = root;
  for (const index of path) {
    node = node === undefined ? undefined : secpChild(node, index);
  }
  return node;
};

const edAt = (root: EdNode, path: ReadonlyArray<number>): EdNode | undefined => {
  let node: EdNode | undefined = root;
  for (const index of path) {
    if (node === undefined || index < HARDENED) {
      return undefined;
    }
    const digest: Uint8Array = hmac(
      sha512,
      node.c,
      concatBytes(new Uint8Array([0]), node.k, ser32(index)),
    );
    node = {
      k: new Uint8Array(digest.subarray(0, 32)),
      c: new Uint8Array(digest.subarray(32, 64)),
    };
  }
  return node;
};

const hmacRoot = (label: string): Uint8Array => hmac(sha512, utf8ToBytes(label), new Uint8Array(0));

/** True when `value` is the public node of a tree no seed went into (design §2). */
const seedFree = (needed: Needed, value: string): boolean => {
  const scan = <Node>(
    emptyRoot: Node,
    zeroRoot: Node,
    at: (root: Node, path: ReadonlyArray<number>) => Node | undefined,
    hit: (node: Node) => boolean,
  ): boolean => {
    const empty = at(emptyRoot, needed.path);
    if (empty !== undefined && hit(empty)) {
      return true;
    }
    for (let atZero = 0; atZero <= needed.path.length; atZero += 1) {
      const zero = at(zeroRoot, needed.path.slice(atZero));
      if (zero !== undefined && hit(zero)) {
        return true;
      }
    }
    return false;
  };
  const empty = hmacRoot(needed.curve === "secp256k1" ? "Bitcoin seed" : "ed25519 seed");
  if (needed.curve === "secp256k1") {
    return scan(
      { k: bytesToNumberBE(empty.subarray(0, 32)), c: new Uint8Array(empty.subarray(32, 64)) },
      { k: 0n, c: new Uint8Array(ZERO32) },
      secpAt,
      (node) => bytesToHex(node.c) === value.slice(66),
    );
  }
  return scan(
    { k: new Uint8Array(empty.subarray(0, 32)), c: new Uint8Array(empty.subarray(32, 64)) },
    { k: new Uint8Array(ZERO32), c: new Uint8Array(ZERO32) },
    edAt,
    (node) => bytesToHex(ed25519.getPublicKey(node.k)) === value,
  );
};

const readNode = async (tap: TapSession, needed: Needed): Promise<string> => {
  const data = await tap.send(cmd.publicKey(needed.curve, needed.path));
  if (needed.curve === "secp256k1") {
    const { publicKey, chainCode } = decode.publicKey(data);
    return bytesToHex(publicKey) + bytesToHex(chainCode);
  }
  return bytesToHex(decode.weiPoint(data));
};

/** Fetches and confirms `paths`; a fault invalidates everything this call staged. */
export const fetchNodes = async (
  tap: TapSession,
  paths: ReadonlyArray<Needed>,
  reads: NodeReads,
  accessHash: Uint8Array,
  plan: number,
): Promise<void> => {
  let faulted = false;
  const fault = (): never => {
    faulted = true;
    throw new KernelError("card-fault", "card answer unconfirmed");
  };
  const confirmed = new Set<string>();
  const staged = {
    nodes: {} as Record<string, { key: string; chainCode: string }>,
    ed25519: {} as Record<string, string>,
  };
  tap.update((d) => {
    if (faulted || d.body === undefined) {
      return;
    }
    d.body = {
      ...d.body,
      nodes: { ...d.body.nodes, ...staged.nodes },
      ed25519: { ...d.body.ed25519, ...staged.ed25519 },
    };
  });
  const room = (): number => Math.floor((plan - PLAN_MARGIN_MS - tap.cost()) / NODE_PRICE);
  const stage = (needed: Needed, value: string): void => {
    confirmed.add(keyOf(needed));
    const key = pathString(needed.path);
    if (needed.curve === "secp256k1") {
      staged.nodes[key] = { key: value.slice(0, 66), chainCode: value.slice(66) };
    } else {
      staged.ed25519[key] = value;
    }
  };
  for (;;) {
    const confirming = paths.filter((needed) => {
      const read = reads.get(keyOf(needed));
      return read !== undefined && read.session !== tap.session;
    });
    const batch = confirming.slice(0, Math.max(0, room()));
    for (const needed of batch) {
      const key = keyOf(needed);
      const first = reads.get(key);
      reads.delete(key);
      if (first === undefined) {
        continue;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- PUBLIC_KEYs are strictly sequential
      const value = await readNode(tap, needed);
      if (value !== first.value || seedFree(needed, value)) {
        fault();
      }
      stage(needed, value);
    }
    if (batch.length < confirming.length) {
      return;
    }
    const fresh = paths.filter(
      (needed) => !reads.has(keyOf(needed)) && !confirmed.has(keyOf(needed)),
    );
    if (fresh.length === 0) {
      return;
    }
    const available = room();
    if (available * NODE_PRICE >= 2 * fresh.length * NODE_PRICE + PRICE_VERIFIED) {
      for (const needed of fresh) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- PUBLIC_KEYs are strictly sequential
        reads.set(keyOf(needed), { value: await readNode(tap, needed), session: tap.session });
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- reopen and verify are strictly sequential
      await tap.reopen();
      // oxlint-disable-next-line eslint/no-await-in-loop -- VERIFY follows the reopen in the same session
      const verified = await tap.verify(accessHash);
      if (!verified.ok) {
        fault();
      }
      continue;
    }
    for (const needed of fresh.slice(0, Math.max(0, available))) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- PUBLIC_KEYs are strictly sequential
      reads.set(keyOf(needed), { value: await readNode(tap, needed), session: tap.session });
    }
    return;
  }
};

/** Confirms WalletInfo through a reopened verified session. */
export const confirmInfo = async (
  tap: TapSession,
  accessHash: Uint8Array,
  info: WalletInfo,
): Promise<void> => {
  await tap.reopen();
  const again = await tap.verify(accessHash);
  if (
    !again.ok ||
    !equalBytes(again.info.masterPublicKey, info.masterPublicKey) ||
    again.info.origin !== info.origin ||
    !equalBytes(concatBytes(...again.info.members), concatBytes(...info.members))
  ) {
    throw new KernelError("card-fault", "wallet info unconfirmed");
  }
};

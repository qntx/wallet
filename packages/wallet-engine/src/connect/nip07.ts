/**
 * The NIP-07 (`window.nostr`) handler — the bridge routes `provider: "nostr"` messages here.
 * `getPublicKey` asks for the active identity (a `nostr` connection approval when the origin is not
 * yet authorized); `signEvent` is policy-gated — an allowed kind signs directly through the
 * identity's signer, anything else (or one of the forced-confirm kinds) goes through the request
 * pipeline's `nostr-sign` for an explicit approval; `nip04`/`nip44` `encrypt` needs authorization
 * and `decrypt` additionally needs the session's `nostrPolicy.decrypt`.
 */
import type { Event } from "@qntx/nostr";
import type { NostrKeyRef } from "@qntx/wallet";
import type { WalletSigner } from "@qntx/wallet/nostr";

import type { RequestController } from "../requests/controller.ts";
import type { MiniAppOrigin } from "../requests/types.ts";
import { useSession } from "./controller.ts";
import type { ConnectionController, ConnectionOrigin } from "./controller.ts";
import { invalidParams, unauthorized, unsupportedMethod } from "./errors.ts";

/** Nostr event kinds that miniapps are never permitted to request to sign. */
export const FORBIDDEN_NOSTR_KINDS: ReadonlyArray<number> = [
  4, 62, 443, 444, 445, 4454, 4455, 7374, 7375, 7376, 10044, 13194, 17375, 22242, 23194, 23195,
  23196, 23197, 24133, 27235, 27236, 30443,
];

/** A NIP-07 method call from the page. */
export type Nip07Request = {
  readonly method: string;
  readonly params?: unknown;
};

export type Nip07HandlerOptions = {
  readonly connections: Pick<
    ConnectionController,
    "checkOrigin" | "authorize" | "session" | "nostrIdentity" | "nostrPolicy" | "request" | "touch"
  >;
  readonly requests: Pick<RequestController, "prepare" | "outcome">;
  /** `nostr(wallet).signer(ref)` — the session identity's signer. */
  readonly signerFor: (ref: NostrKeyRef) => WalletSigner;
};

const blossomTag = (
  tags: ReadonlyArray<ReadonlyArray<string>>,
  name: string,
  re: RegExp,
): number => {
  let count = 0;
  for (const tag of tags) {
    if (tag[0] !== name) {
      continue;
    }
    if (tag.length !== 2 || !re.test(tag[1] ?? "")) {
      return -1;
    }
    count += 1;
  }
  return count;
};

const isValidBlossomUpload = (tags: ReadonlyArray<ReadonlyArray<string>>): boolean =>
  blossomTag(tags, "t", /^upload$/) === 1 &&
  blossomTag(tags, "expiration", /^\d+$/) === 1 &&
  blossomTag(tags, "x", /^[0-9a-f]{64}$/) > 0;

const MINIAPP_ALWAYS_ASK: ReadonlySet<number> = new Set([
  13, 14, 15, 1059, 1984, 21059, 24242, 28934, 28935, 28936, 30015, 30030, 30063, 30509, 31989,
  31990, 32267, 35128, 35129, 35130, 35131, 39000, 39001, 39002, 39003, 39089,
]);

/**
 * `signEvent` of these kinds always asks for explicit confirmation, whatever the policy allows.
 * Mini-apps use the surgical `@qntx/miniapp` set; browser dApps keep the replaceable, ephemeral and
 * addressable blanket range (10000–39999).
 */
const forcesConfirmation = (caller: ConnectionOrigin, kind: number): boolean =>
  kind === 0 ||
  kind === 3 ||
  kind === 5 ||
  (caller.kind === "miniapp"
    ? MINIAPP_ALWAYS_ASK.has(kind) ||
      (kind >= 10_000 && kind <= 19_999) ||
      (kind >= 30_000 && kind <= 30_009)
    : kind >= 10_000 && kind < 40_000);

const MAX_TAGS = 64;
const MAX_TAG_ITEMS = 32;
const MAX_TAG_ITEM_LENGTH = 1024;
const MAX_CONTENT_LENGTH = 128 * 1024;
const INVALID_EVENT = "invalid event";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const cryptPair = (params: unknown): readonly [string, string] => {
  if (!Array.isArray(params)) {
    throw invalidParams("expected [peer, text]");
  }
  const [peer, text] = params as ReadonlyArray<unknown>;
  if (!isStr(peer) || !isStr(text)) {
    throw invalidParams("expected [peer, text]");
  }
  return [peer, text];
};

const isStr = (v: unknown): v is string => typeof v === "string";

/**
 * Strict event validation: `kind` is an integer 0–65535, `created_at` a safe integer, `tags` a
 * bounded `string[][]`, `content` a bounded string and `pubkey` — when present — a string.
 */
function checkEvent(value: unknown): {
  readonly kind: number;
  readonly content: string;
  readonly created_at: number;
  readonly tags: ReadonlyArray<ReadonlyArray<string>>;
  readonly pubkey?: string;
} {
  if (!isObject(value)) {
    throw invalidParams(INVALID_EVENT);
  }
  const { kind, content, pubkey, tags, created_at: createdAt } = value;
  if (
    !isInt(kind) ||
    kind < 0 ||
    kind > 65_535 ||
    !isStr(content) ||
    content.length > MAX_CONTENT_LENGTH ||
    (pubkey !== undefined && !isStr(pubkey)) ||
    !isInt(createdAt) ||
    !Array.isArray(tags) ||
    tags.length > MAX_TAGS
  ) {
    throw invalidParams(INVALID_EVENT);
  }
  const checkedTags = Array.from(tags, (tag: unknown): string[] => {
    if (!Array.isArray(tag) || tag.length > MAX_TAG_ITEMS) {
      throw invalidParams(INVALID_EVENT);
    }
    return Array.from(tag, (item: unknown): string => {
      if (!isStr(item) || item.length > MAX_TAG_ITEM_LENGTH) {
        throw invalidParams(INVALID_EVENT);
      }
      return item;
    });
  });
  return {
    kind,
    content,
    created_at: createdAt,
    tags: checkedTags,
    ...(pubkey === undefined ? {} : { pubkey }),
  };
}

export class Nip07Handler {
  private readonly options: Nip07HandlerOptions;

  constructor(options: Nip07HandlerOptions) {
    this.options = options;
  }

  async handle(origin: string | MiniAppOrigin, request: Nip07Request): Promise<unknown> {
    const { connections } = this.options;
    const caller = connections.checkOrigin(origin);
    switch (request.method) {
      case "getPublicKey":
        return this.publicKey(caller);
      case "signEvent":
        return useSession(connections, caller.origin, async () =>
          this.signEvent(caller, request.params),
        );
      case "nip04.encrypt":
      case "nip04.decrypt":
      case "nip44.encrypt":
      case "nip44.decrypt": {
        if (caller.kind === "miniapp" && request.method.startsWith("nip04.")) {
          throw unsupportedMethod(request.method);
        }
        connections.authorize(caller.origin, "nostr", request.method);
        const [peer, text] = cryptPair(request.params);
        return useSession(connections, caller.origin, async () =>
          this.crypt(caller.origin, request.method, peer, text),
        );
      }

      default:
        throw unsupportedMethod(request.method);
    }
  }

  /** The session's bound identity pubkey — a `nostr` connection approval when none yet. */
  private async publicKey(caller: ConnectionOrigin): Promise<string> {
    const { connections } = this.options;
    const { origin } = caller;
    if (connections.nostrIdentity(origin) === undefined) {
      await connections.request(caller, { kind: "connect", namespace: "nostr" });
    }
    const granted = connections.nostrIdentity(origin);
    if (granted === undefined) {
      throw unauthorized();
    }
    return useSession(connections, origin, () => granted.pubkey);
  }

  private async signEvent(caller: ConnectionOrigin, params: unknown): Promise<Event> {
    const { origin } = caller;
    const { connections, requests, signerFor } = this.options;
    const session = connections.authorize(origin, "nostr", "signEvent");
    const bound = connections.nostrIdentity(origin);
    if (bound === undefined) {
      throw unauthorized();
    }
    const { pubkey } = bound;
    const event = checkEvent(Array.isArray(params) ? params[0] : params);
    if (
      caller.kind === "miniapp" &&
      (FORBIDDEN_NOSTR_KINDS.includes(event.kind) ||
        (event.kind === 24242 && !isValidBlossomUpload(event.tags)))
    ) {
      throw unauthorized();
    }
    // A page-supplied pubkey must equal the session identity's or be absent.
    if (event.pubkey !== undefined && event.pubkey !== pubkey) {
      throw invalidParams("event.pubkey mismatch");
    }
    const policy = session.nostrPolicy ?? { signing: "ask", decrypt: false };
    const direct =
      policy.signing === "always" ||
      (typeof policy.signing === "object" && policy.signing.kinds.includes(event.kind));
    const signing = { ...event, pubkey };
    if (direct && !forcesConfirmation(caller, event.kind)) {
      return signerFor(bound.ref).signEvent(signing);
    }
    const pending = await requests.prepare({
      method: "nostr-sign",
      origin: caller,
      ref: bound.ref,
      event: signing,
    });
    const outcome = await requests.outcome(pending.id);
    if (outcome === undefined || !("event" in outcome)) {
      throw unauthorized();
    }
    return outcome.event;
  }

  private async crypt(origin: string, method: string, peer: string, text: string): Promise<string> {
    const { connections, signerFor } = this.options;
    if (method.endsWith(".decrypt") && connections.nostrPolicy(origin)?.decrypt !== true) {
      throw unauthorized();
    }
    const bound = connections.nostrIdentity(origin);
    if (bound === undefined) {
      throw unauthorized();
    }
    const signer = signerFor(bound.ref);
    const fn =
      method === "nip04.encrypt"
        ? signer.nip04Encrypt
        : method === "nip04.decrypt"
          ? signer.nip04Decrypt
          : method === "nip44.encrypt"
            ? signer.nip44Encrypt
            : signer.nip44Decrypt;
    if (fn === undefined) {
      throw unauthorized();
    }
    return fn(peer, text);
  }
}

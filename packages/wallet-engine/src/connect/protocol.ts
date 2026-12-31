/**
 * `@qntx/wallet-engine/connect/protocol` — the versioned page↔host bridge envelope, version 1. Zero
 * imports: an SDK bundles this module alone, and the browser bridge, the mini-app bridge and the
 * injected provider all parse and produce exactly what it defines.
 *
 * Compatibility rule: `qntx` is an integer version. Within a version the envelope is frozen — field
 * set, types, provider set, event set, reply shapes; any change to them is a new version. A host
 * accepts the versions it lists (now only 1) and answers each request in that request's version;
 * messages of other versions are dropped without reply. Methods and params are not part of the
 * envelope. Removing a version is a breaking change recorded in MIGRATION.
 *
 * Bridge-level (stateful) rules, enforced by the bridges rather than this module: a request id
 * strictly increases within its document — one at or below the document's high-water mark is a
 * replay and dropped, as is any id of a retired document; accepted requests are rate-limited to 120
 * per minute per session key and the 121st gets a `-32005` error reply; a request of an unknown
 * version or a malformed envelope gets no reply (its reply shape is unknown), while an unknown
 * method is not an envelope error — the provider surface answers it.
 */

/** The only envelope version this build speaks. */
export const PROTOCOL_VERSION = 1 as const;

/** The largest request a transport accepts, in UTF-8 bytes. */
export const MAX_MESSAGE_BYTES: number = 128 * 1024;

export const BRIDGE_PROVIDERS = [
  "eip1193",
  "nostr",
  "webln",
  "solana",
  "bitcoin",
  "tron",
  "host",
] as const;
export const BRIDGE_EVENTS = [
  "connect",
  "accountsChanged",
  "chainChanged",
  "disconnect",
  "standard:events",
  "bitcoin:events",
  "tron",
  "host:back",
  "host:visibilityChanged",
  "host:accountChanged",
] as const;

export type BridgeProvider = (typeof BRIDGE_PROVIDERS)[number];
export type BridgeEventName = (typeof BRIDGE_EVENTS)[number];

/** Any value the JSON wire carries. */
export type BridgeJson =
  // oxlint-disable-next-line typescript/no-restricted-types -- the JSON wire carries null
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<BridgeJson>
  | { readonly [key: string]: BridgeJson };

export type BridgeRequest = {
  readonly qntx: 1;
  /** The sending document's lowercase UUIDv4 — one per document, void on reload. */
  readonly doc: string;
  /** A safe integer ≥ 1, strictly increasing within the document. */
  readonly id: number;
  readonly provider: BridgeProvider;
  readonly method: string;
  readonly params?: BridgeJson;
};

export type BridgeResult = {
  readonly qntx: 1;
  readonly doc: string;
  readonly id: number;
  readonly result: BridgeJson;
};

export type BridgeError = {
  readonly qntx: 1;
  readonly doc: string;
  readonly id: number;
  readonly error: { readonly code: number; readonly message: string };
};

/** An event is unsolicited; `doc` is absent only when no document is current. */
export type BridgeEvent = {
  readonly qntx: 1;
  readonly doc?: string;
  readonly event: BridgeEventName;
  readonly data: BridgeJson;
};

export type BridgeReply = BridgeResult | BridgeError | BridgeEvent;

const DOC = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const METHOD = /^[\u0021-\u007E]{1,128}$/;
const HEX = /^[0-9a-fA-F]*$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isDoc = (value: unknown): value is string => typeof value === "string" && DOC.test(value);

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** The exact UTF-8 length of `data` — a lone surrogate encodes as U+FFFD, like TextEncoder. */
const utf8Length = (data: string): number => {
  let length = 0;
  for (let i = 0; i < data.length; i += 1) {
    const code = data.codePointAt(i) ?? 0;
    if (code < 0x80) {
      length += 1;
    } else if (code < 0x800) {
      length += 2;
    } else if (code < 0x10000) {
      /* BMP — a lone surrogate lands here and counts its 3-byte U+FFFD replacement. */
      length += 3;
    } else {
      length += 4;
      i += 1;
    }
  }
  return length;
};

const isBridgeProvider = (value: unknown): value is BridgeProvider =>
  (BRIDGE_PROVIDERS as ReadonlyArray<unknown>).includes(value);

const isBridgeEvent = (value: unknown): value is BridgeEventName =>
  (BRIDGE_EVENTS as ReadonlyArray<unknown>).includes(value);

const exactKeys = (value: Record<string, unknown>, keys: ReadonlyArray<string>): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
};

const REQUEST_KEYS = ["qntx", "doc", "id", "provider", "method"] as const;
const REQUEST_KEYS_PARAMS = [...REQUEST_KEYS, "params"] as const;

/**
 * `data` as a version-1 request, or `undefined` — never throws. The key set is exact: a missing or
 * extra key (an `origin`, a `developer`, a `__proto__`) rejects the whole message, so nothing in a
 * request can claim an identity the host did not observe. Over `MAX_MESSAGE_BYTES` UTF-8 bytes
 * rejects before parsing.
 */
export function parseRequest(data: string): BridgeRequest | undefined {
  if (typeof data !== "string" || data.length > MAX_MESSAGE_BYTES) {
    return undefined;
  }
  if (utf8Length(data) > MAX_MESSAGE_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isObject(parsed)) {
    return undefined;
  }
  if (!exactKeys(parsed, REQUEST_KEYS) && !exactKeys(parsed, REQUEST_KEYS_PARAMS)) {
    return undefined;
  }
  const { qntx, doc, id, provider, method, params } = parsed;
  if (qntx !== PROTOCOL_VERSION) {
    return undefined;
  }
  if (!isDoc(doc) || !isId(id)) {
    return undefined;
  }
  if (!isBridgeProvider(provider)) {
    return undefined;
  }
  if (typeof method !== "string" || !METHOD.test(method)) {
    return undefined;
  }
  return {
    qntx: PROTOCOL_VERSION,
    doc,
    id,
    provider,
    method,
    /* oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wire boundary: every JSON value is a BridgeJson */
    ...(params === undefined ? {} : { params: params as BridgeJson }),
  };
}

/**
 * `data` as a version-1 reply — result, error or event — or `undefined`; never throws. No size cap:
 * the receiver trusts the host. `result`/`data` may be any JSON, null included, but the key must be
 * present.
 */
export function parseReply(data: string): BridgeReply | undefined {
  if (typeof data !== "string") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isObject(parsed)) {
    return undefined;
  }
  const { qntx, doc, id, result, error, event, data: eventData } = parsed;
  if (qntx !== PROTOCOL_VERSION) {
    return undefined;
  }
  if ("result" in parsed) {
    if (!exactKeys(parsed, ["qntx", "doc", "id", "result"]) || !isDoc(doc) || !isId(id)) {
      return undefined;
    }
    /* oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wire boundary: every JSON value is a BridgeJson */
    return { qntx: PROTOCOL_VERSION, doc, id, result: result as BridgeJson };
  }
  if ("error" in parsed) {
    if (!exactKeys(parsed, ["qntx", "doc", "id", "error"]) || !isDoc(doc) || !isId(id)) {
      return undefined;
    }
    if (
      !isObject(error) ||
      !exactKeys(error, ["code", "message"]) ||
      typeof error["code"] !== "number" ||
      !Number.isSafeInteger(error["code"]) ||
      typeof error["message"] !== "string"
    ) {
      return undefined;
    }
    return {
      qntx: PROTOCOL_VERSION,
      doc,
      id,
      error: { code: error["code"], message: error["message"] },
    };
  }
  if ("event" in parsed) {
    if (
      !exactKeys(
        parsed,
        doc === undefined ? ["qntx", "event", "data"] : ["qntx", "event", "data", "doc"],
      ) ||
      (doc !== undefined && !isDoc(doc)) ||
      !isBridgeEvent(event)
    ) {
      return undefined;
    }
    return {
      qntx: PROTOCOL_VERSION,
      ...(doc === undefined ? {} : { doc }),
      event,
      /* oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wire boundary: every JSON value is a BridgeJson */
      data: eventData as BridgeJson,
    };
  }
  return undefined;
}

/**
 * The encode input, one per message kind: the wire shapes except `params`/`result`/`data` may carry
 * `Uint8Array` values (encoded as `{ __bytes: hex }`) and a result may be `undefined` (encoded as
 * `null`).
 */
export type BridgeRequestInput = Omit<BridgeRequest, "params"> & { readonly params?: unknown };
export type BridgeResultInput = Omit<BridgeResult, "result"> & { readonly result?: unknown };
export type BridgeEventInput = Omit<BridgeEvent, "data"> & { readonly data: unknown };
export type BridgeMessageInput =
  | BridgeRequestInput
  | BridgeResultInput
  | BridgeError
  | BridgeEventInput;

const bytesReplacer = (_key: string, value: unknown): unknown =>
  value instanceof Uint8Array
    ? {
        __bytes: Array.from(value, (b) => b.toString(16).padStart(2, "0")).join(""),
      }
    : value;

/**
 * `message` as wire JSON: `Uint8Array` values encode as `{ __bytes: "<lowercase hex>" }` and a
 * result of `undefined` encodes as `null` — the `result` key is always present. The kind is
 * structural: `provider` is a request, `error` an error reply, `event` an event, anything else a
 * result. A message the strict parser would reject — an oversize or ill-shaped request, a reply
 * with a bad doc/id/error/event — throws a `RangeError`: a page-side caller fails in-page instead
 * of hanging on a reply that can never come, and a host bug fails loudly instead of hanging the
 * SDK.
 */
export function encodeMessage(message: BridgeMessageInput): string {
  const isRequest = "provider" in message;
  const wire =
    isRequest || "error" in message || "event" in message
      ? message
      : { ...message, result: message.result ?? null };
  const encoded = JSON.stringify(wire, bytesReplacer);
  if (isRequest ? parseRequest(encoded) === undefined : parseReply(encoded) === undefined) {
    throw new RangeError("the message is not a valid version-1 bridge envelope");
  }
  return encoded;
}

const isBytesEnvelope = (value: Record<string, unknown>): value is { readonly __bytes: string } => {
  const keys = Object.keys(value);
  const hex = value["__bytes"];
  return keys.length === 1 && keys[0] === "__bytes" && typeof hex === "string";
};

const MAX_WIRE_DEPTH = 64;

const reviveBytesAt = (value: unknown, depth: number): unknown => {
  if (depth > MAX_WIRE_DEPTH) {
    throw new RangeError("maximum wire nesting depth exceeded");
  }
  if (Array.isArray(value)) {
    return value.map((item) => reviveBytesAt(item, depth + 1));
  }
  if (isObject(value)) {
    if (isBytesEnvelope(value)) {
      const hex = value.__bytes;
      if (hex.length % 2 === 0 && HEX.test(hex)) {
        const out = new Uint8Array(hex.length / 2);
        for (let i = 0; i < out.length; i += 1) {
          out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
      }
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, reviveBytesAt(item, depth + 1)]),
    );
  }
  return value;
};

/**
 * A deep copy of `value` with every `{ __bytes: "<even-length hex>" }` object restored to a
 * `Uint8Array` — the reverse of `encodeMessage`'s byte encoding. Throws `RangeError` if nesting
 * depth exceeds 64.
 */
export function reviveBytes(value: unknown): unknown {
  return reviveBytesAt(value, 0);
}

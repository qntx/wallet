/// <reference types="node" />
/**
 * Regenerates vectors/connect-protocol.json without importing any package: the exact wire strings
 * the version-1 bridge envelope (`@qntx/wallet-engine/connect/protocol`) accepts and rejects. Every
 * case is `{ name, data }` with `data` the literal wire string; `requests` feed `parseRequest`,
 * `replies` feed `parseReply`.
 *
 * Run from the repo root: bun scripts/vectors/connect-protocol.ts
 */
import { writeFileSync } from "node:fs";

const MAX_MESSAGE_BYTES = 128 * 1024;
const DOC = "3f7b2e1c-1a2b-4c3d-8e4f-000000000001";
const DOC2 = "3f7b2e1c-1a2b-4c3d-8e4f-000000000002";

const wire = (message: unknown): string => JSON.stringify(message);

const request = (
  provider: string,
  method: string,
  extra: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
): string =>
  wire({
    qntx: 1,
    doc: DOC,
    id: 1,
    provider,
    method,
    ...extra,
    ...overrides,
  });

/**
 * A request wire string of exactly `bytes` UTF-8 bytes: `pad` is ASCII except its multibyte prefix,
 * so the string's UTF-16 length and byte length diverge.
 */
const sizedRequest = (bytes: number): string => {
  const prefix = wire({ qntx: 1, doc: DOC, id: 1, provider: "eip1193", method: "eth_chainId" });
  const open = `${prefix.slice(0, -1)},"params":"`;
  const seed = "€€€"; // 9 UTF-8 bytes: the byte count and the UTF-16 length diverge
  const fixed = new TextEncoder().encode(open).length + new TextEncoder().encode(seed).length + 2;
  const ascii = bytes - fixed;
  if (ascii < 0) {
    throw new Error("generator bug: negative padding");
  }
  return `${open}${seed}${"a".repeat(ascii)}"}`;
};

const utf8 = (text: string): number => new TextEncoder().encode(text).length;

const exactMax = sizedRequest(MAX_MESSAGE_BYTES);
if (utf8(exactMax) !== MAX_MESSAGE_BYTES) {
  throw new Error(`generator bug: exact-max case is ${String(utf8(exactMax))} bytes`);
}
/* MAX+1 bytes of pure ASCII: the fast length path rejects it before any byte counting. */
const overMaxAscii = ((): string => {
  const prefix = wire({ qntx: 1, doc: DOC, id: 1, provider: "eip1193", method: "eth_chainId" });
  const open = `${prefix.slice(0, -1)},"params":"`;
  const ascii = MAX_MESSAGE_BYTES + 1 - open.length - 2;
  const text = `${open}${"a".repeat(ascii)}"}`;
  if (utf8(text) !== MAX_MESSAGE_BYTES + 1 || text.length !== MAX_MESSAGE_BYTES + 1) {
    throw new Error("generator bug: over-max ascii case");
  }
  return text;
})();

/* MAX+1 bytes where the UTF-16 length stays under MAX — only the exact byte count rejects it. */
const overMaxMultibyte = ((): string => {
  const base = sizedRequest(MAX_MESSAGE_BYTES);
  /* One trailing ASCII `a` as `é`: +1 UTF-8 byte at the same UTF-16 length, so only the exact
     byte count — never the fast length path — can reject it. */
  const replaced = `${base.slice(0, -3)}é"}`;
  if (utf8(replaced) !== MAX_MESSAGE_BYTES + 1 || replaced.length >= MAX_MESSAGE_BYTES) {
    throw new Error(`generator bug: multibyte over-max case is ${String(utf8(replaced))} bytes`);
  }
  return replaced;
})();

const acceptRequests: ReadonlyArray<{ readonly name: string; readonly data: string }> = [
  { name: "eip1193-no-params", data: request("eip1193", "eth_chainId") },
  {
    name: "eip1193-params",
    data: request("eip1193", "personal_sign", {
      params: ["0xdeadbeef", "0x0000000000000000000000000000000000000000"],
    }),
  },
  {
    name: "nostr",
    data: request("nostr", "signEvent", {
      params: [{ kind: 1, content: "hi", created_at: 1767225600, tags: [] }],
    }),
  },
  { name: "webln", data: request("webln", "sendPayment", { params: "lnbc1…" }) },
  {
    name: "solana",
    data: request("solana", "solana:signMessage", {
      params: { message: { __bytes: "deadbeef" }, accounts: ["Hxab…"] },
    }),
  },
  {
    name: "bitcoin",
    data: request("bitcoin", "bitcoin:signMessage", { params: { message: { __bytes: "00" } } }),
  },
  { name: "tron", data: request("tron", "tron_signMessageV2", { params: ["hello"] }) },
  { name: "host", data: request("host", "ready", { params: { sdkVersion: "1.0.0" } }) },
  { name: "params-null", data: request("eip1193", "eth_call", { params: null }) },
  {
    name: "params-bytes",
    data: request("solana", "solana:signTransaction", {
      params: { transactions: [{ __bytes: "0123456789abcdef" }] },
    }),
  },
  { name: "id-one", data: request("eip1193", "eth_chainId", {}, { id: 1 }) },
  { name: "id-max-safe", data: request("eip1193", "eth_chainId", {}, { id: 2 ** 53 - 1 }) },
  { name: "method-128-chars", data: request("eip1193", "m".repeat(128)) },
  { name: "exactly-max-message-bytes", data: exactMax },
];

const rejectRequests: ReadonlyArray<{ readonly name: string; readonly data: string }> = [
  {
    name: "missing-qntx",
    data: wire({ doc: DOC, id: 1, provider: "eip1193", method: "eth_chainId" }),
  },
  {
    name: "missing-doc",
    data: wire({ qntx: 1, id: 1, provider: "eip1193", method: "eth_chainId" }),
  },
  {
    name: "missing-id",
    data: wire({ qntx: 1, doc: DOC, provider: "eip1193", method: "eth_chainId" }),
  },
  { name: "missing-provider", data: wire({ qntx: 1, doc: DOC, id: 1, method: "eth_chainId" }) },
  { name: "missing-method", data: wire({ qntx: 1, doc: DOC, id: 1, provider: "eip1193" }) },
  { name: "qntx-string", data: request("eip1193", "eth_chainId", {}, { qntx: "1" }) },
  { name: "doc-number", data: request("eip1193", "eth_chainId", {}, { doc: 1 }) },
  { name: "id-string", data: request("eip1193", "eth_chainId", {}, { id: "1" }) },
  { name: "provider-number", data: request("eip1193", "eth_chainId", {}, { provider: 1 }) },
  { name: "method-number", data: request("eip1193", "eth_chainId", {}, { method: 1 }) },
  {
    name: "extra-key-origin",
    data: request("eip1193", "eth_chainId", { origin: "https://evil.example" }),
  },
  { name: "extra-key-developer", data: request("eip1193", "eth_chainId", { developer: "evil" }) },
  { name: "extra-key-listed", data: request("eip1193", "eth_chainId", { listed: true }) },
  {
    name: "extra-key-proto",
    data: `{"qntx":1,"doc":"${DOC}","id":1,"provider":"eip1193","method":"eth_chainId","__proto__":{"polluted":true}}`,
  },
  { name: "extra-key-arbitrary", data: request("eip1193", "eth_chainId", { network: "eip155:1" }) },
  { name: "qntx-zero", data: request("eip1193", "eth_chainId", {}, { qntx: 0 }) },
  { name: "qntx-two", data: request("eip1193", "eth_chainId", {}, { qntx: 2 }) },
  { name: "qntx-true", data: request("eip1193", "eth_chainId", {}, { qntx: true }) },
  {
    name: "doc-uppercase",
    data: request("eip1193", "eth_chainId", {}, { doc: DOC.toUpperCase() }),
  },
  {
    name: "doc-uuidv1",
    data: request("eip1193", "eth_chainId", {}, { doc: "3f7b2e1c-1a2b-11ec-8e4f-000000000001" }),
  },
  { name: "doc-empty", data: request("eip1193", "eth_chainId", {}, { doc: "" }) },
  { name: "id-zero", data: request("eip1193", "eth_chainId", {}, { id: 0 }) },
  { name: "id-negative", data: request("eip1193", "eth_chainId", {}, { id: -1 }) },
  { name: "id-fraction", data: request("eip1193", "eth_chainId", {}, { id: 1.5 }) },
  { name: "id-2-to-53", data: request("eip1193", "eth_chainId", {}, { id: 2 ** 53 }) },
  { name: "method-empty", data: request("eip1193", "") },
  { name: "method-129-chars", data: request("eip1193", "m".repeat(129)) },
  { name: "method-space", data: request("eip1193", "eth chainId") },
  { name: "method-non-ascii", data: request("eip1193", "eth_chainIdé") },
  { name: "provider-unknown", data: request("ethereum", "eth_chainId") },
  { name: "oversize-ascii", data: overMaxAscii },
  { name: "oversize-multibyte", data: overMaxMultibyte },
  { name: "root-array", data: wire([]) },
  { name: "root-null", data: "null" },
  { name: "root-number", data: "1" },
  { name: "root-non-json", data: "{not json" },
];

const EVENTS = [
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

const acceptReplies: ReadonlyArray<{ readonly name: string; readonly data: string }> = [
  { name: "result", data: wire({ qntx: 1, doc: DOC, id: 7, result: "0x1" }) },
  { name: "result-null", data: wire({ qntx: 1, doc: DOC, id: 7, result: null }) },
  {
    name: "result-bytes",
    data: wire({ qntx: 1, doc: DOC, id: 7, result: { signature: { __bytes: "deadbeef" } } }),
  },
  {
    name: "error",
    data: wire({
      qntx: 1,
      doc: DOC,
      id: 7,
      error: { code: 4001, message: "the user rejected the request" },
    }),
  },
  ...EVENTS.flatMap((event) => [
    { name: `event-${event}-with-doc`, data: wire({ qntx: 1, doc: DOC, event, data: null }) },
    {
      name: `event-${event}-without-doc`,
      data: wire({ qntx: 1, event, data: { chainId: "0x1" } }),
    },
  ]),
];

const rejectReplies: ReadonlyArray<{ readonly name: string; readonly data: string }> = [
  { name: "result-extra-key", data: wire({ qntx: 1, doc: DOC, id: 7, result: null, extra: true }) },
  {
    name: "error-extra-key",
    data: wire({ qntx: 1, doc: DOC, id: 7, error: { code: 4001, message: "no" }, extra: true }),
  },
  {
    name: "error-payload-extra-key",
    data: wire({ qntx: 1, doc: DOC, id: 7, error: { code: 4001, message: "no", extra: 1 } }),
  },
  {
    name: "error-non-integer-code",
    data: wire({ qntx: 1, doc: DOC, id: 7, error: { code: 4001.5, message: "no" } }),
  },
  {
    name: "error-missing-message",
    data: wire({ qntx: 1, doc: DOC, id: 7, error: { code: 4001 } }),
  },
  {
    name: "event-extra-key",
    data: wire({ qntx: 1, doc: DOC, event: "connect", data: null, extra: 1 }),
  },
  {
    name: "event-unknown",
    data: wire({ qntx: 1, doc: DOC, event: "tronStateChanged", data: null }),
  },
  { name: "result-missing", data: wire({ qntx: 1, doc: DOC, id: 7 }) },
  { name: "event-missing-data", data: wire({ qntx: 1, doc: DOC, event: "connect" }) },
  { name: "wrong-version", data: wire({ qntx: 2, doc: DOC, id: 7, result: null }) },
  { name: "event-wrong-version", data: wire({ qntx: 2, doc: DOC, event: "connect", data: null }) },
  {
    name: "doc-mismatch-shape",
    data: wire({ qntx: 1, doc: DOC2.toUpperCase(), id: 7, result: null }),
  },
];

const out = {
  comment:
    "Version-1 bridge envelope wire strings generated by scripts/vectors/connect-protocol.ts — literals only, no package imports. `data` is the exact wire string: requests feed parseRequest, replies feed parseReply.",
  requests: { accept: acceptRequests, reject: rejectRequests },
  replies: { accept: acceptReplies, reject: rejectReplies },
};

writeFileSync("vectors/connect-protocol.json", `${JSON.stringify(out, null, 2)}\n`);
console.log("wrote vectors/connect-protocol.json");

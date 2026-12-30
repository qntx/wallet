/**
 * `createBrowserBridge` and `injectedScript` — the `@qntx/wallet-engine/connect` host↔page
 * transport. The bridge takes the page's origin only from `topUrl` (`nativeEvent.url`), drops
 * malformed/oversized messages, rate-limits to 120/min/origin, filters events to the current
 * origin, and voids the old origin's pending work on navigation.
 */
// oxlint-disable vitest/no-conditional-in-test -- the property oracle is inherently conditional
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  createBrowserBridge,
  injectedScript,
  PROVIDER_SCRIPT_SHA256,
  ProviderError,
} from "../src/connect/index.ts";
import type {
  BrowserBridgeOptions,
  Eip1193Event,
  Eip1193Request,
  Nip07Request,
  WeblnRequest,
  SolanaRequest,
  BitcoinRequest,
  ProviderInfo,
} from "../src/connect/index.ts";
import { PROVIDER_SCRIPT } from "../src/connect/inject.generated.ts";
import { parseRequest } from "../src/connect/protocol.ts";
import type { MiniAppOrigin, WalletConnectOrigin } from "../src/requests/types.ts";

const SITE = "https://app.example.com";
const PAGE = `${SITE}/dapp`;
const OTHER = "https://other.example.com";

const INFO: ProviderInfo = {
  name: "Qntx Wallet",
  icon: `data:image/png;base64,${"A".repeat(16)}`,
  rdns: "xyz.meowl",
};

type Handle = (
  origin: string | WalletConnectOrigin | MiniAppOrigin,
  request: Eip1193Request,
) => Promise<unknown>;

const tick = async (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve);
  });

const DOC_A = "11111111-2222-4333-8444-555555555555";
const DOC_B = "aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee";

const request = (
  id: number,
  method = "eth_chainId",
  provider = "eip1193",
  extra: object = {},
): string => JSON.stringify({ qntx: 1, doc: DOC_A, id, method, provider, ...extra });

function rig(handle: Handle = async () => Promise.resolve("result")) {
  const injections: string[] = [];
  const listeners: Array<(event: Eip1193Event) => void> = [];
  const invalidated: string[] = [];
  const handled: Array<{
    origin: string | WalletConnectOrigin | MiniAppOrigin;
    request: Eip1193Request;
  }> = [];
  const handledNostr: Array<{ origin: unknown; request: Nip07Request }> = [];
  const handledWebln: Array<{ origin: unknown; request: WeblnRequest }> = [];
  const handledSolana: Array<{ origin: unknown; request: SolanaRequest }> = [];
  const handledBitcoin: Array<{ origin: unknown; request: BitcoinRequest }> = [];
  const handledTron: Array<{ origin: unknown; request: { method: string; params?: unknown } }> = [];
  const phishing = new Set<string>();
  let now = 0;
  const options: BrowserBridgeOptions = {
    inject: (script) => {
      injections.push(script);
    },
    now: () => now,
    /* A class instance, as the real handlers are: the bridge must dispatch bound, or `this` is
       undefined and every call throws. */
    eip1193: new (class {
      /* Instance state, so an unbound dispatch has no `this` to push into and every test fails. */
      readonly calls = handled;
      readonly active = listeners;

      async handle(
        origin: string | WalletConnectOrigin | MiniAppOrigin,
        req: Eip1193Request,
      ): Promise<unknown> {
        this.calls.push({ origin, request: req });
        return handle(origin, req);
      }

      subscribe(listener: (event: Eip1193Event) => void): () => void {
        this.active.push(listener);
        return () => {
          this.active.splice(this.active.indexOf(listener), 1);
        };
      }
    })(),
    nip07: {
      handle: async (origin, req) => {
        handledNostr.push({ origin, request: req });
        return Promise.resolve("nostr-result");
      },
    },
    webln: {
      handle: async (origin, req) => {
        handledWebln.push({ origin, request: req });
        return Promise.resolve("webln-result");
      },
    },
    solana: {
      handle: async (origin, req) => {
        handledSolana.push({ origin, request: req });
        return Promise.resolve("solana-result");
      },
      subscribe: () => () => undefined,
    },
    bitcoin: {
      handle: async (origin, req) => {
        handledBitcoin.push({ origin, request: req });
        return Promise.resolve("bitcoin-result");
      },
      subscribe: () => () => undefined,
    },
    tron: {
      handle: async (origin, req) => {
        handledTron.push({ origin, request: req });
        return Promise.resolve("tron-result");
      },
      subscribe: () => () => undefined,
    },
    connections: {
      store: {
        getState: () => ({ ready: true, sessions: {}, pending: {} }),
        subscribe: () => () => undefined,
      },
      checkOrigin: (origin) => {
        if (typeof origin !== "string") {
          throw new ProviderError(4100, "origin not allowed");
        }
        if (!origin.startsWith("https://")) {
          throw new ProviderError(4100, "origin not allowed");
        }
        if (phishing.has(origin)) {
          throw new ProviderError(4100, "origin is on the phishing list");
        }
        return { kind: "browser", origin };
      },
      invalidateOrigin: (origin) => {
        invalidated.push(origin);
      },
    },
  };
  const bridge = createBrowserBridge(options);
  const emit = (event: Eip1193Event): void => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  const advance = (ms: number): void => {
    now += ms;
  };
  return {
    bridge,
    injections,
    invalidated,
    handled,
    handledNostr,
    handledWebln,
    handledSolana,
    handledBitcoin,
    handledTron,
    phishing,
    emit,
    advance,
  };
}

/** Decodes one `globalThis.__qntxReceive("<json>")` injection (the argument is a JSON string). */
const payloadOf = (script: string | undefined): unknown => {
  const match = /__qntxReceive\((.*)\)$/.exec(script ?? "");
  const literal: unknown = JSON.parse(match?.[1] ?? "null");
  return typeof literal === "string" ? JSON.parse(literal) : undefined;
};

describe("createBrowserBridge", () => {
  it("takes the origin from topUrl only — a message claiming an origin field is dropped", async () => {
    const { bridge, handled } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1, "eth_chainId", "eip1193", { origin: "https://evil.example" }));
    await tick();
    expect(handled).toHaveLength(0);
  });

  it("the handler sees the page origin as a string", async () => {
    const { bridge, handled } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1, "eth_chainId"));
    await tick();
    expect(handled).toStrictEqual([{ origin: SITE, request: { method: "eth_chainId" } }]);
  });

  it("drops a replayed or out-of-order id and a retired document", async () => {
    const { bridge, handled, injections } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(5));
    await tick();
    expect(handled).toHaveLength(1);
    /* The same id again and a lower one are replays. */
    bridge.message(PAGE, request(5));
    bridge.message(PAGE, request(4));
    await tick();
    expect(handled).toHaveLength(1);
    bridge.message(PAGE, request(6));
    await tick();
    expect(handled).toHaveLength(2);
    /* A new document retires the old one: its ids are never accepted again. */
    bridge.message(PAGE, request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
    await tick();
    expect(handled).toHaveLength(3);
    bridge.message(PAGE, request(7));
    await tick();
    expect(handled).toHaveLength(3);
    expect(injections.map(payloadOf)).toStrictEqual([
      { qntx: 1, doc: DOC_A, id: 5, result: "result" },
      { qntx: 1, doc: DOC_A, id: 6, result: "result" },
      { qntx: 1, doc: DOC_B, id: 1, result: "result" },
    ]);
  });

  it("the rate limit counts before document handling — a flooded new document does not switch", async () => {
    const { bridge, injections, advance } = rig();
    bridge.navigated(PAGE);
    for (let id = 1; id <= 120; id += 1) {
      bridge.message(PAGE, request(id));
    }
    /* The 121st message carries a new document id: the limit answers it but the current document
       stays DOC_A — a limited flood must not void the page's pending work. */
    bridge.message(PAGE, request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
    await tick();
    expect(injections.map(payloadOf)).toContainEqual({
      qntx: 1,
      doc: DOC_B,
      id: 1,
      error: { code: 4900, message: "disconnected" },
    });
    advance(60_001);
    bridge.message(PAGE, request(121));
    await tick();
    expect(injections.map(payloadOf)).toContainEqual({
      qntx: 1,
      doc: DOC_A,
      id: 121,
      result: "result",
    });
  });

  it("the handler is called for a message iff parseRequest accepts it", async () => {
    const docArb = fc.oneof(fc.constant(DOC_A), fc.uuid(), fc.string());
    const messageArb = fc.record({
      qntx: fc.oneof(fc.constant(1), fc.integer(), fc.string()),
      doc: docArb,
      id: fc.oneof(fc.integer({ min: -5, max: 2 ** 53 + 5 }), fc.double(), fc.string()),
      provider: fc.oneof(fc.constant("eip1193"), fc.constant("tron"), fc.string()),
      method: fc.oneof(fc.constant("eth_chainId"), fc.string()),
    });
    await fc.assert(
      fc.asyncProperty(messageArb, async (message) => {
        const {
          bridge,
          handled,
          handledNostr,
          handledWebln,
          handledSolana,
          handledBitcoin,
          handledTron,
        } = rig();
        bridge.navigated(PAGE);
        const data = JSON.stringify(message);
        bridge.message(PAGE, data);
        await tick();
        /* One message into a fresh bridge: nothing but the strict parser can drop it. */
        const total =
          handled.length +
          handledNostr.length +
          handledWebln.length +
          handledSolana.length +
          handledBitcoin.length +
          handledTron.length;
        expect(total).toBe(parseRequest(data) === undefined ? 0 : 1);
      }),
      { numRuns: 100 },
    );
  });

  it("routes provider: nostr to the nip07 handler", async () => {
    const { bridge, handled, handledNostr, injections } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(2, "getPublicKey", "nostr", { params: [] }));
    await tick();
    expect(handled).toHaveLength(0);
    expect(handledNostr).toStrictEqual([
      { origin: SITE, request: { method: "getPublicKey", params: [] } },
    ]);
    expect(payloadOf(injections.at(-1))).toStrictEqual({
      qntx: 1,
      doc: DOC_A,
      id: 2,
      result: "nostr-result",
    });
  });

  it("drops the messages of an origin on the phishing list, whichever provider they address", async () => {
    const { bridge, handled, handledNostr, handledWebln, handledSolana, injections, phishing } =
      rig();
    phishing.add(SITE);
    bridge.navigated(PAGE);
    for (const provider of ["eip1193", "nostr", "webln", "solana"]) {
      bridge.message(PAGE, request(1, "eth_chainId", provider));
    }
    await tick();
    expect([handled, handledNostr, handledWebln, handledSolana].map((h) => h.length)).toStrictEqual(
      [0, 0, 0, 0],
    );
    expect(injections).toHaveLength(0);
  });

  it("drops a message whose topUrl is not the current top origin", async () => {
    const { bridge, handled, injections } = rig();
    bridge.navigated(PAGE);
    bridge.message(`${OTHER}/frame`, request(1));
    await tick();
    expect(handled).toHaveLength(0);
    expect(injections).toHaveLength(0);
  });

  it.each([
    ["not JSON", "this is not json"],
    ["missing qntx", JSON.stringify({ id: 1, method: "eth_chainId", doc: DOC_A })],
    ["missing id", JSON.stringify({ qntx: 1, method: "eth_chainId", doc: DOC_A })],
    ["missing method", JSON.stringify({ qntx: 1, id: 1, doc: DOC_A })],
    ["id not a number", JSON.stringify({ qntx: 1, id: "1", method: "eth_chainId", doc: DOC_A })],
    ["negative id", request(-1)],
    ["fractional id", request(1.5)],
    ["missing provider", JSON.stringify({ qntx: 1, id: 1, method: "x", doc: DOC_A })],
    ["unknown provider", request(1, "x", "bogus")],
    ["missing doc", JSON.stringify({ qntx: 1, id: 1, method: "eth_chainId", provider: "eip1193" })],
    ["doc not a UUIDv4", request(1, "eth_chainId", "eip1193", { doc: "not-a-uuid" })],
    ["over 128 KiB", "x".repeat(128 * 1024 + 1)],
  ])("drops a malformed message (%s) without replying", async (_label, data) => {
    const { bridge, injections, handled } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, data);
    await tick();
    expect(handled).toHaveLength(0);
    expect(injections).toHaveLength(0);
  });

  it("replies to a valid request", async () => {
    const { bridge, injections } = rig(async () => Promise.resolve("0x1"));
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(7));
    await tick();
    expect(payloadOf(injections.at(-1))).toStrictEqual({
      qntx: 1,
      doc: DOC_A,
      id: 7,
      result: "0x1",
    });
  });

  it("keeps a provider error's code and message", async () => {
    const { bridge, injections } = rig(async () =>
      Promise.reject(new ProviderError(4001, "user rejected")),
    );
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(3));
    await tick();
    expect(payloadOf(injections.at(-1))).toStrictEqual({
      qntx: 1,
      doc: DOC_A,
      id: 3,
      error: { code: 4001, message: "user rejected" },
    });
  });

  it("hides any other error behind -32603", async () => {
    const { bridge, injections } = rig(async () =>
      Promise.reject(new Error("gateway https://internal.example failed")),
    );
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(4));
    await tick();
    expect(payloadOf(injections.at(-1))).toStrictEqual({
      qntx: 1,
      doc: DOC_A,
      id: 4,
      error: { code: -32603, message: "internal error" },
    });
  });

  it("rate-limits to 120 requests a minute per origin with 4900", async () => {
    const { bridge, injections } = rig();
    bridge.navigated(PAGE);
    for (let id = 1; id <= 121; id += 1) {
      bridge.message(PAGE, request(id));
    }
    await tick();
    expect(injections.map(payloadOf)).toContainEqual({
      qntx: 1,
      doc: DOC_A,
      id: 121,
      error: { code: 4900, message: "disconnected" },
    });
  });

  it("admits requests again once the minute has passed", async () => {
    const { bridge, injections, advance } = rig();
    bridge.navigated(PAGE);
    for (let id = 0; id < 120; id += 1) {
      bridge.message(PAGE, request(id));
    }
    advance(60_001);
    bridge.message(PAGE, request(500));
    await tick();
    expect(injections.map(payloadOf)).toContainEqual({
      qntx: 1,
      doc: DOC_A,
      id: 500,
      result: "result",
    });
  });

  it("navigation voids the old origin's pending work and drops its late replies", async () => {
    const pendingReplies: Array<(value: unknown) => void> = [];
    const { bridge, injections, invalidated } = rig(
      async () =>
        new Promise((resolve) => {
          pendingReplies.push(resolve);
        }),
    );
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1, "eth_requestAccounts"));
    await tick();
    bridge.navigated(`${OTHER}/dapp`);
    expect(invalidated).toStrictEqual([SITE]);
    for (const resolve of pendingReplies) {
      resolve("0xabc");
    }
    await tick();
    expect(injections).toHaveLength(0);
  });

  it("navigating to an unacceptable origin still voids the old origin", () => {
    const { bridge, invalidated } = rig();
    bridge.navigated(PAGE);
    bridge.navigated("http://plain.example");
    expect(invalidated).toStrictEqual([SITE]);
  });

  it("forwards only the current origin's events, with EIP-1193 payloads", () => {
    const { bridge, injections, emit } = rig();
    bridge.navigated(PAGE);
    emit({ name: "accountsChanged", origin: OTHER, accounts: ["0x1"] });
    expect(injections).toHaveLength(0);
    emit({ name: "accountsChanged", origin: SITE, accounts: ["0x2"] });
    emit({ name: "chainChanged", origin: SITE, chainId: "0x1" });
    emit({ name: "connect", origin: SITE, chainId: "0x1" });
    emit({ name: "disconnect", origin: SITE });
    expect(injections.map(payloadOf)).toStrictEqual([
      { qntx: 1, event: "accountsChanged", data: ["0x2"] },
      { qntx: 1, event: "chainChanged", data: "0x1" },
      { qntx: 1, event: "connect", data: { chainId: "0x1" } },
      { qntx: 1, event: "disconnect", data: { code: 4900, message: "disconnected" } },
    ]);
  });

  it("dispose unsubscribes and voids the current origin", () => {
    const { bridge, injections, invalidated, emit } = rig();
    bridge.navigated(PAGE);
    bridge.dispose();
    emit({ name: "accountsChanged", origin: SITE, accounts: [] });
    expect(injections).toHaveLength(0);
    expect(invalidated).toStrictEqual([SITE]);
  });

  it("a same-origin reload voids the old document and only the new document's replies are injected", async () => {
    const resolves: Array<(value: unknown) => void> = [];
    const { bridge, injections, invalidated } = rig(
      async () =>
        new Promise((resolve) => {
          resolves.push(resolve);
        }),
    );
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1, "eth_requestAccounts"));
    await tick();
    bridge.message(PAGE, request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
    await tick();
    expect(invalidated).toStrictEqual([SITE]);
    resolves[0]?.("0xold");
    await tick();
    expect(injections).toHaveLength(0);
    resolves[1]?.("0xnew");
    await tick();
    expect(injections.map(payloadOf)).toStrictEqual([
      { qntx: 1, doc: DOC_B, id: 1, result: "0xnew" },
    ]);
  });

  it("a same-origin navigation keeps the document and delivers its replies", async () => {
    const { bridge, injections, invalidated, emit } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1));
    await tick();
    bridge.navigated(`${SITE}/settings`);
    expect(invalidated).toHaveLength(0);
    bridge.message(PAGE, request(2));
    await tick();
    emit({ name: "accountsChanged", origin: SITE, accounts: ["0x2"] });
    expect(injections.map(payloadOf)).toStrictEqual([
      { qntx: 1, doc: DOC_A, id: 1, result: "result" },
      { qntx: 1, doc: DOC_A, id: 2, result: "result" },
      { qntx: 1, doc: DOC_A, event: "accountsChanged", data: ["0x2"] },
    ]);
  });

  it("the first message of a new origin's document does not invalidate it", async () => {
    const { bridge, injections, invalidated } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1));
    await tick();
    bridge.navigated(`${OTHER}/dapp`);
    expect(invalidated).toStrictEqual([SITE]);
    bridge.message(`${OTHER}/dapp`, request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
    await tick();
    expect(invalidated).toStrictEqual([SITE]);
    expect(injections.map(payloadOf)).toStrictEqual([
      { qntx: 1, doc: DOC_A, id: 1, result: "result" },
      { qntx: 1, doc: DOC_B, id: 1, result: "result" },
    ]);
  });
});

describe("injectedScript", () => {
  it("appends one qntxProvider.install(<JSON>) call to the fixed script", () => {
    const script = injectedScript(INFO);
    expect(script).toBe(`${PROVIDER_SCRIPT}\nqntxProvider.install(${JSON.stringify(INFO)});`);
  });

  it("ProviderInfo carries no uuid — the injected script generates one per document", () => {
    const script = injectedScript(INFO);
    expect(script).toContain(`qntxProvider.install(${JSON.stringify(INFO)});`);
    expect(JSON.stringify(INFO)).not.toContain("uuid");
  });

  it.each([
    ["empty name", { ...INFO, name: "" }],
    ["name over 64", { ...INFO, name: "x".repeat(65) }],
    ["icon not a data URL", { ...INFO, icon: "https://x/icon.png" }],
    ["icon over 64 KiB", { ...INFO, icon: `data:image/png;base64,${"A".repeat(64 * 1024 + 1)}` }],
    ["icon not base64", { ...INFO, icon: "data:image/png;base64,!!!" }],
    ["rdns not lowercase labels", { ...INFO, rdns: "Meowl.XYZ" }],
    ["rdns single label", { ...INFO, rdns: "meowl" }],
  ])("rejects %s", (_label, info) => {
    expect(() => injectedScript(info)).toThrow(/ProviderInfo/);
  });

  it("PROVIDER_SCRIPT_SHA256 is the sha256 of the generated script", () => {
    expect(PROVIDER_SCRIPT_SHA256).toBe(bytesToHex(sha256(utf8ToBytes(PROVIDER_SCRIPT))));
  });
});

it("routes provider: webln to the webln handler", async () => {
  const { bridge, handled, handledNostr, handledWebln, injections } = rig();
  bridge.navigated(PAGE);
  bridge.message(PAGE, request(3, "enable", "webln", { params: [] }));
  await tick();
  expect(handled).toHaveLength(0);
  expect(handledNostr).toHaveLength(0);
  expect(handledWebln).toStrictEqual([{ origin: SITE, request: { method: "enable", params: [] } }]);
  expect(payloadOf(injections.at(-1))).toStrictEqual({
    qntx: 1,
    doc: DOC_A,
    id: 3,
    result: "webln-result",
  });
});

it("routes provider: solana to the solana handler", async () => {
  const { bridge, handled, handledNostr, handledWebln, handledSolana, injections } = rig();
  bridge.navigated(PAGE);
  bridge.message(PAGE, request(4, "solana:signMessage", "solana", { params: [] }));
  await tick();
  expect(handled).toHaveLength(0);
  expect(handledNostr).toHaveLength(0);
  expect(handledWebln).toHaveLength(0);
  expect(handledSolana).toStrictEqual([
    { origin: SITE, request: { method: "solana:signMessage", params: [] } },
  ]);
  expect(payloadOf(injections.at(-1))).toStrictEqual({
    qntx: 1,
    doc: DOC_A,
    id: 4,
    result: "solana-result",
  });
});

it("routes provider: bitcoin to the bitcoin handler", async () => {
  const { bridge, handled, handledSolana, handledBitcoin, injections } = rig();
  bridge.navigated(PAGE);
  bridge.message(PAGE, request(5, "bitcoin:signMessage", "bitcoin", { params: [] }));
  await tick();
  expect(handled).toHaveLength(0);
  expect(handledSolana).toHaveLength(0);
  expect(handledBitcoin).toStrictEqual([
    { origin: SITE, request: { method: "bitcoin:signMessage", params: [] } },
  ]);
  expect(payloadOf(injections.at(-1))).toStrictEqual({
    qntx: 1,
    doc: DOC_A,
    id: 5,
    result: "bitcoin-result",
  });
});

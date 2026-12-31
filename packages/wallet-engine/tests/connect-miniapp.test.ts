/**
 * `createMiniAppBridge` — one bridge per mounted mini-app. Identity is the sender origin the host
 * observed (and `isMainFrame === true`), never anything in the message body; every delivery is
 * `post(encoded, app.url)`; a navigation to another origin voids the app's pending work at once.
 */
// oxlint-disable vitest/no-conditional-in-test -- the property oracle is inherently conditional
import { runInNewContext } from "node:vm";

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { createMiniAppBridge, miniAppDeliveryScript } from "../src/connect/bridge.ts";
import type {
  MiniAppBridgeOptions,
  MiniAppHostEvent,
  MiniAppHostHandler,
  MiniAppSender,
} from "../src/connect/bridge.ts";
import { ProviderError } from "../src/connect/errors.ts";
import { parseRequest } from "../src/connect/protocol.ts";
import type { MiniAppOrigin } from "../src/requests/types.ts";
import { miniAppKey } from "../src/requests/types.ts";

const APP = "https://mini.example.com";
const OTHER = "https://other.example.com";
const KEY = miniAppKey(APP);

const DOC_A = "11111111-2222-4333-8444-555555555555";
const DOC_B = "aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee";

const from = (origin: string, isMainFrame = true): MiniAppSender => ({ origin, isMainFrame });

const tick = async (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve);
  });

const request = (
  id: number,
  method = "eth_chainId",
  provider = "eip1193",
  extra: object = {},
): string => JSON.stringify({ qntx: 1, doc: DOC_A, id, method, provider, ...extra });

function rig(
  handle: (
    origin: unknown,
    request: { method: string; params?: unknown },
  ) => Promise<unknown> = async () => Promise.resolve("result"),
  appOption?: { url: string; developer?: string; listed: boolean },
  host?: MiniAppHostHandler,
) {
  const app = appOption ?? { url: APP, listed: true };
  const posts: Array<{ data: string; targetOrigin: string }> = [];
  const invalidated: string[] = [];
  const handled: Array<{ origin: unknown; request: unknown }> = [];
  const listeners: Array<(event: { origin: string; name: string }) => void> = [];
  const phishing = new Set<string>();
  let now = 0;
  const options: MiniAppBridgeOptions = {
    app,
    ...(host === undefined ? {} : { host }),
    post: (data, targetOrigin) => {
      posts.push({ data, targetOrigin });
    },
    now: () => now,
    eip1193: {
      handle: async (origin, req) => {
        handled.push({ origin, request: req });
        return handle(origin, req);
      },
      subscribe: (listener) => {
        listeners.push(listener as never);
        return () => {
          listeners.splice(listeners.indexOf(listener as never), 1);
        };
      },
    },
    nip07: {
      handle: async (origin, req) => {
        handled.push({ origin, request: req });
        return Promise.resolve("nostr-result");
      },
    },
    webln: {
      handle: async (origin, req) => {
        handled.push({ origin, request: req });
        return Promise.resolve("webln-result");
      },
    },
    solana: {
      handle: async (origin, req) => {
        handled.push({ origin, request: req });
        return Promise.resolve("solana-result");
      },
      subscribe: () => () => undefined,
    },
    bitcoin: {
      handle: async (origin, req) => {
        handled.push({ origin, request: req });
        return Promise.resolve("bitcoin-result");
      },
      subscribe: () => () => undefined,
    },
    tron: {
      handle: async (origin, req) => {
        handled.push({ origin, request: req });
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
        if (typeof origin === "string") {
          throw new ProviderError(4100, "origin not allowed");
        }
        if (origin.kind !== "miniapp" || origin.origin !== miniAppKey(origin.url)) {
          throw new ProviderError(4100, "invalid origin");
        }
        let parsed: URL;
        try {
          parsed = new URL(origin.url);
        } catch {
          throw new ProviderError(4100, "invalid origin");
        }
        if (parsed.origin !== origin.url || parsed.protocol !== "https:") {
          throw new ProviderError(4100, "origin not allowed");
        }
        if (phishing.has(origin.url)) {
          throw new ProviderError(4100, "origin is on the phishing list");
        }
        return origin;
      },
      invalidateOrigin: (origin) => {
        invalidated.push(origin);
      },
    },
  };
  const bridge = createMiniAppBridge(options);
  const emit = (event: { origin: string; name: "accountsChanged"; accounts?: string[] }): void => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  return {
    bridge,
    posts,
    invalidated,
    handled,
    phishing,
    emit,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function runDelivery(script: string, windowOrigin: string) {
  const dispatched: Array<{ type: string; data: unknown; origin: string; source: unknown }> = [];
  class MockMessageEvent {
    readonly type: string;
    readonly data: unknown;
    readonly origin: string;
    readonly source: null = null;

    constructor(type: string, init: { data: unknown; origin: string }) {
      this.type = type;
      this.data = init.data;
      this.origin = init.origin;
    }
  }
  const win = {
    location: { origin: windowOrigin },
    dispatchEvent: (event: MockMessageEvent) => {
      dispatched.push({
        type: event.type,
        data: event.data,
        origin: event.origin,
        source: event.source,
      });
    },
  };
  runInNewContext(script, { window: win, MessageEvent: MockMessageEvent });
  return dispatched;
}

describe("createMiniAppBridge", () => {
  it("exposes the mini-app origin built from the registry entry", () => {
    const { bridge } = rig();
    expect(bridge.origin).toStrictEqual({
      kind: "miniapp",
      origin: KEY,
      url: APP,
      listed: true,
    });
  });

  it("handlers receive the bridge's MiniAppOrigin, never anything the body claims", async () => {
    const { bridge, handled } = rig();
    bridge.message(from(APP), request(1, "eth_chainId"));
    await tick();
    expect(handled).toStrictEqual([
      {
        origin: { kind: "miniapp", origin: KEY, url: APP, listed: true },
        request: { method: "eth_chainId" },
      },
    ]);
    /* A body claiming registry facts or another origin is an unknown-key reject. */
    for (const extra of [
      { origin: "https://evil.example" },
      { developer: "evil" },
      { listed: true },
      { url: "https://evil.example" },
    ]) {
      bridge.message(from(APP), request(2, "eth_chainId", "eip1193", extra));
    }
    await tick();
    expect(handled).toHaveLength(1);
  });

  it("drops a sender of another origin, an opaque origin and a malformed sender", async () => {
    const { bridge, handled, posts } = rig();
    /* Distinct ids: an accepted foreign message would be handled and would not turn the valid
       one into a replay. */
    bridge.message(from(OTHER), request(1));
    bridge.message(from("null"), request(2));
    bridge.message(from("not a url at all::"), request(3));
    /* Even a URL of the app's host with a path is fine — its origin is the app's. */
    bridge.message(from(`${APP}/deep/path?x=1`), request(4));
    await tick();
    expect(handled).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  it("drops non-main-frame and malformed senders before parsing, rate limiting or doc claiming", async () => {
    const { bridge, handled, posts } = rig();
    bridge.message(from(APP, false), request(1));
    bridge.message({ origin: APP } as MiniAppSender, request(1));
    bridge.message({ origin: APP, isMainFrame: "true" as unknown as boolean }, request(1));
    await tick();
    expect(handled).toHaveLength(0);
    expect(posts).toHaveLength(0);
    /* Neither highWater nor the 120/min quota was touched. */
    for (let id = 1; id <= 120; id += 1) {
      bridge.message(from(APP, true), request(id));
    }
    await tick();
    expect(handled).toHaveLength(120);
    expect(
      posts.every((post) => !("error" in (JSON.parse(post.data) as Record<string, unknown>))),
    ).toBe(true);
  });

  it("drops oversize, malformed and version-confused messages with no post", async () => {
    const { bridge, handled, posts } = rig();
    bridge.message(from(APP), "x".repeat(128 * 1024 + 1));
    bridge.message(from(APP), "{not json");
    bridge.message(
      from(APP),
      JSON.stringify({ qntx: 2, doc: DOC_A, id: 1, provider: "eip1193", method: "eth_chainId" }),
    );
    bridge.message(from(APP), JSON.stringify({ qntx: 1, doc: DOC_A, id: 1, provider: "eip1193" }));
    await tick();
    expect(handled).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  it("replies through post with targetOrigin = app.url and qntx: 1 on the wire", async () => {
    const { bridge, posts } = rig(async () => Promise.resolve("0x1"));
    bridge.message(from(APP), request(7));
    await tick();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.targetOrigin).toBe(APP);
    expect(JSON.parse(posts[0]?.data ?? "")).toStrictEqual({
      qntx: 1,
      doc: DOC_A,
      id: 7,
      result: "0x1",
    });
  });

  it("drops replays: the same id, a lower id and a retired document", async () => {
    const { bridge, handled, posts } = rig();
    bridge.message(from(APP), request(5));
    await tick();
    expect(handled).toHaveLength(1);
    bridge.message(from(APP), request(5));
    bridge.message(from(APP), request(4));
    await tick();
    expect(handled).toHaveLength(1);
    /* A new document retires DOC_A. */
    bridge.message(from(APP), request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
    await tick();
    expect(handled).toHaveLength(2);
    bridge.message(from(APP), request(6));
    await tick();
    expect(handled).toHaveLength(2);
    expect(posts).toHaveLength(2);
  });

  it("the 121st request in a minute gets a -32005 reply posted with targetOrigin", async () => {
    const { bridge, posts } = rig();
    for (let id = 1; id <= 121; id += 1) {
      bridge.message(from(APP), request(id));
    }
    await tick();
    const limited = posts.map(
      (post) => JSON.parse(post.data) as { id?: number; error?: { code: number } },
    );
    expect(limited).toContainEqual({
      qntx: 1,
      doc: DOC_A,
      id: 121,
      error: { code: -32005, message: "rate limit exceeded" },
    });
    expect(posts.every((post) => post.targetOrigin === APP)).toBe(true);
  });

  it("forwards only the key's events, carrying the current document", async () => {
    const { bridge, posts, emit } = rig();
    emit({ origin: "https://unrelated.example", name: "accountsChanged", accounts: [] });
    expect(posts).toHaveLength(0);
    bridge.message(from(APP), request(1));
    await tick();
    posts.length = 0;
    emit({ origin: KEY, name: "accountsChanged", accounts: ["0x2"] });
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      { qntx: 1, doc: DOC_A, event: "accountsChanged", data: ["0x2"] },
    ]);
    expect(posts[0]?.targetOrigin).toBe(APP);
  });

  it("returns 4200 for host.ready, rotates doc on reload, and preserves rate cap when no host handler is supplied", async () => {
    const resolves: Array<(value: unknown) => void> = [];
    const { bridge, posts, invalidated, advance } = rig(
      async () =>
        new Promise((resolve) => {
          resolves.push(resolve);
        }),
    );
    /* Boot host.ready replies immediately with 4200 (never hangs waiting on host). */
    bridge.message(from(APP), request(1, "ready", "host", { params: { sdkVersion: "1.0.0" } }));
    await tick();
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      {
        qntx: 1,
        doc: DOC_A,
        id: 1,
        error: { code: 4200, message: "unsupported provider" },
      },
    ]);
    posts.length = 0;

    /* Open a pending request on DOC_A, then reload into DOC_B via host.ready. */
    bridge.message(from(APP), request(2, "eth_chainId", "eip1193"));
    await tick();
    bridge.message(
      from(APP),
      request(1, "ready", "host", { doc: DOC_B, params: { sdkVersion: "1.0.0" } }),
    );
    await tick();
    expect(invalidated).toStrictEqual([KEY]);
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      {
        qntx: 1,
        doc: DOC_B,
        id: 1,
        error: { code: 4200, message: "unsupported provider" },
      },
    ]);
    /* Late reply and replay on retired DOC_A are dropped. */
    posts.length = 0;
    resolves[0]?.("0xlate");
    bridge.message(from(APP), request(3, "eth_chainId", "eip1193"));
    await tick();
    expect(posts).toHaveLength(0);

    /* At the 120/min rate cap, host.ready on a new doc gets -32005 without rotating doc. */
    for (let id = 2; id <= 119; id += 1) {
      bridge.message(from(APP), request(id, "ready", "host", { doc: DOC_B }));
    }
    await tick();
    posts.length = 0;
    invalidated.length = 0;
    const DOC_C = "cccccccc-dddd-4eee-9fff-000000000000";
    bridge.message(from(APP), request(1, "ready", "host", { doc: DOC_C }));
    await tick();
    expect(invalidated).toStrictEqual([]);
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      {
        qntx: 1,
        doc: DOC_C,
        id: 1,
        error: { code: -32005, message: "rate limit exceeded" },
      },
    ]);
    /* DOC_B remains active after the window resets. */
    advance(60_001);
    posts.length = 0;
    bridge.message(from(APP), request(120, "ready", "host", { doc: DOC_B }));
    await tick();
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      {
        qntx: 1,
        doc: DOC_B,
        id: 120,
        error: { code: 4200, message: "unsupported provider" },
      },
    ]);
  });

  it("sanitizes non-safe-integer ProviderError codes from host handlers to -32603", async () => {
    const host: MiniAppHostHandler = {
      handle: async (_origin, req) =>
        Promise.reject(new ProviderError(req.method === "nan" ? Number.NaN : 1.5, "bad code")),
    };
    const { bridge, posts } = rig(undefined, undefined, host);
    bridge.message(from(APP), request(1, "nan", "host"));
    bridge.message(from(APP), request(2, "float", "host"));
    await tick();
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      { qntx: 1, doc: DOC_A, id: 1, error: { code: -32603, message: "internal error" } },
      { qntx: 1, doc: DOC_A, id: 2, error: { code: -32603, message: "internal error" } },
    ]);
  });

  it("forwards host requests and host:* events when an optional host handler is supplied", async () => {
    const hostCalls: Array<{ origin: MiniAppOrigin; req: unknown }> = [];
    const hostListeners: Array<(event: MiniAppHostEvent) => void> = [];
    let unsubscribed = false;
    const host: MiniAppHostHandler = {
      handle: async (origin, req) => {
        hostCalls.push({ origin, req });
        if (req.method === "providerErr") {
          return Promise.reject(new ProviderError(4001, "user rejected"));
        }
        if (req.method === "boom") {
          return Promise.reject(new Error("internal secret"));
        }
        return Promise.resolve({ ok: true, method: req.method });
      },
      subscribe: (listener) => {
        hostListeners.push(listener);
        return () => {
          unsubscribed = true;
          hostListeners.splice(hostListeners.indexOf(listener), 1);
        };
      },
    };
    const { bridge, posts } = rig(undefined, undefined, host);
    bridge.message(from(APP), request(1, "ready", "host", { params: { sdkVersion: "1.0.0" } }));
    bridge.message(from(APP), request(2, "setBackHandler", "host"));
    bridge.message(from(APP), request(3, "providerErr", "host"));
    bridge.message(from(APP), request(4, "boom", "host"));
    await tick();
    expect(hostCalls).toStrictEqual([
      {
        origin: { kind: "miniapp", origin: KEY, url: APP, listed: true },
        req: { method: "ready", params: { sdkVersion: "1.0.0" } },
      },
      {
        origin: { kind: "miniapp", origin: KEY, url: APP, listed: true },
        req: { method: "setBackHandler" },
      },
      {
        origin: { kind: "miniapp", origin: KEY, url: APP, listed: true },
        req: { method: "providerErr" },
      },
      {
        origin: { kind: "miniapp", origin: KEY, url: APP, listed: true },
        req: { method: "boom" },
      },
    ]);
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      { qntx: 1, doc: DOC_A, id: 1, result: { ok: true, method: "ready" } },
      { qntx: 1, doc: DOC_A, id: 2, result: { ok: true, method: "setBackHandler" } },
      { qntx: 1, doc: DOC_A, id: 3, error: { code: 4001, message: "user rejected" } },
      { qntx: 1, doc: DOC_A, id: 4, error: { code: -32603, message: "internal error" } },
    ]);
    posts.length = 0;
    for (const listener of hostListeners) {
      listener({ origin: "miniapp:https://other.example", event: "host:back", data: null });
      listener({ event: "host:back", data: null });
      listener({
        origin: KEY,
        event: "host:visibilityChanged",
        data: { visibility: "minimized" },
      });
      listener({
        origin: KEY,
        event: "host:accountChanged",
        data: { pubkey: null },
      });
    }
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      { qntx: 1, doc: DOC_A, event: "host:back", data: null },
      { qntx: 1, doc: DOC_A, event: "host:visibilityChanged", data: { visibility: "minimized" } },
      { qntx: 1, doc: DOC_A, event: "host:accountChanged", data: { pubkey: null } },
    ]);
    bridge.dispose();
    expect(unsubscribed).toBe(true);
    posts.length = 0;
    for (const listener of hostListeners) {
      listener({ event: "host:back", data: null });
    }
    expect(posts).toHaveLength(0);
  });

  it("navigated to another origin invalidates the key and a late reply is not posted", async () => {
    const resolves: Array<(value: unknown) => void> = [];
    const { bridge, posts, invalidated } = rig(
      async () =>
        new Promise((resolve) => {
          resolves.push(resolve);
        }),
    );
    bridge.message(from(APP), request(1, "eth_requestAccounts"));
    await tick();
    bridge.navigated(`${OTHER}/elsewhere`);
    expect(invalidated).toStrictEqual([KEY]);
    resolves[0]?.("0xlate");
    await tick();
    expect(posts).toHaveLength(0);
  });

  it("navigated inside the same origin changes nothing", async () => {
    const { bridge, posts, invalidated } = rig();
    bridge.message(from(APP), request(1));
    await tick();
    bridge.navigated(`${APP}/settings`);
    expect(invalidated).toHaveLength(0);
    bridge.message(from(APP), request(2));
    await tick();
    expect(posts).toHaveLength(2);
  });

  it("dispose invalidates the key, drops messages and stops events", async () => {
    const { bridge, posts, invalidated, emit, handled } = rig();
    bridge.dispose();
    emit({ origin: KEY, name: "accountsChanged", accounts: [] });
    bridge.message(from(APP), request(1));
    await tick();
    expect(handled).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(invalidated).toStrictEqual([KEY]);
  });

  it("the handler is called iff isMainFrame is true, origin matches APP and parseRequest accepts", async () => {
    const messageArb = fc.record({
      qntx: fc.oneof(fc.constant(1), fc.integer(), fc.string()),
      doc: fc.oneof(fc.constant(DOC_A), fc.uuid(), fc.string()),
      id: fc.oneof(fc.integer({ min: -5, max: 2 ** 53 + 5 }), fc.double(), fc.string()),
      provider: fc.oneof(fc.constant("eip1193"), fc.constant("tron"), fc.string()),
      method: fc.oneof(fc.constant("eth_chainId"), fc.string()),
    });
    await fc.assert(
      fc.property(
        fc.constantFrom(APP, `${APP}/sub`, OTHER, "null"),
        fc.boolean(),
        messageArb,
        async (origin, isMainFrame, message) => {
          const { bridge, handled } = rig();
          const data = JSON.stringify(message);
          bridge.message({ origin, isMainFrame }, data);
          await tick();
          const expected =
            isMainFrame &&
            (origin === APP || origin === `${APP}/sub`) &&
            parseRequest(data) !== undefined
              ? 1
              : 0;
          expect(handled).toHaveLength(expected);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("createMiniAppBridge creation failures", () => {
  it("throws for an app url that is not a serialized origin", () => {
    expect(() => rig(async () => Promise.resolve(), { url: `${APP}/path`, listed: true })).toThrow(
      "origin not allowed",
    );
    expect(() => rig(async () => Promise.resolve(), { url: "not-a-url", listed: true })).toThrow(
      "invalid origin",
    );
  });

  it("throws for a plain-http non-localhost app", () => {
    expect(() =>
      rig(async () => Promise.resolve(), { url: "http://mini.example.com", listed: true }),
    ).toThrow(ProviderError);
  });

  it("throws for a phishing-blocked app", () => {
    expect(() => {
      const posts: Array<{ data: string; targetOrigin: string }> = [];
      createMiniAppBridge({
        app: { url: APP, listed: true },
        post: (data, targetOrigin) => {
          posts.push({ data, targetOrigin });
        },
        now: () => 0,
        eip1193: { handle: async () => Promise.resolve(), subscribe: () => () => undefined },
        nip07: { handle: async () => Promise.resolve() },
        webln: { handle: async () => Promise.resolve() },
        solana: { handle: async () => Promise.resolve(), subscribe: () => () => undefined },
        bitcoin: { handle: async () => Promise.resolve(), subscribe: () => () => undefined },
        tron: { handle: async () => Promise.resolve(), subscribe: () => () => undefined },
        connections: {
          store: {
            getState: () => ({ ready: true, sessions: {}, pending: {} }),
            subscribe: () => () => undefined,
          },
          checkOrigin: () => {
            throw new ProviderError(4100, "origin is on the phishing list");
          },
          invalidateOrigin: () => undefined,
        },
      });
    }).toThrow(ProviderError);
  });

  it("throws TypeError when a supplied host handler is malformed", () => {
    expect(() =>
      rig(undefined, undefined, { handle: "nope" } as unknown as MiniAppHostHandler),
    ).toThrow(TypeError);
    expect(() =>
      rig(undefined, undefined, {
        handle: async () => Promise.resolve(),
        subscribe: "nope" as unknown as NonNullable<MiniAppHostHandler["subscribe"]>,
      }),
    ).toThrow(TypeError);
  });
});

describe("miniAppDeliveryScript", () => {
  it("builds the canonical origin-guarded MessageEvent script with source === null", () => {
    const script = miniAppDeliveryScript('{"qntx":1}', APP);
    expect(script).toBe(
      `(function(){if(window.location.origin==="https://mini.example.com"){window.dispatchEvent(new MessageEvent("message",{data:"{\\"qntx\\":1}",origin:"https://mini.example.com"}));}})();true;`,
    );
    expect(runDelivery(script, APP)).toStrictEqual([
      { type: "message", data: '{"qntx":1}', origin: APP, source: null },
    ]);
    expect(runDelivery(script, OTHER)).toStrictEqual([]);
  });

  it("escapes <, U+2028 and U+2029 and round-trips safely", () => {
    const payload = '{"x":"<script></script>\u2028\u2029"}';
    const script = miniAppDeliveryScript(payload, APP);
    expect(script).not.toContain("<");
    expect(script).not.toContain("\u2028");
    expect(script).not.toContain("\u2029");
    expect(runDelivery(script, APP)).toStrictEqual([
      { type: "message", data: payload, origin: APP, source: null },
    ]);
  });

  it("never emits raw <, U+2028 or U+2029 and delivers arbitrary strings verbatim", async () => {
    await fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom("<script>", "</script>", "\u2028", "\u2029", String.raw`\"`),
        (base, dangerous) => {
          const payload = `${base}${dangerous}`;
          const script = miniAppDeliveryScript(payload, APP);
          expect(script).not.toContain("<");
          expect(script).not.toContain("\u2028");
          expect(script).not.toContain("\u2029");
          expect(runDelivery(script, APP)).toStrictEqual([
            { type: "message", data: payload, origin: APP, source: null },
          ]);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("the MiniAppOrigin type", () => {
  it("carries developer only when the registry entry does", () => {
    const withDev = rig(async () => Promise.resolve(), {
      url: APP,
      developer: "Example Inc",
      listed: false,
    });
    expect(withDev.bridge.origin).toStrictEqual<MiniAppOrigin>({
      kind: "miniapp",
      origin: KEY,
      url: APP,
      developer: "Example Inc",
      listed: false,
    });
  });
});

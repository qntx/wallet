/**
 * `createMiniAppBridge` — one bridge per mounted mini-app. Identity is the sender origin the host
 * observed, never anything in the message body; every delivery is `post(encoded, app.url)`; a
 * navigation to another origin voids the app's pending work at once.
 */
// oxlint-disable vitest/no-conditional-in-test -- the property oracle is inherently conditional
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { createMiniAppBridge, miniAppDeliveryScript } from "../src/connect/bridge.ts";
import type { MiniAppBridgeOptions } from "../src/connect/bridge.ts";
import { ProviderError } from "../src/connect/errors.ts";
import { parseRequest } from "../src/connect/protocol.ts";
import type { MiniAppOrigin } from "../src/requests/types.ts";
import { miniAppKey } from "../src/requests/types.ts";

const APP = "https://mini.example.com";
const OTHER = "https://other.example.com";
const KEY = miniAppKey(APP);

const DOC_A = "11111111-2222-4333-8444-555555555555";
const DOC_B = "aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee";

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
    bridge.message(APP, request(1, "eth_chainId"));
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
      bridge.message(APP, request(2, "eth_chainId", "eip1193", extra));
    }
    await tick();
    expect(handled).toHaveLength(1);
  });

  it("drops a sender of another origin, an opaque origin and a malformed sender", async () => {
    const { bridge, handled, posts } = rig();
    /* Distinct ids: an accepted foreign message would be handled and would not turn the valid
       one into a replay. */
    bridge.message(OTHER, request(1));
    bridge.message("null", request(2));
    bridge.message("not a url at all::", request(3));
    /* Even a URL of the app's host with a path is fine — its origin is the app's. */
    bridge.message(`${APP}/deep/path?x=1`, request(4));
    await tick();
    expect(handled).toHaveLength(1);
    expect(posts).toHaveLength(1);
  });

  it("drops oversize, malformed and version-confused messages with no post", async () => {
    const { bridge, handled, posts } = rig();
    bridge.message(APP, "x".repeat(128 * 1024 + 1));
    bridge.message(APP, "{not json");
    bridge.message(
      APP,
      JSON.stringify({ qntx: 2, doc: DOC_A, id: 1, provider: "eip1193", method: "eth_chainId" }),
    );
    bridge.message(APP, JSON.stringify({ qntx: 1, doc: DOC_A, id: 1, provider: "eip1193" }));
    await tick();
    expect(handled).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  it("replies through post with targetOrigin = app.url and qntx: 1 on the wire", async () => {
    const { bridge, posts } = rig(async () => Promise.resolve("0x1"));
    bridge.message(APP, request(7));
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
    bridge.message(APP, request(5));
    await tick();
    expect(handled).toHaveLength(1);
    bridge.message(APP, request(5));
    bridge.message(APP, request(4));
    await tick();
    expect(handled).toHaveLength(1);
    /* A new document retires DOC_A. */
    bridge.message(APP, request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
    await tick();
    expect(handled).toHaveLength(2);
    bridge.message(APP, request(6));
    await tick();
    expect(handled).toHaveLength(2);
    expect(posts).toHaveLength(2);
  });

  it("the 121st request in a minute gets a 4900 reply posted with targetOrigin", async () => {
    const { bridge, posts } = rig();
    for (let id = 1; id <= 121; id += 1) {
      bridge.message(APP, request(id));
    }
    await tick();
    const limited = posts.map(
      (post) => JSON.parse(post.data) as { id?: number; error?: { code: number } },
    );
    expect(limited).toContainEqual({
      qntx: 1,
      doc: DOC_A,
      id: 121,
      error: { code: 4900, message: "disconnected" },
    });
    expect(posts.every((post) => post.targetOrigin === APP)).toBe(true);
  });

  it("forwards only the key's events, carrying the current document", async () => {
    const { bridge, posts, emit } = rig();
    emit({ origin: "https://unrelated.example", name: "accountsChanged", accounts: [] });
    expect(posts).toHaveLength(0);
    bridge.message(APP, request(1));
    await tick();
    posts.length = 0;
    emit({ origin: KEY, name: "accountsChanged", accounts: ["0x2"] });
    expect(posts.map((post) => JSON.parse(post.data))).toStrictEqual([
      { qntx: 1, doc: DOC_A, event: "accountsChanged", data: ["0x2"] },
    ]);
    expect(posts[0]?.targetOrigin).toBe(APP);
  });

  it("navigated to another origin invalidates the key and a late reply is not posted", async () => {
    const resolves: Array<(value: unknown) => void> = [];
    const { bridge, posts, invalidated } = rig(
      async () =>
        new Promise((resolve) => {
          resolves.push(resolve);
        }),
    );
    bridge.message(APP, request(1, "eth_requestAccounts"));
    await tick();
    bridge.navigated(`${OTHER}/elsewhere`);
    expect(invalidated).toStrictEqual([KEY]);
    resolves[0]?.("0xlate");
    await tick();
    expect(posts).toHaveLength(0);
  });

  it("navigated inside the same origin changes nothing", async () => {
    const { bridge, posts, invalidated } = rig();
    bridge.message(APP, request(1));
    await tick();
    bridge.navigated(`${APP}/settings`);
    expect(invalidated).toHaveLength(0);
    bridge.message(APP, request(2));
    await tick();
    expect(posts).toHaveLength(2);
  });

  it("dispose invalidates the key, drops messages and stops events", async () => {
    const { bridge, posts, invalidated, emit, handled } = rig();
    bridge.dispose();
    emit({ origin: KEY, name: "accountsChanged", accounts: [] });
    bridge.message(APP, request(1));
    await tick();
    expect(handled).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(invalidated).toStrictEqual([KEY]);
  });

  it("the handler is called for a message iff parseRequest accepts it", async () => {
    const messageArb = fc.record({
      qntx: fc.oneof(fc.constant(1), fc.integer(), fc.string()),
      doc: fc.oneof(fc.constant(DOC_A), fc.uuid(), fc.string()),
      id: fc.oneof(fc.integer({ min: -5, max: 2 ** 53 + 5 }), fc.double(), fc.string()),
      provider: fc.oneof(fc.constant("eip1193"), fc.constant("tron"), fc.string()),
      method: fc.oneof(fc.constant("eth_chainId"), fc.string()),
    });
    await fc.assert(
      fc.asyncProperty(messageArb, async (message) => {
        const { bridge, handled } = rig();
        const data = JSON.stringify(message);
        bridge.message(APP, data);
        await tick();
        expect(handled).toHaveLength(parseRequest(data) === undefined ? 0 : 1);
      }),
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
});

describe("miniAppDeliveryScript", () => {
  it("is a targetOrigin-guarded window.postMessage of the data", () => {
    expect(miniAppDeliveryScript('{"qntx":1}', APP)).toBe(
      `window.postMessage("{\\"qntx\\":1}", "https://mini.example.com");`,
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

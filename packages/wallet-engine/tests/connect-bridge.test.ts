/**
 * `createBrowserBridge` and `injectedScript` — the `@qntx/wallet-engine/connect` host↔page
 * transport. The bridge takes the page's origin only from trusted frame metadata, drops
 * malformed/oversized messages, rate-limits to 120/min/origin, filters events to the current
 * origin, and voids the old origin's pending work on navigation.
 */
// oxlint-disable vitest/no-conditional-in-test -- the property oracle is inherently conditional
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  BROWSER_PROVIDERS,
  createBrowserBridge,
  injectedScript,
  PROVIDER_SCRIPT_SHA256,
  ProviderError,
} from "../src/connect/index.ts";
import type {
  BrowserBridgeOptions,
  BrowserProvider,
  BitcoinEvent,
  SolanaEvent,
  TronEvent,
  Eip1193Event,
  Eip1193Request,
  Nip07Request,
  WeblnRequest,
  SolanaRequest,
  BitcoinRequest,
  ProviderInfo,
} from "../src/connect/index.ts";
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

function events<T>() {
  const listeners = new Set<(event: T) => void>();
  return {
    listeners,
    subscribe(listener: (event: T) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event: T) {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

function rig(
  handle: Handle = async () => Promise.resolve("result"),
  providers: ReadonlyArray<BrowserProvider> = BROWSER_PROVIDERS,
) {
  const injections: string[] = [];
  const sources = {
    eip1193: events<Eip1193Event>(),
    solana: events<SolanaEvent>(),
    bitcoin: events<BitcoinEvent>(),
    tron: events<TronEvent>(),
  };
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
  const options = {
    providers,
    inject: (script) => {
      injections.push(script);
    },
    now: () => now,
    /* A class instance, as the real handlers are: the bridge must dispatch bound, or `this` is
       undefined and every call throws. */
    eip1193: new (class {
      /* Instance state, so an unbound dispatch has no `this` to push into and every test fails. */
      readonly calls = handled;
      readonly active = sources.eip1193;

      async handle(
        origin: string | WalletConnectOrigin | MiniAppOrigin,
        req: Eip1193Request,
      ): Promise<unknown> {
        this.calls.push({ origin, request: req });
        return handle(origin, req);
      }

      subscribe(listener: (event: Eip1193Event) => void): () => void {
        return this.active.subscribe(listener);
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
      subscribe: sources.solana.subscribe,
    },
    bitcoin: {
      handle: async (origin, req) => {
        handledBitcoin.push({ origin, request: req });
        return Promise.resolve("bitcoin-result");
      },
      subscribe: sources.bitcoin.subscribe,
    },
    tron: {
      handle: async (origin, req) => {
        handledTron.push({ origin, request: req });
        return Promise.resolve("tron-result");
      },
      subscribe: sources.tron.subscribe,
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
  } satisfies BrowserBridgeOptions;
  const host = createBrowserBridge(options);
  const bridge = {
    ...host,
    message: (origin: string, data: string) => host.message({ origin, isMainFrame: true }, data),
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
    emit: sources.eip1193.emit,
    sources,
    options,
    advance,
  };
}

/** Decodes one `globalThis.__qntxReceive("<json>")` injection (the argument is a JSON string). */
const payloadOf = (script: string | undefined): unknown => {
  const match = /__qntxReceive\((.*)\)$/.exec(script ?? "");
  const literal: unknown = JSON.parse(match?.[1] ?? "null");
  return typeof literal === "string" ? JSON.parse(literal) : undefined;
};

const methods = {
  eip1193: "eth_requestAccounts",
  nostr: "getPublicKey",
  webln: "enable",
  solana: "standard:connect",
  bitcoin: "bitcoin:connect",
  tron: "tron_requestAccounts",
};

function installPage(providers: ReadonlyArray<BrowserProvider>) {
  const window = new EventTarget();
  const announcements: string[] = [];
  const posts: string[] = [];
  const page: Record<string, unknown> & {
    __qntxReceive?: (json: string) => void;
    tron?: { on: (name: string, listener: (data: unknown) => void) => void };
  } = {
    window,
    Event,
    CustomEvent,
    crypto,
    TextEncoder,
    addEventListener: window.addEventListener.bind(window),
    dispatchEvent: window.dispatchEvent.bind(window),
    ReactNativeWebView: { postMessage: (wire: string) => posts.push(wire) },
  };
  for (const protocol of ["eip6963", "TIP6963"]) {
    window.addEventListener(`${protocol}:announceProvider`, () => announcements.push(protocol));
  }
  runInNewContext(injectedScript(INFO, providers), page);
  return { page, window, posts, announcements };
}

function discovery(providers: ReadonlyArray<BrowserProvider>) {
  const { page, window, posts, announcements } = installPage(providers);
  const chains: string[] = [];
  window.dispatchEvent(
    new CustomEvent("wallet-standard:app-ready", {
      detail: { register: (wallet: { chains: string[] }) => chains.push(...wallet.chains) },
    }),
  );
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  window.dispatchEvent(new Event("TIP6963:requestProvider"));
  return {
    globals: ["ethereum", "nostr", "webln", "tron", "tronWeb", "tronLink", "__qntxReceive"].filter(
      (key) => Object.hasOwn(page, key),
    ),
    announcements: announcements.toSorted(),
    chains,
    posts: posts.map((wire) => parseRequest(wire)?.provider),
  };
}

describe("createBrowserBridge", () => {
  it("installs and serves only the configured browser providers", async () => {
    let subsets: BrowserProvider[][] = [[]];
    for (const provider of BROWSER_PROVIDERS) {
      subsets = [...subsets, ...subsets.map((subset) => [...subset, provider])];
    }
    expect(subsets).toHaveLength(64);
    await Promise.all(
      subsets.map(async (allowed) => {
        const evm = allowed.includes("eip1193");
        const tron = allowed.includes("tron");
        expect(discovery(allowed)).toStrictEqual({
          globals: [
            ...(evm ? ["ethereum"] : []),
            ...allowed.filter((p) => p === "nostr" || p === "webln"),
            ...(tron ? ["tron", "tronWeb", "tronLink"] : []),
            ...(allowed.length > 0 ? ["__qntxReceive"] : []),
          ],
          announcements: [
            ...(tron ? ["TIP6963", "TIP6963"] : []),
            ...(evm ? ["eip6963", "eip6963"] : []),
          ],
          chains: [
            ...(allowed.includes("solana") ? ["solana:mainnet", "solana:devnet"] : []),
            ...(allowed.includes("bitcoin") ? ["bitcoin:mainnet", "bitcoin:testnet"] : []),
          ],
          posts: tron ? ["tron"] : [],
        });
        const selection = [...allowed];
        const r = rig(undefined, selection);
        selection.splice(
          0,
          selection.length,
          ...BROWSER_PROVIDERS.filter((p) => !allowed.includes(p)),
        );
        const { bridge, sources, injections } = r;
        bridge.navigated(PAGE);
        const [first] = allowed;
        if (first !== undefined) {
          bridge.message(PAGE, request(1, methods[first], first));
        }
        for (const [i, provider] of BROWSER_PROVIDERS.entries()) {
          bridge.message(PAGE, request(i + 2, methods[provider], provider));
        }
        await tick();
        const calls = {
          eip1193: r.handled,
          nostr: r.handledNostr,
          webln: r.handledWebln,
          solana: r.handledSolana,
          bitcoin: r.handledBitcoin,
          tron: r.handledTron,
        };
        const replies = injections.map(payloadOf);
        for (const provider of BROWSER_PROVIDERS) {
          const count = Number(allowed.includes(provider)) + Number(first === provider);
          expect(calls[provider]).toHaveLength(count);
        }
        const sent = first === undefined ? [] : [first, ...BROWSER_PROVIDERS];
        const expected = sent.map((provider, i) => ({
          qntx: 1,
          doc: DOC_A,
          id: i + 1,
          ...(allowed.includes(provider)
            ? { result: provider === "eip1193" ? "result" : `${provider}-result` }
            : { error: { code: 4200, message: "unsupported provider" } }),
        }));
        expect(replies).toHaveLength(expected.length);
        expect(replies).toStrictEqual(expect.arrayContaining(expected));
        for (const provider of ["eip1193", "solana", "bitcoin", "tron"] as const) {
          expect(sources[provider].listeners.size).toBe(Number(allowed.includes(provider)));
        }
        bridge.dispose();
        for (const source of Object.values(sources)) {
          expect(source.listeners.size).toBe(0);
        }
      }),
    );
  });

  it("rejects invalid selections and incomplete handlers before subscribing", () => {
    const { options, sources, bridge } = rig(undefined, []);
    bridge.dispose();
    for (const providers of [["unknown"], ["host"], ["tron", "tron"], "nostr", undefined]) {
      // @ts-expect-error -- malformed JS host input
      expect(() => injectedScript(INFO, providers)).toThrow(TypeError);
      // @ts-expect-error -- malformed JS host input
      expect(() => createBrowserBridge({ ...options, providers })).toThrow(TypeError);
    }
    const { inject, now, connections, eip1193 } = options;
    const base = { inject, now, connections };
    createBrowserBridge({ ...base, providers: [] }).dispose();
    createBrowserBridge({ ...base, providers: ["eip1193"], eip1193 }).dispose();
    for (const provider of BROWSER_PROVIDERS) {
      expect(() => createBrowserBridge({ ...base, providers: [provider] })).toThrow(TypeError);
    }
    expect(() =>
      createBrowserBridge({ ...base, eip1193, providers: ["eip1193", "nostr"] }),
    ).toThrow(TypeError);
    expect(() =>
      createBrowserBridge({
        ...options,
        providers: ["eip1193", "tron"],
        // @ts-expect-error -- missing event subscription
        tron: { handle: async () => Promise.resolve() },
      }),
    ).toThrow(TypeError);
    expect(sources.eip1193.listeners.size).toBe(0);
  });

  it("disposes only this view's selected subscriptions", () => {
    const { options, sources, bridge, injections } = rig(undefined, ["eip1193"]);
    const second = createBrowserBridge({ ...options, providers: ["eip1193", "solana", "bitcoin"] });
    bridge.navigated(PAGE);
    second.navigated(PAGE);
    bridge.dispose();
    bridge.dispose();
    sources.eip1193.emit({ name: "accountsChanged", origin: SITE, accounts: [] });
    sources.solana.emit({ name: "solanaAccountsChanged", origin: SITE, accounts: [] });
    sources.bitcoin.emit({ name: "bitcoinAccountsChanged", origin: SITE, accounts: [] });
    expect(injections.map(payloadOf)).toMatchObject([
      { event: "accountsChanged" },
      { event: "standard:events" },
      { event: "bitcoin:events" },
    ]);
    second.dispose();
  });

  it("treats provider host as disabled on a browser bridge", async () => {
    const { bridge, injections } = rig();
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1, "ready", "host", { params: { sdkVersion: "1.0.0" } }));
    await tick();
    expect(injections).toHaveLength(0);
    bridge.message(PAGE, request(2, "eth_chainId", "eip1193"));
    bridge.message(PAGE, request(3, "ready", "host", { params: { sdkVersion: "1.0.0" } }));
    await tick();
    expect(injections.map(payloadOf)).toContainEqual({
      qntx: 1,
      doc: DOC_A,
      id: 3,
      error: { code: 4200, message: "unsupported provider" },
    });
  });

  it("does not reply to a disabled provider outside the current document even at the cap", () => {
    const { bridge, injections } = rig(undefined, []);
    bridge.navigated(PAGE);
    for (let id = 1; id <= 121; id += 1) {
      bridge.message(PAGE, request(id));
    }
    expect(injections).toStrictEqual([]);
    bridge.dispose();
  });

  it("retires documents and consumes disabled ids even at the rate limit", async () => {
    const disabled = ["nostr", "webln", "solana", "bitcoin", "tron"] as const;
    await fc.assert(
      fc.property(
        fc.constantFrom(...disabled),
        fc.integer({ min: 120, max: 1_000_000 }),
        (provider, id) => {
          const { bridge, handled, injections, advance } = rig(undefined, ["eip1193"]);
          bridge.navigated(PAGE);
          bridge.message(PAGE, request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
          bridge.message(PAGE, request(1));
          for (let i = 2; i <= 119; i += 1) {
            bridge.message(PAGE, request(i, methods[provider], provider));
          }
          injections.length = 0;
          bridge.message(PAGE, request(2, "eth_chainId", "eip1193", { doc: DOC_B }));
          bridge.message(PAGE, request(id, methods[provider], provider));
          advance(60_001);
          bridge.message(PAGE, request(id));
          bridge.message(PAGE, request(id + 1));
          bridge.dispose();
          expect(handled).toHaveLength(3);
          expect(injections.map(payloadOf)).toStrictEqual([
            { qntx: 1, doc: DOC_A, id, error: { code: -32005, message: "rate limit exceeded" } },
          ]);
        },
      ),
      { seed: 675, numRuns: 20 },
    );
  });

  it("keeps the pending review and consumes only a live disabled request's id", async () => {
    const approvals: Array<(value: string) => void> = [];
    const { bridge, injections, invalidated, handled, handledTron, advance } = rig(
      async () => new Promise<string>((resolve) => approvals.push(resolve)),
      ["eip1193"],
    );
    bridge.navigated(PAGE);
    bridge.message(PAGE, request(1, "eth_requestAccounts"));
    const disabled = request(2, methods.tron, "tron");
    bridge.message(OTHER, disabled);
    bridge.message(PAGE, request(2, methods.tron, "tron", { doc: DOC_B }));
    expect(invalidated).toStrictEqual([]);
    expect(injections).toStrictEqual([]);
    bridge.message(PAGE, disabled);
    bridge.message(PAGE, disabled);
    bridge.message(PAGE, request(2));
    approvals[0]?.("approved");
    await tick();
    expect(handled).toHaveLength(1);
    expect(injections.map(payloadOf)).toStrictEqual([
      { qntx: 1, doc: DOC_A, id: 2, error: { code: 4200, message: "unsupported provider" } },
      { qntx: 1, doc: DOC_A, id: 1, result: "approved" },
    ]);
    // Five authenticated messages so far, including the other document and two replays.
    for (let id = 3; id <= 118; id += 1) {
      bridge.message(PAGE, request(id, methods.tron, "tron"));
    }
    expect(payloadOf(injections.at(-2))).toMatchObject({ error: { code: 4200 } });
    expect(payloadOf(injections.at(-1))).toMatchObject({ error: { code: -32005 } });
    const delivered = injections.length;
    advance(60_001);
    bridge.message(PAGE, request(1, "eth_chainId", "eip1193", { doc: DOC_B }));
    bridge.message(PAGE, request(119, methods.tron, "tron"));
    bridge.dispose();
    approvals[1]?.("late");
    bridge.message(PAGE, request(2, methods.tron, "tron", { doc: DOC_B }));
    await tick();
    expect(injections).toHaveLength(delivered);
    expect(handled).toHaveLength(2);
    expect(handledTron).toHaveLength(0);
  });

  it("isolates disabled requests and events across navigation, reload and disposal", async () => {
    const actions = ["request", "disabled", "events", "navigate", "reload", "dispose"] as const;
    type Action = (typeof actions)[number];
    const check = (trace: ReadonlyArray<Action>) => {
      const r = rig(undefined, ["eip1193"]);
      const { bridge, sources, injections } = r;
      bridge.navigated(PAGE);
      let doc = DOC_A;
      let live = false;
      let disposed = false;
      let calls = 0;
      const expected: unknown[] = [];
      for (const [index, action] of trace.entries()) {
        const id = index + 1;
        if (action === "navigate") {
          bridge.navigated(OTHER);
          bridge.navigated(PAGE);
          live = false;
        } else if (action === "dispose") {
          bridge.dispose();
          disposed = true;
        } else if (action === "reload" || action === "request") {
          if (action === "reload" || !live) {
            doc = `${DOC_A.slice(0, -4)}${String(id).padStart(4, "0")}`;
          }
          bridge.message(PAGE, request(id, "eth_chainId", "eip1193", { doc }));
          if (!disposed) {
            live = true;
            calls += 1;
          }
        } else if (action === "disabled") {
          bridge.message(PAGE, request(id, methods.tron, "tron", { doc }));
          if (!disposed && live) {
            expected.push({
              qntx: 1,
              doc,
              id,
              error: { code: 4200, message: "unsupported provider" },
            });
          }
        } else {
          sources.tron.emit({
            name: "tronStateChanged",
            origin: SITE,
            state: { address: false, chainId: "1", genesis: "" },
          });
          r.emit({ name: "accountsChanged", origin: SITE, accounts: [] });
          if (!disposed) {
            expected.push({
              qntx: 1,
              ...(live ? { doc } : {}),
              event: "accountsChanged",
              data: [],
            });
          }
        }
      }
      bridge.dispose();
      expect([r.handled.length, r.handledTron.length, injections.map(payloadOf)]).toStrictEqual([
        calls,
        0,
        expected,
      ]);
    };
    const exhaust = (trace: Action[]) => {
      check(trace);
      if (trace.length < 4) {
        for (const action of actions) {
          exhaust([...trace, action]);
        }
      }
    };
    exhaust([]);
    await fc.assert(
      fc.property(fc.array(fc.constantFrom(...actions), { minLength: 5, maxLength: 64 }), check),
      { seed: 675 },
    );
  });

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
      error: { code: -32005, message: "rate limit exceeded" },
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
      fc.property(messageArb, async (message) => {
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

  it("rate-limits to 120 requests a minute per origin with -32005", async () => {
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
      error: { code: -32005, message: "rate limit exceeded" },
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
  it("delivers TRON events after a failed initial read and a throwing page listener", async () => {
    const { page, posts } = installPage(["tron"]);
    const initial = parseRequest(posts[0] ?? "");
    expect(initial?.method).toBe("tron_getProviderState");
    const doc = initial?.doc;
    page.__qntxReceive?.(
      JSON.stringify({
        qntx: 1,
        doc,
        id: initial?.id,
        error: { code: 4900, message: "disconnected" },
      }),
    );
    await tick();
    const seen: unknown[] = [];
    page.tron?.on("chainChanged", () => {
      throw new Error("page listener");
    });
    page.tron?.on("chainChanged", (event) => seen.push(event));
    page.__qntxReceive?.(
      JSON.stringify({
        qntx: 1,
        doc,
        event: "tron",
        data: { address: false, chainId: "0x1", genesis: "" },
      }),
    );
    expect(structuredClone(seen)).toStrictEqual([{ chainId: "0x1" }]);
  });

  it("appends only validated public fields and providers, without a host uuid", () => {
    const info = { ...INFO, uuid: DOC_A, toJSON: () => ({ name: "other" }) };
    const providers = Object.assign([...BROWSER_PROVIDERS], { toJSON: () => [] });
    const script = injectedScript(info, providers);
    providers.length = 0;
    expect(script.split("\nqntxProvider.install(").slice(1)).toStrictEqual([
      `${JSON.stringify(INFO)},${JSON.stringify(BROWSER_PROVIDERS)});`,
    ]);
  });

  it("handles over-deep reply results and events without throwing", async () => {
    const { page, posts } = installPage(["eip1193"]);
    const deep = (): unknown => {
      let value: unknown = { __bytes: "dead" };
      for (let i = 0; i < 65; i += 1) {
        value = [value];
      }
      return value;
    };
    const eth = page["ethereum"] as { request: (args: { method: string }) => Promise<unknown> };
    const pending = eth.request({ method: "eth_chainId" });
    const req = parseRequest(posts[0] ?? "");
    expect(() =>
      page.__qntxReceive?.(JSON.stringify({ qntx: 1, doc: req?.doc, id: req?.id, result: deep() })),
    ).not.toThrow();
    await expect(pending).rejects.toMatchObject({ code: -32603 });
    expect(() =>
      page.__qntxReceive?.(
        JSON.stringify({ qntx: 1, doc: req?.doc, event: "accountsChanged", data: deep() }),
      ),
    ).not.toThrow();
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
    expect(() => injectedScript(info, [])).toThrow(/ProviderInfo/);
  });

  it("refuses a coercible non-string icon before serialization", () => {
    const icon = { toString: () => INFO.icon, slice: () => "AAAA" };
    // @ts-expect-error -- malformed JS metadata
    expect(() => injectedScript({ ...INFO, icon }, [])).toThrow(TypeError);
  });

  it("hashes the fixed body independently of installation arguments", () => {
    for (const providers of [[], BROWSER_PROVIDERS]) {
      const script = injectedScript({ ...INFO, name: `Wallet ${providers.length}` }, providers);
      const body = script.slice(0, script.lastIndexOf("\nqntxProvider.install("));
      expect(createHash("sha256").update(body).digest("hex")).toBe(PROVIDER_SCRIPT_SHA256);
    }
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

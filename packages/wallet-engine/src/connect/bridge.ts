/**
 * The page↔host message bridges: one per in-app-browser WebView, one per mounted mini-app. Both run
 * the same acceptance pipeline over the versioned envelope of `connect/protocol.ts` — sender
 * identity first, strict parsing, the rate limit before any document handling, retired documents,
 * monotonic ids. The browser host selects providers; mini-apps retain the full protocol.
 */
import { miniAppKey } from "../requests/types.ts";
import type { MiniAppOrigin } from "../requests/types.ts";
import type { BitcoinEvent, BitcoinHandler } from "./bitcoin.ts";
import type { ConnectionController } from "./controller.ts";
import type { Eip1193Event, Eip1193Handler } from "./eip1193.ts";
import { ProviderError, REFUSED_EVM_METHODS } from "./errors.ts";
import type { Nip07Handler } from "./nip07.ts";
import { BRIDGE_PROVIDERS, encodeMessage, parseRequest } from "./protocol.ts";
import type { BridgeEventName, BridgeProvider } from "./protocol.ts";
import type { SolanaEvent, SolanaHandler } from "./solana.ts";
import type { TronEvent, TronHandler } from "./tron.ts";
import type { WeblnHandler } from "./webln.ts";

/** The bridge the host's WebView message handler calls. */
export type BrowserBridge = {
  /**
   * Pass the sending frame's URL and main-frame bit from trusted native metadata. Never use the
   * page payload, substitute the top URL, or use Android's `addJavascriptInterface` fallback.
   */
  readonly message: (sender: BrowserSender, data: string) => void;
  /** Top-level navigation completed: an origin change voids the old origin's pending work. */
  readonly navigated: (topUrl: string) => void;
  readonly dispose: () => void;
};

/** Providers exposed inside the in-app browser WebView (`host` is mini-app only). */
export const BROWSER_PROVIDERS = [
  "eip1193",
  "nostr",
  "webln",
  "solana",
  "bitcoin",
  "tron",
] as const;

export type BrowserProvider = (typeof BROWSER_PROVIDERS)[number];

/** Trusted sender metadata observed by the browser host. */
export type BrowserSender = {
  readonly origin: string;
  readonly isMainFrame: boolean;
};

/** Trusted sender metadata observed by the mini-app host container. */
export type MiniAppSender = BrowserSender;

/** A `provider: "host"` method call forwarded to the mini-app host handler. */
export type MiniAppHostRequest = {
  readonly method: string;
  readonly params?: unknown;
};

export type MiniAppHostEventName = "host:back" | "host:visibilityChanged" | "host:accountChanged";

/** Unsolicited host event emitted to the mounted mini-app document. */
export type MiniAppHostEvent = {
  readonly origin?: string;
  readonly event: MiniAppHostEventName;
  readonly data: unknown;
};

/**
 * Optional host handler serving `provider: "host"` requests and `host:*` events. Client-visible
 * wire errors must be thrown as `ProviderError(code, message)` with a safe integer `code`; any
 * other thrown error is sanitized to `-32603` (`internal error`).
 */
export type MiniAppHostHandler = {
  readonly handle: (origin: MiniAppOrigin, request: MiniAppHostRequest) => Promise<unknown>;
  readonly subscribe?: (listener: (event: MiniAppHostEvent) => void) => () => void;
};

type BridgeHandlers = {
  readonly eip1193: Pick<Eip1193Handler, "handle" | "subscribe">;
  readonly nip07: Pick<Nip07Handler, "handle">;
  readonly webln: Pick<WeblnHandler, "handle">;
  readonly solana: Pick<SolanaHandler, "handle" | "subscribe">;
  readonly bitcoin: Pick<BitcoinHandler, "handle" | "subscribe">;
  readonly tron: Pick<TronHandler, "handle" | "subscribe">;
};

type BridgeOptions = {
  readonly connections: Pick<ConnectionController, "checkOrigin" | "invalidateOrigin"> & {
    readonly store: Pick<ConnectionController["store"], "getState" | "subscribe">;
  };
  readonly now: () => number;
};

/** Per-WebView policy. Only handlers for selected providers are required or used. */
export type BrowserBridgeOptions = BridgeOptions &
  Partial<BridgeHandlers> & {
    /** Distinct wire providers to serve. Supply each selected handler (`nip07` for `nostr`). */
    readonly providers: ReadonlyArray<BrowserProvider>;
    /** The host's `webview.injectJavaScript`. */
    readonly inject: (script: string) => void;
  };

/** Copy into a plain array so neither later mutations nor a host's toJSON can change the list. */
export function checkedProviders(
  providers: ReadonlyArray<BrowserProvider>,
): ReadonlyArray<BrowserProvider> {
  if (!Array.isArray(providers)) {
    throw new TypeError("providers must be an array");
  }
  const selected: BrowserProvider[] = [];
  for (const value of providers) {
    const provider = BROWSER_PROVIDERS.find((name) => name === value);
    if (provider === undefined || selected.includes(provider)) {
      throw new TypeError("providers must contain distinct bridge provider names");
    }
    selected.push(provider);
  }
  return selected;
}

const RATE_LIMIT_PER_MINUTE = 120;
const RATE_WINDOW_MS = 60_000;
/** Retired document ids remembered per bridge; the oldest drop out first. */
const RETIRED_DOCS_CAP = 64;
const DISCONNECT = { code: 4900, message: "disconnected" };
const RATE_LIMITED = { code: -32005, message: "rate limit exceeded" };

/** The EIP-1193 listener payload of an engine event. */
const eventData = (event: Eip1193Event): unknown => {
  if (event.name === "connect") {
    return { chainId: event.chainId };
  }
  if (event.name === "accountsChanged") {
    return event.accounts;
  }
  return event.name === "chainChanged" ? event.chainId : DISCONNECT;
};

/** A provider error with a safe integer code keeps its code and message; else internal error. */
const errorData = (error: unknown): { code: number; message: string } =>
  error instanceof ProviderError && Number.isSafeInteger(error.code)
    ? { code: error.code, message: error.message }
    : { code: -32603, message: "internal error" };

const parseOrigin = (url: string): string | undefined => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

const unsupportedHost: MiniAppHostHandler = {
  handle: async () => {
    await Promise.resolve();
    throw new ProviderError(4200, "unsupported provider");
  },
};

/**
 * The acceptance pipeline both bridges share. `accept` maps a sender address to its session key and
 * the caller the handlers see — or drops the message by returning `undefined`; `activeKey` is the
 * key events and replies are bound to right now; `deliver` is the bridge's raw transport.
 */
type HostHandler<Caller> = {
  readonly handle: (origin: Caller, request: MiniAppHostRequest) => Promise<unknown>;
  readonly subscribe?: (listener: (event: MiniAppHostEvent) => void) => () => void;
};

type CoreConfig<Caller extends string | MiniAppOrigin> = BridgeOptions &
  Partial<BridgeHandlers> & {
    readonly host?: HostHandler<Caller>;
    readonly providers: ReadonlyArray<BridgeProvider>;
    readonly accept: (url: string) => { readonly key: string; readonly caller: Caller } | undefined;
    readonly activeKey: () => string | undefined;
    readonly deliver: (encoded: string) => void;
    readonly disposed: () => boolean;
  };

type Core = {
  readonly message: BrowserBridge["message"];
  /** Forget the current document: it is retired and never accepted again. */
  readonly forgetDocument: () => void;
  readonly unsubscribeEvents: () => void;
};

function createCore<Caller extends string | MiniAppOrigin>(config: CoreConfig<Caller>): Core {
  const { eip1193, nip07, webln, solana, bitcoin, tron, host, connections, now } = config;
  const handlers = { eip1193, nostr: nip07, webln, solana, bitcoin, tron, host };
  for (const provider of BRIDGE_PROVIDERS) {
    if (!config.providers.includes(provider)) {
      handlers[provider] = undefined;
      continue;
    }
    const handler = handlers[provider];
    if (typeof handler?.handle !== "function") {
      throw new TypeError(`Supply a handler for ${provider}`);
    }
    const subscribe = "subscribe" in handler ? handler.subscribe : undefined;
    if (
      provider !== "nostr" &&
      provider !== "webln" &&
      !(provider === "host" && subscribe === undefined) &&
      typeof subscribe !== "function"
    ) {
      throw new TypeError(`Supply a subscribe method for ${provider}`);
    }
  }
  /** The current document's id; a same-origin reload's first message switches it. */
  let currentDocument: string | undefined;
  /** Document ids the bridge retired — a message of one is a replay and dropped. */
  const retired: string[] = [];
  /** The high-water mark of the current document's request ids. */
  let highWater = 0;
  /** Per-key request timestamps in the current window, for the 120/min cap. */
  const hits = new Map<string, number[]>();

  const forgetDocument = (): void => {
    if (currentDocument !== undefined) {
      retired.push(currentDocument);
      if (retired.length > RETIRED_DOCS_CAP) {
        retired.shift();
      }
      currentDocument = undefined;
      highWater = 0;
    }
  };

  const rateLimited = (key: string): boolean => {
    const window_ = now() - RATE_WINDOW_MS;
    const hitsFor = (hits.get(key) ?? []).filter((at) => at > window_);
    hits.set(key, hitsFor);
    if (hitsFor.length >= RATE_LIMIT_PER_MINUTE) {
      return true;
    }
    hitsFor.push(now());
    return false;
  };

  const active = (): boolean => !config.disposed() && connections.store.getState().ready;

  /** Events go to the current document; its id lets a stale page's listener ignore them. */
  const emit = (origin: string, event: BridgeEventName, data: unknown): void => {
    if (!active() || origin !== config.activeKey()) {
      return;
    }
    config.deliver(
      encodeMessage({
        qntx: 1,
        ...(currentDocument === undefined ? {} : { doc: currentDocument }),
        event,
        data,
      }),
    );
  };

  const unsubs = [
    connections.store.subscribe((state) => {
      if (!state.ready) {
        forgetDocument();
      }
    }),
    handlers.eip1193?.subscribe((event) => emit(event.origin, event.name, eventData(event))),
    handlers.solana?.subscribe(({ origin, accounts }: SolanaEvent) =>
      emit(origin, "standard:events", { event: "change", params: { accounts } }),
    ),
    handlers.bitcoin?.subscribe(({ origin, accounts }: BitcoinEvent) =>
      emit(origin, "bitcoin:events", { event: "change", params: { accounts } }),
    ),
    handlers.tron?.subscribe(({ origin, state }: TronEvent) => emit(origin, "tron", state)),
    handlers.host?.subscribe?.((event: MiniAppHostEvent) => {
      const origin = event.origin ?? config.activeKey();
      if (origin !== undefined) {
        emit(origin, event.event, event.data);
      }
    }),
  ];

  const message = (sender: BrowserSender, data: string): void => {
    if (
      !active() ||
      typeof sender !== "object" ||
      sender === null ||
      typeof sender.isMainFrame !== "boolean" ||
      !sender.isMainFrame ||
      typeof sender.origin !== "string"
    ) {
      return;
    }
    const accepted = config.accept(sender.origin);
    if (accepted === undefined) {
      return;
    }
    const { key, caller } = accepted;
    const request = parseRequest(data);
    if (request === undefined) {
      return;
    }
    const { doc, id, method, params, provider } = request;
    /* The rate limit counts before any document handling: a flood of fresh document ids does not
       buy a sender any extra requests. */
    const limited = rateLimited(key);
    if (retired.includes(doc)) {
      return;
    }
    const handler = handlers[provider];
    // A disabled request can consume an id but never claim a document, even at the cap.
    if (handler === undefined && doc !== currentDocument) {
      return;
    }
    if (limited && handler !== undefined) {
      config.deliver(encodeMessage({ qntx: 1, doc, id, error: RATE_LIMITED }));
      return;
    }
    /* A document id the bridge has not seen is a new document of the same origin (a reload): the
       previous document is gone, so its pending connection and pipeline requests are void. */
    if (doc !== currentDocument) {
      if (currentDocument !== undefined) {
        connections.invalidateOrigin(key);
      }
      forgetDocument();
      currentDocument = doc;
      highWater = 0;
    }
    /* Ids strictly increase within a document: one at or below the high-water mark is a replay. */
    if (id <= highWater) {
      return;
    }
    highWater = id;
    if (handler === undefined || (provider === "eip1193" && REFUSED_EVM_METHODS.has(method))) {
      const error = limited
        ? RATE_LIMITED
        : {
            code: 4200,
            message: handler === undefined ? "unsupported provider" : "unsupported method",
          };
      config.deliver(encodeMessage({ qntx: 1, doc, id, error }));
      return;
    }
    const reply = (body: { readonly result: unknown } | { readonly error: unknown }): void => {
      if (active() && key === config.activeKey() && doc === currentDocument) {
        config.deliver(encodeMessage({ qntx: 1, doc, id, ...body }));
      }
    };
    void (async (): Promise<void> => {
      try {
        const result = await handler.handle(
          caller,
          params === undefined ? { method } : { method, params },
        );
        reply({ result });
      } catch (error: unknown) {
        reply({ error: errorData(error) });
      }
    })();
  };

  return {
    message,
    forgetDocument,
    unsubscribeEvents: () => {
      for (const unsubscribe of unsubs) {
        unsubscribe?.();
      }
    },
  };
}

/**
 * Snapshots the host's provider selection independently of page installation. Unknown or repeated
 * providers and missing selected handlers throw TypeError before subscribing. Other handlers are
 * ignored. A disabled provider gets 4200 only for a fresh id in the active document.
 */
export function createBrowserBridge(options: BrowserBridgeOptions): BrowserBridge {
  const { connections, inject } = options;
  let topOrigin: string | undefined;
  let disposed = false;

  const originOf = (topUrl: string): string | undefined => {
    const origin = parseOrigin(topUrl);
    if (origin === undefined) {
      return undefined;
    }
    try {
      connections.checkOrigin(origin);
      return origin;
    } catch {
      return undefined;
    }
  };

  /* `__qntxReceive` takes a JSON *string* (it parses it): embed the payload double-encoded, so the
     injected script is `globalThis.__qntxReceive("<json>")`, not an object argument. */
  const deliver = (encoded: string): void => {
    inject(`globalThis.__qntxReceive(${JSON.stringify(encoded)})`);
  };

  const core = createCore<string>({
    ...options,
    providers: checkedProviders(options.providers),
    accept: (url) => {
      const origin = originOf(url);
      if (origin === undefined || origin !== topOrigin) {
        return undefined;
      }
      return { key: origin, caller: origin };
    },
    activeKey: () => topOrigin,
    deliver,
    disposed: () => disposed,
  });

  const navigated = (topUrl: string): void => {
    if (disposed) {
      return;
    }
    /* An unacceptable origin (http, about:blank, a malformed URL) is no origin: the old page is
       still gone, its pending work is voided and its late replies are dropped. */
    const next = originOf(topUrl);
    if (next !== topOrigin) {
      if (topOrigin !== undefined) {
        connections.invalidateOrigin(topOrigin);
      }
      core.forgetDocument();
      topOrigin = next;
    }
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    core.unsubscribeEvents();
    if (topOrigin !== undefined) {
      connections.invalidateOrigin(topOrigin);
      topOrigin = undefined;
    }
  };

  return { message: core.message, navigated, dispose };
}

/** The registry facts the host binds a mini-app bridge to — display data, never security claims. */
export type MiniApp = {
  /** The serialized http(s) origin the embedded app is mounted at. */
  readonly url: string;
  /** The host registry's developer statement — display only, never verified. */
  readonly developer?: string;
  /** Whether the host registry lists the app. */
  readonly listed: boolean;
};

export type MiniAppBridgeOptions = BridgeOptions &
  BridgeHandlers & {
    readonly app: MiniApp;
    /** Optional handler for `provider: "host"` requests and `host:*` events. */
    readonly host?: MiniAppHostHandler;
    /**
     * Delivers `data` to the app's document, only if the document's origin is `targetOrigin` — web:
     * `iframe.contentWindow.postMessage(data, targetOrigin)`; RN:
     * `webview.injectJavaScript(miniAppDeliveryScript(data, targetOrigin))`.
     */
    readonly post: (data: string, targetOrigin: string) => void;
  };

export type MiniAppBridge = {
  /** The mini-app origin the bridge was created with — the handlers' caller. */
  readonly origin: MiniAppOrigin;
  /**
   * A message from the app's document: `sender` carries the sending document's observed origin and
   * `isMainFrame` flag (non-main-frame messages are dropped immediately), and `data` is the message
   * string. On the web, route only messages whose `event.source` is the mini-app iframe's
   * `contentWindow`, pass `{ origin: event.origin, isMainFrame: true }`, and pass only string
   * `event.data`; on React Native, pass `{ origin: event.nativeEvent.url, isMainFrame:
   * event.nativeEvent.isMainFrame }`. Never inject `injectedScript` into a mini-app: the app speaks
   * this protocol through its SDK.
   */
  readonly message: (sender: MiniAppSender, data: string) => void;
  /**
   * The embedded frame navigated: an origin the app's `url` is not voids the app's pending work at
   * once; a same-origin navigation changes nothing (a reload's first message switches the
   * document).
   */
  readonly navigated: (url: string) => void;
  readonly dispose: () => void;
};

/**
 * The bridge of one mounted mini-app, bound to its registry entry for its lifetime. Throws when the
 * entry is malformed or phishing-blocked — a misconfigured host fails before the app mounts.
 */
export function createMiniAppBridge(options: MiniAppBridgeOptions): MiniAppBridge {
  const { app, connections, post } = options;
  const origin: MiniAppOrigin = {
    kind: "miniapp",
    origin: miniAppKey(app.url),
    url: app.url,
    ...(app.developer === undefined ? {} : { developer: app.developer }),
    listed: app.listed,
  };
  connections.checkOrigin(origin);
  let disposed = false;

  const core = createCore<MiniAppOrigin>({
    ...options,
    providers: BRIDGE_PROVIDERS,
    host: options.host ?? unsupportedHost,
    accept: (url) => {
      if (parseOrigin(url) !== app.url) {
        return undefined;
      }
      return { key: origin.origin, caller: origin };
    },
    activeKey: () => origin.origin,
    deliver: (encoded) => {
      post(encoded, app.url);
    },
    disposed: () => disposed,
  });

  const navigated = (url: string): void => {
    if (disposed) {
      return;
    }
    if (parseOrigin(url) !== app.url) {
      connections.invalidateOrigin(origin.origin);
      core.forgetDocument();
    }
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    core.unsubscribeEvents();
    connections.invalidateOrigin(origin.origin);
  };

  return { origin, message: core.message, navigated, dispose };
}

const escapeJsString = (value: string): string =>
  JSON.stringify(value).replaceAll(
    /[<\u2028\u2029]/g,
    (ch) => `\\u${(ch.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );

/**
 * Canonical native WebView delivery script: verifies `window.location.origin === targetOrigin`
 * before dispatching a `MessageEvent` with `source === null` (matching the SDK native check).
 */
export function miniAppDeliveryScript(data: string, targetOrigin: string): string {
  const safeData = escapeJsString(data);
  const safeOrigin = escapeJsString(targetOrigin);
  return `(function(){if(window.location.origin===${safeOrigin}){window.dispatchEvent(new MessageEvent("message",{data:${safeData},origin:${safeOrigin}}));}})();true;`;
}

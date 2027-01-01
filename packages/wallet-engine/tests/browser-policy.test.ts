import { runInNewContext } from "node:vm";

import { expect, it, vi } from "vite-plus/test";

import { createBrowserBridge, injectedScript } from "../src/connect/index.ts";

const origin = "https://app.example.com";
const foreign = "https://frame.example.com";
const main = { origin, isMainFrame: true };
const doc = "11111111-2222-4333-8444-555555555555";
const wire = (id: number, method: string, provider = "eip1193") =>
  JSON.stringify({ qntx: 1, doc, id, provider, method });

// @spec WE-BROWSER-POLICY
it("enforces_top_level_provider_policy", () => {
  const providers = ["eip1193"] as const;
  const script = injectedScript(
    { name: "Wallet", rdns: "com.example", icon: "data:image/png;base64,AAAA" },
    providers,
  );
  const page = (window: EventTarget, top: EventTarget) => {
    const context = {
      window,
      top,
      self: window,
      Event,
      CustomEvent,
      crypto,
      TextEncoder,
      addEventListener: window.addEventListener.bind(window),
      dispatchEvent: window.dispatchEvent.bind(window),
    };
    runInNewContext(script, context);
    return context;
  };
  const top = new EventTarget();
  const installed = page(top, top);
  expect(installed).toHaveProperty("ethereum");
  expect(page(new EventTarget(), top)).not.toHaveProperty("ethereum");
  for (const name of ["tron", "tronLink", "tronWeb", "nostr", "webln"]) {
    expect(installed).not.toHaveProperty(name);
  }

  const handle = vi.fn(async () => Promise.resolve(null));
  const handler = { handle, subscribe: () => () => undefined };
  const inject = vi.fn();
  const bridge = createBrowserBridge({
    providers,
    eip1193: handler,
    tron: handler,
    nip07: handler,
    webln: handler,
    inject,
    now: () => 0,
    connections: {
      store: {
        getState: () => ({ ready: true, sessions: {}, pending: {} }),
        subscribe: () => () => undefined,
      },
      checkOrigin: () => ({ kind: "browser", origin }),
      invalidateOrigin: () => undefined,
    },
  });
  bridge.navigated(origin);
  // @ts-expect-error A URL without host-observed frame metadata cannot prove main-frame delivery.
  bridge.message(origin, wire(1, "eth_requestAccounts"));
  expect.soft(handle).not.toHaveBeenCalled();
  for (const sender of [
    { origin: foreign, isMainFrame: false },
    { origin, isMainFrame: false },
    { origin: foreign, isMainFrame: true },
  ]) {
    bridge.message(sender, wire(1, "eth_requestAccounts"));
  }
  expect.soft(handle).not.toHaveBeenCalled();
  bridge.message(main, wire(1, "eth_chainId"));
  expect(handle).toHaveBeenCalledWith(origin, { method: "eth_chainId" });
  handle.mockClear();
  let id = 1;
  for (const provider of ["tron", "nostr", "webln"]) {
    bridge.message(main, wire(++id, "enable", provider));
  }
  for (const method of ["eth_sign", "eth_signTypedData_v1", "eth_signTypedData_v3"]) {
    bridge.message(main, wire(++id, method));
  }
  expect(handle).not.toHaveBeenCalled();
  expect(inject).toHaveBeenCalledTimes(6);
  for (const [message] of inject.mock.calls) {
    expect(message).toContain("4200");
  }
  bridge.message(main, wire(++id, "eth_signTypedData_v4"));
  expect(handle).toHaveBeenCalledExactlyOnceWith(origin, { method: "eth_signTypedData_v4" });
  bridge.dispose();
});

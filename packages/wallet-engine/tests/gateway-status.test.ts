// oxlint-disable vitest/no-conditional-in-test -- scripted probes and captured store rows are inherently conditional
import { describe, expect, it } from "vite-plus/test";

import { gatewaySession } from "../src/gateway/client.ts";
import { networksPath } from "../src/gateway/contract/index.ts";
import { NetworkController } from "../src/networks/controller.ts";
import type { GatewayStatus } from "../src/networks/controller.ts";
import { createMemoryEngineStore } from "../src/store/memory.ts";
import type { SetTimer } from "../src/timer.ts";
import { idleNetworkDeps } from "./send-helpers.ts";

const GATEWAY = "https://gw.test";
const SEPOLIA = "eip155:11155111";
const BASE_SEPOLIA = "eip155:84532";
const MAINNET = "eip155:1";
const random = (n: number): Uint8Array => new Uint8Array(n).fill(7);

type Probe = () => Response | Promise<Response>;

function controller(options: {
  readonly probe?: Probe;
  readonly gateway?: boolean;
  readonly bound?: ReadonlyArray<string>;
  readonly setTimer?: SetTimer;
  readonly backing?: { collections: Map<string, Map<string, Uint8Array>> };
}) {
  const warnings: string[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${GATEWAY}${networksPath}`) {
      const probe = (options.probe ?? (() => Response.json({ networks: [], private: [] })))();
      return Promise.race([
        probe,
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
      ]);
    }
    if (url.startsWith("https://custom.test/")) {
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" });
    }
    throw new TypeError(`unexpected fetch ${url}`);
  };
  const n = new NetworkController({
    ...idleNetworkDeps,
    ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    fetch: fetchImpl,
    rpc: {},
    openStore: async () => Promise.resolve(createMemoryEngineStore(options.backing)),
    logger: { warn: (message) => warnings.push(message) },
    ...(options.gateway === false ? {} : { gateway: gatewaySession(GATEWAY, random) }),
    ...(options.bound === undefined ? {} : { gatewayNetworks: new Set(options.bound) }),
  });
  return { n, warnings };
}

const statuses = (n: NetworkController): ReadonlyArray<GatewayStatus> => {
  const seen: GatewayStatus[] = [];
  let previous = n.getState().gateway;
  n.store.subscribe((state) => {
    if (state.gateway !== previous) {
      seen.push(state.gateway);
      previous = state.gateway;
    }
  });
  return seen;
};

describe("gateway status", () => {
  it("is unconfigured without a gateway and unknown before a configured probe settles", async () => {
    const unconfigured = controller({ gateway: false });
    expect(unconfigured.n.getState().gateway).toStrictEqual({ status: "unconfigured" });
    const configured = controller({});
    expect(configured.n.getState().gateway).toStrictEqual({ status: "unknown" });
    await unconfigured.n.init();
    expect(unconfigured.n.getState().gateway).toStrictEqual({ status: "unconfigured" });
  });

  it("is active with the bounded served set sorted", async () => {
    const { n } = controller({
      bound: [SEPOLIA],
      probe: () =>
        Response.json({ networks: [BASE_SEPOLIA, SEPOLIA, MAINNET], private: [MAINNET] }),
    });
    await n.init();
    expect(n.getState().gateway).toStrictEqual({ status: "active", networks: [SEPOLIA] });
  });

  it.each<[string, Probe, GatewayStatus]>([
    [
      "fetch throw",
      async () => Promise.reject(new TypeError("offline")),
      { status: "unavailable", reason: "unreachable" },
    ],
    [
      "400",
      () => new Response("no", { status: 400 }),
      { status: "unavailable", reason: "refused", httpStatus: 400 },
    ],
    [
      "500",
      () => new Response("no", { status: 500 }),
      { status: "unavailable", reason: "refused", httpStatus: 500 },
    ],
    [
      "body missing private",
      () => Response.json({ networks: [] }),
      { status: "unavailable", reason: "incompatible" },
    ],
    [
      "non-JSON body",
      () => new Response("<html>"),
      { status: "unavailable", reason: "incompatible" },
    ],
  ])("is unavailable after a probe %s", async (_name, probe, expected) => {
    const { n } = controller({ probe });
    await n.init();
    expect(n.getState().gateway).toStrictEqual(expected);
  });

  it("times the probe out as unreachable on the injected timer", async () => {
    let fire: (() => void) | undefined;
    const setTimer: SetTimer = (_ms, fn) => {
      fire = () => fn();
      return () => undefined;
    };
    const probe: Probe = async () => new Promise<Response>(() => undefined);
    const { n } = controller({ probe, setTimer });
    const init = n.init();
    for (let i = 0; i < 10; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- flush the constructor's async store chain deterministically
      await Promise.resolve();
    }
    expect(fire).toBeDefined();
    fire?.();
    await init;
    expect(n.getState().gateway).toStrictEqual({ status: "unavailable", reason: "unreachable" });
  });

  it("re-probes on the next unlock and flips unavailable to active", async () => {
    let probe: Probe = async () => Promise.reject(new TypeError("offline"));
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const { n } = controller({ probe: (): Response | Promise<Response> => probe(), backing });
    await n.init();
    expect(n.getState().gateway).toStrictEqual({ status: "unavailable", reason: "unreachable" });
    n.lock();
    expect(n.getState().gateway).toStrictEqual({ status: "unknown" });
    probe = async () => {
      await Promise.resolve();
      return Response.json({ networks: [SEPOLIA], private: [] });
    };
    await n.init();
    expect(n.getState().gateway).toStrictEqual({ status: "active", networks: [SEPOLIA] });
  });

  it("lock folds the gateway reset into one state update and keeps unconfigured unconfigured", async () => {
    const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
    const { n } = controller({
      backing,
      probe: () => Response.json({ networks: [SEPOLIA], private: [] }),
    });
    const seen = statuses(n);
    await n.init();
    n.lock();
    expect(seen.map((s) => s.status)).toStrictEqual(["active", "unknown"]);
    expect(n.getState().gateway).toStrictEqual({ status: "unknown" });

    const plain = controller({ gateway: false, backing });
    await plain.n.init();
    const plainSeen = statuses(plain.n);
    plain.n.lock();
    expect(plainSeen).toStrictEqual([]);
    expect(plain.n.getState().gateway).toStrictEqual({ status: "unconfigured" });
  });

  it("does not persist the status in the networks collection", async () => {
    const write = async (gateway: boolean) => {
      const backing = { collections: new Map<string, Map<string, Uint8Array>>() };
      const { n } = controller({
        gateway,
        backing,
        probe: () => Response.json({ networks: [MAINNET], private: [] }),
      });
      await n.init();
      await n.addRpc(MAINNET, "https://custom.test/rpc");
      await n.setEnabled(MAINNET, false);
      const table = backing.collections.get("networks");
      return [...(table?.entries() ?? [])].map(([key, bytes]) => [
        key,
        new TextDecoder().decode(bytes),
      ]);
    };
    const without = await write(false);
    const withGateway = await write(true);
    expect(withGateway).toStrictEqual(without);
    expect(JSON.stringify(withGateway)).not.toContain("gateway");
    expect(JSON.stringify(withGateway)).not.toContain("status");
  });
});

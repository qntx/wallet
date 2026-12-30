/**
 * The provider SPI, verified independently of check-boundaries.ts: providers under
 * `src/apps/<app>/` may reach the engine only through `src/apps/spi.ts`, the core files never name
 * an app, nothing outside a provider dir imports into it, and every runtime value the SPI
 * re-exports is public API — `createAppSocketCore` is the one in-tree exception (see spi.ts).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { mnemonicToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vite-plus/test";

import hlVectors from "../../../vectors/chains/hyperliquid.json" with { type: "json" };
import pmVectors from "../../../vectors/chains/polymarket.json" with { type: "json" };
import * as apps from "../src/apps/index.ts";
import { derivePolymarketWallets } from "../src/apps/polymarket/wallets.ts";
import * as spi from "../src/apps/spi.ts";
import * as main from "../src/index.ts";
import type { PendingRequest, RequestInput } from "../src/requests/controller.ts";
import { HL_ENABLE, MNEMONIC, manualTimer, pmChainCode, until, world } from "./apps-helpers.ts";
import type { World } from "./apps-helpers.ts";

const PKG = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(PKG, "src");
const APPS = join(SRC, "apps");
const SPI = join(APPS, "spi.ts");
const ENGINE_PACKAGE = /^@qntx\/wallet-engine(?:\/|$)/;

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : [],
  );

const providerDirs = readdirSync(APPS, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

/**
 * The static specifier spellings: `from "x"`, `import("x")` and bare `import "x"`. Comments are
 * stripped first so a documented example cannot read as an edge (the `[^:]` keeps `wss://…` inside
 * a string literal from eating the rest of the line).
 */
const specifiers = (source: string): ReadonlyArray<string> => {
  const stripped = source
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/(^|[^:])\/\/[^\n]*/g, "$1");
  return [...stripped.matchAll(/(?:from|import)\s*(?:\(\s*)?["']([^"']+)["']/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
};

const appDirOf = (path: string): string | undefined =>
  providerDirs.find((app) => path.startsWith(join(APPS, app) + sep));

/** A provider edge is legal only inside its own dir or at the SPI — everything else reports. */
const providerViolation = (file: string, spec: string): string | undefined => {
  if (ENGINE_PACKAGE.test(spec)) {
    return `${file} imports the engine by name: "${spec}"`;
  }
  if (!spec.startsWith(".")) {
    return undefined;
  }
  const resolved = resolve(dirname(file), spec);
  return resolved.startsWith(PKG) && appDirOf(resolved) !== appDirOf(file) && resolved !== SPI
    ? `${file} reaches outside its provider dir: "${spec}"`
    : undefined;
};

/** Every provider file's illegal engine edge, plus how much was scanned (never vacuous). */
const providerScan = (): { violations: string[]; files: number; edges: number } => {
  const violations: string[] = [];
  let files = 0;
  let edges = 0;
  for (const app of providerDirs) {
    for (const file of walk(join(APPS, app))) {
      files += 1;
      for (const spec of specifiers(readFileSync(file, "utf8"))) {
        edges += 1;
        const violation = providerViolation(file, spec);
        if (violation !== undefined) {
          violations.push(violation);
        }
      }
    }
  }
  return { violations, files, edges };
};

/** Provider names mentioned by the core `src/apps/*.ts` files — expected: none. */
const coreMentions = (): string[] =>
  readdirSync(APPS, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .flatMap((entry) => {
      const text = readFileSync(join(APPS, entry.name), "utf8").toLowerCase();
      return providerDirs
        .filter((app) => text.includes(app.toLowerCase()))
        .map((app) => `src/apps/${entry.name} mentions "${app}"`);
    });

/** Edges from outside a provider dir into one — the core and other apps never import a provider. */
const inboundViolations = (): string[] =>
  walk(SRC).flatMap((file) =>
    specifiers(readFileSync(file, "utf8")).flatMap((spec) => {
      if (!spec.startsWith(".")) {
        return [];
      }
      const toApp = appDirOf(resolve(dirname(file), spec));
      const fromApp = appDirOf(file);
      return toApp !== undefined && toApp !== fromApp
        ? [`${file} imports into src/apps/${toApp}/: "${spec}"`]
        : [];
    }),
  );

/** SPI runtime values that are not public exports of the main or `/apps` entries. */
const internalValues = (): string[] => {
  const publicValues = new Set<unknown>([...Object.values(main), ...Object.values(apps)]);
  return Object.entries(spi).flatMap(([name, value]) => (publicValues.has(value) ? [] : [name]));
};

const SAMPLE_FILE = join(APPS, providerDirs[0] ?? "x", "sample.ts");

describe("apps provider SPI", () => {
  it("flags a direct engine import on an inline sample — the extractor self-check", () => {
    const sample =
      'import { timeoutSignal } from "../../timer.ts";\nexport const x = timeoutSignal;\n';
    expect(specifiers(sample)).toContain("../../timer.ts");
    expect(providerViolation(SAMPLE_FILE, "../../timer.ts")).toContain("outside its provider dir");
    expect(providerViolation(SAMPLE_FILE, "@qntx/wallet-engine")).toContain("by name");
    expect(providerViolation(SAMPLE_FILE, "../spi.ts")).toBeUndefined();
    expect(providerViolation(SAMPLE_FILE, "./sibling.ts")).toBeUndefined();
  });

  it("providers reach the engine only through src/apps/spi.ts", () => {
    const { violations, files, edges } = providerScan();
    expect(files).toBeGreaterThan(0);
    expect(edges).toBeGreaterThan(0);
    expect(violations).toStrictEqual([]);
  });

  it("the core apps files never name a provider", () => {
    expect(coreMentions()).toStrictEqual([]);
  });

  it("nothing outside a provider dir imports into it", () => {
    expect(inboundViolations()).toStrictEqual([]);
  });

  it("every SPI runtime value is public API except the in-tree socket core", () => {
    /* `createAppSocketCore` stays in-tree until the providers leave the package — exporting it
       would grow the `/apps` core entry for code every provider bundle already carries. */
    expect(internalValues()).toStrictEqual(["createAppSocketCore"]);
  }, 30_000);
});

const NOW = 1_700_000_000_000;
const OTHER = `0x${"12".repeat(20)}`;
type Substitution = (input: RequestInput) => RequestInput;

const replace =
  (from: string | RegExp, to: string, network?: string): Substitution =>
  (input) => {
    if (input.method !== "evm-sign" || input.request.kind !== "evm.typed-data") {
      throw new Error("expected an owner document");
    }
    const typedData = input.request.typedData.replace(from, to);
    expect(typedData).not.toBe(input.request.typedData);
    return {
      ...input,
      network: network ?? input.network,
      request: { ...input.request, network: network ?? input.network, typedData },
    };
  };

const otherGroup = (input: RequestInput, nestedOnly = false) => {
  if (
    input.method !== "evm-sign" ||
    input.request.kind !== "evm.typed-data" ||
    input.account.kind !== "hd"
  ) {
    throw new Error("expected an HD typed request");
  }
  const account = { ...input.account, groupIndex: 1 };
  return {
    ...input,
    account: nestedOnly ? input.account : account,
    request: { ...input.request, account },
  };
};

const observe = (w: World) => {
  const prepare = w.requests.prepare.bind(w.requests);
  const sign = vi.spyOn(w.signers.apis, "sign");
  let current: RequestInput;
  let change: Substitution = (input) => input;
  let onReview: ((id: string) => void) | undefined;
  w.requests.prepare = async (input, ...rest) => {
    current = change(input);
    const pending = await prepare(current, ...rest);
    onReview?.(pending.id);
    return pending;
  };
  return {
    sign,
    switchDuring: async (start: () => Promise<unknown>) => {
      const before = w.requests.getState();
      onReview = (id) => w.requests.reject(id);
      const preparing = start();
      w.requests.invalidateAll();
      await expect(preparing).rejects.toMatchObject({ stage: "invalidated", signed: false });
      expect(w.requests.getState()).toBe(before);
      onReview = undefined;
    },
    refuse: async (start: () => Promise<unknown>, changes: Substitution[]) => {
      const before = w.requests.getState();
      // A leaked approval must fail immediately, not strand an enable flow waiting on the host.
      onReview = (id) => w.requests.reject(id);
      for (const next of changes) {
        change = next;
        // oxlint-disable-next-line eslint/no-await-in-loop -- isolate each substitution.
        await expect(start()).rejects.toMatchObject({ category: "invalid-input" });
      }
      expect(w.requests.getState()).toBe(before);
      change = (input) => input;
      onReview = undefined;
    },
    reviewAndReject: async (start: () => Promise<void>) => {
      const messages: Array<ReturnType<typeof reviewed>> = [];
      onReview = (id) => {
        messages.push(reviewed(w, id));
        w.requests.reject(id);
      };
      await expect(start()).rejects.toMatchObject({ category: "approval-rejected" });
      onReview = undefined;
      const [message] = messages;
      expect.assert(message);
      return message;
    },
    alter: () => {
      if (current.method !== "evm-sign" || current.request.kind !== "evm.typed-data") {
        throw new Error("expected typed data");
      }
      Object.assign(current.request, { typedData: "{}" });
    },
  };
};

const reviewed = (w: World, id: string) => {
  const request: PendingRequest | undefined = w.requests.getState().requests[id];
  const display = request?.display;
  if (
    display === undefined ||
    !("family" in display) ||
    display.family !== "evm" ||
    display.message?.kind !== "typed-data"
  ) {
    throw new Error("missing typed review");
  }
  expect(request?.stage).toBe("awaiting-approval");
  expect(display.blind).toBeUndefined();
  return display.message;
};

const events = ["prepare", "review", "alter", "approve", "lock", "switch"] as const;
type Step = (typeof events)[number];

function* traces(prefix: Step[] = []): Generator<Step[]> {
  yield prefix;
  if (prefix.length < 4) {
    for (const event of events) {
      yield* traces([...prefix, event]);
    }
  }
  if (prefix.length === 0) {
    let seed = 659;
    const next = () => {
      seed = (seed * 48271) % 2147483647;
      return events[seed % events.length] ?? "prepare";
    };
    for (let i = 0; i < 32; i++) {
      yield Array.from({ length: 12 }, next);
    }
  }
}

const runTrace = async (w: World, gate: ReturnType<typeof observe>, trace: Step[]) => {
  let signed = 0;
  let pending: Awaited<ReturnType<typeof w.provider.transfer.toSpot>> | undefined;
  let live = false;
  let changed = false;
  const step = async (event: Step) => {
    if (event === "prepare") {
      pending = await w.provider.transfer.toSpot(w.group, "1");
      changed = false;
      live = true;
    } else if (event === "lock") {
      w.requests.lock();
      await w.requests.init();
      live = false;
    } else if (event === "switch") {
      w.requests.invalidateAll();
      live = false;
    } else if (event === "alter" && live) {
      gate.alter();
      changed = true;
    } else if (event === "review" && live && pending) {
      expect(reviewed(w, pending.requestId).hyperliquid).toMatchObject({
        kind: "usd-class-transfer",
        toPerp: false,
        amount: "1",
      });
    } else if (event === "approve" && pending) {
      if (live && !changed) {
        await w.approve(pending.requestId);
        await expect(pending.outcome).resolves.toStrictEqual({ kind: "ok" });
        signed += 1;
      } else {
        await expect(w.approve(pending.requestId)).rejects.toThrow(
          /changed|not awaiting approval|unknown request/,
        );
      }
      live = false;
    }
  };
  for (const event of trace) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- model each ordered transition.
    await step(event);
  }
  w.requests.invalidateAll();
  return signed;
};

it("only signs a live unchanged review once across lock, reopen and group switch", async () => {
  let sequence = 0;
  const w = await world(0, {
    timers: manualTimer(NOW),
    random: (size) => {
      const bytes = new Uint8Array(size);
      sequence += 1;
      bytes[0] = sequence;
      bytes[1] = Math.floor(sequence / 256);
      return bytes;
    },
  });
  const gate = observe(w);
  // Exhaust the controller state space with a counting signer. The venue controls below use
  // real kernel signatures; neither path substitutes the decoder.
  const account = await w.signers.apis.account({
    ...w.group,
    template: "evm.bip44",
    network: "eip155:421614",
  });
  vi.spyOn(w.signers.apis, "account").mockResolvedValue(account);
  gate.sign.mockResolvedValue({ kind: "evm.typed-data", signature: new Uint8Array(65) });
  let signed = 0;
  for (const trace of traces()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- traces share one kernel.
    signed += await runTrace(w, gate, trace);
    expect(gate.sign).toHaveBeenCalledTimes(signed);
    expect(w.posted.filter((row) => row.endpoint === "exchange")).toHaveLength(signed);
  }
  await w.destroy();
}, 60_000);

it("drops a changed or invalidated approval before a signature escapes", async () => {
  const w = await world(2, { timers: manualTimer(NOW) });
  const sign = w.signers.apis.sign.bind(w.signers.apis);
  const gate = observe(w);
  const transfer = async () => w.provider.transfer.toSpot(w.group, "1");
  await gate.switchDuring(transfer);
  const pending = await transfer();
  const signing = w.approve(pending.requestId);
  w.requests.invalidateAll();
  await expect(signing).rejects.toMatchObject({ stage: "invalidated", signed: false });
  await expect(pending.outcome).rejects.toMatchObject({ category: "approval-rejected" });
  expect(gate.sign).not.toHaveBeenCalled();

  const expiring = await transfer();
  const expiringRequest = w.requests.getState().requests[expiring.requestId];
  expect.assert(expiringRequest);
  w.timers.time = expiringRequest.expiresAt;
  await expect(w.approve(expiring.requestId)).rejects.toThrow(/expired/);
  await expect(expiring.outcome).rejects.toMatchObject({ category: "approval-rejected" });
  expect(gate.sign).not.toHaveBeenCalled();

  const inFlight = await transfer();
  gate.sign.mockImplementationOnce(async (args) => {
    const result = await sign(args);
    gate.alter();
    return result;
  });
  await expect(w.approve(inFlight.requestId)).rejects.toMatchObject({ code: "invalid-input" });
  await expect(inFlight.outcome).rejects.toMatchObject({ category: "approval-rejected" });

  vi.spyOn(w.requests, "outcome").mockResolvedValueOnce({
    kind: "evm.personal-message",
    signature: new Uint8Array(65),
  });
  const wrongResult = await transfer();
  await expect(wrongResult.outcome).rejects.toMatchObject({ category: "unavailable" });
  w.requests.reject(wrongResult.requestId);
  expect(w.posted.filter((row) => row.endpoint === "exchange")).toHaveLength(0);
  w.requests.lock();
  await expect(transfer()).rejects.toMatchObject({ category: "unlock-required" });
  await w.wallet.vault.lock();
  await until(() => w.apps.getState().locked);
  await expect(transfer()).rejects.toMatchObject({ category: "unlock-required" });
  await w.destroy();
});

it("checks only app requests, before any publication, timer or settlement", async () => {
  const timers = manualTimer(NOW);
  const setTimer = vi.fn(timers.setTimer);
  const w = await world(0, { timers, requestOptions: () => ({ setTimer }) });
  const account = { ...w.group, kind: "hd", template: "evm.bip44" } as const;
  const network = "eip155:421614";
  const vector = hlVectors.userSigned.find((v) => v.name === "withdraw3 testnet");
  expect.assert(vector);
  const input: RequestInput = {
    method: "evm-sign",
    account,
    network,
    request: {
      kind: "evm.typed-data",
      account,
      network,
      typedData: JSON.stringify(vector.typedData),
    },
  };
  const check = vi.fn((request: PendingRequest) => {
    throw new Error(`declined ${request.method}`);
  });
  await expect(w.requests.prepare(input, undefined, check)).rejects.toThrow(/only an app/);
  expect(check).not.toHaveBeenCalled();
  const release = vi.fn();
  const build = w.transactions.prepareDapp.bind(w.transactions);
  vi.spyOn(w.transactions, "prepareDapp").mockImplementationOnce(async (...args) => ({
    ...(await build(...args)),
    release,
  }));
  const app = { kind: "app", id: "example" } as const;
  await expect(w.requests.prepare(input, app, check)).rejects.toThrow("declined evm-sign");
  const rejected = check.mock.calls[0]?.[0];
  expect.assert(rejected);
  expect(rejected.origin).toStrictEqual(app);
  expect(rejected.appTypedData?.source).toBe(JSON.stringify(vector.typedData));
  expect(release).toHaveBeenCalledTimes(1);
  await expect(w.requests.outcome(rejected.id)).rejects.toThrow(/unknown request/);
  await expect(
    w.requests.prepare(input, app, () => w.requests.invalidateAll()),
  ).rejects.toMatchObject({ stage: "invalidated" });
  expect(setTimer).not.toHaveBeenCalled();
  expect(w.requests.getState().requests).toStrictEqual({});

  // A host can switch groups synchronously on the very first notification.
  const outcomes: Array<ReturnType<typeof w.requests.outcome>> = [];
  const stop = w.requests.store.subscribe(({ requests }) => {
    stop();
    const [request] = Object.values(requests);
    expect.assert(request);
    expect(request).not.toHaveProperty("appTypedData");
    outcomes.push(w.requests.outcome(request.id));
    w.requests.invalidateAll();
  });
  await w.requests.prepare(input, app, () => undefined);
  await expect(outcomes[0]).rejects.toMatchObject({ stage: "invalidated", signed: false });
  await w.destroy();
});

const owner = mnemonicToAccount(MNEMONIC).address;
const deposit = derivePolymarketWallets(owner).beacon;
const deployed = (address: string) => address.toLowerCase() === deposit.toLowerCase();
const holdApproval = () => {
  let notify: (published: { id: string; release: () => void }) => void;
  const published = new Promise<{ id: string; release: () => void }>((resolve) => {
    notify = resolve;
  });
  const wrapRequests = (requests: World["requests"]): apps.CreateAppsOptions["requests"] => ({
    checkpoint: requests.checkpoint,
    prepare: async (...args) => {
      const pending = await requests.prepare(...args);
      await new Promise<void>((resolve) => notify({ id: pending.id, release: resolve }));
      return pending;
    },
    outcome: async (id) => requests.outcome(id),
    reject: (id) => requests.reject(id),
  });
  return { published, wrapRequests };
};

const pmWorld = async (blind: boolean, held?: ReturnType<typeof holdApproval>) => {
  const probes: { time?: () => Promise<void>; deployment?: () => void } = {};
  const posts: string[] = [];
  const order = { id: "", body: "" };
  const w = await world(0, {
    hyperliquid: false,
    timers: manualTimer(NOW),
    ...(held === undefined ? {} : { wrapRequests: held.wrapRequests }),
    requestOptions: () => ({ blindSigning: () => blind }),
    polyCode: pmChainCode(deployed, owner),
    polymarket: {
      builder: { sign: async () => Promise.reject(new Error("unexpected submission")) },
    },
    fetch: async (input, init) => {
      await Promise.resolve();
      const url = new URL(input instanceof Request ? input.url : input);
      if (init?.method === "POST") {
        posts.push(url.pathname);
      }
      switch (url.pathname) {
        case "/v1/eligibility":
          return Response.json({ country: "US", region: null, apps: { polymarket: "available" } });
        case "/time":
          await probes.time?.();
          return Response.json(NOW / 1000);
        case "/book":
          return Response.json({
            market: `0x${"ab".repeat(32)}`,
            asset_id: "1",
            timestamp: "1700000000",
            hash: "0x00",
            bids: [{ price: "0.5", size: "100" }],
            asks: [{ price: "0.55", size: "100" }],
            min_order_size: "1",
            tick_size: "0.01",
            neg_risk: false,
          });
        case "/order":
          order.body = String(init?.body);
          return Response.json({ success: true, status: "live", orderID: order.id });
        case "/deployed":
          probes.deployment?.();
          return Response.json({ deployed: deployed(url.searchParams.get("address") ?? "") });
        case "/v2/approvals":
          return Response.json({
            data: {
              address: deposit,
              chain_id: 137,
              checked_at: "2026-11-21T00:00:00Z",
              contracts: [],
            },
          });
        default:
          throw new Error("unexpected Polymarket request");
      }
    },
  });
  w.poly.call = (_to, data) => (data.startsWith("0x70a08231") ? `0x${"f".repeat(64)}` : undefined);
  const seedCredentials = async () =>
    w.credentials.put(w.group, {
      owner,
      apiKey: "00000000-0000-0000-0000-000000000000",
      secret: btoa("0".repeat(32)),
      passphrase: "fixture",
    });
  const { pm } = w;
  expect.assert(pm);
  return { w, pm, posts, order, seedCredentials, probes, gate: observe(w) };
};

it("distinguishes offline signing verification from a failed account read", async () => {
  const { w, pm, probes, posts, gate } = await pmWorld(true);
  try {
    probes.deployment = () => {
      throw new TypeError("offline");
    };
    await expect(pm.fund.withdraw(w.group, { amount: 1n })).rejects.toMatchObject({
      category: "unavailable",
    });
    await expect(pm.account.locate(w.group)).rejects.toMatchObject({ category: "network" });
    expect(gate.sign).not.toHaveBeenCalled();
    expect(w.requests.getState().requests).toStrictEqual({});
    expect(posts).toStrictEqual([]);
    delete probes.deployment;
    await expect(pm.account.locate(w.group)).resolves.toMatchObject({
      deployed: true,
      wallet: deposit,
    });
  } finally {
    await w.destroy();
  }
});

const cancelAt = (
  phase: "time" | "build" | "publish",
  { w, probes }: Awaited<ReturnType<typeof pmWorld>>,
) => {
  const cancel = async () => w.apps.cancel(w.group, "polymarket");
  if (phase === "time") {
    probes.time = cancel;
  } else if (phase === "build") {
    const build = w.transactions.prepareDapp.bind(w.transactions);
    vi.spyOn(w.transactions, "prepareDapp").mockImplementationOnce(async (...args) => {
      await cancel();
      return build(...args);
    });
  } else {
    const prepare = w.requests.prepare.bind(w.requests);
    vi.spyOn(w.requests, "prepare").mockImplementationOnce(async (...args) => {
      const pending = await prepare(...args);
      await cancel();
      return pending;
    });
  }
};

it("rejects an agent approval while the adapter holds the published id", async () => {
  const held = holdApproval();
  const w = await world(6, { wrapRequests: held.wrapRequests });
  try {
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const ended = w.apps.enable(w.group, "hyperliquid", HL_ENABLE).catch((error: unknown) => error);
    const { id, release } = await held.published;
    try {
      await w.apps.cancel(w.group, "hyperliquid");
      expect(w.requests.getState().requests[id]?.stage).toBe("rejected");
    } finally {
      release();
    }
    await expect(ended).resolves.toMatchObject({ stage: "invalidated", signed: false });
    expect(w.state()?.status).toBe("disabled");
  } finally {
    await w.destroy();
  }
});

it("cancels an agent approval while the request is being constructed", async () => {
  const w = await world(5);
  try {
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    const build = w.transactions.prepareDapp.bind(w.transactions);
    vi.spyOn(w.transactions, "prepareDapp").mockImplementationOnce(async (...args) => {
      await w.apps.cancel(w.group, "hyperliquid");
      return build(...args);
    });
    const gate = observe(w);
    const before = w.requests.getState();
    await expect(w.apps.enable(w.group, "hyperliquid", HL_ENABLE)).rejects.toMatchObject({
      stage: "invalidated",
      signed: false,
    });
    expect(w.requests.getState()).toBe(before);
    expect(w.state()?.status).toBe("disabled");
    expect(gate.sign).not.toHaveBeenCalled();
  } finally {
    await w.destroy();
  }
});

describe.each([
  { seeded: false, status: "disabled" },
  { seeded: true, status: "enabling" },
])("cancel setup (credentials: $seeded)", ({ seeded, status }) => {
  const setup = async ({ w, seedCredentials }: Awaited<ReturnType<typeof pmWorld>>) => {
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    if (seeded) {
      await seedCredentials();
    }
    return async () => w.apps.enable(w.group, "polymarket");
  };

  it("rejects the published request before the adapter returns", async () => {
    const held = holdApproval();
    const fixture = await pmWorld(true, held);
    const { w, posts, gate } = fixture;
    try {
      const enable = await setup(fixture);
      const ended = enable().catch((error: unknown) => error);
      const { id, release } = await held.published;
      try {
        expect(w.requests.getState().requests[id]?.stage).toBe("awaiting-approval");
        expect(w.pmState()?.requestId).toBeUndefined();
        await w.apps.cancel(w.group, "polymarket");
        expect(w.requests.getState().requests[id]?.stage).toBe("rejected");
        await expect(w.approve(id)).rejects.toThrow(/not awaiting approval/);
      } finally {
        release();
      }
      await expect(ended).resolves.toMatchObject({ stage: "invalidated", signed: false });
      expect(w.pmState()?.status).toBe(status);
      expect(w.pmState()?.requestId).toBeUndefined();
      expect(gate.sign).not.toHaveBeenCalled();
      expect(posts).toStrictEqual([]);
    } finally {
      await w.destroy();
    }
  });

  it("clears the claimed request when cancelling a visible approval", async () => {
    const fixture = await pmWorld(true);
    const { w, posts, gate } = fixture;
    try {
      const enable = await setup(fixture);
      const ended = enable().catch((error: unknown) => error);
      await until(() => w.pmState()?.requestId !== undefined);
      await w.apps.cancel(w.group, "polymarket");
      await expect(ended).resolves.toMatchObject({ category: "approval-rejected" });
      expect(w.pmState()?.requestId).toBeUndefined();
      expect(w.pmState()?.status).toBe(status);
      expect(gate.sign).not.toHaveBeenCalled();
      expect(posts).toStrictEqual([]);
      await gate.reviewAndReject(enable);
    } finally {
      await w.destroy();
    }
  });

  it.each([
    { phase: "time", stages: [] },
    { phase: "build", stages: [] },
    { phase: "publish", stages: ["rejected"] },
  ] as const)(
    "leaves no approvable request after cancellation during $phase",
    async ({ phase, stages }) => {
      const fixture = await pmWorld(true);
      const { w, posts, gate } = fixture;
      try {
        const enable = await setup(fixture);
        cancelAt(phase, fixture);
        await expect(enable()).rejects.toMatchObject({ stage: "invalidated", signed: false });
        expect(Object.values(w.requests.getState().requests).map((r) => r.stage)).toStrictEqual(
          stages,
        );
        expect(w.pmState()?.status).toBe(status);
        expect(w.pmState()?.requestId).toBeUndefined();
        expect(gate.sign).not.toHaveBeenCalled();
        expect(posts).toStrictEqual([]);
        delete fixture.probes.time;
        await gate.reviewAndReject(enable);
      } finally {
        await w.destroy();
      }
    },
  );
});

const amoy = replace(/"chainId":137/g, '"chainId":80002', "eip155:80002");
const wrongVersion = replace('"version":"1"', '"version":"2"');
const wrongWallet = replace(new RegExp(deposit, "gi"), OTHER);

describe.each([false, true])("protected requests (blind signing: %s)", (blind) => {
  it("refuses a different exchange or nested order before signing", async () => {
    const { w, pm, posts, order, seedCredentials, gate } = await pmWorld(blind);
    await seedCredentials();
    const params = {
      kind: "limit",
      assetId: "1",
      side: "SELL",
      price: "0.55",
      size: "10",
      orderType: "GTC",
      postOnly: false,
    } as const;
    const place = async () => pm.trade.place(w.group, params);
    const expected = pmVectors.cases.find((v) => v.name === "deposit-wallet buy (POLY_1271)");
    const alternate = pmVectors.cases.find((v) => v.name === "Neg Risk CTF Exchange buy (EOA)");
    const contract = expected?.typedData.domain.verifyingContract;
    const otherExchange = alternate?.typedData.domain.verifyingContract;
    expect.assert(contract);
    expect.assert(otherExchange);
    await gate.refuse(place, [
      replace(new RegExp(contract, "i"), otherExchange),
      replace(new RegExp(contract, "i"), OTHER),
      replace("Polymarket CTF Exchange", "Other"),
      replace('"domain":{', `"domain":{"salt":"0x${"00".repeat(32)}",`),
      replace('"version":"2"', '"version":"3"'),
      replace("DepositWallet", "Other"),
      wrongVersion,
      amoy,
      wrongWallet,
      otherGroup,
      replace(/"maker":"0x[\da-f]+"/i, `"maker":"${OTHER}"`),
      replace('"signatureType":3', '"signatureType":2'),
      replace(/"salt":"\d+"/, '"salt":"1"'),
      replace('"makerAmount":"10000000"', '"makerAmount":"20000000"'),
    ]);
    await gate.switchDuring(place);
    const stale = await place();
    const message = reviewed(w, stale.requestId);
    expect(message.domain).toStrictEqual(expected?.typedData.domain);
    expect(message.polymarket).toMatchObject({
      kind: "order",
      wallet: "deposit-wallet",
      maker: deposit,
      signer: deposit,
      side: "sell",
    });
    gate.alter();
    await expect(w.approve(stale.requestId)).rejects.toMatchObject({ code: "invalid-input" });
    await expect(stale.outcome).rejects.toMatchObject({ category: "approval-rejected" });
    expect(gate.sign).not.toHaveBeenCalled();
    expect(posts).toStrictEqual([]);
    const valid = await place();
    order.id = valid.orderId;
    Object.assign(params, { postOnly: true, size: "99" });
    await w.approve(valid.requestId);
    await expect(valid.outcome).resolves.toMatchObject({ kind: "resting", orderId: order.id });
    expect(gate.sign).toHaveBeenCalledTimes(1);
    expect(posts).toStrictEqual(["/order"]);
    expect(JSON.parse(order.body)).toMatchObject({
      postOnly: false,
      order: { makerAmount: "10000000" },
    });
    await w.destroy();
  });

  it("binds authentication and batches to their selected wallet", async () => {
    const { w, pm, posts, seedCredentials, gate } = await pmWorld(blind);
    await w.apps.acknowledgeTerms(w.group, "polymarket");
    const enable = async () => w.apps.enable(w.group, "polymarket");
    await gate.switchDuring(enable);
    const auth = await gate.reviewAndReject(enable);
    const authVector = pmVectors.cases.find((v) => v.name === "ClobAuth (Amoy)");
    expect.assert(authVector);
    expect(auth.domain).toStrictEqual({ ...authVector.typedData.domain, chainId: 137 });
    expect(auth.polymarket).toMatchObject({ kind: "auth", address: owner });
    await gate.refuse(enable, [
      replace(/"address":"0x[\da-f]+"/i, `"address":"${OTHER}"`),
      replace("ClobAuthDomain", "Other"),
      replace('"domain":{', `"domain":{"verifyingContract":"${OTHER}",`),
      wrongVersion,
      amoy,
      otherGroup,
      replace('"nonce":0', '"nonce":1'),
    ]);
    await seedCredentials();
    await gate.switchDuring(enable);
    const batch = await gate.reviewAndReject(enable);
    const batchVector = pmVectors.cases.find((v) => v.name.startsWith("batch: pUSD"));
    expect.assert(batchVector);
    expect(batch.domain).toStrictEqual({
      ...batchVector.typedData.domain,
      verifyingContract: deposit,
    });
    expect(batch.polymarket).toMatchObject({
      kind: "batch",
      wallet: deposit,
      calls: expect.any(Array),
    });
    expect(batch.data["calls"]).toHaveLength(8);
    await gate.refuse(enable, [
      wrongWallet,
      otherGroup,
      replace("DepositWallet", "Other"),
      wrongVersion,
      amoy,
      replace(/"data":"0x[\da-f]+"/i, '"data":"0xdeadbeef"'),
      replace(/095ea7b3[\da-f]{64}/i, `095ea7b3${"0".repeat(24)}${OTHER.slice(2)}`),
      replace(/"calls":\[(\{[^}]+\})/, '"calls":[$1,$1'),
      replace('"nonce":0', '"nonce":1'),
    ]);
    const withdraw = async () => pm.fund.withdraw(w.group, { amount: 1n });
    await gate.switchDuring(withdraw);
    await gate.refuse(withdraw, [wrongWallet]);
    const located = await pm.account.locate(w.group);
    expect(Reflect.set(located, "wallet", OTHER)).toBe(false);
    w.poly.code = () => {
      throw new Error("offline");
    };
    await expect(
      pm.fund.withdraw({ ...w.group, groupIndex: 1 }, { amount: 1n }),
    ).rejects.toMatchObject({ category: "unavailable" });
    expect(gate.sign).not.toHaveBeenCalled();
    expect(posts).toStrictEqual([]);
    await w.destroy();
  });

  it("refuses unlisted trading domains regardless of blind signing", async () => {
    const w = await world(0, {
      timers: manualTimer(NOW),
      requestOptions: () => ({ blindSigning: () => blind }),
    });
    const gate = observe(w);
    const withdraw = async () =>
      w.provider.transfer.withdraw(w.group, { destination: OTHER, amount: "25" });
    const vector = hlVectors.userSigned.find((v) => v.name === "withdraw3 testnet");
    expect.assert(vector);
    const pending = await withdraw();
    const message = reviewed(w, pending.requestId);
    expect(message.domain).toStrictEqual(vector.typedData.domain);
    expect(message.hyperliquid).toMatchObject({ kind: "withdraw", chain: "Testnet", amount: "25" });
    gate.alter();
    await expect(w.approve(pending.requestId)).rejects.toMatchObject({ code: "invalid-input" });
    await expect(pending.outcome).rejects.toMatchObject({ category: "approval-rejected" });
    await expect(w.approve(pending.requestId)).rejects.toThrow(/not awaiting approval/);
    await expect(
      w.provider.transfer.withdraw(w.group, { destination: OTHER, amount: "1e5" }),
    ).rejects.toMatchObject({ category: "invalid-input" });
    await gate.refuse(withdraw, [
      replace("HyperliquidSignTransaction", "AnotherVenue"),
      replace('"domain":{', `"domain":{"salt":"0x${"00".repeat(32)}",`),
      replace('"version":"1"', '"version":"2"'),
      replace("421614", "42161"),
      replace("421614", "42161", "eip155:42161"),
      replace(vector.typedData.domain.verifyingContract, OTHER),
      replace(/:Withdraw/g, ":UsdSend"),
      replace(/:Withdraw/g, ":Unknown"),
      replace("Testnet", "Mainnet"),
      replace('"25"', '"26"'),
      otherGroup,
      (input) => otherGroup(input, true),
    ]);
    expect(gate.sign).not.toHaveBeenCalled();
    expect(w.posted.filter((row) => row.endpoint === "exchange")).toHaveLength(0);
    // The worker validates the new agent's expiry against its own wall clock.
    w.timers.time = Date.now();
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
    await gate.switchDuring(async () => w.apps.enable(w.group, "hyperliquid", HL_ENABLE));
    const enabling = w.apps.enable(w.group, "hyperliquid", HL_ENABLE);
    await until(() => w.state()?.requestId !== undefined);
    const id = w.state()?.requestId;
    expect.assert(id);
    expect(reviewed(w, id).hyperliquid).toMatchObject({ kind: "approve-agent", chain: "Testnet" });
    await w.approve(id);
    await enabling;
    expect(gate.sign).toHaveBeenCalledTimes(1);
    expect(w.posted.filter((row) => row.endpoint === "exchange")).toHaveLength(1);
    await w.destroy();
  });
});

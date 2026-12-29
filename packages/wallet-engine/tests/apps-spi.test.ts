/**
 * The provider SPI, verified independently of check-boundaries.ts: providers under
 * `src/apps/<app>/` may reach the engine only through `src/apps/spi.ts`, the core files never name
 * an app, nothing outside a provider dir imports into it, and every runtime value the SPI
 * re-exports is public API — `createAppSocketCore` is the one in-tree exception (see spi.ts).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vite-plus/test";

import hlVectors from "../../../vectors/chains/hyperliquid.json" with { type: "json" };
import * as apps from "../src/apps/index.ts";
import * as spi from "../src/apps/spi.ts";
import * as main from "../src/index.ts";
import type { PendingRequest, RequestInput } from "../src/requests/controller.ts";
import { HL_ENABLE, manualTimer, until, world } from "./apps-helpers.ts";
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

const otherGroup: Substitution = (input) => {
  if (
    input.method !== "evm-sign" ||
    input.request.kind !== "evm.typed-data" ||
    input.account.kind !== "hd"
  ) {
    throw new Error("expected an HD typed request");
  }
  const account = { ...input.account, groupIndex: 1 };
  return { ...input, account, request: { ...input.request, account } };
};

const observe = (w: World) => {
  const prepare = w.requests.prepare.bind(w.requests);
  const sign = vi.spyOn(w.signers.apis, "sign");
  let current: RequestInput;
  let change: Substitution = (input) => input;
  w.requests.prepare = async (input, ...rest) => {
    current = change(input);
    return prepare(current, ...rest);
  };
  return {
    sign,
    substitute: (next: Substitution) => {
      change = next;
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
    if (event === "prepare" && !live) {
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
  let signed = 0;
  for (const trace of traces()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- traces share one kernel.
    signed += await runTrace(w, gate, trace);
    expect(gate.sign).toHaveBeenCalledTimes(signed);
    expect(w.posted.filter((row) => row.endpoint === "exchange")).toHaveLength(signed);
  }
  await w.destroy();
}, 60_000);

describe.each([false, true])("protected requests (blind signing: %s)", (blind) => {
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
    const before = w.requests.getState();
    const changes = [
      replace("HyperliquidSignTransaction", "AnotherVenue"),
      replace('"version":"1"', '"version":"2"'),
      replace("421614", "42161"),
      replace("421614", "42161", "eip155:42161"),
      replace(vector.typedData.domain.verifyingContract, OTHER),
      replace(/:Withdraw/g, ":UsdSend"),
      replace(/:Withdraw/g, ":Unknown"),
      replace("Testnet", "Mainnet"),
      replace('"25"', '"26"'),
      otherGroup,
    ];
    for (const change of changes) {
      gate.substitute(change);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one substitution per preparation.
      await expect(withdraw()).rejects.toMatchObject({ category: "invalid-input" });
    }
    expect(w.requests.getState()).toBe(before);
    expect(gate.sign).not.toHaveBeenCalled();
    expect(w.posted.filter((row) => row.endpoint === "exchange")).toHaveLength(0);
    gate.substitute((input) => input);
    // The worker validates the new agent's expiry against its own wall clock.
    w.timers.time = Date.now();
    await w.apps.acknowledgeTerms(w.group, "hyperliquid");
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

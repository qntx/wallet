import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { formatUnits } from "viem";
import { expect, it } from "vite-plus/test";

import { formatDecimal } from "../src/decimal.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = readFileSync(join(root, "scripts/size-check.ts"), "utf8");
const entry = script.slice(
  script.indexOf('name: "apps-hyperliquid"'),
  script.indexOf('name: "apps-polymarket"'),
);
const external = ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"];
const APPROVED_MARKERS = [
  "polymarket.com",
  "@qntx/fiat24",
  "api.fiat24",
  "zod",
  "valibot",
  "valierror",
] as const;
const SCHEMA_MARKERS = ["zod", "valibot", "valierror"] as const;
const FORBIDDEN_HYPERLIQUID_DEP =
  /(?:^|\/)node_modules\/(?:zod|valibot|viem|@nktkas\/hyperliquid\/(?:esm\/)?api)\//;

type BundleResult = {
  readonly text: string;
  readonly modules: string[];
  readonly entryModules: string[];
  readonly imports: string[];
  readonly gzip: number;
  readonly entryGzip: number;
};

/** New submodules that must stay out of the static entry graph and load lazily. */
const LAZY_SUBMODULES: ReadonlyArray<string> = [
  "src/apps/hyperliquid/domain.ts",
  "src/apps/hyperliquid/agent-180d.ts",
  "src/apps/hyperliquid/recovery.ts",
  "src/apps/hyperliquid/limits.ts",
  "src/apps/hyperliquid/funding.ts",
];

/**
 * Dependency check over the Bun module graph: rejects `zod`, `valibot`, `viem`, and any runtime
 * import of the Hyperliquid SDK request/subscription/exchange API, naming every offending module
 * path in the error.
 */
function assertHyperliquidEntryDeps(modules: ReadonlyArray<string>): void {
  const offending = modules.filter((name) => FORBIDDEN_HYPERLIQUID_DEP.test(name));
  if (offending.length > 0) {
    throw new Error(`apps-hyperliquid bundles forbidden module(s): ${offending.join(", ")}`);
  }
}

/** Lazy-isolation check over a core entry's Bun module graph and minified output. */
function assertCoreEntryFreeOfHyperliquid(name: string, result: BundleResult): void {
  const offending = result.modules.filter((mod) => mod.includes("/apps/hyperliquid/"));
  if (offending.length > 0) {
    throw new Error(`${name} bundles Hyperliquid module(s): ${offending.join(", ")}`);
  }
  const marker = /@nktkas\/hyperliquid|api\.hyperliquid/i.exec(result.text)?.[0];
  if (marker !== undefined) {
    throw new Error(`${name} contains Hyperliquid marker: ${marker}`);
  }
}

/**
 * Bundle one or more synthetic TypeScript sources with Bun (`metafile: true`) inside a temporary
 * directory under `packages/wallet-engine` so package resolution matches `src/` exactly.
 */
function bundleSources(
  specs: ReadonlyArray<{
    readonly code: string;
    readonly packages?: true | string[];
    readonly splitting?: boolean;
  }>,
): BundleResult[] {
  const dir = mkdtempSync(join(root, ".budget-probe-"));
  try {
    const jobs = specs.map(({ code, packages = external, splitting }, index) => {
      const file = join(dir, `entry-${index}.ts`);
      writeFileSync(file, code);
      return {
        entrypoints: [file],
        target: "browser",
        format: "esm",
        minify: true,
        metafile: true,
        ...(splitting === undefined ? {} : { splitting }),
        ...(packages === true ? { packages: "external" } : { external: packages }),
      };
    });
    const output = execFileSync(
      "bun",
      [
        "-e",
        `
      import { gzipSync } from "node:zlib";
      const scanner = new Bun.Transpiler({ loader: "js" });
      const results = [];
      for (const options of ${JSON.stringify(jobs)}) {
        const result = await Bun.build(options);
        if (!result.success) throw new AggregateError(result.logs);
        const texts = await Promise.all(result.outputs.map((o) => o.text()));
        const entryOut = result.outputs.find((o) => o.kind === "entry-point") ?? result.outputs[0];
        const entryText = await entryOut.text();
        const outputs = Object.values(result.metafile.outputs);
        const entryMeta = outputs.find((o) => o.entryPoint !== undefined) ?? outputs[0];
        const modules = outputs.flatMap((o) => Object.keys(o.inputs));
        const entryModules = Object.keys(entryMeta.inputs);
        const imports = texts.flatMap((text) => scanner.scanImports(text).map((i) => i.path));
        const text = texts.join("\\n");
        results.push({
          text,
          modules,
          entryModules,
          imports,
          gzip: gzipSync(Buffer.from(text)).length,
          entryGzip: gzipSync(Buffer.from(entryText)).length,
        });
      }
      console.log(JSON.stringify(results));
    `,
      ],
      { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(output) as BundleResult[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const at = (results: ReadonlyArray<BundleResult>, index: number): BundleResult => {
  const result = results[index];
  if (result === undefined) {
    throw new Error(`missing bundle result at ${index}`);
  }
  return result;
};

const captureDepError = (modules: ReadonlyArray<string>): string => {
  try {
    assertHyperliquidEntryDeps(modules);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const resolveValibotEntry = (): string =>
  execFileSync(
    "bun",
    [
      "-e",
      'import { dirname } from "node:path"; console.log(Bun.resolveSync("valibot", dirname(Bun.resolveSync("@nktkas/hyperliquid", process.cwd()))));',
    ],
    { cwd: root, encoding: "utf8" },
  ).trim();

// @spec WE-HL-BUDGET
it("keeps_entry_within_headroom_budget", () => {
  const code = `export * from ${JSON.stringify(join(root, "src/apps/hyperliquid/index.ts"))};\n`;
  const results = bundleSources([
    { code, splitting: true },
    { code, splitting: false },
  ]);
  const split = at(results, 0);
  const flat = at(results, 1);
  expect(entry).toContain("budget: 25 * 1024,");
  expect(entry).toContain("entryBudget: 15_800,");
  expect(entry).toContain(
    `forbidden: [${APPROVED_MARKERS.map((marker) => `"${marker}"`).join(", ")}],`,
  );
  const folded = flat.text.toLowerCase();
  for (const marker of SCHEMA_MARKERS) {
    expect(folded).not.toContain(marker);
  }
  expect(() => assertHyperliquidEntryDeps(split.modules)).not.toThrow();
  expect(() => assertHyperliquidEntryDeps(flat.modules)).not.toThrow();
  for (const sub of LAZY_SUBMODULES) {
    expect(split.entryModules).not.toContain(sub);
    expect(split.modules).toContain(sub);
  }
  expect(split.entryGzip).toBeLessThanOrEqual(15800);
  expect(flat.gzip).toBeLessThanOrEqual(25 * 1024);
});

it("rejects injected zod, valibot, viem, and Hyperliquid SDK request API imports with the offending module path", () => {
  const hlEntry = JSON.stringify(join(root, "src/apps/hyperliquid/index.ts"));
  const valibotEntry = JSON.stringify(resolveValibotEntry());
  const injected: ReadonlyArray<{
    readonly code: string;
    readonly expectedPaths: ReadonlyArray<RegExp>;
    readonly expectSchemaMarker: boolean;
  }> = [
    {
      code: `export * from ${hlEntry};\nimport { z } from "zod";\nexport const __probe = z.string();\n`,
      expectedPaths: [/node_modules\/zod\//],
      expectSchemaMarker: true,
    },
    {
      code: `export * from ${hlEntry};\nimport * as z from "zod/mini";\nexport const __probe = z.string();\n`,
      expectedPaths: [/node_modules\/zod\//],
      expectSchemaMarker: true,
    },
    {
      code: `export * from ${hlEntry};\nimport * as v from ${valibotEntry};\nexport const __probe = v.string();\n`,
      expectedPaths: [/node_modules\/valibot\//],
      expectSchemaMarker: true,
    },
    {
      code: `export * from ${hlEntry};\nimport { formatUnits } from "viem";\nexport const __probe = formatUnits(1n, 6);\n`,
      expectedPaths: [/node_modules\/viem\//],
      expectSchemaMarker: false,
    },
    {
      code: `export * from ${hlEntry};\nimport { allMids } from "@nktkas/hyperliquid/api/info";\nexport const __probe = allMids;\n`,
      expectedPaths: [
        /node_modules\/@nktkas\/hyperliquid\/esm\/api\/info\//,
        /node_modules\/valibot\//,
      ],
      expectSchemaMarker: true,
    },
    {
      code: `export * from ${hlEntry};\nimport { l2Book } from "@nktkas/hyperliquid/api/subscription";\nexport const __probe = l2Book;\n`,
      expectedPaths: [
        /node_modules\/@nktkas\/hyperliquid\/esm\/api\/subscription\//,
        /node_modules\/valibot\//,
      ],
      expectSchemaMarker: true,
    },
    {
      code: `export * from ${hlEntry};\nimport { ApproveAgentTypes } from "@nktkas/hyperliquid/api/exchange";\nexport const __probe = ApproveAgentTypes;\n`,
      expectedPaths: [/node_modules\/@nktkas\/hyperliquid\/esm\/api\/exchange\//],
      expectSchemaMarker: false,
    },
    {
      code: `export * from ${hlEntry};\nimport { InfoClient } from "@nktkas/hyperliquid";\nexport const __probe = InfoClient;\n`,
      expectedPaths: [/node_modules\/@nktkas\/hyperliquid\/esm\/api\//, /node_modules\/valibot\//],
      expectSchemaMarker: true,
    },
  ];
  const controls: ReadonlyArray<{ readonly code: string }> = [
    {
      code: `export * from ${hlEntry};\nimport { TransportError } from "@nktkas/hyperliquid";\nexport const __probe = TransportError;\n`,
    },
    {
      code: `export * from ${hlEntry};\nimport type { AllMidsResponse } from "@nktkas/hyperliquid/api/info";\nimport type { PublicClient } from "viem";\nexport const __probe: [AllMidsResponse?, PublicClient?] = [];\n`,
    },
  ];

  const results = bundleSources([...injected, ...controls]);
  for (const [index, spec] of injected.entries()) {
    const result = at(results, index);
    const message = captureDepError(result.modules);
    expect(message).not.toBe("");
    for (const pattern of spec.expectedPaths) {
      expect(message).toMatch(pattern);
    }
    const folded = result.text.toLowerCase();
    expect(SCHEMA_MARKERS.some((marker) => folded.includes(marker))).toBe(spec.expectSchemaMarker);
  }
  for (const result of results.slice(injected.length)) {
    expect(() => assertHyperliquidEntryDeps(result.modules)).not.toThrow();
  }
});

it("preserves lazy isolation and counts the full hyperliquid entry closure", () => {
  const indexPath = JSON.stringify(join(root, "src/index.ts"));
  const appsPath = JSON.stringify(join(root, "src/apps/index.ts"));
  const hlPath = JSON.stringify(join(root, "src/apps/hyperliquid/index.ts"));
  const results = bundleSources([
    { code: `export * from ${indexPath};\n`, packages: true },
    { code: `export * from ${appsPath};\n` },
    { code: `export * from ${indexPath};\nexport * as __hl from ${hlPath};\n`, packages: true },
    { code: `export * from ${appsPath};\nexport * as __hl from ${hlPath};\n` },
    { code: `export * from ${hlPath};\n` },
  ]);
  const indexBundle = at(results, 0);
  const appsBundle = at(results, 1);
  const injectedIndex = at(results, 2);
  const injectedApps = at(results, 3);
  const hlBundle = at(results, 4);

  expect(() => assertCoreEntryFreeOfHyperliquid("index", indexBundle)).not.toThrow();
  expect(() => assertCoreEntryFreeOfHyperliquid("apps", appsBundle)).not.toThrow();
  expect(() => assertCoreEntryFreeOfHyperliquid("index", injectedIndex)).toThrow(
    /src\/apps\/hyperliquid\/index\.ts/,
  );
  expect(() => assertCoreEntryFreeOfHyperliquid("apps", injectedApps)).toThrow(
    /src\/apps\/hyperliquid\/index\.ts/,
  );

  // Compare the measured entry with a consumer that bundles everything but the three wallet peers.
  const source = "src/apps/hyperliquid/index.ts";
  expect(entry).toContain(`source: "${source}"`);
  expect(entry).toContain(`external: [${external.map((name) => `"${name}"`).join(", ")}]`);
  expect(script).toContain("result.outputs.map(");
  expect(hlBundle.imports.filter((name) => !external.includes(name))).toStrictEqual([]);
  expect(hlBundle.text).toContain("api.hyperliquid");
  for (const name of [
    "app",
    "provider",
    "account",
    "actions",
    "agents",
    "clock",
    "enable",
    "errors",
    "exchange",
    "live",
    "markets",
    "numbers",
    "socket",
    "state",
    "trade",
    "transport",
    "user-signed",
    "wire",
  ]) {
    expect(hlBundle.modules).toContain(`src/apps/hyperliquid/${name}.ts`);
  }
  expect(hlBundle.modules).toContain("src/decimal.ts");
  expect(hlBundle.modules).toContain("src/apps/spi.ts");
  expect(hlBundle.modules).toContainEqual(
    expect.stringContaining("@nktkas/hyperliquid/esm/transport/"),
  );
});

it("formats signed bigint values exactly like formatUnits at every token scale", () => {
  for (let scale = 0; scale <= 255; scale += 1) {
    for (const units of [0n, -0n, 1n, -1n, 120000n, -(2n ** 256n - 1n), 10n ** BigInt(scale)]) {
      expect(formatDecimal({ units, scale })).toBe(formatUnits(units, scale));
    }
  }
});

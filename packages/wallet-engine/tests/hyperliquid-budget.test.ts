import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

// Vitest runs in Node. Ask the same Bun bundler for the actual contributing modules too:
// minification can erase every mention of a package's name (notably viem's formatUnits).
function bundle(
  source: string,
  packages: true | string[] = external,
): { text: string; modules: string[]; gzip: number } {
  const dir = mkdtempSync(join(tmpdir(), "engine-entry-"));
  try {
    const file = join(dir, "consumer.ts");
    writeFileSync(file, `export * from ${JSON.stringify(join(root, source))};\n`);
    const options = {
      entrypoints: [file],
      target: "browser",
      format: "esm",
      minify: true,
      metafile: true,
      ...(packages === true ? { packages: "external" } : { external: packages }),
    };
    const output = execFileSync(
      "bun",
      [
        "-e",
        `
      import { gzipSync } from "node:zlib";
      const result = await Bun.build(${JSON.stringify(options)});
      if (!result.success) throw new AggregateError(result.logs);
      const texts = await Promise.all(result.outputs.map(o => o.text()));
      const modules = Object.values(result.metafile.outputs).flatMap(o => Object.keys(o.inputs));
      const text = texts.join("\\n");
      console.log(JSON.stringify({ text, modules, gzip: gzipSync(Buffer.from(text)).length }));
    `,
      ],
      { cwd: root, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    return JSON.parse(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("keeps apps-hyperliquid at or below 15800 B gzipped under the unchanged 21504 B budget without zod, valibot, or viem", () => {
  const { text, modules, gzip } = bundle("src/apps/hyperliquid/index.ts");
  expect(entry).toContain("budget: 21 * 1024,");
  for (const marker of ["zod", "valibot", "valierror"]) {
    expect(entry).toContain(`"${marker}"`);
    expect(text.toLowerCase()).not.toContain(marker);
  }
  expect(
    modules.filter((name) =>
      /node_modules\/(?:zod|valibot|viem|@nktkas\/hyperliquid\/(?:esm\/)?api)\//.test(name),
    ),
  ).toStrictEqual([]);
  expect(gzip).toBeLessThanOrEqual(15800);
});

it("formats signed bigint values exactly like formatUnits at every token scale", () => {
  for (let scale = 0; scale <= 255; scale += 1) {
    for (const units of [0n, -0n, 1n, -1n, 120000n, -(2n ** 256n - 1n), 10n ** BigInt(scale)]) {
      expect(formatDecimal({ units, scale })).toBe(formatUnits(units, scale));
    }
  }
});

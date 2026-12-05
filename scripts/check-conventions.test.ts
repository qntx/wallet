/// <reference types="node" />
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  NITRO_OBJECTS,
  buildingScripts,
  checkRepository,
  nitroFindings,
  separatorLines,
} from "./check-conventions.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

describe("separatorLines", () => {
  it("flags box-drawing and long punctuation runs in comments", () => {
    const text = [
      "// ── Agent selection ─────────────────────────",
      "const a = 1;",
      "// ---------------------------------------- pure logic",
      "/* ------------------------------------------------ */",
      " * ======================================== */",
      "# ----------------------------------------",
    ].join("\n");
    expect(separatorLines(text)).toStrictEqual([1, 3, 4, 5, 6]);
  });

  it("leaves code, short dashes, tables in doc comments and plain comments alone", () => {
    const text = [
      'const rule = "----------------------------------------";',
      "// a -- b --- c",
      " * | -------- | ---------------------------------------- |",
      "// an ordinary comment",
      "const b = a -------- 1;",
    ].join("\n");
    expect(separatorLines(text)).toStrictEqual([]);
  });
});

describe("buildingScripts", () => {
  it("flags a gated script that builds, and only a gated one", () => {
    expect(
      buildingScripts({
        scripts: {
          build: "vp pack",
          lint: "vp run @qntx/wallet#build && vp check",
          typecheck: "tsc --noEmit",
          test: "bun run build && vp test",
          "check:pkg": "vp pack && publint",
        },
      }),
    ).toStrictEqual(["lint", "test"]);
    expect(buildingScripts({})).toStrictEqual([]);
  });
});

describe("nitroFindings", () => {
  it("accepts exactly the allow-list", () => {
    const autolinking = Object.fromEntries(Object.keys(NITRO_OBJECTS).map((name) => [name, {}]));
    expect(nitroFindings({ autolinking })).toStrictEqual([]);
  });

  it("flags a new registration and a stale allow-list entry", () => {
    const autolinking = Object.fromEntries(Object.keys(NITRO_OBJECTS).map((name) => [name, {}]));
    expect(nitroFindings({ autolinking: { ...autolinking, Keystore: {} } })).toStrictEqual([
      "nitro.json registers Keystore, which is not in NITRO_OBJECTS",
    ]);
    const { KernelHost: _dropped, ...rest } = autolinking;
    expect(nitroFindings({ autolinking: rest })).toHaveLength(1);
  });
});

describe("the repository", () => {
  it("has no finding", () => {
    expect(checkRepository(ROOT)).toStrictEqual([]);
  });
});

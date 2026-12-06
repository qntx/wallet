import { defineConfig } from "vite-plus";
import type { UserConfig } from "vite-plus";

const config: UserConfig = defineConfig({
  pack: {
    entry: {
      index: "src/index.ts",
      chains: "src/chains/index.ts",
      hardware: "src/hardware/index.ts",
      card: "src/card/index.ts",
      host: "src/host.ts",
      sessions: "src/sessions/index.ts",
      nostr: "src/nostr/index.ts",
      spark: "src/spark/index.ts",
      protocol: "src/protocol/index.ts",
      types: "src/types.ts",
    },
    deps: {
      neverBundle: ["@qntx/nostr", "@qntx/spark", "@qntx/ur"],
      // Same rule: src imports of undeclared packages must not be inlined into dist.
      onlyBundle: [],
    },
    outputOptions: {
      codeSplitting: {
        // The frame codec keeps its own chunk so a consumer that never encodes frames (the
        // web/node kernels, a web app) drops it — and the side-effectful cborg import with it —
        // under this package's `sideEffects: false`.
        groups: [{ name: "frames", test: /src[\\/]protocol[\\/]frames\.ts$/ }],
      },
    },
    dts: {
      generator: "tsgo",
    },
    sourcemap: true,
  },
  test: {
    include: ["tests/**/*.{test,spec}.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary"],
      include: ["src/**/*.ts"],
      thresholds: { lines: 74, branches: 70, functions: 67, statements: 74 },
    },
  },
});

export default config;

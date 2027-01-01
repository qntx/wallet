/// <reference types="node" />
/**
 * Bundles the platform-neutral entries minified and enforces their gzip budgets:
 *
 * - `index`: the main entry, bundled with every package dependency external, so the number is the
 *   engine's own code — what a host that never touches apps pays. The bundle must also stay free of
 *   apps markers (the Hyperliquid base URL and the `@nktkas/hyperliquid` specifier survive
 *   minification), proving the apps entry never leaks into the main one. The `gatewayFixtureN32`
 *   capture-group name survives minification too and proves the test fixture stays out of it.
 * - `apps`, `apps-fiat24`, `apps-hyperliquid`, `apps-polymarket`: the `@qntx/wallet-engine/apps` core
 *   entry and the three provider sub-entries, each with `@qntx/*` workspace packages external (they
 *   are the host's peer deps). The core must stay free of every venue's markers — providers only
 *   reach a bundle through their own sub-entry — and of every provider dir name under src/apps,
 *   read from the filesystem at run time and matched case-insensitively like the other markers.
 * - `walletconnect`: the `@qntx/wallet-engine/walletconnect` entry with the same `@qntx/*` and
 *   engine-dependency externals, but the WalletKit/WalletConnect SDK bundled — the entry's own
 *   incremental cost (our glue + the SDK). The index bundle must stay free of its markers.
 * - `push`: the `@qntx/wallet-engine/push` opener with nothing external — notification extensions
 *   ship the bundle standalone, so the number includes @noble/@scure. It must stay free of zod,
 *   which the wire-format module deliberately avoids.
 * - `qr`: the `@qntx/wallet-engine/qr` air-gapped codec layer with `@qntx/*` external like `apps`;
 *   the bundled share is the UR/CBOR transport plus the viem/ox codecs the decoders pull.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

type BunBuildOutput = {
  success: boolean;
  logs: ReadonlyArray<{ toString: () => string }>;
  outputs: ReadonlyArray<{ kind: string; path: string; text: () => Promise<string> }>;
};
declare const Bun: {
  build: (options: {
    entrypoints: string[];
    target: "browser";
    format: "esm";
    minify: boolean;
    splitting?: boolean;
    packages?: "external";
    external?: ReadonlyArray<string>;
  }) => Promise<BunBuildOutput>;
};

const root = fileURLToPath(new URL("..", import.meta.url));

type Entry = {
  readonly name: string;
  readonly source: string;
  readonly budget: number;
  /** Optional split-build cap on the entry-point chunk while scanning all chunks for `forbidden`. */
  readonly entryBudget?: number;
  /** `true` → `packages: "external"` for every dep, or an explicit specifier list. */
  readonly external: true | ReadonlyArray<string>;
  /** Literals that must not appear in the (minified) bundle. */
  readonly forbidden: ReadonlyArray<string>;
};

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- package.json has a fixed shape
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
};

/** The `@qntx/*` workspace packages and every engine dependency but the WalletConnect SDK. */
const WALLETCONNECT_EXTERNAL = [
  ...Object.keys(pkg.peerDependencies),
  "@qntx/wallet/chains",
  "@qntx/wallet/sessions",
  ...Object.keys(pkg.dependencies).filter(
    (name) => !name.startsWith("@reown/") && !name.startsWith("@walletconnect/"),
  ),
];

/** Every provider dir under src/apps is a forbidden marker in the core bundle, folded lowercase. */
const PROVIDER_DIRS = readdirSync(resolve(root, "src/apps"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name.toLowerCase());

const ENTRIES: ReadonlyArray<Entry> = [
  {
    name: "index",
    source: "src/index.ts",
    /* Measured 210 039 B (205 495 B prior baseline) with SLIP-39 wallets, the Ethereum mainnet
       private-broadcast channel, transaction risk scan, maximum-send, custom EVM/Bitcoin fees,
       mini-app origins, payment-request URIs, Jupiter/0x platform fees, Across delivery tracking,
       non-prod Jupiter gating, the 100-seed Solana stake scan, and WE-NIP07-CONSENT (per-request
       nostr-decrypt review, session-only decryption consent, and fenced reviewed signing-kind
       persistence). 206 KiB by owner decision of 2027-01-01. */
    budget: 206 * 1024,
    external: true,
    forbidden: [
      "@nktkas/hyperliquid",
      "api.hyperliquid",
      "polymarket.com",
      "@qntx/fiat24",
      "api.fiat24",
      "@walletconnect/",
      "@reown/",
      "relay.walletconnect",
      "createsparkclient",
      "@qntx/wallet/spark",
      "x-gateway-fixture",
    ],
  },
  {
    name: "spark",
    source: "src/spark/index.ts",
    /* Measured 15 424 B with every package external: the SparkController with its deposits,
       exits, payment ledger and store, plus the createSparkClient wiring — the Spark lane a host
       pays for only when it imports @qntx/wallet-engine/spark. */
    budget: 16 * 1024,
    external: true,
    forbidden: [],
  },
  {
    name: "apps",
    source: "src/apps/index.ts",
    /* Measured 9833 B: the controller (incl. the app storage + prune) + shared socket core —
       no provider ships in this entry. The merge added ~740 B: per-app eligibility answers
       (a record keyed by app id) and the per-definition AppRequests stamping. */
    budget: 11 * 1024,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: [
      ...PROVIDER_DIRS,
      "@nktkas/hyperliquid",
      "api.hyperliquid",
      "polymarket.com",
      "@qntx/fiat24",
      "api.fiat24",
    ],
  },
  {
    name: "apps-fiat24",
    source: "src/apps/fiat24/index.ts",
    /* Measured 112587 B: the bundled @qntx/fiat24 SDK (read actions, flows state machines, the
       REST/session client, deployments, zod schemas) + the viem client core, plus the provider
       itself — errors, the corroborating rpc transport, owner/account reads, the live view, the
       enablement record machine, the signer bridge, flows and sessions. */
    budget: 116 * 1024,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: ["@nktkas/hyperliquid", "api.hyperliquid", "polymarket.com"],
  },
  {
    name: "apps-hyperliquid",
    source: "src/apps/hyperliquid/index.ts",
    /* Measured 24772 B flat (15792 baseline + 1113 WE-HL-DOMAINS + 881 WE-HL-AGENT-180D +
       4311 WE-HL-ORDER-RECOVERY + 195 WE-HL-ORDER-LIMITS + 734 WE-HL-DEPOSIT +
       1057 WE-HL-WITHDRAW + 446 WE-HL-REVOKE + 243 revoke/withdraw hardening) and 9531 B split
       entry (budget 15800 B): zero-schema provider with local wire validation, lazy EIP-712 domain
       checks, 180-day agent binding, encrypted order/modify/cancel recovery ledger, reviewed price
       and builder-fee checks, lazy CCTP deposit and withdrawal quote/persistence/status checks,
       confirmed dual agent/builder revocation with reconcile preservation, and SDK transport
       error. 25 KiB flat ceiling by owner decision of 2026-12-31. */
    budget: 25 * 1024,
    entryBudget: 15_800,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: ["polymarket.com", "@qntx/fiat24", "api.fiat24", "zod", "valibot", "valierror"],
  },
  {
    name: "apps-polymarket",
    source: "src/apps/polymarket/index.ts",
    /* Measured 46 044 B (44 262 B prior baseline; 40 576 before the collateral ramps, redeem/merge,
       the relay record and the corroborated chain reads — all on a hand-rolled ABI codec, viem's
       function codec stays out): the full Polymarket client (markets, account, L2 signing +
       credential store, orders, relayer, enable, live market + user channels, funding, positions)
       incl. viem hashing, the order-corrections channel with defensive cancels, and the on-chain
       deposit-wallet verification. 46 KiB by owner decision of 2027-01-01. */
    budget: 46 * 1024,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: ["@nktkas/hyperliquid", "api.hyperliquid", "@qntx/fiat24", "api.fiat24"],
  },
  {
    name: "push",
    source: "src/push/index.ts",
    /* Measured 7628 B with @noble/ciphers 2.5: the opener plus its full dependency closure —
       the faster, larger AES-GCM implementation and @scure/base bundled so the number is what a
       notification extension pays. */
    budget: 8 * 1024,
    external: [],
    forbidden: ["zod"],
  },
  {
    name: "qr",
    source: "src/qr/index.ts",
    /* Measured 84901 B: the bounded scanner, request/response/export codecs, the watch-only
       counterpart (export reader, request writer, signature verifier — HDKey and the ox
       secp256k1 closure) and the inspect-only digest helpers plus their bundled viem/ox/dcbor
       closure — the @qntx/* workspace packages (ur, wallet, wallet-chains) are the host's peer
       deps and stay external. */
    budget: 88 * 1024,
    external: ["@qntx/*"],
    forbidden: [],
  },
  {
    name: "gateway-contract",
    source: "src/gateway/contract/index.ts",
    /* Measured 40573 B: the zod schemas and parsers of every contract endpoint — what the
       gateway app and a validating host pay for the wire contract alone. */
    budget: 42 * 1024,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: [
      "@nktkas/hyperliquid",
      "api.hyperliquid",
      "polymarket.com",
      "@qntx/fiat24",
      "api.fiat24",
      "@walletconnect/",
      "@reown/",
    ],
  },
  {
    name: "gateway-testing",
    source: "src/gateway/contract/testing/index.ts",
    /* Measured after the first fixture build: the contract schemas plus the router/harness —
       the test-only subpath a host never pays for through the index entry. */
    budget: 45 * 1024,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: ["@nktkas/hyperliquid", "api.hyperliquid", "polymarket.com", "@qntx/fiat24"],
  },
  {
    name: "idb",
    source: "src/idb/indexeddb.ts",
    /* Measured 9187 B: the IndexedDB public store and its record cipher — the browser host's
       durable-store entry. */
    budget: 10 * 1024,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: [
      "@nktkas/hyperliquid",
      "polymarket.com",
      "@qntx/fiat24",
      "@walletconnect/",
      "@reown/",
    ],
  },
  {
    name: "connect-protocol",
    source: "src/connect/protocol.ts",
    /* Measured 1349 B: the version-1 envelope parser/encoder and byte revival — zero imports,
       so the number is what a mini-app SDK pays for the protocol alone. */
    budget: 1536,
    external: [],
    forbidden: ["zod", "@noble", "@scure", "viem", "ox/", "@qntx/", "zustand"],
  },
  {
    name: "connect",
    source: "src/connect/index.ts",
    /* Measured 173 059 B (172 259 B prior baseline): the injected provider script and the
       mini-app/message bridges with their EVM, Solana, Bitcoin, TRON and Nostr surfaces plus the
       codecs they pull — and, since the payment-request URIs the WebLN surface parses,
       @adraffy/ens-normalize (~28 kB gzipped), which the EIP-681 parser must run on ENS targets.
       170 KiB by owner decision of 2027-01-01 for miniapp v1 connect alignment, Blossom 24242
       validation, surgical Nostr kind policy, and WE-NIP07-CONSENT. */
    budget: 170 * 1024,
    external: ["@qntx/wallet", "@qntx/wallet/chains", "@qntx/wallet/sessions"],
    forbidden: [
      "@nktkas/hyperliquid",
      "api.hyperliquid",
      "polymarket.com",
      "@qntx/fiat24",
      "api.fiat24",
      "@walletconnect/",
      "@reown/",
    ],
  },
  {
    name: "walletconnect",
    source: "src/walletconnect/index.ts",
    /* Measured 18806 B: our session glue only — WalletKit, the sign client and the core are
       optional peers the host installs and bundler-external here. */
    budget: 20 * 1024,
    external: WALLETCONNECT_EXTERNAL,
    forbidden: [],
  },
];

const measure = async (
  name: string,
  external: true | ReadonlyArray<string>,
  splitting = false,
): Promise<
  ReadonlyArray<{ readonly kind: string; readonly path: string; readonly text: string }>
> => {
  /* Bun emits a facade for a barrel-file entry, so measure a synthetic `export *` entry — the
     same shape a real consumer's bundler sees. */
  const result = await Bun.build({
    entrypoints: [resolve(root, ".size-check", `${name}.ts`)],
    target: "browser",
    format: "esm",
    minify: true,
    splitting,
    packages: external === true ? "external" : undefined,
    external: external === true ? undefined : external,
  });
  if (!result.success) {
    for (const log of result.logs) {
      console.error(String(log));
    }
    throw new Error(`engine-size ${name}: bundle failed`);
  }
  return Promise.all(
    result.outputs.map(async (output) => ({
      kind: output.kind,
      path: output.path,
      text: await output.text(),
    })),
  );
};

async function main(): Promise<number> {
  let failed = false;
  const dir = resolve(root, ".size-check");
  try {
    mkdirSync(dir, { recursive: true });
    for (const { name, source } of ENTRIES) {
      writeFileSync(resolve(dir, `${name}.ts`), `export * from "../${source}";\n`);
    }
    for (const entry of ENTRIES) {
      // oxlint-disable-next-line no-await-in-loop -- sequential keeps each build's output ordered
      const flatOutputs = await measure(entry.name, entry.external, false);
      const text = flatOutputs.map((output) => output.text).join("\n");
      const gzip = gzipSync(Buffer.from(text)).length;
      console.log(`engine-size ${entry.name}: ${gzip} B gzipped (budget ${entry.budget} B)`);
      if (gzip > entry.budget) {
        console.error(`engine-size ${entry.name}: budget exceeded`);
        failed = true;
      }
      const folded = text.toLowerCase();
      for (const marker of entry.forbidden) {
        if (folded.includes(marker)) {
          console.error(`engine-size ${entry.name}: bundle contains ${marker}`);
          failed = true;
        }
      }
      if (entry.entryBudget !== undefined) {
        // oxlint-disable-next-line no-await-in-loop -- sequential keeps each build's output ordered
        const splitOutputs = await measure(entry.name, entry.external, true);
        const entryOutput = splitOutputs.find((output) => output.kind === "entry-point");
        if (entryOutput === undefined) {
          throw new Error(`engine-size ${entry.name}: missing entry-point chunk`);
        }
        const entryGzip = gzipSync(Buffer.from(entryOutput.text)).length;
        console.log(
          `engine-size ${entry.name} (entry): ${entryGzip} B gzipped (budget ${entry.entryBudget} B)`,
        );
        if (entryGzip > entry.entryBudget) {
          console.error(`engine-size ${entry.name} (entry): budget exceeded`);
          failed = true;
        }
        for (const output of splitOutputs) {
          const chunkFolded = output.text.toLowerCase();
          for (const marker of entry.forbidden) {
            if (chunkFolded.includes(marker)) {
              console.error(
                `engine-size ${entry.name} (${output.path}): bundle contains ${marker}`,
              );
              failed = true;
            }
          }
        }
      }
    }
  } catch {
    failed = true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

process.exitCode = await main();

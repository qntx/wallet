/// <reference types="node" />
/**
 * `bun audit` against bun.lock and apps/harness/bun.lock, minus the accepted advisories below — the
 * one command the `audit` job in `ci.yml`, the daily `audit.yml` and the publish workflow's
 * `verify` job run. apps/harness is outside the root workspace and Dependabot's bun updater cannot
 * install it (its `link:` dependencies need bun >= 1.4.4, the updater ships 1.4.2 — issue #534), so
 * it is bumped by hand together with packages/wallet-native and this audit is what reports its
 * advisories. Exits with a failure status when either audit fails.
 *
 * An advisory is accepted only when no fixed release is outside the bunfig.toml cooldown (or none
 * exists) and the package is reached only through development tooling — never from a published
 * package's runtime dependencies. Each entry says when it was accepted, why, and when to remove
 * it.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const AUDITS: ReadonlyArray<{ readonly dir: string; readonly ignore: ReadonlyArray<string> }> = [
  {
    dir: ".",
    ignore: [
      // GHSA-848j-6mx2-7j84 (elliptic <= 6.6.1, no fixed release; accepted 2026-11-21): reached only
      // through two root devDependencies used as test-vector oracles — @polymarket/clob-client-v2
      // (ethers v5 > @ethersproject/signing-key, scripts/vectors/polymarket.ts) and hdkey
      // (secp256k1, scripts/vectors/qr.ts). Neither is bundled. Remove when a fix ships or both
      // oracles drop elliptic.
      "GHSA-848j-6mx2-7j84",
      // GHSA-ghv9-86vm-4v8m (cross-spawn 7.0.6, Windows batch-file command injection, published
      // 2026-12-01; the fixed 7.1.x releases are still inside the bunfig.toml cooldown): reached only
      // through react-native's development tooling (community-cli-plugin > dev-middleware >
      // debugger-shell, which launches the DevTools shell from Metro on a developer machine).
      // react-native is a peer of @qntx/wallet-native; no published package depends on cross-spawn
      // and nothing bundles it. Remove on or after 2026-12-06 by overriding cross-spawn to the fixed
      // 7.1.x.
      "GHSA-ghv9-86vm-4v8m",
      // GHSA-m6qr-m48x-3xhh (cross-spawn 7.0.6, Windows argument injection, published 2026-12-04;
      // accepted 2026-12-04): the same package, path and fixed release as the entry above, and
      // removed with it.
      "GHSA-m6qr-m48x-3xhh",
      // GHSA-w3gc-668g-rf8f (cross-spawn < 7.1.1, Windows command injection, published and accepted
      // 2026-12-05): the same package, path and fixed release as the two entries above, and removed
      // with them.
      "GHSA-w3gc-668g-rf8f",
      // GHSA-3924-r96c-gp9w (minimatch 11.0.6–11.0.9, low: a prototype key skews the shared matcher
      // cache weighting; published and accepted 2026-12-05; the fixed 11.0.10 is inside the
      // bunfig.toml cooldown until 2026-12-07): reached only through development tooling
      // (@microsoft/api-extractor, madge, nitrogen > ts-morph) matching this repository's own
      // paths. Remove on or after 2026-12-07 by moving the minimatch override to 11.0.10.
      "GHSA-3924-r96c-gp9w",
    ],
  },
  {
    dir: "apps/harness",
    ignore: [
      // GHSA-ghv9-86vm-4v8m (cross-spawn 7.0.6, Windows batch-file command injection, published
      // 2026-12-01; the fixed 7.1.x releases are still inside the bunfig.toml cooldown; accepted
      // 2026-12-03): reached through expo > expo-modules-autolinking > @expo/spawn-async and
      // react-native's community-cli-plugin > dev-middleware > debugger-shell — build and
      // dev-server tooling on a developer machine; the harness is a private test app, nothing
      // ships it. Remove on or after 2026-12-06 together with the root entry by overriding
      // cross-spawn to the fixed 7.1.x.
      "GHSA-ghv9-86vm-4v8m",
      // GHSA-m6qr-m48x-3xhh (cross-spawn 7.0.6, Windows argument injection, published 2026-12-04;
      // accepted 2026-12-04): the same package, paths and fixed release as the entry above, and
      // removed with it.
      "GHSA-m6qr-m48x-3xhh",
      // GHSA-w3gc-668g-rf8f (cross-spawn < 7.1.1, Windows command injection, published and accepted
      // 2026-12-05): the same package, paths and fixed release as the two entries above, and
      // removed with them.
      "GHSA-w3gc-668g-rf8f",
      // GHSA-3924-r96c-gp9w (minimatch 11.0.6–11.0.9, low; published and accepted 2026-12-05; the
      // fixed 11.0.10 is inside the cooldown until 2026-12-07): reached through expo >
      // @expo/fingerprint and nitrogen > ts-morph, build tooling on a developer machine. Remove on
      // or after 2026-12-07 together with the root entry.
      "GHSA-3924-r96c-gp9w",
      // GHSA-mrhx-c7xc-m3w5 (zod 3.25.76; accepted 2026-12-03): reached only through expo >
      // @expo/cli, which declares zod ^3.25.76; the only fixed releases are zod >= 4.6.6, a new
      // major with a changed API, so an override would change @expo/cli's validation behaviour;
      // @expo/cli runs on a developer machine and validates its own config and dev-server inputs.
      // Remove when @expo/cli depends on zod >= 4.6.6.
      "GHSA-mrhx-c7xc-m3w5",
    ],
  },
];

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  let clean = true;
  for (const audit of AUDITS) {
    process.stdout.write(`\n# ${audit.dir === "." ? "bun.lock" : `${audit.dir}/bun.lock`}\n\n`);
    const { status } = spawnSync(
      "bun",
      ["audit", ...audit.ignore.flatMap((id) => ["--ignore", id])],
      { cwd: resolve(root, audit.dir), stdio: "inherit" },
    );
    clean &&= status === 0;
  }
  process.exitCode = clean ? 0 : 1;
}

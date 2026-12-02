/// <reference types="node" />
/**
 * `bun audit` against bun.lock, minus the accepted advisories below — the one command the `audit`
 * job in `ci.yml`, the daily `audit.yml` and the publish workflow's `verify` job run. Exits with
 * bun audit's status.
 *
 * An advisory is accepted only when no fixed release is outside the bunfig.toml cooldown (or none
 * exists) and the package is reached only through development tooling — never from a published
 * package's runtime dependencies. Each entry says when it was accepted, why, and when to remove
 * it.
 */
import { spawnSync } from "node:child_process";

const IGNORED = [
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
];

if (import.meta.main) {
  const { status } = spawnSync("bun", ["audit", ...IGNORED.flatMap((id) => ["--ignore", id])], {
    stdio: "inherit",
  });
  process.exitCode = status ?? 1;
}

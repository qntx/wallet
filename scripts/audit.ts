/// <reference types="node" />
/**
 * `bun audit` against bun.lock and apps/harness/bun.lock, minus the accepted advisories below — the
 * one command the `audit` job in `ci.yml`, the daily `audit.yml` and the publish workflow's
 * `verify` job run. apps/harness is outside the root workspace and Dependabot's bun updater cannot
 * install it (its `link:` dependencies need bun >= 1.4.4, the updater ships 1.4.2 — issue #534), so
 * it is bumped by hand together with packages/wallet-native and this audit is what reports its
 * advisories. Exits with a failure status when either audit fails or any dated ignore has expired.
 *
 * An advisory is accepted only when no fixed release is outside the bunfig.toml cooldown (or none
 * exists) and the package is reached only through development tooling — never from a published
 * package's runtime dependencies. Each entry says when it was accepted, why, and when to remove it.
 * Temporary cooldown entries carry `expires` (YYYY-MM-DD UTC) and fail the audit automatically once
 * that date passes.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type AuditIgnore = {
  readonly id: string;
  readonly reason: string;
  /** Inclusive UTC expiry date (`YYYY-MM-DD`). Fails the audit starting the following UTC day. */
  readonly expires?: string;
};

export type AuditTarget = {
  readonly dir: string;
  readonly ignore: ReadonlyArray<AuditIgnore>;
};

export const AUDITS: ReadonlyArray<AuditTarget> = [
  {
    dir: ".",
    ignore: [
      {
        id: "GHSA-848j-6mx2-7j84",
        // elliptic <= 6.6.1, no fixed release; accepted 2026-11-21.
        reason:
          "reached only through two root devDependencies used as test-vector oracles — " +
          "@polymarket/clob-client-v2 (ethers v5 > @ethersproject/signing-key, " +
          "scripts/vectors/polymarket.ts) and hdkey (secp256k1, scripts/vectors/qr.ts); " +
          "neither is bundled; remove when a fix ships or both oracles drop elliptic",
      },
      {
        id: "GHSA-69rp-mmxg-f33g",
        expires: "2027-01-02",
        // accepted 2026-12-31
        reason:
          "dev-only via @microsoft/api-extractor, nitrogen/ts-morph, and madge/@typescript-eslint; " +
          "fixed @isaacs/nonrecursive-glob-match@1.1.11 (published 2026-12-25T00:32:55Z) and " +
          "minimatch@11.0.23 (published 2026-12-25T00:35:59Z) clear 7-day cooldown on " +
          "2027-01-01T00:35:59Z",
      },
      {
        id: "GHSA-p9q2-3w37-w9wr",
        expires: "2027-01-02",
        // accepted 2026-12-31
        reason:
          "dev-only via @microsoft/api-extractor, nitrogen/ts-morph, and madge/@typescript-eslint; " +
          "fixed minimatch@11.0.25 (published 2026-12-25T21:29:13Z) clears 7-day cooldown on " +
          "2027-01-01T21:29:13Z",
      },
    ],
  },
  {
    dir: "apps/harness",
    ignore: [
      {
        id: "GHSA-mrhx-c7xc-m3w5",
        // zod 3.25.76; accepted 2026-12-03.
        reason:
          "reached only through expo > @expo/cli, which declares zod ^3.25.76; the only fixed " +
          "releases are zod >= 4.6.6, a new major with a changed API, so an override would change " +
          "@expo/cli's validation behaviour; @expo/cli runs on a developer machine and validates " +
          "its own config and dev-server inputs; remove when @expo/cli depends on zod >= 4.6.6",
      },
      {
        id: "GHSA-69rp-mmxg-f33g",
        expires: "2027-01-02",
        // accepted 2026-12-31
        reason:
          "dev-only harness via expo/@expo/fingerprint and nitrogen/ts-morph; fixed " +
          "@isaacs/nonrecursive-glob-match@1.1.11 and minimatch@11.0.23 clear 7-day cooldown on " +
          "2027-01-01T00:35:59Z",
      },
      {
        id: "GHSA-p9q2-3w37-w9wr",
        expires: "2027-01-02",
        // accepted 2026-12-31
        reason:
          "dev-only harness via expo/@expo/fingerprint and nitrogen/ts-morph; fixed " +
          "minimatch@11.0.25 clears 7-day cooldown on 2027-01-01T21:29:13Z",
      },
      {
        id: "GHSA-w4g8-mp59-hhc3",
        expires: "2027-01-02",
        // accepted 2026-12-31
        reason:
          "dev-only harness via expo/@expo/metro-config/@expo/config (glob@15.0.10); fixed " +
          "glob@15.0.14 (published 2026-12-25T21:52:52Z) clears 7-day cooldown on " +
          "2027-01-01T21:52:52Z",
      },
    ],
  },
];

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True when `value` is a real calendar date formatted as `YYYY-MM-DD`. */
export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** Today's UTC calendar date as `YYYY-MM-DD`. */
export const todayUtc = (now: Date = new Date()): string => now.toISOString().slice(0, 10);

const labelFor = (dir: string): string => (dir === "." ? "bun.lock" : `${dir}/bun.lock`);

/** Findings for invalid or expired ignore entries evaluated against `today` (`YYYY-MM-DD`). */
export function expiredIgnoreFindings(audits: ReadonlyArray<AuditTarget>, today: string): string[] {
  if (!isValidIsoDate(today)) {
    return [`audit: invalid evaluation date ${JSON.stringify(today)} (expected YYYY-MM-DD)`];
  }
  const findings: string[] = [];
  for (const audit of audits) {
    const label = labelFor(audit.dir);
    for (const entry of audit.ignore) {
      if (entry.expires === undefined) {
        continue;
      }
      if (!isValidIsoDate(entry.expires)) {
        findings.push(
          `${label}: ${entry.id} has invalid expires date ${JSON.stringify(entry.expires)} (${entry.reason})`,
        );
      } else if (today > entry.expires) {
        findings.push(
          `${label}: ${entry.id} ignore expired on ${entry.expires} (today ${today}) — ${entry.reason}`,
        );
      }
    }
  }
  return findings;
}

/** Advisory IDs still active on `today` (`YYYY-MM-DD`); expired or invalid entries are omitted. */
export function activeIgnoreIds(target: AuditTarget, today: string): string[] {
  if (!isValidIsoDate(today)) {
    return [];
  }
  return target.ignore
    .filter(
      (entry) =>
        entry.expires === undefined || (isValidIsoDate(entry.expires) && today <= entry.expires),
    )
    .map((entry) => entry.id);
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const today = todayUtc();
  let clean = true;

  for (const finding of expiredIgnoreFindings(AUDITS, today)) {
    process.stderr.write(`audit: ${finding}\n`);
    clean = false;
  }

  for (const audit of AUDITS) {
    process.stdout.write(`\n# ${labelFor(audit.dir)}\n\n`);
    const ids = activeIgnoreIds(audit, today);
    const { status } = spawnSync("bun", ["audit", ...ids.flatMap((id) => ["--ignore", id])], {
      cwd: resolve(root, audit.dir),
      stdio: "inherit",
    });
    clean &&= status === 0;
  }
  process.exitCode = clean ? 0 : 1;
}

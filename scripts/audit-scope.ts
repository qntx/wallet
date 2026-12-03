/// <reference types="node" />
/**
 * Decides whether the `audit` job in `ci.yml` audits a pull request. A newly published advisory
 * must not fail a pull request that does not touch dependencies — the daily `audit.yml` reports it
 * against main instead — so the job audits only a change to an audit input: the root and harness
 * lockfiles, any package.json, bunfig.toml, or the audit itself (its scripts and the workflows that
 * run them).
 *
 * `bun scripts/audit-scope.ts <base>` diffs `<base>` against HEAD, logs the decision and writes
 * `audit=true|false` to `$GITHUB_OUTPUT` when it is set.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const INPUTS = new Set([
  "bun.lock",
  "apps/harness/bun.lock",
  "bunfig.toml",
  "apps/harness/bunfig.toml",
  "scripts/audit.ts",
  "scripts/audit-scope.ts",
  ".github/workflows/ci.yml",
  ".github/workflows/audit.yml",
]);

/** The changed paths that are audit inputs. */
export const auditInputs = (paths: ReadonlyArray<string>): string[] =>
  paths.filter(
    (path) => INPUTS.has(path) || path === "package.json" || path.endsWith("/package.json"),
  );

if (import.meta.main) {
  const { 2: base } = process.argv;
  if (base === undefined) {
    process.stderr.write("usage: bun scripts/audit-scope.ts <base>\n");
    process.exitCode = 2;
  } else {
    const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", base, "HEAD"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((path) => path !== "");
    const inputs = auditInputs(changed);
    process.stdout.write(
      inputs.length > 0
        ? `Auditing: this change touches ${inputs.join(", ")}.\n`
        : "Skipping the audit: this change touches no dependency or audit input (bun.lock, " +
            "package.json, bunfig.toml, the audit scripts and workflows); the daily audit.yml " +
            "reports new advisories against main.\n",
    );
    const output = process.env["GITHUB_OUTPUT"];
    if (output !== undefined) {
      appendFileSync(output, `audit=${String(inputs.length > 0)}\n`);
    }
  }
}

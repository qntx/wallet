/// <reference types="node" />
import { describe, expect, it } from "vite-plus/test";

import { auditInputs } from "./audit-scope.ts";

describe("auditInputs", () => {
  it("selects the lockfile, every manifest, bunfig.toml and the audit itself", () => {
    const inputs = [
      "bun.lock",
      "apps/harness/bun.lock",
      "package.json",
      "packages/wallet/package.json",
      "packages/wallet-worker/tests/consumer/package.json",
      "bunfig.toml",
      "apps/harness/bunfig.toml",
      "scripts/audit.ts",
      "scripts/audit-scope.ts",
      ".github/workflows/ci.yml",
      ".github/workflows/audit.yml",
    ];
    expect(auditInputs(inputs)).toStrictEqual(inputs);
  });

  it("ignores source, docs, other workflows and look-alike paths", () => {
    expect(
      auditInputs([
        "packages/wallet/src/index.ts",
        "CHANGELOG.md",
        ".github/workflows/native.yml",
        "packages/wallet-worker/tests/consumer/bun.lock",
        "packages/wallet/bunfig.toml",
        "scripts/audit.test.ts",
        "docs/package.json.md",
        "my-package.json",
      ]),
    ).toStrictEqual([]);
  });

  it("selects nothing from an empty diff", () => {
    expect(auditInputs([])).toStrictEqual([]);
  });
});

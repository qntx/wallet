/**
 * `checkViteAliases` keeps every `vite` alias/override of `@voidzero-dev/vite-plus-core` aligned
 * with the `vite` dependency of the vite-plus version resolved in bun.lock. Since vite-plus 1.7.0
 * the core package version is independent of the vite-plus version.
 */
import { describe, expect, it } from "vite-plus/test";

import { checkExactDeps, checkReleaseTag, checkViteAliases } from "./check-version.ts";

const manifest = (pkg: unknown): { path: string; pkg: unknown } => ({
  path: "package.json",
  pkg,
});

const viteLock = {
  packages: {
    "vite-plus": [
      "vite-plus@1.8.0",
      "",
      { dependencies: { vite: "npm:@voidzero-dev/vite-plus-core@8.3.8001" } },
      "sha512-test",
    ],
  },
};

describe("checkViteAliases", () => {
  it("passes when the pins and aliases match the lockfile", () => {
    const errors = checkViteAliases(
      [
        manifest({
          dependencies: { vite: "npm:@voidzero-dev/vite-plus-core@8.3.8001" },
          devDependencies: { "vite-plus": "1.8.0" },
          overrides: { vite: "npm:@voidzero-dev/vite-plus-core@8.3.8001" },
        }),
      ],
      viteLock,
    );
    expect(errors).toStrictEqual([]);
  });

  const stale = "npm:@voidzero-dev/vite-plus-core@1.4.0";
  const devDeps = { "vite-plus": "1.8.0" };

  it.each([
    ["dependencies", { dependencies: { vite: stale }, devDependencies: devDeps }],
    ["devDependencies", { devDependencies: { ...devDeps, vite: stale } }],
    ["overrides", { overrides: { vite: stale }, devDependencies: devDeps }],
  ] as const)("fails on %s drift", (section, pkg) => {
    const errors = checkViteAliases([manifest(pkg)], viteLock);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`${section}["vite"]`);
    expect(errors[0]).toContain(
      "expected npm:@voidzero-dev/vite-plus-core@8.3.8001, the vite dependency of vite-plus 1.8.0",
    );
  });

  it("fails when the vite-plus pin differs from the lockfile resolution", () => {
    const errors = checkViteAliases(
      [manifest({ devDependencies: { "vite-plus": "1.7.0" } })],
      viteLock,
    );
    expect(errors).toStrictEqual([
      'package.json: devDependencies["vite-plus"] is 1.7.0, bun.lock resolves 1.8.0',
    ]);
  });

  it("reports one error when the lockfile has no resolved vite dependency", () => {
    expect(checkViteAliases([manifest({ devDependencies: devDeps })], {})).toStrictEqual([
      'bun.lock: packages["vite-plus"] has no resolved vite dependency',
    ]);
    expect(
      checkViteAliases([manifest({ devDependencies: devDeps })], {
        packages: { "vite-plus": ["vite-plus@1.8.0", "", {}, "sha512-test"] },
      }),
    ).toStrictEqual(['bun.lock: packages["vite-plus"] has no resolved vite dependency']);
  });

  it("ignores manifests without vite-plus and non-alias vite specs", () => {
    const errors = checkViteAliases(
      [
        manifest({ dependencies: { vite: "npm:@voidzero-dev/vite-plus-core@9.9.9" } }),
        manifest({
          dependencies: { vite: "^7.0.0" },
          devDependencies: { "vite-plus": "1.8.0" },
        }),
      ],
      viteLock,
    );
    expect(errors).toStrictEqual([]);
  });
});

describe("checkExactDeps", () => {
  it("accepts the forms the repo actually uses", () => {
    const errors = checkExactDeps([
      manifest({
        dependencies: {
          exact: "2.4.0",
          prerelease: "1.0.0-rc.1",
          alias: "npm:@voidzero-dev/vite-plus-core@8.3.8001",
          ws: "workspace:*",
          cat: "catalog:tools",
          file: "file:../x",
          link: "link:../../packages/wallet",
        },
      }),
    ]);
    expect(errors).toStrictEqual([]);
  });

  it("accepts a tilde peer released elsewhere but not a caret or a tilde @qntx/wallet* peer", () => {
    expect(
      checkExactDeps([manifest({ peerDependencies: { "react-native": "~0.88.0" } })]),
    ).toStrictEqual([]);
    expect(
      checkExactDeps([manifest({ peerDependencies: { "react-native": "^0.88.0" } })]),
    ).toHaveLength(1);
    expect(
      checkExactDeps([manifest({ peerDependencies: { "@qntx/nostr": "~0.15.3" } })]),
    ).toStrictEqual([]);
    expect(
      checkExactDeps([manifest({ peerDependencies: { "@qntx/wallet-chains": "~0.7.0" } })]),
    ).toHaveLength(1);
  });

  it.each([
    ["dependencies", { dependencies: { dep: "^2.4.0" } }],
    ["devDependencies", { devDependencies: { dep: "~1.0.0" } }],
    ["peerDependencies", { peerDependencies: { dep: ">=1.0.0" } }],
    ["a caret third-party peer", { peerDependencies: { dep: "^1.0.0" } }],
    ["a tilde @qntx/wallet* peer", { peerDependencies: { "@qntx/wallet-x": "~1.0.0" } }],
    ["a bare major", { dependencies: { dep: "1" } }],
    ["a wildcard", { dependencies: { dep: "*" } }],
    ["a non-exact npm alias", { dependencies: { dep: "npm:other@^1.0.0" } }],
  ] as const)("fails on %s", (_label, pkg) => {
    const errors = checkExactDeps([manifest(pkg)]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("must be exact");
  });
});

describe("checkReleaseTag", () => {
  const pkg = (path: string, version: string, extra: Record<string, unknown> = {}) => ({
    path,
    pkg: { name: path, version, ...extra },
  });
  const kernel = pkg("packages/wallet-kernel/package.json", "0.0.0", { private: true });
  const packages = [
    pkg("packages/wallet/package.json", "0.14.0"),
    pkg("packages/wallet-engine/package.json", "0.14.0"),
    kernel,
  ];

  it("accepts a tag naming the version of every published package", () => {
    expect(checkReleaseTag("v0.14.0", packages)).toStrictEqual([]);
    expect(
      checkReleaseTag("v1.0.0-rc.1", [pkg("packages/wallet/package.json", "1.0.0-rc.1")]),
    ).toStrictEqual([]);
  });

  it("names every published package whose version disagrees with the tag", () => {
    const errors = checkReleaseTag("v0.14.1", packages);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("packages/wallet/package.json");
    expect(errors[1]).toContain("packages/wallet-engine/package.json");
  });

  it.each(["0.14.0", "v0.14", "v0.14.0.1", "release-0.14.0", ""])(
    "rejects the malformed tag %j",
    (tag) => {
      const errors = checkReleaseTag(tag, packages);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("is not v<major>.<minor>.<patch>");
    },
  );

  it("fails when nothing would be published", () => {
    expect(checkReleaseTag("v0.0.0", [kernel])).toStrictEqual(["no published package found"]);
  });
});

/// <reference types="node" />
import { describe, expect, it } from "vite-plus/test";

import { commitFindings, draftMessage } from "./check-commits.ts";

const commit = (message: string, author = "Jinhao Xu") => ({
  sha: "0123456789abcdef",
  author,
  message,
});

describe("commitFindings", () => {
  it("accepts conventional English subjects, with and without scope or breaking mark", () => {
    for (const subject of [
      "fix(chains): check the decoded Solana address length",
      "docs: record the hardening scope",
      "feat(engine)!: replace unsubscribe with destroy",
      "build(deps-dev): bump @types/node to 26.6.11",
    ]) {
      expect(commitFindings(commit(`${subject}\n\nBody → with ≤ symbols.`))).toStrictEqual([]);
    }
  });

  it("rejects a missing or unknown type, a trailing period and an over-long subject", () => {
    expect(commitFindings(commit("update the readme"))).toHaveLength(1);
    expect(commitFindings(commit("feature(engine): add destroy"))).toHaveLength(1);
    expect(commitFindings(commit("fix(engine): stop the engine."))).toHaveLength(1);
    expect(commitFindings(commit(`fix(engine): ${"x".repeat(60)}`))).toHaveLength(1);
  });

  it("rejects a non-English subject or body", () => {
    expect(commitFindings(commit("fix(api): 修复接口超时未处理的问题"))).toHaveLength(1);
    expect(commitFindings(commit("fix(api): handle the timeout\n\n修复接口超时"))).toHaveLength(1);
  });

  it("exempts Dependabot from the length limit but not from the type prefix", () => {
    const long = "build(deps): Bump the kernel-protocol group across 1 directory with 4 updates";
    expect(commitFindings(commit(long, "dependabot[bot]"))).toStrictEqual([]);
    expect(commitFindings(commit("Bump hono", "dependabot[bot]"))).toHaveLength(1);
  });
});

describe("draftMessage", () => {
  it("drops comment lines and the diff below the scissors line", () => {
    const text = [
      "fix(engine): stop the engine",
      "",
      "Body.",
      "# Please enter the commit message",
      "# ------------------------ >8 ------------------------",
      "diff --git a/x b/x",
    ].join("\n");
    expect(draftMessage(text)).toBe("fix(engine): stop the engine\n\nBody.");
  });
});
